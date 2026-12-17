import type { CompleteR2MultipartInput, CreateR2MultipartInput, R2CompletedUpload, R2IncompleteUpload, R2MultipartSupport, R2MultipartUpload, R2UploadedPart } from '@flarehub/shared';
import { CompleteR2MultipartSchema, CreateR2MultipartSchema, R2_MULTIPART_MAX_PART_BYTES } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { R2S3Error, r2S3Send, xmlBlocks, xmlEscape, xmlTag, type S3Credentials } from '../cloudflare/r2-s3';
import { sha256Hex } from '../crypto/vault';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { R2Jurisdiction } from './storage';
import type { Actor } from './zone-context';

/**
 * Multipart uploads of large files, proxied to R2's S3-compatible API: the browser sends the parts to FlareHub, which
 * streams each one to R2 with credentials that never leave the server. The REST API has no multipart operations
 * (and its single PUT stops at 300 MB), so this is the one place FlareHub speaks S3.
 *
 * The S3 credentials are derived from the API token FlareHub already holds for the account, as Cloudflare documents
 * for R2: the Access Key ID is the token's id, the Secret Access Key the SHA-256 of its value. A Global API Key has
 * no such pair, so accounts connected with one cannot upload in parts.
 *
 * Starting, completing and aborting an upload are audited; the parts in between are not (a 1 GB file is 128 of them).
 */

const TOKEN_ID_TTL_MS = 60 * 60_000;
const tokenIds = new Map<string, { id: string; until: number }>();

export function multipartSupport(ctx: AccountContext): R2MultipartSupport {
  return ctx.auth.authType === 'global_key' ? { available: false, reason: 'global_key' } : { available: true, reason: null };
}

async function verifiedTokenId(ctx: AccountContext, path: string): Promise<string | null> {
  const res = await cfFetch<{ id?: unknown }>(ctx.auth, path, { priority: ctx.priority });
  return typeof res.result?.id === 'string' && res.result.id ? res.result.id : null;
}

/** The token's id, from the verify endpoint (cached for an hour per token). */
async function tokenIdOf(ctx: AccountContext): Promise<string> {
  const cacheKey = sha256Hex(`${ctx.auth.authType}:${ctx.auth.secret}`);
  const cached = tokenIds.get(cacheKey);
  if (cached && cached.until > Date.now()) return cached.id;
  let id: string | null = null;
  if (ctx.auth.authType === 'user_token') {
    try {
      id = await verifiedTokenId(ctx, '/user/tokens/verify');
    } catch (err) {
      // A token stored as a user token may be an account token; ask the account endpoint instead.
      if (!(err instanceof CloudflareApiError)) throw err;
    }
  }
  id ??= await verifiedTokenId(ctx, accountPath(ctx, '/tokens/verify'));
  if (!id) throw new ApiError(502, 'Cloudflare did not report the API token id needed to sign S3 requests');
  tokenIds.set(cacheKey, { id, until: Date.now() + TOKEN_ID_TTL_MS });
  return id;
}

/** S3 credentials of the account's API token (Access Key ID = token id, Secret Access Key = SHA-256 of the token). */
export async function r2S3Credentials(ctx: AccountContext): Promise<S3Credentials> {
  if (ctx.auth.authType === 'global_key') {
    throw new ApiError(422, 'This account is connected with a Global API Key, which cannot sign R2 S3 requests; connect it with an API token to upload large files', { reason: 'global_key' });
  }
  return { accessKeyId: await tokenIdOf(ctx), secretAccessKey: sha256Hex(ctx.auth.secret) };
}

const CLIENT_ERRORS = new Set(['EntityTooSmall', 'EntityTooLarge', 'InvalidPart', 'InvalidPartOrder', 'InvalidArgument', 'InvalidRequest', 'KeyTooLongError', 'InvalidStorageClass', 'BadDigest', 'IncompleteBody']);
const AUTH_ERRORS = new Set(['AccessDenied', 'InvalidAccessKeyId', 'SignatureDoesNotMatch', 'Unauthorized', 'ExpiredToken']);

/** Maps an S3 error to the answer FlareHub gives: the user's mistake (4xx) or Cloudflare's refusal (502). */
function s3Failure(err: unknown): never {
  if (!(err instanceof R2S3Error)) throw err;
  const details = { s3Code: err.code };
  if (err.code === 'NoSuchUpload') throw new ApiError(404, 'The upload no longer exists: it was completed, aborted or expired', details);
  if (err.code === 'NoSuchBucket') throw new ApiError(404, 'Bucket not found', details);
  if (err.code === 'PreconditionFailed') throw new ApiError(409, `R2 refused the upload: ${err.message}`, details);
  if (CLIENT_ERRORS.has(err.code)) throw new ApiError(400, `R2 refused the upload (${err.code}): ${err.message}`, details);
  if (AUTH_ERRORS.has(err.code)) {
    throw new CloudflareApiError(`R2 S3 API refused the request (${err.code}): ${err.message}. The API token needs Workers R2 Storage Write on this bucket.`, err.status || 403, [{ code: 0, message: err.code }]);
  }
  throw new CloudflareApiError(`R2 S3 API error (${err.code}): ${err.message}`, err.status || 502, [{ code: 0, message: err.code }]);
}

async function s3<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    s3Failure(err);
  }
}

const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const label = (bucket: string, jurisdiction: R2Jurisdiction | undefined) =>
  jurisdiction && jurisdiction !== 'default' ? `${bucket} (${jurisdiction})` : bucket;
const clip = (value: string, max = 200) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

export interface BucketTarget {
  bucket: string;
  jurisdiction?: R2Jurisdiction;
}

export async function createMultipartUpload(ctx: AccountContext, actor: Actor, target: BucketTarget, input: CreateR2MultipartInput): Promise<R2MultipartUpload> {
  const parsed = CreateR2MultipartSchema.parse(input);
  const creds = await r2S3Credentials(ctx);
  const headers: Record<string, string> = { 'content-type': parsed.contentType || 'application/octet-stream' };
  if (parsed.storageClass) headers['x-amz-storage-class'] = parsed.storageClass === 'InfrequentAccess' ? 'STANDARD_IA' : 'STANDARD';
  return auditedWrite(
    {
      actor, action: 'r2.multipart.create', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `R2 ${label(target.bucket, target.jurisdiction)}: start multipart upload of '${clip(parsed.key)}' (${mib(parsed.size)})`,
    },
    () => s3(async () => {
      const { text } = await r2S3Send(creds, {
        accountId: ctx.cfAccountId, jurisdiction: target.jurisdiction, method: 'POST', bucket: target.bucket, key: parsed.key,
        query: [['uploads', '']], headers,
      });
      const uploadId = xmlTag(text, 'UploadId');
      if (!uploadId) throw new ApiError(502, 'R2 did not return an upload id');
      return { key: parsed.key, uploadId };
    })
  );
}

/** Wraps a part body so it fails unless exactly `length` bytes pass. */
function exactly(body: ReadableStream<Uint8Array>, length: number): ReadableStream<Uint8Array> {
  let seen = 0;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > length) controller.error(new Error('The part is longer than its Content-Length'));
      else controller.enqueue(chunk);
    },
    flush(controller) {
      if (seen !== length) controller.error(new Error('The part is shorter than its Content-Length'));
    },
  }));
}

/** Streams one part to R2 (never buffered here) and returns its ETag. */
export async function uploadPart(
  ctx: AccountContext,
  target: BucketTarget,
  key: string,
  uploadId: string,
  partNumber: number,
  body: ReadableStream<Uint8Array> | null,
  contentLength: number
): Promise<R2UploadedPart> {
  if (!body || !Number.isSafeInteger(contentLength) || contentLength < 1) throw new ApiError(400, 'Send the part as the request body with its Content-Length');
  if (contentLength > R2_MULTIPART_MAX_PART_BYTES) throw new ApiError(422, `Parts are at most ${R2_MULTIPART_MAX_PART_BYTES / 1024 / 1024} MiB through FlareHub`);
  const creds = await r2S3Credentials(ctx);
  return s3(async () => {
    const { res } = await r2S3Send(creds, {
      accountId: ctx.cfAccountId, jurisdiction: target.jurisdiction, method: 'PUT', bucket: target.bucket, key,
      query: [['partNumber', String(partNumber)], ['uploadId', uploadId]],
      body: exactly(body, contentLength), contentLength, timeoutMs: 10 * 60_000,
    });
    const etag = res.headers.get('etag');
    if (!etag) throw new ApiError(502, 'R2 did not return the ETag of the part');
    return { partNumber, etag, size: contentLength };
  });
}

export async function completeMultipartUpload(
  ctx: AccountContext,
  actor: Actor,
  target: BucketTarget,
  uploadId: string,
  input: CompleteR2MultipartInput
): Promise<R2CompletedUpload> {
  const parsed = CompleteR2MultipartSchema.parse(input);
  const creds = await r2S3Credentials(ctx);
  const xml = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${parsed.parts
    .map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${xmlEscape(part.etag)}</ETag></Part>`)
    .join('')}</CompleteMultipartUpload>`;
  return auditedWrite(
    {
      actor, action: 'r2.multipart.complete', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `R2 ${label(target.bucket, target.jurisdiction)}: complete multipart upload of '${clip(parsed.key)}' (${parsed.parts.length} part(s))`,
    },
    () => s3(async () => {
      const { text } = await r2S3Send(creds, {
        accountId: ctx.cfAccountId, jurisdiction: target.jurisdiction, method: 'POST', bucket: target.bucket, key: parsed.key,
        query: [['uploadId', uploadId]], headers: { 'content-type': 'application/xml' }, body: xml, timeoutMs: 5 * 60_000,
      });
      return { key: parsed.key, etag: xmlTag(text, 'ETag'), parts: parsed.parts.length };
    })
  );
}

/** Aborts an upload and frees its parts. Aborting one that is already gone succeeds, so a retried abort is safe. */
export async function abortMultipartUpload(ctx: AccountContext, actor: Actor, target: BucketTarget, uploadId: string, key: string) {
  const creds = await r2S3Credentials(ctx);
  return auditedWrite(
    {
      actor, action: 'r2.multipart.abort', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `R2 ${label(target.bucket, target.jurisdiction)}: abort multipart upload of '${clip(key)}'`,
    },
    async () => {
      try {
        await r2S3Send(creds, {
          accountId: ctx.cfAccountId, jurisdiction: target.jurisdiction, method: 'DELETE', bucket: target.bucket, key, query: [['uploadId', uploadId]],
        });
        return { key, aborted: true, alreadyGone: false };
      } catch (err) {
        if (err instanceof R2S3Error && err.code === 'NoSuchUpload') return { key, aborted: true, alreadyGone: true };
        return s3Failure(err);
      }
    }
  );
}

const MAX_LISTED_UPLOADS = 1000;

/** Uploads started in the bucket and neither completed nor aborted (their parts are stored and billed). */
export async function listIncompleteUploads(ctx: AccountContext, target: BucketTarget, prefix?: string): Promise<{ uploads: R2IncompleteUpload[]; truncated: boolean }> {
  const creds = await r2S3Credentials(ctx);
  return s3(async () => {
    const query: Array<[string, string]> = [['uploads', ''], ['max-uploads', String(MAX_LISTED_UPLOADS)]];
    if (prefix) query.push(['prefix', prefix]);
    const { text } = await r2S3Send(creds, { accountId: ctx.cfAccountId, jurisdiction: target.jurisdiction, method: 'GET', bucket: target.bucket, query });
    const uploads = xmlBlocks(text, 'Upload').flatMap((block) => {
      const key = xmlTag(block, 'Key');
      const uploadId = xmlTag(block, 'UploadId');
      return key && uploadId ? [{ key, uploadId, initiated: xmlTag(block, 'Initiated'), storageClass: xmlTag(block, 'StorageClass') }] : [];
    });
    return { uploads, truncated: xmlTag(text, 'IsTruncated') === 'true' };
  });
}
