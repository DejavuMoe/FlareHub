/**
 * IP access rules without React: what a typed value is, whether Cloudflare will take it, how it is written, and
 * which rules a search matches.
 */
import type { AccessRule, AccessRuleMode, AccessRuleScope, AccessRuleTarget } from '../../../lib/api-security';
import type { PlanId } from '../../../lib/api';

const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4 = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);

/** A loose IPv6 check (hex groups, at most one `::`); Cloudflare has the last word. */
function isIpv6(value: string) {
  if (!/^[0-9a-f:]+$/i.test(value) || !value.includes(':') || value.split('::').length > 2) return false;
  const groups = value.split(':');
  if (groups.some((group) => group.length > 4)) return false;
  return value.includes('::') ? groups.length <= 8 : groups.length === 8;
}

/** Cloudflare takes IPv4 /16 and /24 ranges and IPv6 /32, /48, /64 and /128 ranges. */
function isRange(value: string) {
  const [address, prefix, extra] = value.split('/');
  if (!address || !prefix || extra !== undefined) return false;
  if (IPV4.test(address)) return prefix === '16' || prefix === '24';
  return isIpv6(address) && ['32', '48', '64', '128'].includes(prefix);
}

/** ISO 3166-1 alpha-2 codes, T1 for Tor exit nodes, XX for unknown. */
const COUNTRY = /^(?:[A-Z]{2}|T1)$/i;
const ASN = /^(?:AS)?[1-9]\d{0,9}$/i;

export function validValue(target: AccessRuleTarget, raw: string): boolean {
  const value = raw.trim();
  if (target === 'ip') return IPV4.test(value);
  if (target === 'ip6') return isIpv6(value);
  if (target === 'ip_range') return isRange(value);
  if (target === 'asn') return ASN.test(value) && Number(value.replace(/^AS/i, '')) <= 4294967295;
  return COUNTRY.test(value);
}

/** The value as Cloudflare stores it: country codes upper case, ASNs as `AS…`. */
export function normalizeValue(target: AccessRuleTarget, raw: string): string {
  const value = raw.trim();
  if (target === 'country') return value.toUpperCase();
  if (target === 'asn') return 'AS' + value.replace(/^AS/i, '');
  return value;
}

/** What a typed value most likely is, so the target follows the value; `null` while it is not recognisable. */
export function guessTarget(raw: string): AccessRuleTarget | null {
  const value = raw.trim();
  if (!value) return null;
  if (value.includes('/')) return isRange(value) ? 'ip_range' : null;
  if (IPV4.test(value)) return 'ip';
  if (isIpv6(value)) return 'ip6';
  if (/^AS\d+$/i.test(value) || /^\d+$/.test(value)) return 'asn';
  if (COUNTRY.test(value)) return 'country';
  return null;
}

/**
 * "Country block is only available on Enterprise plans." Only a zone's own rules are checked: an account rule may
 * hold one when the account is entitled to it, which only Cloudflare knows.
 */
export function countryBlockRefused(mode: AccessRuleMode | string, target: AccessRuleTarget | string, plan: PlanId, scope: AccessRuleScope) {
  return scope === 'zone' && mode === 'block' && target === 'country' && plan !== 'enterprise';
}

/** Rules the caller may change: account rules need account access, user rules are never changed here. */
export function editable(rule: Pick<AccessRule, 'scope'>, canWriteZone: boolean, canWriteAccount: boolean) {
  return rule.scope === 'zone' ? canWriteZone : rule.scope === 'account' ? canWriteAccount : false;
}

/** Case-insensitive match on the value, the notes and a label (such as a country's name). */
export function matchesQuery(rule: Pick<AccessRule, 'value' | 'notes'>, query: string, label = '') {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [rule.value, rule.notes, label].some((text) => text.toLowerCase().includes(needle));
}

/** Allow first, then block, then the challenges: what reaches the origin is decided in that order of importance. */
const MODE_ORDER: Record<string, number> = { whitelist: 0, block: 1, managed_challenge: 2, js_challenge: 3, challenge: 4 };
const SCOPE_ORDER: Record<AccessRuleScope, number> = { zone: 0, account: 1, user: 2 };

/** This zone's rules before inherited ones; newest first within each. */
export function sortRules<T extends Pick<AccessRule, 'scope' | 'createdOn' | 'mode' | 'value'>>(rules: T[]): T[] {
  return [...rules].sort((a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope]
    || (b.createdOn ?? '').localeCompare(a.createdOn ?? '')
    || (MODE_ORDER[a.mode] ?? 9) - (MODE_ORDER[b.mode] ?? 9)
    || a.value.localeCompare(b.value));
}
