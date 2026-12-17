/**
 * Storage bulk transfers — KV bulk write / preview / export / key names and D1 imports / exports
 * (`/api/accounts/:accountId/{kv,d1}/…`). Bulk deletes use `storageApi.kvBulkDelete`.
 */
import type {
  D1ExportInput, D1ImportInput, D1Transfer, KvBulkEntry, KvBulkPreview, KvBulkWriteResult, KvExport, KvKeyNames,
} from '@flarehub/shared';
import { api, endpoint } from './api';

const kvBase = (accountId: string, namespaceId: string) => endpoint(endpoint('/accounts', accountId) + '/kv', namespaceId);
const d1Base = (accountId: string, databaseId: string) => endpoint(endpoint('/accounts', accountId) + '/d1', databaseId);
const prefixQuery = (prefix: string | undefined) => (prefix ? `?prefix=${encodeURIComponent(prefix)}` : '');

export const transferKeys = {
  d1: (accountId: string, databaseId: string, ...rest: unknown[]) => ['storage', accountId, 'd1', databaseId, 'transfers', ...rest] as const,
};

export const transferApi = {
  kvPreview: (accountId: string, namespaceId: string, keys: string[]) =>
    api<KvBulkPreview>(kvBase(accountId, namespaceId) + '/bulk/preview', { method: 'POST', body: { keys } }),
  kvWrite: (accountId: string, namespaceId: string, entries: KvBulkEntry[]) =>
    api<KvBulkWriteResult>(kvBase(accountId, namespaceId) + '/bulk', { method: 'PUT', body: { entries } }),
  kvKeyNames: (accountId: string, namespaceId: string, prefix?: string, signal?: AbortSignal) =>
    api<KvKeyNames>(kvBase(accountId, namespaceId) + '/key-names' + prefixQuery(prefix), { signal }),
  kvExport: (accountId: string, namespaceId: string, prefix?: string, signal?: AbortSignal) =>
    api<KvExport>(kvBase(accountId, namespaceId) + '/export' + prefixQuery(prefix), { signal }),

  d1Transfers: (accountId: string, databaseId: string, signal?: AbortSignal) =>
    api<{ transfers: D1Transfer[] }>(d1Base(accountId, databaseId) + '/transfers', { signal }),
  d1Transfer: (accountId: string, databaseId: string, id: string, signal?: AbortSignal) =>
    api<{ transfer: D1Transfer }>(endpoint(d1Base(accountId, databaseId) + '/transfers', id), { signal }),
  d1Export: (accountId: string, databaseId: string, input: D1ExportInput) =>
    api<{ transfer: D1Transfer }>(d1Base(accountId, databaseId) + '/export', { method: 'POST', body: input }),
  d1Import: (accountId: string, databaseId: string, input: D1ImportInput) =>
    api<{ transfer: D1Transfer }>(d1Base(accountId, databaseId) + '/import', { method: 'POST', body: input }),
  d1DownloadUrl: (accountId: string, databaseId: string, id: string) =>
    '/api' + endpoint(d1Base(accountId, databaseId) + '/transfers', id) + '/download',
};
