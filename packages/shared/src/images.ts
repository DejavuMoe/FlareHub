import { z } from 'zod';
import type { ProductUnavailable } from './hyperdrive';
import { keyed } from './validation';

/**
 * Cloudflare Images of an account (`/accounts/{account_id}/images/v1`, `/v2`): stored images, the variants they are
 * delivered in, and the keys signed delivery URLs are made with. Images is a paid subscription: an account without
 * it is answered with `available: false`.
 */

/** Largest file Cloudflare takes in one upload request, and so the largest FlareHub relays. */
export const IMAGES_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** Images per page of the list (Cloudflare's v2 list accepts 10 to 10,000). */
export const IMAGES_PAGE_SIZE = 50;

export const IMAGE_VARIANT_FITS = ['scale-down', 'contain', 'cover', 'crop', 'pad'] as const;
export type ImageVariantFit = (typeof IMAGE_VARIANT_FITS)[number];
export const IMAGE_VARIANT_METADATA = ['keep', 'copyright', 'none'] as const;
export type ImageVariantMetadata = (typeof IMAGE_VARIANT_METADATA)[number];
/** Largest edge Cloudflare Images delivers. */
export const IMAGE_MAX_DIMENSION = 12_000;

const isWebUrl = (value: string) => {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') && Boolean(url.hostname);
  } catch {
    return false;
  }
};

/** A URL Cloudflare fetches an image or video from. */
export const MediaSourceUrl = z.string().trim().min(1, { message: 'Enter a URL', ...keyed('required') }).max(2048)
  .refine(isWebUrl, { message: 'Enter an http:// or https:// URL', ...keyed('webUrl') });

export const ImageVariantName = z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(99)
  .regex(/^[a-zA-Z0-9]+$/, 'Use letters and digits only');

export const ImageSigningKeyName = z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(20)
  .regex(/^[a-zA-Z0-9]+$/, 'Use letters and digits only');

const Dimension = z.number().int().min(1).max(IMAGE_MAX_DIMENSION);

const VariantFields = {
  fit: z.enum(IMAGE_VARIANT_FITS),
  width: Dimension,
  height: Dimension,
  metadata: z.enum(IMAGE_VARIANT_METADATA),
  /** The variant stays public even for images that require signed URLs (thumbnails, avatars). */
  neverRequireSignedURLs: z.boolean().default(false),
};

export const CreateImageVariantSchema = z.object({ id: ImageVariantName, ...VariantFields }).strict();
export type CreateImageVariantInput = z.input<typeof CreateImageVariantSchema>;

/** The name of a variant is fixed: it is part of every delivery URL. */
export const UpdateImageVariantSchema = z.object(VariantFields).strict();
export type UpdateImageVariantInput = z.input<typeof UpdateImageVariantSchema>;

export const UploadImageFromUrlSchema = z.object({ url: MediaSourceUrl, requireSignedURLs: z.boolean().default(false) }).strict();
export type UploadImageFromUrlInput = z.input<typeof UploadImageFromUrlSchema>;

export const UpdateImageSchema = z.object({ requireSignedURLs: z.boolean() }).strict();
export type UpdateImageInput = z.input<typeof UpdateImageSchema>;

export const CreateImageSigningKeySchema = z.object({ name: ImageSigningKeyName }).strict();

export const ImagesListQuerySchema = z.object({ cursor: z.string().max(64).optional() });

export interface CfImage {
  id: string;
  filename: string | null;
  uploaded: string | null;
  requireSignedURLs: boolean;
  creator: string | null;
  /** The image's own key-value metadata. */
  meta: Record<string, unknown>;
  /** Delivery URL of each variant (`https://imagedelivery.net/<account hash>/<id>/<variant>`). */
  variants: Array<{ name: string; url: string }>;
}

export interface ImageVariant {
  id: string;
  fit: ImageVariantFit;
  width: number;
  height: number;
  metadata: ImageVariantMetadata;
  neverRequireSignedURLs: boolean;
}

/** A signing key, by name: its value is shown once when it is created and otherwise only through an audited reveal. */
export interface ImageSigningKey {
  name: string;
}

export interface ImagesPage {
  images: CfImage[];
  /** Pass back as `cursor` for the next page; null on the last one. */
  cursor: string | null;
}

export type ImagesOverview = {
  available: true;
  /** Stored images against the plan's allowance. */
  stats: { current: number; allowed: number };
} | ProductUnavailable;
