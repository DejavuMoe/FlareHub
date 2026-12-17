/** Observatory speed tests API client (/api/zones/:zoneId/speed). */
import type { SpeedOverview, SpeedPage, SpeedRegion, SpeedReport, SpeedSchedule, SpeedTest, SpeedTestInput } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { SpeedOverview, SpeedPage, SpeedReport, SpeedTest };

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
    api<SpeedSchedule>(speed(zoneId) + '/schedule', { method: 'POST', body: { url, region } }),
  unschedule: (zoneId: string, url: string, region: string) => api<void>(speed(zoneId) + '/schedule' + query(url, region), { method: 'DELETE' }),
};
