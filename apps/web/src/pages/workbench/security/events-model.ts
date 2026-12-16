/**
 * Security events, the parts without React: the filter syntax people type into the search box, and the labels
 * for actions, services and countries.
 *
 * Filters are `key:value` tokens (`action:block country:CN path:/login`), values with spaces in quotes
 * (`ua:"curl/8.7.1 extra"`). A token without a key is recognised when its shape says what it is: an IP address,
 * a Ray ID, `AS13335`, a path.
 */
import type { TFunction } from 'i18next';
import type { EventFilterKey, EventFilters, SecurityEventsOverview, TopList } from '../../../lib/api-security';

export const FILTER_KEYS: readonly EventFilterKey[] = ['action', 'source', 'ruleId', 'country', 'ip', 'asn', 'host', 'path', 'method', 'userAgent', 'ray'];

/** The key each filter is written with in the search box; the others below are accepted too. */
const WRITTEN: Record<EventFilterKey, string> = {
  action: 'action', source: 'service', ruleId: 'rule', country: 'country', ip: 'ip', asn: 'asn',
  host: 'host', path: 'path', method: 'method', userAgent: 'ua', ray: 'ray',
};
/** The keys as people write them, for help text. */
export const WRITTEN_KEYS = FILTER_KEYS.map((key) => WRITTEN[key]);
const ALIASES: Record<string, EventFilterKey> = {
  ...Object.fromEntries(FILTER_KEYS.map((key) => [key.toLowerCase(), key])),
  ...Object.fromEntries(Object.entries(WRITTEN).map(([key, written]) => [written, key as EventFilterKey])),
  rule: 'ruleId', service: 'source', ua: 'userAgent', 'user-agent': 'userAgent', useragent: 'userAgent', rayid: 'ray', hostname: 'host',
};

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-f:]*:[0-9a-f:.]*$/i;

/** What a value without a key is, judging by its shape. */
export function guessFilter(value: string): EventFilterKey | undefined {
  if (IPV4.test(value) || (IPV6.test(value) && value.includes('::')) || /^[0-9a-f]{1,4}(:[0-9a-f]{1,4}){7}$/i.test(value)) return 'ip';
  if (/^[0-9a-f]{16}(-[a-z]{3})?$/i.test(value)) return 'ray';
  if (/^AS\d{1,10}$/i.test(value)) return 'asn';
  if (value.startsWith('/')) return 'path';
  return undefined;
}

export interface ParsedQuery {
  filters: EventFilters;
  /** Tokens that are neither a known `key:value` nor a recognisable value. */
  unknown: string[];
}

export function parseEventQuery(text: string): ParsedQuery {
  const filters: EventFilters = {};
  const unknown: string[] = [];
  for (const match of text.matchAll(/(?:([A-Za-z-]+):)?(?:"([^"]*)"|(\S+))/g)) {
    const [raw, key, quoted, bare] = match;
    const value = (quoted ?? bare ?? '').trim();
    if (!value) continue;
    const field = key ? ALIASES[key.toLowerCase()] : guessFilter(value);
    // `abcd::1` reads like a key; take the whole token as a value when it is one.
    const whole = !field && key ? guessFilter(raw) : undefined;
    if (field) filters[field] = value;
    else if (whole) filters[whole] = raw;
    else unknown.push(raw);
  }
  return { filters, unknown };
}

export function formatEventQuery(filters: EventFilters): string {
  return FILTER_KEYS.filter((key) => filters[key]).map((key) => {
    const value = filters[key]!.replace(/"/g, '');
    return `${WRITTEN[key]}:${/\s/.test(value) ? `"${value}"` : value}`;
  }).join(' ');
}

export function withFilter(filters: EventFilters, key: EventFilterKey, value: string | undefined): EventFilters {
  const next = { ...filters };
  if (value) next[key] = value;
  else delete next[key];
  return next;
}

/** The filter a click on an entry of a top list adds. */
export const TOP_LIST_FILTER: Record<TopList, EventFilterKey> = {
  actions: 'action', sources: 'source', rules: 'ruleId', countries: 'country', hosts: 'host', paths: 'path', ips: 'ip', asns: 'asn', userAgents: 'userAgent',
};

// ---- Labels -----------------------------------------------------------------------------------------------

export type ActionClass = 'block' | 'challenge' | 'other';

export function classifyAction(action: string): ActionClass {
  const normalized = action.toLowerCase().replace(/[^a-z]/g, '');
  if (normalized.includes('block') || normalized === 'connectionclose' || normalized === 'drop') return 'block';
  if (normalized.includes('challenge')) return 'challenge';
  return 'other';
}

const ACTIONS: Record<string, string> = {
  block: 'block', managedchallenge: 'managedChallenge', challenge: 'challenge', jschallenge: 'jsChallenge', log: 'log', allow: 'allow',
  skip: 'skip', bypass: 'bypass', connectionclose: 'connectionClose',
};

export function actionLabel(t: TFunction, action: string): string {
  const normalized = action.toLowerCase().replace(/[^a-z]/g, '');
  const key = ACTIONS[normalized]
    ?? (normalized.endsWith('solved') ? 'solved' : normalized.endsWith('failed') ? 'failed' : /(bypassed|skipped)$/.test(normalized) ? 'passed' : undefined);
  return key ? t('sev_action_' + key) : action;
}

const SOURCES = new Set([
  'firewallcustom', 'firewallmanaged', 'ratelimit', 'l7ddos', 'botfight', 'botmanagement', 'securitylevel', 'ip', 'iprange', 'country', 'asn',
  'uablock', 'zonelockdown', 'waf', 'firewallrules', 'hot', 'bic', 'validation', 'apishield', 'dlp',
]);

export function sourceLabel(t: TFunction, source: string): string {
  const normalized = source.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SOURCES.has(normalized) ? t('sev_source_' + normalized) : source;
}

export function countryLabel(t: TFunction, code: string, language: string | undefined): string {
  const upper = code.toUpperCase();
  if (upper === 'T1') return t('sev_country_tor');
  if (upper === 'XX' || !upper) return t('sev_country_unknown');
  try {
    const name = new Intl.DisplayNames(language ? [language] : [], { type: 'region' }).of(upper);
    return name && name !== upper ? `${name} (${upper})` : upper;
  } catch {
    return upper;
  }
}

/** How a filter value reads in a chip or a top list. */
export function filterValueLabel(t: TFunction, key: EventFilterKey, value: string, language: string | undefined, label?: string): string {
  if (key === 'action') return actionLabel(t, value);
  if (key === 'source') return sourceLabel(t, value);
  if (key === 'country') return countryLabel(t, value, language);
  if (key === 'asn') return `AS${value.replace(/^AS/i, '')}${label ? ` ${label}` : ''}`;
  if (key === 'ruleId') return label || value;
  return value;
}

export function totalsByClass(series: SecurityEventsOverview['series']) {
  return series.reduce((totals, point) => ({
    block: totals.block + point.block, challenge: totals.challenge + point.challenge, other: totals.other + point.other,
  }), { block: 0, challenge: 0, other: 0 });
}

/** Indexes that get an axis label: round minutes, hours and midnights, or every n-th column when none fall on one. */
export function axisTicks(points: ReadonlyArray<{ ts: number }>, bucket: SecurityEventsOverview['bucket']): number[] {
  const round = (date: Date) => bucket === 'minute' ? date.getMinutes() % 10 === 0
    : bucket === 'hour' ? (points.length > 48 ? date.getHours() === 0 && date.getMinutes() === 0 : date.getHours() % 3 === 0 && date.getMinutes() === 0)
      : false;
  const marked = points.flatMap((point, index) => round(new Date(point.ts)) ? [index] : []);
  if (marked.length >= 2) return marked;
  const step = Math.max(1, Math.ceil(points.length / 7));
  return points.flatMap((_, index) => index % step === 0 ? [index] : []);
}
