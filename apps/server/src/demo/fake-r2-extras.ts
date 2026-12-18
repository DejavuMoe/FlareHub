import { createHash } from 'node:crypto';
import { signS3, xmlBlocks, xmlEscape, xmlTag } from '../cloudflare/r2-s3';
import { ACCOUNTS, type DemoAccount } from './data';
import { r2TokenByAccessKey } from './fake-api-tokens';
import { r2Of, type R2Bucket, type R2Object } from './fake-storage';
import { fail, route, setS3Handler, type FakeRequest, type FetchLike } from './router';
import { hex, isoAgo, ms, newId, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// R2 beyond buckets and objects, on top of the bucket state of `fake-storage`:
//
// - `GET /accounts/{account_id}/r2/metrics`: storage per class, `uploaded` counting incomplete multipart uploads;
// - Sippy (`/r2/buckets/{bucket_name}/sippy`): credentials are checked and kept out of every answer; a source bucket
//   named `private-…` is refused as unreadable, like Cloudflare refuses a source it cannot list;
// - the GraphQL datasets `r2OperationsAdaptiveGroups` / `r2StorageAdaptiveGroups` (see `answerR2Analytics`);
// - R2's S3 endpoint for multipart uploads: SigV4 is verified with the credential derived from the account's API
//   token or from a token issued through the fake token API with R2 object write on the bucket (token id / SHA-256
//   of the token; how a Global-API-Key account uploads), and parts follow R2's rules: 1-10,000, every part but the last at least
//   5 MiB (`fakeS3Limits`, lowered by tests), ETags checked on completion, S3 XML errors.
//
// Seeded buckets report more than the sample objects the browser lists (`BASELINE`), so the usage page has numbers
// near the free tier. Error codes of the REST routes are the fake's own.
// ---------------------------------------------------------------------------------------

const MiB = 1024 * 1024;
const DAY = 86_400_000;

/** R2's rules for parts; tests lower the minimum to keep their parts small. */
export const fakeS3Limits = { minPartBytes: 5 * MiB, maxPartBytes: 5 * 1024 * MiB, maxParts: 10_000 };

/** What a seeded bucket stores beyond the objects the fake lists. */
const BASELINE: Record<string, { objects: number; bytes: number }> = {
  'northwind-assets': { objects: 14_200, bytes: 5_100_000_000 },
  'northwind-logs': { objects: 48_000, bytes: 2_300_000_000 },
  'northwind-backups': { objects: 410, bytes: 38_000_000_000 },
  'aurora-media': { objects: 2_300, bytes: 1_800_000_000 },
};

/** Requests per day by action, per seeded bucket; other buckets get `GENERIC_RATES`. */
const DAILY_RATES: Record<string, Record<string, number>> = {
  'northwind-assets': { GetObject: 380_000, HeadObject: 40_000, PutObject: 1_200, ListObjects: 900, CopyObject: 10, DeleteObject: 150 },
  'northwind-backups': {
    PutObject: 2_400, CreateMultipartUpload: 30, UploadPart: 900, CompleteMultipartUpload: 30, ListObjects: 200, GetObject: 50,
    LifecycleStorageTierTransition: 100, DeleteObject: 2_300,
  },
  'northwind-logs': { PutObject: 25_000, ListObjects: 2_000, GetObject: 3_000, HeadObject: 800, DeleteObject: 24_000 },
  'aurora-media': { GetObject: 61_000, HeadObject: 5_200, PutObject: 140, ListObjects: 300 },
};
const GENERIC_RATES = { GetObject: 500, PutObject: 50, ListObjects: 20 };

// =======================================================================================
// Multipart state
// =======================================================================================

interface Part {
  etag: string;
  md5: Buffer;
  size: number;
  /** Kept for small parts only, so a completed upload made of them can be downloaded byte for byte. */
  bytes?: Uint8Array;
}

interface Upload {
  uploadId: string;
  bucket: string;
  key: string;
  storageClass: string;
  contentType: string;
  initiated: string;
  parts: Map<number, Part>;
}

const uploadStates = new Map<string, Upload[]>();

function uploadsOf(account: DemoAccount): Upload[] {
  let uploads = uploadStates.get(account.id);
  if (!uploads) {
    uploads = [];
    // A weekly export whose upload was interrupted nine days ago: three 8 MiB parts, stored and billed until aborted.
    if (account.key === 'northwind') {
      const parts = new Map<number, Part>();
      for (const n of [1, 2, 3]) {
        const md5 = createHash('md5').update(`seed-part:${n}`).digest();
        parts.set(n, { etag: `"${md5.toString('hex')}"`, md5, size: 8 * MiB });
      }
      uploads.push({
        uploadId: `seed-${hex('r2-upload:northwind-backups:weekly', 40)}`, bucket: 'northwind-backups', key: 'weekly/2026-W48-full.tar.zst',
        storageClass: 'InfrequentAccess', contentType: 'application/zstd', initiated: isoAgo(ms.days(9)), parts,
      });
    }
    uploadStates.set(account.id, uploads);
  }
  return uploads;
}

// =======================================================================================
// Metrics and analytics
// =======================================================================================

function bucketStorage(bucket: R2Bucket) {
  const base = BASELINE[bucket.name] ?? { objects: 0, bytes: 0 };
  let bytes = base.bytes;
  let metadata = base.objects * 180;
  for (const object of bucket.objects.values()) {
    bytes += object.size;
    metadata += 180 + Buffer.byteLength(object.key);
  }
  return { objects: base.objects + bucket.objects.size, bytes, metadata };
}

function metrics(account: DemoAccount) {
  const zero = () => ({ objects: 0, payloadSize: 0, metadataSize: 0 });
  const result = {
    standard: { published: zero(), uploaded: zero() },
    infrequentAccess: { published: zero(), uploaded: zero() },
  };
  for (const bucket of r2Of(account).values()) {
    const target = bucket.storageClass === 'InfrequentAccess' ? result.infrequentAccess : result.standard;
    const stored = bucketStorage(bucket);
    target.published.objects += stored.objects;
    target.published.payloadSize += stored.bytes;
    target.published.metadataSize += stored.metadata;
  }
  for (const upload of uploadsOf(account)) {
    const target = upload.storageClass === 'InfrequentAccess' ? result.infrequentAccess : result.standard;
    target.uploaded.objects += 1;
    for (const part of upload.parts.values()) target.uploaded.payloadSize += part.size;
    target.uploaded.metadataSize += 180;
  }
  return result;
}

function parseTime(value: unknown, fallback: number): number {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

const alias = (query: string, dataset: string) => new RegExp(`(\\w+)\\s*:\\s*${dataset}\\b`).exec(query)?.[1] ?? dataset;

/**
 * GraphQL answer for the R2 datasets of an account query, or null when the query asks for neither. Operations are
 * the daily rates times the days of the requested window; storage is the bucket's current state (newest sample
 * first) and one smaller sample a day older.
 */
export function answerR2Analytics(account: DemoAccount, query: string, variables: Record<string, unknown>): unknown {
  const wantsOps = query.includes('r2OperationsAdaptiveGroups');
  const wantsStorage = query.includes('r2StorageAdaptiveGroups');
  if (!wantsOps && !wantsStorage) return null;
  if (variables.accountTag !== account.id) return { data: { viewer: { accounts: [] } }, errors: null };
  const now = Date.now();
  const until = parseTime(variables.until, now);
  const since = parseTime(variables.since, until - DAY);
  const days = Math.max(0, (until - since) / DAY);
  const buckets = [...r2Of(account).values()];
  const data: Record<string, unknown[]> = {};
  if (wantsOps) {
    data[alias(query, 'r2OperationsAdaptiveGroups')] = buckets.flatMap((bucket) =>
      Object.entries(DAILY_RATES[bucket.name] ?? GENERIC_RATES).map(([actionType, perDay]) => ({
        sum: { requests: Math.round(perDay * days) },
        dimensions: { actionType, bucketName: bucket.name },
      })));
  }
  if (wantsStorage) {
    const hour = new Date(Math.floor(until / 3_600_000) * 3_600_000);
    data[alias(query, 'r2StorageAdaptiveGroups')] = buckets.flatMap((bucket) => {
      const stored = bucketStorage(bucket);
      const uploads = uploadsOf(account).filter((upload) => upload.bucket === bucket.name).length;
      const sample = (at: Date, scale: number) => ({
        max: { objectCount: Math.round(stored.objects * scale), uploadCount: uploads, payloadSize: Math.round(stored.bytes * scale), metadataSize: Math.round(stored.metadata * scale) },
        dimensions: { bucketName: bucket.name, datetime: at.toISOString() },
      });
      return [sample(hour, 1), sample(new Date(hour.getTime() - DAY), 0.98)];
    }).sort((a, b) => b.dimensions.datetime.localeCompare(a.dimensions.datetime));
  }
  return { data: { viewer: { accounts: [data] } }, errors: null };
}

// =======================================================================================
// Sippy
// =======================================================================================

interface SippyConfig {
  source: { provider: string; bucket: string; region?: string };
  accessKeyId: string;
}

const sippyStates = new Map<string, Map<string, SippyConfig>>();

function sippyOf(account: DemoAccount): Map<string, SippyConfig> {
  let state = sippyStates.get(account.id);
  if (!state) {
    state = new Map();
    // Northwind's assets were moved from S3 and Sippy still fills in what was not copied yet.
    if (account.key === 'northwind') {
      state.set('northwind-assets', { source: { provider: 'aws', bucket: 'northwind-legacy-assets', region: 'us-east-1' }, accessKeyId: account.credential.tokenId });
    }
    sippyStates.set(account.id, state);
  }
  return state;
}

function existingBucket(req: FakeRequest): R2Bucket {
  const bucket = r2Of(req.account).get(req.params.bucketName ?? '');
  const jurisdiction = req.headers.get('cf-r2-jurisdiction') ?? 'default';
  if (!bucket || bucket.jurisdiction !== jurisdiction) fail(404, 10006, 'The specified bucket does not exist.');
  return bucket;
}

const sippyJson = (account: DemoAccount, bucket: string, config: SippyConfig | undefined) => (config ? {
  enabled: true,
  source: { provider: config.source.provider, bucket: config.source.bucket, region: config.source.region ?? null, bucketUrl: null, container: null },
  destination: { provider: 'r2', account: account.id, bucket, accessKeyId: config.accessKeyId },
} : { enabled: false });

const text = (value: unknown, max = 8192) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

/** Checks a Sippy body the way Cloudflare does; returns the configuration to keep (without secrets). */
function validatedSippy(account: DemoAccount, body: unknown): SippyConfig {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, any>;
  const source = (input.source && typeof input.source === 'object' ? input.source : {}) as Record<string, unknown>;
  const destination = (input.destination && typeof input.destination === 'object' ? input.destination : {}) as Record<string, unknown>;
  if (source.provider === 'aws') {
    if (!text(source.bucket, 255) || !text(source.region, 32) || !text(source.accessKeyId, 128) || !text(source.secretAccessKey, 256)) {
      fail(400, 10061, 'source requires bucket, region, accessKeyId and secretAccessKey for AWS');
    }
  } else if (source.provider === 'gcs') {
    if (!text(source.bucket, 222) || !text(source.clientEmail, 320) || !text(source.privateKey)) {
      fail(400, 10061, 'source requires bucket, clientEmail and privateKey for GCS');
    }
  } else {
    fail(400, 10060, 'source.provider must be one of aws, gcs, s3, azure');
  }
  if (destination.provider !== 'r2' || !text(destination.accessKeyId, 64) || !text(destination.secretAccessKey, 128)) {
    fail(400, 10062, 'destination requires provider r2, accessKeyId and secretAccessKey');
  }
  // A key pair made from the account's own token must match it; any other well-formed R2 key pair is accepted.
  const derived = account.credential.authType !== 'global_key' && destination.accessKeyId === account.credential.tokenId;
  if (derived && destination.secretAccessKey !== createHash('sha256').update(account.credential.secret).digest('hex')) {
    fail(403, 10064, 'The destination credentials are not valid');
  }
  if (!derived && (!/^[0-9a-f]{32}$/i.test(String(destination.accessKeyId)) || !/^[0-9a-f]{64}$/i.test(String(destination.secretAccessKey)))) {
    fail(403, 10064, 'The destination credentials are not valid');
  }
  if (String(source.bucket).startsWith('private-')) fail(400, 10063, 'Sippy could not list the source bucket with the given credentials');
  return {
    source: { provider: String(source.provider), bucket: String(source.bucket), ...(source.provider === 'aws' ? { region: String(source.region) } : {}) },
    accessKeyId: String(destination.accessKeyId),
  };
}

// =======================================================================================
// S3 endpoint
// =======================================================================================

const XML = { 'Content-Type': 'application/xml' };

function s3Error(status: number, code: string, message: string): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${xmlEscape(message)}</Message></Error>`, { status, headers: XML });
}

function xml(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status, headers: { ...XML, ...headers } });
}

async function readAll(body: BodyInit | null | undefined): Promise<Uint8Array> {
  if (body === undefined || body === null) return new Uint8Array(0);
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof ReadableStream) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of body as ReadableStream<Uint8Array>) chunks.push(chunk);
    return Buffer.concat(chunks);
  }
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/**
 * The account whose token the request was signed with, when the signature verifies: the demo credential's own API
 * token, or a token issued through the fake token API (`writes` then says which buckets its policies reach).
 */
function authenticate(method: string, url: URL, headers: Headers): { account: DemoAccount; writes: (bucket: string, jurisdiction: string) => boolean } | Response {
  const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/auto\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(headers.get('authorization') ?? '');
  if (!auth) return s3Error(401, 'Unauthorized', 'Missing or malformed authorization');
  const [, accessKeyId, , signedHeaders, signature] = auth;
  const own = ACCOUNTS.find((candidate) => candidate.credential.authType !== 'global_key' && candidate.credential.tokenId === accessKeyId);
  const issued = own ? null : r2TokenByAccessKey(accessKeyId!);
  const account = own ?? issued?.account;
  if (!account) return s3Error(403, 'InvalidAccessKeyId', 'The access key ID you provided does not exist in our records.');
  const tokenValue = own ? own.credential.secret : issued!.value;
  const amzDate = headers.get('x-amz-date') ?? '';
  const when = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate);
  if (!when) return s3Error(403, 'AccessDenied', 'Missing x-amz-date');
  const now = new Date(Date.UTC(+when[1]!, +when[2]! - 1, +when[3]!, +when[4]!, +when[5]!, +when[6]!));
  const names = signedHeaders!.split(';').filter((name) => !['host', 'x-amz-date', 'x-amz-content-sha256'].includes(name));
  const query = [...url.searchParams.entries()];
  const expected = signS3(
    { accessKeyId: accessKeyId!, secretAccessKey: createHash('sha256').update(tokenValue).digest('hex') },
    {
      method, host: url.hostname, path: url.pathname, query, now,
      headers: Object.fromEntries(names.map((name) => [name, headers.get(name) ?? ''])),
      payloadHash: headers.get('x-amz-content-sha256') ?? '',
    }
  ).authorization;
  if (!expected?.endsWith(`Signature=${signature}`)) {
    return s3Error(403, 'SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided.');
  }
  if (!url.hostname.startsWith(`${account.id}.`)) return s3Error(403, 'AccessDenied', 'Access Denied');
  return { account, writes: issued ? issued.writes : () => true };
}

function lockedObject(bucket: R2Bucket, key: string): boolean {
  const existing = bucket.objects.get(key);
  if (!existing) return false;
  const age = (Date.now() - Date.parse(existing.lastModified)) / 1000;
  return bucket.lock.some((rule) => {
    if (!rule.enabled || !key.startsWith(String(rule.prefix ?? ''))) return false;
    const condition = rule.condition ?? {};
    return condition.type === 'Indefinite'
      || (condition.type === 'Age' && age < Number(condition.maxAgeSeconds))
      || (condition.type === 'Date' && Date.now() < Date.parse(String(condition.date)));
  });
}

const fakeS3: FetchLike = async (input, init) => {
  const url = new URL(input);
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  const caller = authenticate(method, url, headers);
  if (caller instanceof Response) return caller;
  const { account } = caller;

  const jurisdiction = /^[0-9a-f]{32}\.([a-z-]+)\.r2\.cloudflarestorage\.com$/.exec(url.hostname)?.[1] ?? 'default';
  const [bucketSegment, ...keySegments] = url.pathname.slice(1).split('/');
  const bucket = r2Of(account).get(decodeURIComponent(bucketSegment ?? ''));
  if (!bucket || bucket.jurisdiction !== jurisdiction) return s3Error(404, 'NoSuchBucket', 'The specified bucket does not exist.');
  if (!caller.writes(bucket.name, jurisdiction)) return s3Error(403, 'AccessDenied', 'Access Denied');
  const key = keySegments.map(decodeURIComponent).join('/');
  const q = url.searchParams;
  const uploads = uploadsOf(account);
  const findUpload = () => uploads.find((u) => u.uploadId === q.get('uploadId') && u.bucket === bucket.name && u.key === key);

  // ListMultipartUploads
  if (method === 'GET' && !key && q.has('uploads')) {
    const prefix = q.get('prefix') ?? '';
    const max = Math.min(1000, Math.max(1, Number(q.get('max-uploads')) || 1000));
    const listed = uploads.filter((u) => u.bucket === bucket.name && u.key.startsWith(prefix)).sort((a, b) => a.key.localeCompare(b.key));
    const page = listed.slice(0, max);
    return xml(`<ListMultipartUploadsResult><Bucket>${xmlEscape(bucket.name)}</Bucket><Prefix>${xmlEscape(prefix)}</Prefix><MaxUploads>${max}</MaxUploads><IsTruncated>${listed.length > max}</IsTruncated>${page
      .map((u) => `<Upload><Key>${xmlEscape(u.key)}</Key><UploadId>${xmlEscape(u.uploadId)}</UploadId><StorageClass>${u.storageClass === 'InfrequentAccess' ? 'STANDARD_IA' : 'STANDARD'}</StorageClass><Initiated>${u.initiated}</Initiated></Upload>`)
      .join('')}</ListMultipartUploadsResult>`);
  }
  if (!key) return s3Error(501, 'NotImplemented', 'The demo answers multipart upload operations only.');
  if (Buffer.byteLength(key) > 1024) return s3Error(400, 'KeyTooLongError', 'Your key is too long.');

  // CreateMultipartUpload
  if (method === 'POST' && q.has('uploads')) {
    const sc = headers.get('x-amz-storage-class');
    if (sc && sc !== 'STANDARD' && sc !== 'STANDARD_IA') return s3Error(400, 'InvalidStorageClass', 'The storage class you specified is not valid.');
    const upload: Upload = {
      uploadId: newId(`r2-upload:${bucket.name}:${key}`, 48), bucket: bucket.name, key,
      storageClass: sc === 'STANDARD_IA' ? 'InfrequentAccess' : sc === 'STANDARD' ? 'Standard' : bucket.storageClass,
      contentType: headers.get('content-type') ?? 'application/octet-stream', initiated: nowIso(), parts: new Map(),
    };
    uploads.push(upload);
    return xml(`<InitiateMultipartUploadResult><Bucket>${xmlEscape(bucket.name)}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${upload.uploadId}</UploadId></InitiateMultipartUploadResult>`);
  }

  // UploadPart
  if (method === 'PUT' && q.has('uploadId') && q.has('partNumber')) {
    const partNumber = Number(q.get('partNumber'));
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > fakeS3Limits.maxParts) {
      return s3Error(400, 'InvalidArgument', `Part number must be an integer between 1 and ${fakeS3Limits.maxParts}, inclusive`);
    }
    const upload = findUpload();
    const bytes = await readAll(init?.body);
    if (!upload) return s3Error(404, 'NoSuchUpload', 'The specified multipart upload does not exist.');
    const declared = Number(headers.get('content-length'));
    if (!Number.isFinite(declared)) return s3Error(411, 'MissingContentLength', 'You must provide the Content-Length HTTP header.');
    if (declared !== bytes.byteLength) return s3Error(400, 'IncompleteBody', 'You did not provide the number of bytes specified by the Content-Length HTTP header.');
    if (bytes.byteLength > fakeS3Limits.maxPartBytes) return s3Error(400, 'EntityTooLarge', 'Your proposed upload exceeds the maximum allowed object size.');
    const md5 = createHash('md5').update(bytes).digest();
    const etag = `"${md5.toString('hex')}"`;
    upload.parts.set(partNumber, { etag, md5, size: bytes.byteLength, ...(bytes.byteLength <= MiB ? { bytes } : {}) });
    return new Response(null, { status: 200, headers: { ETag: etag } });
  }

  // CompleteMultipartUpload
  if (method === 'POST' && q.has('uploadId')) {
    const upload = findUpload();
    if (!upload) return s3Error(404, 'NoSuchUpload', 'The specified multipart upload does not exist.');
    const body = new TextDecoder().decode(await readAll(init?.body));
    const listed = xmlBlocks(body, 'Part').map((block) => ({ partNumber: Number(xmlTag(block, 'PartNumber')), etag: xmlTag(block, 'ETag') ?? '' }));
    if (!listed.length) return s3Error(400, 'MalformedXML', 'The XML you provided was not well-formed or did not validate against our published schema.');
    for (const [index, part] of listed.entries()) {
      if (index > 0 && part.partNumber <= listed[index - 1]!.partNumber) return s3Error(400, 'InvalidPartOrder', 'The list of parts was not in ascending order.');
      const stored = upload.parts.get(part.partNumber);
      const quoted = part.etag.startsWith('"') ? part.etag : `"${part.etag}"`;
      if (!stored || stored.etag !== quoted) return s3Error(400, 'InvalidPart', `One or more of the specified parts could not be found (part ${part.partNumber}).`);
      if (index < listed.length - 1 && stored.size < fakeS3Limits.minPartBytes) {
        return s3Error(400, 'EntityTooSmall', 'Your proposed upload is smaller than the minimum allowed object size.');
      }
    }
    if (lockedObject(bucket, key)) return s3Error(403, 'AccessDenied', 'The object is protected by a bucket lock rule and cannot be overwritten.');
    const parts = listed.map((part) => upload.parts.get(part.partNumber)!);
    const size = parts.reduce((sum, part) => sum + part.size, 0);
    const etag = `${createHash('md5').update(Buffer.concat(parts.map((part) => part.md5))).digest('hex')}-${parts.length}`;
    const object: R2Object = {
      key, size, etag, lastModified: nowIso(), storageClass: upload.storageClass,
      httpMetadata: { contentType: upload.contentType }, customMetadata: {},
      ...(parts.every((part) => part.bytes) ? { body: Buffer.concat(parts.map((part) => part.bytes!)) } : {}),
    };
    bucket.objects.set(key, object);
    uploads.splice(uploads.indexOf(upload), 1);
    return xml(`<CompleteMultipartUploadResult><Location>${xmlEscape(`https://${url.hostname}/${bucket.name}/${key}`)}</Location><Bucket>${xmlEscape(bucket.name)}</Bucket><Key>${xmlEscape(key)}</Key><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`);
  }

  // AbortMultipartUpload
  if (method === 'DELETE' && q.has('uploadId')) {
    const upload = findUpload();
    if (!upload) return s3Error(404, 'NoSuchUpload', 'The specified multipart upload does not exist.');
    uploads.splice(uploads.indexOf(upload), 1);
    return new Response(null, { status: 204 });
  }

  return s3Error(501, 'NotImplemented', 'The demo answers multipart upload operations only.');
};

/** The incomplete uploads of an account (tests restore the seeded state with it). */
export function fakeMultipartUploads(account: DemoAccount): Array<{ bucket: string; key: string; uploadId: string }> {
  return uploadsOf(account).map(({ bucket, key, uploadId }) => ({ bucket, key, uploadId }));
}

export function registerR2ExtrasRoutes(): void {
  route('GET', '/accounts/:accountId/r2/metrics', (req) => metrics(req.account));

  const sippy = '/accounts/:accountId/r2/buckets/:bucketName/sippy';
  route('GET', sippy, (req) => {
    const bucket = existingBucket(req);
    return sippyJson(req.account, bucket.name, sippyOf(req.account).get(bucket.name));
  });
  route('PUT', sippy, (req) => {
    const bucket = existingBucket(req);
    const config = validatedSippy(req.account, req.body);
    sippyOf(req.account).set(bucket.name, config);
    return sippyJson(req.account, bucket.name, config);
  });
  route('DELETE', sippy, (req) => {
    const bucket = existingBucket(req);
    sippyOf(req.account).delete(bucket.name);
    return { enabled: false };
  });

  setS3Handler(fakeS3);
}
