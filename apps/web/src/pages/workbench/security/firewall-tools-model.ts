/**
 * User Agent Blocking and Zone Lockdown without React: what the dialogs accept (the server checks the same), how
 * lines are read, and the order rules are listed in.
 */
import { FORMATS } from '@flarehub/shared';
import type { Lockdown, UaRule } from '../../../lib/api-security';
import { validValue } from './access-model';

/** One entry per line; commas and blanks separate entries too, so a pasted list works. */
export function parseLines(text: string): string[] {
  const out: string[] = [];
  for (const entry of text.split(/[\s,]+/)) {
    const value = entry.trim();
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

/** An IPv4 or IPv6 address, an IPv4 /16 or /24, or an IPv6 /32, /48 or /64 range. */
export function lockdownAddressValid(raw: string): boolean {
  const value = raw.trim();
  if (validValue('ip', value) || validValue('ip6', value)) return true;
  const [address, prefix, extra] = value.split('/');
  if (!address || !prefix || extra !== undefined) return false;
  if (validValue('ip', address)) return prefix === '16' || prefix === '24';
  return validValue('ip6', address) && ['32', '48', '64'].includes(prefix);
}

/**
 * A URL as Cloudflare stores it, or `null` when it is not on the zone: no scheme, lower-case host, `*` wildcards. A
 * line that starts with `/` is a path on the zone itself.
 */
export function lockdownUrl(raw: string, zoneName: string): string | null {
  let value = raw.trim().replace(/^https?:\/\//i, '');
  if (value.startsWith('/')) value = zoneName + value;
  if (!value || value.length > 2048 || /\s/.test(value)) return null;
  const slash = value.indexOf('/');
  const host = (slash < 0 ? value : value.slice(0, slash)).toLowerCase();
  const path = slash < 0 ? '' : value.slice(slash);
  const zone = zoneName.toLowerCase();
  const inZone = host === zone || host.endsWith('.' + zone);
  if (!inZone || !FORMATS.urlPatternHost.test(host)) return null;
  return host + path;
}

export interface LockdownDraft {
  urls: string[];
  addresses: string[];
  /** Lines that are not on the zone, or not an address Cloudflare takes. */
  badUrls: string[];
  badAddresses: string[];
}

export function readLockdownDraft(urlText: string, addressText: string, zoneName: string): LockdownDraft {
  const urls: string[] = [];
  const badUrls: string[] = [];
  for (const line of parseLines(urlText)) {
    const url = lockdownUrl(line, zoneName);
    if (!url) badUrls.push(line);
    else if (!urls.includes(url)) urls.push(url);
  }
  const lines = parseLines(addressText);
  return { urls, badUrls, addresses: lines.filter(lockdownAddressValid), badAddresses: lines.filter((line) => !lockdownAddressValid(line)) };
}

/** User agent rules match the whole header exactly: a `*` is a literal star, not a wildcard. */
export const looksLikeWildcard = (userAgent: string) => userAgent.includes('*');

const contains = (texts: string[], query: string) => {
  const needle = query.trim().toLowerCase();
  return !needle || texts.some((text) => text.toLowerCase().includes(needle));
};

export const uaMatches = (rule: Pick<UaRule, 'userAgent' | 'description'>, query: string) => contains([rule.userAgent, rule.description], query);
export const lockdownMatches = (rule: Pick<Lockdown, 'urls' | 'addresses' | 'description'>, query: string) =>
  contains([...rule.urls, ...rule.addresses, rule.description], query);

/** Active rules first, then by user agent. */
export function sortUaRules<T extends Pick<UaRule, 'paused' | 'userAgent'>>(rules: T[]): T[] {
  return [...rules].sort((a, b) => Number(a.paused) - Number(b.paused) || a.userAgent.localeCompare(b.userAgent));
}

/** In the order Cloudflare evaluates them: by priority (lowest first, unset last), then newest first. */
export function sortLockdowns<T extends Pick<Lockdown, 'priority' | 'createdOn'>>(rules: T[]): T[] {
  return [...rules].sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity)
    || (b.createdOn ?? '').localeCompare(a.createdOn ?? ''));
}
