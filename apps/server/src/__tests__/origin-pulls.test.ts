import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-aop-'));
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

const { selfSignedCertificate } = await import('../demo/self-signed');

// ---------------------------------------------------------------------------------------
// Fake Cloudflare: one zone with zone-level and per-hostname origin pull certificates
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-aop-token-1234567890abcdef';
const KEY = '-----BEGIN PRIVATE KEY-----\nSTORED-KEY\n-----END PRIVATE KEY-----';
const calls: Array<{ method: string; path: string; query: string; body: any }> = [];
let zoneLevel = true;
const zoneCerts = [{ id: 'zc-1', issuer: 'Own CA', serial_number: '01', status: 'active', expires_on: '2027-06-01T00:00:00Z', certificate: 'PEM', private_key: KEY }];
const hostCerts = [
  { id: 'hc-1', issuer: 'Own CA', status: 'active', expires_on: '2027-06-01T00:00:00Z', certificate: 'PEM', private_key: KEY },
  { id: 'hc-2', issuer: 'Own CA', status: 'active', expires_on: '2027-07-01T00:00:00Z', certificate: 'PEM', private_key: KEY },
];
type Association = { hostname: string; cert_id: string; enabled: boolean | null; status: string };
let associations: Association[] = [
  { hostname: 'api.alpha.com', cert_id: 'hc-1', enabled: true, status: 'active' },
  { hostname: 'old.alpha.com', cert_id: 'hc-1', enabled: null, status: 'deleted' },
];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result: unknown, extra: Record<string, unknown> = {}) => json({ success: true, errors: [], messages: [], result, ...extra });
const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);
const page = (r: unknown[]) => ok(r, { result_info: { page: 1, per_page: 50, total_pages: 1, count: r.length, total_count: r.length } });
const zone = {
  id: 'zone-1', name: 'alpha.com', status: 'active', paused: false, type: 'full', account: { id: 'acc-A', name: 'Account A' },
  plan: { id: 'free', legacy_id: 'free', name: 'Free' }, name_servers: [], created_on: '2026-01-01T00:00:00Z',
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
  if (path === '/zones/zone-1/settings/tls_client_auth') return ok({ id: 'tls_client_auth', value: 'on' });
  const base = '/zones/zone-1/origin_tls_client_auth';
  if (path === `${base}/settings`) {
    if (method === 'PUT') zoneLevel = body.enabled;
    return ok({ enabled: zoneLevel });
  }
  if (path === base && method === 'GET') return page(zoneCerts);
  if (path === base && method === 'POST') return ok({ id: 'zc-2', issuer: 'alpha.com', status: 'pending_deployment', certificate: body.certificate, private_key: body.private_key });
  if (path === `${base}/zc-1` && method === 'DELETE') return ok({ id: 'zc-1', status: 'pending_deletion' });
  if (path === `${base}/hostnames/certificates` && method === 'GET') return page(hostCerts);
  if (path === `${base}/hostnames/certificates` && method === 'POST') return ok({ id: 'hc-3', issuer: 'alpha.com', status: 'pending_deployment', private_key: body.private_key });
  const hostCert = new RegExp(`^${base}/hostnames/certificates/([^/]+)$`).exec(path);
  if (hostCert && method === 'DELETE') return ok({ id: hostCert[1], status: 'pending_deletion' });
  if (path === `${base}/hostnames` && method === 'GET') {
    const status = url.searchParams.get('status') ?? 'active';
    return page(associations.filter((a) => status === 'all' || a.status === status).map((a) => ({ ...a, private_key: KEY })));
  }
  if (path === `${base}/hostnames` && method === 'PUT') {
    for (const entry of body.config) {
      associations = associations.filter((a) => a.hostname !== entry.hostname);
      if (entry.enabled !== null) associations.push({ hostname: entry.hostname, cert_id: entry.cert_id, enabled: entry.enabled, status: 'active' });
    }
    return ok(body.config.map((entry: any) => ({ ...entry, status: 'pending_deployment', private_key: KEY })));
  }
  return fail(404, 7003, `No route for ${method} ${path}`);
}
setCloudflareFetch(fakeCloudflare);

const owner = new Client();
const viewer = new Client();
const base = '/api/zones/zone-1/origin-pulls';
const audit = (action: string) => dbModule.sqlite
  .query<{ status: string; summary: string }, [string]>('SELECT status, summary FROM audit_logs WHERE action = ? ORDER BY created_at')
  .all(action);
const writes = () => calls.filter((c) => c.method !== 'GET' && c.path.includes('/origin_tls_client_auth'));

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

describe('authenticated origin pulls with own certificates', () => {
  test('setup: owner, credential and a read-only user', async () => {
    expect((await owner.post('/api/auth/bootstrap', { email: 'aop-owner@example.com', password: 'owner-password-123' })).status).toBe(201);
    expect((await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN })).status).toBe(201);
    const user = await owner.post('/api/rbac/users', {
      email: 'aop-viewer@example.com', password: 'viewer-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'zone', scopeId: 'zone-1' }],
    });
    expect(user.status).toBe(201);
    expect((await viewer.post('/api/auth/login', { email: 'aop-viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
  });

  test('reads every layer without ever passing key material on', async () => {
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ global: 'on', zoneLevel: { enabled: true } });
    expect(res.body.zoneCertificates).toEqual([expect.objectContaining({ id: 'zc-1', issuer: 'Own CA', serialNumber: '01', status: 'active' })]);
    expect(res.body.hostnameCertificates.map((cert: any) => cert.id)).toEqual(['hc-1', 'hc-2']);
    // Deleted associations are dropped; Cloudflare had to be asked for every status to see pending ones.
    expect(res.body.associations).toEqual([expect.objectContaining({ hostname: 'api.alpha.com', certificateId: 'hc-1', enabled: true })]);
    expect(calls.find((c) => c.path.endsWith('/origin_tls_client_auth/hostnames'))?.query).toContain('status=all');
    expect(JSON.stringify(res.body)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(res.body)).not.toContain('PEM');
  });

  test('switching zone-level origin pulls off needs confirmation', async () => {
    expect((await viewer.put(`${base}/zone-level`, { enabled: false })).status).toBe(403);
    const before = writes().length;
    const unconfirmed = await owner.put(`${base}/zone-level`, { enabled: false });
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body.requiresConfirmation).toBe(true);
    expect(writes()).toHaveLength(before);
    expect((await owner.put(`${base}/zone-level?confirm=true`, { enabled: false })).body).toEqual({ zoneLevel: { enabled: false } });
    expect(zoneLevel).toBe(false);
    // Switching on carries no risk.
    expect((await owner.put(`${base}/zone-level`, { enabled: true })).status).toBe(200);
    expect(audit('origin_pulls.zone_level').map((row) => row.summary)).toEqual([
      'Disabled zone-level Authenticated Origin Pulls', 'Enabled zone-level Authenticated Origin Pulls',
    ]);
  });

  test('uploads checked pairs for the zone level and for hostnames; any hostname on the certificate will do', async () => {
    const pair = selfSignedCertificate(['origin-client.internal']);
    const before = writes().length;
    expect((await viewer.post(`${base}/zone-certificates`, pair)).status).toBe(403);
    const mismatch = await owner.post(`${base}/zone-certificates`, { certificate: pair.certificate, privateKey: selfSignedCertificate(['x.internal']).privateKey });
    expect(mismatch.body).toMatchObject({ code: 'key_mismatch', field: 'privateKey' });
    const expired = selfSignedCertificate(['x.internal'], { notBefore: new Date('2020-01-01T00:00:00Z'), notAfter: new Date('2021-01-01T00:00:00Z') });
    expect((await owner.post(`${base}/hostname-certificates`, expired)).body).toMatchObject({ code: 'certificate_expired' });
    expect(writes()).toHaveLength(before);

    const zoneCert = await owner.post(`${base}/zone-certificates`, pair);
    expect(zoneCert.status).toBe(201);
    expect(zoneCert.body.certificate).toMatchObject({ id: 'zc-2', status: 'pending_deployment' });
    expect(writes().at(-1)).toMatchObject({ method: 'POST', body: { certificate: pair.certificate.trim(), private_key: pair.privateKey.trim() } });
    const hostCert = await owner.post(`${base}/hostname-certificates`, pair);
    expect(hostCert.status).toBe(201);
    expect(JSON.stringify([zoneCert.body, hostCert.body])).not.toContain('PRIVATE KEY');
    expect(audit('origin_pulls.zone_certificate.upload')).toHaveLength(1);
    expect(audit('origin_pulls.hostname_certificate.upload')[0]!.summary).not.toContain('PRIVATE');
  });

  test('associates hostnames of the zone only, and asks before a hostname stops presenting its certificate', async () => {
    const put = (body: unknown, confirm = false) => owner.put(`${base}/hostnames${confirm ? '?confirm=true' : ''}`, body);
    expect((await viewer.put(`${base}/hostnames`, { config: [{ hostname: 'www.alpha.com', certificateId: 'hc-2', enabled: true }] })).status).toBe(403);
    expect((await put({ config: [{ hostname: 'www.beta.org', certificateId: 'hc-2', enabled: true }] })).body).toMatchObject({ code: 'hostname_foreign' });
    expect((await put({ config: [{ hostname: '*.alpha.com', certificateId: 'hc-2', enabled: true }] })).body).toMatchObject({ code: 'hostname_wildcard' });
    expect((await put({ config: [{ hostname: 'a.alpha.com', certificateId: 'hc-2', enabled: true }, { hostname: 'a.alpha.com', certificateId: 'hc-1', enabled: true }] })).status).toBe(400);

    const added = await put({ config: [{ hostname: 'WWW.alpha.com', certificateId: 'hc-2', enabled: true }] });
    expect(added.status).toBe(200);
    expect(writes().at(-1)!.body).toEqual({ config: [{ hostname: 'www.alpha.com', cert_id: 'hc-2', enabled: true }] });
    expect(JSON.stringify(added.body)).not.toContain('PRIVATE KEY');

    const off = { config: [{ hostname: 'www.alpha.com', certificateId: 'hc-2', enabled: false }] };
    const unconfirmed = await put(off);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body).toMatchObject({ requiresConfirmation: true, hostnames: ['www.alpha.com'] });
    expect((await put(off, true)).status).toBe(200);
    expect((await put({ config: [{ hostname: 'www.alpha.com', certificateId: 'hc-2', enabled: null }] }, true)).status).toBe(200);
    expect(associations.some((a) => a.hostname === 'www.alpha.com')).toBe(false);
    expect(audit('origin_pulls.hostnames').map((row) => row.summary).at(-1)).toBe('Per-hostname origin pulls: www.alpha.com removed');
  });

  test('a certificate in use is not deleted; others only after confirmation', async () => {
    const inUse = await owner.del(`${base}/hostname-certificates/hc-1?confirm=true`);
    expect(inUse.status).toBe(409);
    expect(inUse.body).toMatchObject({ code: 'certificate_in_use', hostnames: ['api.alpha.com'] });
    expect((await owner.del(`${base}/hostname-certificates/hc-2`)).body.requiresConfirmation).toBe(true);
    expect((await viewer.del(`${base}/hostname-certificates/hc-2?confirm=true`)).status).toBe(403);
    expect((await owner.del(`${base}/hostname-certificates/hc-2?confirm=true`)).status).toBe(200);
    expect((await owner.del(`${base}/zone-certificates/zc-1`)).status).toBe(409);
    expect((await owner.del(`${base}/zone-certificates/zc-1?confirm=true`)).status).toBe(200);
    expect(writes().filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/zones/zone-1/origin_tls_client_auth/hostnames/certificates/hc-2', '/zones/zone-1/origin_tls_client_auth/zc-1',
    ]);
  });
});
