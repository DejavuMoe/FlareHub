import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-mtls-'));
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
// Fake Cloudflare: one zone with mTLS client certificates and two hostnames that ask for them
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-mtls-token-1234567890abcdef';
const calls: Array<{ method: string; path: string; query: string; body: any }> = [];
type Cert = { id: string; common_name: string; status: string; certificate: string; expires_on: string; validity_days?: number };
const certs: Cert[] = [
  { id: 'm-1', common_name: 'terminal-01', status: 'active', certificate: 'PEM-1', expires_on: '2027-06-01T00:00:00Z' },
  { id: 'm-2', common_name: 'old-laptop', status: 'revoked', certificate: 'PEM-2', expires_on: '2030-01-01T00:00:00Z' },
];
let hostnames: string[] | null = ['api.alpha.com'];
let seq = 3;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result: unknown, extra: Record<string, unknown> = {}) => json({ success: true, errors: [], messages: [], result, ...extra });
const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);
const page = (r: unknown[]) => ok(r, { result_info: { page: 1, per_page: 50, total_pages: 1, count: r.length, total_count: r.length } });
const zone = {
  id: 'zone-1', name: 'alpha.com', status: 'active', paused: false, type: 'full', account: { id: 'acc-A', name: 'Account A' },
  plan: { id: 'pro', legacy_id: 'pro', name: 'Pro' }, name_servers: [], created_on: '2026-01-01T00:00:00Z',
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
  const base = '/zones/zone-1/client_certificates';
  if (path === base && method === 'GET') {
    const status = url.searchParams.get('status') ?? 'all';
    return page(certs.filter((cert) => status === 'all' || cert.status === status));
  }
  if (path === base && method === 'POST') {
    const cert = { id: `m-${seq++}`, common_name: 'issued', status: 'active', certificate: 'PEM-NEW', expires_on: '2028-01-01T00:00:00Z', validity_days: body.validity_days };
    certs.push(cert);
    return ok(cert);
  }
  const one = new RegExp(`^${base}/([^/]+)$`).exec(path);
  if (one) {
    const cert = certs.find((item) => item.id === one[1]);
    if (!cert) return fail(404, 1440, 'Client certificate not found');
    if (method === 'GET') return ok(cert);
    if (method === 'DELETE') { cert.status = 'pending_revocation'; return ok(cert); }
    if (method === 'PATCH') { cert.status = 'active'; return ok(cert); }
  }
  if (path === '/zones/zone-1/certificate_authorities/hostname_associations') {
    if (method === 'PUT') hostnames = body.hostnames.length ? body.hostnames : null;
    return ok({ hostnames });
  }
  return fail(404, 7003, `No route for ${method} ${path}`);
}
setCloudflareFetch(fakeCloudflare);

const owner = new Client();
const viewer = new Client();
const base = '/api/zones/zone-1/client-certificates';
const audit = (action: string) => dbModule.sqlite
  .query<{ status: string; summary: string }, [string]>('SELECT status, summary FROM audit_logs WHERE action = ? ORDER BY created_at')
  .all(action);
const writes = () => calls.filter((c) => c.method !== 'GET');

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

describe('mTLS client certificates', () => {
  test('setup: owner, credential and a read-only user', async () => {
    expect((await owner.post('/api/auth/bootstrap', { email: 'mtls-owner@example.com', password: 'owner-password-123' })).status).toBe(201);
    expect((await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN })).status).toBe(201);
    const user = await owner.post('/api/rbac/users', {
      email: 'mtls-viewer@example.com', password: 'viewer-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'zone', scopeId: 'zone-1' }],
    });
    expect(user.status).toBe(201);
    expect((await viewer.post('/api/auth/login', { email: 'mtls-viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
  });

  test('lists certificates of every status by default, and filters on request', async () => {
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body.hostnames).toEqual(['api.alpha.com']);
    expect(res.body.certificates.map((cert: any) => [cert.commonName, cert.status])).toEqual([['terminal-01', 'active'], ['old-laptop', 'revoked']]);
    expect(res.body.certificates[0].pem).toBe('PEM-1');
    expect(calls.find((c) => c.path.endsWith('/client_certificates'))?.query).toContain('status=all');
    expect((await viewer.get(`${base}?status=revoked`)).body.certificates.map((cert: any) => cert.id)).toEqual(['m-2']);
    // Anything else falls back to every status.
    expect((await viewer.get(`${base}?status=bogus`)).body.certificates).toHaveLength(2);
  });

  test('issues with a key made here (returned once) or with the caller\'s own CSR', async () => {
    const before = writes().length;
    expect((await viewer.post(base, { commonName: 'device-7', validityDays: 365 })).status).toBe(403);
    expect((await owner.post(base, { commonName: 'device-7', validityDays: 0 })).status).toBe(400);
    expect((await owner.post(base, { commonName: 'device-7', validityDays: 5476 })).status).toBe(400);
    expect((await owner.post(base, { commonName: 'device-7', csr: '-----BEGIN CERTIFICATE REQUEST-----', validityDays: 365 })).status).toBe(400);
    expect((await owner.post(base, { csr: 'not a csr', validityDays: 365 })).status).toBe(400);
    expect(writes()).toHaveLength(before);

    const res = await owner.request('POST', base, { commonName: 'device-7', keyType: 'ecc', validityDays: 730 });
    expect(res.status).toBe(201);
    expect(res.body.privateKey).toContain('BEGIN PRIVATE KEY');
    expect(res.body.certificate).toMatchObject({ commonName: 'issued', status: 'active', pem: 'PEM-NEW' });
    const sent = writes().at(-1)!;
    expect(sent.body.validity_days).toBe(730);
    expect(sent.body.csr).toContain('BEGIN CERTIFICATE REQUEST');
    // The common name is in the CSR, the key is not anywhere but in the response.
    expect(Buffer.from(sent.body.csr.replace(/-----[^-]+-----|\s/g, ''), 'base64').toString('latin1')).toContain('device-7');
    expect(JSON.stringify(sent.body)).not.toContain('PRIVATE KEY');
    const row = audit('client_certificate.create').at(-1)!;
    expect(row.summary).toContain('device-7');
    expect(row.summary).not.toContain('PRIVATE');

    const own = await owner.post(base, { csr: '-----BEGIN CERTIFICATE REQUEST-----\nMIIB\n-----END CERTIFICATE REQUEST-----', validityDays: 90 });
    expect(own.status).toBe(201);
    expect(own.body.privateKey).toBeNull();
  });

  test('revokes after confirmation, and can undo a revocation still in progress', async () => {
    const before = writes().length;
    expect((await viewer.del(`${base}/m-1?confirm=true`)).status).toBe(403);
    const unconfirmed = await owner.del(`${base}/m-1`);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body).toMatchObject({ requiresConfirmation: true, commonName: 'terminal-01' });
    expect(writes()).toHaveLength(before);
    expect((await owner.del(`${base}/m-1?confirm=true`)).body.certificate.status).toBe('pending_revocation');
    expect((await viewer.post(`${base}/m-1/reactivate`, {})).status).toBe(403);
    expect((await owner.post(`${base}/m-1/reactivate`, {})).body.certificate.status).toBe('active');
    expect(writes().at(-1)).toMatchObject({ method: 'PATCH', body: { reactivate: true } });
    expect(audit('client_certificate.revoke')[0]!.summary).toContain('terminal-01');
  });

  test('hostnames: only the zone\'s, and taking one away needs confirmation', async () => {
    const put = (list: string[], confirm = false) => owner.put(`${base}/hostnames${confirm ? '?confirm=true' : ''}`, { hostnames: list });
    expect((await viewer.put(`${base}/hostnames`, { hostnames: ['api.alpha.com', 'www.alpha.com'] })).status).toBe(403);
    expect((await put(['api.alpha.com', 'www.beta.org'])).body).toMatchObject({ code: 'hostname_foreign', hostnames: ['www.beta.org'] });
    expect((await put(['api.alpha.com', 'api.alpha.com'])).status).toBe(400);

    const added = await put(['api.alpha.com', 'WWW.alpha.com']);
    expect(added.body).toEqual({ hostnames: ['api.alpha.com', 'www.alpha.com'] });
    expect(audit('client_certificate.hostnames').at(-1)!.summary).toBe('mTLS hostnames: added www.alpha.com');

    const removing = await put(['www.alpha.com']);
    expect(removing.status).toBe(409);
    expect(removing.body).toMatchObject({ requiresConfirmation: true, removed: ['api.alpha.com'] });
    expect(hostnames).toEqual(['api.alpha.com', 'www.alpha.com']);
    expect((await put([], true)).body).toEqual({ hostnames: [] });
    expect(hostnames).toBeNull();
  });
});
