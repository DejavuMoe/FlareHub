import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

// Custom errors against the demo's fake Cloudflare (`src/demo`): northwind.example (Enterprise, two assets, three
// custom error rules, one serving `branded_5xx`), northwind-cdn.example (Pro, none) and northwind-labs.example (Free).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-custom-errors-'));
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
const { validateRuleset } = await import('../services/rulesets');

const northwind = accountByKey('northwind');
const enterprise = zoneByName('northwind.example');
const pro = zoneByName('northwind-cdn.example');
const free = zoneByName('northwind-labs.example');
const assets = (zoneId: string, name = '') => `/api/zones/${zoneId}/error-assets${name ? '/' + name : ''}`;
const rules = (zoneId: string) => `/api/zones/${zoneId}/rulesets/http_custom_errors/rules`;
const pages = (zoneId: string, id = '') => `/api/zones/${zoneId}/error-pages${id ? '/' + id : ''}`;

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

  const password = 'test-password-errors-1';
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

describe('custom error assets', () => {
  test('list assets with the rules serving them; Free zones have none and ask nothing', async () => {
    const res = await viewer.request('GET', assets(enterprise.id));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ plan: 'enterprise', limit: 300 });
    expect(res.json.assets.map((a: any) => a.name)).toEqual(['branded_5xx', 'maintenance_window']);
    expect(res.json.assets[0]).toMatchObject({ url: 'https://northwind.example/errors/5xx.html', size_bytes: expect.any(Number) });
    expect(res.json.uses).toEqual([{ asset: 'branded_5xx', ruleId: expect.any(String), description: 'Branded page for origin errors', enabled: true }]);

    calls.length = 0;
    const none = await viewer.request('GET', assets(free.id));
    expect(none.json).toEqual({ plan: 'free', limit: 0, assets: [], uses: [] });
    expect(calls.filter((call) => call.includes('custom_pages') || call.includes('http_custom_errors'))).toEqual([]);
  });

  test('writes need rights, a paid plan, a valid name and URL and a free name', async () => {
    const page = { name: 'outage', description: '', url: 'https://northwind.example/outage.html' };
    expect((await viewer.request('POST', assets(enterprise.id), page)).status).toBe(403);
    const onFree = await owner.request('POST', assets(free.id), page);
    expect([onFree.status, onFree.json.code]).toEqual([422, 'plan_required']);
    expect(issuesOf((await owner.request('POST', assets(enterprise.id), { ...page, name: 'bad-name' })).json)).toEqual([['name', 'assetName']]);
    expect(issuesOf((await owner.request('POST', assets(enterprise.id), { ...page, url: 'ftp://northwind.example/x' })).json)).toEqual([['url', 'webUrl']]);
    const taken = await owner.request('POST', assets(enterprise.id), { ...page, name: 'branded_5xx' });
    expect([taken.status, issuesOf(taken.json)]).toEqual([400, [['name', 'taken']]]);
    expect(audits('error_asset.create')).toEqual([]);
  });

  test('create, fetch again, point elsewhere and delete; an asset a rule serves stays', async () => {
    const created = await owner.request('POST', assets(pro.id), { name: 'outage', description: 'Outage notice', url: 'https://northwind-cdn.example/outage.html' });
    expect(created.status).toBe(201);
    expect(created.json.asset).toMatchObject({ name: 'outage', description: 'Outage notice', size_bytes: expect.any(Number) });
    const unreachable = await owner.request('POST', assets(pro.id), { name: 'gone', url: 'https://pages.invalid/x.html' });
    expect([unreachable.status, unreachable.json.code]).toEqual([422, 'asset_fetch_failed']);

    expect((await owner.request('PUT', assets(pro.id, 'outage'), { description: 'Outage notice', url: 'https://northwind-cdn.example/outage.html' })).status).toBe(200);
    expect((await owner.request('PUT', assets(pro.id, 'outage'), { description: 'Outage notice', url: 'https://northwind-cdn.example/outage-v2.html' })).status).toBe(200);
    expect((await owner.request('PUT', assets(pro.id, 'missing'), { url: 'https://northwind-cdn.example/x.html' })).status).toBe(404);

    const inUse = await owner.request('DELETE', assets(enterprise.id, 'branded_5xx'));
    expect([inUse.status, inUse.json.code, inUse.json.rules]).toEqual([409, 'asset_in_use', ['Branded page for origin errors']]);
    expect((await owner.request('DELETE', assets(pro.id, 'outage'))).json).toEqual({ deleted: true, name: 'outage' });
    expect((await owner.request('GET', assets(pro.id))).json.assets).toEqual([]);

    expect(audits('error_asset.create').map((a) => [a.status, a.summary.replace(/: Cloudflare could not store the page.*/, '')])).toEqual([
      ['ok', 'Create custom error asset outage on northwind-cdn.example from https://northwind-cdn.example/outage.html'],
      ['error', 'Create custom error asset gone on northwind-cdn.example from https://pages.invalid/x.html failed'],
    ]);
    expect(audits('error_asset.update').map((a) => a.summary)).toEqual([
      'Fetch custom error asset outage on northwind-cdn.example again from https://northwind-cdn.example/outage.html',
      'Point custom error asset outage on northwind-cdn.example at https://northwind-cdn.example/outage-v2.html (was https://northwind-cdn.example/outage.html)',
    ]);
    expect(audits('error_asset.delete').map((a) => a.summary)).toEqual(['Delete custom error asset outage from northwind-cdn.example']);
  });
});

describe('custom error rules', () => {
  const inline = { content: '{"error": "unavailable", "ray": "::RAY_ID::"}', content_type: 'application/json' };

  test('the phase is listed with the plan limit; Free zones may hold none', async () => {
    const overview = (await viewer.request('GET', `/api/zones/${enterprise.id}/rulesets`)).json;
    expect(overview.phases.find((p: any) => p.phase === 'http_custom_errors')).toMatchObject({ used: 3, limit: 300 });
    const onFree = await owner.request('POST', rules(free.id), { rule: { expression: 'http.response.code eq 500', action: 'serve_error', action_parameters: inline } });
    expect(onFree.status).toBe(422);
    expect(onFree.json.issues.map((i: any) => i.code)).toEqual(['quota_exceeded']);
  });

  test('serve_error needs an asset or a body of a known type, a status from 400 to 999 and at most 10 KB', () => {
    const rule = (params: Record<string, unknown>, action = 'serve_error') => ({ expression: 'http.response.code ge 500', action, action_parameters: params });
    const messages = (params: Record<string, unknown>, action?: string) =>
      validateRuleset('http_custom_errors', 'pro', [rule(params, action)]).map((issue) => issue.message.replace(/^.*?: /, ''));
    expect(messages(inline)).toEqual([]);
    expect(messages({ asset_name: 'branded_5xx', content_type: 'text/html', status_code: 503 })).toEqual([]);
    expect(messages(inline, 'block')).toEqual([`custom error rules use the 'serve_error' action`]);
    expect(messages({ ...inline, asset_name: 'branded_5xx' })).toEqual([`set either 'asset_name' or 'content'`]);
    expect(messages({ content_type: 'text/html' })).toEqual([`set either 'asset_name' or 'content'`]);
    expect(messages({ ...inline, content_type: 'text/css' })).toEqual([`'content_type' must be one of text/html, text/plain, application/json, text/xml`]);
    expect(messages({ ...inline, status_code: 302 })).toEqual([`'status_code' must be a whole number from 400 to 999`]);
    expect(messages({ ...inline, content: 'x'.repeat(10 * 1024 + 1) })).toEqual(['the inline response is larger than 10 KB']);
  });

  test('a Pro zone serves an inline body; an invalid rule is refused before Cloudflare', async () => {
    const created = await owner.request('POST', rules(pro.id), {
      rule: { description: 'API errors as JSON', expression: 'starts_with(http.request.uri.path, "/api/") and http.response.code ge 500', action: 'serve_error', action_parameters: { ...inline, status_code: 503 } },
    });
    expect(created.status).toBe(201);
    expect(created.json.rule).toMatchObject({ action: 'serve_error', action_parameters: { ...inline, status_code: 503 } });
    calls.length = 0;
    const invalid = await owner.request('POST', rules(pro.id), { rule: { expression: 'http.response.code eq 404', action: 'serve_error', action_parameters: { content_type: 'text/html' } } });
    expect(invalid.status).toBe(422);
    expect(calls.filter((call) => !call.startsWith('GET'))).toEqual([]);
  });

  test('a rule may only serve an asset the zone holds, also when the phase is replaced whole', async () => {
    const serve = (asset: string) => ({ description: 'Branded 503', expression: 'http.response.code eq 503', action: 'serve_error', action_parameters: { asset_name: asset, content_type: 'text/html' } });
    calls.length = 0;
    const missing = await owner.request('POST', rules(enterprise.id), { rule: serve('no_such_page') });
    expect(missing.status).toBe(422);
    expect(missing.json.issues.map((i: any) => i.message)).toEqual([`New rule ('Branded 503'): custom error asset 'no_such_page' does not exist on this zone`]);
    const replaced = await owner.request('PUT', `/api/zones/${enterprise.id}/rulesets/http_custom_errors`, { rules: [serve('branded_5xx'), serve('gone_page')] });
    expect(replaced.status).toBe(422);
    expect(replaced.json.issues.map((i: any) => [i.ruleIndex, i.message])).toEqual([[1, `Rule #2 ('Branded 503'): custom error asset 'gone_page' does not exist on this zone`]]);
    expect(calls.filter((call) => !call.startsWith('GET'))).toEqual([]);

    const served = await owner.request('POST', rules(enterprise.id), { rule: serve('maintenance_window') });
    expect(served.status).toBe(201);
    const pointed = await owner.request('PATCH', `${rules(enterprise.id)}/${served.json.rule.id}`, { rule: { action_parameters: { asset_name: 'gone_page', content_type: 'text/html' } } });
    expect(pointed.status).toBe(422);
    expect((await owner.request('DELETE', `${rules(enterprise.id)}/${served.json.rule.id}`)).status).toBe(200);
  });
});

describe('error pages', () => {
  test('list the pages in display order with their state and required token; Free zones ask nothing', async () => {
    const res = await viewer.request('GET', pages(enterprise.id));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ plan: 'enterprise', available: true });
    expect(res.json.pages.map((p: any) => p.id)).toEqual([
      '500_errors', '1000_errors', 'waf_block', 'ip_block', 'ratelimit_block',
      'managed_challenge', 'basic_challenge', 'waf_challenge', 'country_challenge', 'under_attack',
    ]);
    expect(res.json.pages[0]).toMatchObject({
      state: 'customized', url: 'https://northwind.example/errors/cloudflare-5xx.html', required_tokens: ['::CLOUDFLARE_ERROR_500S_BOX::'],
    });
    expect(res.json.pages.find((p: any) => p.id === 'under_attack')).toMatchObject({ state: 'default', required_tokens: ['::IM_UNDER_ATTACK_BOX::'] });

    calls.length = 0;
    expect((await viewer.request('GET', pages(free.id))).json).toEqual({ plan: 'free', available: false, pages: [] });
    expect(calls.filter((call) => call.includes('custom_pages'))).toEqual([]);
  });

  test('writes need rights, a paid plan, a known page and a web URL for a custom page', async () => {
    const custom = { state: 'customized', url: 'https://northwind-cdn.example/errors/blocked.html' };
    expect((await viewer.request('PUT', pages(pro.id, 'waf_block'), custom)).status).toBe(403);
    const onFree = await owner.request('PUT', pages(free.id, 'waf_block'), custom);
    expect([onFree.status, onFree.json.code]).toEqual([422, 'plan_required']);
    expect((await owner.request('PUT', pages(pro.id, 'teapot'), custom)).status).toBe(404);
    expect(issuesOf((await owner.request('PUT', pages(pro.id, 'waf_block'), { state: 'customized', url: '' })).json)).toEqual([['url', 'webUrl']]);
    expect(issuesOf((await owner.request('PUT', pages(pro.id, 'waf_block'), { state: 'customized', url: 'ftp://x/y' })).json)).toEqual([['url', 'webUrl']]);
    expect(audits('error_page.update')).toEqual([]);
  });

  test('use a custom page, fetch it again, point it elsewhere and return to the default page', async () => {
    const url = 'https://northwind-cdn.example/errors/blocked.html';
    const used = await owner.request('PUT', pages(pro.id, 'waf_block'), { state: 'customized', url });
    expect([used.status, used.json.changed, used.json.page.state, used.json.page.url]).toEqual([200, true, 'customized', url]);
    expect((await owner.request('PUT', pages(pro.id, 'waf_block'), { state: 'customized', url })).status).toBe(200);
    expect((await owner.request('PUT', pages(pro.id, 'waf_block'), { state: 'customized', url: url + '?v=2' })).status).toBe(200);
    const unreachable = await owner.request('PUT', pages(pro.id, 'ip_block'), { state: 'customized', url: 'https://pages.invalid/x.html' });
    expect([unreachable.status, unreachable.json.code]).toEqual([422, 'page_fetch_failed']);

    calls.length = 0;
    const reset = await owner.request('PUT', pages(pro.id, 'waf_block'), { state: 'default' });
    expect([reset.status, reset.json.page.state, reset.json.page.url]).toEqual([200, 'default', url + '?v=2']);
    expect(calls).toContain(`PUT /zones/${pro.id}/custom_pages/waf_block`);
    calls.length = 0;
    const again = await owner.request('PUT', pages(pro.id, 'waf_block'), { state: 'default' });
    expect([again.status, again.json.changed]).toEqual([200, false]);
    expect(calls.filter((call) => !call.startsWith('GET'))).toEqual([]);

    expect(audits('error_page.update').map((a) => [a.status, a.summary.replace(/: Cloudflare could not use the page.*/, '')])).toEqual([
      ['ok', `Use the custom waf_block page from ${url} on northwind-cdn.example`],
      ['ok', `Fetch the custom waf_block page on northwind-cdn.example again from ${url}`],
      ['ok', `Point the custom waf_block page on northwind-cdn.example at ${url}?v=2 (was ${url})`],
      ['error', 'Use the custom ip_block page from https://pages.invalid/x.html on northwind-cdn.example failed'],
      ['ok', "Restore Cloudflare's default waf_block page on northwind-cdn.example"],
    ]);
  });
});
