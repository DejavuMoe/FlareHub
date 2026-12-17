import {
  BREAKDOWN_DIMENSIONS, BREAKDOWN_TOP, type BreakdownDimension, type BreakdownFilter, type BreakdownRange,
} from '@flarehub/shared';
import { cfGraphql } from '../cloudflare/client';
import type { ZoneContext } from './zone-context';

/**
 * Top values of a zone's HTTP traffic by country, host, path, status, cache status and data center, over the
 * adaptive dataset `httpRequestsAdaptiveGroups` (every plan, at least 31 days kept). Counts are Cloudflare's
 * estimates from sampled requests. One query asks every dimension at once; the 7-day range is seven one-day
 * queries summed, because the dataset limits how long one query may span.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Rows asked per dimension and window: more than are shown, so the sum over seven days ranks well. */
const ASK = 25;

/** The dataset field of each dimension. */
export const DIMENSION_FIELDS: Record<BreakdownDimension, string> = {
  country: 'clientCountryName',
  host: 'clientRequestHTTPHost',
  path: 'clientRequestPath',
  status: 'edgeResponseStatus',
  cache: 'cacheStatus',
  colo: 'coloCode',
};

export interface BreakdownRow {
  value: string;
  requests: number;
  bytes: number;
  visits: number;
}

export interface HttpBreakdown {
  range: BreakdownRange;
  since: string;
  until: string;
  filter: BreakdownFilter | null;
  total: Omit<BreakdownRow, 'value'>;
  breakdowns: Record<BreakdownDimension, BreakdownRow[]>;
}

const SUM = 'count sum { edgeResponseBytes visits }';

export const BREAKDOWN_QUERY = `query FlarehubHttpBreakdown($zoneTag: string, $filter: ZoneHttpRequestsAdaptiveGroupsFilter_InputObject) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      total: httpRequestsAdaptiveGroups(limit: 1, filter: $filter) { ${SUM} }
${BREAKDOWN_DIMENSIONS.map((dimension) =>
    `      ${dimension}: httpRequestsAdaptiveGroups(limit: ${ASK}, filter: $filter, orderBy: [count_DESC]) { ${SUM} dimensions { ${DIMENSION_FIELDS[dimension]} } }`).join('\n')}
    }
  }
}`;

interface Group {
  count?: number;
  sum?: { edgeResponseBytes?: number; visits?: number };
  dimensions?: Record<string, unknown>;
}

type ZoneGroups = Partial<Record<BreakdownDimension | 'total', Group[]>>;

const rowOf = (group: Group) => ({
  requests: group.count ?? 0,
  bytes: group.sum?.edgeResponseBytes ?? 0,
  visits: group.sum?.visits ?? 0,
});

/** The dataset filter for one window: end-user requests only, narrowed to the chosen value. */
export function windowFilter(since: number, until: number, filter: BreakdownFilter | null) {
  return {
    datetime_geq: new Date(since).toISOString(),
    datetime_lt: new Date(until).toISOString(),
    requestSource: 'eyeball',
    ...(filter ? { [DIMENSION_FIELDS[filter.dimension]]: filter.dimension === 'status' ? Number(filter.value) : filter.value } : {}),
  };
}

export async function getHttpBreakdown(ctx: ZoneContext, range: BreakdownRange, filter: BreakdownFilter | null, now = Date.now()): Promise<HttpBreakdown> {
  // Whole minutes, so the same request within a minute asks the same windows.
  const until = Math.floor(now / 60_000) * 60_000;
  const days = range === '7d' ? 7 : 1;
  const since = until - days * DAY;
  const windows = Array.from({ length: days }, (_, index) => [since + index * DAY, since + (index + 1) * DAY] as const);
  const answers = await Promise.all(windows.map(([from, to]) => cfGraphql<{ viewer?: { zones?: ZoneGroups[] } }>(
    ctx.auth, BREAKDOWN_QUERY, { zoneTag: ctx.zone.cfZoneId, filter: windowFilter(from, to, filter) }, { priority: ctx.priority },
  )));

  const total = { requests: 0, bytes: 0, visits: 0 };
  const sums = Object.fromEntries(BREAKDOWN_DIMENSIONS.map((dimension) => [dimension, new Map<string, BreakdownRow>()])) as
    Record<BreakdownDimension, Map<string, BreakdownRow>>;
  for (const answer of answers) {
    const zone = answer.viewer?.zones?.[0] ?? {};
    for (const group of zone.total ?? []) {
      const part = rowOf(group);
      total.requests += part.requests;
      total.bytes += part.bytes;
      total.visits += part.visits;
    }
    for (const dimension of BREAKDOWN_DIMENSIONS) {
      for (const group of zone[dimension] ?? []) {
        const raw = group.dimensions?.[DIMENSION_FIELDS[dimension]];
        if (raw === undefined || raw === null) continue;
        const value = String(raw);
        const part = rowOf(group);
        const row = sums[dimension].get(value) ?? { value, requests: 0, bytes: 0, visits: 0 };
        row.requests += part.requests;
        row.bytes += part.bytes;
        row.visits += part.visits;
        sums[dimension].set(value, row);
      }
    }
  }
  const top = (rows: Map<string, BreakdownRow>) => [...rows.values()]
    .sort((a, b) => b.requests - a.requests || a.value.localeCompare(b.value)).slice(0, BREAKDOWN_TOP);
  return {
    range,
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    filter,
    total,
    breakdowns: Object.fromEntries(BREAKDOWN_DIMENSIONS.map((dimension) => [dimension, top(sums[dimension])])) as HttpBreakdown['breakdowns'],
  };
}
