import { QueryClient, queryOptions } from '@tanstack/react-query';
import type { Capability, CfAuthType, ScopeType } from '@flarehub/shared';

export interface Binding {
  roleId: string;
  scopeType: ScopeType;
  scopeId: string | null;
}

export interface Principal {
  userId: string;
  email: string;
  displayName: string;
  isOwner: boolean;
  totpEnabled: boolean;
  bindings: Array<Binding & { roleName: string; capabilities: Capability[] }>;
}

export interface AuthStatus {
  needsBootstrap: boolean;
  setupTokenRequired?: boolean;
  authenticated: boolean;
  user?: Principal;
}

export interface Account {
  id: string;
  cfAccountId: string;
  name: string;
}

export interface Zone {
  id: string;
  cfZoneId: string;
  cfAccountId: string;
  credentialId: string;
  accountName: string | null;
  name: string;
  planId: string;
  planName: string;
  status: string;
  paused: boolean;
  syncedAt: number;
}

export interface AssetMatch {
  id: string;
  type: 'zone' | 'dns' | 'account';
  title: string;
  subtitle: string;
  cfZoneId: string | null;
  cfAccountId: string | null;
}

export interface Credential {
  id: string;
  name: string;
  authType: CfAuthType;
  status: string;
  lastVerifiedAt: number | null;
  rateLimit?: { used: number; limit: number; warning: boolean };
}

export interface Role {
  id: string;
  name: string;
  description: string;
  isBuiltin: boolean;
  capabilities: Capability[];
  userCount: number;
}

export interface User {
  id: string;
  email: string;
  displayName: string;
  status: 'active' | 'disabled';
  isOwner: boolean;
  bindings: Binding[];
}

export interface Passkey {
  id: string;
  name: string;
  createdAt: number;
}

export interface AuditEntry {
  id: string;
  createdAt: number;
  action: string;
  actorUserId: string | null;
  actorEmail: string | null;
  actorMcpTokenId: string | null;
  targetScope: string;
  summary: string;
  status: string;
}

export class ApiError extends Error {
  constructor(public status: number, public code?: string) {
    super(code ?? String(status));
  }
}

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      retry: (count, error) => count < 1 && !(error instanceof ApiError && error.status < 500),
    },
    mutations: { gcTime: 0 },
  },
});

const authKey = ['auth', 'status'] as const;

function clearPrivateData() {
  const privateQueries = {
    predicate: (query: { queryKey: readonly unknown[] }) =>
      query.queryKey[0] !== 'auth' || query.queryKey[1] !== 'status',
  };
  void queryClient.cancelQueries(privateQueries);
  queryClient.removeQueries(privateQueries);
  queryClient.getMutationCache().clear();
}

export function clearSession() {
  void queryClient.cancelQueries({ queryKey: authKey });
  queryClient.setQueryData<AuthStatus>(authKey, { authenticated: false, needsBootstrap: false });
  clearPrivateData();
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
}

export async function api<T = void>(path: string, { method = 'GET', body, signal }: RequestOptions = {}): Promise<T> {
  const response = await fetch('/api' + path, {
    method,
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body === undefined ? { Accept: 'application/json' } : {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!response.ok) {
    const error = await response.json().catch(() => null);
    const sessionError = ['Unauthorized', 'Session expired or invalid', 'User disabled or not found'].includes(error?.error);
    if (response.status === 401 && sessionError && !signal?.aborted &&
        queryClient.getQueryData<AuthStatus>(authKey)?.authenticated) {
      clearSession();
    }
    let code = typeof error?.code === 'string' ? error.code : undefined;
    if (error?.totpRequired) code = error.error === 'Invalid TOTP code' ? 'invalid_totp' : 'totp_required';
    if (path.startsWith('/auth/totp/') && ['Invalid TOTP code', 'Verification failed'].includes(error?.error)) {
      code = 'invalid_totp';
    }
    if (path === '/credentials' && error?.verification?.valid === false) code = 'verify_failed';
    if (path === '/auth/bootstrap' && response.status === 403) code = 'setup_token_required';
    throw new ApiError(response.status, code);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

export const authQuery = queryOptions({
  queryKey: authKey,
  queryFn: async ({ signal }) => {
    const status = await api<AuthStatus>('/auth/status', { signal });
    if (status.authenticated && !status.user) {
      status.user = (await api<{ user: Principal }>('/auth/me', { signal })).user;
    }
    const previous = queryClient.getQueryData<AuthStatus>(authKey);
    if (previous?.authenticated && previous.user?.userId !== status.user?.userId) clearPrivateData();
    return status;
  },
});

export const accountsQuery = queryOptions({
  queryKey: ['assets', 'accounts'],
  queryFn: ({ signal }) => api<{ accounts: Account[] }>('/assets/accounts', { signal }),
});

export const zonesQuery = queryOptions({
  queryKey: ['assets', 'zones'],
  queryFn: ({ signal }) => api<{ zones: Zone[] }>('/assets/zones', { signal }),
});

export const credentialsQuery = queryOptions({
  queryKey: ['credentials', 'list'],
  queryFn: ({ signal }) => api<{ credentials: Credential[] }>('/credentials', { signal }),
});

export function hasCapability(user: Principal, capability: Capability) {
  return user.isOwner || user.bindings.some((binding) => binding.capabilities.includes(capability));
}

export function endpoint(path: string, id: string) {
  return path + '/' + encodeURIComponent(id);
}

export function refreshAssets() {
  return queryClient.invalidateQueries({ queryKey: ['assets'] });
}
