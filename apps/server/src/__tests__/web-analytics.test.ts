import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import { CreateRumSiteSchema, RumRuleSchema } from '@flarehub/shared';
import { serializeSite } from '../services/web-analytics';

// Web Analytics sites against the demo's fake Cloudflare (`src/demo`): Northwind has two injected zone sites (one
// skipping EU visitors) and one manual host site.
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-web-analytics-'));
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
const labs = zoneByName('northwind-labs.example');
const base = `/api/accounts/${northwind.id}/web-analytics`;

let app: ReturnType<typeof createApp>;
const calls: string[] = [];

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
    return dispatch(input, init);
  });

  const password = 'test-password-rum-1';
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

function audits(action: string) {
  return database.sqlite.query<{ status: string; summary: string }, [string]>(
    'SELECT status, summary FROM audit_logs WHERE action = ? ORDER BY created_at'
  ).all(action);
}

describe('schemas and serialization', () => {
  test('a site is a zone or a host; rule paths start at the root', () => {
    expect(CreateRumSiteSchema.parse({ kind: 'host', host: ' Status.Example.COM ' })).toEqual({ kind: 'host', host: 'status.example.com' });
    expect(CreateRumSiteSchema.safeParse({ kind: 'host', host: 'not a host' }).success).toBe(false);
    expect(CreateRumSiteSchema.safeParse({ kind: 'zone', zoneTag: 'z', host: 'x.test' }).success).toBe(false);
    expect(RumRuleSchema.parse({ host: 'a.test', paths: ['*', '/blog/*'] })).toEqual({ host: 'a.test', paths: ['*', '/blog/*'], inclusive: true, isPaused: false });
    expect(RumRuleSchema.safeParse({ host: 'a.test', paths: ['blog'] }).success).toBe(false);
    expect(RumRuleSchema.safeParse({ host: 'a.test', paths: [] }).success).toBe(false);
  });

  test('sites take their name from the ruleset zone or the host; rules sort by priority', () => {
    const site = serializeSite({
      site_tag: 's', auto_install: true, snippet: '<script>', ruleset: { id: 'r', enabled: false, zone_name: 'a.test', zone_tag: 'z' },
      rules: [{ id: 'b', host: 'a.test', paths: ['/x'], priority: 2 }, { id: 'a', host: 'a.test', paths: ['*'], priority: 1, inclusive: false }],
    });
    expect(site).toMatchObject({ name: 'a.test', zoneTag: 'z', enabled: false, rulesetId: 'r' });
    expect(site!.rules.map((rule) => [rule.id, rule.inclusive])).toEqual([['a', false], ['b', true]]);
    expect(serializeSite({ site_tag: 't', host: 'h.test' })).toMatchObject({ name: 'h.test', autoInstall: false, enabled: true, rulesetId: null });
  });
});

describe('web analytics', () => {
  test('the overview lists sites and which zones already have one', async () => {
    const res = await viewer.request('GET', base);
    expect(res.status).toBe(200);
    expect(res.json.sites.map((site: any) => [site.name, site.autoInstall])).toEqual([
      ['northwind.example', true], ['northwind-docs.example', true], ['status.northwind.io', false],
    ]);
    expect(res.json.sites[0].rules).toHaveLength(2);
    expect(res.json.sites[0].snippet).toContain('cloudflareinsights');
    expect(res.json.sites[1].lite).toBe(true);
    const apex = res.json.zones.find((zone: any) => zone.name === 'northwind.example');
    expect(apex.siteTag).toBe(res.json.sites[0].siteTag);
    expect(res.json.zones.find((zone: any) => zone.name === 'northwind-labs.example').siteTag).toBeNull();
  });

  test('sites are added for a zone or a host; a zone takes one site', async () => {
    expect((await viewer.request('POST', `${base}/sites`, { kind: 'host', host: 'blog.example.org' })).status).toBe(403);
    const zone = await operator.request('POST', `${base}/sites`, { kind: 'zone', zoneTag: labs.id });
    expect(zone.status).toBe(201);
    expect(zone.json.site).toMatchObject({ name: 'northwind-labs.example', autoInstall: true, enabled: true });
    const again = await operator.request('POST', `${base}/sites`, { kind: 'zone', zoneTag: labs.id });
    expect(again.status).toBe(400);
    expect(again.json.issues[0]).toMatchObject({ path: 'zoneTag', params: { key: 'taken' } });
    const foreign = await operator.request('POST', `${base}/sites`, { kind: 'zone', zoneTag: 'f'.repeat(32) });
    expect(foreign.json.issues[0]).toMatchObject({ path: 'zoneTag', params: { key: 'required' } });
    const host = await operator.request('POST', `${base}/sites`, { kind: 'host', host: 'Blog.Example.org' });
    expect(host.status).toBe(201);
    expect(host.json.site).toMatchObject({ name: 'blog.example.org', autoInstall: false, rulesetId: null });
    expect(audits('web_analytics.site.create').map((a) => a.summary)).toEqual([
      'Added Web Analytics site northwind-labs.example', 'Added Web Analytics site blog.example.org',
    ]);
  });

  test('injection and EU visitors are switched on injected sites only', async () => {
    const sites = (await viewer.request('GET', base)).json.sites;
    const apex = sites[0];
    const manual = sites.find((site: any) => site.name === 'status.northwind.io');
    const off = await operator.request('PATCH', `${base}/sites/${apex.siteTag}`, { enabled: false, lite: true });
    expect(off.status).toBe(200);
    expect(off.json.site).toMatchObject({ enabled: false, lite: true, name: 'northwind.example' });
    expect((await operator.request('PATCH', `${base}/sites/${manual.siteTag}`, { enabled: false })).status).toBe(400);
    expect((await operator.request('PATCH', `${base}/sites/${manual.siteTag}`, { autoInstall: true })).status).toBe(400);
    expect((await operator.request('PATCH', `${base}/sites/${apex.siteTag}`, {})).status).toBe(400);
    expect(audits('web_analytics.site.update').at(-1)!.summary).toBe('Web Analytics site northwind.example: injection off, skip EU visitors');
  });

  test('rules are added, changed and deleted on injected sites', async () => {
    const sites = (await viewer.request('GET', base)).json.sites;
    const apex = sites[0];
    const manual = sites.find((site: any) => site.name === 'status.northwind.io');
    expect((await operator.request('POST', `${base}/sites/${manual.siteTag}/rules`, { host: 'status.northwind.io', paths: ['*'] })).status).toBe(400);
    const created = await operator.request('POST', `${base}/sites/${apex.siteTag}/rules`, { host: 'www.northwind.example', paths: ['/blog/*'] });
    expect(created.status).toBe(201);
    expect(created.json.rule).toMatchObject({ host: 'www.northwind.example', paths: ['/blog/*'], inclusive: true, priority: 3 });
    const paused = await operator.request('PUT', `${base}/sites/${apex.siteTag}/rules/${created.json.rule.id}`, {
      host: 'www.northwind.example', paths: ['/blog/*'], inclusive: false, isPaused: true,
    });
    expect(paused.json.rule).toMatchObject({ inclusive: false, isPaused: true });
    expect((await operator.request('PUT', `${base}/sites/${apex.siteTag}/rules/nope`, { host: 'a.test', paths: ['*'] })).status).toBe(404);
    expect((await operator.request('DELETE', `${base}/sites/${apex.siteTag}/rules/${created.json.rule.id}`)).status).toBe(204);
    const after = (await viewer.request('GET', `${base}/sites/${apex.siteTag}`)).json.site;
    expect(after.rules).toHaveLength(2);
    expect(audits('web_analytics.rule.delete')[0]!.summary).toBe('Web Analytics northwind.example: deleted rule exclude www.northwind.example/blog/*');
  });

  test('a site is deleted', async () => {
    const sites = (await viewer.request('GET', base)).json.sites;
    const manual = sites.find((site: any) => site.name === 'status.northwind.io');
    expect((await viewer.request('DELETE', `${base}/sites/${manual.siteTag}`)).status).toBe(403);
    expect((await operator.request('DELETE', `${base}/sites/${manual.siteTag}`)).status).toBe(204);
    expect((await viewer.request('GET', base)).json.sites.some((site: any) => site.siteTag === manual.siteTag)).toBe(false);
    expect((await viewer.request('GET', `${base}/sites/${manual.siteTag}`)).status).toBe(404);
  });
});
