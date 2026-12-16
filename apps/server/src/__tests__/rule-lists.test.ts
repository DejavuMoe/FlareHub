import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

// Custom lists against the demo's fake Cloudflare (`src/demo`), which the schema test keeps in step with the official
// API: Northwind Trading (an Enterprise zone) and Aurora Studio (Business at best).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-rule-lists-'));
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
const aurora = accountByKey('aurora');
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

  const password = 'test-password-lists-1';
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

describe('custom lists', () => {
  test('come with the quota of the account\'s best plan', async () => {
    const res = await viewer.request('GET', lists(northwind.id));
    expect(res.status).toBe(200);
    expect(res.json.plan).toBe('enterprise');
    expect(res.json.quota.kinds).toEqual(['ip', 'hostname', 'asn', 'redirect']);
    expect(res.json.lists.map((list: any) => list.name)).toContain('office_networks');
    const business = await viewer.request('GET', lists(aurora.id));
    expect(business.json.plan).toBe('business');
    expect(business.json.quota.kinds).toEqual(['ip', 'redirect']);
  });

  test('a new list needs a valid, unused name and writing rights', async () => {
    expect((await viewer.request('POST', lists(northwind.id), { name: 'reader_list', kind: 'ip' })).status).toBe(403);
    const bad = await owner.request('POST', lists(northwind.id), { name: 'Bad-Name', kind: 'ip' });
    expect(bad.status).toBe(400);
    expect(issuesOf(bad.json)).toEqual([['name', 'listName']]);
    const taken = await owner.request('POST', lists(northwind.id), { name: 'office_networks', kind: 'ip' });
    expect(taken.status).toBe(400);
    expect(issuesOf(taken.json)).toEqual([['name', 'taken']]);
    const hostnames = await owner.request('POST', lists(aurora.id), { name: 'partner_hosts', kind: 'hostname' });
    expect(hostnames.status).toBe(422);
    expect(hostnames.json.code).toBe('plan_required');
  });

  test('items are checked, added, replaced by value, searched and removed', async () => {
    const created = await owner.request('POST', lists(northwind.id), { name: 'test_ranges', kind: 'ip', description: 'Test ranges' });
    expect(created.status).toBe(201);
    const id = created.json.list.id;
    const items = `${lists(northwind.id)}/${id}/items`;

    const invalid = await owner.request('POST', items, { items: [{ ip: '192.0.2.1' }, { ip: '192.0.2.300' }, { asn: 1 }] });
    expect(invalid.status).toBe(400);
    expect(issuesOf(invalid.json)).toEqual([['items.1.ip', 'ipOrCidr'], ['items.2.ip', 'invalid_type'], ['items.2', 'unrecognized_keys']]);
    const twice = await owner.request('POST', items, { items: [{ ip: '192.0.2.1' }, { ip: '192.0.2.1' }] });
    expect(issuesOf(twice.json)).toEqual([['items.1', 'duplicate']]);

    const added = await owner.request('POST', items, { items: [{ ip: '192.0.2.1', comment: 'first' }, { ip: '10.0.0.0/8' }, { ip: '2001:db8::/32', comment: ' ' }] });
    expect(added.status).toBe(200);
    expect(added.json.operation.status).toBe('completed');
    const replaced = await owner.request('POST', items, { items: [{ ip: '192.0.2.1', comment: 'second' }] });
    expect(replaced.json.operation.status).toBe('completed');

    const all = await owner.request('GET', items);
    expect(all.json.items.map((item: any) => [item.ip, item.comment])).toEqual([['10.0.0.0/8', undefined], ['192.0.2.1', 'second'], ['2001:db8::/32', undefined]]);
    const found = await owner.request('GET', `${items}?search=192.0`);
    expect(found.json.items.map((item: any) => item.ip)).toEqual(['192.0.2.1']);
    const paged = await owner.request('GET', `${items}?per_page=2`);
    expect(paged.json.items).toHaveLength(2);
    const rest = await owner.request('GET', `${items}?per_page=2&cursor=${encodeURIComponent(paged.json.cursor)}`);
    expect(rest.json.items).toHaveLength(1);
    expect(rest.json.cursor).toBeNull();

    const removed = await owner.request('DELETE', items, { ids: [all.json.items[0].id] });
    expect(removed.json.operation.status).toBe('completed');
    expect((await owner.request('GET', `${lists(northwind.id)}/${id}`)).json.list.num_items).toBe(2);
    expect((await owner.request('PUT', items, { items: [] })).json.operation.status).toBe('completed');
    expect((await owner.request('GET', items)).json.items).toEqual([]);

    expect((await owner.request('PATCH', `${lists(northwind.id)}/${id}`, { description: 'Renamed' })).json.list.description).toBe('Renamed');
    expect((await owner.request('DELETE', `${lists(northwind.id)}/${id}`)).json).toEqual({ deleted: true, id });
    expect(audits('list.items.add').map((row) => row.summary)).toEqual([
      "List 'test_ranges': add 3 item(s): 192.0.2.1, 10.0.0.0/8, 2001:db8::/32",
      "List 'test_ranges': add 1 item(s): 192.0.2.1",
    ]);
    expect(audits('list.delete')).toEqual([{ status: 'ok', summary: "List 'test_ranges': deleted (0 items)" }]);
  });

  test('redirect items need a source URL and an absolute target', async () => {
    const all = (await owner.request('GET', lists(northwind.id))).json.lists;
    const redirects = all.find((list: any) => list.name === 'campaign_vanity_urls');
    const items = `${lists(northwind.id)}/${redirects.id}/items`;
    const bad = await owner.request('POST', items, { items: [{ redirect: { source_url: '/go/x', target_url: 'example.com/x', status_code: 303 } }] });
    expect(issuesOf(bad.json)).toEqual([
      ['items.0.redirect.source_url', 'redirectSource'], ['items.0.redirect.target_url', 'redirectTarget'], ['items.0.redirect.status_code', 'invalid_union'],
    ]);
    const good = await owner.request('POST', items, { items: [{ redirect: { source_url: 'northwind.example/go/tea', target_url: 'https://northwind-shop.example/tea', status_code: 302 } }] });
    expect(good.json.operation.status).toBe('completed');
    const found = await owner.request('GET', `${items}?search=go/tea`);
    expect(found.json.items[0].redirect).toMatchObject({ source_url: 'northwind.example/go/tea', status_code: 302 });
  });

  test('a list that rules use is not deleted', async () => {
    const all = (await owner.request('GET', lists(northwind.id))).json.lists;
    const used = all.find((list: any) => list.name === 'office_networks');
    const res = await owner.request('DELETE', `${lists(northwind.id)}/${used.id}`);
    expect(res.status).toBe(409);
    expect(res.json.code).toBe('list_in_use');
    expect(audits('list.delete').at(-1)?.status).toBe('error');
  });
});
