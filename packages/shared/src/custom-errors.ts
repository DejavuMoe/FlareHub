import { z } from 'zod';
import { keyed, pattern } from './validation';
import type { PlanTier } from './zone-settings';

/**
 * Custom errors: rules in the `http_custom_errors` phase (`serve_error`) that replace the body (and optionally the
 * status) of error responses, and custom error assets (`/zones/{zone_id}/custom_pages/assets`), pages Cloudflare
 * fetches from a URL, stores and serves for those rules.
 */

export const CUSTOM_ERRORS_PHASE = 'http_custom_errors';

/** Custom error rules, and as many assets, a zone may hold; Free zones have none. */
export const CUSTOM_ERROR_LIMITS: Record<PlanTier, number> = { free: 0, pro: 25, business: 50, enterprise: 300 };

export const ERROR_CONTENT_TYPES = ['text/html', 'text/plain', 'application/json', 'text/xml'] as const;
export type ErrorContentType = (typeof ERROR_CONTENT_TYPES)[number];

/** Inline response body of a rule. */
export const ERROR_CONTENT_MAX_BYTES = 10 * 1024;
/** A stored asset, after Cloudflare inlined its images, CSS and scripts. */
export const ERROR_ASSET_MAX_BYTES = 1.5 * 1024 * 1024;

/** Replaced by Cloudflare in error responses and assets. */
export const ERROR_TOKENS = ['::RAY_ID::', '::CLIENT_IP::', '::GEO::'] as const;

/** Where an asset is fetched from: an http(s) URL without credentials. */
export function isWebUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && Boolean(url.hostname);
}

const WebUrl = z.string().trim().min(1).max(2048).refine(isWebUrl, { message: 'Enter an http:// or https:// URL', ...keyed('webUrl') });

export const ErrorAssetNameSchema = z.string().trim().min(1).max(200).regex(...pattern('assetName'));

export const CreateErrorAssetSchema = z.object({
  name: ErrorAssetNameSchema,
  description: z.string().trim().max(500).default(''),
  url: WebUrl,
}).strict();
export type CreateErrorAssetInput = z.input<typeof CreateErrorAssetSchema>;

/** Changing the URL, or sending the same one again, makes Cloudflare fetch the page again. */
export const UpdateErrorAssetSchema = z.object({
  description: z.string().trim().max(500).default(''),
  url: WebUrl,
}).strict();
export type UpdateErrorAssetInput = z.input<typeof UpdateErrorAssetSchema>;

/** Bytes of UTF-8 an inline response takes. */
export function errorContentBytes(content: string): number {
  return new TextEncoder().encode(content).byteLength;
}

/** A starting point for an inline response of each content type; `::RAY_ID::` helps support find the request. */
export const ERROR_CONTENT_TEMPLATES: Record<ErrorContentType, string> = {
  'text/html': `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Something went wrong</title></head>
<body>
  <h1>Something went wrong</h1>
  <p>Please try again in a few minutes. Reference: ::RAY_ID::</p>
</body>
</html>
`,
  'text/plain': 'Something went wrong. Please try again in a few minutes. Reference: ::RAY_ID::\n',
  'application/json': '{"error": "unavailable", "ray_id": "::RAY_ID::"}\n',
  'text/xml': '<?xml version="1.0" encoding="UTF-8"?>\n<error><message>unavailable</message><ray_id>::RAY_ID::</ray_id></error>\n',
};

/**
 * Error Pages (`/zones/{zone_id}/custom_pages/{identifier}`): the pages Cloudflare itself serves for its errors,
 * challenges and blocks, each either Cloudflare's default or a page fetched from a URL. In display order.
 */
export const ERROR_PAGE_IDS = [
  '500_errors', '1000_errors', 'waf_block', 'ip_block', 'ratelimit_block',
  'managed_challenge', 'basic_challenge', 'waf_challenge', 'country_challenge', 'under_attack',
] as const;
export type ErrorPageId = (typeof ERROR_PAGE_IDS)[number];

export const isErrorPageId = (value: string): value is ErrorPageId => (ERROR_PAGE_IDS as readonly string[]).includes(value);

/** Origin statuses Error Pages are never served for; custom error rules can still replace them. */
export const ERROR_PAGE_SKIPPED_STATUSES = [500, 501, 503, 505] as const;

/** Cloudflare's default page, or the page at `url` (fetched again on every save). */
export const UpdateErrorPageSchema = z.object({
  state: z.enum(['default', 'customized']),
  url: z.string().trim().max(2048).default(''),
}).strict().superRefine((value, ctx) => {
  if (value.state === 'customized' && !isWebUrl(value.url)) {
    ctx.addIssue({ code: 'custom', path: ['url'], message: 'Enter an http:// or https:// URL', ...keyed('webUrl') });
  }
});
export type UpdateErrorPageInput = z.input<typeof UpdateErrorPageSchema>;

// ---- Answers of `/api/zones/:zoneId/{error-assets,error-pages}` --------------------------------------

export interface ErrorAsset {
  name: string;
  description: string;
  url: string;
  last_updated: string | null;
  size_bytes: number | null;
}

/** A rule of the custom errors phase that serves an asset. */
export interface AssetUse {
  asset: string;
  ruleId: string | null;
  description: string;
  enabled: boolean;
}

export interface ErrorAssetsOverview {
  plan: PlanTier;
  /** Assets this zone may hold (0 on Free). */
  limit: number;
  assets: ErrorAsset[];
  /** Which rules serve which asset. */
  uses: AssetUse[];
}

/** One of Cloudflare's own error, challenge or block pages. */
export interface ErrorPage {
  id: ErrorPageId;
  description: string;
  state: 'default' | 'customized';
  /** The page's URL; may stay set after a return to the default page. */
  url: string;
  /** Tokens the custom page must contain, such as `::CAPTCHA_BOX::`. */
  required_tokens: string[];
  modified_on: string | null;
}

export interface ErrorPagesOverview {
  plan: PlanTier;
  /** Whether the plan lets the zone replace its error pages (Pro and up). */
  available: boolean;
  pages: ErrorPage[];
}
