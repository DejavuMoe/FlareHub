import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-credwatch-'));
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
const { setCloudflareFetch, setCloudflareRetry } = await import('../cloudflare/client');
const { cfRateLimiter } = await import('../cloudflare/rate-limiter');
const { expiryStage, watchCredentials } = await import('../services/credential-watch');

cfRateLimiter.reset();
setCloudflareRetry({ retries: 0 });
const app = createApp();

const TOKEN = 'cf-credwatch-token-1234567890';
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 16, 12);

// Fake Cloudflare with the three things the watch reacts to: token state, reachability, and the zone list.
const cloudflare = {
  status: 'active' as 'active' | 'expired' | 'disabled',
  expiresOn: null as string | null,
  outage: null as 'network' | 'server' | null,
  zones: ['alpha.com'],
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result: unknown, extra: Record<string, unknown> = {}) => json({ success: true, errors: [], messages: [], result, ...extra });
const page = (r: unknown[]) => ok(r, { result_info: { page: 1, per_page: 50, total_pages: 1, count: r.length, total_count: r.length } });
setCloudflareFetch(async (input) => {
  if (cloudflare.outage === 'network') throw new TypeError('fetch failed');
  if (cloudflare.outage === 'server') return json({ success: false, errors: [{ code: 10000, message: 'upstream' }], result: null }, 503);
  const path = new URL(input).pathname.replace(/^\/client\/v4/, '');
  if (path === '/user/tokens/verify') return ok({ id: 'tok', status: cloudflare.status, expires_on: cloudflare.expiresOn });
  if (path === '/accounts') return page([{ id: 'acc-A', name: 'Account A' }]);
  if (path === '/zones') {
    return page(cloudflare.zones.map((name, index) => ({
      id: `zone-${index + 1}`, name, status: 'active', paused: false, type: 'full', account: { id: 'acc-A', name: 'Account A' },
      plan: { id: 'free', legacy_id: 'free', name: 'Free Website' },
    })));
  }
  return json({ success: false, errors: [{ code: 7003, message: 'no route' }], result: null }, 404);
});

afterAll(() => {
  setCloudflareFetch();
  setCloudflareRetry();
  try {
    dbModule.sqlite.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows may keep WAL handles briefly.
  }
});

const db = () => dbModule.sqlite;
const credential = () => db().query<{ status: string; last_error: string | null; expires_at: number | null; expiry_reminded: string | null }, []>(
  'SELECT status, last_error, expires_at, expiry_reminded FROM cf_credentials'
).get()!;
const inbox = () => db().query<{ title: string; type: string; link: string | null }, []>(
  'SELECT title, type, link FROM in_app_notifications ORDER BY created_at, rowid'
).all();
const zoneNames = () => db().query<{ name: string }, []>('SELECT name FROM cf_zones ORDER BY name').all().map((row) => row.name);
const setExpiry = (expiresAt: number | null) => db().run('UPDATE cf_credentials SET expires_at = ?', [expiresAt]);

describe('credential watch', () => {
  test('setup: an owner and one credential', async () => {
    const boot = await app.request('http://localhost:3456/api/auth/bootstrap', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'cw-owner@example.com', password: 'owner-password-123' }),
    });
    expect(boot.status).toBe(201);
    const cookie = boot.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    const created = await app.request('http://localhost:3456/api/credentials', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ name: 'Main', authType: 'user_token', secret: TOKEN }),
    });
    expect(created.status).toBe(201);
    expect(zoneNames()).toEqual(['alpha.com']);
  });

  test('a healthy credential is re-verified and its zones refreshed', async () => {
    cloudflare.zones = ['alpha.com', 'beta.dev'];
    const report = await watchCredentials(NOW);
    expect(report).toEqual({ checked: 1, synced: 1, invalidated: 0, reminded: 0 });
    expect(zoneNames()).toEqual(['alpha.com', 'beta.dev']);
    expect(credential()).toMatchObject({ status: 'active', last_error: null });
    expect(inbox()).toEqual([]);
  });

  test('an outage teaches nothing: the credential keeps its status', async () => {
    for (const outage of ['network', 'server'] as const) {
      cloudflare.outage = outage;
      const report = await watchCredentials(NOW);
      expect(report.invalidated).toBe(0);
      expect(credential().status).toBe('active');
    }
    cloudflare.outage = null;
    expect(inbox()).toEqual([]);
  });

  test('reminds once 7 days ahead and once 1 day ahead, and again after the token is rolled', async () => {
    expect(expiryStage(NOW + 8 * DAY, NOW)).toBeNull();
    expect(expiryStage(NOW + 7 * DAY, NOW)).toBe(7);
    expect(expiryStage(NOW + DAY, NOW)).toBe(1);
    expect(expiryStage(NOW - 1, NOW)).toBeNull();
    expect(expiryStage(null, NOW)).toBeNull();

    const expiry = NOW + 6 * DAY;
    setExpiry(expiry);
    expect((await watchCredentials(NOW)).reminded).toBe(1);
    expect((await watchCredentials(NOW + 60_000)).reminded).toBe(0);
    expect((await watchCredentials(expiry - 2 * DAY)).reminded).toBe(0);
    expect((await watchCredentials(expiry - DAY / 2)).reminded).toBe(1);
    expect((await watchCredentials(expiry - DAY / 4)).reminded).toBe(0);
    expect(inbox()).toEqual([
      { title: "Cloudflare credential 'Main' expires within 7 days", type: 'credential.attention', link: '/credentials' },
      { title: "Cloudflare credential 'Main' expires within a day", type: 'credential.attention', link: '/credentials' },
    ]);

    // A new expiry date starts over.
    setExpiry(NOW + 30 * DAY);
    expect((await watchCredentials(NOW)).reminded).toBe(0);
    expect((await watchCredentials(NOW + 24 * DAY)).reminded).toBe(1);
    setExpiry(null);
  });

  test('a credential Cloudflare stops accepting is marked, announced once and no longer synced', async () => {
    db().run('DELETE FROM in_app_notifications');
    cloudflare.status = 'expired';
    cloudflare.zones = ['alpha.com'];

    const first = await watchCredentials(NOW);
    expect(first).toEqual({ checked: 1, synced: 0, invalidated: 1, reminded: 0 });
    expect(credential().status).toBe('expired');
    expect(credential().last_error).toContain('expired');
    // Not synced: the local view of its zones is left as it was.
    expect(zoneNames()).toEqual(['alpha.com', 'beta.dev']);

    const second = await watchCredentials(NOW + 60_000);
    expect(second.invalidated).toBe(0);
    expect(inbox().map((row) => row.title)).toEqual(["Cloudflare credential 'Main' stopped working"]);

    // Fixed on the Cloudflare side: the next pass picks it up without anyone pressing "verify".
    cloudflare.status = 'active';
    const third = await watchCredentials(NOW + 120_000);
    expect(third.synced).toBe(1);
    expect(credential()).toMatchObject({ status: 'active', last_error: null });
    expect(zoneNames()).toEqual(['alpha.com']);
  });

  test('takes the expiry date Cloudflare reports when none was set by hand', async () => {
    cloudflare.expiresOn = '2027-03-01T00:00:00Z';
    await watchCredentials(NOW);
    expect(credential().expires_at).toBe(Date.parse('2027-03-01T00:00:00Z'));
    cloudflare.expiresOn = null;
  });
});
