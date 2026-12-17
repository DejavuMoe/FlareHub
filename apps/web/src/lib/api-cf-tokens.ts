/**
 * Cloudflare API token client (/api/accounts/:accountId/api-tokens): the account's tokens and those of the user
 * behind its credential. Lists never carry values; a value comes back once, when a token is created or rolled.
 * Storing a value in the vault goes through the credentials API, like adding a credential by hand.
 */
import type {
  ApiToken, ApiTokenContext, ApiTokenOwner, ApiTokenPermissionGroup, ApiTokenWithValue, CfAuthType, CreateApiTokenInput,
} from '@flarehub/shared';
import { api, credentialsQuery, endpoint, queryClient, refreshAssets, type Credential } from './api';

export type { ApiToken, ApiTokenContext, ApiTokenOwner, ApiTokenPermissionGroup, ApiTokenWithValue };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/api-tokens';
const ownerBase = (accountId: string, owner: ApiTokenOwner) => base(accountId) + '/' + owner;
const tokenBase = (accountId: string, owner: ApiTokenOwner, tokenId: string) => endpoint(ownerBase(accountId, owner), tokenId);

export const cfTokenKeys = {
  context: (accountId: string) => ['account', accountId, 'api-tokens', 'context'] as const,
  list: (accountId: string, owner: ApiTokenOwner) => ['account', accountId, 'api-tokens', owner] as const,
  groups: (accountId: string, owner: ApiTokenOwner) => ['account', accountId, 'api-tokens', owner, 'groups'] as const,
};

export const cfTokenApi = {
  context: (accountId: string, signal?: AbortSignal) => api<ApiTokenContext>(base(accountId), { signal }),
  list: (accountId: string, owner: ApiTokenOwner, signal?: AbortSignal) => api<{ tokens: ApiToken[] }>(ownerBase(accountId, owner), { signal }),
  groups: (accountId: string, owner: ApiTokenOwner, signal?: AbortSignal) =>
    api<{ groups: ApiTokenPermissionGroup[] }>(ownerBase(accountId, owner) + '/permission-groups', { signal }),
  create: (accountId: string, owner: ApiTokenOwner, input: CreateApiTokenInput) =>
    api<ApiTokenWithValue>(ownerBase(accountId, owner), { method: 'POST', body: input }),
  setStatus: (accountId: string, owner: ApiTokenOwner, tokenId: string, status: 'active' | 'disabled') =>
    api<{ token: ApiToken }>(tokenBase(accountId, owner, tokenId), { method: 'PATCH', body: { status } }),
  roll: (accountId: string, owner: ApiTokenOwner, tokenId: string) =>
    api<ApiTokenWithValue>(tokenBase(accountId, owner, tokenId) + '/roll', { method: 'POST' }),
  remove: (accountId: string, owner: ApiTokenOwner, tokenId: string, confirm?: string) =>
    api<void>(tokenBase(accountId, owner, tokenId) + (confirm ? '?confirm=' + encodeURIComponent(confirm) : ''), { method: 'DELETE' }),
};

/** Adds a token value to the credential vault (the same request as adding a credential by hand). */
export async function storeInVault(input: { name: string; authType: CfAuthType; secret: string; accountIdHint?: string }) {
  const result = await api<{ credential: Credential | null; syncError?: string | null }>('/credentials', { method: 'POST', body: input });
  await Promise.all([queryClient.invalidateQueries({ queryKey: credentialsQuery.queryKey }), refreshAssets()]);
  return result;
}

/** Gives a vault credential the rolled value of its token; the vault verifies it with Cloudflare first. */
export async function updateVaultSecret(credentialId: string, secret: string) {
  const result = await api<{ credential: Credential | null }>(endpoint('/credentials', credentialId), { method: 'PATCH', body: { secret } });
  await queryClient.invalidateQueries({ queryKey: credentialsQuery.queryKey });
  return result;
}
