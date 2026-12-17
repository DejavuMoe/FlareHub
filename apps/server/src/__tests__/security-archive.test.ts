import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

// The local analytics archive keeps security events, against the demo fake Cloudflare (`src/demo`).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-security-archive-'));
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
const base = (zoneId: string) => `/api/zones/${zoneId}/analytics`;

let app: ReturnType<typeof createApp>;
const calls: string[] = [];
const graphql: Array<{ query: string; variables: any }> = [];

class Client {
  private cookie = '';

  async request(method: string, path: string, body?: unknown) {
    const headers = new Headers({ cookie: this.cookie });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await app.request(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    this.cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? this.cookie;
    const text = await response.text();
    return { status: response.status, json: (text ? JSON.parse(text) : null) as any };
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
    calls.push(`${init?.method ?? 'GET'} ${new URL(input).pathname.replace(/^\/client\/v4/, '')}`);
    if (new URL(input).pathname.endsWith('/graphql') && typeof init?.body === 'string') graphql.push(JSON.parse(init.body));
    return dispatch(input, init);
  });

  const password = 'test-password-archive-1';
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

const HOUR = 3_600_000;

describe('security events in the local archive', () => {
  test('a pull keeps whole hours of security events per action class, rolled up to the archive granularity', async () => {
    expect((await owner.request('PUT', base(enterprise.id) + '/archive-policy', { enabled: true, granularity: 'hour', retentionDays: 30 })).status).toBe(200);
    const pull = await owner.request('POST', base(enterprise.id) + '/archive-now');
    expect(pull.status).toBe(200);
    expect(pull.json.pulled.security).toBeGreaterThan(24 * 6);
    expect(pull.json.policy.lastError).toBeNull();
    const rows = database.sqlite.query<{ bucket_ts: number; block: number; basis: string }, [string]>(
      'SELECT bucket_ts, block, basis FROM analytics_security_series WHERE cf_zone_id = ? ORDER BY bucket_ts').all(enterprise.id);
    expect(rows.every((row) => row.bucket_ts % HOUR === 0 && row.bucket_ts < Math.floor(Date.now() / HOUR) * HOUR)).toBe(true);
    expect(new Set(rows.map((row) => row.basis))).toEqual(new Set(['groups']));

    const hourly = await viewer.request('GET', base(enterprise.id) + '?range=archive');
    expect(hourly.json.security.length).toBe(rows.length);
    expect(hourly.json.totals.securityEvents).toBe(hourly.json.security.reduce((n: number, p: any) => n + p.block + p.challenge + p.other, 0));
    expect(hourly.json.totals.securityEvents).toBeGreaterThan(0);

    await owner.request('PUT', base(enterprise.id) + '/archive-policy', { granularity: 'day' });
    const daily = await viewer.request('GET', base(enterprise.id) + '?range=archive');
    expect(daily.json.security.length).toBeLessThanOrEqual(8);
    expect(daily.json.totals.securityEvents).toBe(hourly.json.totals.securityEvents);
  });

  test('a pull soon after the last one asks only the last day', async () => {
    graphql.length = 0;
    expect((await owner.request('POST', base(enterprise.id) + '/archive-now')).status).toBe(200);
    const asked = graphql.filter((call) => call.query.includes('firewallEventsAdaptiveGroups') && call.variables.since);
    expect(asked.length).toBe(1);
    expect(Date.parse(asked[0]!.variables.until) - Date.parse(asked[0]!.variables.since)).toBeLessThanOrEqual(24 * HOUR);
  });

  test('a plan without exact counts archives estimates and says so', async () => {
    await owner.request('PUT', base(free.id) + '/archive-policy', { enabled: true, granularity: 'hour' });
    const pull = await owner.request('POST', base(free.id) + '/archive-now');
    expect(pull.status).toBe(200);
    const archive = await owner.request('GET', base(free.id) + '?range=archive');
    expect(archive.json.security.length).toBeGreaterThan(0);
    expect(archive.json.security.every((point: any) => point.basis === 'sample')).toBe(true);
  });

  test('security rows older than the retention are pruned', async () => {
    const old = Date.now() - 400 * 24 * HOUR;
    database.sqlite.run('INSERT INTO analytics_security_series (cf_zone_id, bucket_ts, block, challenge, other) VALUES (?, ?, 1, 0, 0)', [enterprise.id, old]);
    await owner.request('POST', base(enterprise.id) + '/archive-now');
    expect(database.sqlite.query<{ n: number }, [string, number]>('SELECT COUNT(*) AS n FROM analytics_security_series WHERE cf_zone_id = ? AND bucket_ts = ?').get(enterprise.id, old)!.n).toBe(0);
  });
});
