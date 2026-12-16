import type { HoldState, SecurityTxt, ZoneHold } from '../../../lib/api-security';

// ---- security.txt ----------------------------------------------------------------------

/** The URI lists of the file, in the order the editor shows them. */
export const URI_FIELDS = ['contact', 'policy', 'encryption', 'acknowledgments', 'hiring', 'canonical'] as const;
export type UriField = (typeof URI_FIELDS)[number];

/** The schemes each field accepts (the server checks the same). */
export const FIELD_SCHEMES: Record<UriField, string[]> = {
  contact: ['mailto', 'tel', 'https'],
  policy: ['https'],
  encryption: ['https', 'dns', 'openpgp4fpr'],
  acknowledgments: ['https'],
  hiring: ['https'],
  canonical: ['https'],
};

/** The field names in the file itself (RFC 9116). */
const FIELD_NAMES: Record<UriField, string> = {
  contact: 'Contact', policy: 'Policy', encryption: 'Encryption', acknowledgments: 'Acknowledgments', hiring: 'Hiring', canonical: 'Canonical',
};

const EMAIL = /^[^\s@:/]+@[^\s@/]+\.[^\s@/]+$/;
const PHONE = /^\+?[\d\s().-]{6,}$/;
const HOST = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#]\S*)?$/i;
const URI = /^[a-z][a-z0-9+.-]*:\S+$/i;

/** One line as typed, made a URI where the intent is plain: an email address, a phone number, a bare host. */
export function normalizeUri(line: string, field: UriField): string {
  const value = line.trim();
  // Already a URI; `host:8080` only looks like one.
  if (!value || (URI.test(value) && !/^[^:]+:\d/.test(value))) return value;
  if (field === 'contact' && EMAIL.test(value)) return 'mailto:' + value;
  if (field === 'contact' && PHONE.test(value)) return 'tel:' + value.replace(/[\s()]/g, '');
  if (HOST.test(value) || /^www\./i.test(value)) return 'https://' + value;
  return value;
}

/** The lines of a list field, normalised, blanks and repeats dropped. */
export function readUriLines(text: string, field: UriField): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const value = normalizeUri(line, field);
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

/** The first entry a field would refuse, or null. */
export function invalidUri(values: string[], field: UriField): string | null {
  for (const value of values) {
    if (!URI.test(value) || value.length > 512) return value;
    const scheme = value.slice(0, value.indexOf(':')).toLowerCase();
    if (!FIELD_SCHEMES[field].includes(scheme)) return value;
    if (scheme === 'https') {
      try {
        if (!new URL(value).hostname) return value;
      } catch {
        return value;
      }
    }
  }
  return null;
}

const LANGUAGES = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*(?:\s*,\s*[a-z]{2,8}(?:-[a-z0-9]{1,8})*)*$/i;
export const languagesValid = (value: string) => !value.trim() || LANGUAGES.test(value.trim());

const DAY = 86_400_000;

/** `expired`, `soon` (within 30 days), `long` (more than a year ahead, which RFC 9116 advises against) or `ok`. */
export function expiresState(expires: string, now = Date.now()): 'expired' | 'soon' | 'long' | 'ok' {
  const time = Date.parse(expires);
  if (!Number.isFinite(time) || time <= now) return 'expired';
  if (time - now <= 30 * DAY) return 'soon';
  if (time - now > 366 * DAY) return 'long';
  return 'ok';
}

/** A `<input type="date">` value (UTC) for a timestamp, and back: the file expires at the end of that day, UTC. */
export const toDateInput = (iso: string) => (Number.isFinite(Date.parse(iso)) ? new Date(Date.parse(iso)).toISOString().slice(0, 10) : '');
export const fromDateInput = (date: string) => (/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T23:59:59Z` : '');

/** The date `months` ahead; twelve months stops a day short, to stay under a year. */
export function monthsAhead(months: number, now = Date.now()): string {
  const date = new Date(now);
  date.setUTCMonth(date.getUTCMonth() + months);
  if (months >= 12) date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

/** The file as Cloudflare serves it. */
export function renderSecurityTxt(file: Pick<SecurityTxt, UriField | 'expires' | 'preferredLanguages'>): string {
  const lines: string[] = [];
  const add = (field: UriField) => file[field].forEach((value) => lines.push(`${FIELD_NAMES[field]}: ${value}`));
  add('contact');
  if (file.expires) lines.push(`Expires: ${new Date(Date.parse(file.expires)).toISOString().replace(/\.\d{3}Z$/, 'Z')}`);
  add('encryption');
  add('acknowledgments');
  if (file.preferredLanguages.trim()) lines.push(`Preferred-Languages: ${file.preferredLanguages.trim()}`);
  add('canonical');
  add('policy');
  add('hiring');
  return lines.join('\n');
}

// ---- Zone Hold ---------------------------------------------------------------------------

/** How long a release lasts, in hours. */
export const RELEASE_HOURS = [1, 6, 24, 24 * 7, 24 * 30] as const;

export const releaseEnd = (hours: number, now = Date.now()) => new Date(now + hours * 3_600_000).toISOString();

/** A change to the hold; Undo is one or two of these. */
export type HoldStep =
  | { op: 'enable'; includeSubdomains: boolean }
  | { op: 'subdomains'; includeSubdomains: boolean }
  | { op: 'release'; until: string }
  | { op: 'remove' };

/** What the hold looks like after the steps, for showing a change before Cloudflare confirms it. */
export function predictHold(hold: ZoneHold, steps: HoldStep[]): ZoneHold {
  return steps.reduce<ZoneHold>((current, step) => {
    switch (step.op) {
      case 'enable': return { state: 'on', includeSubdomains: step.includeSubdomains, releasedUntil: null };
      case 'subdomains': return { ...current, includeSubdomains: step.includeSubdomains };
      case 'release': return { ...current, state: 'released', releasedUntil: step.until };
      case 'remove': return { ...current, state: 'off', releasedUntil: null };
    }
  }, hold);
}

/**
 * The steps that put `before` back after a change. A release whose end has passed (or is under two minutes away)
 * cannot be restored and comes back as an active hold.
 */
export function restoreHold(before: ZoneHold, now = Date.now()): HoldStep[] {
  if (before.state === 'off') return [{ op: 'remove' }];
  const enable: HoldStep = { op: 'enable', includeSubdomains: before.includeSubdomains };
  if (before.state === 'released' && before.releasedUntil && Date.parse(before.releasedUntil) > now + 120_000) {
    return [enable, { op: 'release', until: before.releasedUntil }];
  }
  return [enable];
}

/** The steps from `current` that undo a change: the shortest way back to `before`. */
export function undoSteps(current: ZoneHold, before: ZoneHold, now = Date.now()): HoldStep[] {
  const steps = restoreHold(before, now);
  // Only the subdomains changed: flip them back without touching the state.
  if (current.state === before.state && current.releasedUntil === before.releasedUntil && before.state !== 'off') {
    return [{ op: 'subdomains', includeSubdomains: before.includeSubdomains }];
  }
  // Still on, or released: a release moves its end with one call.
  if (before.state === 'released' && current.state !== 'off' && steps.length === 2) return [steps[1]!];
  return steps;
}

export const holdBadge: Record<HoldState, 'success' | 'warning' | 'neutral'> = { on: 'success', released: 'warning', off: 'neutral' };
