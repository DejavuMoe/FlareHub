import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

// Page Rules against the demo's fake Cloudflare (`src/demo`): northwind.example (Enterprise, five Page Rules, the last
// one disabled), northwind-cdn.example (Pro, none) and northwind-labs.example (Free, one redirect).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-page-rules-'));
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
const pro = zoneByName('northwind-cdn.example');
const free = zoneByName('northwind-labs.example');
const pageRules = (zoneId: string, id = '') => `/api/zones/${zoneId}/page-rules${id ? '/' + id : ''}`;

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
    return dispatch(input, init);
  });

  const password = 'test-password-pagerules-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  const credential = await owner.request('POST', '/api/credentials', {
    name: 'Northwind', authType: northwind.credential.authType, secret: northwind.credential.secret, accountIdHint: northwind.id,
  });
  expect(credential.status).toBe(201);
  const email = 'viewer@example.com';
  expect((await owner.request('POST', '/api/rbac/users', { email, password, bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global' }] })).status).toBe(201);
  expect((await viewer.request('POST', '/api/auth/login', { email, password })).status).toBe(200);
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

const issuesOf = (json: any) => (json.issues ?? []).map((issue: any) => [issue.path, issue.format ?? issue.params?.key ?? issue.code]);


describe('page rules', () => {
  test('list the Page Rules in evaluation order with their settings and the plan limit', async () => {
    const res = await viewer.request('GET', pageRules(enterprise.id));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ plan: 'enterprise', limit: 125 });
    expect(res.json.rules.map((r: any) => [r.pattern, r.priority, r.status])).toEqual([
      ['northwind.example/blog/*', 5, 'active'],
      ['*northwind.example/static/*', 4, 'active'],
      ['northwind.example/account/*', 3, 'active'],
      ['legacy.northwind.example/*', 2, 'active'],
      ['http://*northwind.example/*', 1, 'disabled'],
    ]);
    expect(res.json.rules[0].actions).toEqual([{ id: 'forwarding_url', value: { url: 'https://blog.northwind.example/$1', status_code: 301 } }]);
    expect(res.json.rules[4].actions).toEqual([{ id: 'always_use_https' }]);
    expect((await viewer.request('GET', pageRules(pro.id))).json).toEqual({ plan: 'pro', limit: 20, rules: [] });
    expect((await viewer.request('GET', pageRules(free.id))).json.limit).toBe(3);
  });

  test('turning a rule on or off and deleting it need rights and a rule the zone has; a no-op sends nothing', async () => {
    const [first] = (await viewer.request('GET', pageRules(free.id))).json.rules;
    expect((await viewer.request('PATCH', pageRules(free.id, first.id), { status: 'disabled' })).status).toBe(403);
    expect((await viewer.request('DELETE', pageRules(free.id, first.id))).status).toBe(403);
    expect(issuesOf((await owner.request('PATCH', pageRules(free.id, first.id), { status: 'paused' })).json).map((i: any) => i[0])).toEqual(['status']);
    expect((await owner.request('PATCH', pageRules(free.id, 'f'.repeat(32)), { status: 'disabled' })).status).toBe(404);
    expect((await owner.request('DELETE', pageRules(free.id, 'f'.repeat(32)))).status).toBe(404);
    calls.length = 0;
    const same = await owner.request('PATCH', pageRules(free.id, first.id), { status: 'active' });
    expect([same.status, same.json.changed]).toEqual([200, false]);
    expect(calls.filter((call) => !call.startsWith('GET'))).toEqual([]);
    expect(audits('page_rule.update')).toEqual([]);
  });

  test('disable, enable and delete a Page Rule, each audited', async () => {
    const [first] = (await viewer.request('GET', pageRules(free.id))).json.rules;
    const off = await owner.request('PATCH', pageRules(free.id, first.id), { status: 'disabled' });
    expect([off.status, off.json.changed, off.json.rule.status]).toEqual([200, true, 'disabled']);
    const back = await owner.request('PATCH', pageRules(free.id, first.id), { status: 'active' });
    expect(back.json.rule.status).toBe('active');
    const gone = await owner.request('DELETE', pageRules(free.id, first.id));
    expect([gone.status, gone.json]).toEqual([200, { deleted: true, id: first.id }]);
    expect((await viewer.request('GET', pageRules(free.id))).json.rules).toEqual([]);
    expect([...audits('page_rule.update'), ...audits('page_rule.delete')].map((a) => [a.status, a.summary])).toEqual([
      ['ok', 'Disable the Page Rule www.northwind-labs.example/* on northwind-labs.example'],
      ['ok', 'Enable the Page Rule www.northwind-labs.example/* on northwind-labs.example'],
      ['ok', 'Delete the Page Rule www.northwind-labs.example/* on northwind-labs.example'],
    ]);
  });
});
