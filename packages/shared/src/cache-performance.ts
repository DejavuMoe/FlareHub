import { z } from 'zod';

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
