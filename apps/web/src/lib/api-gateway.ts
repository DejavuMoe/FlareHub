/**
 * Zero Trust Gateway API client (/api/accounts/:accountId/gateway): whether the account has Zero Trust, the DNS /
 * network / HTTP rules, the category and application catalogue, lists, DNS locations and the account settings.
 */
import type {
  CreateGatewayListInput, GatewayCatalog, GatewayList, GatewayListItem, GatewayLocation, GatewayLocationInput, GatewayRule, GatewayRuleInput,
  GatewayFilter, GatewaySettings, GatewaySettingsPatch, GatewayStatus, PatchGatewayListItemsInput, UpdateGatewayListInput,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { GatewayCatalog, GatewayList, GatewayListItem, GatewayLocation, GatewayRule, GatewaySettings, GatewayStatus };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/gateway';
const ruleBase = (accountId: string, id: string) => endpoint(base(accountId) + '/rules', id);
const listBase = (accountId: string, id: string) => endpoint(base(accountId) + '/lists', id);
const locationBase = (accountId: string, id: string) => endpoint(base(accountId) + '/locations', id);

export const gatewayKeys = {
  all: (accountId: string) => ['account', accountId, 'gateway'] as const,
  status: (accountId: string) => ['account', accountId, 'gateway', 'status'] as const,
  rules: (accountId: string) => ['account', accountId, 'gateway', 'rules'] as const,
  catalog: (accountId: string) => ['account', accountId, 'gateway', 'catalog'] as const,
  lists: (accountId: string) => ['account', accountId, 'gateway', 'lists'] as const,
  list: (accountId: string, id: string) => ['account', accountId, 'gateway', 'lists', id] as const,
  locations: (accountId: string) => ['account', accountId, 'gateway', 'locations'] as const,
  settings: (accountId: string) => ['account', accountId, 'gateway', 'settings'] as const,
};

export type RuleList = { rules: GatewayRule[] };
export type ListList = { lists: GatewayList[] };
export type ListDetail = { list: GatewayList; items: GatewayListItem[] };
export type LocationList = { locations: GatewayLocation[] };

/** Zero Trust dashboard pages FlareHub links to for what it does not show (analytics, logs, setup). */
export const zeroTrustUrl = (accountId: string, path = '') => `https://one.dash.cloudflare.com/${encodeURIComponent(accountId)}${path}`;

/**
 * Paths for `zeroTrustUrl`, each a route of Cloudflare's published Zero Trust dashboard route list (cloudflare-docs
 * `src/content/dash-routes/zero-trust.json`, the list its docs check every "Go to" deep link against, where they read
 * `https://one.dash.cloudflare.com/?to=/:account/logs/gateway` and so on). There is no `/analytics/gateway` page.
 */
export const ZERO_TRUST_PAGES = {
  /** Logs > Gateway: the DNS, network and HTTP activity logs. */
  gatewayLogs: '/logs/gateway',
  /** Analytics overview, with the DNS query, HTTP request and network session dashboards under it. */
  analytics: '/analytics/overview',
} as const;

export const gatewayApi = {
  status: (accountId: string, signal?: AbortSignal) => api<GatewayStatus>(base(accountId), { signal }),

  rules: (accountId: string, signal?: AbortSignal) => api<RuleList>(base(accountId) + '/rules', { signal }),
  createRule: (accountId: string, input: GatewayRuleInput) => api<{ rule: GatewayRule }>(base(accountId) + '/rules', { method: 'POST', body: input }),
  updateRule: (accountId: string, id: string, input: GatewayRuleInput) => api<{ rule: GatewayRule }>(ruleBase(accountId, id), { method: 'PUT', body: input }),
  toggleRule: (accountId: string, id: string, enabled: boolean) => api<{ rule: GatewayRule }>(ruleBase(accountId, id), { method: 'PATCH', body: { enabled } }),
  reorderRules: (accountId: string, filter: GatewayFilter, ids: string[]) =>
    api<RuleList>(base(accountId) + '/rules/reorder', { method: 'POST', body: { filter, ids } }),
  removeRule: (accountId: string, id: string) => api<void>(ruleBase(accountId, id), { method: 'DELETE' }),

  catalog: (accountId: string, signal?: AbortSignal) => api<GatewayCatalog>(base(accountId) + '/catalog', { signal }),

  lists: (accountId: string, signal?: AbortSignal) => api<ListList>(base(accountId) + '/lists', { signal }),
  list: (accountId: string, id: string, signal?: AbortSignal) => api<ListDetail>(listBase(accountId, id), { signal }),
  createList: (accountId: string, input: CreateGatewayListInput) => api<{ list: GatewayList }>(base(accountId) + '/lists', { method: 'POST', body: input }),
  updateList: (accountId: string, id: string, input: UpdateGatewayListInput) => api<{ list: GatewayList }>(listBase(accountId, id), { method: 'PUT', body: input }),
  patchItems: (accountId: string, id: string, input: PatchGatewayListItemsInput) =>
    api<ListDetail>(listBase(accountId, id) + '/items', { method: 'PATCH', body: input }),
  removeList: (accountId: string, id: string) => api<void>(listBase(accountId, id), { method: 'DELETE' }),

  locations: (accountId: string, signal?: AbortSignal) => api<LocationList>(base(accountId) + '/locations', { signal }),
  createLocation: (accountId: string, input: GatewayLocationInput) =>
    api<{ location: GatewayLocation }>(base(accountId) + '/locations', { method: 'POST', body: input }),
  updateLocation: (accountId: string, id: string, input: GatewayLocationInput) =>
    api<{ location: GatewayLocation }>(locationBase(accountId, id), { method: 'PUT', body: input }),
  removeLocation: (accountId: string, id: string) => api<void>(locationBase(accountId, id), { method: 'DELETE' }),

  settings: (accountId: string, signal?: AbortSignal) => api<{ settings: GatewaySettings }>(base(accountId) + '/settings', { signal }),
  patchSettings: (accountId: string, patch: GatewaySettingsPatch) =>
    api<{ settings: GatewaySettings }>(base(accountId) + '/settings', { method: 'PATCH', body: patch }),
};
