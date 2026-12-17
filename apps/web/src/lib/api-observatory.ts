/** Observatory speed tests API client (/api/zones/:zoneId/speed). */
import type { SpeedRegion, SpeedTestInput } from '@flarehub/shared';
import { api, endpoint, type PlanId } from './api';

export type ReportState = 'RUNNING' | 'COMPLETE' | 'FAILED';

export interface SpeedReport {
  state: ReportState;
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

export interface SpeedRegionRef { value: string; label: string }

export interface SpeedTest {
  id: string;
  date: string | null;
  url: string;
  region: SpeedRegionRef;
  frequency: 'DAILY' | 'WEEKLY' | null;
  mobile: SpeedReport | null;
  desktop: SpeedReport | null;
}

export interface SpeedPage {
  url: string;
  region: SpeedRegionRef;
  frequency: 'DAILY' | 'WEEKLY' | null;
  latest: SpeedTest | null;
}

export interface SpeedOverview {
  zone: { name: string; plan: PlanId };
  tests: { remaining: number | null; perPlan: number | null };
  schedules: { remaining: number | null; perPlan: number | null };
  regions: Array<SpeedRegionRef & { available: boolean }>;
  pages: SpeedPage[];
}

export const pageKey = (page: { url: string; region: { value: string } }) => `${page.region.value}|${page.url}`;
export const running = (test: SpeedTest | null | undefined) => test?.mobile?.state === 'RUNNING' || test?.desktop?.state === 'RUNNING';

const speed = (zoneId: string) => endpoint('/zones', zoneId) + '/speed';
const query = (url: string, region: string) => '?' + new URLSearchParams({ url, region });

export const speedKeys = {
  overview: (zoneId: string) => ['zone', zoneId, 'speed'] as const,
  tests: (zoneId: string, url: string, region: string) => ['zone', zoneId, 'speed', 'tests', region, url] as const,
};

export const speedApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<SpeedOverview>(speed(zoneId), { signal }),
  tests: (zoneId: string, url: string, region: string, signal?: AbortSignal) =>
    api<{ tests: SpeedTest[] }>(speed(zoneId) + '/tests' + query(url, region), { signal }),
  start: (zoneId: string, input: SpeedTestInput) => api<{ test: SpeedTest }>(speed(zoneId) + '/tests', { method: 'POST', body: input }),
  deleteTests: (zoneId: string, url: string, region: string) =>
    api<{ deleted: number }>(speed(zoneId) + '/tests' + query(url, region), { method: 'DELETE' }),
  schedule: (zoneId: string, url: string, region: SpeedRegion) =>
    api<{ frequency: 'DAILY' | 'WEEKLY' | null; test: SpeedTest | null }>(speed(zoneId) + '/schedule', { method: 'POST', body: { url, region } }),
  unschedule: (zoneId: string, url: string, region: string) => api<void>(speed(zoneId) + '/schedule' + query(url, region), { method: 'DELETE' }),
};
