/**
 * Registrar API client (/api/accounts/:accountId/registrar): the account's registered domains. Cloudflare changes
 * only auto-renew through its API; the transfer lock and WHOIS privacy are read-only here.
 */
import type { Registration, RegistrationUpdate, RegistrarWorkflow } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { Registration, RegistrationUpdate };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/registrar';
const domainBase = (accountId: string, domain: string) => endpoint(base(accountId) + '/domains', domain);

export const registrarKeys = {
  registrations: (accountId: string) => ['account', accountId, 'registrar'] as const,
};

export const registrarApi = {
  list: (accountId: string, signal?: AbortSignal) => api<{ registrations: Registration[] }>(base(accountId), { signal }),
  setAutoRenew: (accountId: string, domain: string, autoRenew: boolean) =>
    api<RegistrationUpdate>(domainBase(accountId, domain), { method: 'PATCH', body: { autoRenew } }),
  updateStatus: (accountId: string, domain: string, signal?: AbortSignal) =>
    api<RegistrarWorkflow>(domainBase(accountId, domain) + '/update-status', { signal }),
};

/** Cloudflare dashboard page where registrant contacts, the transfer lock and WHOIS privacy are managed. */
export const registrarDashboardUrl = (accountId: string) => `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/domains/registrations`;
