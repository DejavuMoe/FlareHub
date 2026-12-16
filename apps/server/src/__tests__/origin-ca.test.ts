import { afterAll, describe, expect, test } from 'bun:test';
import { createPrivateKey, createPublicKey, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-originca-'));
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
// Fake Cloudflare: Origin CA certificates of two zones in one account
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-originca-token-1234567890';
const calls: Array<{ method: string; path: string; body: any; search: string }> = [];
type Cert = { id: string; hostnames: string[]; request_type: string; requested_validity: number; expires_on: string; certificate: string };
const certs = new Map<string, Cert>([
  ['cert-alpha', { id: 'cert-alpha', hostnames: ['alpha.com', '*.alpha.com'], request_type: 'origin-rsa', requested_validity: 5475, expires_on: '2040-01-02 03:04:05 +0000 UTC', certificate: 'PEM-ALPHA' }],
  ['cert-beta', { id: 'cert-beta', hostnames: ['beta.org'], request_type: 'origin-ecc', requested_validity: 365, expires_on: '2027-06-01 00:00:00 +0000 UTC', certificate: 'PEM-BETA' }],
]);
let seq = 1;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result: unknown, extra: Record<string, unknown> = {}) => json({ success: true, errors: [], messages: [], result, ...extra });
const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);
const page = (r: unknown[]) => ok(r, { result_info: { page: 1, per_page: 50, total_pages: 1, count: r.length, total_count: r.length } });
const zoneOf = (id: string, name: string) => ({
  id, name, status: 'active', paused: false, type: 'full', account: { id: 'acc-A', name: 'Account A' },
  plan: { id: 'free', legacy_id: 'free', name: 'Free Website' }, name_servers: [], created_on: '2026-01-01T00:00:00Z',
});
const zones = [zoneOf('zone-1', 'alpha.com'), zoneOf('zone-2', 'beta.org')];

async function fakeCloudflare(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const path = url.pathname.replace(/^\/client\/v4/, '');
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  calls.push({ method, path, body, search: url.search });
  if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`) return fail(401, 1000, 'Invalid API Token');
  if (path === '/user/tokens/verify') return ok({ id: 'tok', status: 'active' });
  if (path === '/accounts') return page([{ id: 'acc-A', name: 'Account A' }]);
  if (path === '/zones') return page(zones);
  const zone = /^\/zones\/([^/]+)$/.exec(path);
  if (zone) return ok(zones.find((z) => z.id === zone[1]));
  if (path === '/certificates' && method === 'GET') {
    const name = zones.find((z) => z.id === url.searchParams.get('zone_id'))?.name;
    if (!name) return fail(400, 1010, 'zone_id is required');
    return page([...certs.values()].filter((c) => c.hostnames.some((h) => h.replace(/^\*\./, '').endsWith(name))));
  }
  if (path === '/certificates' && method === 'POST') {
    if (body.hostnames.includes('refused.alpha.com')) return fail(400, 1009, 'Hostname is not allowed');
    const cert: Cert = { id: `cert-${seq++}`, hostnames: body.hostnames, request_type: body.request_type, requested_validity: body.requested_validity,
      expires_on: '2041-01-01 00:00:00 +0000 UTC', certificate: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n' };
    certs.set(cert.id, cert);
    return ok({ ...cert, csr: body.csr });
  }
  const m = /^\/certificates\/([^/]+)$/.exec(path);
  if (m) {
    const cert = certs.get(m[1]!);
    if (!cert) return fail(404, 1101, 'Certificate not found');
    if (method === 'GET') return ok(cert);
    if (method === 'DELETE') { certs.delete(cert.id); return ok({ id: cert.id }); }
  }
  return fail(404, 7003, `No route for ${method} ${path}`);
}
setCloudflareFetch(fakeCloudflare);

const owner = new Client();
const viewer = new Client();
const stranger = new Client();
const base = '/api/zones/zone-1/origin-certificates';
const audit = (action: string) => dbModule.sqlite
  .query<{ status: string; summary: string }, [string]>('SELECT status, summary FROM audit_logs WHERE action = ? ORDER BY created_at')
  .all(action);
const cfWrites = () => calls.filter((c) => c.method !== 'GET' && c.path.startsWith('/certificates'));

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

describe('Origin CA certificates', () => {
  test('setup: owner, credential and a read-only user', async () => {
    expect((await owner.post('/api/auth/bootstrap', { email: 'oca-owner@example.com', password: 'owner-password-123' })).status).toBe(201);
    expect((await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN })).status).toBe(201);
    const user = await owner.post('/api/rbac/users', {
      email: 'oca-viewer@example.com', password: 'viewer-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'zone', scopeId: 'zone-1' }],
    });
    expect(user.status).toBe(201);
    expect((await viewer.post('/api/auth/login', { email: 'oca-viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
  });

  test('lists the certificates of the zone with ISO expiry and never the certificate body', async () => {
    expect((await stranger.get(base)).status).toBe(401);
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body.certificates).toEqual([
      { id: 'cert-alpha', hostnames: ['alpha.com', '*.alpha.com'], expiresOn: '2040-01-02T03:04:05.000Z', keyType: 'rsa', validityDays: 5475 },
    ]);
    expect(calls.at(-1)!.search).toContain('zone_id=zone-1');
  });

  test('issues a certificate with a key pair made here, and returns the key once', async () => {
    const before = cfWrites().length;
    expect((await viewer.post(base, { hostnames: ['alpha.com'] })).status).toBe(403);
    expect((await owner.post(base, { hostnames: [] })).status).toBe(400);
    expect((await owner.post(base, { hostnames: ['alpha.com', 'beta.org'] })).status).toBe(400);
    expect((await owner.post(base, { hostnames: ['alpha.com'], validityDays: 100 })).status).toBe(400);
    expect(cfWrites()).toHaveLength(before);

    const res = await owner.post(base, { hostnames: ['*.Alpha.com', 'alpha.com'], keyType: 'ecc', validityDays: 365 });
    expect(res.status).toBe(201);
    expect(res.body.certificate).toMatchObject({ hostnames: ['*.alpha.com', 'alpha.com'], keyType: 'ecc', validityDays: 365, expiresOn: '2041-01-01T00:00:00.000Z' });
    expect(res.body.pem).toContain('BEGIN CERTIFICATE');
    expect(res.body.privateKey).toMatch(/^-----BEGIN PRIVATE KEY-----\n[\s\S]+-----END PRIVATE KEY-----\n$/);
    const sent = cfWrites().at(-1)!.body;
    expect(sent).toMatchObject({ hostnames: ['*.alpha.com', 'alpha.com'], request_type: 'origin-ecc', requested_validity: 365 });
    expect(sent.csr).toMatch(/^-----BEGIN CERTIFICATE REQUEST-----/);
    // The key goes to the caller and nowhere else: not upstream, not into the audit log.
    expect(JSON.stringify(sent)).not.toContain('PRIVATE KEY');
    const row = audit('origin_certificate.create').at(-1)!;
    expect(row).toMatchObject({ status: 'ok' });
    expect(row.summary).not.toContain('PRIVATE');

    const rsa = await owner.post(base, { hostnames: ['api.alpha.com'] });
    expect(rsa.status).toBe(201);
    expect(cfWrites().at(-1)!.body).toMatchObject({ request_type: 'origin-rsa', requested_validity: 5475 });

    expect((await owner.post(base, { hostnames: ['refused.alpha.com'] })).status).toBeGreaterThanOrEqual(400);
    expect(audit('origin_certificate.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('the generated request is signed by the generated key', async () => {
    const { generateKeyAndCsr } = await import('../lib/csr');
    for (const type of ['ecc', 'rsa'] as const) {
      const { csr, privateKey } = await generateKeyAndCsr('alpha.com', type);
      const der = Buffer.from(csr.replace(/-----[^-]+-----|\s/g, ''), 'base64');
      // Reads one DER element at `at`: where its content starts and where the element ends.
      const element = (at: number) => {
        const long = der[at + 1]! & 0x80;
        const header = long ? 2 + (der[at + 1]! & 0x7f) : 2;
        const length = long ? der.readUIntBE(at + 2, der[at + 1]! & 0x7f) : der[at + 1]!;
        return { start: at + header, end: at + header + length };
      };
      const request = element(0);
      expect(request.end).toBe(der.length);
      const info = element(request.start);
      const algorithm = element(info.end);
      const bits = element(algorithm.end);
      expect(bits.end).toBe(der.length);
      const signed = der.subarray(request.start, info.end);
      expect(signed.includes(Buffer.from('alpha.com'))).toBe(true);
      const key = createPrivateKey(privateKey);
      // The request's own signature (after the unused-bits byte) verifies against the key it carries.
      expect(verify('sha256', signed, createPublicKey(key), der.subarray(bits.start + 1, bits.end))).toBe(true);
      // The public key inside the request is the one that belongs to the private key.
      expect(der.includes(createPublicKey(key).export({ type: 'spki', format: 'der' }))).toBe(true);
    }
  });

  test('revokes only after confirmation and only certificates of this zone', async () => {
    const before = cfWrites().length;
    expect((await viewer.del(`${base}/cert-alpha?confirm=true`)).status).toBe(403);
    expect((await owner.del(`${base}/cert-beta?confirm=true`)).status).toBe(404);
    const unconfirmed = await owner.del(`${base}/cert-alpha`);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body).toMatchObject({ requiresConfirmation: true, hostnames: ['alpha.com', '*.alpha.com'] });
    expect(cfWrites()).toHaveLength(before);

    expect((await owner.del(`${base}/cert-alpha?confirm=true`)).status).toBe(200);
    expect(certs.has('cert-alpha')).toBe(false);
    expect(certs.has('cert-beta')).toBe(true);
    expect(audit('origin_certificate.revoke').at(-1)).toMatchObject({ status: 'ok' });
  });
});
