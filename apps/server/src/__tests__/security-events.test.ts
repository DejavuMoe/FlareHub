import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-sev-'));
const origin = 'http://localhost:3460';
process.env.FLAREHUB_DATA_DIR = dataDir;
process.env.FLAREHUB_ORIGIN = origin;
process.env.FLAREHUB_WEB_DIST = join(dataDir, 'no-web-dist');
delete process.env.FLAREHUB_DB_PATH;
delete process.env.FLAREHUB_MASTER_KEY;
delete process.env.FLAREHUB_MASTER_KEY_FILE;

const { config } = await import('../config');
config.dataDir = dataDir;
config.dbPath = join(dataDir, 'flarehub.db');
config.masterKeyPath = join(dataDir, 'master.key');
config.webDistDir = join(dataDir, 'no-web-dist');

const database = await import('../db');
const { createApp } = await import('../app');
const { setCloudflareFetch } = await import('../cloudflare/client');
const { cfRateLimiter } = await import('../cloudflare/rate-limiter');
const { clearSecurityEventLimits } = await import('../services/security-events');
// The demo's fake GraphQL API answers the queries for real: filters, dimensions, order, limits.
const { answerSecurityEvents } = await import('../demo/fake-security-events');
type DemoZone = import('../demo/data').DemoZone;

let app: ReturnType<typeof createApp>;
const FREE = 'zone-sev-free';
const BIZ = 'zone-sev-biz';
const NARROW = 'zone-sev-narrow';
const OFF = 'zone-sev-off';
const BROKEN = 'zone-sev-broken';
const PLANS: Record<string, 'free' | 'business' | 'enterprise'> = { [FREE]: 'free', [BIZ]: 'business', [NARROW]: 'business', [OFF]: 'free', [BROKEN]: 'enterprise' };
const url = (zone: string, query = '') => `/api/zones/${zone}/security-events${query}`;

class Client {
  private cookie = '';

  async request(method: string, path: string, body?: unknown) {
    const headers = new Headers({ cookie: this.cookie });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await app.request(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    this.cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? this.cookie;
    return { status: response.status, json: await response.json() as any };
  }
}

const owner = new Client();
const reader = new Client();
const queries: Array<{ zone: string; query: string; variables: Record<string, unknown> }> = [];
const envelope = (result: unknown) => Response.json({ success: true, result, errors: [], messages: [] });

const demoZone = (id: string): DemoZone => ({ id, name: `${id}.example`, accountKey: 'northwind', plan: PLANS[id]!, status: 'active', paused: false, flaky: false } as DemoZone);
const DAY_S = 86_400;
const limits = (enabled: boolean, maxDuration = 30 * DAY_S) => ({ enabled, maxDuration, maxPageSize: 10_000, notOlderThan: 31 * DAY_S, availableFields: [] });

beforeAll(async () => {
  database.openDatabase(config.dbPath);
  database.initDatabase();
  app = createApp();
  cfRateLimiter.reset();
  setCloudflareFetch(async (input, init) => {
    const path = new URL(input).pathname.replace(/^\/client\/v4/, '');
    const method = init?.method ?? 'GET';
    if (method === 'GET' && path === '/user/tokens/verify') return envelope({ id: 'token', status: 'active' });
    if (method === 'GET' && path === '/accounts') return envelope([{ id: 'acc-sev', name: 'Events account' }]);
    if (method === 'GET' && path === '/zones') {
      return envelope(Object.entries(PLANS).map(([id, plan]) => ({ id, name: `${id}.example`, status: 'active', account: { id: 'acc-sev' }, plan: { legacy_id: plan } })));
    }
    if (method !== 'POST' || path !== '/graphql') return Response.json({ success: false, errors: [{ code: 1001, message: 'no route' }] }, { status: 404 });
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    const zone = String(variables.zoneTag);
    queries.push({ zone, query, variables });
    if (query.includes('settings {')) {
      if (zone === NARROW) return Response.json({ data: { viewer: { zones: [{ settings: { firewallEventsAdaptive: limits(true, 3 * DAY_S), firewallEventsAdaptiveGroups: limits(true, 3 * DAY_S) } }] } } });
      if (zone === OFF) return Response.json({ data: { viewer: { zones: [{ settings: { firewallEventsAdaptive: limits(false), firewallEventsAdaptiveGroups: limits(false) } }] } } });
    }
    if (zone === BROKEN && !query.includes('settings {')) return Response.json({ data: null, errors: [{ message: 'query cost exceeded' }] });
    return Response.json(answerSecurityEvents(demoZone(zone), query, variables));
  });

  const password = 'test-password-sev-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  expect((await owner.request('POST', '/api/credentials', { name: 'Test', authType: 'user_token', secret: 'cf-sev-test-token' })).status).toBe(201);
  expect((await owner.request('POST', '/api/rbac/users', {
    email: 'reader@example.com', password, bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'zone', scopeId: BIZ }],
  })).status).toBe(201);
  expect((await reader.request('POST', '/api/auth/login', { email: 'reader@example.com', password })).status).toBe(200);
});

afterAll(() => {
  setCloudflareFetch();
  cfRateLimiter.reset();
  clearSecurityEventLimits();
  database.sqlite.close();
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows may hold SQLite WAL handles briefly (EBUSY); the temp dir is harmless.
  }
});

const sum = (series: Array<{ block: number; challenge: number; other: number }>) => series.reduce((total, point) => total + point.block + point.challenge + point.other, 0);

describe('security events', () => {
  test('exact counts: the total, the series and the top lists agree, and events are listed newest first', async () => {
    const res = await owner.request('GET', url(BIZ, '?range=24h'));
    expect(res.status).toBe(200);
    const data = res.json;
    expect(data).toMatchObject({ zone: { cfZoneId: BIZ, plan: 'business' }, available: true, basis: 'groups', range: '24h', bucket: 'hour', clamped: false });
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
    const before = queries.length;
    const res = await owner.request('GET', url(BIZ, '?range=7d&action=block&country=us&asn=AS24940'));
    expect(res.status).toBe(200);
    expect(res.json.filters).toEqual({ action: 'block', country: 'US', asn: '24940' });
    expect(res.json.events.length).toBeGreaterThan(0);
    for (const event of res.json.events) expect(event).toMatchObject({ action: 'block', country: 'US', asn: '24940' });
    expect(res.json.top.actions).toEqual([{ value: 'block', count: res.json.total }]);
    const sent = queries.slice(before).find((entry) => !entry.query.includes('settings {'))!;
    expect(sent.variables).toMatchObject({ f_action: 'block', f_country: 'US', f_asn: '24940' });
    expect(sent.query).not.toContain('"US"');
    expect(sent.query).toContain('clientCountryName: $f_country');
  });

  test('the zone\'s limits are read once and the window stays inside them', async () => {
    const before = queries.filter((entry) => entry.zone === NARROW && entry.query.includes('settings {')).length;
    const res = await owner.request('GET', url(NARROW, '?range=7d'));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ clamped: true, maxRangeMs: 3 * DAY_S * 1000 });
    expect(Date.parse(res.json.until) - Date.parse(res.json.since)).toBe(3 * DAY_S * 1000);
    expect((await owner.request('GET', url(NARROW, '?range=1h'))).json).toMatchObject({ clamped: false, bucket: 'minute' });
    expect(queries.filter((entry) => entry.zone === NARROW && entry.query.includes('settings {')).length).toBe(before + 1);
  });

  test('without the grouped dataset, counts are estimated from sampled events', async () => {
    const res = await owner.request('GET', url(FREE, '?range=24h'));
    expect(res.status).toBe(200);
    const data = res.json;
    expect(data).toMatchObject({ basis: 'sample', available: true });
    expect(data.sampleSize).toBeGreaterThan(0);
    expect(data.sampleSize).toBeLessThanOrEqual(100);
    expect(sum(data.series)).toBe(data.total);
    const weights = data.top.sources.reduce((total: number, entry: { count: number }) => total + entry.count, 0);
    expect(weights).toBe(data.total);
    expect(queries.some((entry) => entry.zone === FREE && entry.query.includes('firewallEventsAdaptiveGroups') && !entry.query.includes('settings {'))).toBe(false);
  });

  test('a zone without security events says so without querying them', async () => {
    const before = queries.length;
    const res = await owner.request('GET', url(OFF));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ available: false, total: 0, events: [] });
    expect(queries.slice(before).every((entry) => entry.query.includes('settings {'))).toBe(true);
  });

  test('invalid filters are refused before reaching Cloudflare', async () => {
    const before = queries.length;
    const res = await owner.request('GET', url(BIZ, '?range=2d&ip=10.0.0&country=USA&path=admin&ray=xyz&extra=1'));
    expect(res.status).toBe(400);
    const paths = res.json.issues.map((issue: { path: string }) => issue.path);
    expect(paths).toEqual(expect.arrayContaining(['range', 'ip', 'country', 'path', 'ray']));
    expect(queries.length).toBe(before);
    const ray = await owner.request('GET', url(BIZ, '?ray=8D4B2C1E9F3A7B21-SJC'));
    expect(ray.status).toBe(200);
    expect(ray.json.filters).toEqual({ ray: '8d4b2c1e9f3a7b21' });
    expect(ray.json.total).toBe(0);
  });

  test('upstream errors surface as errors; access follows zone scope', async () => {
    const broken = await owner.request('GET', url(BROKEN));
    expect(broken.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(broken.json)).toContain('query cost exceeded');
    expect((await reader.request('GET', url(BIZ))).status).toBe(200);
    expect([403, 404]).toContain((await reader.request('GET', url(FREE))).status);
  });
});
