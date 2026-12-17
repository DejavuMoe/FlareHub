/**
 * Vectorize API client (/api/accounts/:accountId/vectorize): indexes, their metadata indexes, and stored vectors looked
 * up by ID.
 */
import type {
  CreateVectorizeIndexInput, CreateVectorizeMetadataIndexInput, VectorizeIndex, VectorizeMetadataIndex, VectorizeOverview, VectorizeVector, VectorizeVectorIds,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { VectorizeIndex, VectorizeMetadataIndex, VectorizeOverview, VectorizeVector };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/vectorize';
const indexBase = (accountId: string, name: string) => endpoint(base(accountId) + '/indexes', name);

export const vectorizeKeys = {
  overview: (accountId: string) => ['account', accountId, 'vectorize'] as const,
  index: (accountId: string, name: string) => ['account', accountId, 'vectorize', 'index', name] as const,
  ids: (accountId: string, name: string) => ['account', accountId, 'vectorize', 'index', name, 'ids'] as const,
};

export type VectorizeIndexDetail = { index: VectorizeIndex; metadataIndexes: VectorizeMetadataIndex[] };

export const vectorizeApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<VectorizeOverview>(base(accountId), { signal }),
  detail: (accountId: string, name: string, signal?: AbortSignal) => api<VectorizeIndexDetail>(indexBase(accountId, name), { signal }),
  create: (accountId: string, input: CreateVectorizeIndexInput) => api<{ index: VectorizeIndex }>(base(accountId) + '/indexes', { method: 'POST', body: input }),
  remove: (accountId: string, name: string) => api<void>(indexBase(accountId, name), { method: 'DELETE' }),
  addMetadataIndex: (accountId: string, name: string, input: CreateVectorizeMetadataIndexInput) =>
    api<{ metadataIndex: VectorizeMetadataIndex; mutationId: string | null }>(indexBase(accountId, name) + '/metadata', { method: 'POST', body: input }),
  removeMetadataIndex: (accountId: string, name: string, propertyName: string) =>
    api<{ mutationId: string | null }>(endpoint(indexBase(accountId, name) + '/metadata', propertyName), { method: 'DELETE' }),
  ids: (accountId: string, name: string, cursor?: string, signal?: AbortSignal) =>
    api<VectorizeVectorIds>(indexBase(accountId, name) + '/vectors' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), { signal }),
  lookup: (accountId: string, name: string, ids: string[]) =>
    api<{ vectors: VectorizeVector[] }>(indexBase(accountId, name) + '/lookup', { method: 'POST', body: { ids } }),
};
