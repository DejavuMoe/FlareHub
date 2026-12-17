import { HoldEnableSchema, HoldUpdateSchema, SecurityTxtSchema, type SecurityTxt, type ZoneHold } from '@flarehub/shared';
import type { z } from 'zod';

// ---------------------------------------------------------------------------------------
// Zone Hold and security.txt: two small zone-level protections.
//
// A zone hold stops anyone else in the organisation from adding this zone's hostname to another account (and,
// with `include_subdomains`, from adding its subdomains or SSL for SaaS custom hostnames). Holds are an Enterprise
// feature and are on by default there. A hold can be released until a time (`hold_after`), when Cloudflare turns
// it back on by itself, or removed.
//
// security.txt (RFC 9116) is served by Cloudflare at /.well-known/security.txt when enabled; otherwise requests
// pass through to the origin.
// ---------------------------------------------------------------------------------------

export const HOLD_PATH = '/hold';
export const SECURITY_TXT_PATH = '/security-center/securitytxt';

/** How long a hold can be released at a time from FlareHub; Cloudflare itself sets no limit. */
export const MAX_RELEASE_DAYS = 30;

export type HoldView = ZoneHold;

const str = (value: unknown) => (typeof value === 'string' && value ? value : null);

/**
 * `hold_after` in the future means the hold is released until then, whatever `hold` says (Cloudflare documents
 * `hold` as whether the hold is in force, so it may read false while released). A past `hold_after` is the moment
 * the hold took effect.
 */
export function serializeHold(raw: unknown, now = Date.now()): HoldView {
  const hold = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const after = str(hold.hold_after);
  const afterTime = after ? Date.parse(after) : NaN;
  const released = Number.isFinite(afterTime) && afterTime > now;
  return {
    state: released ? 'released' : hold.hold === true ? 'on' : 'off',
    includeSubdomains: hold.include_subdomains === true,
    releasedUntil: released ? new Date(afterTime).toISOString() : null,
  };
}

export { HoldEnableSchema, HoldUpdateSchema };

/** `?until=` of a release: a time in the next 30 days. */
export function releaseUntil(value: string | undefined, now = Date.now()): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || time <= now + 60_000 || time > now + MAX_RELEASE_DAYS * 86_400_000) return null;
  // RFC 3339 without milliseconds, as in Cloudflare's examples.
  return new Date(Math.floor(time / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

// ---- security.txt ----------------------------------------------------------------------

export { SecurityTxtSchema };
export type SecurityTxtInput = z.infer<typeof SecurityTxtSchema>;

export type SecurityTxtView = SecurityTxt;

const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : []);

/** The zone's file, or null when none is configured (no contact or no expiry: Cloudflare requires both). */
export function serializeSecurityTxt(raw: unknown): SecurityTxtView | null {
  if (!raw || typeof raw !== 'object') return null;
  const file = raw as Record<string, unknown>;
  const contact = strings(file.contact);
  const expires = str(file.expires);
  if (!contact.length || !expires) return null;
  return {
    enabled: file.enabled === true,
    contact,
    expires,
    encryption: strings(file.encryption),
    acknowledgments: strings(file.acknowledgments),
    canonical: strings(file.canonical),
    policy: strings(file.policy),
    hiring: strings(file.hiring),
    preferredLanguages: str(file.preferred_languages) ?? '',
  };
}

/** What Cloudflare takes: snake_case, and `expires` without milliseconds. */
export function securityTxtBody(input: SecurityTxtInput) {
  return {
    enabled: input.enabled,
    contact: input.contact,
    expires: new Date(Date.parse(input.expires)).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    encryption: input.encryption,
    acknowledgments: input.acknowledgments,
    canonical: input.canonical,
    policy: input.policy,
    hiring: input.hiring,
    preferred_languages: input.preferredLanguages,
  };
}
