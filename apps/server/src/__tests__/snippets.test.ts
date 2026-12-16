import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

// Snippets against the demo's fake Cloudflare (`src/demo`): northwind.example (Enterprise, three snippets, two rules),
// northwind-cdn.example (Pro, none) and northwind-labs.example (Free, no Snippets at all).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-snippets-'));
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
const { describeRuleChanges, guessMainModule } = await import('../services/snippets');

const northwind = accountByKey('northwind');
const enterprise = zoneByName('northwind.example');
const pro = zoneByName('northwind-cdn.example');
const free = zoneByName('northwind-labs.example');
const snippets = (zoneId: string, name = '') => `/api/zones/${zoneId}/snippets${name ? '/' + name : ''}`;
const rulesPath = (zoneId: string) => `/api/zones/${zoneId}/snippet-rules`;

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

  const password = 'test-password-snippets-1';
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
const code = (content: string, name = 'hello.js') => ({ modules: [{ name, content }], mainModule: name });
const HELLO = 'export default { async fetch(request) { return fetch(request); } };\n';

describe('snippets', () => {
  test('list snippets and rules with the plan limit; Free zones have none and ask nothing', async () => {
    const res = await viewer.request('GET', snippets(enterprise.id));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ plan: 'enterprise', limit: 300, maxBytes: 32 * 1024, subrequests: 5 });
    expect(res.json.snippets.map((s: any) => s.name)).toEqual(['security_headers', 'maintenance_page', 'ab_test_bucket']);
    expect(res.json.rules.map((r: any) => [r.snippet_name, r.enabled])).toEqual([['security_headers', true], ['maintenance_page', false]]);

    calls.length = 0;
    const none = await viewer.request('GET', snippets(free.id));
    expect(none.json).toMatchObject({ plan: 'free', limit: 0, snippets: [], rules: [] });
    expect(calls.filter((call) => call.includes('/snippets'))).toEqual([]);
  });

  test('read code from multipart, finding the module with the default export', async () => {
    const res = await viewer.request('GET', snippets(enterprise.id, 'ab_test_bucket'));
    expect(res.status).toBe(200);
    expect(res.json.code.mainModule).toBe('main.js');
    expect(res.json.code.modules.map((m: any) => m.name)).toEqual(['buckets.js', 'main.js']);
    expect(res.json.code.modules[1].content).toContain("import { bucketFor } from './buckets.js';");
    expect(guessMainModule([{ name: 'a.js', content: 'export const a = 1;' }, { name: 'b.js', content: 'export default {}' }])).toBe('b.js');
    expect((await viewer.request('GET', snippets(enterprise.id, 'nope'))).status).toBe(404);
  });

  test('writes need rights, a paid plan, a free name and code within the limits', async () => {
    expect((await viewer.request('POST', snippets(enterprise.id), { name: 'x', ...code(HELLO) })).status).toBe(403);
    const onFree = await owner.request('POST', snippets(free.id), { name: 'x', ...code(HELLO) });
    expect([onFree.status, onFree.json.code]).toEqual([422, 'plan_required']);
    expect(issuesOf((await owner.request('POST', snippets(enterprise.id), { name: 'Bad-Name', ...code(HELLO) })).json)).toEqual([['name', 'listName']]);
    expect(issuesOf((await owner.request('POST', snippets(enterprise.id), { name: 'snippet_rules', ...code(HELLO) })).json)).toEqual([['name', 'taken']]);
    const taken = await owner.request('POST', snippets(enterprise.id), { name: 'security_headers', ...code(HELLO) });
    expect([taken.status, issuesOf(taken.json)]).toEqual([400, [['name', 'taken']]]);
    const big = await owner.request('POST', snippets(enterprise.id), { name: 'big', ...code(HELLO + '//' + 'x'.repeat(33 * 1024)) });
    expect(issuesOf(big.json)).toEqual([['modules', 'tooBig']]);
    const main = await owner.request('POST', snippets(enterprise.id), { name: 'x', modules: [{ name: 'a.js', content: HELLO }], mainModule: 'b.js' });
    expect(issuesOf(main.json)).toEqual([['mainModule', 'custom']]);
    // None of these reached the audit log.
    expect(audits('snippet.create')).toEqual([]);
  });

  test('create with a rule, change code and rules, delete with its rule', async () => {
    const created = await owner.request('POST', snippets(enterprise.id), {
      name: 'hello_header', ...code(HELLO), rule: { expression: 'http.request.uri.path eq "/hello"', description: 'Say hello' },
    });
    expect(created.status).toBe(201);
    expect(created.json.snippet.name).toBe('hello_header');
    let overview = (await owner.request('GET', snippets(enterprise.id))).json;
    expect(overview.rules.map((r: any) => [r.snippet_name, r.enabled])).toEqual([['security_headers', true], ['maintenance_page', false], ['hello_header', true]]);

    const updated = await owner.request('PUT', snippets(enterprise.id, 'hello_header'), code(HELLO.replace('fetch(request)', 'fetch(request, { cf: { cacheTtl: 60 } })')));
    expect(updated.status).toBe(200);
    expect((await owner.request('GET', snippets(enterprise.id, 'hello_header'))).json.code.modules[0].content).toContain('cacheTtl');
    expect((await owner.request('PUT', snippets(enterprise.id, 'missing'), code(HELLO))).status).toBe(404);

    const [first, second, third] = overview.rules;
    const reordered = await owner.request('PUT', rulesPath(enterprise.id), {
      rules: [{ ...third, id: undefined, last_updated: undefined, enabled: false }, first, second].map((r: any) =>
        ({ snippet_name: r.snippet_name, expression: r.expression, description: r.description, enabled: r.enabled })),
    });
    expect(reordered.status).toBe(200);
    expect(reordered.json.rules.map((r: any) => [r.snippet_name, r.enabled])).toEqual([['hello_header', false], ['security_headers', true], ['maintenance_page', false]]);
    const unknown = await owner.request('PUT', rulesPath(enterprise.id), { rules: [{ snippet_name: 'ghost', expression: 'true' }] });
    expect([unknown.status, issuesOf(unknown.json)]).toEqual([400, [['rules.0.snippet_name', 'custom']]]);

    const deleted = await owner.request('DELETE', snippets(enterprise.id, 'hello_header'));
    expect(deleted.json).toEqual({ deleted: true, name: 'hello_header' });
    overview = (await owner.request('GET', snippets(enterprise.id))).json;
    expect(overview.snippets.map((s: any) => s.name)).not.toContain('hello_header');
    expect(overview.rules.map((r: any) => r.snippet_name)).toEqual(['security_headers', 'maintenance_page']);
    expect((await owner.request('DELETE', snippets(enterprise.id, 'hello_header'))).status).toBe(404);

    expect(audits('snippet.create').map((a) => a.summary)).toEqual(['Create snippet hello_header on northwind.example (runs when http.request.uri.path eq "/hello")']);
    expect(audits('snippet.update').map((a) => a.summary)).toEqual(['Update the code of snippet hello_header on northwind.example (1 module(s))']);
    expect(audits('snippet_rules.update').map((a) => a.summary)).toEqual(['Snippet rules on northwind.example: disable hello_header, reorder']);
    expect(audits('snippet.delete').map((a) => a.summary)).toEqual(['Delete snippet hello_header from northwind.example and its rule']);
  });

  test('a Pro zone holds 25 snippets', async () => {
    for (let i = 0; i < 25; i++) expect((await owner.request('POST', snippets(pro.id), { name: `s${i}`, ...code(HELLO) })).status).toBe(201);
    const full = await owner.request('POST', snippets(pro.id), { name: 's25', ...code(HELLO) });
    expect([full.status, full.json.code, full.json.limit]).toEqual([422, 'quota_exceeded', 25]);
  });

  test('rule changes read as a short list', () => {
    const rule = (name: string, enabled = true, expression = 'true') => ({ id: null, snippet_name: name, expression, description: '', enabled, last_updated: null });
    expect(describeRuleChanges([rule('a'), rule('b')], [rule('b'), rule('a', false), rule('c')]))
      .toBe('disable a, add the rule for c, reorder');
    expect(describeRuleChanges([rule('a')], [rule('a', true, 'ssl')])).toBe('change the rule for a');
    expect(describeRuleChanges([rule('a')], [])).toBe('remove the rule for a');
    expect(describeRuleChanges([rule('a')], [rule('a')])).toBe('no change');
  });
});
