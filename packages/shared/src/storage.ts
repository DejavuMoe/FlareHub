import { z } from 'zod';
import { KV_METADATA_MAX_BYTES, utf8Bytes } from './storage-transfer';
import { pattern } from './validation';

/** KV, D1 and R2 of an account: `/api/accounts/:accountId/{kv,d1,r2}`. */

// ---- Limits and choices -----------------------------------------------------------------------

/** Largest value accepted for writes from the UI (Cloudflare's own limit is 25 MiB). */
export const KV_WRITE_LIMIT_BYTES = 1024 * 1024;
/** Keys per bulk delete request (Cloudflare's limit); the key table's selection stays at 1,000. */
export const KV_BULK_DELETE_MAX = 10_000;
export const KV_JURISDICTIONS = ['eu', 'fedramp', 'us'] as const;
export type KvJurisdiction = (typeof KV_JURISDICTIONS)[number];

export const D1_LOCATION_HINTS = ['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc'] as const;
export const D1_JURISDICTIONS = ['eu', 'fedramp', 'us'] as const;
/** Statement text accepted by the write-capable console (D1's own statement limit is 100 KB). */
export const D1_EXECUTE_MAX_SQL_LENGTH = 100_000;

export const R2_JURISDICTIONS = ['default', 'eu', 'us', 'fedramp', 'fedramp-high'] as const;
export type R2Jurisdiction = (typeof R2_JURISDICTIONS)[number];
export const R2_LOCATION_HINTS = ['apac', 'eeur', 'enam', 'weur', 'wnam', 'oc'] as const;
export const R2_STORAGE_CLASSES = ['Standard', 'InfrequentAccess'] as const;
export type R2StorageClass = (typeof R2_STORAGE_CLASSES)[number];
export const R2_CORS_METHODS = ['GET', 'PUT', 'POST', 'DELETE', 'HEAD'] as const;
export const R2_NOTIFICATION_ACTIONS = [
  'PutObject',
  'CopyObject',
  'DeleteObject',
  'CompleteMultipartUpload',
  'LifecycleDeletion',
] as const;
export const R2_MIN_TLS = ['1.0', '1.1', '1.2', '1.3'] as const;
/** Largest object accepted for uploads through FlareHub (JSON/base64 body). */
export const R2_UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024;
/** Largest object streamed through FlareHub for downloads. */
export const R2_DOWNLOAD_LIMIT_BYTES = 200 * 1024 * 1024;
export const R2_BULK_DELETE_MAX = 1000;

// ---- KV requests ------------------------------------------------------------------------------

export const KvPutSchema = z
  .object({
    value: z
      .string()
      .refine((v) => utf8Bytes(v) <= KV_WRITE_LIMIT_BYTES, `Value must be at most ${KV_WRITE_LIMIT_BYTES} bytes`),
    /** Seconds until expiry; Cloudflare requires at least 60. */
    expirationTtl: z.number().int().min(60).max(10 * 365 * 86400).optional(),
    /** Absolute expiry (UNIX seconds); must be at least 60 seconds in the future. */
    expiration: z.number().int().positive().optional(),
    metadata: z
      .record(z.string(), z.unknown())
      .refine((m) => JSON.stringify(m).length <= KV_METADATA_MAX_BYTES, 'Metadata must serialize to at most 1024 bytes')
      .optional(),
  })
  .refine((v) => !(v.expirationTtl && v.expiration), { message: 'Use either expirationTtl or expiration', path: ['expiration'] })
  .refine((v) => !v.expiration || v.expiration >= Math.floor(Date.now() / 1000) + 60, {
    message: 'Expiration must be at least 60 seconds in the future',
    path: ['expiration'],
  });
export type KvPutInput = z.input<typeof KvPutSchema>;

export const KvNamespaceCreateSchema = z.object({
  title: z.string().trim().min(1).max(512),
  jurisdiction: z.enum(KV_JURISDICTIONS).optional(),
});
export type KvNamespaceCreateInput = z.input<typeof KvNamespaceCreateSchema>;

export const KvNamespaceRenameSchema = z.object({ title: z.string().trim().min(1).max(512) });

export const KvBulkDeleteSchema = z.object({
  keys: z.array(z.string().min(1).max(512)).min(1).max(KV_BULK_DELETE_MAX),
});

// ---- D1 requests ------------------------------------------------------------------------------

export const D1ParamSchema = z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]);
export type D1Param = z.infer<typeof D1ParamSchema>;

export const D1QuerySchema = z.object({
  sql: z.string().min(1).max(10_000),
  params: z.array(D1ParamSchema).max(100).optional(),
});
export type D1QueryInput = z.input<typeof D1QuerySchema>;

export const D1ExecuteSchema = z.object({
  sql: z.string().min(1).max(D1_EXECUTE_MAX_SQL_LENGTH),
  params: z.array(D1ParamSchema).max(100).optional(),
});

export const D1CreateSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(...pattern('d1Name')),
  primaryLocationHint: z.enum(D1_LOCATION_HINTS).optional(),
  jurisdiction: z.enum(D1_JURISDICTIONS).optional(),
});
export type D1CreateInput = z.input<typeof D1CreateSchema>;

export const D1UpdateSchema = z.object({ readReplicationMode: z.enum(['auto', 'disabled']) });
export type D1UpdateInput = z.input<typeof D1UpdateSchema>;

const IsoTimestamp = z
  .string()
  .max(64)
  .refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid timestamp');

export const D1BookmarkQuerySchema = z.object({ timestamp: IsoTimestamp.optional() });

export const D1RestoreSchema = z
  .object({ bookmark: z.string().min(1).max(256).optional(), timestamp: IsoTimestamp.optional() })
  .refine((v) => Boolean(v.bookmark) !== Boolean(v.timestamp), 'Provide either a bookmark or a timestamp');
export type D1RestoreInput = z.input<typeof D1RestoreSchema>;

// ---- R2 requests ------------------------------------------------------------------------------

export const R2JurisdictionSchema = z.enum(R2_JURISDICTIONS).optional();

export const R2BucketCreateSchema = z.object({
  name: z
    .string()
    .trim()
    .min(3)
    .max(63)
    .regex(...pattern('r2Bucket')),
  locationHint: z.enum(R2_LOCATION_HINTS).optional(),
  storageClass: z.enum(R2_STORAGE_CLASSES).optional(),
  jurisdiction: R2JurisdictionSchema,
});
export type R2BucketCreateInput = z.input<typeof R2BucketCreateSchema>;

export const R2BucketUpdateSchema = z.object({ storageClass: z.enum(R2_STORAGE_CLASSES) });

const ObjectKey = z
  .string()
  .min(1)
  .refine((k) => utf8Bytes(k) <= 1024, 'Object keys are at most 1024 bytes');

export const R2DeleteObjectsSchema = z.object({ keys: z.array(ObjectKey).min(1).max(R2_BULK_DELETE_MAX) });

export const R2UploadSchema = z.object({
  contentBase64: z
    .string()
    .max(Math.ceil((R2_UPLOAD_LIMIT_BYTES * 4) / 3) + 8)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/, 'Invalid base64 content'),
  contentType: z.string().max(255).regex(/^[\x20-\x7e]*$/, 'Invalid content type').optional(),
  storageClass: z.enum(R2_STORAGE_CLASSES).optional(),
});
export type R2UploadInput = z.input<typeof R2UploadSchema>;

const MinTls = z.enum(R2_MIN_TLS);

export const R2DomainAddSchema = z.object({
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .min(3)
    .max(253)
    .regex(...pattern('hostname')),
  zoneId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/, 'Invalid zone id'),
  enabled: z.boolean().default(true),
  minTls: MinTls.optional(),
});
export type R2DomainAddInput = z.input<typeof R2DomainAddSchema>;

export const R2DomainUpdateSchema = z
  .object({ enabled: z.boolean().optional(), minTls: MinTls.optional() })
  .refine((v) => v.enabled !== undefined || v.minTls !== undefined, 'Nothing to update');
export type R2DomainUpdateInput = z.input<typeof R2DomainUpdateSchema>;

export const R2ManagedDomainSchema = z.object({ enabled: z.boolean() });

const HeaderName = z.string().trim().min(1).max(256);

export const R2CorsSchema = z.object({
  rules: z
    .array(
      z.object({
        id: z.string().max(256).optional(),
        allowed: z.object({
          origins: z.array(z.string().trim().min(1).max(512)).min(1).max(100),
          methods: z.array(z.enum(R2_CORS_METHODS)).min(1).max(5),
          headers: z.array(HeaderName).max(100).optional(),
        }),
        exposeHeaders: z.array(HeaderName).max(100).optional(),
        maxAgeSeconds: z.number().int().min(0).max(86400).optional(),
      })
    )
    .max(100),
});

const AgeCondition = z.object({ type: z.literal('Age'), maxAge: z.number().int().min(1).max(100 * 365 * 86400) });
const DateCondition = z.object({ type: z.literal('Date'), date: IsoTimestamp });
const RuleId = z.string().trim().min(1).max(256);

export const R2LifecycleSchema = z.object({
  rules: z
    .array(
      z.object({
        id: RuleId,
        enabled: z.boolean(),
        conditions: z.object({ prefix: z.string().max(1024) }),
        deleteObjectsTransition: z.object({ condition: z.union([AgeCondition, DateCondition]) }).optional(),
        abortMultipartUploadsTransition: z.object({ condition: AgeCondition }).optional(),
        storageClassTransitions: z
          .array(z.object({ condition: z.union([AgeCondition, DateCondition]), storageClass: z.literal('InfrequentAccess') }))
          .max(10)
          .optional(),
      })
    )
    .max(1000)
    .refine((rules) => new Set(rules.map((r) => r.id)).size === rules.length, 'Rule ids must be unique'),
});

export const R2LockSchema = z.object({
  rules: z
    .array(
      z.object({
        id: RuleId,
        enabled: z.boolean(),
        prefix: z.string().max(1024).optional(),
        condition: z.union([
          z.object({ type: z.literal('Age'), maxAgeSeconds: z.number().int().min(1).max(100 * 365 * 86400) }),
          DateCondition,
          z.object({ type: z.literal('Indefinite') }),
        ]),
      })
    )
    .max(1000)
    .refine((rules) => new Set(rules.map((r) => r.id)).size === rules.length, 'Rule ids must be unique'),
});

export const R2NotificationRuleSchema = z.object({
  actions: z.array(z.enum(R2_NOTIFICATION_ACTIONS)).min(1).max(R2_NOTIFICATION_ACTIONS.length),
  prefix: z.string().max(1024).optional(),
  suffix: z.string().max(1024).optional(),
  description: z.string().max(256).optional(),
});
export type R2NotificationRuleInput = z.input<typeof R2NotificationRuleSchema>;

export const R2NotificationDeleteSchema = z.object({ ruleIds: z.array(z.string().min(1).max(256)).max(100).optional() });

// ---- KV views ---------------------------------------------------------------------------------

export interface KvNamespace {
  id: string;
  title: string;
  supportsUrlEncoding: boolean | null;
  /** Only present for namespaces restricted to a jurisdiction. */
  jurisdiction?: string;
}

export interface KvKey {
  name: string;
  /** UNIX seconds. */
  expiration: number | null;
  metadata: unknown;
}

export interface KvKeyPage {
  keys: KvKey[];
  cursor: string | null;
}

export interface KvValue {
  key: string;
  encoding: 'utf8' | 'base64';
  value: string;
  truncated: boolean;
  previewBytes: number;
  size: number | null;
  previewLimitBytes: number;
}

export interface KvBulkDeleteResult {
  requested: number;
  deleted: number;
  unsuccessfulKeys: string[];
}

// ---- D1 views ---------------------------------------------------------------------------------

export interface D1Database {
  uuid: string;
  name: string;
  version: string | null;
  createdAt: string | null;
  fileSize: number | null;
  numTables: number | null;
  /** Only present for databases restricted to a jurisdiction. */
  jurisdiction?: string;
}

export interface D1DatabaseDetail extends Omit<D1Database, 'jurisdiction'> {
  jurisdiction: string | null;
  readReplicationMode: string | null;
}

export interface D1Table {
  name: string;
  type: string;
  sql: string | null;
}

export interface D1Meta {
  duration: number | null;
  rowsRead: number | null;
  rowsWritten: number | null;
  changes: number | null;
  lastRowId: number | null;
  changedDb: boolean | null;
  sizeAfter: number | null;
  servedByRegion: string | null;
}

export interface D1RowCounts {
  counts: Record<string, number>;
  servedByRegion: string | null;
  truncated: boolean;
}

export interface D1Column {
  cid: number | null;
  name: string;
  type: string;
  notNull: boolean;
  defaultValue: string | null;
  /** Position in the primary key (1-based), 0 when not part of it. */
  primaryKey: number;
}

export interface D1Index {
  name: string;
  unique: boolean;
  origin: string | null;
  partial: boolean;
  columns: string[];
}

export interface D1ForeignKey {
  id: number | null;
  seq: number | null;
  table: string;
  from: string;
  to: string | null;
  onUpdate: string | null;
  onDelete: string | null;
}

export interface D1TableSchema {
  name: string;
  type: string;
  sql: string | null;
  columns: D1Column[];
  indexes: D1Index[];
  foreignKeys: D1ForeignKey[];
}

export interface D1Rows {
  table: string;
  columns: string[];
  rows: unknown[][];
  hasMore: boolean;
  limit: number;
  offset: number;
  meta: D1Meta;
}

/** Read-only console result (legacy `/query` endpoint: rows as objects). */
export interface D1QueryResult {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  truncated: boolean;
  meta: { duration: number | null; rowsRead: number | null; rowsWritten: number | null };
}

/** One statement of a write-capable console run (`/raw` endpoint: rows as arrays). */
export interface D1Statement {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
  meta: D1Meta;
}

export interface D1Bookmark {
  bookmark: string | null;
  timestamp: string | null;
}

export interface D1RestoreResult {
  bookmark: string | null;
  previousBookmark: string | null;
  message: string | null;
}

// ---- R2 views ---------------------------------------------------------------------------------

export interface R2Bucket {
  name: string;
  creationDate: string | null;
  location: string | null;
  storageClass: string | null;
  jurisdiction: string | null;
}

export interface R2BucketPage {
  buckets: R2Bucket[];
  cursor: string | null;
}

export interface R2Object {
  key: string;
  size: number | null;
  etag: string | null;
  lastModified: string | null;
  storageClass: string | null;
  httpMetadata: {
    contentType: string | null;
    contentEncoding: string | null;
    contentLanguage: string | null;
    contentDisposition: string | null;
    cacheControl: string | null;
    cacheExpiry: string | null;
  };
  customMetadata: Record<string, string>;
}

export interface R2ObjectList {
  objects: R2Object[];
  prefixes: string[];
  cursor: string | null;
  truncated: boolean;
}

export interface R2DeleteObjectsResult {
  requested: number;
  deleted: number;
  failed: number;
  errors: string[];
}

export interface R2UploadResult {
  key: string;
  size: number;
  etag: string | null;
  storageClass: string | null;
  uploaded: string | null;
}

export interface R2CustomDomain {
  domain: string;
  enabled: boolean | null;
  ownershipStatus: string | null;
  sslStatus: string | null;
  minTls: string | null;
  zoneId: string | null;
  zoneName: string | null;
  ciphers?: string[];
}

export interface R2ManagedDomain {
  domain: string | null;
  enabled: boolean;
  bucketId: string | null;
}

export interface R2CorsRule {
  id?: string;
  allowed: { origins: string[]; methods: string[]; headers?: string[] };
  exposeHeaders?: string[];
  maxAgeSeconds?: number;
}

export type R2AgeOrDate = { type: 'Age'; maxAge: number } | { type: 'Date'; date: string };

export interface R2LifecycleRule {
  id: string;
  enabled: boolean;
  conditions: { prefix: string };
  deleteObjectsTransition?: { condition: R2AgeOrDate };
  abortMultipartUploadsTransition?: { condition: { type: 'Age'; maxAge: number } };
  storageClassTransitions?: Array<{ condition: R2AgeOrDate; storageClass: 'InfrequentAccess' }>;
}

export type R2LockCondition = { type: 'Age'; maxAgeSeconds: number } | { type: 'Date'; date: string } | { type: 'Indefinite' };

export interface R2LockRule {
  id: string;
  enabled: boolean;
  prefix?: string;
  condition: R2LockCondition;
}

export interface R2NotificationRule {
  ruleId: string | null;
  actions: string[];
  prefix: string | null;
  suffix: string | null;
  description: string | null;
  createdAt: string | null;
}

export interface R2NotificationQueue {
  queueId: string;
  queueName: string | null;
  rules: R2NotificationRule[];
}
