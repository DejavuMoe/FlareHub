import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-dns-settings-'));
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
// Fake Cloudflare: one Pro zone, its DNS settings, and an account with one custom nameserver set
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-dns-settings-token-1234567890ab';
const calls: Array<{ method: string; path: string; query: string; body: any }> = [];
let settings: Record<string, any> = {
  flatten_all_cnames: false, multi_provider: false, ns_ttl: 86400, secondary_overrides: false, zone_mode: 'standard',
  nameservers: { type: 'cloudflare.standard' },
  soa: { mname: null, rname: 'dns.cloudflare.com', refresh: 10000, retry: 2400, expire: 604800, min_ttl: 1800, ttl: 3600 },
};
let customNsAllowed = true;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result: unknown, extra: Record<string, unknown> = {}) => json({ success: true, errors: [], messages: [], result, ...extra });
const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);
const page = (r: unknown[]) => ok(r, { result_info: { page: 1, per_page: 50, total_pages: 1, count: r.length, total_count: r.length } });
const zone = {
  id: 'zone-1', name: 'alpha.com', status: 'active', paused: false, type: 'full', account: { id: 'acc-A', name: 'Account A' },
  plan: { id: 'pro', legacy_id: 'pro', name: 'Pro' }, name_servers: ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'], created_on: '2026-01-01T00:00:00Z',
};

async function fakeCloudflare(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const path = url.pathname.replace(/^\/client\/v4/, '');
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  calls.push({ method, path, query: url.search, body });
  if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`) return fail(401, 1000, 'Invalid API Token');
  if (path === '/user/tokens/verify') return ok({ id: 'tok', status: 'active' });
  if (path === '/accounts') return page([{ id: 'acc-A', name: 'Account A' }]);
  if (path === '/zones') return page([zone]);
  if (path === '/zones/zone-1') return ok(zone);
  if (path === '/accounts/acc-A/custom_ns') {
    return customNsAllowed ? ok([{ ns_name: 'ns1.alpha-dns.com', ns_set: 1, status: 'verified' }, { ns_name: 'ns2.alpha-dns.com', ns_set: 1, status: 'verified' }])
      : fail(403, 10000, 'Authentication error');
  }
  if (path === '/zones/zone-1/dns_settings') {
    if (method === 'PATCH') settings = { ...settings, ...body, ...(body.soa ? { soa: body.soa } : {}) };
    return ok(settings);
  }
  return fail(404, 7003, `No route for ${method} ${path}`);
}
setCloudflareFetch(fakeCloudflare);

const owner = new Client();
const viewer = new Client();
const base = '/api/zones/zone-1/dns-settings';
const audit = (action: string) => dbModule.sqlite
  .query<{ status: string; summary: string }, [string]>('SELECT status, summary FROM audit_logs WHERE action = ? ORDER BY created_at')
  .all(action);
const patches = () => calls.filter((c) => c.method === 'PATCH');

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

describe('DNS settings', () => {
  test('setup: owner, credential and a read-only user', async () => {
    expect((await owner.post('/api/auth/bootstrap', { email: 'dns-owner@example.com', password: 'owner-password-123' })).status).toBe(201);
    expect((await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN })).status).toBe(201);
    const user = await owner.post('/api/rbac/users', {
      email: 'dns-viewer@example.com', password: 'viewer-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'zone', scopeId: 'zone-1' }],
    });
    expect(user.status).toBe(201);
    expect((await viewer.post('/api/auth/login', { email: 'dns-viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
  });

  test('reads the settings with the assigned nameservers and the account custom nameserver sets', async () => {
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body.zone).toEqual({ name: 'alpha.com', plan: 'pro', type: 'full' });
    expect(res.body.settings).toMatchObject({
      flattenAllCnames: false, multiProvider: false, nsTtl: 86400, nameservers: { type: 'cloudflare.standard', nsSet: null },
      soa: { mname: null, rname: 'dns.cloudflare.com', refresh: 10000, retry: 2400, expire: 604800, minTtl: 1800, ttl: 3600 },
    });
    expect(res.body.nameServers).toEqual(['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com']);
    expect(res.body.customNameservers).toEqual([
      { name: 'ns1.alpha-dns.com', set: 1, status: 'verified' }, { name: 'ns2.alpha-dns.com', set: 1, status: 'verified' },
    ]);
    // A token without account access still gets the settings.
    customNsAllowed = false;
    const limited = await viewer.get(base);
    customNsAllowed = true;
    expect(limited.status).toBe(200);
    expect(limited.body.customNameservers).toBeNull();
  });

  test('changes only what differs, validates ranges and needs dns:write', async () => {
    expect((await viewer.patch(base, { flattenAllCnames: true })).status).toBe(403);
    expect((await owner.patch(base, {})).status).toBe(400);
    expect((await owner.patch(base, { nsTtl: 10 })).status).toBe(400);
    expect((await owner.patch(base, { soa: { refresh: 100 } })).status).toBe(400);
    expect((await owner.patch(base, { soa: { rname: 'not an email' } })).status).toBe(400);
    expect((await owner.patch(base, { zoneMode: 'dns_only' })).status).toBe(400);
    expect(patches()).toHaveLength(0);

    const same = await owner.patch(base, { flattenAllCnames: false, nsTtl: 86400 });
    expect(same.body.changed).toBe(false);
    expect(patches()).toHaveLength(0);

    const res = await owner.patch(base, { flattenAllCnames: true, multiProvider: false, nsTtl: 3600 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ changed: true, settings: { flattenAllCnames: true, nsTtl: 3600 } });
    expect(patches().at(-1)!.body).toEqual({ flatten_all_cnames: true, ns_ttl: 3600 });
    expect(audit('dns_settings.update').at(-1)).toEqual({ status: 'ok', summary: 'DNS settings: flatten_all_cnames false → true; ns_ttl 86400 → 3600' });
  });

  test('sends the whole SOA record when one field changes', async () => {
    const res = await owner.patch(base, { soa: { rname: 'hostmaster.alpha.com', ttl: 7200 } });
    expect(res.status).toBe(200);
    expect(patches().at(-1)!.body).toEqual({
      soa: { mname: null, rname: 'hostmaster.alpha.com', refresh: 10000, retry: 2400, expire: 604800, min_ttl: 1800, ttl: 7200 },
    });
    expect(res.body.settings.soa).toMatchObject({ rname: 'hostmaster.alpha.com', ttl: 7200, refresh: 10000 });
    expect(audit('dns_settings.update').at(-1)!.summary).toBe('DNS settings: soa.rname dns.cloudflare.com → hostmaster.alpha.com; soa.ttl 3600 → 7200');
  });

  test('switching nameservers needs confirmation', async () => {
    const before = patches().length;
    const ask = await owner.patch(base, { nameservers: { type: 'custom.account', nsSet: 1 } });
    expect(ask.status).toBe(409);
    expect(ask.body.requiresConfirmation).toBe(true);
    expect(patches()).toHaveLength(before);
    const res = await owner.request('PATCH', `${base}?confirm=true`, { nameservers: { type: 'custom.account', nsSet: 1 } });
    expect(res.status).toBe(200);
    expect(patches().at(-1)!.body).toEqual({ nameservers: { type: 'custom.account', ns_set: 1 } });
    expect(audit('dns_settings.update').at(-1)!.summary).toBe('DNS settings: nameservers cloudflare.standard → custom.account set 1');
    // The same choice again changes nothing and so needs no confirmation.
    expect((await owner.patch(base, { nameservers: { type: 'custom.account', nsSet: 1 } })).body.changed).toBe(false);
  });
});
