import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import { variantsState } from '../services/zone-resources';

// Cache Reserve, Regional Tiered Cache, Argo Smart Routing and cache variants against the demo's fake Cloudflare
// (`src/demo`): Northwind's Enterprise apex (everything), its Business shop (Reserve off, Argo) and Free labs zone.
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-cache-performance-'));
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
const shop = zoneByName('northwind-shop.example');
const free = zoneByName('northwind-labs.example');
const base = (zoneId: string) => `/api/zones/${zoneId}/cache`;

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

  const password = 'test-password-cache-1';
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

describe('variants state', () => {
  test('empty lists are dropped and nothing left reads as null', () => {
    expect(variantsState({ jpeg: ['image/webp'], png: [] })).toEqual({ jpeg: ['image/webp'] });
    expect(variantsState({ png: [] })).toBeNull();
    expect(variantsState(null)).toBeNull();
  });
});

describe('cache performance', () => {
  test('an Enterprise zone reads every feature', async () => {
    const res = await viewer.request('GET', `${base(enterprise.id)}/performance`);
    expect(res.status).toBe(200);
    expect(res.json.zone.plan).toBe('enterprise');
    expect(res.json.cacheReserve).toMatchObject({ available: true, value: 'on', editable: true, clear: null });
    expect(res.json.regionalTieredCache).toMatchObject({ available: true, value: 'on' });
    expect(res.json.argoSmartRouting).toMatchObject({ available: true, value: 'on', editable: true });
    expect(res.json.variants).toMatchObject({ available: true, value: { jpeg: ['image/webp', 'image/avif'], png: ['image/webp'] } });
  });

  test('a Free zone says why each one is missing, without asking for Enterprise features', async () => {
    calls.length = 0;
    const res = await viewer.request('GET', `${base(free.id)}/performance`);
    expect(res.status).toBe(200);
    expect(res.json.cacheReserve).toMatchObject({ available: false, reason: 'entitlement' });
    expect(res.json.cacheReserve.message).toContain('Cache Reserve');
    expect(res.json.regionalTieredCache).toEqual({ available: false, reason: 'plan', needs: 'enterprise' });
    expect(res.json.variants).toEqual({ available: false, reason: 'plan', needs: 'enterprise' });
    // Argo answers without the add-on, but as off and not editable.
    expect(res.json.argoSmartRouting).toMatchObject({ available: true, value: 'off', editable: false });
    expect(calls.some((call) => call.includes('regional_tiered_cache') || call.includes('/variants'))).toBe(false);
  });

  test('switches are RBAC-guarded, snapshotted and audited', async () => {
    expect((await viewer.request('PATCH', `${base(shop.id)}/performance`, { argoSmartRouting: 'off' })).status).toBe(403);
    expect((await operator.request('PATCH', `${base(shop.id)}/performance`, {})).status).toBe(400);
    const res = await operator.request('PATCH', `${base(shop.id)}/performance`, { argoSmartRouting: 'off', cacheReserve: 'on' });
    expect(res.status).toBe(200);
    expect(res.json.results.map((r: any) => [r.field, r.ok, r.after])).toEqual([['cacheReserve', true, 'on'], ['argoSmartRouting', true, 'off']]);
    expect(res.json.results.every((r: any) => r.snapshotId)).toBe(true);
    expect(audits('cache.performance').filter((a) => a.status === 'ok')).toHaveLength(2);

    const rollback = await owner.request('POST', `/api/snapshots/${res.json.results[1].snapshotId}/rollback`);
    expect(rollback.status).toBe(200);
    const after = await viewer.request('GET', `${base(shop.id)}/performance`);
    expect(after.json.argoSmartRouting.value).toBe('on');
  });

  test('Regional Tiered Cache is refused below Enterprise; Argo without the add-on reports Cloudflare\'s error', async () => {
    const regional = await operator.request('PATCH', `${base(free.id)}/performance`, { regionalTieredCache: 'on' });
    expect(regional.status).toBe(403);
    expect(regional.json.needs).toBe('enterprise');
    const argo = await operator.request('PATCH', `${base(free.id)}/performance`, { argoSmartRouting: 'on' });
    expect(argo.status).toBe(502);
    expect(argo.json.results[0]).toMatchObject({ field: 'argoSmartRouting', ok: false });
    expect(argo.json.results[0].error).toContain('Argo');
  });

  test('variants are replaced, removed and rolled back', async () => {
    expect((await operator.request('PUT', `${base(free.id)}/variants`, { value: { png: ['image/webp'] } })).status).toBe(403);
    expect((await operator.request('PUT', `${base(enterprise.id)}/variants`, { value: { png: ['text/html'] } })).status).toBe(400);
    expect((await operator.request('PUT', `${base(enterprise.id)}/variants`, { value: { png: ['image/webp', 'image/webp'] } })).status).toBe(400);

    const set = await operator.request('PUT', `${base(enterprise.id)}/variants`, { value: { png: ['image/avif'], gif: [] } });
    expect(set.status).toBe(200);
    expect(set.json).toMatchObject({ value: { png: ['image/avif'] }, changed: true });

    const removed = await operator.request('PUT', `${base(enterprise.id)}/variants`, { value: null });
    expect(removed.status).toBe(200);
    expect(removed.json.value).toBeNull();
    expect(calls.at(-1)).toBe(`DELETE /zones/${enterprise.id}/cache/variants`);
    expect((await viewer.request('GET', `${base(enterprise.id)}/performance`)).json.variants.value).toBeNull();

    expect((await owner.request('POST', `/api/snapshots/${removed.json.snapshotId}/rollback`)).status).toBe(200);
    expect((await viewer.request('GET', `${base(enterprise.id)}/performance`)).json.variants.value).toEqual({ png: ['image/avif'] });
    expect(audits('cache.variants').map((a) => a.summary)).toEqual([
      expect.stringContaining('Set cache variants for 1 extension'),
      expect.stringContaining('Removed all cache variants'),
    ]);
  });

  test('clearing Cache Reserve needs it off and runs one clear at a time', async () => {
    expect((await viewer.request('POST', `${base(enterprise.id)}/reserve/clear`)).status).toBe(403);
    const refused = await operator.request('POST', `${base(enterprise.id)}/reserve/clear`);
    expect(refused.status).toBe(409);
    expect(refused.json.code).toBe('reserve_on');
    expect(audits('cache.reserve_clear')).toHaveLength(0);

    expect((await operator.request('PATCH', `${base(enterprise.id)}/performance`, { cacheReserve: 'off' })).status).toBe(200);
    const started = await operator.request('POST', `${base(enterprise.id)}/reserve/clear`);
    expect(started.status).toBe(202);
    expect(started.json.clear).toMatchObject({ state: 'In-progress', endedAt: null });
    expect((await viewer.request('GET', `${base(enterprise.id)}/reserve/clear`)).json.clear.state).toBe('In-progress');

    const again = await operator.request('POST', `${base(enterprise.id)}/reserve/clear`);
    expect(again.status).toBe(409);
    expect(again.json.code).toBe('clear_running');
    expect(audits('cache.reserve_clear')).toEqual([{ status: 'ok', summary: 'Started clearing Cache Reserve on northwind.example' }]);

    // Turning it back on mid-clear is Cloudflare's call; its refusal comes back per field.
    const on = await operator.request('PATCH', `${base(enterprise.id)}/performance`, { cacheReserve: 'on' });
    expect(on.status).toBe(502);
    expect(on.json.results[0].error).toContain('clear is in progress');
  });

  test('a finished clear is shown with its times', async () => {
    const res = await viewer.request('GET', `${base(shop.id)}/performance`);
    expect(res.json.cacheReserve.clear).toMatchObject({ state: 'Completed' });
    expect(res.json.cacheReserve.clear.endedAt).toBeTruthy();
  });
});
