import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-http-ddos-'));
const origin = 'http://localhost:3458';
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

let app: ReturnType<typeof createApp>;
const token = 'cf-http-ddos-test-token';
const PHASE = 'ddos_l7';
const DDOS = '4d21379b4f9f4bb088e0729962c8b3cf';
const FREE_ZONE = 'zone-ddos-free';
const PAID_ZONE = 'zone-ddos-biz';
const ENT_ZONE = 'zone-ddos-ent';
const base = (zone: string) => `/api/zones/${zone}/ddos/http`;
const RULE_A = 'a1'.repeat(16);
const RULE_B = 'b2'.repeat(16);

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
const reader = new Client();

// ---- Fake Cloudflare: the HTTP DDoS managed ruleset and one ddos_l7 entry point per zone ---------

type Rule = Record<string, unknown> & { id: string };
const calls: Array<{ method: string; path: string; body?: any }> = [];
const entrypoints = new Map<string, { id: string; rules: Rule[] }>();
let seq = 0;
const hexId = () => (++seq).toString(16).padStart(32, '0');
const envelope = (result: unknown) => Response.json({ success: true, result, errors: [], messages: [] });
const failure = (status: number, code: number, message: string) =>
  Response.json({ success: false, result: null, errors: [{ code, message }], messages: [] }, { status });

const listed = [
  { id: 'efb7b8c949ac4650a09736fc376e9aee', name: 'Cloudflare Managed Ruleset', kind: 'managed', phase: 'http_request_firewall_managed' },
  { id: DDOS, name: 'DDoS L7 ruleset', description: 'HTTP DDoS protection', kind: 'managed', phase: PHASE, version: '2150' },
];
const ddosRules = [
  { id: RULE_A, description: 'HTTP requests with unusual HTTP headers or URI path (signature #11)', action: 'ddos_dynamic', enabled: true, categories: ['unusual-requests'] },
  { id: RULE_B, description: 'HTTP requests from known botnet (signature #6)', action: 'block', enabled: true, categories: ['botnets', 'known-attack-vectors'] },
];

function stamp(rule: Record<string, unknown>, id = hexId()): Rule {
  const { position: _position, ...rest } = rule;
  return { ...rest, id, version: '1' };
}

beforeAll(async () => {
  database.openDatabase(config.dbPath);
  database.initDatabase();
  app = createApp();
  cfRateLimiter.reset();
  setCloudflareFetch(async (input, init) => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/client\/v4/, '');
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/user/tokens/verify') return envelope({ id: 'token', status: 'active' });
    if (method === 'GET' && path === '/accounts') return envelope([{ id: 'acc-ddos', name: 'DDoS account' }]);
    if (method === 'GET' && path === '/zones') {
      return envelope([
        { id: FREE_ZONE, name: 'blog.example', status: 'active', account: { id: 'acc-ddos' }, plan: { legacy_id: 'free' } },
        { id: PAID_ZONE, name: 'shop.example', status: 'active', account: { id: 'acc-ddos' }, plan: { legacy_id: 'business' } },
        { id: ENT_ZONE, name: 'bank.example', status: 'active', account: { id: 'acc-ddos' }, plan: { legacy_id: 'enterprise' } },
      ]);
    }
    const zone = /^\/zones\/(zone-ddos-[a-z]+)\//.exec(path)?.[1];
    if (!zone) return failure(404, 1001, `No route for ${method} ${path}`);
    const local = path.slice(`/zones/${zone}`.length);
    if (method === 'GET' && local === '/rulesets') {
      const own = entrypoints.get(zone);
      return envelope([...listed, ...(own ? [{ id: own.id, name: 'default', kind: 'zone', phase: PHASE }] : [])]);
    }
    if (local === `/rulesets/phases/${PHASE}/entrypoint`) {
      if (method === 'PUT') entrypoints.set(zone, { id: entrypoints.get(zone)?.id ?? hexId(), rules: body.rules.map((rule: Record<string, unknown>) => stamp(rule)) });
      const own = entrypoints.get(zone);
      return own ? envelope({ id: own.id, kind: 'zone', phase: PHASE, rules: own.rules.map((rule) => ({ ...rule })) }) : failure(404, 10003, 'Not found');
    }
    if (method === 'GET' && local === `/rulesets/${DDOS}`) return envelope({ ...listed[1], rules: ddosRules });
    const ruleOp = /^\/rulesets\/([0-9a-f]{32})\/rules(?:\/([0-9a-f]{32}))?$/.exec(local);
    const own = entrypoints.get(zone);
    if (ruleOp && own && ruleOp[1] === own.id) {
      const ruleId = ruleOp[2];
      if (method === 'POST' && !ruleId) {
        const rule = stamp(body);
        const at = body.position?.index ? body.position.index - 1 : own.rules.length;
        own.rules.splice(at, 0, rule);
      } else {
        const index = own.rules.findIndex((rule) => rule.id === ruleId);
        if (index < 0) return failure(404, 10004, 'Rule not found');
        if (method === 'PATCH') {
          own.rules[index] = stamp(body, ruleId);
          if (body.position?.index) own.rules.splice(body.position.index - 1, 0, ...own.rules.splice(index, 1));
        }
        if (method === 'DELETE') own.rules.splice(index, 1);
      }
      return envelope({ id: own.id, kind: 'zone', phase: PHASE, rules: own.rules.map((rule) => ({ ...rule })) });
    }
    return failure(404, 1001, `No route for ${method} ${path}`);
  });

  const password = 'test-password-http-ddos-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  expect((await owner.request('POST', '/api/credentials', { name: 'Test', authType: 'user_token', secret: token })).status).toBe(201);
  expect((await owner.request('POST', '/api/rbac/users', {
    email: 'reader@example.com', password, bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'zone', scopeId: PAID_ZONE }],
  })).status).toBe(201);
  expect((await reader.request('POST', '/api/auth/login', { email: 'reader@example.com', password })).status).toBe(200);
});

afterAll(() => {
  setCloudflareFetch();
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

const writes = (mark: number) => calls.slice(mark).filter((call) => call.method !== 'GET');
const rulesOf = (zone: string) => entrypoints.get(zone)?.rules ?? [];

describe('HTTP DDoS overrides', () => {
  test('reads Cloudflare\'s defaults before any override, with what the plan allows', async () => {
    const res = await owner.request('GET', base(FREE_ZONE));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      zone: { plan: 'free' }, entrypointId: null, overrides: [], otherRules: 0, advanced: false, maxOverrides: 1,
      managed: { id: DDOS, name: 'DDoS L7 ruleset', version: '2150' },
    });
    expect((await owner.request('GET', base(ENT_ZONE))).json).toMatchObject({ advanced: true, maxOverrides: 10 });
  });

  test('lists the managed ruleset\'s rules and tags to override', async () => {
    const res = await owner.request('GET', `${base(PAID_ZONE)}/rules`);
    expect(res.status).toBe(200);
    expect(res.json.rules.map((rule: any) => rule.id)).toEqual([RULE_A, RULE_B]);
    expect(res.json.categories).toEqual([{ name: 'botnets', count: 1 }, { name: 'known-attack-vectors', count: 1 }, { name: 'unusual-requests', count: 1 }]);
  });

  test('the first override creates the entry point through a snapshot-tracked PUT and applies to all requests', async () => {
    const mark = calls.length;
    const res = await owner.request('POST', `${base(FREE_ZONE)}/overrides`, {
      description: 'Calmer', overrides: { sensitivity_level: 'low', action: 'managed_challenge', rules: [{ id: RULE_A.toUpperCase(), sensitivity_level: 'eoff' }] },
    });
    expect(res.status).toBe(201);
    expect(writes(mark)).toEqual([expect.objectContaining({ method: 'PUT', path: `/zones/${FREE_ZONE}/rulesets/phases/${PHASE}/entrypoint` })]);
    expect(rulesOf(FREE_ZONE)[0]).toMatchObject({
      action: 'execute', expression: 'true', description: 'Calmer',
      action_parameters: { id: DDOS, overrides: { sensitivity_level: 'low', action: 'managed_challenge', rules: [{ id: RULE_A, sensitivity_level: 'eoff' }] } },
    });
    expect(res.json.overview.overrides).toEqual([expect.objectContaining({ description: 'Calmer', expression: 'true', position: 1 })]);
    const snapshot = database.sqlite.query<{ resource_key: string }, [string]>('SELECT resource_key FROM config_snapshots WHERE id = ?').get(res.json.snapshotId);
    expect(snapshot?.resource_key).toBe(PHASE);
    expect(audits('ddos.override.create')).toEqual([expect.objectContaining({
      status: 'ok', summary: expect.stringContaining("Add HTTP DDoS override 'Calmer' (all requests: sensitivity low, action managed_challenge, 1 rule override(s))"),
    })]);
  });

  test('without Enterprise: one override, for all requests, and no Log action', async () => {
    const mark = calls.length;
    const second = await owner.request('POST', `${base(FREE_ZONE)}/overrides`, { overrides: { sensitivity_level: 'medium' } });
    expect(second.status).toBe(422);
    expect(second.json.issues[0].code).toBe('plan_required');
    const scoped = await owner.request('POST', `${base(PAID_ZONE)}/overrides`, { expression: '(http.host eq "api.shop.example")', overrides: { sensitivity_level: 'low' } });
    expect(scoped.status).toBe(422);
    expect(scoped.json.issues[0].code).toBe('plan_required');
    const log = await owner.request('POST', `${base(PAID_ZONE)}/overrides`, { overrides: { categories: [{ category: 'botnets', action: 'log' }] } });
    expect(log.status).toBe(422);
    expect(log.json.error).toContain('Log action');
    const scopeLater = await owner.request('PATCH', `${base(FREE_ZONE)}/overrides/${rulesOf(FREE_ZONE)[0]!.id}`, { expression: '(ip.src eq 192.0.2.1)' });
    expect(scopeLater.status).toBe(422);
    expect(writes(mark)).toEqual([]);
  });

  test('validates levels and refuses the same rule or tag twice', async () => {
    expect((await owner.request('POST', `${base(PAID_ZONE)}/overrides`, { overrides: { sensitivity_level: 'highest' } })).status).toBe(400);
    expect((await owner.request('POST', `${base(PAID_ZONE)}/overrides`, { overrides: { action: 'js_challenge' } })).status).toBe(400);
    const twice = await owner.request('POST', `${base(PAID_ZONE)}/overrides`, { overrides: { rules: [{ id: RULE_A, action: 'block' }, { id: RULE_A, sensitivity_level: 'low' }] } });
    expect(twice.status).toBe(400);
    expect(twice.json.error).toContain('overridden twice');
  });

  test('updates an override in place; saving the same values changes nothing', async () => {
    const created = await owner.request('POST', `${base(PAID_ZONE)}/overrides`, { overrides: { sensitivity_level: 'medium' } });
    expect(created.status).toBe(201);
    const ruleId = created.json.overview.overrides[0].ruleId;
    const res = await owner.request('PATCH', `${base(PAID_ZONE)}/overrides/${ruleId}`, {
      description: 'Checkout traffic', overrides: { sensitivity_level: 'low', categories: [{ category: 'botnets', action: 'block' }, { category: 'unusual-requests' }] },
    });
    expect(res.status).toBe(200);
    expect(rulesOf(PAID_ZONE)).toEqual([expect.objectContaining({
      id: ruleId, description: 'Checkout traffic',
      // A tag entry that changes nothing is left out.
      action_parameters: { id: DDOS, overrides: { sensitivity_level: 'low', categories: [{ category: 'botnets', action: 'block' }] } },
    })]);
    expect(audits('ddos.override.update')).toEqual([expect.objectContaining({ summary: expect.stringContaining('sensitivity low, 1 tag override(s)') })]);
    const again = await owner.request('PATCH', `${base(PAID_ZONE)}/overrides/${ruleId}`, { description: 'Checkout traffic' });
    expect(again.json.changed).toBe(false);
    expect(audits('ddos.override.update')).toHaveLength(1);
  });

  test('Enterprise: scoped overrides go first, Log is allowed, at most ten', async () => {
    expect((await owner.request('POST', `${base(ENT_ZONE)}/overrides`, { overrides: { sensitivity_level: 'medium' } })).status).toBe(201);
    const scoped = await owner.request('POST', `${base(ENT_ZONE)}/overrides`, {
      description: 'API', expression: '(http.request.uri.path wildcard "/api/*")', overrides: { action: 'log', sensitivity_level: 'eoff' },
    });
    expect(scoped.status).toBe(201);
    expect(scoped.json.overview.overrides.map((override: any) => [override.description, override.position])).toEqual([['API', 1], ['', 2]]);
    for (let i = 0; i < 8; i++) {
      expect((await owner.request('POST', `${base(ENT_ZONE)}/overrides`, { expression: `(http.host eq "h${i}.bank.example")`, overrides: { sensitivity_level: 'low' } })).status).toBe(201);
    }
    const eleventh = await owner.request('POST', `${base(ENT_ZONE)}/overrides`, { expression: '(http.host eq "x.bank.example")', overrides: {} });
    expect(eleventh.status).toBe(422);
    expect(eleventh.json.issues[0].code).toBe('limit_reached');
  });

  test('an override behind one for all requests is flagged; it moves to the top, and overrides switch off and on', async () => {
    const list = async () => (await owner.request('GET', base(ENT_ZONE))).json.overrides as any[];
    const catchAll = (await list()).find((override) => override.expression === 'true');
    expect(catchAll.ineffective).toBe(false);
    const moved = await owner.request('PATCH', `${base(ENT_ZONE)}/overrides/${catchAll.ruleId}`, { first: true });
    expect(moved.status).toBe(200);
    expect(moved.json.overview.overrides.map((override: any) => override.ineffective)).toEqual([false, ...Array(9).fill(true)]);
    expect(audits('ddos.override.move')).toEqual([expect.objectContaining({ summary: expect.stringContaining('to the top') })]);
    const api = (await list()).find((override) => override.description === 'API');
    const first = await owner.request('PATCH', `${base(ENT_ZONE)}/overrides/${api.ruleId}`, { first: true });
    expect(first.json.overview.overrides.slice(0, 3).map((override: any) => [override.description, override.ineffective])).toEqual([['API', false], ['', false], ['', true]]);
    const off = await owner.request('PATCH', `${base(ENT_ZONE)}/overrides/${catchAll.ruleId}`, { enabled: false });
    expect(off.json.overview.overrides.every((override: any) => !override.ineffective)).toBe(true);
    expect(rulesOf(ENT_ZONE)[1]).toMatchObject({ id: catchAll.ruleId, enabled: false });
    expect(audits('ddos.override.disable')).toHaveLength(1);
    expect((await owner.request('PATCH', `${base(ENT_ZONE)}/overrides/${catchAll.ruleId}`, { enabled: true })).status).toBe(200);
    expect(audits('ddos.override.enable')).toHaveLength(1);
  });

  test('viewers read but cannot change overrides', async () => {
    expect((await reader.request('GET', base(PAID_ZONE))).status).toBe(200);
    expect((await reader.request('POST', `${base(PAID_ZONE)}/overrides`, { overrides: {} })).status).toBe(403);
    expect((await reader.request('DELETE', `${base(PAID_ZONE)}/overrides/${rulesOf(PAID_ZONE)[0]!.id}`)).status).toBe(403);
  });

  test('removing an override restores the defaults, and rolling back its snapshot restores it', async () => {
    const ruleId = rulesOf(FREE_ZONE)[0]!.id;
    const res = await owner.request('DELETE', `${base(FREE_ZONE)}/overrides/${ruleId}`);
    expect(res.status).toBe(200);
    expect(res.json.overview.overrides).toEqual([]);
    expect(audits('ddos.override.delete')).toEqual([expect.objectContaining({ summary: expect.stringContaining("Remove HTTP DDoS override 'Calmer': Cloudflare defaults apply again") })]);
    expect((await owner.request('DELETE', `${base(FREE_ZONE)}/overrides/${ruleId}`)).status).toBe(404);
    const rollback = await owner.request('POST', `/api/snapshots/${res.json.snapshotId}/rollback`);
    expect(rollback.status).toBe(200);
    expect((await owner.request('GET', base(FREE_ZONE))).json.overrides).toEqual([expect.objectContaining({
      description: 'Calmer', overrides: { sensitivity_level: 'low', action: 'managed_challenge', categories: [], rules: [{ id: RULE_A, sensitivity_level: 'eoff' }] },
    })]);
  });
});
