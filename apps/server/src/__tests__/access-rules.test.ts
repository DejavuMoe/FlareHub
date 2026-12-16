import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import { mergeAccessRules, serializeAccessRule } from '../services/access-rules';

// IP access rules against the demo's fake Cloudflare (`src/demo`), which the schema test keeps in step with the
// official API: Northwind Trading's account token, its Enterprise zone and its Free scratch zone.
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-access-rules-'));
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
const zoneRules = (zoneId: string) => `/api/zones/${zoneId}/firewall/access-rules`;
const accountRules = `/api/accounts/${northwind.id}/firewall/access-rules`;
const blockIp = { mode: 'block', configuration: { target: 'ip', value: '198.51.100.40' }, notes: 'test' };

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
const zoneOperator = new Client();
const accountOperator = new Client();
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

  const password = 'test-password-access-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  const credential = await owner.request('POST', '/api/credentials', {
    name: 'Northwind', authType: northwind.credential.authType, secret: northwind.credential.secret, accountIdHint: northwind.id,
  });
  expect(credential.status).toBe(201);
  const users: Array<[Client, string, string, 'zone' | 'account' | 'global', string | undefined]> = [
    [zoneOperator, 'zone-op@example.com', BUILTIN_ROLE_IDS.OPERATOR, 'zone', free.id],
    [accountOperator, 'account-op@example.com', BUILTIN_ROLE_IDS.OPERATOR, 'account', northwind.id],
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

describe('serializing IP access rules', () => {
  test('maps Cloudflare scopes and keeps one copy of an account rule', () => {
    const zoneRule = { id: 'z', mode: 'block', configuration: { target: 'ip', value: '192.0.2.1' }, scope: { type: 'zone' } };
    const inherited = { id: 'a', mode: 'challenge', configuration: { target: 'asn', value: 'AS1' }, scope: { type: 'organization' } };
    expect(serializeAccessRule(inherited, 'zone')?.scope).toBe('account');
    expect(serializeAccessRule({ ...inherited, scope: { type: 'account' } }, 'zone')?.scope).toBe('account');
    expect(serializeAccessRule({ ...inherited, scope: { type: 'user' } }, 'zone')?.scope).toBe('user');
    expect(serializeAccessRule({ ...inherited, scope: undefined }, 'account')?.scope).toBe('account');
    expect(serializeAccessRule({ mode: 'block' }, 'zone')).toBeNull();
    expect(mergeAccessRules([zoneRule, inherited], [inherited, { ...inherited, id: 'b' }]).map((rule) => `${rule.id}:${rule.scope}`))
      .toEqual(['z:zone', 'a:account', 'b:account']);
  });
});

describe('zone IP access rules', () => {
  test('list the zone and account rules with what the caller may change', async () => {
    const listed = await owner.request('GET', zoneRules(free.id));
    expect(listed.status).toBe(200);
    expect(listed.json.zone).toEqual({ name: free.name, plan: 'free' });
    expect(listed.json.account).toEqual({ id: northwind.id, name: northwind.name, listed: true, canWrite: true });
    const scopes = listed.json.rules.map((rule: { scope: string }) => rule.scope);
    expect(scopes.filter((scope: string) => scope === 'account')).toHaveLength(3);
    expect(new Set(listed.json.rules.map((rule: { id: string }) => rule.id)).size).toBe(listed.json.rules.length);

    // A zone-scoped operator reads the zone's list (which reports the account rules) but not the account.
    const mark = calls.length;
    const scoped = await zoneOperator.request('GET', zoneRules(free.id));
    expect(scoped.json.account).toEqual({ id: northwind.id, name: northwind.name, listed: false, canWrite: false });
    expect(scoped.json.rules.filter((rule: { scope: string }) => rule.scope === 'account')).toHaveLength(3);
    expect(calls.slice(mark).some((call) => call.includes('/accounts/'))).toBe(false);
    expect((await zoneOperator.request('GET', zoneRules(enterprise.id))).status).toBe(404);
    expect((await viewer.request('GET', zoneRules(free.id))).json.account.canWrite).toBe(false);
  });

  test('create, edit and delete a rule with RBAC, validation and audits', async () => {
    const path = zoneRules(free.id);
    const mark = calls.length;
    expect((await viewer.request('POST', path, blockIp)).status).toBe(403);
    expect((await owner.request('POST', path, { ...blockIp, configuration: { target: 'ip', value: 'AS1' } })).status).toBe(400);
    expect((await owner.request('POST', path, { ...blockIp, configuration: { target: 'ip_range', value: '198.51.100.0/20' } })).status).toBe(400);
    expect((await owner.request('POST', path, { ...blockIp, extra: true })).status).toBe(400);
    // Blocking a country is Enterprise-only: refused here before Cloudflare is asked.
    const country = await owner.request('POST', path, { mode: 'block', configuration: { target: 'country', value: 'cn' } });
    expect(country.status).toBe(400);
    expect(country.json.error).toContain('Enterprise');
    expect(calls).toHaveLength(mark);

    const created = await zoneOperator.request('POST', path, blockIp);
    expect(created.status).toBe(201);
    expect(created.json.rule).toMatchObject({ mode: 'block', target: 'ip', value: '198.51.100.40', notes: 'test', scope: 'zone' });
    const id = created.json.rule.id;

    expect((await owner.request('PATCH', `${path}/${id}`, {})).status).toBe(400);
    expect((await owner.request('PATCH', `${path}/${id}`, { mode: 'deny' })).status).toBe(400);
    expect((await owner.request('PATCH', `${path}/${id}`, { configuration: { target: 'ip', value: '192.0.2.1' } })).status).toBe(400);
    expect((await viewer.request('PATCH', `${path}/${id}`, { mode: 'challenge' })).status).toBe(403);
    const edited = await zoneOperator.request('PATCH', `${path}/${id}`, { mode: 'managed_challenge', notes: '  edited  ' });
    expect(edited.json.rule).toMatchObject({ id, mode: 'managed_challenge', notes: 'edited', value: '198.51.100.40' });
    const cleared = await zoneOperator.request('PATCH', `${path}/${id}`, { notes: '' });
    expect(cleared.json.rule).toMatchObject({ mode: 'managed_challenge', notes: '' });

    expect((await viewer.request('DELETE', `${path}/${id}`)).status).toBe(403);
    expect((await zoneOperator.request('DELETE', `${path}/${id}`)).json).toEqual({ deleted: true, id });
    expect((await owner.request('GET', path)).json.rules.some((rule: { id: string }) => rule.id === id)).toBe(false);

    const scope = 'zone:' + free.id;
    expect(audits('firewall.access_rule.create')).toEqual([{ status: 'ok', target_scope: scope, summary: `Create block IP access rule for 198.51.100.40 on ${free.name}` }]);
    expect(audits('firewall.access_rule.update')).toEqual([
      { status: 'ok', target_scope: scope, summary: `Update IP access rule ${id} on ${free.name}: action managed_challenge, notes "edited"` },
      { status: 'ok', target_scope: scope, summary: `Update IP access rule ${id} on ${free.name}: notes cleared` },
    ]);
    expect(audits('firewall.access_rule.delete')).toEqual([{ status: 'ok', target_scope: scope, summary: `Delete IP access rule ${id} on ${free.name}` }]);
  });

  test('an Enterprise zone may block a country; Cloudflare errors are audited', async () => {
    const path = zoneRules(enterprise.id);
    const created = await owner.request('POST', path, { mode: 'block', configuration: { target: 'country', value: 'kp' } });
    expect(created.status).toBe(201);
    expect(created.json.rule).toMatchObject({ target: 'country', value: 'KP', scope: 'zone' });
    const duplicate = await owner.request('POST', path, { mode: 'challenge', configuration: { target: 'country', value: 'KP' } });
    expect(duplicate.status).toBe(502);
    expect(duplicate.json).toMatchObject({ cfStatus: 400, error: expect.stringContaining('duplicate_of_existing') });
    expect(audits('firewall.access_rule.create').at(-1)).toMatchObject({ status: 'error', target_scope: 'zone:' + enterprise.id });
    expect((await owner.request('DELETE', `${path}/${created.json.rule.id}`)).status).toBe(200);
  });
});

describe('account IP access rules', () => {
  test('need the account: a zone-scoped binding never reaches them', async () => {
    expect((await zoneOperator.request('GET', accountRules)).status).toBe(404);
    expect((await zoneOperator.request('POST', accountRules, blockIp)).status).toBe(404);
    expect((await viewer.request('POST', accountRules, blockIp)).status).toBe(403);
    const listed = await viewer.request('GET', accountRules);
    expect(listed.json.account).toEqual({ id: northwind.id, name: northwind.name });
    expect(listed.json.rules.every((rule: { scope: string }) => rule.scope === 'account')).toBe(true);
  });

  test('create, edit and delete a rule that every zone of the account then lists', async () => {
    const created = await accountOperator.request('POST', accountRules, { mode: 'challenge', configuration: { target: 'asn', value: 'as64499' }, notes: 'Noisy network' });
    expect(created.status).toBe(201);
    expect(created.json.rule).toMatchObject({ mode: 'challenge', target: 'asn', value: 'AS64499', scope: 'account' });
    const id = created.json.rule.id;
    for (const zone of [free, enterprise]) {
      const rules = (await owner.request('GET', zoneRules(zone.id))).json.rules.filter((rule: { id: string }) => rule.id === id);
      expect(rules).toEqual([expect.objectContaining({ id, scope: 'account' })]);
    }
    // An account may hold a country block; the Enterprise check only guards a zone's own rules.
    const country = await accountOperator.request('POST', accountRules, { mode: 'block', configuration: { target: 'country', value: 'T1' } });
    expect(country.status).toBe(201);

    const edited = await accountOperator.request('PATCH', `${accountRules}/${id}`, { mode: 'block' });
    expect(edited.json.rule).toMatchObject({ id, mode: 'block', notes: 'Noisy network' });
    expect((await zoneOperator.request('PATCH', `${accountRules}/${id}`, { mode: 'challenge' })).status).toBe(404);
    expect((await accountOperator.request('DELETE', `${accountRules}/${id}`)).json).toEqual({ deleted: true, id });
    expect((await accountOperator.request('DELETE', `${accountRules}/${country.json.rule.id}`)).status).toBe(200);
    expect((await owner.request('GET', accountRules)).json.rules.some((rule: { id: string }) => rule.id === id)).toBe(false);

    const scope = 'account:' + northwind.id;
    expect(audits('firewall.access_rule.update').filter((entry) => entry.target_scope === scope)).toEqual([
      { status: 'ok', target_scope: scope, summary: `Update IP access rule ${id} on every zone of ${northwind.name}: action block` },
    ]);
    expect(audits('firewall.access_rule.delete').filter((entry) => entry.target_scope === scope)).toHaveLength(2);
  });
});
