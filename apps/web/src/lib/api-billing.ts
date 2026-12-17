/**
 * Subscriptions & usage API client (/api/accounts/:accountId/billing, read-only) and a zone's plan
 * (/api/zones/:zoneId/plan): the plans it can move to, and the change itself.
 */
import type { AccountSubscription, AvailableZonePlan, BillableUsage, BillingOverview, ChangeZonePlanInput, ZonePlanSummary } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { AccountSubscription, AvailableZonePlan, BillableUsage, BillingOverview, ZonePlanSummary };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/billing';
const planPath = (zoneId: string) => endpoint('/zones', zoneId) + '/plan';

export const billingKeys = {
  all: ['billing'] as const,
  overview: (accountId: string) => ['billing', accountId, 'overview'] as const,
  usage: (accountId: string) => ['billing', accountId, 'usage'] as const,
  plans: (zoneId: string) => ['billing', 'zone', zoneId, 'plans'] as const,
};

export const billingApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<BillingOverview>(base(accountId), { signal }),
  usage: (accountId: string, signal?: AbortSignal) => api<{ usage: BillableUsage }>(base(accountId) + '/usage', { signal }),
  plans: (zoneId: string, signal?: AbortSignal) => api<{ plans: AvailableZonePlan[] }>(planPath(zoneId), { signal }),
  changePlan: (zoneId: string, input: ChangeZonePlanInput) =>
    api<{ zone: { planId: string; planName: string }; subscription: AccountSubscription | null }>(planPath(zoneId), { method: 'PUT', body: input }),
};

/** The Cloudflare dashboard's billing page of an account, where payment methods and invoices are managed. */
export const billingDashboardUrl = (accountId: string) => `https://dash.cloudflare.com/${encodeURIComponent(accountId)}/billing`;
