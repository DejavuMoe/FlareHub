/**
 * Personal access tokens (/api/access-tokens): the signed-in user's own tokens for the flarehub CLI and scripts.
 * Lists never carry the secret; it comes back once, when the token is created.
 */
import type { AccessTokenView, CreateAccessTokenInput, CreatedAccessToken } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { AccessTokenView, CreatedAccessToken };

export const accessTokenKeys = { list: ['auth', 'access-tokens'] as const };

export const accessTokensApi = {
  list: (signal?: AbortSignal) => api<{ tokens: AccessTokenView[] }>('/access-tokens', { signal }),
  create: (input: CreateAccessTokenInput) => api<CreatedAccessToken>('/access-tokens', { method: 'POST', body: input }),
  revoke: (id: string) => api(endpoint('/access-tokens', id), { method: 'DELETE' }),
};
