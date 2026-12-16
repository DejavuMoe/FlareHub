import { isIP } from 'node:net';
import { z } from 'zod';
import { cfGraphql } from '../cloudflare/client';
import type { PlanId, ZoneContext } from './zone-context';

/**
 * Security events (Security → Events in the Cloudflare dashboard): what the WAF, rate limiting, bot and DDoS
 * protection did to requests, from the GraphQL Analytics API.
 *
 * - `firewallEventsAdaptiveGroups` gives exact counts per dimension: the total, a series per action and the
 *   top values (actions, services, rules, countries, hosts, paths, IPs, ASNs, user agents).
 * - `firewallEventsAdaptive` gives single events (sampled; each stands for `sampleInterval` events).
 *
 * How far back and how wide a query may reach, and whether the grouped dataset exists at all (the dashboard
 * shows only sampled logs on Free), depends on the zone: both are read from the `settings` node first. Without
 * the grouped dataset the counts are estimated from a sample of single events and say so.
 *
 * Every filter compares one field for equality; filter values travel as GraphQL variables, never in the
 * query text.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const EVENT_RANGES = { '1h': HOUR, '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY } as const;
export type EventRange = keyof typeof EVENT_RANGES;

/** Filter keys FlareHub accepts and the firewall event field each one matches. */
export const EVENT_FILTERS = {
  action: 'action',
  source: 'source',
  ruleId: 'ruleId',
  country: 'clientCountryName',
  ip: 'clientIP',
  asn: 'clientAsn',
  host: 'clientRequestHTTPHost',
  path: 'clientRequestPath',
  method: 'clientRequestHTTPMethodName',
  userAgent: 'userAgent',
  ray: 'rayName',
} as const;
export type EventFilterKey = keyof typeof EVENT_FILTERS;
export type EventFilters = Partial<Record<EventFilterKey, string>>;

/**
 * Filter values as people type them: `AS13335` or `13335`, a Ray ID with or without its `-SJC` suffix, a
 * lower-case country code. Each field accepts only what it can hold.
 */
export const EventFiltersSchema = z.object({
  action: z.string().trim().regex(/^[a-z_]{1,40}$/i, 'Expected an action such as block or managed_challenge'),
  source: z.string().trim().regex(/^[a-z0-9_]{1,40}$/i, 'Expected a service such as firewallCustom or waf'),
  ruleId: z.string().trim().regex(/^[a-z0-9_-]{1,64}$/i, 'Expected a rule ID'),
  country: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2}$/, 'Expected a two-letter country code'),
  ip: z.string().trim().refine((value) => isIP(value) !== 0, 'Expected an IPv4 or IPv6 address'),
  asn: z.string().trim().transform((value) => value.replace(/^AS/i, '')).pipe(z.string().regex(/^\d{1,10}$/, 'Expected an AS number')),
  host: z.string().trim().toLowerCase().regex(/^[a-z0-9._:\[\]*-]{1,255}$/, 'Expected a host name'),
  path: z.string().trim().max(2048).regex(/^\//, 'Expected a path starting with /'),
  method: z.string().trim().toUpperCase().regex(/^[A-Z]{3,10}$/, 'Expected an HTTP method'),
  userAgent: z.string().trim().min(1).max(1024),
  ray: z.string().trim().transform((value) => value.replace(/-[a-z]{3}$/i, '').toLowerCase()).pipe(z.string().regex(/^[0-9a-f]{16}$/, 'Expected a Ray ID')),
}).partial().strict();

export const TOP_LIST_NAMES = ['actions', 'sources', 'rules', 'countries', 'hosts', 'paths', 'ips', 'asns', 'userAgents'] as const;
export type TopList = (typeof TOP_LIST_NAMES)[number];
/** Top lists: the field counted and the fields shown with it (the first one is the entry's label). */
const TOP_LISTS: Record<TopList, { field: string; extra: readonly string[] }> = {
  actions: { field: 'action', extra: [] },
  sources: { field: 'source', extra: [] },
  rules: { field: 'ruleId', extra: ['description', 'source'] },
  countries: { field: 'clientCountryName', extra: [] },
  hosts: { field: 'clientRequestHTTPHost', extra: [] },
  paths: { field: 'clientRequestPath', extra: [] },
  ips: { field: 'clientIP', extra: [] },
  asns: { field: 'clientAsn', extra: ['clientASNDescription'] },
  userAgents: { field: 'userAgent', extra: [] },
};
const TOP_SIZE = 10;

const EVENT_FIELDS = [
  'datetime', 'rayName', 'action', 'source', 'ruleId', 'rulesetId', 'description', 'sampleInterval',
  'clientIP', 'clientAsn', 'clientASNDescription', 'clientCountryName',
  'clientRequestHTTPMethodName', 'clientRequestHTTPProtocol', 'clientRequestHTTPHost', 'clientRequestPath', 'clientRequestQuery',
  'clientRefererHost', 'userAgent', 'edgeColoName', 'edgeResponseStatus', 'originResponseStatus',
] as const;
/** Single events listed per page. */
export const EVENT_LIST_SIZE = 50;
/** Single events read to estimate counts when the grouped dataset is not available. */
const SAMPLE_SIZE = 1000;

export type ActionClass = 'block' | 'challenge' | 'other';
export type Bucket = 'minute' | 'hour' | 'day';

export interface TopEntry {
  value: string;
  count: number;
  /** Rule description, ASN name. */
  label?: string;
  /** For rules: the service that ran the rule. */
  source?: string;
}

export interface SecurityEvent {
  ray: string;
  at: string;
  action: string;
  source: string;
  ruleId: string;
  rulesetId: string;
  description: string;
  sampleInterval: number;
  ip: string;
  asn: string;
  asnName: string;
  country: string;
  method: string;
  protocol: string;
  host: string;
  path: string;
  query: string;
  referer: string;
  userAgent: string;
  colo: string;
  edgeStatus: number | null;
  originStatus: number | null;
}

export interface SeriesPoint { ts: number; block: number; challenge: number; other: number }

interface DatasetLimits { enabled: boolean; maxDurationMs: number; notOlderThanMs: number; maxPageSize: number; fields: string[] | null }
export interface EventLimits { events: DatasetLimits; groups: DatasetLimits }

export interface SecurityEventsOverview {
  available: boolean;
  /** `groups`: exact counts. `sample`: counts estimated from up to `sampleSize` single events. */
  basis: 'groups' | 'sample';
  range: EventRange;
  since: string;
  until: string;
  /** The zone cannot look this far back or this wide: `since` was moved forward. */
  clamped: boolean;
  /** The widest range this zone can query. */
  maxRangeMs: number;
  bucket: Bucket;
  filters: EventFilters;
  total: number;
  series: SeriesPoint[];
  top: Partial<Record<TopList, TopEntry[]>>;
  events: SecurityEvent[];
  /** Start of the window the single events come from (narrower when that dataset reaches less far). */
  eventsSince: string;
  sampleSize?: number;
  /** The sample holds every event in the window, so the estimate is a count. */
  sampleComplete?: boolean;
}

// ---- Limits ----------------------------------------------------------------------------------------------

const LIMITS_QUERY = `query FlarehubSecurityEventLimits($zoneTag: string) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      settings {
        firewallEventsAdaptive { enabled maxDuration maxPageSize notOlderThan availableFields }
        firewallEventsAdaptiveGroups { enabled maxDuration maxPageSize notOlderThan availableFields }
      }
    }
  }
}`;

type RawLimits = { enabled?: boolean; maxDuration?: number; maxPageSize?: number; notOlderThan?: number; availableFields?: string[] | null };

function datasetLimits(raw: RawLimits | null | undefined): DatasetLimits {
  return {
    enabled: raw?.enabled === true,
    maxDurationMs: Math.max(0, Number(raw?.maxDuration ?? 0)) * 1000,
    notOlderThanMs: Math.max(0, Number(raw?.notOlderThan ?? 0)) * 1000,
    maxPageSize: Math.max(0, Number(raw?.maxPageSize ?? 0)),
    fields: Array.isArray(raw?.availableFields) && raw.availableFields.length ? raw.availableFields : null,
  };
}

const LIMITS_TTL_MS = 10 * MINUTE;
const limitsCache = new Map<string, { at: number; limits: EventLimits }>();

export function clearSecurityEventLimits() {
  limitsCache.clear();
}

export async function securityEventLimits(ctx: ZoneContext, now = Date.now()): Promise<EventLimits> {
  const cached = limitsCache.get(ctx.zone.cfZoneId);
  if (cached && now - cached.at < LIMITS_TTL_MS) return cached.limits;
  type Data = { viewer: { zones: Array<{ settings?: { firewallEventsAdaptive?: RawLimits; firewallEventsAdaptiveGroups?: RawLimits } }> } };
  const data = await cfGraphql<Data>(ctx.auth, LIMITS_QUERY, { zoneTag: ctx.zone.cfZoneId }, { priority: ctx.priority });
  const settings = data.viewer?.zones?.[0]?.settings;
  const limits = { events: datasetLimits(settings?.firewallEventsAdaptive), groups: datasetLimits(settings?.firewallEventsAdaptiveGroups) };
  limitsCache.set(ctx.zone.cfZoneId, { at: now, limits });
  return limits;
}

/** Whether the dataset offers a field; `availableFields` lists nested fields as paths (`dimensions_action`). */
function offers(limits: DatasetLimits, field: string) {
  return !limits.fields || limits.fields.some((name) => name === field || name.endsWith('_' + field) || name.endsWith('.' + field));
}

// ---- Query ----------------------------------------------------------------------------------------------

export function classifyAction(action: string): ActionClass {
  const normalized = action.toLowerCase().replace(/[^a-z]/g, '');
  if (normalized.includes('block') || normalized === 'connectionclose' || normalized === 'drop') return 'block';
  if (normalized.includes('challenge')) return 'challenge';
  return 'other';
}

function bucketOf(range: EventRange): Bucket {
  return range === '1h' ? 'minute' : range === '30d' ? 'day' : 'hour';
}
const BUCKET_MS: Record<Bucket, number> = { minute: MINUTE, hour: HOUR, day: DAY };

/** Variable declarations and the filter object literal shared by every node of one query. */
function filterParts(filters: EventFilters) {
  const declarations: string[] = [];
  const conditions: string[] = [];
  const variables: Record<string, string> = {};
  for (const key of Object.keys(EVENT_FILTERS) as EventFilterKey[]) {
    const value = filters[key];
    if (value === undefined || value === '') continue;
    declarations.push(`$f_${key}: string`);
    conditions.push(`${EVENT_FILTERS[key]}: $f_${key}`);
    variables[`f_${key}`] = value;
  }
  return { declarations, conditions, variables };
}

type Row = Record<string, unknown>;
type ZonesData = { viewer: { zones: Array<Record<string, Row[] | undefined>> } };

const text = (value: unknown) => (typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value));
const status = (value: unknown) => (typeof value === 'number' && value > 0 ? value : null);

function toEvent(row: Row): SecurityEvent {
  return {
    ray: text(row.rayName),
    at: text(row.datetime),
    action: text(row.action),
    source: text(row.source),
    ruleId: text(row.ruleId),
    rulesetId: text(row.rulesetId),
    description: text(row.description),
    sampleInterval: typeof row.sampleInterval === 'number' && row.sampleInterval > 0 ? row.sampleInterval : 1,
    ip: text(row.clientIP),
    asn: text(row.clientAsn),
    asnName: text(row.clientASNDescription),
    country: text(row.clientCountryName),
    method: text(row.clientRequestHTTPMethodName),
    protocol: text(row.clientRequestHTTPProtocol),
    host: text(row.clientRequestHTTPHost),
    path: text(row.clientRequestPath),
    query: text(row.clientRequestQuery),
    referer: text(row.clientRefererHost),
    userAgent: text(row.userAgent),
    colo: text(row.edgeColoName),
    edgeStatus: status(row.edgeResponseStatus),
    originStatus: status(row.originResponseStatus),
  };
}

/** Empty buckets from `since` to `until`, so the chart shows quiet periods as gaps rather than skipping them. */
function emptySeries(since: number, until: number, bucket: Bucket) {
  const step = BUCKET_MS[bucket];
  const series = new Map<number, SeriesPoint>();
  for (let ts = Math.floor(since / step) * step; ts < until; ts += step) series.set(ts, { ts, block: 0, challenge: 0, other: 0 });
  return series;
}

function addToSeries(series: Map<number, SeriesPoint>, bucket: Bucket, at: unknown, action: unknown, count: number) {
  const parsed = Date.parse(text(at));
  if (!Number.isFinite(parsed)) return;
  const ts = Math.floor(parsed / BUCKET_MS[bucket]) * BUCKET_MS[bucket];
  const point = series.get(ts) ?? { ts, block: 0, challenge: 0, other: 0 };
  point[classifyAction(text(action))] += count;
  series.set(ts, point);
}

function sortedSeries(series: Map<number, SeriesPoint>) {
  return [...series.values()].sort((a, b) => a.ts - b.ts);
}

function selection(fields: readonly string[]) {
  return fields.join(' ');
}

export interface SecurityEventsInput { range: EventRange; filters: EventFilters }

export async function readSecurityEvents(ctx: ZoneContext, input: SecurityEventsInput, now = Date.now()): Promise<SecurityEventsOverview> {
  const limits = await securityEventLimits(ctx, now);
  const bucket = bucketOf(input.range);
  const until = Math.floor(now / MINUTE) * MINUTE;
  const basis = limits.groups.enabled ? 'groups' : 'sample';
  const dataset = basis === 'groups' ? limits.groups : limits.events;
  const base = {
    available: limits.events.enabled || limits.groups.enabled,
    basis,
    range: input.range,
    bucket,
    filters: input.filters,
  } as const;
  if (!base.available) {
    const at = new Date(until).toISOString();
    return { ...base, since: at, until: at, clamped: false, maxRangeMs: 0, total: 0, series: [], top: {}, events: [], eventsSince: at };
  }

  // Stay a minute inside `notOlderThan`: the request takes time to arrive and Cloudflare measures from then.
  const reach = (limit: DatasetLimits) => Math.min(limit.maxDurationMs || Infinity, limit.notOlderThanMs ? limit.notOlderThanMs - MINUTE : Infinity);
  const maxRangeMs = reach(dataset);
  const requested = EVENT_RANGES[input.range];
  const span = Math.min(requested, maxRangeMs);
  const since = until - span;
  const eventsSince = until - Math.min(span, reach(limits.events));
  const filter = filterParts(input.filters);
  const declarations = ['$zoneTag: string', '$since: Time', '$until: Time', '$eventsSince: Time', ...filter.declarations].join(', ');
  const windowFilter = `{ ${['datetime_geq: $since', 'datetime_leq: $until', ...filter.conditions].join(', ')} }`;
  const eventsFilter = `{ ${['datetime_geq: $eventsSince', 'datetime_leq: $until', ...filter.conditions].join(', ')} }`;
  const variables = {
    zoneTag: ctx.zone.cfZoneId,
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    eventsSince: new Date(eventsSince).toISOString(),
    ...filter.variables,
  };
  const eventFields = EVENT_FIELDS.filter((field) => offers(limits.events, field));
  const listSize = Math.max(1, Math.min(EVENT_LIST_SIZE, limits.events.maxPageSize || EVENT_LIST_SIZE));
  const common = {
    ...base,
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    clamped: span < requested,
    maxRangeMs: Number.isFinite(maxRangeMs) ? maxRangeMs : EVENT_RANGES['30d'],
    eventsSince: new Date(eventsSince).toISOString(),
  };

  if (basis === 'groups') {
    const time = bucket === 'minute' ? 'datetimeMinute' : 'datetimeHour';
    const lists = TOP_LIST_NAMES.filter((name) => offers(limits.groups, TOP_LISTS[name].field));
    const seriesLimit = Math.max(1, Math.min(limits.groups.maxPageSize || 10_000, 10_000));
    const lines = [
      `total: firewallEventsAdaptiveGroups(limit: 1, filter: ${windowFilter}) { count }`,
      `series: firewallEventsAdaptiveGroups(limit: ${seriesLimit}, filter: ${windowFilter}, orderBy: [${time}_ASC]) { count dimensions { ${time} action } }`,
      ...lists.map((name) => {
        const { field, extra } = TOP_LISTS[name];
        const dimensions = [field, ...extra.filter((name) => offers(limits.groups, name))];
        return `top_${name}: firewallEventsAdaptiveGroups(limit: ${TOP_SIZE}, filter: ${windowFilter}, orderBy: [count_DESC]) { count dimensions { ${selection(dimensions)} } }`;
      }),
    ];
    if (limits.events.enabled) {
      lines.push(`events: firewallEventsAdaptive(limit: ${listSize}, filter: ${eventsFilter}, orderBy: [datetime_DESC]) { ${selection(eventFields)} }`);
    }
    const query = `query FlarehubSecurityEvents(${declarations}) {\n  viewer {\n    zones(filter: { zoneTag: $zoneTag }) {\n${lines.map((line) => `      ${line}`).join('\n')}\n    }\n  }\n}`;
    const data = await cfGraphql<ZonesData>(ctx.auth, query, variables, { priority: ctx.priority });
    const zone = data.viewer?.zones?.[0] ?? {};
    const series = emptySeries(since, until, bucket);
    for (const row of zone.series ?? []) {
      const dimensions = (row.dimensions ?? {}) as Row;
      addToSeries(series, bucket, dimensions[time], dimensions.action, Number(row.count) || 0);
    }
    const top: SecurityEventsOverview['top'] = {};
    for (const name of lists) {
      const { field, extra } = TOP_LISTS[name];
      top[name] = (zone[`top_${name}`] ?? []).map((row) => {
        const dimensions = (row.dimensions ?? {}) as Row;
        const entry: TopEntry = { value: text(dimensions[field]), count: Number(row.count) || 0 };
        const label = extra[0] ? text(dimensions[extra[0]]) : '';
        if (label) entry.label = label;
        if (name === 'rules' && dimensions.source) entry.source = text(dimensions.source);
        return entry;
      }).filter((entry) => entry.value !== '');
    }
    return {
      ...common,
      total: Number(zone.total?.[0]?.count) || 0,
      series: sortedSeries(series),
      top,
      events: (zone.events ?? []).map(toEvent),
    };
  }

  // Sampled: read single events and count them, each standing for `sampleInterval` events.
  const sampleSize = Math.max(1, Math.min(SAMPLE_SIZE, limits.events.maxPageSize || SAMPLE_SIZE));
  const sampleFields = [...new Set([...eventFields, 'datetime', 'action', 'sampleInterval'])].filter((field) => offers(limits.events, field));
  const query = `query FlarehubSecurityEventSample(${declarations}) {\n  viewer {\n    zones(filter: { zoneTag: $zoneTag }) {\n      events: firewallEventsAdaptive(limit: ${sampleSize}, filter: ${windowFilter}, orderBy: [datetime_DESC]) { ${selection(sampleFields)} }\n    }\n  }\n}`;
  const data = await cfGraphql<ZonesData>(ctx.auth, query, variables, { priority: ctx.priority });
  const rows = data.viewer?.zones?.[0]?.events ?? [];
  const events = rows.map(toEvent);
  const series = emptySeries(since, until, bucket);
  const counts = new Map<TopList, Map<string, TopEntry>>();
  let total = 0;
  for (const event of events) {
    const weight = event.sampleInterval;
    total += weight;
    addToSeries(series, bucket, event.at, event.action, weight);
    const values: Record<TopList, [string, string?, string?]> = {
      actions: [event.action], sources: [event.source], rules: [event.ruleId, event.description, event.source],
      countries: [event.country], hosts: [event.host], paths: [event.path], ips: [event.ip], asns: [event.asn, event.asnName], userAgents: [event.userAgent],
    };
    for (const name of TOP_LIST_NAMES) {
      const [value, label, source] = values[name];
      if (!value) continue;
      const list = counts.get(name) ?? new Map<string, TopEntry>();
      const entry = list.get(value) ?? { value, count: 0, ...(label ? { label } : {}), ...(name === 'rules' && source ? { source } : {}) };
      entry.count += weight;
      list.set(value, entry);
      counts.set(name, list);
    }
  }
  const top: SecurityEventsOverview['top'] = {};
  for (const name of TOP_LIST_NAMES) {
    top[name] = [...(counts.get(name)?.values() ?? [])].sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)).slice(0, TOP_SIZE);
  }
  return {
    ...common,
    total,
    series: sortedSeries(series),
    top,
    events: events.filter((event) => Date.parse(event.at) >= eventsSince).slice(0, listSize),
    sampleSize: events.length,
    sampleComplete: events.length < sampleSize,
  };
}

/** A short plan note for callers that want to explain why counts are estimated. */
export function eventsPlanNote(plan: PlanId, overview: Pick<SecurityEventsOverview, 'available' | 'basis'>) {
  if (!overview.available) return 'Security events are not available for this zone.';
  if (overview.basis === 'sample') return `Exact counts per action, rule, country, path and IP are not available on the ${plan} plan; they are estimated from sampled events.`;
  return null;
}
