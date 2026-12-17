import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-security-'));
const webDist = join(dataDir, 'web');
mkdirSync(webDist);
const INLINE = "document.documentElement.dataset.mode = 'dark';";
writeFileSync(join(webDist, 'index.html'), `<!doctype html><html><head><script>${INLINE}</script></head><body><script type="module" src="/assets/app.js"></script></body></html>`);
process.env.FLAREHUB_DATA_DIR = dataDir;
process.env.FLAREHUB_ORIGIN = 'https://hub.example.com';
process.env.FLAREHUB_WEB_DIST = webDist;
delete process.env.FLAREHUB_DB_PATH;
delete process.env.FLAREHUB_MASTER_KEY;
delete process.env.FLAREHUB_MASTER_KEY_FILE;

const { config } = await import('../config');
config.dataDir = dataDir;
config.dbPath = join(dataDir, 'flarehub.db');
config.masterKeyPath = join(dataDir, 'master.key');
config.webDistDir = webDist;
config.origin = 'https://hub.example.com';
config.trustProxy = 0;

const dbModule = await import('../db');
dbModule.openDatabase(config.dbPath);
dbModule.initDatabase();
const { createApp } = await import('../app');
const { forwardedClientIp } = await import('../lib/http');
const app = createApp();

afterAll(() => {
  try {
    dbModule.sqlite.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows may keep WAL handles briefly.
  }
});

const URL_BASE = 'http://internal:3456';
const login = (headers: Record<string, string>) => app.request(`${URL_BASE}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong-password-123' }),
});

describe('security headers', () => {
  test('the SPA shell allows its own inline script by hash and nothing else inline', async () => {
    const res = await app.request(`${URL_BASE}/zones/abc`);
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy')!;
    const hash = createHash('sha256').update(INLINE).digest('base64');
    expect(csp).toContain(`script-src 'self' 'sha256-${hash}'`);
    expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    // The configured origin is HTTPS.
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000');
  });

  test('API responses may load nothing', async () => {
    const res = await app.request(`${URL_BASE}/api/health`);
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
  });
});

describe('health', () => {
  test('reports that the database answers, and which release is running', async () => {
    const res = await app.request(`${URL_BASE}/api/health`);
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string; version: string; uptimeMs: number };
    expect(body).toMatchObject({ status: 'ok', version: config.version });
    expect(body.version).toBeTruthy();
  });
});

describe('request ids', () => {
  test('every response names its request, and a well-formed inbound id is kept', async () => {
    const own = (await app.request(`${URL_BASE}/api/health`)).headers.get('x-request-id');
    expect(own).toMatch(/^[0-9a-f-]{36}$/);
    const kept = await app.request(`${URL_BASE}/api/health`, { headers: { 'X-Request-Id': 'proxy-1234abcd' } });
    expect(kept.headers.get('x-request-id')).toBe('proxy-1234abcd');
    const replaced = await app.request(`${URL_BASE}/api/health`, { headers: { 'X-Request-Id': 'bad id' } });
    expect(replaced.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    // Error answers and the SPA shell carry it too.
    expect((await app.request(`${URL_BASE}/api/nope`)).headers.get('x-request-id')).toBeTruthy();
    expect((await app.request(`${URL_BASE}/zones/abc`)).headers.get('x-request-id')).toBeTruthy();
  });

  test('an unexpected failure answers with the id that its log line carries', async () => {
    const { handleAppError, requestTracing } = await import('../app');
    const { Hono } = await import('hono');
    const failing = new Hono().use(requestTracing).get('/boom', () => { throw new Error('kaboom'); });
    failing.onError(handleAppError);
    const seen: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { seen.push(args); };
    try {
      const res = await failing.request('/boom', { headers: { 'X-Request-Id': 'trace-me-12345' } });
      expect(res.status).toBe(500);
      expect(res.headers.get('x-request-id')).toBe('trace-me-12345');
      // The client learns the id, never the cause.
      expect(await res.json()).toEqual({ error: 'Internal server error', requestId: 'trace-me-12345' });
    } finally {
      console.error = original;
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]).toBe('[flarehub] Unhandled error:');
    expect((seen[0]![1] as Error).message).toBe('kaboom');
    expect(seen[0]!.at(-1)).toBe('(request trace-me-12345)');
  });
});

describe('cross-origin writes', () => {
  test('a write from another site is refused before it reaches the handler', async () => {
    for (const origin of ['https://evil.example', 'https://hub.example.com.evil.example', 'https://hub.example.com:8443', 'null']) {
      const res = await login({ Origin: origin, Host: 'hub.example.com' });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'cross_origin' });
    }
  });

  test('the app itself, a host-matching origin and non-browser clients get through', async () => {
    // Reaches the handler, which rejects the unknown user: anything but the 403 of the origin check.
    expect((await login({ Origin: 'https://hub.example.com', Host: 'internal:3456' })).status).not.toBe(403);
    // Vite dev proxy, or an instance reached by a second name: Origin names the host the request was sent to.
    expect((await login({ Origin: 'http://localhost:5199', Host: 'localhost:5199' })).status).not.toBe(403);
    expect((await login({})).status).not.toBe(403);
  });

  test('X-Forwarded-Host only counts behind a trusted proxy', async () => {
    const headers = { Origin: 'https://second.example.com', Host: 'internal:3456', 'X-Forwarded-Host': 'second.example.com' };
    expect((await login(headers)).status).toBe(403);
    config.trustProxy = 1;
    try {
      expect((await login(headers)).status).not.toBe(403);
    } finally {
      config.trustProxy = 0;
    }
  });

  test('reads are never blocked by origin', async () => {
    const res = await app.request(`${URL_BASE}/api/health`, { headers: { Origin: 'https://evil.example' } });
    expect(res.status).toBe(200);
  });
});

describe('auth request bodies', () => {
  test('an oversized sign-in body is refused before it is parsed', async () => {
    const res = await app.request(`${URL_BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'x'.repeat(128 * 1024) }),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'Request body is too large' });
  });

  test('a normal sign-in body still reaches the handler', async () => {
    expect((await login({})).status).toBe(401);
  });
});

describe('client address', () => {
  test('X-Forwarded-For is ignored unless proxies are trusted, and then read from the right', () => {
    const header = '203.0.113.9, 198.51.100.7, 10.0.0.2';
    expect(forwardedClientIp(header, 0)).toBeNull();
    // One proxy: it appended the address it saw; everything before that is the client's own claim.
    expect(forwardedClientIp(header, 1)).toBe('10.0.0.2');
    expect(forwardedClientIp(header, 2)).toBe('198.51.100.7');
    expect(forwardedClientIp(header, 9)).toBe('203.0.113.9');
    expect(forwardedClientIp(undefined, 1)).toBeNull();
    expect(forwardedClientIp(' , ', 1)).toBeNull();
  });
});

describe('session errors', () => {
  test('a request without a session says so with a stable code', async () => {
    const res = await app.request(`${URL_BASE}/api/assets/zones`);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 'unauthenticated' });
    const stale = await app.request(`${URL_BASE}/api/assets/zones`, { headers: { Cookie: 'flarehub_session=not-a-real-token' } });
    expect(stale.status).toBe(401);
    expect(['session_expired', 'unauthenticated']).toContain(((await stale.json()) as { code: string }).code);
  });
});
