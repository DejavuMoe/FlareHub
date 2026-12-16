import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

// Bulk redirect rules against the demo's fake Cloudflare (`src/demo`): Northwind Trading (an Enterprise zone, two
// rules) and Aurora Studio (Business at best, one rule).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-bulk-redirects-'));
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
const { accountByKey } = await import('../demo/data');
const { registerFakeRoutes } = await import('../demo/fake-routes');
const { dispatch, setLatencyEnabled } = await import('../demo/router');

const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const rules = (accountId: string) => `/api/accounts/${accountId}/rules/redirects`;
const lists = (accountId: string) => `/api/accounts/${accountId}/rules/lists`;

let app: ReturnType<typeof createApp>;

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
  setCloudflareFetch(async (input, init) => dispatch(input, init));

  const password = 'test-password-redirects-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  for (const account of [northwind, aurora]) {
    const credential = await owner.request('POST', '/api/credentials', {
      name: account.name, authType: account.credential.authType, secret: account.credential.secret,
      email: account.credential.email ?? undefined, accountIdHint: account.id,
    });
    expect(credential.status).toBe(201);
  }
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
const listNamed = async (accountId: string, name: string) =>
  (await owner.request('GET', lists(accountId))).json.lists.find((list: any) => list.name === name);

describe('bulk redirects', () => {
  test('list the account\'s rules with the limit of its best plan', async () => {
    const res = await viewer.request('GET', rules(northwind.id));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ plan: 'enterprise', limit: 50 });
    expect(res.json.rules.map((rule: any) => [rule.list, rule.enabled, rule.customExpression])).toEqual([
      ['legacy_product_redirects', true, false], ['campaign_vanity_urls', true, false],
    ]);
    const business = await viewer.request('GET', rules(aurora.id));
    expect(business.json).toMatchObject({ plan: 'business', limit: 15 });
    expect(business.json.rules).toHaveLength(1);
  });

  test('a rule needs writing rights and an existing redirect list', async () => {
    expect((await viewer.request('POST', rules(northwind.id), { list: 'campaign_vanity_urls' })).status).toBe(403);
    const missing = await owner.request('POST', rules(northwind.id), { list: 'no_such_list' });
    expect(missing.status).toBe(400);
    expect(issuesOf(missing.json)).toEqual([['list', 'noSuchList']]);
    const ips = await owner.request('POST', rules(northwind.id), { list: 'office_networks' });
    expect(issuesOf(ips.json)).toEqual([['list', 'notRedirectList']]);
    const bad = await owner.request('POST', rules(northwind.id), { list: 'Not-A-Name' });
    expect(issuesOf(bad.json)).toEqual([['list', 'listName']]);
  });

  test('rules are added, edited, reordered and deleted, and keep their lists in use', async () => {
    const list = await owner.request('POST', lists(northwind.id), { name: 'test_moves', kind: 'redirect' });
    expect(list.status).toBe(201);
    const created = await owner.request('POST', rules(northwind.id), { list: 'test_moves', description: 'Moved pages' });
    expect(created.status).toBe(201);
    const rule = created.json.rule;
    expect(rule).toMatchObject({ list: 'test_moves', enabled: true, expression: 'http.request.full_uri in $test_moves', customExpression: false });
    expect((await listNamed(northwind.id, 'test_moves')).num_referencing_filters).toBe(1);
    expect((await owner.request('DELETE', `${lists(northwind.id)}/${list.json.list.id}`)).status).toBe(409);

    const disabled = await owner.request('PATCH', `${rules(northwind.id)}/${rule.id}`, { enabled: false });
    expect(disabled.json.rule).toMatchObject({ id: rule.id, enabled: false, list: 'test_moves' });
    const moved = await owner.request('PATCH', `${rules(northwind.id)}/${rule.id}`, { list: 'campaign_vanity_urls' });
    expect(moved.json.rule).toMatchObject({ id: rule.id, expression: 'http.request.full_uri in $campaign_vanity_urls' });
    expect((await listNamed(northwind.id, 'test_moves')).num_referencing_filters).toBe(0);
    expect((await owner.request('PATCH', `${rules(northwind.id)}/${rule.id}`, {})).status).toBe(400);

    const ids = (await owner.request('GET', rules(northwind.id))).json.rules.map((r: any) => r.id);
    const reordered = await owner.request('PUT', `${rules(northwind.id)}/order`, { ids: [...ids].reverse() });
    expect(reordered.json.rules.map((r: any) => r.id)).toEqual([...ids].reverse());
    expect((await owner.request('PUT', `${rules(northwind.id)}/order`, { ids: ids.slice(1) })).status).toBe(409);

    expect((await owner.request('DELETE', `${rules(northwind.id)}/${rule.id}`)).json).toEqual({ deleted: true, id: rule.id });
    expect((await owner.request('DELETE', `${rules(northwind.id)}/${rule.id}`)).status).toBe(404);
    expect((await owner.request('DELETE', `${lists(northwind.id)}/${list.json.list.id}`)).status).toBe(200);

    expect(audits('bulk_redirect.create')).toEqual([{ status: 'ok', summary: "Bulk redirects: add rule on list 'test_moves'" }]);
    expect(audits('bulk_redirect.update').map((row) => row.summary)).toEqual([
      "Bulk redirect rule 'Moved pages': disabled",
      "Bulk redirect rule 'Moved pages': list → 'campaign_vanity_urls'",
    ]);
    expect(audits('bulk_redirect.delete').map((row) => row.summary)).toEqual(["Bulk redirect rule 'Moved pages': deleted"]);
  });

  test('stop at the plan\'s rule limit', async () => {
    const existing = (await owner.request('GET', rules(aurora.id))).json.rules.length;
    for (let i = existing; i < 15; i++) {
      expect((await owner.request('POST', rules(aurora.id), { list: 'old_portfolio_urls', description: `Rule ${i}` })).status).toBe(201);
    }
    const over = await owner.request('POST', rules(aurora.id), { list: 'old_portfolio_urls' });
    expect(over.status).toBe(422);
    expect(over.json).toMatchObject({ code: 'quota_exceeded', limit: 15 });
  });
});
