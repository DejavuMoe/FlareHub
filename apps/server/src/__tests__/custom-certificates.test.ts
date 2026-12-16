import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-customcert-'));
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
const { inspectCertificatePair } = await import('../lib/certificate-pem');
const { generateKeyPairSync } = await import('node:crypto');

// ---------------------------------------------------------------------------------------
// Fake Cloudflare: a Business zone with custom certificates, and a Free zone without
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-customcert-token-1234567890';
const calls: Array<{ method: string; path: string; body: any }> = [];
type Cert = { id: string; hosts: string[]; priority: number; status: string; expires_on: string; bundle_method: string; type?: string };
const certs = new Map<string, Cert>([
  ['c-2', { id: 'c-2', hosts: ['api.alpha.com'], priority: 2, status: 'active', expires_on: '2027-09-01T00:00:00Z', bundle_method: 'ubiquitous' }],
  ['c-1', { id: 'c-1', hosts: ['alpha.com', '*.alpha.com'], priority: 1, status: 'active', expires_on: '2027-08-01T00:00:00Z', bundle_method: 'optimal' }],
]);
let seq = 10;
let uploadFails = false;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result: unknown, extra: Record<string, unknown> = {}) => json({ success: true, errors: [], messages: [], result, ...extra });
const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);
const page = (r: unknown[]) => ok(r, { result_info: { page: 1, per_page: 50, total_pages: 1, count: r.length, total_count: r.length } });
const zoneOf = (id: string, name: string, plan: string, quota: number) => ({
  id, name, status: 'active', paused: false, type: 'full', account: { id: 'acc-A', name: 'Account A' },
  plan: { id: plan, legacy_id: plan, name: `${plan} plan` }, meta: { custom_certificate_quota: quota }, name_servers: [], created_on: '2026-01-01T00:00:00Z',
});
const zones = [zoneOf('zone-1', 'alpha.com', 'business', 5), zoneOf('zone-2', 'beta.org', 'free', 0)];

async function fakeCloudflare(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const path = url.pathname.replace(/^\/client\/v4/, '');
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
  calls.push({ method, path, body });
  if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`) return fail(401, 1000, 'Invalid API Token');
  if (path === '/user/tokens/verify') return ok({ id: 'tok', status: 'active' });
  if (path === '/accounts') return page([{ id: 'acc-A', name: 'Account A' }]);
  if (path === '/zones') return page(zones);
  const zone = /^\/zones\/([^/]+)$/.exec(path);
  if (zone) return ok(zones.find((z) => z.id === zone[1]));
  if (path === '/zones/zone-2/custom_certificates') return fail(403, 1410, 'Custom certificates require a Business plan');
  const base = '/zones/zone-1/custom_certificates';
  if (path === base && method === 'GET') return page([...certs.values()]);
  if (path === base && method === 'POST') {
    if (uploadFails) return fail(400, 1411, 'Quota exceeded');
    const cert: Cert = { id: `c-${seq++}`, hosts: ['alpha.com'], priority: 9, status: 'active', expires_on: '2028-01-01T00:00:00Z', bundle_method: body.bundle_method, type: body.type };
    certs.set(cert.id, cert);
    return ok(cert);
  }
  if (path === `${base}/prioritize` && method === 'PUT') {
    for (const entry of body.certificates) certs.get(entry.id)!.priority = entry.priority;
    return ok([...certs.values()]);
  }
  const m = new RegExp(`^${base}/([^/]+)$`).exec(path);
  if (m) {
    const cert = certs.get(m[1]!);
    if (!cert) return fail(404, 1101, 'Custom certificate not found');
    if (method === 'GET') return ok(cert);
    if (method === 'PATCH') {
      if (body.bundle_method) cert.bundle_method = body.bundle_method;
      if (!body.certificate) return ok(cert);
      // A modern certificate comes back under a new id.
      certs.delete(cert.id);
      const renewed = { ...cert, id: `c-${seq++}` };
      certs.set(renewed.id, renewed);
      return ok(renewed);
    }
    if (method === 'DELETE') { certs.delete(cert.id); return ok({ id: cert.id }); }
  }
  return fail(404, 7003, `No route for ${method} ${path}`);
}
setCloudflareFetch(fakeCloudflare);

const owner = new Client();
const viewer = new Client();
const base = '/api/zones/zone-1/custom-certificates';
const audit = (action: string) => dbModule.sqlite
  .query<{ status: string; summary: string }, [string]>('SELECT status, summary FROM audit_logs WHERE action = ? ORDER BY created_at')
  .all(action);
const cfWrites = () => calls.filter((c) => c.method !== 'GET' && c.path.includes('/custom_certificates'));
const pair = selfSignedCertificate(['alpha.com', '*.alpha.com']);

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

describe('certificate checks before upload', () => {
  const refusal = (run: () => unknown) => {
    try {
      run();
    } catch (err: any) {
      return { code: err.details?.code, field: err.details?.field };
    }
    return null;
  };

  test('a matching, current pair for the zone passes and reports what it covers', () => {
    const inspected = inspectCertificatePair(pair.certificate, pair.privateKey, { zoneName: 'Alpha.com' });
    expect(inspected.hosts).toEqual(['alpha.com', '*.alpha.com']);
    expect(inspected.issuer).toBe('alpha.com');
    expect(Date.parse(inspected.expiresOn)).toBeGreaterThan(Date.now());
  });

  test('each problem names its code and the field at fault', () => {
    const other = selfSignedCertificate(['alpha.com']);
    const expired = selfSignedCertificate(['alpha.com'], { notBefore: new Date('2020-01-01T00:00:00Z'), notAfter: new Date('2021-01-01T00:00:00Z') });
    const foreign = selfSignedCertificate(['other.org']);
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const encrypted = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'secret' }) as string;
    expect(refusal(() => inspectCertificatePair('not a certificate', pair.privateKey))).toEqual({ code: 'certificate_invalid', field: 'certificate' });
    expect(refusal(() => inspectCertificatePair(pair.certificate, 'not a key'))).toEqual({ code: 'private_key_invalid', field: 'privateKey' });
    expect(refusal(() => inspectCertificatePair(pair.certificate, encrypted))).toEqual({ code: 'private_key_encrypted', field: 'privateKey' });
    expect(refusal(() => inspectCertificatePair(pair.certificate, other.privateKey))).toEqual({ code: 'key_mismatch', field: 'privateKey' });
    expect(refusal(() => inspectCertificatePair(expired.certificate, expired.privateKey))).toEqual({ code: 'certificate_expired', field: 'certificate' });
    expect(refusal(() => inspectCertificatePair(foreign.certificate, foreign.privateKey, { zoneName: 'alpha.com' }))).toEqual({ code: 'certificate_foreign', field: 'certificate' });
    // Without a zone, any hostname will do (certificates presented to origins).
    expect(refusal(() => inspectCertificatePair(foreign.certificate, foreign.privateKey))).toBeNull();
  });

  test('a bundle is read by its leaf, the first certificate', () => {
    const intermediate = selfSignedCertificate(['Demo Intermediate']);
    expect(inspectCertificatePair(pair.certificate + intermediate.certificate, pair.privateKey, { zoneName: 'alpha.com' }).hosts)
      .toEqual(['alpha.com', '*.alpha.com']);
  });
});

describe('custom certificates', () => {
  test('setup: owner, credential and a read-only user', async () => {
    expect((await owner.post('/api/auth/bootstrap', { email: 'cc-owner@example.com', password: 'owner-password-123' })).status).toBe(201);
    expect((await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN })).status).toBe(201);
    const user = await owner.post('/api/rbac/users', {
      email: 'cc-viewer@example.com', password: 'viewer-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'zone', scopeId: 'zone-1' }],
    });
    expect(user.status).toBe(201);
    expect((await viewer.post('/api/auth/login', { email: 'cc-viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
  });

  test('lists in the order Cloudflare uses them, with the allowance', async () => {
    const res = await viewer.get(base);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: true, quota: 5, keyless: [] });
    expect(res.body.certificates.map((cert: any) => [cert.id, cert.priority])).toEqual([['c-1', 1], ['c-2', 2]]);
    expect(res.body.certificates[0]).toMatchObject({ hosts: ['alpha.com', '*.alpha.com'], bundleMethod: 'optimal', expiresOn: '2027-08-01T00:00:00Z' });
    // Keyless SSL is Enterprise only: a Business zone is not asked.
    expect(calls.some((c) => c.path.endsWith('/keyless_certificates'))).toBe(false);
  });

  test('a zone on a plan without custom certificates reads as unavailable, not as an error', async () => {
    const res = await owner.get('/api/zones/zone-2/custom-certificates');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ available: false, quota: 0, certificates: [] });
  });

  test('uploads only pairs that pass the checks, and never passes the key anywhere but Cloudflare', async () => {
    const before = cfWrites().length;
    expect((await viewer.post(base, pair)).status).toBe(403);
    const mismatch = await owner.post(base, { certificate: pair.certificate, privateKey: selfSignedCertificate(['alpha.com']).privateKey });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body).toMatchObject({ code: 'key_mismatch', field: 'privateKey' });
    const foreign = selfSignedCertificate(['other.org']);
    expect((await owner.post(base, foreign)).body).toMatchObject({ code: 'certificate_foreign' });
    expect((await owner.post(base, { ...pair, surprise: true })).status).toBe(400);
    expect(cfWrites()).toHaveLength(before);

    const res = await owner.post(base, { ...pair, bundleMethod: 'force' });
    expect(res.status).toBe(201);
    expect(JSON.stringify(res.body)).not.toContain('PRIVATE KEY');
    expect(cfWrites().at(-1)).toMatchObject({
      method: 'POST', path: '/zones/zone-1/custom_certificates',
      body: { certificate: pair.certificate.trim(), private_key: pair.privateKey.trim(), bundle_method: 'force', type: 'sni_custom' },
    });
    const row = audit('custom_certificate.upload').at(-1)!;
    expect(row.status).toBe('ok');
    expect(row.summary).toContain('alpha.com, *.alpha.com');
    expect(row.summary).not.toContain('PRIVATE');

    uploadFails = true;
    expect((await owner.post(base, pair)).status).toBeGreaterThanOrEqual(400);
    uploadFails = false;
    expect(audit('custom_certificate.upload').at(-1)).toMatchObject({ status: 'error' });
  });

  test('re-prioritizes with 1 for the certificate used first', async () => {
    expect((await viewer.put(`${base}/priority`, { order: ['c-2', 'c-1'] })).status).toBe(403);
    expect((await owner.put(`${base}/priority`, { order: ['c-2', 'c-2'] })).status).toBe(400);
    const res = await owner.put(`${base}/priority`, { order: ['c-2', 'c-1'] });
    expect(res.status).toBe(200);
    expect(cfWrites().at(-1)!.body).toEqual({ certificates: [{ id: 'c-2', priority: 1 }, { id: 'c-1', priority: 2 }] });
    expect(res.body.certificates.slice(0, 2).map((cert: any) => cert.id)).toEqual(['c-2', 'c-1']);
    expect(audit('custom_certificate.prioritize')).toHaveLength(1);
  });

  test('replaces a certificate with a new pair, or only its bundle method', async () => {
    expect((await owner.patch(`${base}/c-1`, { certificate: pair.certificate })).status).toBe(400);
    expect((await owner.patch(`${base}/c-1`, {})).status).toBe(400);
    const bundle = await owner.patch(`${base}/c-1`, { bundleMethod: 'ubiquitous' });
    expect(bundle.status).toBe(200);
    expect(cfWrites().at(-1)!.body).toEqual({ bundle_method: 'ubiquitous' });

    const renewed = selfSignedCertificate(['alpha.com', '*.alpha.com']);
    const res = await owner.patch(`${base}/c-1`, renewed);
    expect(res.status).toBe(200);
    expect(res.body.certificate.id).not.toBe('c-1');
    expect(cfWrites().at(-1)!.body).toMatchObject({ certificate: renewed.certificate.trim(), private_key: renewed.privateKey.trim() });
    expect(audit('custom_certificate.replace').at(-1)).toMatchObject({ status: 'ok' });
  });

  test('deletes only after confirmation', async () => {
    const before = cfWrites().length;
    expect((await viewer.del(`${base}/c-2?confirm=true`)).status).toBe(403);
    const unconfirmed = await owner.del(`${base}/c-2`);
    expect(unconfirmed.status).toBe(409);
    expect(unconfirmed.body).toMatchObject({ requiresConfirmation: true, hosts: ['api.alpha.com'] });
    expect(cfWrites()).toHaveLength(before);
    expect((await owner.del(`${base}/c-2?confirm=true`)).status).toBe(200);
    expect(certs.has('c-2')).toBe(false);
    expect(audit('custom_certificate.delete').at(-1)).toMatchObject({ status: 'ok' });
  });
});
