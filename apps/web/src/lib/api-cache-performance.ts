/**
 * Cache add-ons API client (/api/zones/:zoneId/cache/performance, /variants, /reserve/clear): Cache Reserve and its
 * clear, Regional Tiered Cache, Argo Smart Routing and cache variants.
 */
import type { CacheVariantsInput, UpdateCachePerformanceInput } from '@flarehub/shared';
import { ApiError, api, endpoint, type FieldResult, type PlanId } from './api';

/** Why a feature is missing: the plan (with the plan it needs) or Cloudflare refused (not subscribed). */
export type Unavailable =
  | { available: false; reason: 'plan'; needs: 'enterprise' }
  | { available: false; reason: 'entitlement'; message: string };

export type Feature<T> = ({ available: true; editable: boolean } & T) | Unavailable;

export interface ReserveClear {
  /** `In-progress` or `Completed`. */
  state: string;
  startedAt: string | null;
  endedAt: string | null;
}

export type OnOffValue = 'on' | 'off';
export type Variants = Record<string, string[]>;

export interface CachePerformance {
  zone: { cfZoneId: string; name: string; plan: PlanId };
  cacheReserve: Feature<{ value: OnOffValue; clear: ReserveClear | null }>;
  regionalTieredCache: Feature<{ value: OnOffValue }>;
  argoSmartRouting: Feature<{ value: OnOffValue }>;
  variants: Feature<{ value: Variants | null }>;
}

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
    api<{ value: Variants | null; changed: boolean; snapshotId: string | null }>(cache(zoneId) + '/variants', { method: 'PUT', body: input }),
  clearReserve: (zoneId: string) => api<{ clear: ReserveClear }>(cache(zoneId) + '/reserve/clear', { method: 'POST' }),
};
