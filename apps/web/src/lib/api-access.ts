/**
 * Zero Trust Access API client (/api/accounts/:accountId/access): the organization, applications, reusable policies,
 * groups, service tokens and identity providers. Reads never carry secrets; a service token's client secret comes
 * back only when it is created or rotated.
 */
import type {
  AccessApp, AccessGroup, AccessGroupInput, AccessIdentityProvider, AccessIdpInput, AccessOverview, AccessOrganization, AccessPolicy,
  AccessPolicyInput, AccessServiceToken, AccessServiceTokenWithSecret, CreateAccessAppInput, CreateAccessServiceTokenInput,
  UpdateAccessAppInput, UpdateAccessOrganizationInput, UpdateAccessServiceTokenInput,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { AccessApp, AccessGroup, AccessIdentityProvider, AccessOverview, AccessPolicy, AccessServiceToken, AccessServiceTokenWithSecret };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/access';
const item = (accountId: string, kind: string, id: string) => endpoint(`${base(accountId)}/${kind}`, id);

export const accessKeys = {
  all: (accountId: string) => ['account', accountId, 'access'] as const,
  overview: (accountId: string) => ['account', accountId, 'access', 'overview'] as const,
  apps: (accountId: string) => ['account', accountId, 'access', 'apps'] as const,
  policies: (accountId: string) => ['account', accountId, 'access', 'policies'] as const,
  groups: (accountId: string) => ['account', accountId, 'access', 'groups'] as const,
  tokens: (accountId: string) => ['account', accountId, 'access', 'tokens'] as const,
  idps: (accountId: string) => ['account', accountId, 'access', 'idps'] as const,
};

export type AppList = { apps: AccessApp[] };
export type PolicyList = { policies: AccessPolicy[] };
export type GroupList = { groups: AccessGroup[] };
export type TokenList = { tokens: AccessServiceToken[] };
export type IdpList = { identityProviders: AccessIdentityProvider[] };

export const accessApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<AccessOverview>(base(accountId), { signal }),
  updateOrganization: (accountId: string, input: UpdateAccessOrganizationInput) =>
    api<{ organization: AccessOrganization }>(base(accountId) + '/organization', { method: 'PUT', body: input }),

  apps: (accountId: string, signal?: AbortSignal) => api<AppList>(base(accountId) + '/apps', { signal }),
  createApp: (accountId: string, input: CreateAccessAppInput) => api<{ app: AccessApp }>(base(accountId) + '/apps', { method: 'POST', body: input }),
  updateApp: (accountId: string, id: string, input: UpdateAccessAppInput) => api<{ app: AccessApp }>(item(accountId, 'apps', id), { method: 'PUT', body: input }),
  setAppPolicies: (accountId: string, id: string, policies: string[]) =>
    api<{ app: AccessApp }>(item(accountId, 'apps', id) + '/policies', { method: 'PUT', body: { policies } }),
  removeApp: (accountId: string, id: string) => api<void>(item(accountId, 'apps', id), { method: 'DELETE' }),

  policies: (accountId: string, signal?: AbortSignal) => api<PolicyList>(base(accountId) + '/policies', { signal }),
  createPolicy: (accountId: string, input: AccessPolicyInput) => api<{ policy: AccessPolicy }>(base(accountId) + '/policies', { method: 'POST', body: input }),
  updatePolicy: (accountId: string, id: string, input: AccessPolicyInput) => api<{ policy: AccessPolicy }>(item(accountId, 'policies', id), { method: 'PUT', body: input }),
  removePolicy: (accountId: string, id: string) => api<void>(item(accountId, 'policies', id), { method: 'DELETE' }),

  groups: (accountId: string, signal?: AbortSignal) => api<GroupList>(base(accountId) + '/groups', { signal }),
  createGroup: (accountId: string, input: AccessGroupInput) => api<{ group: AccessGroup }>(base(accountId) + '/groups', { method: 'POST', body: input }),
  updateGroup: (accountId: string, id: string, input: AccessGroupInput) => api<{ group: AccessGroup }>(item(accountId, 'groups', id), { method: 'PUT', body: input }),
  removeGroup: (accountId: string, id: string) => api<void>(item(accountId, 'groups', id), { method: 'DELETE' }),

  tokens: (accountId: string, signal?: AbortSignal) => api<TokenList>(base(accountId) + '/service-tokens', { signal }),
  createToken: (accountId: string, input: CreateAccessServiceTokenInput) =>
    api<AccessServiceTokenWithSecret>(base(accountId) + '/service-tokens', { method: 'POST', body: input }),
  updateToken: (accountId: string, id: string, input: UpdateAccessServiceTokenInput) =>
    api<{ token: AccessServiceToken }>(item(accountId, 'service-tokens', id), { method: 'PUT', body: input }),
  refreshToken: (accountId: string, id: string) => api<{ token: AccessServiceToken }>(item(accountId, 'service-tokens', id) + '/refresh', { method: 'POST' }),
  rotateToken: (accountId: string, id: string, graceHours: number) =>
    api<AccessServiceTokenWithSecret>(item(accountId, 'service-tokens', id) + '/rotate', { method: 'POST', body: { graceHours } }),
  removeToken: (accountId: string, id: string) => api<void>(item(accountId, 'service-tokens', id), { method: 'DELETE' }),

  idps: (accountId: string, signal?: AbortSignal) => api<IdpList>(base(accountId) + '/identity-providers', { signal }),
  createIdp: (accountId: string, input: AccessIdpInput) =>
    api<{ identityProvider: AccessIdentityProvider }>(base(accountId) + '/identity-providers', { method: 'POST', body: input }),
  updateIdp: (accountId: string, id: string, input: AccessIdpInput) =>
    api<{ identityProvider: AccessIdentityProvider }>(item(accountId, 'identity-providers', id), { method: 'PUT', body: input }),
  removeIdp: (accountId: string, id: string) => api<void>(item(accountId, 'identity-providers', id), { method: 'DELETE' }),
};
