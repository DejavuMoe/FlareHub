import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

// HTTP breakdowns against the demo fake Cloudflare (`src/demo`): the adaptive dataset, one query per day.
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-breakdown-'));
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
const pending = zoneByName('northwind-launch.example');
const base = (zoneId: string) => `/api/zones/${zoneId}/analytics/breakdown`;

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

  const password = 'test-password-breakdown-1';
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

describe('HTTP breakdowns', () => {
  test('a viewer reads the top values of every dimension over the last day in one query', async () => {
    graphql.length = 0;
    const res = await viewer.request('GET', base(enterprise.id));
    expect(res.status).toBe(200);
    expect(res.json.range).toBe('24h');
    expect(Date.parse(res.json.until) - Date.parse(res.json.since)).toBe(86_400_000);
    expect(graphql).toHaveLength(1);
    expect(graphql[0]!.query).toContain('httpRequestsAdaptiveGroups');
    expect(graphql[0]!.variables.filter.requestSource).toBe('eyeball');
    expect(res.json.total.requests).toBeGreaterThan(0);
    for (const dimension of ['country', 'host', 'path', 'status', 'cache', 'colo']) {
      const rows = res.json.breakdowns[dimension];
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThanOrEqual(10);
      expect(rows.map((row: any) => row.requests)).toEqual([...rows.map((row: any) => row.requests)].sort((a: number, b: number) => b - a));
    }
    expect(res.json.breakdowns.host.map((row: any) => row.value)).toContain('www.northwind.example');
    expect(res.json.breakdowns.cache[0].value).toBe('hit');
  });

  test('seven days are seven one-day queries summed', async () => {
    graphql.length = 0;
    const res = await owner.request('GET', base(enterprise.id) + '?range=7d');
    expect(res.status).toBe(200);
    expect(graphql).toHaveLength(7);
    const spans = graphql.map((call) => Date.parse(call.variables.filter.datetime_lt) - Date.parse(call.variables.filter.datetime_geq));
    expect(new Set(spans)).toEqual(new Set([86_400_000]));
    const day = await owner.request('GET', base(enterprise.id));
    expect(res.json.total.requests).toBeGreaterThan(day.json.total.requests * 4);
  });

  test('a filter narrows every breakdown; a status filter is sent as a number', async () => {
    const all = await owner.request('GET', base(enterprise.id));
    graphql.length = 0;
    const us = await owner.request('GET', base(enterprise.id) + '?filter=country:US');
    expect(us.status).toBe(200);
    expect(us.json.filter).toEqual({ dimension: 'country', value: 'US' });
    expect(graphql[0]!.variables.filter.clientCountryName).toBe('US');
    expect(us.json.breakdowns.country.map((row: any) => row.value)).toEqual(['US']);
    expect(us.json.total.requests).toBeLessThan(all.json.total.requests);
    graphql.length = 0;
    const notFound = await owner.request('GET', base(enterprise.id) + '?filter=status:404');
    expect(notFound.status).toBe(200);
    expect(graphql[0]!.variables.filter.edgeResponseStatus).toBe(404);
    expect(notFound.json.breakdowns.status.map((row: any) => row.value)).toEqual(['404']);
  });

  test('a malformed filter or range is refused before Cloudflare is asked', async () => {
    graphql.length = 0;
    for (const query of ['?filter=planet:mars', '?filter=status:abc', '?filter=country', '?range=30d']) {
      expect((await owner.request('GET', base(enterprise.id) + query)).status).toBe(400);
    }
    expect(graphql).toHaveLength(0);
  });

  test('a zone without traffic has empty breakdowns', async () => {
    const res = await owner.request('GET', base(pending.id));
    expect(res.status).toBe(200);
    expect(res.json.total.requests).toBe(0);
    expect(res.json.breakdowns.country).toEqual([]);
  });
});
