import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import { SecurityTxtSchema, releaseUntil, securityTxtBody, serializeHold, serializeSecurityTxt } from '../services/zone-protection';

// Zone Hold and security.txt against the demo's fake Cloudflare (`src/demo`): Northwind Trading's account token,
// its Enterprise apex zone and its Free scratch zone.
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-zone-protection-'));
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
const hold = (zoneId: string) => `/api/zones/${zoneId}/hold`;
const securityTxt = (zoneId: string) => `/api/zones/${zoneId}/security-txt`;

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
    calls.push(`${init?.method ?? 'GET'} ${new URL(input).pathname.replace(/^\/client\/v4/, '')}${new URL(input).search}`);
    return dispatch(input, init);
  });

  const password = 'test-password-protect-1';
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

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

describe('parsing and serializing', () => {
  test('a future hold_after is a release, whatever hold says', () => {
    const now = Date.parse('2026-12-16T00:00:00Z');
    expect(serializeHold({ hold: true, hold_after: '2026-01-01T00:00:00Z', include_subdomains: true }, now))
      .toEqual({ state: 'on', includeSubdomains: true, releasedUntil: null });
    expect(serializeHold({ hold: false, hold_after: '2026-12-17T00:00:00Z' }, now))
      .toEqual({ state: 'released', includeSubdomains: false, releasedUntil: '2026-12-17T00:00:00.000Z' });
    expect(serializeHold({ hold: true, hold_after: '2026-12-17T00:00:00+00:00' }, now).state).toBe('released');
    expect(serializeHold({ hold: false, hold_after: null }, now).state).toBe('off');
    expect(serializeHold(null, now).state).toBe('off');
  });

  test('a release lasts between a minute and 30 days', () => {
    const now = Date.parse('2026-12-16T00:00:00Z');
    expect(releaseUntil('2026-12-16T06:00:00.123Z', now)).toBe('2026-12-16T06:00:00Z');
    expect(releaseUntil('2027-01-14T00:00:00Z', now)).toBe('2027-01-14T00:00:00Z');
    for (const bad of ['2026-12-15T00:00:00Z', '2026-12-16T00:00:30Z', '2027-01-16T00:00:00Z', 'soon', '']) expect(releaseUntil(bad, now)).toBeNull();
  });

  test('security.txt fields are URIs of the right kind', () => {
    const valid = { contact: ['mailto:security@example.com', 'tel:+1-201-555-0123', 'https://example.com/report'], expires: inDays(100) };
    const parsed = SecurityTxtSchema.parse({ ...valid, encryption: ['openpgp4fpr:5f2de5521c63a801ab59ccb603d49de44b29100f'], preferredLanguages: 'en, zh-CN' });
    expect(parsed).toMatchObject({ enabled: true, policy: [], hiring: [], preferredLanguages: 'en, zh-CN' });
    expect(securityTxtBody(parsed)).toMatchObject({ preferred_languages: 'en, zh-CN', expires: expect.stringMatching(/:\d\dZ$/) });
    const rejects = [
      { ...valid, contact: [] },
      { ...valid, contact: ['security@example.com'] },
      { ...valid, contact: ['http://example.com/report'] },
      { ...valid, expires: inDays(-1) },
      { ...valid, expires: 'next year' },
      { ...valid, policy: ['mailto:policy@example.com'] },
      { ...valid, canonical: ['https://'] },
      { ...valid, preferredLanguages: 'English; Chinese' },
      { ...valid, unknown: true },
    ];
    for (const input of rejects) expect(SecurityTxtSchema.safeParse(input).success).toBe(false);
    // An expired file may be saved as long as it is not served.
    expect(SecurityTxtSchema.safeParse({ ...valid, expires: inDays(-1), enabled: false }).success).toBe(true);
  });

  test('a file without contact or expiry counts as none', () => {
    expect(serializeSecurityTxt({ enabled: false, contact: [], expires: null })).toBeNull();
    expect(serializeSecurityTxt(null)).toBeNull();
    expect(serializeSecurityTxt({ contact: ['mailto:a@example.com'], expires: '2027-01-01T00:00:00Z', policy: 'not a list' }))
      .toMatchObject({ enabled: false, policy: [], preferredLanguages: '' });
  });
});

describe('zone hold', () => {
  test('Enterprise zones start with a hold; other plans cannot add one', async () => {
    const shown = await viewer.request('GET', hold(enterprise.id));
    expect(shown.json).toEqual({ zone: { name: 'northwind.example', plan: 'enterprise' }, available: true,
      hold: { state: 'on', includeSubdomains: true, releasedUntil: null } });
    const freeHold = await viewer.request('GET', hold(free.id));
    expect(freeHold.json).toMatchObject({ available: false, hold: { state: 'off' } });
    const refused = await owner.request('POST', hold(free.id), { includeSubdomains: false });
    expect(refused).toEqual({ status: 400, json: { error: 'Zone holds are available on Enterprise plans' } });
    expect(calls.some((call) => call.startsWith(`POST /zones/${free.id}/hold`))).toBe(false);
  });

  test('needs zone:manage to change', async () => {
    expect((await viewer.request('DELETE', hold(enterprise.id))).status).toBe(403);
    expect((await operator.request('PATCH', hold(enterprise.id), { includeSubdomains: false })).status).toBe(403);
  });

  test('released, changed while released, resumed, removed and enabled again', async () => {
    const path = hold(enterprise.id);
    expect((await owner.request('DELETE', `${path}?until=${encodeURIComponent(inDays(40))}`)).status).toBe(400);
    const until = inDays(1);
    const released = await owner.request('DELETE', `${path}?until=${encodeURIComponent(until)}`);
    expect(released.json.hold).toEqual({ state: 'released', includeSubdomains: true, releasedUntil: new Date(Math.floor(Date.parse(until) / 1000) * 1000).toISOString() });

    // Changing the subdomains must not end the release.
    const narrowed = await owner.request('PATCH', path, { includeSubdomains: false });
    expect(narrowed.json.hold).toMatchObject({ state: 'released', includeSubdomains: false });

    const resumed = await owner.request('POST', path, { includeSubdomains: false });
    expect(resumed.json.hold).toEqual({ state: 'on', includeSubdomains: false, releasedUntil: null });
    expect(calls.filter((call) => call.startsWith(`POST /zones/${enterprise.id}/hold`))).toEqual([]);

    const removed = await owner.request('DELETE', path);
    expect(removed.json.hold.state).toBe('off');
    expect((await owner.request('PATCH', path, { includeSubdomains: true })).status).toBe(409);
    expect((await owner.request('DELETE', `${path}?until=${encodeURIComponent(until)}`)).status).toBe(409);

    const enabled = await owner.request('POST', path, { includeSubdomains: true });
    expect(enabled.json.hold).toEqual({ state: 'on', includeSubdomains: true, releasedUntil: null });
    expect(calls).toContain(`POST /zones/${enterprise.id}/hold?include_subdomains=true`);

    expect(audits('zone.hold.release')[0]?.summary).toStartWith('Release the zone hold on northwind.example until ');
    expect(audits('zone.hold.update')[0]?.summary).toBe('Narrow the zone hold on northwind.example to exclude subdomains and custom hostnames');
    expect(audits('zone.hold.enable').map((row) => row.summary)).toEqual([
      expect.stringMatching(/^Resume the zone hold on northwind\.example \(released until .+\)$/),
      'Enable a zone hold on northwind.example, subdomains and custom hostnames included',
    ]);
    expect(audits('zone.hold.disable')).toEqual([{ status: 'ok', summary: 'Remove the zone hold on northwind.example' }]);
  });
});

describe('security.txt', () => {
  test('reads the seeded file, or none', async () => {
    const seeded = await viewer.request('GET', securityTxt(enterprise.id));
    expect(seeded.json).toMatchObject({ url: 'https://northwind.example/.well-known/security.txt',
      securityTxt: { enabled: true, contact: ['mailto:security@northwind.example', 'https://northwind.example/security/report'], preferredLanguages: 'en, zh' } });
    expect((await viewer.request('GET', securityTxt(free.id))).json.securityTxt).toBeNull();
  });

  test('saved, changed and deleted with tweaks:write', async () => {
    const path = securityTxt(free.id);
    const file = { enabled: true, contact: ['mailto:security@northwind.example'], expires: inDays(300), policy: ['https://northwind.example/security/policy'] };
    expect((await viewer.request('PUT', path, file)).status).toBe(403);
    const invalid = await operator.request('PUT', path, { ...file, contact: ['security@northwind.example'] });
    expect(invalid.status).toBe(400);
    expect(invalid.json.issues[0]).toMatchObject({ path: 'contact.0' });

    const saved = await operator.request('PUT', path, file);
    expect(saved.json.securityTxt).toMatchObject({ enabled: true, contact: file.contact, policy: file.policy, hiring: [] });
    const disabled = await operator.request('PUT', path, { ...file, enabled: false });
    expect(disabled.json.securityTxt.enabled).toBe(false);
    expect((await viewer.request('GET', path)).json.securityTxt).toMatchObject({ enabled: false, contact: file.contact });

    expect((await operator.request('DELETE', path)).json).toEqual({ deleted: true });
    expect((await viewer.request('GET', path)).json.securityTxt).toBeNull();
    expect(audits('security_txt.update').map((row) => row.summary)).toEqual([
      expect.stringMatching(/^Update security\.txt on northwind-labs\.example \(served\): mailto:security@northwind\.example; expires /),
      expect.stringMatching(/\(not served\)/),
    ]);
    expect(audits('security_txt.delete')).toEqual([{ status: 'ok', summary: 'Delete security.txt on northwind-labs.example' }]);
  });
});
