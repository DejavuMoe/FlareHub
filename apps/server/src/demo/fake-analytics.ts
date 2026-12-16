import type { DemoPlan, DemoZone } from './data';
import { answerSecurityEvents } from './fake-security-events';
import { route } from './router';
import { rand } from './util';

/**
 * GraphQL Analytics API of the fake (`POST /graphql`). Answers the three queries FlareHub
 * sends (hourly / daily HTTP request groups and DNS analytics) with a deterministic traffic
 * model: every hour of every zone has a fixed value derived from the zone and the timestamp,
 * so charts are stable across reloads, daily totals equal the sum of their hours, and the
 * series show a day/night rhythm, quieter weekends, slow growth and one small incident.
 * Security events queries go to `fake-security-events.ts`.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const DAILY_REQUESTS: Record<DemoPlan, number> = { enterprise: 2_400_000, business: 620_000, pro: 140_000, free: 9_000 };

interface ZoneProfile {
  dailyRequests: number;
  cacheRatio: number;
  bytesPerRequest: number;
  threatRatio: number;
  dailyDnsQueries: number;
  /** Peak hour of the day (UTC). */
  peakHour: number;
}

function profileOf(zone: DemoZone): ZoneProfile {
  const active = zone.status === 'active';
  // A paused zone keeps answering DNS but proxies nothing; a pending zone sees no traffic at all.
  const http = active && !zone.paused ? DAILY_REQUESTS[zone.plan] * (0.7 + rand(`an-scale:${zone.id}`) * 0.6) : 0;
  const cdn = zone.name.includes('cdn');
  return {
    dailyRequests: http,
    cacheRatio: cdn ? 0.93 : 0.38 + rand(`an-cache:${zone.id}`) * 0.4,
    bytesPerRequest: cdn ? 240_000 : 18_000 + rand(`an-bytes:${zone.id}`) * 60_000,
    threatRatio: 0.002 + rand(`an-threat:${zone.id}`) * 0.006,
    dailyDnsQueries: active ? Math.max(http * 0.18, 1_800) * (0.8 + rand(`an-dns:${zone.id}`) * 0.4) : 0,
    peakHour: 13 + Math.floor(rand(`an-peak:${zone.id}`) * 4),
  };
}

/** Relative load of one hour: diurnal curve, weekend dip, slow growth and noise. */
function loadFactor(zone: DemoZone, profile: ZoneProfile, hourStart: number): number {
  const date = new Date(hourStart);
  const diurnal = 1 + 0.62 * Math.cos(((date.getUTCHours() - profile.peakHour) / 24) * 2 * Math.PI);
  const weekday = date.getUTCDay();
  const weekend = weekday === 0 || weekday === 6 ? 0.74 : 1;
  const ageDays = (Date.now() - hourStart) / DAY;
  const growth = 1 - Math.min(ageDays, 60) * 0.004;
  const noise = 0.9 + rand(`an-noise:${zone.id}:${hourStart}`) * 0.2;
  return diurnal * weekend * growth * noise;
}

/** A short burst of hostile traffic roughly three days ago (visible in threats and 4xx/5xx). */
function incidentFactor(hourStart: number): number {
  const center = Math.floor((Date.now() - 3 * DAY) / DAY) * DAY + 19 * HOUR;
  const distance = Math.abs(hourStart - center) / HOUR;
  return distance <= 2 ? 1 + (3 - distance) * 2.5 : 1;
}

interface HttpSum {
  requests: number;
  cachedRequests: number;
  bytes: number;
  cachedBytes: number;
  threats: number;
  status: Record<number, number>;
}

const STATUS_SHARES: Array<[status: number, share: number]> = [
  [206, 0.011],
  [301, 0.028],
  [302, 0.009],
  [304, 0.061],
  [400, 0.002],
  [403, 0.006],
  [404, 0.027],
  [429, 0.001],
  [499, 0.004],
  [500, 0.0012],
  [502, 0.0006],
  [503, 0.0005],
];

function httpHour(zone: DemoZone, profile: ZoneProfile, hourStart: number): HttpSum {
  const incident = incidentFactor(hourStart);
  const requests = Math.round((profile.dailyRequests / 24) * loadFactor(zone, profile, hourStart) * (incident > 1 ? 1.15 : 1));
  const cacheRatio = Math.min(0.98, profile.cacheRatio * (0.94 + rand(`an-cr:${zone.id}:${hourStart}`) * 0.12));
  const cachedRequests = Math.round(requests * cacheRatio);
  const bytes = Math.round(requests * profile.bytesPerRequest * (0.9 + rand(`an-b:${zone.id}:${hourStart}`) * 0.2));
  const threats = Math.round(requests * profile.threatRatio * incident);
  const status: Record<number, number> = {};
  let rest = requests;
  for (const [code, share] of STATUS_SHARES) {
    const boost = incident > 1 && (code === 403 || code === 429 || code === 503) ? incident : 1;
    const count = Math.min(rest, Math.round(requests * share * boost));
    if (count > 0) status[code] = count;
    rest -= count;
  }
  if (rest > 0) status[200] = rest;
  return { requests, cachedRequests, bytes, cachedBytes: Math.round(bytes * Math.min(0.99, cacheRatio + 0.04)), threats, status };
}

function addInto(total: HttpSum, part: HttpSum): void {
  total.requests += part.requests;
  total.cachedRequests += part.cachedRequests;
  total.bytes += part.bytes;
  total.cachedBytes += part.cachedBytes;
  total.threats += part.threats;
  for (const [code, count] of Object.entries(part.status)) total.status[Number(code)] = (total.status[Number(code)] ?? 0) + count;
}

function sumObject(sum: HttpSum): Record<string, unknown> {
  return {
    requests: sum.requests,
    cachedRequests: sum.cachedRequests,
    bytes: sum.bytes,
    cachedBytes: sum.cachedBytes,
    threats: sum.threats,
    responseStatusMap: Object.entries(sum.status)
      .map(([code, requests]) => ({ edgeResponseStatus: Number(code), requests }))
      .sort((a, b) => a.edgeResponseStatus - b.edgeResponseStatus),
  };
}

function hourlySeries(zone: DemoZone, since: number, until: number): unknown[] {
  const profile = profileOf(zone);
  if (!profile.dailyRequests) return [];
  const out: unknown[] = [];
  const end = Math.min(until, Date.now());
  for (let t = Math.floor(since / HOUR) * HOUR; t < end; t += HOUR) {
    out.push({ dimensions: { datetime: new Date(t).toISOString().replace('.000Z', 'Z') }, sum: sumObject(httpHour(zone, profile, t)) });
  }
  return out;
}

function dailySeries(zone: DemoZone, since: number, until: number): unknown[] {
  const profile = profileOf(zone);
  if (!profile.dailyRequests) return [];
  const out: unknown[] = [];
  const now = Date.now();
  for (let day = Math.floor(since / DAY) * DAY; day < until && day < now; day += DAY) {
    const total: HttpSum = { requests: 0, cachedRequests: 0, bytes: 0, cachedBytes: 0, threats: 0, status: {} };
    for (let t = day; t < day + DAY && t < now; t += HOUR) addInto(total, httpHour(zone, profile, t));
    out.push({ dimensions: { date: new Date(day).toISOString().slice(0, 10) }, sum: sumObject(total) });
  }
  return out;
}

const DNS_SHARES: Array<[responseCode: string, queryType: string, share: number]> = [
  ['NOERROR', 'A', 0.52],
  ['NOERROR', 'AAAA', 0.2],
  ['NOERROR', 'HTTPS', 0.09],
  ['NOERROR', 'TXT', 0.04],
  ['NOERROR', 'MX', 0.03],
  ['NOERROR', 'NS', 0.012],
  ['NOERROR', 'CAA', 0.008],
  ['NXDOMAIN', 'A', 0.07],
  ['NXDOMAIN', 'AAAA', 0.025],
  ['SERVFAIL', 'A', 0.005],
];

function dnsSeries(zone: DemoZone, since: number, until: number): unknown[] {
  const profile = profileOf(zone);
  if (!profile.dailyDnsQueries) return [];
  const out: unknown[] = [];
  const end = Math.min(until, Date.now());
  for (let t = Math.floor(since / HOUR) * HOUR; t < end; t += HOUR) {
    const total = (profile.dailyDnsQueries / 24) * loadFactor(zone, profile, t);
    const datetimeHour = new Date(t).toISOString().replace('.000Z', 'Z');
    for (const [responseCode, queryType, share] of DNS_SHARES) {
      const count = Math.round(total * share * (0.92 + rand(`an-dnsg:${zone.id}:${t}:${responseCode}:${queryType}`) * 0.16));
      if (count > 0) out.push({ count, dimensions: { datetimeHour, responseCode, queryType } });
    }
  }
  return out;
}

function parseTime(value: unknown, fallback: number): number {
  if (typeof value !== 'string') return fallback;
  const parsed = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function registerAnalyticsRoutes(): void {
  route('POST', '/graphql', (req) => {
    const query = typeof req.body?.query === 'string' ? (req.body.query as string) : '';
    const variables = (req.body?.variables ?? {}) as Record<string, unknown>;
    const zone = req.account.zones.find((z) => z.id === variables.zoneTag);
    const graphql = (payload: unknown) =>
      new Response(JSON.stringify(payload), { headers: { 'Content-Type': 'application/json' } });
    if (!zone) return graphql({ data: { viewer: { zones: [] } }, errors: null });
    const securityEvents = answerSecurityEvents(zone, query, variables);
    if (securityEvents) return graphql(securityEvents);

    const now = Date.now();
    const since = parseTime(variables.since, now - DAY);
    const until = parseTime(variables.until, now);
    let series: unknown[];
    if (query.includes('httpRequests1hGroups')) series = hourlySeries(zone, since, until);
    else if (query.includes('httpRequests1dGroups')) series = dailySeries(zone, since, until);
    else if (query.includes('dnsAnalyticsAdaptiveGroups')) series = dnsSeries(zone, since, until);
    else {
      return graphql({ data: null, errors: [{ message: 'Demo mode only answers the HTTP and DNS analytics datasets FlareHub queries' }] });
    }
    return graphql({ data: { viewer: { zones: [{ series }] } }, errors: null });
  });
}
