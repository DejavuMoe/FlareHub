/**
 * Web Analytics API client (/api/accounts/:accountId/web-analytics): the account's RUM sites and the rules that
 * choose which pages of an injected site are measured.
 */
import type { CreateRumSiteInput, RumRule, RumRuleInput, RumSite, UpdateRumSiteInput, WebAnalyticsOverview } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { RumRule, RumSite, WebAnalyticsOverview };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/web-analytics';
const siteBase = (accountId: string, siteTag: string) => endpoint(base(accountId) + '/sites', siteTag);
const ruleBase = (accountId: string, siteTag: string, ruleId: string) => endpoint(siteBase(accountId, siteTag) + '/rules', ruleId);

export const webAnalyticsKeys = {
  overview: (accountId: string) => ['account', accountId, 'web-analytics'] as const,
};

export const webAnalyticsApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<WebAnalyticsOverview>(base(accountId), { signal }),
  createSite: (accountId: string, input: CreateRumSiteInput) =>
    api<{ site: RumSite }>(base(accountId) + '/sites', { method: 'POST', body: input }),
  updateSite: (accountId: string, siteTag: string, input: UpdateRumSiteInput) =>
    api<{ site: RumSite }>(siteBase(accountId, siteTag), { method: 'PATCH', body: input }),
  removeSite: (accountId: string, siteTag: string) => api<void>(siteBase(accountId, siteTag), { method: 'DELETE' }),
  createRule: (accountId: string, siteTag: string, input: RumRuleInput) =>
    api<{ rule: RumRule }>(siteBase(accountId, siteTag) + '/rules', { method: 'POST', body: input }),
  updateRule: (accountId: string, siteTag: string, ruleId: string, input: RumRuleInput) =>
    api<{ rule: RumRule }>(ruleBase(accountId, siteTag, ruleId), { method: 'PUT', body: input }),
  removeRule: (accountId: string, siteTag: string, ruleId: string) =>
    api<void>(ruleBase(accountId, siteTag, ruleId), { method: 'DELETE' }),
};
