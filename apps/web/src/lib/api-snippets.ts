/** Snippets API client: /api/zones/:zoneId/snippets and /api/zones/:zoneId/snippet-rules. */
import type { CreateSnippetInput, SaveSnippetInput, SnippetRuleInput } from '@flarehub/shared';
import { api, endpoint, type PlanId } from './api';

export interface SnippetSummary {
  name: string;
  created_on: string | null;
  modified_on: string | null;
}

export interface SnippetRule {
  id: string | null;
  snippet_name: string;
  expression: string;
  description: string;
  enabled: boolean;
  last_updated: string | null;
}

export interface SnippetsOverview {
  plan: PlanId;
  /** Snippets the zone may hold; 0 on Free. */
  limit: number;
  maxBytes: number;
  subrequests: number;
  snippets: SnippetSummary[];
  /** In execution order. */
  rules: SnippetRule[];
}

export interface SnippetModule {
  name: string;
  content: string;
}

export interface SnippetCode {
  name: string;
  mainModule: string;
  modules: SnippetModule[];
}

const base = (zoneId: string) => endpoint('/zones', zoneId) + '/snippets';

export const snippetKeys = {
  all: (zoneId: string) => ['zone', zoneId, 'snippets'] as const,
  overview: (zoneId: string) => ['zone', zoneId, 'snippets', 'overview'] as const,
  code: (zoneId: string, name: string) => ['zone', zoneId, 'snippets', 'code', name] as const,
};

export const snippetsApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<SnippetsOverview>(base(zoneId), { signal }),
  code: (zoneId: string, name: string, signal?: AbortSignal) =>
    api<{ code: SnippetCode }>(endpoint(base(zoneId), name), { signal }).then((res) => res.code),
  create: (zoneId: string, input: CreateSnippetInput) => api<{ snippet: SnippetSummary }>(base(zoneId), { method: 'POST', body: input }),
  save: (zoneId: string, name: string, input: SaveSnippetInput) =>
    api<{ snippet: SnippetSummary }>(endpoint(base(zoneId), name), { method: 'PUT', body: input }),
  remove: (zoneId: string, name: string) => api<{ deleted: true; name: string }>(endpoint(base(zoneId), name), { method: 'DELETE' }),
  rules: (zoneId: string, rules: SnippetRuleInput[]) =>
    api<{ rules: SnippetRule[] }>(endpoint('/zones', zoneId) + '/snippet-rules', { method: 'PUT', body: { rules } }),
};

/** The rule list as Cloudflare takes it back. */
export const ruleInputs = (rules: SnippetRule[]): SnippetRuleInput[] =>
  rules.map(({ snippet_name, expression, description, enabled }) => ({ snippet_name, expression, description, enabled }));
