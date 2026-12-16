import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-zonelife-'));
process.env.FLAREHUB_DATA_DIR = dataDir;
process.env.FLAREHUB_ORIGIN = 'http://localhost:3456';
process.env.FLAREHUB_WEB_DIST = join(dataDir, 'no-web-dist');
delete process.env.FLAREHUB_DB_PATH;
delete process.env.FLAREHUB_MASTER_KEY;
delete process.env.FLAREHUB_MASTER_KEY_FILE;

const { config } = await import('../config');
config.dataDir = dataDir;
config.dbPath = join(dataDir, 'flarehub.db');
config.masterKeyPath = join(dataDir, 'master.key');
config.webDistDir = join(dataDir, 'no-web-dist');

const dbModule = await import('../db');
dbModule.openDatabase(config.dbPath);
dbModule.initDatabase();

const { createApp } = await import('../app');
const { setCloudflareFetch } = await import('../cloudflare/client');
const { cfRateLimiter } = await import('../cloudflare/rate-limiter');
const { BUILTIN_ROLE_IDS } = await import('@flarehub/shared');

cfRateLimiter.reset();
const app = createApp();

class Client {
  private cookies = new Map<string, string>();

  async request(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await app.request(`http://localhost:3456${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const idx = pair!.indexOf('=');
      const name = pair!.slice(0, idx).trim();
      const value = pair!.slice(idx + 1).trim();
      if (!value || /max-age=0/i.test(sc)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  }

  get = (path: string) => this.request('GET', path);
  post = (path: string, body?: unknown) => this.request('POST', path, body ?? {});
  put = (path: string, body?: unknown) => this.request('PUT', path, body ?? {});
  patch = (path: string, body: unknown) => this.request('PATCH', path, body);
  del = (path: string) => this.request('DELETE', path);
}

// ---------------------------------------------------------------------------------------
// Fake Cloudflare: accounts + a mutable zone list
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-zonelife-token-1234567890';
type FakeZone = { id: string; name: string; status: string; paused: boolean; type: string; account: { id: string; name: string } };
const zones = new Map<string, FakeZone>([
  ['zone-1', { id: 'zone-1', name: 'alpha.com', status: 'active', paused: false, type: 'full', account: { id: 'acc-A', name: 'Account A' } }],
]);
const calls: Array<{ method: string; path: string; body: any }> = [];
let seq = 10;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result: unknown, extra: Record<string, unknown> = {}) => json({ success: true, errors: [], messages: [], result, ...extra });
const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);
const page = (r: unknown[]) => ok(r, { result_info: { page: 1, per_page: 50, total_pages: 1, count: r.length, total_count: r.length } });
const view = (z: FakeZone) => ({
  ...z, name_servers: ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'], original_name_servers: ['ns1.registrar.example'],
  plan: { id: 'free', legacy_id: 'free', name: 'Free Website' }, created_on: '2026-01-01T00:00:00Z', activated_on: null,
});

async function fakeCloudflare(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const path = url.pathname.replace(/^\/client\/v4/, '');
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  calls.push({ method, path, body });
  if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`) return fail(401, 1000, 'Invalid API Token');
  if (path === '/user/tokens/verify') return ok({ id: 'tok', status: 'active' });
  if (path === '/accounts') return page([{ id: 'acc-A', name: 'Account A' }]);
  if (path === '/zones' && method === 'GET') return page([...zones.values()].map(view));
  if (path === '/zones' && method === 'POST') {
    if ([...zones.values()].some((z) => z.name === body.name)) return fail(400, 1061, `${body.name} already exists`);
    const zone: FakeZone = { id: `zone-${seq++}`, name: body.name, status: 'pending', paused: false, type: body.type, account: { id: body.account.id, name: 'Account A' } };
    zones.set(zone.id, zone);
    return ok(view(zone));
  }
  const m = /^\/zones\/([^/]+)(\/activation_check)?$/.exec(path);
  if (m) {
    const zone = zones.get(m[1]!);
    if (!zone) return fail(404, 1001, 'Invalid zone identifier');
    if (m[2]) return method === 'PUT' ? ok({ id: zone.id }) : fail(405, 10000, 'method');
    if (method === 'GET') return ok(view(zone));
    if (method === 'PATCH') { zone.paused = Boolean(body.paused); return ok(view(zone)); }
    if (method === 'DELETE') { zones.delete(zone.id); return ok({ id: zone.id }); }
  }
  return fail(404, 7003, `No route for ${method} ${path}`);
}
setCloudflareFetch(fakeCloudflare);

const owner = new Client();
const operator = new Client();

const cachedZoneNames = () => dbModule.sqlite.query<{ name: string }, []>('SELECT DISTINCT name FROM cf_zones ORDER BY name').all().map((r) => r.name);
/** Puts one cached DNS record and its search row in place, as a DNS sync of that zone would. */
function cacheDnsRecord(cfZoneId: string, name: string) {
  dbModule.sqlite.run(
    `INSERT INTO cf_dns_records_cache (id, cf_zone_id, cf_record_id, type, name, content, raw_json, synced_at)
     VALUES (?, ?, ?, 'A', ?, '203.0.113.7', '{}', 1)`,
    [`cache-${cfZoneId}`, cfZoneId, `rec-${cfZoneId}`, name]
  );
  dbModule.sqlite.run(
    `INSERT INTO cf_assets_fts (asset_type, asset_id, cf_account_id, cf_zone_id, title, subtitle, content)
     VALUES ('dns', ?, 'acc-A', ?, ?, 'A', '203.0.113.7')`,
    [`rec-${cfZoneId}`, cfZoneId, name]
  );
}
const cachedDnsZones = () => dbModule.sqlite
  .query<{ cf_zone_id: string }, []>('SELECT cf_zone_id FROM cf_dns_records_cache ORDER BY cf_zone_id').all().map((r) => r.cf_zone_id);
const searchRows = () => dbModule.sqlite
  .query<{ row: string }, []>("SELECT asset_type || ':' || title AS row FROM cf_assets_fts ORDER BY row").all().map((r) => r.row);
const audit = (action: string) => dbModule.sqlite
  .query<{ status: string; summary: string }, [string]>('SELECT status, summary FROM audit_logs WHERE action = ? ORDER BY created_at')
  .all(action);

afterAll(() => {
  setCloudflareFetch();
  try {
    dbModule.sqlite.close();
  } catch {
    // ignore
  }
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows may keep WAL handles briefly.
  }
});

describe('zone lifecycle', () => {
  test('setup: owner, credential and an account operator', async () => {
    expect((await owner.post('/api/auth/bootstrap', { email: 'zl-owner@example.com', password: 'owner-password-123' })).status).toBe(201);
    const cred = await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN });
    expect(cred.status).toBe(201);
    const user = await owner.post('/api/rbac/users', {
      email: 'zl-op@example.com', password: 'operator-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'account', scopeId: 'acc-A' }],
    });
    expect(user.status).toBe(201);
    expect((await operator.post('/api/auth/login', { email: 'zl-op@example.com', password: 'operator-password-1' })).status).toBe(200);
  });

  test('adds a zone, returns its name servers and mirrors it locally', async () => {
    expect((await operator.post('/api/accounts/acc-A/zones', { name: 'beta.dev' })).status).toBe(403);
    expect((await owner.post('/api/accounts/acc-A/zones', { name: 'not a domain' })).status).toBe(400);

    const res = await owner.post('/api/accounts/acc-A/zones', { name: 'Beta.dev', type: 'full' });
    expect(res.status).toBe(201);
    expect(res.body.zone).toMatchObject({ name: 'beta.dev', status: 'pending', nameServers: ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'] });
    expect(calls.find((c) => c.method === 'POST' && c.path === '/zones')!.body).toEqual({ name: 'beta.dev', type: 'full', account: { id: 'acc-A' } });
    expect(cachedZoneNames()).toContain('beta.dev');
    expect(audit('zone.create').at(-1)).toMatchObject({ status: 'ok' });

    const dup = await owner.post('/api/accounts/acc-A/zones', { name: 'beta.dev' });
    expect(dup.status).toBeGreaterThanOrEqual(400);
    expect(audit('zone.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('reads zone details, pauses and re-runs the activation check', async () => {
    const zoneId = [...zones.values()].find((z) => z.name === 'beta.dev')!.id;
    const details = await operator.get(`/api/zones/${zoneId}/details`);
    expect(details.status).toBe(200);
    expect(details.body.zone).toMatchObject({ originalNameServers: ['ns1.registrar.example'], plan: { name: 'Free Website' } });

    expect((await operator.patch(`/api/zones/${zoneId}`, { paused: true })).status).toBe(403);
    const paused = await owner.patch(`/api/zones/${zoneId}`, { paused: true });
    expect(paused.status).toBe(200);
    expect(paused.body.zone.paused).toBe(true);
    const cached = dbModule.sqlite.query<{ paused: number }, [string]>('SELECT paused FROM cf_zones WHERE cf_zone_id = ?').get(zoneId);
    expect(cached!.paused).toBe(1);

    expect((await owner.put(`/api/zones/${zoneId}/activation-check`)).status).toBe(200);
    expect(calls.some((c) => c.method === 'PUT' && c.path === `/zones/${zoneId}/activation_check`)).toBe(true);
  });

  test('deleting requires the zone name as confirmation', async () => {
    const zoneId = [...zones.values()].find((z) => z.name === 'beta.dev')!.id;
    expect((await owner.del(`/api/zones/${zoneId}`)).status).toBe(400);
    expect((await operator.del(`/api/zones/${zoneId}?confirm=beta.dev`)).status).toBe(403);
    cacheDnsRecord(zoneId, 'www.beta.dev');
    cacheDnsRecord('zone-1', 'www.alpha.com');
    const res = await owner.del(`/api/zones/${zoneId}?confirm=beta.dev`);
    expect(res.status).toBe(200);
    expect(zones.has(zoneId)).toBe(false);
    expect(cachedZoneNames()).not.toContain('beta.dev');
    expect(audit('zone.delete')).toHaveLength(1);
    // The deleted zone leaves nothing to find; the other zone keeps its cache.
    expect(cachedDnsZones()).toEqual(['zone-1']);
    expect(searchRows()).toEqual(['account:Account A', 'dns:www.alpha.com', 'zone:alpha.com']);
  });
});

describe('credential update', () => {
  test('renames a credential and verifies a replacement secret before storing it', async () => {
    const list = await owner.get('/api/credentials');
    const id = list.body.credentials[0].id as string;
    expect((await operator.patch(`/api/credentials/${id}`, { name: 'Nope' })).status).toBe(403);
    expect((await owner.patch(`/api/credentials/${id}`, {})).status).toBe(400);

    const renamed = await owner.patch(`/api/credentials/${id}`, { name: 'Primary account' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.credential.name).toBe('Primary account');

    const rejected = await owner.patch(`/api/credentials/${id}`, { secret: 'not-the-right-token-123' });
    expect(rejected.status).toBe(400);
    expect(JSON.stringify(rejected.body)).not.toContain('not-the-right-token-123');
    // The old secret still works.
    expect((await owner.post(`/api/credentials/${id}/verify`)).body.verification.valid).toBe(true);

    const rotated = await owner.patch(`/api/credentials/${id}`, { secret: TOKEN });
    expect(rotated.status).toBe(200);
    expect(rotated.body.credential.status).toBe('active');
    expect(audit('credential.update').map((row) => row.status)).toEqual(['ok', 'error', 'ok']);
  });
});

describe('cached data of zones that are gone', () => {
  test('a zone removed at Cloudflare loses its DNS cache and search rows on the next sync', async () => {
    const created = await owner.post('/api/accounts/acc-A/zones', { name: 'gamma.dev', type: 'full' });
    expect(created.status).toBe(201);
    const zoneId = [...zones.values()].find((z) => z.name === 'gamma.dev')!.id;
    cacheDnsRecord(zoneId, 'www.gamma.dev');
    expect(cachedDnsZones()).toEqual(['zone-1', zoneId].sort());

    zones.delete(zoneId);
    const id = (await owner.get('/api/credentials')).body.credentials[0].id as string;
    expect((await owner.post(`/api/credentials/${id}/sync`)).status).toBe(200);

    expect(cachedDnsZones()).toEqual(['zone-1']);
    expect(searchRows()).toEqual(['account:Account A', 'dns:www.alpha.com', 'zone:alpha.com']);
  });

  test('deleting a credential removes the DNS cache and search rows of its zones', async () => {
    const id = (await owner.get('/api/credentials')).body.credentials[0].id as string;
    expect((await owner.del(`/api/credentials/${id}`)).status).toBeLessThan(300);
    expect(cachedDnsZones()).toEqual([]);
    expect(searchRows()).toEqual([]);
  });
});
