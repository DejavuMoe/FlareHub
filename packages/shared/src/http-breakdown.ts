import { z } from 'zod';

/**
 * Breakdowns of a zone's HTTP traffic over the adaptive dataset (`httpRequestsAdaptiveGroups`): the top values of
 * one dimension each, optionally narrowed to one value of another.
 */

export const BREAKDOWN_DIMENSIONS = ['country', 'host', 'path', 'status', 'cache', 'colo'] as const;
export type BreakdownDimension = (typeof BREAKDOWN_DIMENSIONS)[number];

export const BREAKDOWN_RANGES = ['24h', '7d'] as const;
export type BreakdownRange = (typeof BREAKDOWN_RANGES)[number];

/** Rows kept per dimension. */
export const BREAKDOWN_TOP = 10;

export const HttpBreakdownQuerySchema = z.object({
  range: z.enum(BREAKDOWN_RANGES).default('24h'),
  /** Narrow every breakdown to the requests with this value (`dimension:value`). */
  filter: z.string().trim().max(600).optional()
    .transform((value) => (value ? parseBreakdownFilter(value) : undefined))
    .refine((value) => value !== null, { message: 'Use dimension:value' }),
});

export interface BreakdownFilter {
  dimension: BreakdownDimension;
  value: string;
}

/** `country:US` → `{ dimension: 'country', value: 'US' }`; null when it is not one. */
export function parseBreakdownFilter(text: string): BreakdownFilter | null {
  const at = text.indexOf(':');
  if (at <= 0) return null;
  const dimension = text.slice(0, at) as BreakdownDimension;
  const value = text.slice(at + 1);
  if (!BREAKDOWN_DIMENSIONS.includes(dimension) || !value) return null;
  if (dimension === 'status' && !/^\d{3}$/.test(value)) return null;
  return { dimension, value };
}

export const formatBreakdownFilter = (filter: BreakdownFilter) => `${filter.dimension}:${filter.value}`;

export interface BreakdownRow {
  value: string;
  requests: number;
  bytes: number;
  visits: number;
}

/** `GET /api/zones/:zoneId/analytics/breakdown`. */
export interface HttpBreakdown {
  range: BreakdownRange;
  since: string;
  until: string;
  filter: BreakdownFilter | null;
  total: Omit<BreakdownRow, 'value'>;
  breakdowns: Record<BreakdownDimension, BreakdownRow[]>;
}
