import type { EnableR2SippyInput, R2SippyStatus } from '@flarehub/shared';
import { EnableR2SippySchema } from '@flarehub/shared';
import { CloudflareApiError } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, seg, type AccountContext } from './dev-platform';
import { r2S3Credentials } from './r2-multipart';
import { r2Json, type R2Jurisdiction } from './storage';
import type { Actor } from './zone-context';

/**
 * Sippy incremental migration of one bucket (`/accounts/{account_id}/r2/buckets/{bucket_name}/sippy`): while it is
 * on, a request for an object R2 does not have yet is served from the source bucket (AWS S3 or Google Cloud Storage)
 * and copied into R2. The source credentials are write-only: they go to Cloudflare once, are never stored or returned
 * by FlareHub, and never appear in audit summaries or error messages.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const obj = (value: unknown): Raw | null => (value && typeof value === 'object' ? (value as Raw) : null);

export function serializeSippy(raw: unknown): R2SippyStatus {
  const r = obj(raw) ?? {};
  const source = obj(r.source);
  const destination = obj(r.destination);
  return {
    enabled: r.enabled === true,
    source: source ? {
      provider: str(source.provider) ?? 'unknown',
      bucket: str(source.bucket),
      region: str(source.region),
      bucketUrl: str(source.bucketUrl),
      container: str(source.container),
    } : null,
    destination: destination ? {
      provider: str(destination.provider) ?? 'r2',
      account: str(destination.account),
      bucket: str(destination.bucket),
      accessKeyId: str(destination.accessKeyId),
    } : null,
  };
}

const sippyPath = (ctx: AccountContext, bucket: string) => accountPath(ctx, `/r2/buckets/${seg('bucketName', bucket)}/sippy`);
const label = (bucket: string, jurisdiction: R2Jurisdiction | undefined) =>
  jurisdiction && jurisdiction !== 'default' ? `${bucket} (${jurisdiction})` : bucket;

export async function getSippy(ctx: AccountContext, bucket: string, jurisdiction?: R2Jurisdiction): Promise<R2SippyStatus> {
  try {
    const res = await r2Json<unknown>(ctx, jurisdiction, sippyPath(ctx, bucket));
    return serializeSippy(res.result);
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404 && /bucket/i.test(err.message) && !/sippy/i.test(err.message)) {
      throw new ApiError(404, 'Bucket not found');
    }
    throw err;
  }
}

/** Runs `fn`, masking the given secrets in any Cloudflare error it raises (the client masks only the API token). */
async function masking<T>(secrets: string[], fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CloudflareApiError) {
      const errors = err.errors.map((e) => ({ code: e.code, message: sanitizeUpstreamMessage(e.message, secrets) }));
      throw new CloudflareApiError(sanitizeUpstreamMessage(err.message, secrets), err.status, errors);
    }
    throw err;
  }
}

export async function enableSippy(
  ctx: AccountContext,
  actor: Actor,
  bucket: string,
  jurisdiction: R2Jurisdiction | undefined,
  input: EnableR2SippyInput
): Promise<R2SippyStatus> {
  const parsed = EnableR2SippySchema.parse(input);
  const { source } = parsed;
  const destination = parsed.destination.mode === 'keys'
    ? { accessKeyId: parsed.destination.accessKeyId, secretAccessKey: parsed.destination.secretAccessKey }
    : await r2S3Credentials(ctx);
  const sourceBody = source.provider === 'aws'
    ? { provider: 'aws', bucket: source.bucket, region: source.region, accessKeyId: source.accessKeyId, secretAccessKey: source.secretAccessKey }
    : { provider: 'gcs', bucket: source.bucket, clientEmail: source.clientEmail, privateKey: source.privateKey };
  const secrets = [destination.secretAccessKey, source.provider === 'aws' ? source.secretAccessKey : source.privateKey];
  const from = source.provider === 'aws' ? `AWS S3 bucket ${source.bucket} (${source.region})` : `GCS bucket ${source.bucket}`;
  const writer = parsed.destination.mode === 'keys' ? `R2 access key ${destination.accessKeyId}` : 'the FlareHub API token';
  return auditedWrite(
    {
      actor, action: 'r2.sippy.enable', targetScope: `account:${ctx.cfAccountId}`, secret: ctx.auth.secret,
      summary: `R2 ${label(bucket, jurisdiction)}: enable Sippy from ${from}, writing with ${writer}`,
    },
    () => masking(secrets, async () => {
      const res = await r2Json<unknown>(ctx, jurisdiction, sippyPath(ctx, bucket), {
        method: 'PUT',
        body: { source: sourceBody, destination: { provider: 'r2', ...destination } },
      });
      const status = serializeSippy(res.result);
      // A PUT that succeeded turned Sippy on, whether or not the answer repeats the flag.
      return obj(res.result)?.enabled === undefined ? { ...status, enabled: true } : status;
    })
  );
}

export async function disableSippy(ctx: AccountContext, actor: Actor, bucket: string, jurisdiction?: R2Jurisdiction): Promise<R2SippyStatus> {
  await auditedWrite(
    {
      actor, action: 'r2.sippy.disable', targetScope: `account:${ctx.cfAccountId}`, secret: ctx.auth.secret,
      summary: `R2 ${label(bucket, jurisdiction)}: disable Sippy (objects already copied stay in R2)`,
    },
    () => r2Json(ctx, jurisdiction, sippyPath(ctx, bucket), { method: 'DELETE' })
  );
  return { enabled: false, source: null, destination: null };
}
