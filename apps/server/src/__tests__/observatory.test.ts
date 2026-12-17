import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import { normalizePageUrl, pageInZone } from '@flarehub/shared';
import { serializeAvailability, serializePage, serializeReport } from '../services/observatory';

// Observatory speed tests against the demo's fake Cloudflare (`src/demo`): Northwind's Enterprise apex (two tested
// pages, one scheduled), its Free labs zone (nothing tested, five regions) and the flaky fixture zone.
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-observatory-'));
const origin = 'http://localhost:3456';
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
const { accountByKey, zoneByName } = await import('../demo/data');
const { registerFakeRoutes } = await import('../demo/fake-routes');
const { dispatch, setLatencyEnabled } = await import('../demo/router');

const northwind = accountByKey('northwind');
const enterprise = zoneByName('northwind.example');
const free = zoneByName('northwind-labs.example');
const base = (zoneId: string) => `/api/zones/${zoneId}/speed`;
const q = (url: string, region: string) => `?url=${encodeURIComponent(url)}&region=${region}`;

let app: ReturnType<typeof createApp>;
const calls: string[] = [];

class Client {
  private cookie = '';

  async request(method: string, path: string, body?: unknown) {
    const headers = new Headers({ cookie: this.cookie });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await app.request(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    this.cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? this.cookie;
    const text = await response.text();
    return { status: response.status, json: (text ? JSON.parse(text) : null) as any };
  }
}

const owner = new Client();
const operator = new Client();
const viewer = new Client();

beforeAll(async () => {
  database.openDatabase(config.dbPath);
  database.initDatabase();
  app = createApp();
  cfRateLimiter.reset();
  registerFakeRoutes();
  setLatencyEnabled(false);
  setCloudflareFetch(async (input, init) => {
    calls.push(`${init?.method ?? 'GET'} ${new URL(input).pathname.replace(/^\/client\/v4/, '')}`);
    return dispatch(input, init);
  });

  const password = 'test-password-speed-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  const credential = await owner.request('POST', '/api/credentials', {
    name: 'Northwind', authType: northwind.credential.authType, secret: northwind.credential.secret, accountIdHint: northwind.id,
  });
  expect(credential.status).toBe(201);
  const users: Array<[Client, string, string]> = [
    [operator, 'operator@example.com', BUILTIN_ROLE_IDS.OPERATOR],
    [viewer, 'viewer@example.com', BUILTIN_ROLE_IDS.VIEWER],
  ];
  for (const [client, email, roleId] of users) {
    expect((await owner.request('POST', '/api/rbac/users', { email, password, bindings: [{ roleId, scopeType: 'global' }] })).status).toBe(201);
    expect((await client.request('POST', '/api/auth/login', { email, password })).status).toBe(200);
  }
});

afterAll(() => {
  setCloudflareFetch();
  setLatencyEnabled(true);
  cfRateLimiter.reset();
  database.sqlite.close();
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows may hold SQLite WAL handles briefly (EBUSY); the temp dir is harmless.
  }
});

function audits(action: string) {
  return database.sqlite.query<{ status: string; summary: string }, [string]>(
    'SELECT status, summary FROM audit_logs WHERE action = ? ORDER BY created_at'
  ).all(action);
}

describe('page addresses and serialization', () => {
  test('addresses lose the scheme, fragment and a bare trailing slash; the host is lower-cased', () => {
    expect(normalizePageUrl(' https://Example.COM/ ')).toBe('example.com');
    expect(normalizePageUrl('http://example.com/Pricing/#plans')).toBe('example.com/Pricing/');
    expect(normalizePageUrl('shop.example.com?x=1')).toBe('shop.example.com?x=1');
    expect(pageInZone('www.example.com/a', 'example.com')).toBe(true);
    expect(pageInZone('example.com.evil.test', 'example.com')).toBe(false);
    expect(pageInZone('notexample.com', 'example.com')).toBe(false);
  });

  test('reports and pages keep what the UI needs; an error makes a report failed', () => {
    expect(serializeReport({ state: 'COMPLETE', error: { code: 'NOT_REACHABLE', detail: 'x' } })).toMatchObject({ state: 'FAILED', error: { code: 'NOT_REACHABLE', detail: 'x' } });
    expect(serializeReport(null)).toBeNull();
    const page = serializePage({ url: 'a.test', region: { value: 'us-east1', label: 'South Carolina, USA' }, tests: [
      { id: 'old', date: '2026-01-01T00:00:00Z' }, { id: 'new', date: '2026-02-01T00:00:00Z' },
    ] });
    expect(page).toMatchObject({ url: 'a.test', frequency: null, latest: { id: 'new' } });
    const availability = serializeAvailability({
      quota: { remainingTests: 3, quotasPerPlan: { value: { pro: 50 } }, remainingSchedules: 1, scheduleQuotasPerPlan: { value: { pro: 5 } } },
      regions: [{ value: 'us-east1', label: 'South Carolina, USA' }, { value: 'asia-east1', label: 'Taiwan' }],
      regionsPerPlan: { pro: [{ value: 'us-east1', label: 'South Carolina, USA' }] },
    }, 'pro');
    expect(availability.tests).toEqual({ remaining: 3, perPlan: 50 });
    expect(availability.regions).toEqual([
      { value: 'us-east1', label: 'South Carolina, USA', available: true },
      { value: 'asia-east1', label: 'Taiwan', available: false },
    ]);
  });
});

describe('observatory', () => {
  test('the overview lists tested pages with their latest test, quotas and regions', async () => {
    const res = await viewer.request('GET', base(enterprise.id));
    expect(res.status).toBe(200);
    expect(res.json.zone).toEqual({ name: 'northwind.example', plan: 'enterprise' });
    expect(res.json.tests.perPlan).toBe(200);
    expect(res.json.regions).toHaveLength(21);
    expect(res.json.regions.every((region: any) => region.available)).toBe(true);
    const home = res.json.pages.find((page: any) => page.url === 'northwind.example');
    expect(home).toMatchObject({ frequency: 'DAILY', region: { value: 'us-central1', label: 'Iowa, USA' } });
    expect(home.latest.mobile).toMatchObject({ state: 'COMPLETE' });
    expect(typeof home.latest.desktop.performanceScore).toBe('number');
  });

  test('a Free zone has nothing tested and a few regions', async () => {
    const res = await viewer.request('GET', base(free.id));
    expect(res.json.pages).toEqual([]);
    expect(res.json.regions.filter((region: any) => region.available)).toHaveLength(5);
  });

  test('a page history is newest first and keeps failed reports', async () => {
    const res = await viewer.request('GET', `${base(enterprise.id)}/tests${q('northwind.example/pricing', 'europe-west2')}`);
    expect(res.status).toBe(200);
    expect(res.json.tests).toHaveLength(2);
    expect(res.json.tests[1].mobile).toMatchObject({ state: 'FAILED', error: { code: 'LIGHTHOUSE_TIMEOUT' } });
    expect(res.json.tests[0].date > res.json.tests[1].date).toBe(true);
  });

  test('starting a test checks the page, the region and the role, then audits', async () => {
    expect((await viewer.request('POST', `${base(enterprise.id)}/tests`, { url: 'northwind.example/about', region: 'us-east1' })).status).toBe(403);
    const foreign = await operator.request('POST', `${base(enterprise.id)}/tests`, { url: 'https://example.org/', region: 'us-east1' });
    expect(foreign.status).toBe(400);
    expect(foreign.json.issues[0]).toMatchObject({ path: 'url', params: { key: 'outsideZone' } });
    expect((await operator.request('POST', `${base(enterprise.id)}/tests`, { url: 'northwind.example', region: 'mars-1' })).status).toBe(400);
    const region = await operator.request('POST', `${base(free.id)}/tests`, { url: 'northwind-labs.example', region: 'asia-east1' });
    expect(region.status).toBe(400);
    expect(region.json.issues[0]).toMatchObject({ path: 'region', params: { key: 'regionNotInPlan' } });

    const started = await operator.request('POST', `${base(enterprise.id)}/tests`, { url: 'https://www.northwind.example/about/', region: 'us-east1' });
    expect(started.status).toBe(201);
    expect(started.json.test).toMatchObject({ url: 'www.northwind.example/about/', region: { value: 'us-east1' }, mobile: { state: 'RUNNING' } });
    expect(calls.at(-1)).toBe(`POST /zones/${enterprise.id}/speed_api/pages/${encodeURIComponent('www.northwind.example/about/')}/tests`);
    const overview = await viewer.request('GET', base(enterprise.id));
    expect(overview.json.pages.some((page: any) => page.url === 'www.northwind.example/about/')).toBe(true);
    expect(audits('speed.test')).toEqual([{ status: 'ok', summary: 'Started a speed test of www.northwind.example/about/ from us-east1' }]);
  });

  test('schedules are created and stopped; the history can be deleted', async () => {
    const created = await operator.request('POST', `${base(enterprise.id)}/schedule`, { url: 'northwind.example/pricing', region: 'europe-west2' });
    expect(created.status).toBe(201);
    expect(created.json.frequency).toBe('DAILY');
    let page = (await viewer.request('GET', base(enterprise.id))).json.pages.find((item: any) => item.url === 'northwind.example/pricing');
    expect(page.frequency).toBe('DAILY');

    expect((await operator.request('DELETE', `${base(enterprise.id)}/schedule${q('northwind.example/pricing', 'europe-west2')}`)).status).toBe(204);
    page = (await viewer.request('GET', base(enterprise.id))).json.pages.find((item: any) => item.url === 'northwind.example/pricing');
    expect(page.frequency).toBeNull();

    expect((await viewer.request('DELETE', `${base(enterprise.id)}/tests${q('northwind.example/pricing', 'europe-west2')}`)).status).toBe(403);
    const deleted = await operator.request('DELETE', `${base(enterprise.id)}/tests${q('northwind.example/pricing', 'europe-west2')}`);
    expect(deleted.json.deleted).toBe(3);
    const after = await viewer.request('GET', base(enterprise.id));
    expect(after.json.pages.some((item: any) => item.url === 'northwind.example/pricing')).toBe(false);
    expect(audits('speed.schedule')).toHaveLength(1);
    expect(audits('speed.unschedule')).toHaveLength(1);
    expect(audits('speed.delete_tests')).toHaveLength(1);
  });

  test('a used-up quota is refused before Cloudflare is asked', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await operator.request('POST', `${base(free.id)}/tests`, { url: 'northwind-labs.example', region: 'us-central1' });
      if (res.status !== 201) break;
    }
    calls.length = 0;
    const refused = await operator.request('POST', `${base(free.id)}/tests`, { url: 'northwind-labs.example', region: 'us-central1' });
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe('quota');
    expect(calls.some((call) => call.startsWith('POST'))).toBe(false);
  });
});
