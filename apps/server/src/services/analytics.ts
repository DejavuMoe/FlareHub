import { sqlite } from '../db';
import { cfGraphql } from '../cloudflare/client';
import { RateLimitExceededError } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { findZone, zoneContextFor, type ZoneContext } from './zone-context';
import { log } from '../lib/log';
import { readSecurityEvents, type SeriesPoint } from './security-events';

/**
 * M3 basic analytics over the Cloudflare GraphQL Analytics API (Free-plan datasets
 * `httpRequests1hGroups`, `httpRequests1dGroups`, `dnsAnalyticsAdaptiveGroups`) plus the
 * optional local long-term archive that outlives the Free plan's 7–31 day retention.
 */

export type AnalyticsRange = '24h' | '7d' | '30d' | 'archive';
export type Granularity = 'hour' | 'day';

export interface HttpPoint {
  ts: number;
  requests: number;
  cachedRequests: number;
  bytes: number;
  cachedBytes: number;
  threats: number;
  statusCodes: Record<string, number>;
}

export interface DnsPoint {
  ts: number;
  queryCount: number;
  rcodes: Record<string, number>;
  qtypes: Record<string, number>;
}

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Free plan retention of dnsAnalyticsAdaptiveGroups (~8 days); stay safely inside it. */
const DNS_MAX_WINDOW_MS = 7 * DAY;
/** Free plan retention of httpRequests1hGroups. */
const HTTP_HOURLY_MAX_WINDOW_MS = 3 * DAY;

const HTTP_SUM_FIELDS = `sum { requests cachedRequests bytes cachedBytes threats responseStatusMap { edgeResponseStatus requests } }`;

const HTTP_HOURLY_QUERY = `query FlarehubHttpHourly($zoneTag: string, $since: Time, $until: Time) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      series: httpRequests1hGroups(limit: 1000, filter: { datetime_geq: $since, datetime_lt: $until }, orderBy: [datetime_ASC]) {
        dimensions { datetime }
        ${HTTP_SUM_FIELDS}
      }
    }
  }
}`;

const HTTP_DAILY_QUERY = `query FlarehubHttpDaily($zoneTag: string, $since: Date, $until: Date) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      series: httpRequests1dGroups(limit: 1000, filter: { date_geq: $since, date_lt: $until }, orderBy: [date_ASC]) {
        dimensions { date }
        ${HTTP_SUM_FIELDS}
      }
    }
  }
}`;

const DNS_QUERY = `query FlarehubDns($zoneTag: string, $since: Time, $until: Time) {
  viewer {
    zones(filter: { zoneTag: $zoneTag }) {
      series: dnsAnalyticsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $since, datetime_lt: $until }, orderBy: [datetimeHour_ASC]) {
        count
        dimensions { datetimeHour responseCode queryType }
      }
    }
  }
}`;

interface HttpGroup {
  dimensions: { datetime?: string; date?: string };
  sum: {
    requests?: number;
    cachedRequests?: number;
    bytes?: number;
    cachedBytes?: number;
    threats?: number;
    responseStatusMap?: Array<{ edgeResponseStatus: number; requests: number }>;
  };
}

interface DnsGroup {
  count: number;
  dimensions: { datetimeHour: string; responseCode?: string; queryType?: string };
}

type ZonesData<T> = { viewer: { zones: Array<{ series: T[] }> } };

const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const floorTo = (ms: number, unit: number) => Math.floor(ms / unit) * unit;

export async function fetchHttpSeries(
  ctx: ZoneContext,
  granularity: Granularity,
  since: number,
  until: number
): Promise<HttpPoint[]> {
  const data =
    granularity === 'hour'
      ? await cfGraphql<ZonesData<HttpGroup>>(
          ctx.auth,
          HTTP_HOURLY_QUERY,
          { zoneTag: ctx.zone.cfZoneId, since: new Date(since).toISOString(), until: new Date(until).toISOString() },
          { priority: ctx.priority }
        )
      : await cfGraphql<ZonesData<HttpGroup>>(
          ctx.auth,
          HTTP_DAILY_QUERY,
          { zoneTag: ctx.zone.cfZoneId, since: isoDate(since), until: isoDate(until + DAY) },
          { priority: ctx.priority }
        );
  const groups = data.viewer?.zones?.[0]?.series ?? [];
  return groups.map((g) => {
    const stamp = g.dimensions.datetime ?? `${g.dimensions.date}T00:00:00Z`;
    const statusCodes: Record<string, number> = {};
    for (const s of g.sum.responseStatusMap ?? []) {
      statusCodes[String(s.edgeResponseStatus)] = (statusCodes[String(s.edgeResponseStatus)] ?? 0) + s.requests;
    }
    return {
      ts: Date.parse(stamp),
      requests: g.sum.requests ?? 0,
      cachedRequests: g.sum.cachedRequests ?? 0,
      bytes: g.sum.bytes ?? 0,
      cachedBytes: g.sum.cachedBytes ?? 0,
      threats: g.sum.threats ?? 0,
      statusCodes,
    };
  });
}

export async function fetchDnsSeries(
  ctx: ZoneContext,
  bucket: Granularity,
  since: number,
  until: number
): Promise<DnsPoint[]> {
  const data = await cfGraphql<ZonesData<DnsGroup>>(
    ctx.auth,
    DNS_QUERY,
    { zoneTag: ctx.zone.cfZoneId, since: new Date(since).toISOString(), until: new Date(until).toISOString() },
    { priority: ctx.priority }
  );
  const buckets = new Map<number, DnsPoint>();
  for (const g of data.viewer?.zones?.[0]?.series ?? []) {
    const ts = floorTo(Date.parse(g.dimensions.datetimeHour), bucket === 'hour' ? HOUR : DAY);
    const p = buckets.get(ts) ?? { ts, queryCount: 0, rcodes: {}, qtypes: {} };
    p.queryCount += g.count;
    if (g.dimensions.responseCode) p.rcodes[g.dimensions.responseCode] = (p.rcodes[g.dimensions.responseCode] ?? 0) + g.count;
    if (g.dimensions.queryType) p.qtypes[g.dimensions.queryType] = (p.qtypes[g.dimensions.queryType] ?? 0) + g.count;
    buckets.set(ts, p);
  }
  return [...buckets.values()].sort((a, b) => a.ts - b.ts);
}

function totalsOf(http: HttpPoint[], dns: DnsPoint[]) {
  const requests = http.reduce((n, p) => n + p.requests, 0);
  const cachedRequests = http.reduce((n, p) => n + p.cachedRequests, 0);
  const statusCodes: Record<string, number> = {};
  for (const p of http) for (const [k, v] of Object.entries(p.statusCodes)) statusCodes[k] = (statusCodes[k] ?? 0) + v;
  return {
    requests,
    cachedRequests,
    cacheHitRatio: requests ? Math.round((cachedRequests / requests) * 10000) / 10000 : 0,
    bytes: http.reduce((n, p) => n + p.bytes, 0),
    cachedBytes: http.reduce((n, p) => n + p.cachedBytes, 0),
    threats: http.reduce((n, p) => n + p.threats, 0),
    dnsQueries: dns.reduce((n, p) => n + p.queryCount, 0),
    statusCodes,
  };
}

export async function getZoneAnalytics(ctx: ZoneContext, range: AnalyticsRange, now = Date.now()) {
  if (range === 'archive') return getArchivedAnalytics(ctx.zone.cfZoneId);

  const notes: string[] = [];
  const windowMs = range === '24h' ? DAY : range === '7d' ? 7 * DAY : 30 * DAY;
  const granularity: Granularity = range === '24h' ? 'hour' : 'day';
  const until = range === '24h' ? floorTo(now, HOUR) + HOUR : floorTo(now, DAY);
  const since = until - windowMs;
  const http = await fetchHttpSeries(ctx, granularity, since, granularity === 'day' ? until - DAY : until);

  let dnsSince = since;
  if (until - dnsSince > DNS_MAX_WINDOW_MS) {
    dnsSince = until - DNS_MAX_WINDOW_MS;
    notes.push('DNS analytics are limited to the last 7 days on the Free plan; enable the local archive to keep longer history.');
  }
  let dns: DnsPoint[] = [];
  try {
    dns = await fetchDnsSeries(ctx, granularity, dnsSince, range === '24h' ? until : now);
  } catch (err) {
    if (err instanceof RateLimitExceededError) throw err;
    notes.push(`DNS analytics unavailable: ${sanitizeUpstreamMessage(err, [ctx.auth.secret])}`);
  }
  return {
    range,
    source: 'cloudflare' as const,
    granularity,
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    http,
    dns,
    totals: totalsOf(http, dns),
    notes,
  };
}

// ---------------------------------------------------------------------------------------
// Local archive
// ---------------------------------------------------------------------------------------

export interface ArchivePolicy {
  cfZoneId: string;
  enabled: boolean;
  granularity: Granularity;
  retentionDays: number;
  lastPulledAt: number | null;
  lastError: string | null;
}

interface PolicyRow {
  cf_zone_id: string;
  enabled: number;
  granularity: string;
  retention_days: number;
  last_pulled_at: number | null;
  last_error: string | null;
}

function toPolicy(r: PolicyRow): ArchivePolicy {
  return {
    cfZoneId: r.cf_zone_id,
    enabled: Boolean(r.enabled),
    granularity: r.granularity === 'hour' ? 'hour' : 'day',
    retentionDays: r.retention_days,
    lastPulledAt: r.last_pulled_at,
    lastError: r.last_error,
  };
}

export function getArchivePolicy(cfZoneId: string): ArchivePolicy {
  const row = sqlite
    .query<PolicyRow, [string]>('SELECT * FROM analytics_archive_policies WHERE cf_zone_id = ?')
    .get(cfZoneId);
  return row
    ? toPolicy(row)
    : { cfZoneId, enabled: false, granularity: 'day', retentionDays: 365, lastPulledAt: null, lastError: null };
}

export function setArchivePolicy(
  cfZoneId: string,
  patch: { enabled?: boolean; granularity?: Granularity; retentionDays?: number }
): ArchivePolicy {
  const cur = getArchivePolicy(cfZoneId);
  const next = { ...cur, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  sqlite.run(
    `INSERT INTO analytics_archive_policies (cf_zone_id, enabled, granularity, retention_days, last_pulled_at, last_error, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(cf_zone_id) DO UPDATE SET enabled = excluded.enabled, granularity = excluded.granularity,
       retention_days = excluded.retention_days, updated_at = excluded.updated_at`,
    [cfZoneId, next.enabled ? 1 : 0, next.granularity, next.retentionDays, next.lastPulledAt, next.lastError, Date.now()]
  );
  return getArchivePolicy(cfZoneId);
}

export interface SecurityPoint extends SeriesPoint {
  /** `groups`: exact counts; `sample`: estimated from sampled events (plans without the grouped dataset). */
  basis: 'groups' | 'sample';
}

/**
 * Hourly security event counts since the last pull: the last day when it was recent, else the last week (as far as
 * the zone's plan reaches). The current hour is still filling and is left for the next pull.
 */
async function fetchSecuritySeries(ctx: ZoneContext, lastPulledAt: number | null, now: number): Promise<SecurityPoint[]> {
  const range = lastPulledAt && now - lastPulledAt < DAY - HOUR ? '24h' : '7d';
  const overview = await readSecurityEvents(ctx, { range, filters: {} }, now);
  if (!overview.available) return [];
  const current = floorTo(now, HOUR);
  return overview.series
    // Whole hours only: a bucket that starts before the window holds part of its hour and would overwrite a full one.
    .filter((point) => point.ts < current && point.ts >= Date.parse(overview.since))
    .map((point) => ({ ...point, basis: overview.basis }));
}

/**
 * Pulls new GraphQL buckets since the last pull into the local archive tables and prunes rows
 * older than the retention period. Returns the number of HTTP / DNS buckets written.
 */
export async function runArchivePull(ctx: ZoneContext, now = Date.now()): Promise<{ http: number; dns: number; security: number; pruned: number }> {
  const policy = getArchivePolicy(ctx.zone.cfZoneId);
  const granularity = policy.granularity;
  try {
    const httpUntil = granularity === 'hour' ? floorTo(now, HOUR) : floorTo(now, DAY);
    const maxWindow = granularity === 'hour' ? HTTP_HOURLY_MAX_WINDOW_MS : 30 * DAY;
    const unit = granularity === 'hour' ? HOUR : DAY;
    const httpSince = Math.max(httpUntil - maxWindow, policy.lastPulledAt ? floorTo(policy.lastPulledAt, unit) - unit : 0);
    const http = httpUntil > httpSince ? await fetchHttpSeries(ctx, granularity, httpSince, granularity === 'day' ? httpUntil - DAY : httpUntil) : [];

    const dnsUntil = floorTo(now, HOUR);
    const dnsSince = Math.max(dnsUntil - DNS_MAX_WINDOW_MS, policy.lastPulledAt ? floorTo(policy.lastPulledAt, HOUR) - HOUR : 0);
    const dns = dnsUntil > dnsSince ? await fetchDnsSeries(ctx, 'hour', dnsSince, dnsUntil) : [];

    // Security events: hourly counts per action class. A zone whose credential cannot read them keeps archiving
    // HTTP and DNS; the failure is kept as the policy's last error.
    let security: SecurityPoint[] = [];
    let securityError: string | null = null;
    try {
      security = await fetchSecuritySeries(ctx, policy.lastPulledAt, now);
    } catch (err) {
      if (err instanceof RateLimitExceededError) throw err;
      securityError = `Security events: ${sanitizeUpstreamMessage(err, [ctx.auth.secret])}`;
    }

    const cutoff = now - policy.retentionDays * DAY;
    let pruned = 0;
    sqlite.transaction(() => {
      const upHttp = sqlite.prepare(
        `INSERT INTO analytics_http_series (cf_zone_id, bucket_ts, granularity, requests, cached_requests, bytes, cached_bytes, threats, status_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cf_zone_id, granularity, bucket_ts) DO UPDATE SET requests = excluded.requests,
           cached_requests = excluded.cached_requests, bytes = excluded.bytes, cached_bytes = excluded.cached_bytes,
           threats = excluded.threats, status_json = excluded.status_json`
      );
      for (const p of http) {
        upHttp.run(ctx.zone.cfZoneId, p.ts, granularity, p.requests, p.cachedRequests, p.bytes, p.cachedBytes, p.threats, JSON.stringify(p.statusCodes));
      }
      const upDns = sqlite.prepare(
        `INSERT INTO analytics_dns_series (cf_zone_id, bucket_ts, query_count, rcode_json, qtype_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(cf_zone_id, bucket_ts) DO UPDATE SET query_count = excluded.query_count,
           rcode_json = excluded.rcode_json, qtype_json = excluded.qtype_json`
      );
      for (const p of dns) upDns.run(ctx.zone.cfZoneId, p.ts, p.queryCount, JSON.stringify(p.rcodes), JSON.stringify(p.qtypes));
      const upSecurity = sqlite.prepare(
        `INSERT INTO analytics_security_series (cf_zone_id, bucket_ts, block, challenge, other, basis)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(cf_zone_id, bucket_ts) DO UPDATE SET block = excluded.block, challenge = excluded.challenge,
           other = excluded.other, basis = excluded.basis`
      );
      for (const p of security) upSecurity.run(ctx.zone.cfZoneId, p.ts, p.block, p.challenge, p.other, p.basis);
      pruned += sqlite.run('DELETE FROM analytics_http_series WHERE cf_zone_id = ? AND bucket_ts < ?', [ctx.zone.cfZoneId, cutoff]).changes;
      pruned += sqlite.run('DELETE FROM analytics_dns_series WHERE cf_zone_id = ? AND bucket_ts < ?', [ctx.zone.cfZoneId, cutoff]).changes;
      pruned += sqlite.run('DELETE FROM analytics_security_series WHERE cf_zone_id = ? AND bucket_ts < ?', [ctx.zone.cfZoneId, cutoff]).changes;
      sqlite.run(
        `INSERT INTO analytics_archive_policies (cf_zone_id, enabled, granularity, retention_days, last_pulled_at, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cf_zone_id) DO UPDATE SET last_pulled_at = excluded.last_pulled_at, last_error = excluded.last_error`,
        [ctx.zone.cfZoneId, policy.enabled ? 1 : 0, granularity, policy.retentionDays, now, securityError, now]
      );
    })();
    return { http: http.length, dns: dns.length, security: security.length, pruned };
  } catch (err) {
    sqlite.run(
      `INSERT INTO analytics_archive_policies (cf_zone_id, enabled, granularity, retention_days, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(cf_zone_id) DO UPDATE SET last_error = excluded.last_error`,
      [ctx.zone.cfZoneId, policy.enabled ? 1 : 0, granularity, policy.retentionDays, sanitizeUpstreamMessage(err, [ctx.auth.secret]), now]
    );
    throw err;
  }
}

interface HttpSeriesRow {
  bucket_ts: number;
  granularity: string;
  requests: number;
  cached_requests: number;
  bytes: number;
  cached_bytes: number;
  threats: number;
  status_json: string;
}

interface SecuritySeriesRow {
  bucket_ts: number;
  block: number;
  challenge: number;
  other: number;
  basis: string;
}

interface DnsSeriesRow {
  bucket_ts: number;
  query_count: number;
  rcode_json: string;
  qtype_json: string;
}

export function getArchivedAnalytics(cfZoneId: string) {
  const policy = getArchivePolicy(cfZoneId);
  const http = sqlite
    .query<HttpSeriesRow, [string, string]>(
      'SELECT * FROM analytics_http_series WHERE cf_zone_id = ? AND granularity = ? ORDER BY bucket_ts'
    )
    .all(cfZoneId, policy.granularity)
    .map((r) => ({
      ts: r.bucket_ts,
      requests: r.requests,
      cachedRequests: r.cached_requests,
      bytes: r.bytes,
      cachedBytes: r.cached_bytes,
      threats: r.threats,
      statusCodes: JSON.parse(r.status_json) as Record<string, number>,
    }));
  const dns = sqlite
    .query<DnsSeriesRow, [string]>('SELECT * FROM analytics_dns_series WHERE cf_zone_id = ? ORDER BY bucket_ts')
    .all(cfZoneId)
    .map((r) => ({
      ts: r.bucket_ts,
      queryCount: r.query_count,
      rcodes: JSON.parse(r.rcode_json) as Record<string, number>,
      qtypes: JSON.parse(r.qtype_json) as Record<string, number>,
    }));
  const unit = policy.granularity === 'hour' ? HOUR : DAY;
  const rolled = new Map<number, SecurityPoint>();
  for (const r of sqlite
    .query<SecuritySeriesRow, [string]>('SELECT * FROM analytics_security_series WHERE cf_zone_id = ? ORDER BY bucket_ts')
    .all(cfZoneId)) {
    const ts = floorTo(r.bucket_ts, unit);
    const point = rolled.get(ts) ?? { ts, block: 0, challenge: 0, other: 0, basis: 'groups' as const };
    point.block += r.block;
    point.challenge += r.challenge;
    point.other += r.other;
    if (r.basis === 'sample') point.basis = 'sample';
    rolled.set(ts, point);
  }
  const security = [...rolled.values()];
  const first = Math.min(http[0]?.ts ?? Infinity, dns[0]?.ts ?? Infinity, security[0]?.ts ?? Infinity);
  return {
    range: 'archive' as const,
    source: 'archive' as const,
    granularity: policy.granularity,
    since: Number.isFinite(first) ? new Date(first).toISOString() : null,
    until: policy.lastPulledAt ? new Date(policy.lastPulledAt).toISOString() : null,
    http,
    dns,
    security,
    totals: { ...totalsOf(http, dns), securityEvents: security.reduce((n, p) => n + p.block + p.challenge + p.other, 0) },
    policy,
    notes: policy.enabled ? [] : ['Local archival is disabled for this zone; enable it in the archive policy.'],
  };
}

/**
 * Background archiver: pulls every enabled zone once per hour with `background` priority so
 * it backs off when a Cloudflare identity is above 80% of its rate-limit budget.
 */
export function startAnalyticsArchiver(intervalMs = HOUR): () => void {
  const tick = async () => {
    const rows = sqlite
      .query<{ cf_zone_id: string }, []>('SELECT cf_zone_id FROM analytics_archive_policies WHERE enabled = 1')
      .all();
    for (const r of rows) {
      const zone = findZone(r.cf_zone_id);
      if (!zone) continue;
      try {
        await runArchivePull(await zoneContextFor(zone, 'background'));
      } catch (err) {
        if (!(err instanceof RateLimitExceededError)) {
          log.error(`analytics archive pull failed for ${zone.name}:`, sanitizeUpstreamMessage(err));
        }
      }
    }
  };
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
