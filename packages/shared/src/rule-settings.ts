import { z } from 'zod';
import type { PlanTier } from './zone-settings';

/**
 * Zone-wide settings of the rules engine: Managed Transforms (`/zones/{zone_id}/managed_headers`), preset header
 * changes Cloudflare applies to requests and responses, and URL normalization (`/zones/{zone_id}/url_normalization`),
 * how Cloudflare rewrites URLs before rules see them and, optionally, before they reach the origin.
 */

/** Request transforms in display order. Cloudflare lists only those the zone's plan and products allow. */
export const MANAGED_REQUEST_TRANSFORMS = [
  'add_visitor_location_headers',
  'add_true_client_ip_headers',
  'remove_visitor_ip_headers',
  'add_client_certificate_headers',
  'add_bot_protection_headers',
  'add_waf_credential_check_status_header',
  'add_waf_content_scan_status_header',
] as const;

/** Response transforms in display order. */
export const MANAGED_RESPONSE_TRANSFORMS = ['add_security_headers', 'remove_x-powered-by_header'] as const;

export type ManagedTransformDirection = 'request' | 'response';

const TransformId = z.string().trim().min(1).max(100);
const TransformToggle = z.object({ id: TransformId, enabled: z.boolean() }).strict();

/** Turns transforms on or off; transforms left out keep their state. */
export const UpdateManagedTransformsSchema = z.object({
  managed_request_headers: z.array(TransformToggle).max(50).optional(),
  managed_response_headers: z.array(TransformToggle).max(50).optional(),
}).strict().refine((value) => (value.managed_request_headers?.length ?? 0) + (value.managed_response_headers?.length ?? 0) > 0, {
  message: 'Name at least one transform',
});
export type UpdateManagedTransformsInput = z.input<typeof UpdateManagedTransformsSchema>;

/** `rfc3986`: RFC 3986 normalization; `cloudflare`: back slashes become slashes and repeated slashes merge first. */
export const URL_NORMALIZATION_TYPES = ['cloudflare', 'rfc3986'] as const;
export type UrlNormalizationType = (typeof URL_NORMALIZATION_TYPES)[number];

/** `incoming`: rules and other features see normalized URLs; `both`: the origin gets them too; `none`: neither. */
export const URL_NORMALIZATION_SCOPES = ['incoming', 'both', 'none'] as const;
export type UrlNormalizationScope = (typeof URL_NORMALIZATION_SCOPES)[number];

export const UrlNormalizationSchema = z.object({
  type: z.enum(URL_NORMALIZATION_TYPES),
  scope: z.enum(URL_NORMALIZATION_SCOPES),
}).strict();
export type UrlNormalizationInput = z.input<typeof UrlNormalizationSchema>;

// ---- Answers of `/api/zones/:zoneId/{managed-transforms,url-normalization}` ------------------------------

export interface ManagedTransform {
  id: string;
  direction: ManagedTransformDirection;
  enabled: boolean;
  /** On while a transform it conflicts with is on: it cannot be turned on until that one is off. */
  has_conflict: boolean;
  conflicts_with: string[];
}

export interface ManagedTransforms {
  plan: PlanTier;
  /** Only the transforms the zone's plan and products allow, request ones first, each in display order. */
  transforms: ManagedTransform[];
}

export interface UrlNormalization {
  type: UrlNormalizationType;
  scope: UrlNormalizationScope;
}
