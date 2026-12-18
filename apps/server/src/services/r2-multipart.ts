import type { CompleteR2MultipartInput, CreateR2MultipartInput, R2CompletedUpload, R2IncompleteUpload, R2MultipartSupport, R2MultipartUpload, R2UploadedPart } from '@flarehub/shared';
import { CompleteR2MultipartSchema, CreateR2MultipartSchema, R2_MULTIPART_MAX_PART_BYTES, R2_UPLOAD_TOKEN_PERMISSION } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { R2S3Error, r2S3Send, xmlBlocks, xmlEscape, xmlTag, type S3Credentials } from '../cloudflare/r2-s3';
import { sha256Hex } from '../crypto/vault';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import { checkRefusedUploadToken, getUploadToken, plannedUploadToken, uploadTokenSigner, type UploadTokenSigner } from './r2-upload-token';
import type { R2Jurisdiction } from './storage';
import type { Actor } from './zone-context';

/**
 * Multipart uploads of large files, proxied to R2's S3-compatible API: the browser sends the parts to FlareHub, which
 * streams each one to R2 with credentials that never leave the server. The REST API has no multipart operations
 * (and its single PUT stops at 300 MB), so this is the one place FlareHub speaks S3.
 *
 * The S3 credentials are derived from the API token FlareHub already holds for the account, as Cloudflare documents
 * for R2: the Access Key ID is the token's id, the Secret Access Key the SHA-256 of its value. A Global API Key has
 * no such pair: accounts connected with one upload in parts with a dedicated R2 token, created on request (see
 * ./r2-upload-token), and cannot until it exists.
 *
 * Starting, completing and aborting an upload are audited; the parts in between are not (a 1 GB file is 128 of them).
 */

const TOKEN_ID_TTL_MS = 60 * 60_000;
const tokenIds = new Map<string, { id: string; until: number }>();

export function multipartSupport(ctx: AccountContext): R2MultipartSupport {
  if (ctx.auth.authType !== 'global_key') return { available: true, reason: null, via: 'credential', uploadToken: null, newUploadToken: null };
  const uploadToken = getUploadToken(ctx);
  const newUploadToken = plannedUploadToken(ctx);
  if (!uploadToken) return { available: false, reason: 'global_key_needs_token', via: null, uploadToken: null, newUploadToken };
  if (uploadToken.rejectedAt) return { available: false, reason: 'upload_token_rejected', via: null, uploadToken, newUploadToken };
  return { available: true, reason: null, via: 'upload_token', uploadToken, newUploadToken };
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

/**
 * S3 credentials of the account's own API token (Access Key ID = token id, Secret Access Key = SHA-256 of the token).
 * A Global API Key has none; the dedicated upload token is not offered here, as it serves multipart uploads only.
 */
export async function r2S3Credentials(ctx: AccountContext): Promise<S3Credentials> {
  if (ctx.auth.authType === 'global_key') {
    throw new ApiError(422, 'This account is connected with a Global API Key, which has no S3 credentials: use an R2 access key instead', { reason: 'global_key' });
  }
  return { accessKeyId: await tokenIdOf(ctx), secretAccessKey: sha256Hex(ctx.auth.secret) };
}

/** What signs a multipart request: the account's API token, or the dedicated upload token of a Global API Key. */
interface Signer {
  creds: S3Credentials;
  uploadToken: UploadTokenSigner | null;
}

async function uploadSigner(ctx: AccountContext): Promise<Signer> {
  if (ctx.auth.authType !== 'global_key') return { creds: await r2S3Credentials(ctx), uploadToken: null };
  const uploadToken = uploadTokenSigner(ctx);
  return { creds: uploadToken.creds, uploadToken };
}

const CLIENT_ERRORS = new Set(['EntityTooSmall', 'EntityTooLarge', 'InvalidPart', 'InvalidPartOrder', 'InvalidArgument', 'InvalidRequest', 'KeyTooLongError', 'InvalidStorageClass', 'BadDigest', 'IncompleteBody']);
const AUTH_ERRORS = new Set(['AccessDenied', 'InvalidAccessKeyId', 'SignatureDoesNotMatch', 'Unauthorized', 'ExpiredToken']);

/** Maps an S3 error to the answer FlareHub gives: the user's mistake (4xx) or Cloudflare's refusal (502). */
function s3Failure(err: unknown, signer: Signer): never {
  if (!(err instanceof R2S3Error)) throw err;
  const details = { s3Code: err.code };
  if (err.code === 'NoSuchUpload') throw new ApiError(404, 'The upload no longer exists: it was completed, aborted or expired', details);
  if (err.code === 'NoSuchBucket') throw new ApiError(404, 'Bucket not found', details);
  if (err.code === 'PreconditionFailed') throw new ApiError(409, `R2 refused the upload: ${err.message}`, details);
  if (CLIENT_ERRORS.has(err.code)) throw new ApiError(400, `R2 refused the upload (${err.code}): ${err.message}`, details);
  if (AUTH_ERRORS.has(err.code)) {
    const needs = signer.uploadToken
      ? `FlareHub's R2 upload token '${signer.uploadToken.row.token_name}' needs ${R2_UPLOAD_TOKEN_PERMISSION} on this bucket`
      : 'The API token needs Workers R2 Storage Write on this bucket';
    throw new CloudflareApiError(`R2 S3 API refused the request (${err.code}): ${err.message}. ${needs}.`, err.status || 403, [{ code: 0, message: err.code }]);
  }
  throw new CloudflareApiError(`R2 S3 API error (${err.code}): ${err.message}`, err.status || 502, [{ code: 0, message: err.code }]);
}

/** An S3 refusal of the dedicated upload token first asks Cloudflare whether the token still works. */
async function refused(ctx: AccountContext, signer: Signer, err: unknown): Promise<never> {
  if (signer.uploadToken && err instanceof R2S3Error && AUTH_ERRORS.has(err.code)) await checkRefusedUploadToken(ctx, signer.uploadToken, err.code);
  return s3Failure(err, signer);
}

async function s3<T>(ctx: AccountContext, signer: Signer, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    return refused(ctx, signer, err);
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
  const signer = await uploadSigner(ctx);
  const headers: Record<string, string> = { 'content-type': parsed.contentType || 'application/octet-stream' };
  if (parsed.storageClass) headers['x-amz-storage-class'] = parsed.storageClass === 'InfrequentAccess' ? 'STANDARD_IA' : 'STANDARD';
  return auditedWrite(
    {
      actor, action: 'r2.multipart.create', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `R2 ${label(target.bucket, target.jurisdiction)}: start multipart upload of '${clip(parsed.key)}' (${mib(parsed.size)})`,
    },
    () => s3(ctx, signer, async () => {
      const { text } = await r2S3Send(signer.creds, {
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
  const signer = await uploadSigner(ctx);
  return s3(ctx, signer, async () => {
    const { res } = await r2S3Send(signer.creds, {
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
  const signer = await uploadSigner(ctx);
  const xml = `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>${parsed.parts
    .map((part) => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${xmlEscape(part.etag)}</ETag></Part>`)
    .join('')}</CompleteMultipartUpload>`;
  return auditedWrite(
    {
      actor, action: 'r2.multipart.complete', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `R2 ${label(target.bucket, target.jurisdiction)}: complete multipart upload of '${clip(parsed.key)}' (${parsed.parts.length} part(s))`,
    },
    () => s3(ctx, signer, async () => {
      const { text } = await r2S3Send(signer.creds, {
        accountId: ctx.cfAccountId, jurisdiction: target.jurisdiction, method: 'POST', bucket: target.bucket, key: parsed.key,
        query: [['uploadId', uploadId]], headers: { 'content-type': 'application/xml' }, body: xml, timeoutMs: 5 * 60_000,
      });
      return { key: parsed.key, etag: xmlTag(text, 'ETag'), parts: parsed.parts.length };
    })
  );
}

/** Aborts an upload and frees its parts. Aborting one that is already gone succeeds, so a retried abort is safe. */
export async function abortMultipartUpload(ctx: AccountContext, actor: Actor, target: BucketTarget, uploadId: string, key: string) {
  const signer = await uploadSigner(ctx);
  return auditedWrite(
    {
      actor, action: 'r2.multipart.abort', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `R2 ${label(target.bucket, target.jurisdiction)}: abort multipart upload of '${clip(key)}'`,
    },
    async () => {
      try {
        await r2S3Send(signer.creds, {
          accountId: ctx.cfAccountId, jurisdiction: target.jurisdiction, method: 'DELETE', bucket: target.bucket, key, query: [['uploadId', uploadId]],
        });
        return { key, aborted: true, alreadyGone: false };
      } catch (err) {
        if (err instanceof R2S3Error && err.code === 'NoSuchUpload') return { key, aborted: true, alreadyGone: true };
        return refused(ctx, signer, err);
      }
    }
  );
}

const MAX_LISTED_UPLOADS = 1000;

/** Uploads started in the bucket and neither completed nor aborted (their parts are stored and billed). */
export async function listIncompleteUploads(ctx: AccountContext, target: BucketTarget, prefix?: string): Promise<{ uploads: R2IncompleteUpload[]; truncated: boolean }> {
  const signer = await uploadSigner(ctx);
  return s3(ctx, signer, async () => {
    const query: Array<[string, string]> = [['uploads', ''], ['max-uploads', String(MAX_LISTED_UPLOADS)]];
    if (prefix) query.push(['prefix', prefix]);
    const { text } = await r2S3Send(signer.creds, { accountId: ctx.cfAccountId, jurisdiction: target.jurisdiction, method: 'GET', bucket: target.bucket, query });
    const uploads = xmlBlocks(text, 'Upload').flatMap((block) => {
      const key = xmlTag(block, 'Key');
      const uploadId = xmlTag(block, 'UploadId');
      return key && uploadId ? [{ key, uploadId, initiated: xmlTag(block, 'Initiated'), storageClass: xmlTag(block, 'StorageClass') }] : [];
    });
    return { uploads, truncated: xmlTag(text, 'IsTruncated') === 'true' };
  });
}
