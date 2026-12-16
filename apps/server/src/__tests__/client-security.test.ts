import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import { serializeDiscovered, serializeOperation, serializeSchema } from '../services/api-shield';
import { serializeCookie, serializeScript } from '../services/client-security';

// Client-side security and API Shield against the demo's fake Cloudflare (`src/demo`): Northwind Trading's Enterprise
// apex (the Advanced and API Shield add-ons), its Business shop, a Pro zone and its Free scratch zone (switched off).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-client-security-'));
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
const business = zoneByName('northwind-shop.example');
const pro = zoneByName('northwind-docs.example');
const free = zoneByName('northwind-labs.example');
const client = (zoneId: string) => `/api/zones/${zoneId}/client-security`;
const apiShield = (zoneId: string) => `/api/zones/${zoneId}/api-shield`;

let app: ReturnType<typeof createApp>;
const calls: string[] = [];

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

  const password = 'test-password-client-1';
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

describe('serializing', () => {
  test('scripts carry the malicious categories and their lowest score; clean scripts carry none', () => {
    expect(serializeScript({
      id: 's1', url: 'https://x.example/a.js', host: 'x.example', url_reported_malicious: true, malicious_url_categories: ['Magecart'],
      malicious_domain_categories: ['Malware', 'Magecart'], js_integrity_score: 40, magecart_score: 3, malware_score: null, page_urls: ['a', 'b'],
    })).toMatchObject({ id: 's1', malicious: ['Magecart', 'Malware'], score: 3, pageCount: 2 });
    expect(serializeScript({ id: 's2', url: 'https://x.example/b.js' })).toMatchObject({ malicious: null, score: null, host: '', pageCount: 0 });
    expect(serializeScript({ url: 'https://x.example/c.js' })).toBeNull();
  });

  test('cookies keep only known SameSite values; API Shield items keep their schema and traffic', () => {
    expect(serializeCookie({ id: 'c', name: 'n', host: 'h', type: 'third', same_site_attribute: 'weird', secure_attribute: true }))
      .toMatchObject({ type: 'unknown', sameSite: null, secure: true, httpOnly: null });
    expect(serializeOperation({
      operation_id: 'o', method: 'GET', host: 'h', endpoint: '/a', features: { schema_info: { active_schema: { id: 'x', name: 's.yaml' }, mitigation_action: 'block' } },
    })).toMatchObject({ schema: { name: 's.yaml', action: 'block' } });
    expect(serializeOperation({ operation_id: 'o', method: 'GET', host: 'h', endpoint: '/a', features: {} })?.schema).toBeNull();
    expect(serializeDiscovered({ id: 'd', endpoint: '/a', origin: ['ML', 3], features: { traffic_stats: { requests: 2.5, period_seconds: 3600 } } }))
      .toMatchObject({ origin: ['ML'], traffic: { requests: 2.5, periodSeconds: 3600 }, state: 'review' });
    expect(serializeSchema({ schema_id: 'x', validation_enabled: 'yes' })).toMatchObject({ name: 'x', validationEnabled: false, kind: 'openapi_v3' });
  });
});

describe('client-side security', () => {
  test('an Enterprise zone with the Advanced add-on reads every list, malicious items first', async () => {
    const res = await viewer.request('GET', client(enterprise.id));
    expect(res.status).toBe(200);
    expect(res.json.zone).toEqual({ name: 'northwind.example', plan: 'enterprise' });
    expect(res.json.settings).toMatchObject({ enabled: true, useCloudflareReportingEndpoint: true, useConnectionUrlPath: false });
    expect(res.json.scripts.available).toBe(true);
    expect(res.json.scripts.items[0]).toMatchObject({ host: 'cdn.analytics-collect.example', malicious: ['Magecart', 'Malware'], score: 3 });
    expect(res.json.scripts.total).toBe(res.json.scripts.items.length);
    expect(res.json.connections.items[0].malicious).toEqual(['Magecart']);
    expect(res.json.cookies.items.map((item: { name: string }) => item.name)).toContain('session');
    expect(res.json.policies.items.map((item: { action: string; enabled: boolean }) => [item.action, item.enabled])).toEqual([['allow', true], ['log', false]]);
  });

  test('lower plans get what their plan has; connections and cookies are not even asked for below Business', async () => {
    const shop = (await viewer.request('GET', client(business.id))).json;
    expect(shop.connections.available).toBe(true);
    expect(shop.cookies.available).toBe(true);
    expect(shop.policies).toEqual({ available: false, reason: 'not_entitled' });
    expect(shop.scripts.items.every((item: { malicious: unknown; score: unknown }) => item.malicious === null && item.score === null)).toBe(true);

    calls.length = 0;
    const docs = (await viewer.request('GET', client(pro.id))).json;
    expect(docs.scripts.available).toBe(true);
    expect(docs.connections).toEqual({ available: false, reason: 'plan', minPlan: 'business' });
    expect(docs.cookies).toEqual({ available: false, reason: 'plan', minPlan: 'business' });
    expect(calls.some((call) => call.includes('/connections') || call.includes('/cookies'))).toBe(false);
  });

  test('the switch is snapshotted, audited, rolls back and needs tweaks:write; other settings are kept', async () => {
    expect((await viewer.request('GET', client(free.id))).json.settings.enabled).toBe(false);
    expect((await viewer.request('PUT', client(free.id) + '/status', { enabled: true })).status).toBe(403);
    expect((await operator.request('PUT', client(free.id) + '/status', { enabled: 1 })).status).toBe(400);
    const on = await operator.request('PUT', client(free.id) + '/status', { enabled: true });
    expect(on.status).toBe(200);
    expect(on.json).toMatchObject({ enabled: true, changed: true });
    const again = await operator.request('PUT', client(free.id) + '/status', { enabled: true });
    expect(again.json).toMatchObject({ changed: false, snapshotId: null });
    expect((await viewer.request('GET', client(free.id))).json.settings).toMatchObject({ enabled: true, useCloudflareReportingEndpoint: true });
    expect(audits('client_security.status').map((row) => row.summary.split(' (')[0])).toEqual(['Turn on client-side security']);
    const snapshots = await owner.request('GET', `/api/zones/${free.id}/snapshots`);
    expect(snapshots.json.snapshots[0]).toMatchObject({ resourceType: 'page_shield', rollbackCapability: 'tweaks:write' });
    expect((await owner.request('POST', `/api/snapshots/${on.json.snapshotId}/rollback`)).status).toBe(200);
    expect((await viewer.request('GET', client(free.id))).json.settings.enabled).toBe(false);
  });
});

describe('API Shield', () => {
  test('an Enterprise zone with the add-on reads endpoints, discovery, schemas, settings and session identifiers', async () => {
    const res = await viewer.request('GET', apiShield(enterprise.id));
    expect(res.status).toBe(200);
    expect(res.json.limits).toEqual({ endpoints: 3000, schemas: 10 });
    expect(res.json.operations.total).toBe(8);
    const orders = res.json.operations.items.find((item: { endpoint: string }) => item.endpoint === '/v1/orders');
    expect(orders.schema).toEqual({ name: 'orders-api.yaml', action: 'log' });
    // Only what waits for review, busiest first.
    expect(res.json.discovery.items.map((item: { state: string }) => item.state)).toEqual(['review', 'review', 'review', 'review']);
    expect(res.json.discovery.items[0]).toMatchObject({ endpoint: '/v1/customers/{var1}', traffic: { requests: 1288, periodSeconds: 3600 } });
    expect(res.json.schemas.items.map((item: { name: string; validationEnabled: boolean }) => [item.name, item.validationEnabled]))
      .toEqual([['orders-api.yaml', true], ['products-api-draft.json', false]]);
    expect(res.json.validation).toEqual({ defaultAction: 'log', override: null });
    expect(res.json.sessionIdentifiers).toEqual([{ type: 'header', name: 'authorization' }, { type: 'cookie', name: 'session' }]);
  });

  test('without the add-on discovery is marked unavailable and the rest still reads', async () => {
    const res = await viewer.request('GET', apiShield(business.id));
    expect(res.status).toBe(200);
    expect(res.json.limits).toEqual({ endpoints: 500, schemas: 10 });
    expect(res.json.operations.items).toHaveLength(3);
    expect(res.json.discovery).toEqual({ available: false, reason: 'not_entitled' });
    expect(res.json.schemas).toEqual({ available: true, items: [], total: 0 });
    expect(res.json.validation).toEqual({ defaultAction: 'none', override: null });
    expect(res.json.sessionIdentifiers).toEqual([]);
  });
});
