import { z } from 'zod';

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

export type HoldState = 'on' | 'released' | 'off';

export interface HoldView {
  state: HoldState;
  includeSubdomains: boolean;
  /** While released: when Cloudflare turns the hold back on. */
  releasedUntil: string | null;
}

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

export const HoldEnableSchema = z.object({ includeSubdomains: z.boolean().default(false) }).strict();
export const HoldUpdateSchema = z.object({ includeSubdomains: z.boolean() }).strict();

/** `?until=` of a release: a time in the next 30 days. */
export function releaseUntil(value: string | undefined, now = Date.now()): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || time <= now + 60_000 || time > now + MAX_RELEASE_DAYS * 86_400_000) return null;
  // RFC 3339 without milliseconds, as in Cloudflare's examples.
  return new Date(Math.floor(time / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

// ---- security.txt ----------------------------------------------------------------------

const URI = /^[a-z][a-z0-9+.-]*:\S+$/i;
const MAX_ENTRIES = 20;

/** A URI with one of `schemes`; `https:` URLs must parse. */
function uri(schemes: string[], label: string) {
  return z.string().trim().max(512).refine((value) => {
    if (!URI.test(value)) return false;
    const scheme = value.slice(0, value.indexOf(':')).toLowerCase();
    if (!schemes.includes(scheme)) return false;
    if (scheme !== 'https') return true;
    try {
      return Boolean(new URL(value).hostname);
    } catch {
      return false;
    }
  }, `${label} must be a ${schemes.map((scheme) => scheme + ':').join(', ')} URI`);
}

const list = (schemes: string[], label: string) => z.array(uri(schemes, label)).max(MAX_ENTRIES).default([]);

/** RFC 5646 tags separated by commas, such as `en, zh-CN`. */
const LANGUAGES = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*(?:\s*,\s*[a-z]{2,8}(?:-[a-z0-9]{1,8})*)*$/i;

export const SecurityTxtSchema = z.object({
  enabled: z.boolean().default(true),
  /** How researchers reach you: `mailto:`, `tel:` or an `https:` page. */
  contact: z.array(uri(['mailto', 'tel', 'https'], 'Contact')).min(1, 'Add at least one contact').max(MAX_ENTRIES),
  /** When the file goes stale. RFC 9116 asks for less than a year ahead. */
  expires: z.iso.datetime({ offset: true }),
  /** Where to find the key to encrypt reports with (never the key itself). */
  encryption: list(['https', 'dns', 'openpgp4fpr'], 'Encryption'),
  acknowledgments: list(['https'], 'Acknowledgments'),
  canonical: list(['https'], 'Canonical'),
  policy: list(['https'], 'Policy'),
  hiring: list(['https'], 'Hiring'),
  preferredLanguages: z.string().trim().max(200).refine((value) => !value || LANGUAGES.test(value), 'Preferred languages are language tags such as en, zh-CN').default(''),
}).strict().superRefine((file, ctx) => {
  // A stale file must not be served; one that is not served may keep its old date (turning off an expired file).
  if (file.enabled && Date.parse(file.expires) <= Date.now()) ctx.addIssue({ code: 'custom', path: ['expires'], message: 'Expires must be in the future while the file is served' });
});
export type SecurityTxtInput = z.infer<typeof SecurityTxtSchema>;

export interface SecurityTxtView {
  enabled: boolean;
  contact: string[];
  expires: string;
  encryption: string[];
  acknowledgments: string[];
  canonical: string[];
  policy: string[];
  hiring: string[];
  preferredLanguages: string;
}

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
