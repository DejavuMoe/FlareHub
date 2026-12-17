/** Custom lists and bulk redirect rules API client: /api/accounts/:accountId/rules/{lists,redirects}. */
import type {
  BulkRedirectRule, BulkRedirectsOverview, CreateBulkRedirectInput, CreateListInput, ListItemInput, ListOperation, ListRedirect, ListsOverview,
  RuleList, RuleListItem,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { BulkRedirectRule, BulkRedirectsOverview, ListOperation, ListRedirect, ListsOverview, RuleList, RuleListItem };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/rules/lists';
const redirectsBase = (accountId: string) => endpoint('/accounts', accountId) + '/rules/redirects';

export const redirectKeys = {
  overview: (accountId: string) => ['lists', accountId, 'redirect-rules'] as const,
};

export const redirectsApi = {
  overview: (accountId: string, signal?: AbortSignal) => api<BulkRedirectsOverview>(redirectsBase(accountId), { signal }),
  create: (accountId: string, input: CreateBulkRedirectInput) =>
    api<{ rule: BulkRedirectRule }>(redirectsBase(accountId), { method: 'POST', body: input }),
  update: (accountId: string, ruleId: string, patch: Partial<Pick<BulkRedirectRule, 'description' | 'enabled'>> & { list?: string }) =>
    api<{ rule: BulkRedirectRule }>(endpoint(redirectsBase(accountId), ruleId), { method: 'PATCH', body: patch }),
  remove: (accountId: string, ruleId: string) => api<{ deleted: true; id: string }>(endpoint(redirectsBase(accountId), ruleId), { method: 'DELETE' }),
  reorder: (accountId: string, ids: string[]) =>
    api<{ rules: BulkRedirectRule[] }>(redirectsBase(accountId) + '/order', { method: 'PUT', body: { ids } }),
};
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
