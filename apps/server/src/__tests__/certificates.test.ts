import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-certs-'));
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
// Fake Cloudflare: one zone with a Universal pack and whatever gets ordered
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-certs-token-1234567890';
const calls: Array<{ method: string; path: string; body: any; search: string }> = [];
type Pack = Record<string, any>;
const packs = new Map<string, Pack>([
  ['pack-universal', {
    id: 'pack-universal', type: 'universal', hosts: ['alpha.com', '*.alpha.com'], status: 'active', validation_method: 'txt', validity_days: 90,
    certificate_authority: 'lets_encrypt', primary_certificate: 'cert-2',
    certificates: [
      { id: 'cert-1', hosts: ['alpha.com'], issuer: 'RSA CA', signature: 'SHA256WithRSA', expires_on: '2027-02-01T00:00:00Z' },
      { id: 'cert-2', hosts: ['alpha.com'], issuer: 'ECC CA', signature: 'ECDSAWithSHA256', expires_on: '2027-01-15T00:00:00Z' },
    ],
  }],
]);
let seq = 1;
let orderFails = false;
let quotaReadable = true;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result: unknown, extra: Record<string, unknown> = {}) => json({ success: true, errors: [], messages: [], result, ...extra });
const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);
const page = (r: unknown[]) => ok(r, { result_info: { page: 1, per_page: 50, total_pages: 1, count: r.length, total_count: r.length } });
const zone = {
  id: 'zone-1', name: 'alpha.com', status: 'active', paused: false, type: 'full', account: { id: 'acc-A', name: 'Account A' },
  plan: { id: 'pro', legacy_id: 'pro', name: 'Pro Website' }, name_servers: [], created_on: '2026-01-01T00:00:00Z',
};

async function fakeCloudflare(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const path = url.pathname.replace(/^\/client\/v4/, '');
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  calls.push({ method, path, body, search: url.search });
  if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`) return fail(401, 1000, 'Invalid API Token');
  if (path === '/user/tokens/verify') return ok({ id: 'tok', status: 'active' });
  if (path === '/accounts') return page([{ id: 'acc-A', name: 'Account A' }]);
  if (path === '/zones') return page([zone]);
  if (path === '/zones/zone-1') return ok(zone);
  const base = '/zones/zone-1/ssl/certificate_packs';
  if (path === base && method === 'GET') return page([...packs.values()]);
  if (path === `${base}/quota`) return quotaReadable ? ok({ advanced: { allocated: 10, used: packs.size - 1 } }) : fail(403, 10000, 'Authentication error');
  if (path === `${base}/order` && method === 'POST') {
    if (orderFails) return fail(403, 1450, 'Advanced Certificate Manager is not active for this zone');
    const pack: Pack = { id: `pack-${seq++}`, ...body, status: 'pending_validation', certificates: [],
      validation_records: [{ txt_name: '_acme-challenge.alpha.com', txt_value: 'token-1' }] };
    packs.set(pack.id, pack);
    return ok(pack);
  }
  const m = new RegExp(`^${base}/([^/]+)$`).exec(path);
  if (m) {
    const pack = packs.get(m[1]!);
    if (!pack) return fail(404, 1401, 'Certificate pack not found');
    if (method === 'GET') return ok(pack);
    if (method === 'PATCH') return ok(pack);
    if (method === 'DELETE') { packs.delete(pack.id); return ok({ id: pack.id }); }
  }
  return fail(404, 7003, `No route for ${method} ${path}`);
}
setCloudflareFetch(fakeCloudflare);

const owner = new Client();
const viewer = new Client();
const stranger = new Client();
const base = '/api/zones/zone-1/certificates';
const audit = (action: string) => dbModule.sqlite
  .query<{ status: string; summary: string }, [string]>('SELECT status, summary FROM audit_logs WHERE action = ? ORDER BY created_at')
  .all(action);
const cfWrites = () => calls.filter((c) => c.method !== 'GET' && c.path.includes('/ssl/certificate_packs'));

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

describe('edge certificates', () => {
  test('setup: owner, credential and a read-only user', async () => {
    expect((await owner.post('/api/auth/bootstrap', { email: 'cert-owner@example.com', password: 'owner-password-123' })).status).toBe(201);
    expect((await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN })).status).toBe(201);
    const user = await owner.post('/api/rbac/users', {
      email: 'cert-viewer@example.com', password: 'viewer-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'zone', scopeId: 'zone-1' }],
    });
    expect(user.status).toBe(201);
    expect((await viewer.post('/api/auth/login', { email: 'cert-viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
  });

  test('lists packs with the primary certificate and the last expiry', async () => {
    expect((await stranger.get(base)).status).toBe(401);
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body.zone).toMatchObject({ name: 'alpha.com' });
    expect(res.body.packs).toEqual([expect.objectContaining({
      id: 'pack-universal', type: 'universal', hosts: ['alpha.com', '*.alpha.com'], status: 'active', certificateAuthority: 'lets_encrypt',
      issuer: 'ECC CA', expiresOn: '2027-02-01T00:00:00Z', deletable: false,
    })]);
    expect(calls.filter((c) => c.path.endsWith('/ssl/certificate_packs')).at(-1)!.search).toContain('status=all');
    expect(res.body.quota).toEqual({ allocated: 10, used: 0 });
    // A token that cannot read the quota still gets the list.
    quotaReadable = false;
    const blind = await viewer.get(base);
    quotaReadable = true;
    expect(blind.status).toBe(200);
    expect(blind.body).toMatchObject({ quota: null, packs: [{ id: 'pack-universal' }] });
  });

  test('refuses orders from read-only users and orders that Cloudflare would reject', async () => {
    const before = cfWrites().length;
    expect((await viewer.post(`${base}/packs`, { hosts: ['alpha.com'] })).status).toBe(403);
    expect((await owner.post(`${base}/packs`, { hosts: [] })).status).toBe(400);
    expect((await owner.post(`${base}/packs`, { hosts: ['alpha.com', 'www.other.org'] })).status).toBe(400);
    expect((await owner.post(`${base}/packs`, { hosts: ['www.alpha.com'] })).status).toBe(400);
    expect((await owner.post(`${base}/packs`, { hosts: ['alpha.com'], certificateAuthority: 'lets_encrypt', validityDays: 365 })).status).toBe(400);
    expect((await owner.post(`${base}/packs`, { hosts: ['alpha.com'], surprise: true })).status).toBe(400);
    expect(cfWrites()).toHaveLength(before);
  });

  test('orders an advanced certificate and returns its validation records', async () => {
    const res = await owner.post(`${base}/packs`, { hosts: ['Alpha.com', '*.API.alpha.com', 'alpha.com'], validationMethod: 'txt' });
    expect(res.status).toBe(201);
    expect(res.body.pack).toMatchObject({
      type: 'advanced', status: 'pending_validation', hosts: ['alpha.com', '*.api.alpha.com'], deletable: true,
      validationRecords: [expect.objectContaining({ txtName: '_acme-challenge.alpha.com', txtValue: 'token-1' })],
    });
    expect(cfWrites().at(-1)).toMatchObject({
      method: 'POST', path: '/zones/zone-1/ssl/certificate_packs/order',
      body: { type: 'advanced', hosts: ['alpha.com', '*.api.alpha.com'], certificate_authority: 'google', validation_method: 'txt', validity_days: 90, cloudflare_branding: false },
    });
    expect(audit('certificate.order').at(-1)).toMatchObject({ status: 'ok' });

    orderFails = true;
    const refused = await owner.post(`${base}/packs`, { hosts: ['alpha.com'] });
    orderFails = false;
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.error).toContain('Advanced Certificate Manager');
    expect(audit('certificate.order').at(-1)).toMatchObject({ status: 'error' });
  });

  test('restarts validation of a pack', async () => {
    expect((await viewer.post(`${base}/packs/pack-1/revalidate`)).status).toBe(403);
    const res = await owner.post(`${base}/packs/pack-1/revalidate`);
    expect(res.status).toBe(200);
    expect(cfWrites().at(-1)).toMatchObject({ method: 'PATCH', path: '/zones/zone-1/ssl/certificate_packs/pack-1' });
    expect(audit('certificate.revalidate').at(-1)).toMatchObject({ status: 'ok' });
    // Cloudflare's own refusals come back as an upstream error, and are audited as failures.
    expect((await owner.post(`${base}/packs/missing/revalidate`)).body).toMatchObject({ cfStatus: 404 });
    expect(audit('certificate.revalidate').at(-1)).toMatchObject({ status: 'error' });
  });

  test('deletes an ordered pack only after confirmation, and never the Universal one', async () => {
    const before = cfWrites().length;
    expect((await viewer.del(`${base}/packs/pack-1?confirm=true`)).status).toBe(403);
    expect((await owner.del(`${base}/packs/pack-universal?confirm=true`)).status).toBe(400);
    const unconfirmed = await owner.del(`${base}/packs/pack-1`);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body).toMatchObject({ requiresConfirmation: true, hosts: ['alpha.com', '*.api.alpha.com'] });
    expect(cfWrites()).toHaveLength(before);

    expect((await owner.del(`${base}/packs/pack-1?confirm=true`)).status).toBe(200);
    expect(packs.has('pack-1')).toBe(false);
    expect(audit('certificate.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await owner.get(base)).body.packs).toHaveLength(1);
  });
});
