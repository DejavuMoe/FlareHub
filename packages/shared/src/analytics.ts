import { z } from 'zod';

/**
 * Zone analytics (`/api/zones/:zoneId/analytics`): HTTP and DNS series from Cloudflare's GraphQL Analytics API, or
 * from FlareHub's local archive, which outlives the Free plan's short retention.
 */

export const ANALYTICS_RANGES = ['24h', '7d', '30d', 'archive'] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];
export type Granularity = 'hour' | 'day';

export const AnalyticsQuerySchema = z.object({ range: z.enum(ANALYTICS_RANGES).default('24h') });

export const ArchivePolicySchema = z
  .object({
    enabled: z.boolean().optional(),
    granularity: z.enum(['hour', 'day']).optional(),
    retentionDays: z.number().int().min(7).max(3650).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type ArchivePolicyInput = z.input<typeof ArchivePolicySchema>;

export interface HttpPoint {
  ts: number;
  requests: number;
  cachedRequests: number;
  bytes: number;
  cachedBytes: number;
  threats: number;
  statusCodes: Record<string, number>;
}

export interface DnsPoint {
  ts: number;
  queryCount: number;
  rcodes: Record<string, number>;
  qtypes: Record<string, number>;
}

/** Archived security events per action class. `sample`: estimated on plans without exact counts. */
export interface ArchivedSecurityPoint {
  ts: number;
  block: number;
  challenge: number;
  other: number;
  basis: 'groups' | 'sample';
}

export interface ArchivePolicy {
  cfZoneId: string;
  enabled: boolean;
  granularity: Granularity;
  retentionDays: number;
  lastPulledAt: number | null;
  lastError: string | null;
}

export interface ZoneAnalytics {
  range: AnalyticsRange;
  source: 'cloudflare' | 'archive';
  granularity: Granularity;
  since: string | null;
  until: string | null;
  http: HttpPoint[];
  dns: DnsPoint[];
  /** Archive only. */
  security?: ArchivedSecurityPoint[];
  totals: {
    requests: number;
    cachedRequests: number;
    cacheHitRatio: number;
    bytes: number;
    cachedBytes: number;
    threats: number;
    dnsQueries: number;
    statusCodes: Record<string, number>;
    /** Archive only. */
    securityEvents?: number;
  };
  notes: string[];
  /** Archive only. */
  policy?: ArchivePolicy;
}

/** Buckets written by one archive pull. */
export interface ArchivePullResult {
  pulled: { http: number; dns: number; security: number; pruned: number };
  policy: ArchivePolicy;
}
