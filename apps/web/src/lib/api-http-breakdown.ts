/** HTTP breakdowns of a zone (/api/zones/:zoneId/analytics/breakdown): top values per dimension over 24h or 7d. */
import type { BreakdownFilter, BreakdownRange, BreakdownRow, HttpBreakdown } from '@flarehub/shared';
import { formatBreakdownFilter } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { BreakdownRow, HttpBreakdown };

export const breakdownKeys = {
  get: (zoneId: string, range: BreakdownRange, filter: BreakdownFilter | null) =>
    ['zone', zoneId, 'analytics', 'breakdown', range, filter ? formatBreakdownFilter(filter) : null] as const,
};

export const breakdownApi = {
  get: (zoneId: string, range: BreakdownRange, filter: BreakdownFilter | null, signal?: AbortSignal) => {
    const params = new URLSearchParams({ range });
    if (filter) params.set('filter', formatBreakdownFilter(filter));
    return api<HttpBreakdown>(`${endpoint('/zones', zoneId)}/analytics/breakdown?${params}`, { signal });
  },
};
