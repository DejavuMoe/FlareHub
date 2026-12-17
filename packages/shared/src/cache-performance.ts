import { z } from 'zod';
import type { OnOff as OnOffValue, ZoneRef } from './core-api';

/**
 * Cache and performance switches beyond the basic cache settings: Cache Reserve (with clearing it), Regional Tiered
 * Cache, Argo Smart Routing and cache variants. Each one is a separate Cloudflare product or add-on, so the overview
 * reports per feature whether the zone has it.
 */

const OnOff = z.enum(['on', 'off']);

export const UpdateCachePerformanceSchema = z.object({
  cacheReserve: OnOff.optional(),
  regionalTieredCache: OnOff.optional(),
  argoSmartRouting: OnOff.optional(),
}).strict().refine((value) => Object.keys(value).length > 0, { message: 'Nothing to change' });
export type UpdateCachePerformanceInput = z.input<typeof UpdateCachePerformanceSchema>;

/** File extensions Cloudflare can serve variants for (Enterprise). */
export const VARIANT_EXTENSIONS = ['avif', 'bmp', 'gif', 'jpeg', 'jpg', 'jpg2', 'jp2', 'png', 'tif', 'tiff', 'webp'] as const;
export type VariantExtension = (typeof VARIANT_EXTENSIONS)[number];

/** The image types a variant may be served as. */
export const VARIANT_CONTENT_TYPES = [
  'image/avif', 'image/bmp', 'image/gif', 'image/jpeg', 'image/jp2', 'image/png', 'image/tiff', 'image/webp',
] as const;

const ContentTypes = z.array(z.enum(VARIANT_CONTENT_TYPES)).max(VARIANT_CONTENT_TYPES.length)
  .refine((types) => new Set(types).size === types.length, { message: 'Each content type once' });

/** `value: null` removes every variant; an extension with an empty list has none. */
export const CacheVariantsSchema = z.object({
  value: z.partialRecord(z.enum(VARIANT_EXTENSIONS), ContentTypes).nullable(),
}).strict();
export type CacheVariantsInput = z.input<typeof CacheVariantsSchema>;

// ---- Answers of `/api/zones/:zoneId/cache/performance`, `/variants`, `/reserve/clear` --------------

/** Why a feature is missing: the plan (with the plan it needs) or Cloudflare refused (not subscribed). */
export type CacheFeatureUnavailable =
  | { available: false; reason: 'plan'; needs: 'enterprise' }
  | { available: false; reason: 'entitlement'; message: string };

export type CacheFeature<T> = ({ available: true; editable: boolean } & T) | CacheFeatureUnavailable;

export interface ReserveClear {
  /** `In-progress` or `Completed`. */
  state: string;
  startedAt: string | null;
  endedAt: string | null;
}

/** Content types served per file extension. */
export type CacheVariants = Record<string, string[]>;

export interface CachePerformanceOverview {
  cacheReserve: CacheFeature<{ value: OnOffValue; clear: ReserveClear | null }>;
  regionalTieredCache: CacheFeature<{ value: OnOffValue }>;
  argoSmartRouting: CacheFeature<{ value: OnOffValue }>;
  variants: CacheFeature<{ value: CacheVariants | null }>;
}

export interface CachePerformance extends CachePerformanceOverview {
  zone: ZoneRef;
}

export interface CacheVariantsResult {
  value: CacheVariants | null;
  changed: boolean;
  snapshotId: string | null;
}
