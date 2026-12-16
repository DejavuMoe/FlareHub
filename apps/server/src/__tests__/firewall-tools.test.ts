import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import { lockdownAddress, lockdownBody, lockdownInputSchema, lockdownUrl, serializeLockdown, serializeUaRule, uaRuleBody } from '../services/firewall-tools';

// User Agent Blocking and Zone Lockdown against the demo's fake Cloudflare (`src/demo`): Northwind Trading's account
// token, its Free scratch zone and its Pro CDN zone.
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-firewall-tools-'));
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
const free = zoneByName('northwind-labs.example');
const pro = zoneByName('northwind-cdn.example');
const uaRules = (zoneId: string) => `/api/zones/${zoneId}/firewall/ua-rules`;
const lockdowns = (zoneId: string) => `/api/zones/${zoneId}/firewall/lockdowns`;

let app: ReturnType<typeof createApp>;
const calls: string[] = [];

class Client {
  private cookie = '';

  async request(method: string, path: string, body?: unknown) {
    const headers = new Headers({ cookie: this.cookie });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await app.request(origin + path, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    this.cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? this.cookie;
    return { status: response.status, json: await response.json() as any };
  }
}

const owner = new Client();
const zoneOperator = new Client();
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

  const password = 'test-password-tools-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  const credential = await owner.request('POST', '/api/credentials', {
    name: 'Northwind', authType: northwind.credential.authType, secret: northwind.credential.secret, accountIdHint: northwind.id,
  });
  expect(credential.status).toBe(201);
  const users: Array<[Client, string, string, 'zone' | 'global', string | undefined]> = [
    [zoneOperator, 'zone-op@example.com', BUILTIN_ROLE_IDS.OPERATOR, 'zone', free.id],
    [viewer, 'viewer@example.com', BUILTIN_ROLE_IDS.VIEWER, 'global', undefined],
  ];
  for (const [client, email, roleId, scopeType, scopeId] of users) {
    expect((await owner.request('POST', '/api/rbac/users', { email, password, bindings: [{ roleId, scopeType, ...(scopeId ? { scopeId } : {}) }] })).status).toBe(201);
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
  return database.sqlite.query<{ status: string; target_scope: string; summary: string }, [string]>(
    'SELECT status, target_scope, summary FROM audit_logs WHERE action = ? ORDER BY created_at'
  ).all(action);
}

describe('parsing and serializing', () => {
  test('lockdown addresses are single IPs or the ranges Cloudflare takes', () => {
    expect(lockdownAddress(' 192.0.2.7 ')).toEqual({ target: 'ip', value: '192.0.2.7' });
    expect(lockdownAddress('2001:db8::1')).toEqual({ target: 'ip', value: '2001:db8::1' });
    expect(lockdownAddress('198.51.100.0/24')).toEqual({ target: 'ip_range', value: '198.51.100.0/24' });
    expect(lockdownAddress('10.1.0.0/16')).toEqual({ target: 'ip_range', value: '10.1.0.0/16' });
    expect(lockdownAddress('2001:db8::/48')).toEqual({ target: 'ip_range', value: '2001:db8::/48' });
    for (const bad of ['198.51.100.0/20', '192.0.2.1/32', '2001:db8::/56', 'fe80::1%eth0', 'AS64496', '192.0.2.0/24/1', '']) expect(lockdownAddress(bad)).toBeNull();
  });

  test('lockdown URLs belong to the zone and lose their scheme', () => {
    expect(lockdownUrl('https://Example.COM/Admin/*', 'example.com')).toBe('example.com/Admin/*');
    expect(lockdownUrl('*.example.com/*', 'example.com')).toBe('*.example.com/*');
    expect(lockdownUrl('staging.example.com', 'example.com')).toBe('staging.example.com');
    for (const bad of ['notexample.com/*', 'example.org/admin', 'example.com/a b', 'http://', '']) expect(lockdownUrl(bad, 'example.com')).toBeNull();

    const parsed = lockdownInputSchema('example.com').parse({ urls: ['example.com/a', 'http://example.com/a'], addresses: ['192.0.2.1', '192.0.2.1'] });
    expect(parsed).toEqual({ description: '', urls: ['example.com/a'], addresses: [{ target: 'ip', value: '192.0.2.1' }], priority: null, paused: false });
    expect(lockdownBody(parsed)).toEqual({ description: '', urls: ['example.com/a'], configurations: [{ target: 'ip', value: '192.0.2.1' }], paused: false });
    expect(lockdownInputSchema('example.com').safeParse({ urls: [], addresses: ['192.0.2.1'] }).success).toBe(false);
    expect(lockdownInputSchema('example.com').safeParse({ urls: ['example.com'], addresses: ['192.0.2.1'], id: 'x' }).success).toBe(false);
  });

  test('rules from Cloudflare keep what the UI shows', () => {
    expect(serializeUaRule({ id: 'u', mode: 'block', configuration: { target: 'ua', value: 'Bot/1' } }))
      .toEqual({ id: 'u', mode: 'block', userAgent: 'Bot/1', description: '', paused: false });
    expect(serializeUaRule({ mode: 'block' })).toBeNull();
    expect(uaRuleBody({ mode: 'challenge', userAgent: 'Bot/1', description: 'x', paused: true }, 'u'))
      .toEqual({ id: 'u', mode: 'challenge', configuration: { target: 'ua', value: 'Bot/1' }, description: 'x', paused: true });
    expect(serializeLockdown({ id: 'l', urls: ['a/*', 3], configurations: [{ target: 'ip', value: '192.0.2.1' }, null], priority: 4 }))
      .toEqual({ id: 'l', description: '', urls: ['a/*'], addresses: ['192.0.2.1'], priority: 4, paused: false, createdOn: null, modifiedOn: null });
  });
});

describe('User Agent Blocking', () => {
  test('lists the rules with the plan limit', async () => {
    const listed = await viewer.request('GET', uaRules(free.id));
    expect(listed.status).toBe(200);
    expect(listed.json).toMatchObject({ zone: { name: free.name, plan: 'free' }, limit: 10 });
    expect(listed.json.rules).toEqual([expect.objectContaining({ mode: 'challenge', userAgent: 'curl/8.4.0', paused: false })]);
    expect((await zoneOperator.request('GET', uaRules(pro.id))).status).toBe(404);
  });

  test('create, pause, edit and delete with RBAC, validation and audits', async () => {
    const path = uaRules(free.id);
    const rule = { mode: 'block', userAgent: 'Mozilla/5.0 (compatible; TestBot/1.0)', description: 'Test bot' };
    const mark = calls.length;
    expect((await viewer.request('POST', path, rule)).status).toBe(403);
    expect((await owner.request('POST', path, { ...rule, mode: 'whitelist' })).status).toBe(400);
    expect((await owner.request('POST', path, { ...rule, userAgent: '   ' })).status).toBe(400);
    expect((await owner.request('POST', path, { ...rule, userAgent: 'Bot\n1' })).status).toBe(400);
    expect((await owner.request('POST', path, { ...rule, configuration: { target: 'ua', value: 'x' } })).status).toBe(400);
    expect(calls).toHaveLength(mark);

    const created = await zoneOperator.request('POST', path, rule);
    expect(created.status).toBe(201);
    expect(created.json.rule).toMatchObject({ mode: 'block', userAgent: rule.userAgent, description: 'Test bot', paused: false });
    const id = created.json.rule.id;

    // A PUT carries the whole rule; the fake refuses one without the id in the body, as Cloudflare's schema asks.
    const paused = await zoneOperator.request('PUT', `${path}/${id}`, { ...rule, paused: true });
    expect(paused.status).toBe(200);
    expect(paused.json.rule).toMatchObject({ id, paused: true, mode: 'block' });
    const edited = await zoneOperator.request('PUT', `${path}/${id}`, { mode: 'managed_challenge', userAgent: 'TestBot/2.0', paused: false });
    expect(edited.json.rule).toEqual({ id, mode: 'managed_challenge', userAgent: 'TestBot/2.0', description: '', paused: false });
    expect((await viewer.request('PUT', `${path}/${id}`, rule)).status).toBe(403);

    const duplicate = await owner.request('POST', path, { mode: 'block', userAgent: 'curl/8.4.0' });
    expect(duplicate.status).toBe(502);
    expect(duplicate.json).toMatchObject({ cfStatus: 400, error: expect.stringContaining('duplicate_of_existing') });

    expect((await viewer.request('DELETE', `${path}/${id}`)).status).toBe(403);
    expect((await zoneOperator.request('DELETE', `${path}/${id}`)).json).toEqual({ deleted: true, id });
    expect((await owner.request('GET', path)).json.rules.some((entry: { id: string }) => entry.id === id)).toBe(false);

    const scope = 'zone:' + free.id;
    expect(audits('firewall.ua_rule.create').filter((entry) => entry.status === 'ok')).toEqual([
      { status: 'ok', target_scope: scope, summary: `Create block user agent rule for "${rule.userAgent}"` },
    ]);
    expect(audits('firewall.ua_rule.create').at(-1)).toMatchObject({ status: 'error' });
    expect(audits('firewall.ua_rule.update')).toEqual([
      { status: 'ok', target_scope: scope, summary: `Update user agent rule ${id}: block "${rule.userAgent}", paused` },
      { status: 'ok', target_scope: scope, summary: `Update user agent rule ${id}: managed_challenge "TestBot/2.0", active` },
    ]);
    expect(audits('firewall.ua_rule.delete')).toEqual([{ status: 'ok', target_scope: scope, summary: `Delete user agent rule ${id}` }]);
  });

  test('Cloudflare refuses a rule past the plan limit', async () => {
    const path = uaRules(free.id);
    const ids: string[] = [];
    for (let i = 0; i < 9; i++) {
      const created = await owner.request('POST', path, { mode: 'block', userAgent: `FillBot/${i}` });
      expect(created.status).toBe(201);
      ids.push(created.json.rule.id);
    }
    const over = await owner.request('POST', path, { mode: 'block', userAgent: 'FillBot/10' });
    expect(over.status).toBe(502);
    expect(over.json.error).toContain('limit_exceeded');
    for (const id of ids) expect((await owner.request('DELETE', `${path}/${id}`)).status).toBe(200);
  });
});

describe('Zone Lockdown', () => {
  const rule = { description: 'Admin', urls: ['https://Northwind-CDN.example/admin/*'], addresses: ['198.51.100.0/24', '203.0.113.7'] };

  test('a Free zone lists none and may not add one', async () => {
    const listed = await owner.request('GET', lockdowns(free.id));
    expect(listed.json).toEqual({ zone: { name: free.name, plan: 'free' }, limit: 0, rules: [] });
    const mark = calls.length;
    const refused = await owner.request('POST', lockdowns(free.id), { ...rule, urls: [`${free.name}/admin`] });
    expect(refused.status).toBe(400);
    expect(refused.json.error).toContain('paid plan');
    expect(calls).toHaveLength(mark);
  });

  test('create, edit and delete with RBAC, validation and audits', async () => {
    const path = lockdowns(pro.id);
    expect((await owner.request('GET', path)).json).toMatchObject({ zone: { name: pro.name, plan: 'pro' }, limit: 3, rules: [] });
    const mark = calls.length;
    expect((await viewer.request('POST', path, rule)).status).toBe(403);
    expect((await zoneOperator.request('POST', path, rule)).status).toBe(404);
    const otherZone = await owner.request('POST', path, { ...rule, urls: ['northwind.example/admin'] });
    expect(otherZone.status).toBe(400);
    expect(otherZone.json.issues[0].message).toContain(pro.name);
    expect((await owner.request('POST', path, { ...rule, addresses: ['198.51.100.0/20'] })).status).toBe(400);
    expect((await owner.request('POST', path, { ...rule, addresses: [] })).status).toBe(400);
    expect((await owner.request('POST', path, '{not json')).status).toBe(400);
    expect(calls).toHaveLength(mark);

    const created = await owner.request('POST', path, { ...rule, priority: 2 });
    expect(created.status).toBe(201);
    expect(created.json.rule).toMatchObject({
      description: 'Admin', urls: ['northwind-cdn.example/admin/*'], addresses: ['198.51.100.0/24', '203.0.113.7'], priority: 2, paused: false,
    });
    const id = created.json.rule.id;

    const edited = await owner.request('PUT', `${path}/${id}`, { ...rule, addresses: ['203.0.113.7'], priority: null, paused: true });
    expect(edited.json.rule).toMatchObject({ id, addresses: ['203.0.113.7'], priority: null, paused: true });
    expect((await viewer.request('PUT', `${path}/${id}`, rule)).status).toBe(403);
    expect((await viewer.request('DELETE', `${path}/${id}`)).status).toBe(403);
    expect((await owner.request('DELETE', `${path}/${id}`)).json).toEqual({ deleted: true, id });

    const scope = 'zone:' + pro.id;
    expect(audits('firewall.lockdown.create')).toEqual([
      { status: 'ok', target_scope: scope, summary: 'Create Zone Lockdown rule for northwind-cdn.example/admin/* allowing 2 address(es)' },
    ]);
    expect(audits('firewall.lockdown.update')).toEqual([
      { status: 'ok', target_scope: scope, summary: `Update Zone Lockdown rule ${id}: northwind-cdn.example/admin/* allowing 1 address(es), paused` },
    ]);
    expect(audits('firewall.lockdown.delete')).toEqual([{ status: 'ok', target_scope: scope, summary: `Delete Zone Lockdown rule ${id}` }]);
  });
});
