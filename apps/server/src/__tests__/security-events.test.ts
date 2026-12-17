import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness, type UpstreamCall } from './harness';

// Security events against the demo's fake GraphQL API, which answers the queries for real (filters, dimensions,
// order, limits): Northwind's Business shop (grouped dataset), its Free labs zone (sampled events only) and Aurora's
// flaky zone (upstream failure fixture). Zone limits the fake never reports (a narrower window, the datasets turned
// off) are injected for the Pro CDN and docs zones.
const h = await demoHarness('security-events');
const { zoneByName } = await import('../demo/data');
const { clearSecurityEventLimits } = await import('../services/security-events');
const BIZ = zoneByName('northwind-shop.example');
const FREE = zoneByName('northwind-labs.example');
const NARROW = zoneByName('northwind-cdn.example');
const OFF = zoneByName('northwind-docs.example');
const BROKEN = zoneByName('flaky.example');
const url = (zoneId: string, query = '') => `/api/zones/${zoneId}/security-events${query}`;

const DAY_S = 86_400;
const limits = (enabled: boolean, maxDuration = 30 * DAY_S) => ({ enabled, maxDuration, maxPageSize: 10_000, notOlderThan: 31 * DAY_S, availableFields: [] });
const settingsAnswer = (enabled: boolean, maxDuration?: number) => Response.json({
  data: { viewer: { zones: [{ settings: { firewallEventsAdaptive: limits(enabled, maxDuration), firewallEventsAdaptiveGroups: limits(enabled, maxDuration) } }] } },
  errors: null,
});
const isSettings = (call: UpstreamCall) => String(call.body?.query).includes('settings {');
h.override('POST', /^\/graphql$/, (call) => {
  if (!isSettings(call)) return undefined;
  if (call.body.variables?.zoneTag === NARROW.id) return settingsAnswer(true, 3 * DAY_S);
  if (call.body.variables?.zoneTag === OFF.id) return settingsAnswer(false);
  return undefined;
});

/** GraphQL queries sent upstream, oldest first. */
const queries = () => h.calls.filter((call) => call.method === 'POST' && call.path === '/graphql')
  .map((call) => ({ zone: String(call.body.variables?.zoneTag), query: String(call.body.query), variables: call.body.variables as Record<string, unknown> }));

// Zone limits are cached per zone for the whole process; start (and leave) with none.
clearSecurityEventLimits();
const owner = await h.owner('northwind', 'aurora');
const reader = await h.user('viewer', { zone: BIZ.id });

afterAll(() => {
  clearSecurityEventLimits();
  h.cleanup();
});

const sum = (series: Array<{ block: number; challenge: number; other: number }>) => series.reduce((total, point) => total + point.block + point.challenge + point.other, 0);

describe('security events', () => {
  test('exact counts: the total, the series and the top lists agree, and events are listed newest first', async () => {
    const res = await owner.get(url(BIZ.id, '?range=24h'));
    expect(res.status).toBe(200);
    const data = res.body;
    expect(data).toMatchObject({ zone: { cfZoneId: BIZ.id, plan: 'business' }, available: true, basis: 'groups', range: '24h', bucket: 'hour', clamped: false });
    expect(data.total).toBeGreaterThan(0);
    expect(sum(data.series)).toBe(data.total);
    expect(data.top.actions.reduce((total: number, entry: { count: number }) => total + entry.count, 0)).toBe(data.total);
    const rule = data.top.rules.find((entry: { label?: string }) => entry.label === 'Block scanners probing for secrets and legacy admin panels');
    expect(rule).toMatchObject({ source: 'firewallCustom' });
    expect(data.top.asns[0].label).toBeTruthy();
    expect(data.events.length).toBe(50);
    const times = data.events.map((event: { at: string }) => event.at);
    expect(times).toEqual([...times].sort().reverse());
    expect(Date.parse(data.until) - Date.parse(data.since)).toBe(24 * 3600_000);
  });

  test('filters narrow every part and travel as variables, never inside the query text', async () => {
    const before = queries().length;
    const res = await owner.get(url(BIZ.id, '?range=7d&action=block&country=us&asn=AS24940'));
    expect(res.status).toBe(200);
    expect(res.body.filters).toEqual({ action: 'block', country: 'US', asn: '24940' });
    expect(res.body.events.length).toBeGreaterThan(0);
    for (const event of res.body.events) expect(event).toMatchObject({ action: 'block', country: 'US', asn: '24940' });
    expect(res.body.top.actions).toEqual([{ value: 'block', count: res.body.total }]);
    const sent = queries().slice(before).find((entry) => !entry.query.includes('settings {'))!;
    expect(sent.variables).toMatchObject({ f_action: 'block', f_country: 'US', f_asn: '24940' });
    expect(sent.query).not.toContain('"US"');
    expect(sent.query).toContain('clientCountryName: $f_country');
  });

  test('the zone\'s limits are read once and the window stays inside them', async () => {
    const settingsReads = () => queries().filter((entry) => entry.zone === NARROW.id && entry.query.includes('settings {')).length;
    const before = settingsReads();
    const res = await owner.get(url(NARROW.id, '?range=7d'));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ clamped: true, maxRangeMs: 3 * DAY_S * 1000 });
    expect(Date.parse(res.body.until) - Date.parse(res.body.since)).toBe(3 * DAY_S * 1000);
    expect((await owner.get(url(NARROW.id, '?range=1h'))).body).toMatchObject({ clamped: false, bucket: 'minute' });
    expect(settingsReads()).toBe(before + 1);
  });

  test('without the grouped dataset, counts are estimated from sampled events', async () => {
    const res = await owner.get(url(FREE.id, '?range=24h'));
    expect(res.status).toBe(200);
    const data = res.body;
    expect(data).toMatchObject({ basis: 'sample', available: true });
    expect(data.sampleSize).toBeGreaterThan(0);
    expect(data.sampleSize).toBeLessThanOrEqual(100);
    expect(sum(data.series)).toBe(data.total);
    const weights = data.top.sources.reduce((total: number, entry: { count: number }) => total + entry.count, 0);
    expect(weights).toBe(data.total);
    expect(queries().some((entry) => entry.zone === FREE.id && entry.query.includes('firewallEventsAdaptiveGroups') && !entry.query.includes('settings {'))).toBe(false);
  });

  test('a zone without security events says so without querying them', async () => {
    const before = queries().length;
    const res = await owner.get(url(OFF.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: false, total: 0, events: [] });
    expect(queries().length).toBeGreaterThan(before);
    expect(queries().slice(before).every((entry) => entry.query.includes('settings {'))).toBe(true);
  });

  test('invalid filters are refused before reaching Cloudflare', async () => {
    const before = queries().length;
    const res = await owner.get(url(BIZ.id, '?range=2d&ip=10.0.0&country=USA&path=admin&ray=xyz&extra=1'));
    expect(res.status).toBe(400);
    const paths = res.body.issues.map((issue: { path: string }) => issue.path);
    expect(paths).toEqual(expect.arrayContaining(['range', 'ip', 'country', 'path', 'ray']));
    expect(queries().length).toBe(before);
    const ray = await owner.get(url(BIZ.id, '?ray=8D4B2C1E9F3A7B21-SJC'));
    expect(ray.status).toBe(200);
    expect(ray.body.filters).toEqual({ ray: '8d4b2c1e9f3a7b21' });
    expect(ray.body.total).toBe(0);
  });

  test('upstream errors surface as errors; access follows zone scope', async () => {
    const broken = await owner.get(url(BROKEN.id));
    expect(broken.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(broken.body)).toContain('simulated upstream failure');
    // A GraphQL error on the events query itself (the limits read fine).
    h.override('POST', /^\/graphql$/, (call) => isSettings(call) ? undefined : Response.json({ data: null, errors: [{ message: 'query cost exceeded' }] }), { once: true });
    const costly = await owner.get(url(zoneByName('northwind.example').id));
    expect(costly.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(costly.body)).toContain('query cost exceeded');

    expect((await h.anonymous().get(url(BIZ.id))).status).toBe(401);
    expect((await reader.get(url(BIZ.id))).status).toBe(200);
    expect([403, 404]).toContain((await reader.get(url(FREE.id))).status);
  });
});
