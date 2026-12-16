import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-limiter-'));
process.env.FLAREHUB_DATA_DIR = dataDir;
process.env.FLAREHUB_ORIGIN = 'http://localhost:3456';
process.env.FLAREHUB_WEB_DIST = join(dataDir, 'no-web-dist');
process.env.FLAREHUB_SETUP_TOKEN = 'setup-token-for-the-limiter-test';
delete process.env.FLAREHUB_DB_PATH;
delete process.env.FLAREHUB_MASTER_KEY;
delete process.env.FLAREHUB_MASTER_KEY_FILE;

const { config } = await import('../config');
config.dataDir = dataDir;
config.dbPath = join(dataDir, 'flarehub.db');
config.masterKeyPath = join(dataDir, 'master.key');
config.webDistDir = join(dataDir, 'no-web-dist');
config.trustProxy = 1;

const dbModule = await import('../db');
dbModule.openDatabase(config.dbPath);
dbModule.initDatabase();
const { createApp } = await import('../app');
const { authLocked, noteAuthFailure, purgeAuthFailures } = await import('../auth/login-limiter');
const app = createApp();

afterAll(() => {
  delete process.env.FLAREHUB_SETUP_TOKEN;
  try {
    dbModule.sqlite.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows may keep WAL handles briefly.
  }
});

const MINUTE = 60_000;
const post = (path: string, body: unknown, ip: string, headers: Record<string, string> = {}) =>
  app.request(`http://localhost:3456${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...headers },
    body: JSON.stringify(body),
  });
const login = (email: string, password: string, ip: string) => post('/api/auth/login', { email, password }, ip);

beforeEach(() => dbModule.sqlite.run('DELETE FROM auth_failures'));

describe('sign-in limiter', () => {
  test('guessing the setup token is limited per address', async () => {
    const owner = { email: 'owner@example.com', password: 'owner-password-123' };
    for (let i = 0; i < 50; i++) noteAuthFailure({ ip: '198.51.100.1' });
    const locked = await post('/api/auth/bootstrap', { ...owner, setupToken: 'setup-token-for-the-limiter-test' }, '198.51.100.1');
    expect(locked.status).toBe(429);
    expect(await locked.json()).toMatchObject({ code: 'too_many_attempts' });

    const wrong = await post('/api/auth/bootstrap', { ...owner, setupToken: 'nope' }, '198.51.100.2');
    expect(wrong.status).toBe(403);
    expect(dbModule.sqlite.query<{ count: number }, []>(`SELECT count FROM auth_failures WHERE key = 'ip:198.51.100.2'`).get()).toEqual({ count: 1 });

    const ok = await post('/api/auth/bootstrap', { ...owner, setupToken: 'setup-token-for-the-limiter-test' }, '198.51.100.3');
    expect(ok.status).toBe(201);
  });

  test('ten failures lock the account from every address, and the right password does not get through', async () => {
    for (let i = 0; i < 10; i++) expect((await login('owner@example.com', 'wrong-password', `203.0.113.${i}`)).status).toBe(401);
    const locked = await login('owner@example.com', 'owner-password-123', '203.0.113.200');
    expect(locked.status).toBe(429);
    expect(await locked.json()).toMatchObject({ code: 'too_many_attempts' });
  });

  test('a successful sign-in clears the account, not the address', async () => {
    for (let i = 0; i < 3; i++) await login('owner@example.com', 'wrong-password', '203.0.113.9');
    expect((await login('owner@example.com', 'owner-password-123', '203.0.113.9')).status).toBe(200);
    const rows = dbModule.sqlite.query<{ key: string; count: number }, []>('SELECT key, count FROM auth_failures ORDER BY key').all();
    expect(rows).toEqual([{ key: 'ip:203.0.113.9', count: 3 }]);
  });

  test('one address spraying many accounts is stopped, other addresses are not', async () => {
    // 50 failures in all: most are counted directly, because every real attempt costs a password hash.
    for (let i = 0; i < 47; i++) noteAuthFailure({ email: `user${i}@example.com`, ip: '192.0.2.66' });
    for (let i = 47; i < 50; i++) expect((await login(`user${i}@example.com`, 'wrong-password', '192.0.2.66')).status).toBe(401);
    expect((await login('owner@example.com', 'owner-password-123', '192.0.2.66')).status).toBe(429);
    expect((await login('owner@example.com', 'owner-password-123', '192.0.2.67')).status).toBe(200);
  });

  test('counters are in the database and expire with their window', () => {
    const start = Date.UTC(2026, 11, 16);
    for (let i = 0; i < 10; i++) noteAuthFailure({ email: 'a@example.com', ip: '10.1.1.1' }, start + i);
    expect(authLocked({ email: 'a@example.com' }, start + MINUTE)).toBe(true);
    expect(authLocked({ ip: '10.1.1.1' }, start + MINUTE)).toBe(false); // 10 of 50
    expect(authLocked({ email: 'a@example.com' }, start + 16 * MINUTE)).toBe(false);
    // A failure after the window starts a new count instead of adding to the old one.
    noteAuthFailure({ email: 'a@example.com' }, start + 16 * MINUTE);
    expect(dbModule.sqlite.query<{ count: number }, []>(`SELECT count FROM auth_failures WHERE key = 'email:a@example.com'`).get()).toEqual({ count: 1 });
    expect(purgeAuthFailures(start + 40 * MINUTE)).toBe(2);
    expect(dbModule.sqlite.query('SELECT 1 FROM auth_failures').all()).toEqual([]);
  });

  test('an unknown passkey counts against the address', async () => {
    const options = await app.request('http://localhost:3456/api/auth/passkey/login/options', { method: 'POST', headers: { 'X-Forwarded-For': '192.0.2.80' } });
    const cookie = options.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    const response = {
      id: 'bm90LWEtcmVhbC1jcmVkZW50aWFs', rawId: 'bm90LWEtcmVhbC1jcmVkZW50aWFs', type: 'public-key', clientExtensionResults: {},
      response: { clientDataJSON: 'e30', authenticatorData: 'AA', signature: 'AA' },
    };
    const res = await post('/api/auth/passkey/login/verify', { response }, '192.0.2.80', { Cookie: cookie });
    expect(res.status).toBe(401);
    expect(dbModule.sqlite.query<{ count: number }, []>(`SELECT count FROM auth_failures WHERE key = 'ip:192.0.2.80'`).get()).toEqual({ count: 1 });
  });
});
