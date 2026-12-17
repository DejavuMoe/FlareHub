/** Page Rules API client (/api/zones/:zoneId/page-rules): list, turn on or off, delete. */
import type { PageRule, PageRulesOverview, UpdatePageRuleInput } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { PageRule, PageRulesOverview };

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
