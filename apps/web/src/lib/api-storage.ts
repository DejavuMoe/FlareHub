/**
 * Storage (KV, D1, R2) API client — /api/accounts/:accountId/{kv,d1,r2}.
 * Supersedes the KV/D1/R2 members of `devPlatformApi` in lib/api.ts.
 */
import type {
  D1Bookmark, D1Column, D1CreateInput, D1Database, D1DatabaseDetail, D1ForeignKey, D1Index, D1Meta, D1Param, D1QueryInput, D1QueryResult,
  D1RestoreInput, D1RestoreResult, D1RowCounts, D1Rows, D1Statement, D1Table, D1TableSchema, D1UpdateInput, KvBulkDeleteResult, KvKey, KvKeyPage,
  KvNamespace, KvNamespaceCreateInput, KvPutInput, KvValue, R2AgeOrDate, R2Bucket, R2BucketCreateInput, R2BucketPage, R2CorsRule, R2CustomDomain,
  R2DeleteObjectsResult, R2DomainAddInput, R2DomainUpdateInput, R2Jurisdiction, R2LifecycleRule, R2LockCondition, R2LockRule, R2ManagedDomain,
  R2NotificationQueue, R2NotificationRule, R2NotificationRuleInput, R2Object, R2ObjectList, R2StorageClass, R2UploadInput, R2UploadResult,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type {
  D1Column, D1Database, D1DatabaseDetail, D1ForeignKey, D1Index, D1Meta, D1Param, D1QueryResult, D1RowCounts, D1Rows, D1Statement, D1Table,
  D1TableSchema, KvBulkDeleteResult, KvKey, KvNamespace, KvPutInput, KvValue, R2AgeOrDate, R2Bucket, R2CorsRule, R2CustomDomain, R2Jurisdiction,
  R2LifecycleRule, R2LockCondition, R2LockRule, R2ManagedDomain, R2NotificationQueue, R2NotificationRule, R2Object, R2ObjectList, R2StorageClass,
};
export type { KvJurisdiction } from '@flarehub/shared';
export {
  D1_JURISDICTIONS, D1_LOCATION_HINTS, KV_JURISDICTIONS, KV_METADATA_MAX_BYTES as KV_METADATA_LIMIT_BYTES, KV_WRITE_LIMIT_BYTES, R2_BULK_DELETE_MAX,
  R2_CORS_METHODS, R2_DOWNLOAD_LIMIT_BYTES, R2_JURISDICTIONS, R2_MIN_TLS, R2_NOTIFICATION_ACTIONS, R2_STORAGE_CLASSES, R2_UPLOAD_LIMIT_BYTES,
} from '@flarehub/shared';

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

/** Keys the key table selects (and deletes) at once; the server accepts up to the shared KV_BULK_DELETE_MAX. */
export const KV_BULK_DELETE_MAX = 1000;

const kvBase = (accountId: string, namespaceId: string) => endpoint(accountPath(accountId, '/kv'), namespaceId);

// =======================================================================================
// D1
// =======================================================================================

/** Statements the read-only console accepts (mirrors the server's guard). */
export const D1_READ_ONLY_LEADS = ['SELECT', 'PRAGMA', 'EXPLAIN', 'WITH'] as const;

const d1Base = (accountId: string, databaseId: string) => endpoint(accountPath(accountId, '/d1'), databaseId);

// =======================================================================================
// R2
// =======================================================================================

/** Location hints in the order the create dialog lists them. */
export const R2_LOCATION_HINTS = ['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc'] as const;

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
  kvCreateNamespace: (accountId: string, input: KvNamespaceCreateInput) =>
    api<{ namespace: KvNamespace }>(accountPath(accountId, '/kv'), { method: 'POST', body: input }),
  kvRenameNamespace: (accountId: string, namespaceId: string, title: string) =>
    api<{ id: string; title: string }>(kvBase(accountId, namespaceId), { method: 'PUT', body: { title } }),
  kvDeleteNamespace: (accountId: string, namespaceId: string) =>
    api<{ id: string; deleted: true }>(kvBase(accountId, namespaceId), { method: 'DELETE' }),
  kvKeys: (accountId: string, namespaceId: string, params: { prefix?: string; cursor?: string; limit?: number }, signal?: AbortSignal) =>
    api<KvKeyPage>(kvBase(accountId, namespaceId) + '/keys' + qs(params), { signal }),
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
  d1Create: (accountId: string, input: D1CreateInput) =>
    api<{ database: D1DatabaseDetail }>(accountPath(accountId, '/d1'), { method: 'POST', body: input }),
  d1Database: (accountId: string, databaseId: string, signal?: AbortSignal) =>
    api<{ database: D1DatabaseDetail }>(d1Base(accountId, databaseId), { signal }),
  d1Update: (accountId: string, databaseId: string, input: D1UpdateInput) =>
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
  d1Query: (accountId: string, databaseId: string, input: D1QueryInput) =>
    api<D1QueryResult>(d1Base(accountId, databaseId) + '/query', { method: 'POST', body: input }),
  d1Execute: (accountId: string, databaseId: string, input: D1QueryInput) =>
    api<{ statements: D1Statement[] }>(d1Base(accountId, databaseId) + '/execute', { method: 'POST', body: { ...input, allowWrite: true } }),
  d1Bookmark: (accountId: string, databaseId: string, timestamp?: string, signal?: AbortSignal) =>
    api<D1Bookmark>(d1Base(accountId, databaseId) + '/bookmark' + qs({ timestamp }), { signal }),
  d1Restore: (accountId: string, databaseId: string, input: D1RestoreInput) =>
    api<D1RestoreResult>(d1Base(accountId, databaseId) + '/restore', {
      method: 'POST', body: input,
    }),

  // ---- R2 buckets
  r2Buckets: (
    accountId: string,
    params: { cursor?: string; nameContains?: string; perPage?: number; jurisdiction?: string },
    signal?: AbortSignal,
  ) => api<R2BucketPage>(accountPath(accountId, '/r2') + qs({
    ...params, jurisdiction: params.jurisdiction && params.jurisdiction !== 'default' ? params.jurisdiction : undefined,
  }), { signal }),
  r2Create: (accountId: string, input: R2BucketCreateInput) =>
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
    api<R2DeleteObjectsResult>(r2Base(accountId, ref) + '/delete-objects' + jq(ref), {
      method: 'POST', body: { keys },
    }),
  r2DeleteObject: (accountId: string, ref: BucketRef, key: string) =>
    api<{ key: string; deleted: true }>(endpoint(r2Base(accountId, ref) + '/objects', key) + jq(ref), { method: 'DELETE' }),
  r2Upload: (accountId: string, ref: BucketRef, key: string, input: R2UploadInput) =>
    api<R2UploadResult>(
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
  r2AddDomain: (accountId: string, ref: BucketRef, input: R2DomainAddInput) =>
    api<{ domain: R2CustomDomain }>(r2Base(accountId, ref) + '/domains' + jq(ref), { method: 'POST', body: input }),
  r2UpdateDomain: (accountId: string, ref: BucketRef, domain: string, input: R2DomainUpdateInput) =>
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
    rule: R2NotificationRuleInput,
  ) => api<{ queueId: string; added: true }>(endpoint(r2Base(accountId, ref) + '/notifications', queueId) + jq(ref), { method: 'PUT', body: rule }),
  r2DeleteNotification: (accountId: string, ref: BucketRef, queueId: string, ruleIds?: string[]) =>
    api<{ queueId: string; deleted: true }>(endpoint(r2Base(accountId, ref) + '/notifications', queueId) + '/delete' + jq(ref), {
      method: 'POST', body: { ruleIds },
    }),
  queues: (accountId: string, signal?: AbortSignal) =>
    api<{ queues: Array<{ id: string; name: string }> }>(accountPath(accountId, '/r2-queues'), { signal }),
};
