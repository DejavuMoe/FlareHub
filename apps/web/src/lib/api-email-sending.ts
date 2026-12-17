/**
 * Email Sending API client: the sending subdomains of a zone (/api/zones/:zoneId/email-sending) with each required
 * DNS record checked against the zone, and the account's suppression list (/api/accounts/:accountId/email-sending).
 */
import type {
  CreateSuppressionInput, EmailSendingOverview, SendingDns, SendingDnsIssue, SendingDnsRecord, SendingPreview, SendingSubdomain,
  SendingSubdomainView, Suppression, SuppressionList, UpdateSendingSubdomainInput, UpdateSuppressionInput,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type {
  EmailSendingOverview, SendingDns, SendingDnsIssue, SendingDnsRecord, SendingPreview, SendingSubdomain, SendingSubdomainView, Suppression, SuppressionList,
};

const zoneBase = (zoneId: string) => endpoint('/zones', zoneId) + '/email-sending';
const subdomainBase = (zoneId: string, tag: string) => endpoint(zoneBase(zoneId) + '/subdomains', tag);
const suppressionsBase = (accountId: string) => endpoint('/accounts', accountId) + '/email-sending/suppressions';

export interface SuppressionFilter {
  search?: string;
  reason?: string;
  scope?: string;
}

export const sendingKeys = {
  overview: (zoneId: string) => ['email-sending', zoneId] as const,
  complaints: (zoneId: string, tag: string) => ['email-sending', zoneId, 'complaints', tag] as const,
  preview: (zoneId: string, name: string) => ['email-sending', zoneId, 'preview', name] as const,
  /** Every list of the account, whatever the filter. */
  suppressionsAll: (accountId: string) => ['email-suppressions', accountId] as const,
  suppressions: (accountId: string, filter: SuppressionFilter) =>
    ['email-suppressions', accountId, filter.search ?? '', filter.reason ?? '', filter.scope ?? ''] as const,
};

function query(filter: SuppressionFilter) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filter)) if (value) params.set(key, value);
  const text = params.toString();
  return text ? `?${text}` : '';
}

export const sendingApi = {
  overview: (zoneId: string, refresh = false, signal?: AbortSignal) =>
    api<EmailSendingOverview>(zoneBase(zoneId) + (refresh ? '?refresh=true' : ''), { signal }),
  preview: (zoneId: string, name: string, signal?: AbortSignal) =>
    api<SendingPreview>(zoneBase(zoneId) + '/preview', { method: 'POST', body: { name }, signal }),
  create: (zoneId: string, name: string) =>
    api<{ subdomain: SendingSubdomain }>(zoneBase(zoneId) + '/subdomains', { method: 'POST', body: { name } }),
  update: (zoneId: string, tag: string, input: UpdateSendingSubdomainInput) =>
    api<{ subdomain: SendingSubdomain }>(subdomainBase(zoneId, tag), { method: 'PATCH', body: input }),
  remove: (zoneId: string, tag: string) => api<void>(subdomainBase(zoneId, tag), { method: 'DELETE' }),
  addMissing: (zoneId: string, tag: string) =>
    api<{ created: number; snapshotId: string | null; dns: SendingDns }>(subdomainBase(zoneId, tag) + '/dns/missing', { method: 'POST' }),
  repair: (zoneId: string, tag: string) => api<{ dns: SendingDns }>(subdomainBase(zoneId, tag) + '/dns/repair', { method: 'POST' }),
  complaints: (zoneId: string, tag: string, signal?: AbortSignal) =>
    api<{ complaints: number; startAt: string; endAt: string }>(subdomainBase(zoneId, tag) + '/complaints', { signal }),

  suppressions: (accountId: string, filter: SuppressionFilter, signal?: AbortSignal) =>
    api<SuppressionList>(suppressionsBase(accountId) + query(filter), { signal }),
  createSuppression: (accountId: string, input: CreateSuppressionInput) =>
    api<{ suppression: Suppression }>(suppressionsBase(accountId), { method: 'POST', body: input }),
  updateSuppression: (accountId: string, id: string, input: UpdateSuppressionInput) =>
    api<{ suppression: Suppression }>(endpoint(suppressionsBase(accountId), id), { method: 'PATCH', body: input }),
  removeSuppression: (accountId: string, id: string) => api<void>(endpoint(suppressionsBase(accountId), id), { method: 'DELETE' }),
};
