import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-ratelimit-'));
process.env.FLAREHUB_DATA_DIR = dataDir;
delete process.env.FLAREHUB_DB_PATH;

const { config } = await import('../config');
config.dataDir = dataDir;
config.dbPath = join(dataDir, 'flarehub.db');

const dbModule = await import('../db');
dbModule.openDatabase(config.dbPath);
dbModule.initDatabase();
const { cfFetch, rateLimitKeyFor, setCloudflareFetch, setCloudflareRetry, verifyCredential } = await import('../cloudflare/client');
const { attachRateLimitStore } = await import('../cloudflare/rate-limit-store');
const { cfRateLimiter, rateLimitIdentityKey, RateLimitExceededError, SlidingWindowRateLimiter } = await import('../cloudflare/rate-limiter');

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const ok = (result: unknown) => json({ success: true, errors: [], messages: [], result });
const denied = () => json({ success: false, errors: [{ code: 9109, message: 'Unauthorized to access requested resource' }], result: null }, 403);

beforeEach(() => {
  cfRateLimiter.reset();
  cfRateLimiter.onBlock(undefined);
  dbModule.sqlite.run('DELETE FROM cf_rate_blocks');
  setCloudflareRetry({ retries: 0 });
});
afterAll(() => {
  setCloudflareFetch();
  setCloudflareRetry();
  cfRateLimiter.onBlock(undefined);
  try {
    dbModule.sqlite.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows may keep WAL handles briefly.
  }
});

describe('rate-limit identity', () => {
  test('credentials of one Cloudflare user share a bucket, whatever else is known about them', () => {
    const first = rateLimitIdentityKey({ credentialId: 'c1', authType: 'user_token', userId: 'u-42' });
    const second = rateLimitIdentityKey({ credentialId: 'c2', authType: 'user_token', userId: 'u-42', email: 'ops@example.com' });
    const globalKey = rateLimitIdentityKey({ credentialId: 'c3', authType: 'global_key', userId: 'u-42', email: 'ops@example.com' });
    expect(first).toBe('user:u-42');
    expect(second).toBe(first);
    expect(globalKey).toBe(first);
    // Unknown user: fall back to the email hint, then to the credential itself.
    expect(rateLimitIdentityKey({ credentialId: 'c4', authType: 'user_token', email: ' Ops@Example.com ' })).toBe('email:ops@example.com');
    expect(rateLimitIdentityKey({ credentialId: 'c5', authType: 'user_token' })).toBe('cred:c5');
    // An account token is budgeted by its account even if a user id is stored for it.
    expect(rateLimitIdentityKey({ credentialId: 'c6', authType: 'account_token', userId: 'u-42', accountId: 'acc-1' })).toBe('account:acc-1');
  });

  test('requests through two tokens of one user draw from the same budget', async () => {
    setCloudflareFetch(async () => ok({ id: 'z' }));
    const a = { credentialId: 'tok-a', authType: 'user_token' as const, secret: 'secret-a-1234567890', userId: 'u-7' };
    const b = { credentialId: 'tok-b', authType: 'user_token' as const, secret: 'secret-b-1234567890', userId: 'u-7' };
    await cfFetch(a, '/zones/z');
    await cfFetch(b, '/zones/z');
    await cfFetch(b, '/zones/z');
    expect(rateLimitKeyFor(a)).toBe(rateLimitKeyFor(b));
    expect(cfRateLimiter.status('user:u-7').used).toBe(3);
  });

  test('verification learns the owner of a user token when it may read /user, and copes when it may not', async () => {
    const auth = { authType: 'user_token' as const, secret: 'verify-secret-1234567890' };
    setCloudflareFetch(async (url) => (url.endsWith('/user/tokens/verify') ? ok({ id: 'tok', status: 'active' }) : ok({ id: 'u-99', email: 'x@example.com' })));
    expect(await verifyCredential(auth)).toMatchObject({ valid: true, userId: 'u-99' });

    setCloudflareFetch(async (url) => (url.endsWith('/user/tokens/verify') ? ok({ id: 'tok', status: 'active' }) : denied()));
    const limited = await verifyCredential(auth);
    expect(limited.valid).toBe(true);
    expect(limited.userId).toBeUndefined();

    // A token that is not active is not asked who it belongs to.
    const paths: string[] = [];
    setCloudflareFetch(async (url) => { paths.push(new URL(url).pathname); return ok({ id: 'tok', status: 'disabled' }); });
    expect(await verifyCredential(auth)).toMatchObject({ valid: false, status: 'disabled' });
    expect(paths.filter((path) => path.endsWith('/user'))).toEqual([]);
  });
});

describe('rate-limit blocks across restarts', () => {
  test('a 429 from Cloudflare is written down and put back on the next start', async () => {
    expect(attachRateLimitStore()).toBe(0);
    setCloudflareFetch(async () => new Response('{}', { status: 429, headers: { 'Retry-After': '120' } }));
    const auth = { credentialId: 'tok-c', authType: 'user_token' as const, secret: 'secret-c-1234567890', userId: 'u-8' };
    await cfFetch(auth, '/zones/z').catch(() => {});
    const stored = dbModule.sqlite.query<{ key: string; blocked_until: number }, []>('SELECT key, blocked_until FROM cf_rate_blocks').all();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.key).toBe('user:u-8');
    expect(stored[0]!.blocked_until).toBeGreaterThan(Date.now() + 60_000);

    // "Restart": the limiter forgets everything, the store brings the block back.
    cfRateLimiter.reset();
    expect(cfRateLimiter.status('user:u-8').blockedUntil).toBeNull();
    expect(attachRateLimitStore()).toBe(1);
    expect(cfRateLimiter.status('user:u-8').blockedUntil).toBe(stored[0]!.blocked_until);
    let reached = 0;
    setCloudflareFetch(async () => { reached += 1; return ok({}); });
    await expect(cfFetch(auth, '/zones/z')).rejects.toBeInstanceOf(RateLimitExceededError);
    expect(reached).toBe(0);
  });

  test('blocks that ran out while the server was down are forgotten', () => {
    dbModule.sqlite.run(`INSERT INTO cf_rate_blocks (key, blocked_until) VALUES ('user:old', ?), ('user:live', ?)`, [Date.now() - 1000, Date.now() + 60_000]);
    expect(attachRateLimitStore()).toBe(1);
    expect(dbModule.sqlite.query<{ key: string }, []>('SELECT key FROM cf_rate_blocks').all()).toEqual([{ key: 'user:live' }]);
    expect(cfRateLimiter.status('user:old').blockedUntil).toBeNull();
  });

  test('restoreBlock ignores a block that is already over', () => {
    let now = 1_000_000;
    const limiter = new SlidingWindowRateLimiter({ now: () => now });
    limiter.restoreBlock('k', now - 1);
    expect(limiter.status('k').blockedUntil).toBeNull();
    limiter.restoreBlock('k', now + 5000);
    expect(() => limiter.consume('k')).toThrow(RateLimitExceededError);
    now += 5001;
    expect(limiter.consume('k').used).toBe(1);
  });
});
