/**
 * Hyperdrive API client (/api/accounts/:accountId/hyperdrive): the account's configurations. The origin password and
 * an Access client secret are write-only; nothing here ever receives one back.
 */
import type { CreateHyperdriveInput, HyperdriveConfig, HyperdriveOverview, UpdateHyperdriveInput } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { HyperdriveConfig, HyperdriveOverview };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/hyperdrive';
const configBase = (accountId: string, id: string) => endpoint(base(accountId) + '/configs', id);

export const hyperdriveKeys = {
  overview: (accountId: string) => ['account', accountId, 'hyperdrive'] as const,
};

export const hyperdriveApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<HyperdriveOverview>(base(accountId), { signal }),
  create: (accountId: string, input: CreateHyperdriveInput) =>
    api<{ config: HyperdriveConfig }>(base(accountId) + '/configs', { method: 'POST', body: input }),
  update: (accountId: string, id: string, input: UpdateHyperdriveInput) =>
    api<{ config: HyperdriveConfig }>(configBase(accountId, id), { method: 'PATCH', body: input }),
  remove: (accountId: string, id: string) => api<void>(configBase(accountId, id), { method: 'DELETE' }),
  restart: (accountId: string, id: string) => api<{ config: HyperdriveConfig }>(configBase(accountId, id) + '/restart', { method: 'POST' }),
};
