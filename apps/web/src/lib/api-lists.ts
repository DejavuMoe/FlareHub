/** Custom lists API client: /api/accounts/:accountId/rules/lists. */
import type { CreateListInput, ListItemInput, ListKind, ListQuota, RedirectStatusCode } from '@flarehub/shared';
import { api, endpoint } from './api';

export interface RuleList {
  id: string;
  name: string;
  description: string;
  kind: ListKind;
  num_items: number;
  num_referencing_filters: number;
  created_on: string;
  modified_on: string;
}

export interface ListRedirect {
  source_url: string;
  target_url: string;
  status_code?: RedirectStatusCode;
  include_subdomains?: boolean;
  subpath_matching?: boolean;
  preserve_query_string?: boolean;
  preserve_path_suffix?: boolean;
}

export interface RuleListItem {
  id: string;
  created_on?: string;
  modified_on?: string;
  comment?: string;
  ip?: string;
  hostname?: { url_hostname: string; exclude_exact_hostname?: boolean };
  asn?: number;
  redirect?: ListRedirect;
}

export interface ListOperation {
  id: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  error?: string;
}

export interface ListsOverview {
  lists: RuleList[];
  plan: 'free' | 'pro' | 'business' | 'enterprise';
  quota: { custom: ListQuota; redirect: ListQuota; kinds: ListKind[] };
}

const base = (accountId: string) => endpoint('/accounts', accountId) + '/rules/lists';
const listBase = (accountId: string, listId: string) => endpoint(base(accountId), listId);

export const listKeys = {
  all: (accountId: string) => ['lists', accountId] as const,
  overview: (accountId: string) => ['lists', accountId, 'overview'] as const,
  items: (accountId: string, listId: string, search = '') => ['lists', accountId, 'items', listId, search] as const,
  itemsOf: (accountId: string, listId: string) => ['lists', accountId, 'items', listId] as const,
};

export const listsApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<ListsOverview>(base(accountId), { signal }),
  create: (accountId: string, input: CreateListInput) => api<{ list: RuleList }>(base(accountId), { method: 'POST', body: input }),
  update: (accountId: string, listId: string, description: string) =>
    api<{ list: RuleList }>(listBase(accountId, listId), { method: 'PATCH', body: { description } }),
  remove: (accountId: string, listId: string) => api<{ deleted: true; id: string }>(listBase(accountId, listId), { method: 'DELETE' }),
  items: (accountId: string, listId: string, query: { cursor?: string; search?: string }, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (query.cursor) params.set('cursor', query.cursor);
    if (query.search) params.set('search', query.search);
    const text = params.toString();
    return api<{ items: RuleListItem[]; cursor: string | null }>(listBase(accountId, listId) + '/items' + (text ? '?' + text : ''), { signal });
  },
  /** Adds items; one whose value is already in the list replaces it. */
  addItems: (accountId: string, listId: string, items: ListItemInput[]) =>
    api<{ operation: ListOperation }>(listBase(accountId, listId) + '/items', { method: 'POST', body: { items } }),
  replaceItems: (accountId: string, listId: string, items: ListItemInput[]) =>
    api<{ operation: ListOperation }>(listBase(accountId, listId) + '/items', { method: 'PUT', body: { items } }),
  removeItems: (accountId: string, listId: string, ids: string[]) =>
    api<{ operation: ListOperation }>(listBase(accountId, listId) + '/items', { method: 'DELETE', body: { ids } }),
  operation: (accountId: string, operationId: string, signal?: AbortSignal) =>
    api<{ operation: ListOperation }>(endpoint(base(accountId) + '/operations', operationId), { signal }),
};
