/**
 * Cache add-ons API client (/api/zones/:zoneId/cache/performance, /variants, /reserve/clear): Cache Reserve and its
 * clear, Regional Tiered Cache, Argo Smart Routing and cache variants.
 */
import type { CachePerformance, CacheVariantsInput, CacheVariantsResult, ReserveClear, UpdateCachePerformanceInput } from '@flarehub/shared';
import { ApiError, api, endpoint, type FieldResult } from './api';

export type { CacheFeature as Feature, CachePerformance, CacheVariants as Variants, OnOff as OnOffValue } from '@flarehub/shared';

export const clearRunning = (clear: ReserveClear | null | undefined) => !!clear && clear.state.toLowerCase().startsWith('in');

const cache = (zoneId: string) => endpoint('/zones', zoneId) + '/cache';

export const cachePerformanceKeys = {
  overview: (zoneId: string) => ['zone', zoneId, 'cache', 'performance'] as const,
};

export const cachePerformanceApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<CachePerformance>(cache(zoneId) + '/performance', { signal }),
  /** One field at a time in the UI: a field Cloudflare refused comes back as that field's error. */
  update: async (zoneId: string, input: UpdateCachePerformanceInput) => {
    try {
      return await api<{ results: FieldResult[] }>(cache(zoneId) + '/performance', { method: 'PATCH', body: input });
    } catch (error) {
      const failed = error instanceof ApiError && Array.isArray(error.details.results)
        ? (error.details.results as FieldResult[]).find((result) => !result.ok) : undefined;
      if (failed && error instanceof ApiError) throw new ApiError(error.status, error.code, failed.error ?? error.detail, error.details);
      throw error;
    }
  },
  setVariants: (zoneId: string, input: CacheVariantsInput) =>
    api<CacheVariantsResult>(cache(zoneId) + '/variants', { method: 'PUT', body: input }),
  clearReserve: (zoneId: string) => api<{ clear: ReserveClear }>(cache(zoneId) + '/reserve/clear', { method: 'POST' }),
};
