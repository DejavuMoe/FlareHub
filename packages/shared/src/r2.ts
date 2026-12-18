import { z } from 'zod';
import { keyed } from './validation';

/**
 * R2 beyond buckets and objects: usage against the free tier (`GET /accounts/{account_id}/r2/metrics` and the
 * GraphQL Analytics datasets `r2StorageAdaptiveGroups` / `r2OperationsAdaptiveGroups`), Sippy incremental
 * migration (`/accounts/{account_id}/r2/buckets/{bucket_name}/sippy`) and multipart uploads of large files, which
 * the FlareHub server proxies to R2's S3-compatible API so no credential ever reaches the browser.
 */

const MiB = 1024 * 1024;

// =======================================================================================
// Usage
// =======================================================================================

/**
 * What R2 gives every account each month at no cost (Standard storage only; Infrequent Access has no free tier).
 * Cloudflare does not say whether its GB is 10^9 or 2^30 bytes. 2^30 is used because FlareHub formats bytes in binary
 * units: a 10^9 limit would read "9.3 GB" beside the "10 GB" every Cloudflare page quotes.
 */
export const R2_FREE_TIER = { storageBytes: 10 * 2 ** 30, classAOperations: 1_000_000, classBOperations: 10_000_000 } as const;

/** Operations billed as Class A (writes and lists), as Cloudflare's pricing page lists them. */
export const R2_CLASS_A_ACTIONS = [
  'ListBuckets', 'PutBucket', 'ListObjects', 'PutObject', 'CopyObject', 'CompleteMultipartUpload', 'CreateMultipartUpload',
  'LifecycleStorageTierTransition', 'ListMultipartUploads', 'UploadPart', 'UploadPartCopy', 'ListParts', 'PutBucketEncryption',
  'PutBucketCors', 'PutBucketLifecycleConfiguration',
] as const;
/** Operations billed as Class B (reads). */
export const R2_CLASS_B_ACTIONS = [
  'HeadBucket', 'HeadObject', 'GetObject', 'UsageSummary', 'GetBucketEncryption', 'GetBucketLocation', 'GetBucketCors',
  'GetBucketLifecycleConfiguration',
] as const;
/** Operations R2 does not bill. */
export const R2_FREE_ACTIONS = ['DeleteObject', 'DeleteBucket', 'AbortMultipartUpload'] as const;

export type R2OperationClass = 'classA' | 'classB' | 'free' | 'other';

export function r2OperationClass(action: string): R2OperationClass {
  if ((R2_CLASS_A_ACTIONS as readonly string[]).includes(action)) return 'classA';
  if ((R2_CLASS_B_ACTIONS as readonly string[]).includes(action)) return 'classB';
  if ((R2_FREE_ACTIONS as readonly string[]).includes(action)) return 'free';
  return 'other';
}

export interface R2StorageTotals {
  objects: number;
  payloadBytes: number;
  metadataBytes: number;
}

/** Account storage by class: `published` is stored objects, `uploaded` the parts of multipart uploads not yet completed. */
export interface R2AccountStorage {
  standard: { published: R2StorageTotals; uploaded: R2StorageTotals };
  infrequentAccess: { published: R2StorageTotals; uploaded: R2StorageTotals };
}

export interface R2OperationCounts {
  classA: number;
  classB: number;
  free: number;
  other: number;
}

export interface R2BucketUsage extends R2OperationCounts {
  bucketName: string;
  /** Latest storage sample of the bucket; null when the storage dataset has none in the window. */
  objects: number | null;
  payloadBytes: number | null;
  metadataBytes: number | null;
  /** Multipart uploads in progress. */
  uploads: number | null;
}

export interface R2Usage {
  /** Month to date (UTC): the free tier is counted per calendar month. */
  period: { since: string; until: string };
  /** From `/r2/metrics`; null when that call failed (`storageError` says why). */
  storage: R2AccountStorage | null;
  storageError: string | null;
  /** From GraphQL Analytics; null when the token may not read account analytics (`analyticsError`). */
  operations: (R2OperationCounts & { byAction: Array<{ action: string; operationClass: R2OperationClass; requests: number }> }) | null;
  buckets: R2BucketUsage[];
  analyticsError: string | null;
  freeTier: typeof R2_FREE_TIER;
}

// =======================================================================================
// Sippy
// =======================================================================================

export const R2_SIPPY_SOURCE_PROVIDERS = ['aws', 'gcs'] as const;
export type R2SippySourceProvider = (typeof R2_SIPPY_SOURCE_PROVIDERS)[number];

const Secret = (max: number) => z.string().trim().min(1, { message: 'Required', ...keyed('required') }).max(max);

/** 3-255 letters, digits, `.`, `_`, `-`; a letter or digit at both ends; no `..` (Cloudflare's rule for S3 sources). */
const AwsBucket = z.string().trim().min(3).max(255)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/, 'Use letters, digits, ".", "_" and "-", starting and ending with a letter or digit')
  .refine((value) => !value.includes('..'), 'No adjacent periods');
/** Lowercase, 3-63 characters, or up to 222 for dotted names whose labels are at most 63 (Cloudflare's rule for GCS). */
const GcsBucket = z.string().trim().min(3).max(222)
  .regex(/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/, 'Use lowercase letters, digits, ".", "_" and "-", starting and ending with a letter or digit')
  .refine((value) => !value.includes('..'), 'No adjacent periods')
  .refine((value) => (value.includes('.') ? value.split('.').every((label) => label.length <= 63) : value.length <= 63), 'At most 63 characters (per dot-separated part)');

const AwsSource = z.object({
  provider: z.literal('aws'),
  bucket: AwsBucket,
  region: z.string().trim().toLowerCase().regex(/^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/, 'Use an AWS region such as us-east-1'),
  accessKeyId: z.string().trim().min(1).regex(/^[A-Za-z0-9]{16,128}$/, 'Use the Access Key ID of an IAM credential'),
  secretAccessKey: Secret(256),
}).strict();

const GcsSource = z.object({
  provider: z.literal('gcs'),
  bucket: GcsBucket,
  clientEmail: z.email().max(320),
  /** PEM private key of the service account (`private_key` of its JSON key file). */
  privateKey: Secret(8192)
    // Copied out of the JSON key file, the line breaks may still be written as `\n`.
    .transform((value) => (!value.includes('\n') && value.includes('\\n') ? value.replace(/\\n/g, '\n') : value))
    .refine((value) => /-----BEGIN (?:RSA )?PRIVATE KEY-----/.test(value), 'Paste the private_key of the service account key'),
}).strict();

/**
 * Where Sippy writes copied objects. `flarehub`: S3 credentials derived from the API token FlareHub uses for this
 * account (its id and the SHA-256 of its value, as Cloudflare documents); `keys`: an R2 API token's Access Key ID and
 * Secret Access Key, ideally scoped to this one bucket.
 */
const SippyDestination = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('flarehub') }).strict(),
  z.object({
    mode: z.literal('keys'),
    accessKeyId: z.string().trim().min(1).regex(/^[0-9a-fA-F]{32}$/, 'An R2 Access Key ID is 32 hexadecimal characters'),
    secretAccessKey: z.string().trim().min(1).regex(/^[0-9a-fA-F]{64}$/, 'An R2 Secret Access Key is 64 hexadecimal characters'),
  }).strict(),
]);

export const EnableR2SippySchema = z.object({
  source: z.discriminatedUnion('provider', [AwsSource, GcsSource]),
  destination: SippyDestination,
}).strict();
export type EnableR2SippyInput = z.input<typeof EnableR2SippySchema>;

/** Sippy as Cloudflare reports it: never with secrets (Cloudflare does not return them either). */
export interface R2SippyStatus {
  enabled: boolean;
  source: { provider: string; bucket: string | null; region: string | null; bucketUrl: string | null; container: string | null } | null;
  destination: { provider: string; account: string | null; bucket: string | null; accessKeyId: string | null } | null;
}

// =======================================================================================
// Multipart upload
// =======================================================================================

/** R2's smallest part, except the last one. */
export const R2_MULTIPART_MIN_PART_BYTES = 5 * MiB;
/** R2's most parts per upload. */
export const R2_MULTIPART_MAX_PARTS = 10_000;
/** Largest part FlareHub proxies in one request (R2 allows 5 GiB; a request this size streams through comfortably). */
export const R2_MULTIPART_MAX_PART_BYTES = 64 * MiB;
export const R2_MULTIPART_DEFAULT_PART_BYTES = 8 * MiB;
/** Files above this size go up in parts; smaller ones take the single-request upload. */
export const R2_MULTIPART_THRESHOLD_BYTES = 10 * MiB;
export const R2_MULTIPART_MAX_OBJECT_BYTES = R2_MULTIPART_MAX_PART_BYTES * R2_MULTIPART_MAX_PARTS;

/**
 * Part size and count for a file: the default part size, grown in whole MiB until the file fits in 10,000 parts.
 * Null when it would need parts above FlareHub's limit.
 */
export function planR2Multipart(size: number, partBytes = R2_MULTIPART_DEFAULT_PART_BYTES): { partBytes: number; partCount: number } | null {
  const needed = Math.ceil(size / R2_MULTIPART_MAX_PARTS / MiB) * MiB;
  const chosen = Math.max(partBytes, needed);
  if (chosen > R2_MULTIPART_MAX_PART_BYTES || size < 1) return null;
  return { partBytes: chosen, partCount: Math.max(1, Math.ceil(size / chosen)) };
}

const utf8Length = (value: string) => new TextEncoder().encode(value).byteLength;

/** An object key that can be signed for the S3 API: at most 1024 bytes, no control characters, no `.`/`..` segment. */
export const R2MultipartKey = z.string().min(1, { message: 'Required', ...keyed('required') })
  .refine((key) => utf8Length(key) <= 1024, { message: 'Object keys are at most 1024 bytes', ...keyed('tooBig') })
  .refine((key) => !/[\u0000-\u001f\u007f]/.test(key), 'Object keys cannot contain control characters')
  .refine((key) => !key.split('/').some((segment) => segment === '.' || segment === '..'), 'Object keys cannot have "." or ".." segments');

export const CreateR2MultipartSchema = z.object({
  key: R2MultipartKey,
  size: z.number().int().min(1).max(R2_MULTIPART_MAX_OBJECT_BYTES),
  contentType: z.string().max(255).regex(/^[\x20-\x7e]*$/, 'Invalid content type').optional(),
  storageClass: z.enum(['Standard', 'InfrequentAccess']).optional(),
}).strict();
export type CreateR2MultipartInput = z.input<typeof CreateR2MultipartSchema>;

export const CompleteR2MultipartSchema = z.object({
  key: R2MultipartKey,
  parts: z.array(z.object({
    partNumber: z.number().int().min(1).max(R2_MULTIPART_MAX_PARTS),
    etag: z.string().min(1).max(256).regex(/^[\x20-\x7e]+$/, 'Invalid ETag'),
  }).strict()).min(1).max(R2_MULTIPART_MAX_PARTS)
    .refine((parts) => parts.every((part, index) => index === 0 || part.partNumber > parts[index - 1]!.partNumber), {
      message: 'Parts must be listed once each, in ascending order', ...keyed('duplicate'),
    }),
}).strict();
export type CompleteR2MultipartInput = z.input<typeof CompleteR2MultipartSchema>;

export const AbortR2MultipartSchema = z.object({ key: R2MultipartKey }).strict();

/**
 * The Cloudflare permission group FlareHub grants the dedicated R2 upload token of an account connected with a
 * Global API Key ("Object Read & Write" in the dashboard), on every R2 bucket of that one account.
 */
export const R2_UPLOAD_TOKEN_PERMISSION = 'Workers R2 Storage Bucket Item Write';
/** Name of the dedicated token at Cloudflare (`<prefix> <account name>`, at most 120 characters). */
export const R2_UPLOAD_TOKEN_NAME_PREFIX = 'FlareHub R2 uploads —';

/**
 * Why Cloudflare no longer accepts a dedicated R2 upload token: `refused` (its value no longer authenticates: deleted,
 * disabled or rolled at Cloudflare), `disabled` / `expired` (as Cloudflare reports it), `mismatch` (the value now
 * verifies as another token).
 */
export const R2_UPLOAD_TOKEN_REJECTIONS = ['refused', 'disabled', 'expired', 'mismatch'] as const;
export type R2UploadTokenRejection = (typeof R2_UPLOAD_TOKEN_REJECTIONS)[number];

/**
 * The dedicated R2 upload token of an account connected with a Global API Key, without its id or value: S3 signs
 * with it, and only for multipart uploads. `rejectedAt` is set once R2 refused it and Cloudflare confirmed the token
 * no longer works; it is then unused until it is replaced.
 */
export interface R2UploadToken {
  name: string;
  permission: string;
  createdAt: number;
  createdBy: string | null;
  rejectedAt: number | null;
  rejection: R2UploadTokenRejection | null;
}

/**
 * Whether files can go up in parts on this account, which needs S3 credentials.
 * - `credential`: derived from the account's API token (id / SHA-256 of the value);
 * - `upload_token`: the account is connected with a Global API Key, which has none, and signs with a dedicated R2
 *   token created on request (`reason` is `global_key_needs_token` until it exists, `upload_token_rejected` once
 *   Cloudflare stopped accepting it).
 */
export interface R2MultipartSupport {
  available: boolean;
  reason: 'global_key_needs_token' | 'upload_token_rejected' | null;
  via: 'credential' | 'upload_token' | null;
  uploadToken: R2UploadToken | null;
  /** On a Global-API-Key account, the token a create would make (a user token of the key's user, no expiry). */
  newUploadToken: { name: string; permission: string } | null;
}

export interface R2MultipartUpload {
  key: string;
  uploadId: string;
}

export interface R2UploadedPart {
  partNumber: number;
  etag: string;
  size: number;
}

export interface R2CompletedUpload {
  key: string;
  etag: string | null;
  parts: number;
}

/** A multipart upload that was started and neither completed nor aborted: its parts are stored and billed. */
export interface R2IncompleteUpload {
  key: string;
  uploadId: string;
  initiated: string | null;
  storageClass: string | null;
}
