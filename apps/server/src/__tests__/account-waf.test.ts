import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS, deploymentExpression, deploymentScope } from '@flarehub/shared';

// Account WAF against the demo's fake Cloudflare (`src/demo`): Northwind Trading has an Enterprise zone, two custom
// rulesets ("Northwind baseline", deployed to every Enterprise zone, and "Partner API"); Aurora Studio has none.
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-account-waf-'));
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
const waf = (accountId: string, sub = '') => `/api/accounts/${accountId}/rules/waf${sub}`;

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

  const password = 'test-password-account-waf-1';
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

function audits(prefix: string) {
  return database.sqlite.query<{ action: string; status: string; summary: string }, [string]>(
    "SELECT action, status, summary FROM audit_logs WHERE action LIKE ? || '%' ORDER BY created_at, rowid"
  ).all(prefix).map((row) => [row.action, row.status, row.summary]);
}

const overview = async () => (await viewer.request('GET', waf(northwind.id))).json;
const named = async (name: string) => (await overview()).rulesets.find((item: any) => item.name === name);
const writes = () => calls.filter((call) => !call.startsWith('GET'));

describe('deployment expressions', () => {
  test('every Enterprise zone, or the zones named, always limited to Enterprise zones; read back only when FlareHub wrote it', () => {
    expect(deploymentExpression(null)).toBe('(cf.zone.plan eq "ENT")');
    expect(deploymentExpression(['b.example', 'A.example', 'b.example'])).toBe('(cf.zone.name in {"a.example" "b.example"} and cf.zone.plan eq "ENT")');
    expect(deploymentScope('(cf.zone.plan eq "ENT")')).toEqual({ zones: null });
    expect(deploymentScope(deploymentExpression(['a.example', 'b.example']))).toEqual({ zones: ['a.example', 'b.example'] });
    expect(deploymentScope('(cf.zone.name eq "a.example" and cf.zone.plan eq "ENT")')).toBeNull();
  });
});

describe('account WAF', () => {
  test('the overview lists the custom rulesets with their rules, the deployments and the Enterprise zones', async () => {
    const res = await viewer.request('GET', waf(northwind.id));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ plan: 'enterprise', available: true, limits: { rulesets: 10, rulesPerRuleset: 100 }, zones: ['northwind.example'] });
    expect(res.json.rulesets.map((item: any) => [item.name, item.rules.length])).toEqual([['Northwind baseline', 3], ['Partner API', 1]]);
    const [baseline] = res.json.rulesets;
    expect(res.json.deployments).toHaveLength(1);
    expect(res.json.deployments[0]).toMatchObject({ rulesetId: baseline.id, enabled: true, scope: { zones: null }, expression: '(cf.zone.plan eq "ENT")' });
  });

  test('an account without an Enterprise zone gets an empty overview without asking Cloudflare, and no writes', async () => {
    calls.length = 0;
    const res = await viewer.request('GET', waf(aurora.id));
    expect(res.json).toEqual({
      plan: 'business', available: false, limits: { rulesets: 10, rulesPerRuleset: 100 }, zones: [], rulesets: [], entrypointId: null, deployments: [],
    });
    expect(calls.filter((call) => call.includes('/rulesets'))).toEqual([]);
    const refused = await owner.request('POST', waf(aurora.id, '/rulesets'), { name: 'Nope' });
    expect([refused.status, refused.json.details?.code ?? refused.json.code]).toEqual([422, 'plan_required']);
  });

  test('writes need rights, a custom ruleset of the account and valid input', async () => {
    const baseline = await named('Northwind baseline');
    expect((await viewer.request('POST', waf(northwind.id, '/rulesets'), { name: 'Viewer' })).status).toBe(403);
    expect((await viewer.request('POST', waf(northwind.id, `/rulesets/${baseline.id}/rules`), { rule: { expression: 'true', action: 'block' } })).status).toBe(403);
    expect((await owner.request('POST', waf(northwind.id, '/rulesets'), { name: '' })).status).toBe(400);
    expect((await owner.request('PUT', waf(northwind.id, `/rulesets/${'f'.repeat(32)}`), { name: 'Ghost' })).status).toBe(404);
    expect((await owner.request('DELETE', waf(northwind.id, '/rulesets/not-an-id'))).status).toBe(400);
    const entry = (await overview()).entrypointId;
    // The entry point is a ruleset of the account but not a custom one.
    expect((await owner.request('POST', waf(northwind.id, `/rulesets/${entry}/rules`), { rule: { expression: 'true', action: 'block' } })).status).toBe(404);
    expect((await owner.request('POST', waf(northwind.id, '/deployments'), { rulesetId: baseline.id, zones: ['northwind-cdn.example'] })).status).toBe(422);
  });

  test('create, rename and delete a custom ruleset; a deployed one cannot be deleted', async () => {
    const created = await owner.request('POST', waf(northwind.id, '/rulesets'), { name: 'Bots', description: 'Bot defenses' });
    expect(created.status).toBe(201);
    expect(created.json.ruleset).toMatchObject({ name: 'Bots', description: 'Bot defenses', rules: [] });
    const id = created.json.ruleset.id;
    calls.length = 0;
    const same = await owner.request('PUT', waf(northwind.id, `/rulesets/${id}`), { name: 'Bots', description: 'Bot defenses' });
    expect([same.status, same.json.changed]).toEqual([200, false]);
    expect(writes()).toEqual([]);
    const renamed = await owner.request('PUT', waf(northwind.id, `/rulesets/${id}`), { name: 'Bot defenses', description: 'Bot defenses' });
    expect([renamed.json.changed, renamed.json.ruleset.name]).toEqual([true, 'Bot defenses']);
    const baseline = await named('Northwind baseline');
    const deployed = await owner.request('DELETE', waf(northwind.id, `/rulesets/${baseline.id}`));
    expect([deployed.status, deployed.json.details?.code ?? deployed.json.code]).toEqual([409, 'ruleset_deployed']);
    expect((await owner.request('DELETE', waf(northwind.id, `/rulesets/${id}`))).json).toEqual({ deleted: true, id });
    expect((await overview()).rulesets.map((item: any) => item.name)).toEqual(['Northwind baseline', 'Partner API']);
    expect(audits('account_waf.ruleset')).toEqual([
      ['account_waf.ruleset.create', 'ok', "Account WAF: create custom ruleset 'Bots'"],
      ['account_waf.ruleset.update', 'ok', "Account WAF: rename custom ruleset 'Bots' to 'Bot defenses'"],
      ['account_waf.ruleset.delete', 'ok', "Account WAF: delete custom ruleset 'Bot defenses' (0 rule(s))"],
    ]);
  });

  test('add, toggle, move, duplicate and delete rules of a ruleset, each audited; a no-op sends nothing', async () => {
    const partners = await named('Partner API');
    const rules = (sub = '') => waf(northwind.id, `/rulesets/${partners.id}/rules${sub}`);
    const added = await owner.request('POST', rules(), {
      rule: { description: 'Admin only from the office', expression: '(http.request.uri.path matches "^/partner/admin")', action: 'block', enabled: true },
      position: { index: 1 },
    });
    expect(added.status).toBe(201);
    expect(added.json).toMatchObject({ phase: 'http_request_firewall_custom', changed: true, quota: { used: 2, limit: 100, remaining: 98 } });
    expect(added.json.ruleset.rules.map((rule: any) => rule.description)).toEqual(['Admin only from the office', 'Block partner API without a key']);
    const ruleId = added.json.rule.id;

    calls.length = 0;
    const same = await owner.request('PATCH', rules(`/${ruleId}`), { rule: { enabled: true } });
    expect([same.status, same.json.changed]).toEqual([200, false]);
    expect(writes()).toEqual([]);

    const off = await owner.request('PATCH', rules(`/${ruleId}`), { rule: { enabled: false } });
    expect([off.json.changed, off.json.rule.enabled]).toEqual([true, false]);
    const moved = await owner.request('PATCH', rules(`/${ruleId}`), { position: { index: 2 } });
    expect(moved.json.ruleset.rules.map((rule: any) => rule.id)[1]).toBe(ruleId);
    const copy = await owner.request('POST', rules(`/${ruleId}/duplicate`), {});
    expect(copy.status).toBe(201);
    expect([copy.json.rule.description, copy.json.rule.enabled, copy.json.ruleset.rules.length]).toEqual(['Admin only from the office (copy)', false, 3]);
    const edited = await owner.request('PATCH', rules(`/${copy.json.rule.id}`), { rule: { action: 'managed_challenge' } });
    expect(edited.json.rule.action).toBe('managed_challenge');
    expect((await owner.request('DELETE', rules(`/${copy.json.rule.id}`))).json.ruleset.rules).toHaveLength(2);
    expect((await owner.request('DELETE', rules(`/${'e'.repeat(32)}`))).status).toBe(404);

    expect(audits('account_waf.rule.')).toEqual([
      ['account_waf.rule.create', 'ok', "Account WAF: create rule 'Admin only from the office' in 'Partner API'"],
      ['account_waf.rule.disable', 'ok', "Account WAF: disable rule 'Admin only from the office' in 'Partner API'"],
      ['account_waf.rule.move', 'ok', "Account WAF: move rule 'Admin only from the office' in 'Partner API' to position 2"],
      ['account_waf.rule.duplicate', 'ok', "Account WAF: duplicate rule 'Admin only from the office' in 'Partner API'"],
      ['account_waf.rule.update', 'ok', "Account WAF: update rule 'Admin only from the office (copy)' in 'Partner API'"],
      ['account_waf.rule.delete', 'ok', "Account WAF: delete rule 'Admin only from the office (copy)' from 'Partner API'"],
    ]);
  });

  test('deploy a ruleset to named zones, widen it, turn it off and remove it, each audited', async () => {
    const partners = await named('Partner API');
    const created = await owner.request('POST', waf(northwind.id, '/deployments'), { rulesetId: partners.id, zones: ['NorthWind.example'], description: 'Partners' });
    expect(created.status).toBe(201);
    expect(created.json.deployment).toMatchObject({
      rulesetId: partners.id, enabled: true, description: 'Partners', scope: { zones: ['northwind.example'] },
      expression: '(cf.zone.name in {"northwind.example"} and cf.zone.plan eq "ENT")',
    });
    const id = created.json.deployment.id;
    const widened = await owner.request('PATCH', waf(northwind.id, `/deployments/${id}`), { zones: null });
    expect(widened.json.deployment.scope).toEqual({ zones: null });
    const off = await owner.request('PATCH', waf(northwind.id, `/deployments/${id}`), { enabled: false });
    expect(off.json.deployment.enabled).toBe(false);
    expect((await owner.request('PATCH', waf(northwind.id, `/deployments/${id}`), {})).status).toBe(400);
    expect((await overview()).deployments.map((item: any) => [item.rulesetId, item.enabled])).toEqual([
      [(await named('Northwind baseline')).id, true], [partners.id, false],
    ]);
    expect((await owner.request('DELETE', waf(northwind.id, `/deployments/${id}`))).json).toEqual({ deleted: true, id });
    expect((await owner.request('DELETE', waf(northwind.id, `/deployments/${id}`))).status).toBe(404);
    expect((await overview()).deployments).toHaveLength(1);
    expect(audits('account_waf.deployment')).toEqual([
      ['account_waf.deployment.create', 'ok', "Account WAF: deploy 'Partner API' to northwind.example"],
      ['account_waf.deployment.update', 'ok', "Account WAF: deployment of 'Partner API': scope every Enterprise zone"],
      ['account_waf.deployment.update', 'ok', "Account WAF: deployment of 'Partner API': disabled"],
      ['account_waf.deployment.delete', 'ok', "Account WAF: remove the deployment of 'Partner API' (every Enterprise zone)"],
    ]);
  });
});
