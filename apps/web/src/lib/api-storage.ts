/**
 * Storage (KV, D1, R2) API client — /api/accounts/:accountId/{kv,d1,r2}.
 * Supersedes the KV/D1/R2 members of `devPlatformApi` in lib/api.ts.
 */
import { api, endpoint } from './api';

// =======================================================================================
// Helpers
// =======================================================================================

function accountPath(accountId: string, suffix = '') {
  return endpoint('/accounts', accountId) + suffix;
}

function qs(params: Record<string, string | number | boolean | undefined | null>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? '?' + text : '';
}

/** Query-key roots, so a mutation can invalidate a whole product of one account. */
export const storageKeys = {
  kv: (accountId: string, ...rest: unknown[]) => ['storage', accountId, 'kv', ...rest] as const,
  d1: (accountId: string, ...rest: unknown[]) => ['storage', accountId, 'd1', ...rest] as const,
  r2: (accountId: string, ...rest: unknown[]) => ['storage', accountId, 'r2', ...rest] as const,
};

// =======================================================================================
// KV
// =======================================================================================

export const KV_JURISDICTIONS = ['eu', 'fedramp', 'us'] as const;
export type KvJurisdiction = (typeof KV_JURISDICTIONS)[number];

export interface KvNamespace {
  id: string;
  title: string;
  supportsUrlEncoding: boolean | null;
  jurisdiction?: string;
}
export interface KvKey {
  name: string;
  /** UNIX seconds. */
  expiration: number | null;
  metadata: unknown;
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
export interface KvPutInput {
  value: string;
  /** Seconds until expiry (>= 60). */
  expirationTtl?: number;
  /** Absolute expiry, UNIX seconds. */
  expiration?: number;
  metadata?: Record<string, unknown>;
}
export interface KvBulkDeleteResult {
  requested: number;
  deleted: number;
  unsuccessfulKeys: string[];
}

/** Largest value the server accepts for writes from the UI. */
export const KV_WRITE_LIMIT_BYTES = 1024 * 1024;
export const KV_METADATA_LIMIT_BYTES = 1024;
export const KV_BULK_DELETE_MAX = 1000;

const kvBase = (accountId: string, namespaceId: string) => endpoint(accountPath(accountId, '/kv'), namespaceId);

// =======================================================================================
// D1
// =======================================================================================

export const D1_LOCATION_HINTS = ['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc'] as const;
export const D1_JURISDICTIONS = ['eu', 'fedramp', 'us'] as const;
export const D1_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

export interface D1Database {
  uuid: string;
  name: string;
  version: string | null;
  createdAt: string | null;
  fileSize: number | null;
  numTables: number | null;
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
export interface D1Statement {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
  meta: D1Meta;
}
export type D1Param = string | number | boolean | null;

/** Statements the read-only console accepts (mirrors the server's guard). */
export const D1_READ_ONLY_LEADS = ['SELECT', 'PRAGMA', 'EXPLAIN', 'WITH'] as const;

const d1Base = (accountId: string, databaseId: string) => endpoint(accountPath(accountId, '/d1'), databaseId);

// =======================================================================================
// R2
// =======================================================================================

export const R2_JURISDICTIONS = ['default', 'eu', 'us', 'fedramp', 'fedramp-high'] as const;
export type R2Jurisdiction = (typeof R2_JURISDICTIONS)[number];
export const R2_LOCATION_HINTS = ['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc'] as const;
export const R2_STORAGE_CLASSES = ['Standard', 'InfrequentAccess'] as const;
export type R2StorageClass = (typeof R2_STORAGE_CLASSES)[number];
export const R2_CORS_METHODS = ['GET', 'PUT', 'POST', 'DELETE', 'HEAD'] as const;
export const R2_NOTIFICATION_ACTIONS = ['PutObject', 'CopyObject', 'DeleteObject', 'CompleteMultipartUpload', 'LifecycleDeletion'] as const;
export const R2_MIN_TLS = ['1.0', '1.1', '1.2', '1.3'] as const;
export const R2_BUCKET_PATTERN = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;
export const R2_UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024;
export const R2_DOWNLOAD_LIMIT_BYTES = 200 * 1024 * 1024;
export const R2_BULK_DELETE_MAX = 1000;

export interface R2Bucket {
  name: string;
  creationDate: string | null;
  location: string | null;
  storageClass: string | null;
  jurisdiction: string | null;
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

/** A bucket outside the default jurisdiction is addressed as `<jurisdiction>/<name>` in the `item` search param. */
export interface BucketRef {
  name: string;
  jurisdiction: R2Jurisdiction;
}
export function encodeBucketRef(ref: BucketRef): string {
  return ref.jurisdiction && ref.jurisdiction !== 'default' ? `${ref.jurisdiction}/${ref.name}` : ref.name;
}
export function decodeBucketRef(item: string): BucketRef {
  const cut = item.indexOf('/');
  if (cut < 0) return { name: item, jurisdiction: 'default' };
  return { name: item.slice(cut + 1), jurisdiction: item.slice(0, cut) as R2Jurisdiction };
}

const r2Base = (accountId: string, ref: BucketRef) => endpoint(accountPath(accountId, '/r2'), ref.name);
const jq = (ref: BucketRef, extra: Record<string, string | number | undefined> = {}) =>
  qs({ ...extra, jurisdiction: ref.jurisdiction !== 'default' ? ref.jurisdiction : undefined });

/** Reads a File as base64 (without the data-URL prefix). */
export function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.onload = () => {
      const text = String(reader.result ?? '');
      resolve(text.slice(text.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}

// =======================================================================================
// Client
// =======================================================================================

export const storageApi = {
  // ---- KV
  kvNamespaces: (accountId: string, signal?: AbortSignal) =>
    api<{ namespaces: KvNamespace[] }>(accountPath(accountId, '/kv'), { signal }),
  kvCreateNamespace: (accountId: string, input: { title: string; jurisdiction?: KvJurisdiction }) =>
    api<{ namespace: KvNamespace }>(accountPath(accountId, '/kv'), { method: 'POST', body: input }),
  kvRenameNamespace: (accountId: string, namespaceId: string, title: string) =>
    api<{ id: string; title: string }>(kvBase(accountId, namespaceId), { method: 'PUT', body: { title } }),
  kvDeleteNamespace: (accountId: string, namespaceId: string) =>
    api<{ id: string; deleted: true }>(kvBase(accountId, namespaceId), { method: 'DELETE' }),
  kvKeys: (accountId: string, namespaceId: string, params: { prefix?: string; cursor?: string; limit?: number }, signal?: AbortSignal) =>
    api<{ keys: KvKey[]; cursor: string | null }>(kvBase(accountId, namespaceId) + '/keys' + qs(params), { signal }),
  kvValue: (accountId: string, namespaceId: string, key: string, signal?: AbortSignal) =>
    api<KvValue>(endpoint(kvBase(accountId, namespaceId) + '/values', key), { signal }),
  kvPut: (accountId: string, namespaceId: string, key: string, input: KvPutInput) =>
    api<{ key: string; bytes: number }>(endpoint(kvBase(accountId, namespaceId) + '/values', key), { method: 'PUT', body: input }),
  kvDelete: (accountId: string, namespaceId: string, key: string) =>
    api<{ key: string; deleted: true }>(endpoint(kvBase(accountId, namespaceId) + '/values', key), { method: 'DELETE' }),
  kvBulkDelete: (accountId: string, namespaceId: string, keys: string[]) =>
    api<KvBulkDeleteResult>(kvBase(accountId, namespaceId) + '/bulk-delete', { method: 'POST', body: { keys } }),
  kvDownloadUrl: (accountId: string, namespaceId: string, key: string) =>
    '/api' + endpoint(kvBase(accountId, namespaceId) + '/raw', key),

  // ---- D1
  d1Databases: (accountId: string, signal?: AbortSignal) =>
    api<{ databases: D1Database[] }>(accountPath(accountId, '/d1'), { signal }),
  d1Create: (accountId: string, input: { name: string; primaryLocationHint?: string; jurisdiction?: string }) =>
    api<{ database: D1DatabaseDetail }>(accountPath(accountId, '/d1'), { method: 'POST', body: input }),
  d1Database: (accountId: string, databaseId: string, signal?: AbortSignal) =>
    api<{ database: D1DatabaseDetail }>(d1Base(accountId, databaseId), { signal }),
  d1Update: (accountId: string, databaseId: string, input: { readReplicationMode: 'auto' | 'disabled' }) =>
    api<{ database: D1DatabaseDetail }>(d1Base(accountId, databaseId), { method: 'PATCH', body: input }),
  d1Delete: (accountId: string, databaseId: string) =>
    api<{ uuid: string; deleted: true }>(d1Base(accountId, databaseId), { method: 'DELETE' }),
  d1Tables: (accountId: string, databaseId: string, signal?: AbortSignal) =>
    api<{ tables: D1Table[] }>(d1Base(accountId, databaseId) + '/tables', { signal }),
  d1RowCounts: (accountId: string, databaseId: string, signal?: AbortSignal) =>
    api<D1RowCounts>(d1Base(accountId, databaseId) + '/row-counts', { signal }),
  d1Schema: (accountId: string, databaseId: string, table: string, signal?: AbortSignal) =>
    api<D1TableSchema>(endpoint(d1Base(accountId, databaseId) + '/tables', table) + '/schema', { signal }),
  d1Rows: (
    accountId: string,
    databaseId: string,
    table: string,
    params: { limit: number; offset: number; orderBy?: string; direction?: 'asc' | 'desc' },
    signal?: AbortSignal,
  ) => api<D1Rows>(endpoint(d1Base(accountId, databaseId) + '/tables', table) + '/rows' + qs(params), { signal }),
  d1Query: (accountId: string, databaseId: string, input: { sql: string; params?: D1Param[] }) =>
    api<D1QueryResult>(d1Base(accountId, databaseId) + '/query', { method: 'POST', body: input }),
  d1Execute: (accountId: string, databaseId: string, input: { sql: string; params?: D1Param[] }) =>
    api<{ statements: D1Statement[] }>(d1Base(accountId, databaseId) + '/execute', { method: 'POST', body: { ...input, allowWrite: true } }),
  d1Bookmark: (accountId: string, databaseId: string, timestamp?: string, signal?: AbortSignal) =>
    api<{ bookmark: string | null; timestamp: string | null }>(d1Base(accountId, databaseId) + '/bookmark' + qs({ timestamp }), { signal }),
  d1Restore: (accountId: string, databaseId: string, input: { bookmark: string } | { timestamp: string }) =>
    api<{ bookmark: string | null; previousBookmark: string | null; message: string | null }>(d1Base(accountId, databaseId) + '/restore', {
      method: 'POST', body: input,
    }),

  // ---- R2 buckets
  r2Buckets: (
    accountId: string,
    params: { cursor?: string; nameContains?: string; perPage?: number; jurisdiction?: string },
    signal?: AbortSignal,
  ) => api<{ buckets: R2Bucket[]; cursor: string | null }>(accountPath(accountId, '/r2') + qs({
    ...params, jurisdiction: params.jurisdiction && params.jurisdiction !== 'default' ? params.jurisdiction : undefined,
  }), { signal }),
  r2Create: (accountId: string, input: { name: string; locationHint?: string; storageClass?: string; jurisdiction?: string }) =>
    api<{ bucket: R2Bucket }>(accountPath(accountId, '/r2'), { method: 'POST', body: input }),
  r2Bucket: (accountId: string, ref: BucketRef, signal?: AbortSignal) =>
    api<{ bucket: R2Bucket }>(r2Base(accountId, ref) + jq(ref), { signal }),
  r2UpdateStorageClass: (accountId: string, ref: BucketRef, storageClass: R2StorageClass) =>
    api<{ bucket: R2Bucket }>(r2Base(accountId, ref) + jq(ref), { method: 'PATCH', body: { storageClass } }),
  r2Delete: (accountId: string, ref: BucketRef) =>
    api<{ name: string; deleted: true }>(r2Base(accountId, ref) + jq(ref), { method: 'DELETE' }),

  // ---- R2 objects
  r2Objects: (
    accountId: string,
    ref: BucketRef,
    params: { prefix?: string; delimiter?: string; cursor?: string; perPage?: number },
    signal?: AbortSignal,
  ) => api<R2ObjectList>(r2Base(accountId, ref) + '/objects' + jq(ref, params), { signal }),
  r2DeleteObjects: (accountId: string, ref: BucketRef, keys: string[]) =>
    api<{ requested: number; deleted: number; failed: number; errors: string[] }>(r2Base(accountId, ref) + '/delete-objects' + jq(ref), {
      method: 'POST', body: { keys },
    }),
  r2DeleteObject: (accountId: string, ref: BucketRef, key: string) =>
    api<{ key: string; deleted: true }>(endpoint(r2Base(accountId, ref) + '/objects', key) + jq(ref), { method: 'DELETE' }),
  r2Upload: (accountId: string, ref: BucketRef, key: string, input: { contentBase64: string; contentType?: string; storageClass?: string }) =>
    api<{ key: string; size: number; etag: string | null; storageClass: string | null; uploaded: string | null }>(
      endpoint(r2Base(accountId, ref) + '/objects', key) + jq(ref), { method: 'PUT', body: input },
    ),
  r2DownloadUrl: (accountId: string, ref: BucketRef, key: string) =>
    '/api' + endpoint(r2Base(accountId, ref) + '/raw', key) + jq(ref),

  // ---- R2 public access
  r2ManagedDomain: (accountId: string, ref: BucketRef, signal?: AbortSignal) =>
    api<R2ManagedDomain>(r2Base(accountId, ref) + '/managed-domain' + jq(ref), { signal }),
  r2SetManagedDomain: (accountId: string, ref: BucketRef, enabled: boolean) =>
    api<R2ManagedDomain>(r2Base(accountId, ref) + '/managed-domain' + jq(ref), { method: 'PUT', body: { enabled } }),
  r2Domains: (accountId: string, ref: BucketRef, signal?: AbortSignal) =>
    api<{ bucketName: string; domains: R2CustomDomain[] }>(r2Base(accountId, ref) + '/domains' + jq(ref), { signal }),
  r2AddDomain: (accountId: string, ref: BucketRef, input: { domain: string; zoneId: string; enabled: boolean; minTls?: string }) =>
    api<{ domain: R2CustomDomain }>(r2Base(accountId, ref) + '/domains' + jq(ref), { method: 'POST', body: input }),
  r2UpdateDomain: (accountId: string, ref: BucketRef, domain: string, input: { enabled?: boolean; minTls?: string }) =>
    api<{ domain: R2CustomDomain }>(endpoint(r2Base(accountId, ref) + '/domains', domain) + jq(ref), { method: 'PUT', body: input }),
  r2RemoveDomain: (accountId: string, ref: BucketRef, domain: string) =>
    api<{ domain: string; removed: true }>(endpoint(r2Base(accountId, ref) + '/domains', domain) + jq(ref), { method: 'DELETE' }),

  // ---- R2 policies
  r2Cors: (accountId: string, ref: BucketRef, signal?: AbortSignal) =>
    api<{ rules: R2CorsRule[] }>(r2Base(accountId, ref) + '/cors' + jq(ref), { signal }),
  r2SetCors: (accountId: string, ref: BucketRef, rules: R2CorsRule[]) =>
    api<{ rules: R2CorsRule[] }>(r2Base(accountId, ref) + '/cors' + jq(ref), { method: 'PUT', body: { rules } }),
  r2Lifecycle: (accountId: string, ref: BucketRef, signal?: AbortSignal) =>
    api<{ rules: R2LifecycleRule[] }>(r2Base(accountId, ref) + '/lifecycle' + jq(ref), { signal }),
  r2SetLifecycle: (accountId: string, ref: BucketRef, rules: R2LifecycleRule[]) =>
    api<{ rules: R2LifecycleRule[] }>(r2Base(accountId, ref) + '/lifecycle' + jq(ref), { method: 'PUT', body: { rules } }),
  r2Lock: (accountId: string, ref: BucketRef, signal?: AbortSignal) =>
    api<{ rules: R2LockRule[] }>(r2Base(accountId, ref) + '/lock' + jq(ref), { signal }),
  r2SetLock: (accountId: string, ref: BucketRef, rules: R2LockRule[]) =>
    api<{ rules: R2LockRule[] }>(r2Base(accountId, ref) + '/lock' + jq(ref), { method: 'PUT', body: { rules } }),

  // ---- R2 event notifications
  r2Notifications: (accountId: string, ref: BucketRef, signal?: AbortSignal) =>
    api<{ queues: R2NotificationQueue[] }>(r2Base(accountId, ref) + '/notifications' + jq(ref), { signal }),
  r2AddNotification: (
    accountId: string,
    ref: BucketRef,
    queueId: string,
    rule: { actions: string[]; prefix?: string; suffix?: string; description?: string },
  ) => api<{ queueId: string; added: true }>(endpoint(r2Base(accountId, ref) + '/notifications', queueId) + jq(ref), { method: 'PUT', body: rule }),
  r2DeleteNotification: (accountId: string, ref: BucketRef, queueId: string, ruleIds?: string[]) =>
    api<{ queueId: string; deleted: true }>(endpoint(r2Base(accountId, ref) + '/notifications', queueId) + '/delete' + jq(ref), {
      method: 'POST', body: { ruleIds },
    }),
  queues: (accountId: string, signal?: AbortSignal) =>
    api<{ queues: Array<{ id: string; name: string }> }>(accountPath(accountId, '/r2-queues'), { signal }),
};
