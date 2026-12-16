import { z } from 'zod';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import type { PlanId, ZoneContext } from './zone-context';
import { readResource, zonePath } from './zone-resources';

/**
 * Leaked credentials detection (`/zones/{zone_id}/leaked-credential-checks`). When it is on, Cloudflare checks
 * the credentials in login requests against known breaches and sets request fields that custom and rate limiting
 * rules can act on. It finds logins of common applications by itself; Enterprise zones can add custom detection
 * locations (`/detections`): ruleset expressions that say where the username and password are in a request.
 *
 * The on/off switch is a snapshotted zone resource (`leaked_credential_checks`), like the hidden tweak it was;
 * custom detections are written directly and audited.
 */

export const CHECKS_PATH = '/leaked-credential-checks';
export const DETECTIONS_PATH = CHECKS_PATH + '/detections';

/** Request fields the detection sets, with the lowest plan that gets each (developers.cloudflare.com/waf/detections/leaked-credentials). */
export const DETECTION_FIELDS = [
  { field: 'cf.waf.credential_check.password_leaked', minPlan: 'free' },
  { field: 'cf.waf.credential_check.username_and_password_leaked', minPlan: 'pro' },
  { field: 'cf.waf.credential_check.username_leaked', minPlan: 'enterprise' },
  { field: 'cf.waf.credential_check.username_password_similar', minPlan: 'enterprise' },
  { field: 'cf.waf.auth_detected', minPlan: 'enterprise' },
] as const satisfies ReadonlyArray<{ field: string; minPlan: PlanId }>;

/** Custom detection locations are an Enterprise feature. */
export const customDetectionsAvailable = (plan: PlanId) => plan === 'enterprise';

const expression = (label: string) => z.string().trim().max(4096, `${label} expression is too long`)
  .refine((value) => !/[\r\n]/.test(value), `${label} expression must be on one line`);

/** One custom detection: where the username (required) and the password (optional) are in a request. */
export const DetectionSchema = z.object({
  username: expression('Username').pipe(z.string().min(1, 'Enter the expression that finds the username')),
  password: expression('Password').transform((value) => value || undefined).optional(),
}).strict();
export type DetectionInput = z.infer<typeof DetectionSchema>;

export const StatusSchema = z.object({ enabled: z.boolean() }).strict();

export interface Detection {
  id: string;
  username: string;
  password: string | null;
}

export function serializeDetection(raw: unknown): Detection | null {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  if (typeof value.id !== 'string' || typeof value.username !== 'string') return null;
  return { id: value.id, username: value.username, password: typeof value.password === 'string' && value.password ? value.password : null };
}

/** Body Cloudflare takes: the password expression is left out when there is none. */
export function detectionBody(input: DetectionInput) {
  return input.password ? { username: input.username, password: input.password } : { username: input.username };
}

export interface LeakedCredentialsView {
  enabled: boolean;
  /** Custom detection locations can be added (Enterprise). */
  customAvailable: boolean;
  /** Custom detections; null where they are not available or could not be read. */
  detections: Detection[] | null;
  fields: Array<{ field: string; minPlan: PlanId }>;
}

export async function listDetections(ctx: ZoneContext): Promise<Detection[]> {
  const { result } = await cfFetch<unknown[]>(ctx.auth, zonePath(ctx, DETECTIONS_PATH), { priority: ctx.priority });
  return (Array.isArray(result) ? result : []).map(serializeDetection).filter((item): item is Detection => item !== null);
}

export async function readLeakedCredentials(ctx: ZoneContext): Promise<LeakedCredentialsView> {
  const state = await readResource(ctx, { type: 'leaked_credential_checks' }) as { enabled: boolean };
  const customAvailable = customDetectionsAvailable(ctx.plan);
  let detections: Detection[] | null = null;
  if (customAvailable) {
    try {
      detections = await listDetections(ctx);
    } catch (error) {
      // An Enterprise zone without the entitlement answers 403: show the switch, not an error.
      if (!(error instanceof CloudflareApiError && (error.status === 403 || error.status === 404))) throw error;
    }
  }
  return { enabled: state.enabled, customAvailable, detections, fields: DETECTION_FIELDS.map((item) => ({ ...item })) };
}

/** "username lookup_json_string(…); password lookup_json_string(…)" for audit summaries. */
export function describeDetection(input: { username: string; password?: string | null }) {
  const clip = (text: string) => (text.length > 120 ? text.slice(0, 117) + '…' : text);
  return `username ${clip(input.username)}` + (input.password ? `; password ${clip(input.password)}` : '');
}
