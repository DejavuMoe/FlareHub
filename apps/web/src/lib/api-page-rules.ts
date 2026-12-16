/** Page Rules API client (/api/zones/:zoneId/page-rules): list, turn on or off, delete. */
import type { PageRuleAction, UpdatePageRuleInput } from '@flarehub/shared';
import { api, endpoint, type PlanId } from './api';

export interface PageRule {
  id: string;
  pattern: string;
  actions: PageRuleAction[];
  /** Higher runs first; only the first matching Page Rule applies. */
  priority: number;
  status: 'active' | 'disabled';
  created_on: string | null;
  modified_on: string | null;
}

export interface PageRulesOverview {
  plan: PlanId;
  limit: number;
  /** In evaluation order. */
  rules: PageRule[];
}

const base = (zoneId: string) => endpoint('/zones', zoneId) + '/page-rules';

export const pageRuleKeys = {
  overview: (zoneId: string) => ['zone', zoneId, 'page-rules'] as const,
};

export const pageRulesApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<PageRulesOverview>(base(zoneId), { signal }),
  update: (zoneId: string, id: string, input: UpdatePageRuleInput) =>
    api<{ rule: PageRule; changed: boolean }>(endpoint(base(zoneId), id), { method: 'PATCH', body: input }),
  remove: (zoneId: string, id: string) => api<{ deleted: true; id: string }>(endpoint(base(zoneId), id), { method: 'DELETE' }),
};
