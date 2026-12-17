/**
 * Cloudflare account audit log client (/api/accounts/:accountId/audit-logs): Cloudflare's own record of changes in
 * an account, with the entries made through FlareHub's credential marked and linked to FlareHub's audit log.
 */
import type { CfAuditActionType, CfAuditEntry, CfAuditIdentity, CfAuditMatch, CfAuditPage, CfAuditResult } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { CfAuditEntry, CfAuditIdentity, CfAuditMatch, CfAuditPage };

export interface CfAuditFilters {
  since: string;
  before: string;
  actorEmail?: string;
  actionType?: CfAuditActionType;
  result?: CfAuditResult;
  zoneName?: string;
  via?: 'flarehub';
}

const base = (accountId: string) => endpoint('/accounts', accountId) + '/audit-logs';

function params(filters: CfAuditFilters) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) query.set(key, value);
  return query;
}

export const cfAuditKeys = {
  all: (accountId: string) => ['account', accountId, 'cf-audit'] as const,
  list: (accountId: string, filters: CfAuditFilters) => ['account', accountId, 'cf-audit', filters] as const,
};

export const cfAuditApi = {
  list: (accountId: string, filters: CfAuditFilters, cursor?: string, signal?: AbortSignal) => {
    const query = params(filters);
    if (cursor) query.set('cursor', cursor);
    return api<CfAuditPage>(`${base(accountId)}?${query}`, { signal });
  },
  export: (accountId: string, filters: CfAuditFilters, format: 'csv' | 'json') => {
    const query = params(filters);
    query.set('format', format);
    return api<string>(`${base(accountId)}/export?${query}`, { text: true });
  },
};
