import { z } from 'zod';
import { keyed } from './validation';
import type { PlanTier } from './zone-settings';

/**
 * Observatory speed tests: Lighthouse runs of a page from one of Cloudflare's test regions, on demand or on a
 * schedule. Pages are addressed without a scheme (`example.com/pricing`), as Cloudflare's speed API expects.
 */

export const SPEED_REGIONS = [
  'asia-east1', 'asia-northeast1', 'asia-northeast2', 'asia-south1', 'asia-southeast1', 'australia-southeast1',
  'europe-north1', 'europe-southwest1', 'europe-west1', 'europe-west2', 'europe-west3', 'europe-west4', 'europe-west8',
  'europe-west9', 'me-west1', 'southamerica-east1', 'us-central1', 'us-east1', 'us-east4', 'us-south1', 'us-west1',
] as const;
export type SpeedRegion = (typeof SPEED_REGIONS)[number];
export const DEFAULT_SPEED_REGION: SpeedRegion = 'us-central1';

/** Lighthouse metrics a report carries; times in milliseconds, CLS unitless, the score 0–100. */
export const SPEED_METRICS = ['performanceScore', 'fcp', 'lcp', 'cls', 'tbt', 'si', 'tti', 'ttfb'] as const;
export type SpeedMetric = (typeof SPEED_METRICS)[number];

/** `https://Example.com/a/#x` → `example.com/a/`; the bare host stands for the home page. */
export function normalizePageUrl(input: string): string {
  let url = input.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/#.*$/, '');
  const slash = url.search(/[/?]/);
  const host = (slash < 0 ? url : url.slice(0, slash)).toLowerCase().replace(/\.$/, '');
  const rest = slash < 0 ? '' : url.slice(slash);
  url = host + (rest === '/' ? '' : rest);
  return url;
}

/** The hostname of a normalized page URL. */
export const pageHost = (url: string) => url.split(/[/?]/, 1)[0]!;

/** Whether a page is served by the zone: its host is the zone apex or a subdomain of it. */
export function pageInZone(url: string, zoneName: string): boolean {
  const host = pageHost(url);
  return host === zoneName || host.endsWith('.' + zoneName);
}

const PageUrl = z.string().trim().min(1).max(2048).transform(normalizePageUrl)
  .refine((url) => /^[a-z0-9.-]+\.[a-z0-9-]+(?:[/?].*)?$/.test(url) && !/\s/.test(url), { message: 'Enter a page address such as example.com/pricing', ...keyed('pageAddress') });

export const SpeedTestSchema = z.object({ url: PageUrl, region: z.enum(SPEED_REGIONS).default(DEFAULT_SPEED_REGION) }).strict();
export type SpeedTestInput = z.input<typeof SpeedTestSchema>;

/** Identifies a tested page (tests and schedules are kept per page and region). */
export const SpeedPageQuerySchema = z.object({ url: PageUrl, region: z.enum(SPEED_REGIONS) });

// ---- Answers of `/api/zones/:zoneId/speed` -------------------------------------------------------

export type SpeedReportState = 'RUNNING' | 'COMPLETE' | 'FAILED';
export type SpeedFrequency = 'DAILY' | 'WEEKLY';

/** One Lighthouse report (mobile or desktop) of a test. */
export interface SpeedReport {
  state: SpeedReportState;
  performanceScore: number | null;
  fcp: number | null;
  lcp: number | null;
  cls: number | null;
  tbt: number | null;
  si: number | null;
  tti: number | null;
  ttfb: number | null;
  error: { code: string; detail: string | null } | null;
}

export interface SpeedRegionRef {
  value: string;
  label: string;
}

export interface SpeedTest {
  id: string;
  date: string | null;
  url: string;
  region: SpeedRegionRef;
  frequency: SpeedFrequency | null;
  mobile: SpeedReport | null;
  desktop: SpeedReport | null;
}

export interface SpeedPage {
  url: string;
  region: SpeedRegionRef;
  /** Set while the page is tested on a schedule. */
  frequency: SpeedFrequency | null;
  latest: SpeedTest | null;
}

/** The zone's test quota and the regions its plan may test from. */
export interface SpeedAvailability {
  tests: { remaining: number | null; perPlan: number | null };
  schedules: { remaining: number | null; perPlan: number | null };
  regions: Array<SpeedRegionRef & { available: boolean }>;
}

export interface SpeedOverview extends SpeedAvailability {
  zone: { name: string; plan: PlanTier };
  pages: SpeedPage[];
}

export interface SpeedSchedule {
  frequency: SpeedFrequency | null;
  test: SpeedTest | null;
}
