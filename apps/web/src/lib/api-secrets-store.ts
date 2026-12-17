/**
 * Secrets Store API client (/api/accounts/:accountId/secrets-store): stores and their secrets. Values go up on create
 * and rotate and never come back.
 */
import type {
  CreateSecretInput, DuplicateSecretInput, SecretStore, SecretsStoreOverview, StoredSecret, UpdateSecretInput,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { SecretStore, SecretsStoreOverview, StoredSecret };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/secrets-store';
const secretsBase = (accountId: string, storeId: string) => endpoint(base(accountId) + '/stores', storeId) + '/secrets';
const secretBase = (accountId: string, storeId: string, id: string) => endpoint(secretsBase(accountId, storeId), id);

export const secretsStoreKeys = {
  overview: (accountId: string) => ['account', accountId, 'secrets-store'] as const,
  secrets: (accountId: string, storeId: string) => ['account', accountId, 'secrets-store', storeId] as const,
};

export const secretsStoreApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<SecretsStoreOverview>(base(accountId), { signal }),
  createStore: (accountId: string, name: string) => api<{ store: SecretStore }>(base(accountId) + '/stores', { method: 'POST', body: { name } }),
  secrets: (accountId: string, storeId: string, signal?: AbortSignal) => api<{ secrets: StoredSecret[] }>(secretsBase(accountId, storeId), { signal }),
  create: (accountId: string, storeId: string, input: CreateSecretInput) =>
    api<{ secret: StoredSecret }>(secretsBase(accountId, storeId), { method: 'POST', body: input }),
  update: (accountId: string, storeId: string, id: string, input: UpdateSecretInput) =>
    api<{ secret: StoredSecret }>(secretBase(accountId, storeId, id), { method: 'PATCH', body: input }),
  rotate: (accountId: string, storeId: string, id: string, value: string) =>
    api<{ secret: StoredSecret }>(secretBase(accountId, storeId, id) + '/rotate', { method: 'POST', body: { value } }),
  copy: (accountId: string, storeId: string, id: string, input: DuplicateSecretInput) =>
    api<{ secret: StoredSecret }>(secretBase(accountId, storeId, id) + '/copy', { method: 'POST', body: input }),
  remove: (accountId: string, storeId: string, id: string) => api<void>(secretBase(accountId, storeId, id), { method: 'DELETE' }),
};
