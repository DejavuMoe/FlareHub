import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-managed-waf-'));
const origin = 'http://localhost:3457';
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
const token = 'cf-managed-waf-test-token';
const PHASE = 'http_request_firewall_managed';
const CLOUDFLARE = 'efb7b8c949ac4650a09736fc376e9aee';
const OWASP = '4814384a9e5d4991b9815dcfc25d2f1f';
const SCORE_RULE = '6179ae15870a4bb7b2d480d4843b323c';
const FREE = '77454fe2d30c4220b5701f6fdfb893ba';
const PAID_ZONE = 'zone-waf';
const FREE_ZONE = 'zone-waf-free';
const base = (zone = PAID_ZONE) => `/api/zones/${zone}/waf/managed`;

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

// ---- Fake Cloudflare: managed rulesets and one managed-phase entry point per zone --------------

type Rule = Record<string, unknown> & { id: string };
const calls: Array<{ method: string; path: string; body?: any }> = [];
const entrypoints = new Map<string, { id: string; rules: Rule[] }>(); // zone → managed phase entry point
let seq = 0;
const hexId = () => (++seq).toString(16).padStart(32, '0');
const envelope = (result: unknown) => Response.json({ success: true, result, errors: [], messages: [] });
const failure = (status: number, code: number, message: string) =>
  Response.json({ success: false, result: null, errors: [{ code, message }], messages: [] }, { status });

const managed = [
  { id: CLOUDFLARE, name: 'Cloudflare Managed Ruleset', kind: 'managed', phase: PHASE, version: '90' },
  { id: OWASP, name: 'Cloudflare OWASP Core Ruleset', kind: 'managed', phase: PHASE, version: '40' },
  { id: FREE, name: 'Cloudflare Free Managed Ruleset', kind: 'managed', phase: PHASE, version: '30' },
  { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', name: 'DDoS L7', kind: 'managed', phase: 'ddos_l7', version: '1' },
];
const cfRules = [
  { id: 'b'.repeat(32), description: 'Log4j Headers', action: 'block', enabled: true, categories: ['log4j', 'rce'] },
  { id: 'c'.repeat(32), description: 'WordPress - XSS', action: 'block', enabled: true, categories: ['wordpress', 'xss'] },
  { id: 'd'.repeat(32), description: 'PHP - Dangerous Functions', action: 'log', enabled: false, categories: ['php', 'rce'] },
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
    if (method === 'GET' && path === '/accounts') return envelope([{ id: 'acc-waf', name: 'WAF account' }]);
    if (method === 'GET' && path === '/zones') {
      return envelope([
        { id: PAID_ZONE, name: 'shop.example', status: 'active', account: { id: 'acc-waf' }, plan: { legacy_id: 'business' } },
        { id: FREE_ZONE, name: 'blog.example', status: 'active', account: { id: 'acc-waf' }, plan: { legacy_id: 'free' } },
      ]);
    }
    const zone = /^\/zones\/(zone-waf(?:-free)?)\//.exec(path)?.[1];
    if (!zone) return failure(404, 1001, `No route for ${method} ${path}`);
    const local = path.slice(`/zones/${zone}`.length);
    if (method === 'GET' && local === '/rulesets') {
      const own = entrypoints.get(zone);
      return envelope([...managed, ...(own ? [{ id: own.id, name: 'default', kind: 'zone', phase: PHASE }] : [])]);
    }
    if (local === `/rulesets/phases/${PHASE}/entrypoint`) {
      if (method === 'PUT') entrypoints.set(zone, { id: entrypoints.get(zone)?.id ?? hexId(), rules: body.rules.map((rule: Record<string, unknown>) => stamp(rule)) });
      const own = entrypoints.get(zone);
      return own ? envelope({ id: own.id, kind: 'zone', phase: PHASE, rules: own.rules.map((rule) => ({ ...rule })) }) : failure(404, 10003, 'Not found');
    }
    if (method === 'GET' && local === `/rulesets/${CLOUDFLARE}`) return envelope({ ...managed[0], rules: cfRules });
    if (method === 'GET' && local === `/rulesets/${entrypoints.get(zone)?.id}`) return envelope({ id: entrypoints.get(zone)!.id, kind: 'zone', rules: [] });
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

  const password = 'test-password-managed-waf-1';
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
const rulesOf = (zone = PAID_ZONE) => entrypoints.get(zone)?.rules ?? [];

describe('WAF managed rules', () => {
  test('lists the phase\'s managed rulesets with what the plan may deploy, before anything is deployed', async () => {
    const res = await owner.request('GET', base(FREE_ZONE));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ zone: { plan: 'free' }, entrypointId: null, deployments: [], exceptions: [], otherRules: 0, regexAllowed: false });
    expect(res.json.rulesets.map((ruleset: any) => [ruleset.key, ruleset.available])).toEqual([['cloudflare', false], ['owasp', false], ['free', true]]);
  });

  test('refuses a ruleset the zone\'s plan does not include, before calling Cloudflare', async () => {
    const mark = calls.length;
    const res = await owner.request('PUT', `${base(FREE_ZONE)}/deployments/${CLOUDFLARE}`, {});
    expect(res.status).toBe(422);
    expect(res.json.issues[0].code).toBe('plan_required');
    expect(writes(mark)).toEqual([]);
  });

  test('the first deployment creates the entry point through a snapshot-tracked PUT; OWASP starts at paranoia level 1', async () => {
    const mark = calls.length;
    const res = await owner.request('PUT', `${base()}/deployments/${OWASP}`, {});
    expect(res.status).toBe(200);
    expect(writes(mark)).toEqual([expect.objectContaining({ method: 'PUT', path: `/zones/${PAID_ZONE}/rulesets/phases/${PHASE}/entrypoint` })]);
    expect(res.json.overview.deployments).toEqual([expect.objectContaining({
      rulesetId: OWASP, name: 'Cloudflare OWASP Core Ruleset', enabled: true, expression: 'true', position: 1,
      owasp: { paranoiaLevel: 1, scoreThreshold: null, action: null },
    })]);
    expect(rulesOf()[0]).toMatchObject({
      action: 'execute', expression: 'true',
      action_parameters: { id: OWASP, overrides: { categories: [2, 3, 4].map((level) => ({ category: `paranoia-level-${level}`, enabled: false })) } },
    });
    const snapshot = database.sqlite.query<{ resource_key: string }, [string]>('SELECT resource_key FROM config_snapshots WHERE id = ?').get(res.json.snapshotId);
    expect(snapshot?.resource_key).toBe(PHASE);
    expect(audits('waf.managed.deploy')).toEqual([expect.objectContaining({ status: 'ok', summary: expect.stringContaining('Deploy Cloudflare OWASP Core Ruleset (PL1') })]);
  });

  test('deploys more rulesets after the first and updates one in place, keeping rule ids', async () => {
    let mark = calls.length;
    const added = await owner.request('PUT', `${base()}/deployments/${CLOUDFLARE}`, {
      overrides: { action: 'log', categories: [{ category: 'wordpress', enabled: false }], rules: [{ id: 'd'.repeat(32), enabled: true, action: 'block' }] },
    });
    expect(added.status).toBe(200);
    expect(writes(mark)).toEqual([expect.objectContaining({ method: 'POST', path: `/zones/${PAID_ZONE}/rulesets/${entrypoints.get(PAID_ZONE)!.id}/rules` })]);
    expect(added.json.overview.deployments.map((deployment: any) => deployment.rulesetId)).toEqual([OWASP, CLOUDFLARE]);
    const owaspRuleId = rulesOf()[0]!.id;

    mark = calls.length;
    const owasp = await owner.request('PUT', `${base()}/deployments/${OWASP}`, { owasp: { paranoiaLevel: 3, scoreThreshold: 25, action: 'log' } });
    expect(owasp.status).toBe(200);
    expect(writes(mark)).toEqual([expect.objectContaining({ method: 'PATCH', path: expect.stringContaining(`/rules/${owaspRuleId}`) })]);
    expect(rulesOf()[0]!.id).toBe(owaspRuleId);
    expect((rulesOf()[0]!.action_parameters as any).overrides).toEqual({
      categories: [{ category: 'paranoia-level-4', enabled: false }],
      rules: [{ id: SCORE_RULE, score_threshold: 25, action: 'log' }],
    });
    expect(owasp.json.overview.deployments[0].owasp).toEqual({ paranoiaLevel: 3, scoreThreshold: 25, action: 'log' });
    expect(audits('waf.managed.update')).toEqual([expect.objectContaining({ summary: expect.stringContaining('PL3, threshold 25, log') })]);
  });

  test('turns a deployment off and on without touching its overrides; an unchanged save writes nothing', async () => {
    const before = structuredClone(rulesOf()[1]!.action_parameters);
    const off = await owner.request('PATCH', `${base()}/deployments/${CLOUDFLARE}`, { enabled: false });
    expect(off.status).toBe(200);
    expect(rulesOf()[1]).toMatchObject({ enabled: false, action_parameters: before });
    expect(audits('waf.managed.disable')).toEqual([expect.objectContaining({ summary: expect.stringMatching(/^Disable Cloudflare Managed Ruleset/) })]);

    const current = off.json.overview.deployments[1];
    const mark = calls.length;
    const same = await owner.request('PUT', `${base()}/deployments/${CLOUDFLARE}`, { enabled: false, expression: current.expression, overrides: current.overrides });
    expect(same.json).toMatchObject({ changed: false, snapshotId: null });
    expect(writes(mark)).toEqual([]);
    expect((await owner.request('PATCH', `${base()}/deployments/${CLOUDFLARE}`, { enabled: true })).status).toBe(200);
  });

  test('adds exceptions in front of every deployment and edits, toggles and deletes them', async () => {
    const mark = calls.length;
    const created = await owner.request('POST', `${base()}/exceptions`, {
      description: 'Office scanner', expression: '(ip.src in {198.51.100.0/24})', skip: { kind: 'rules', rules: { [CLOUDFLARE]: ['b'.repeat(32)] } },
    });
    expect(created.status).toBe(201);
    expect(writes(mark)[0]!.body).toMatchObject({ action: 'skip', position: { index: 1 }, action_parameters: { rules: { [CLOUDFLARE]: ['b'.repeat(32)] } }, logging: { enabled: true } });
    const [exception] = created.json.overview.exceptions;
    expect(exception).toMatchObject({ description: 'Office scanner', position: 1, ineffective: false, skip: { kind: 'rules' } });
    expect(created.json.overview.deployments.map((deployment: any) => deployment.position)).toEqual([2, 3]);

    const renamed = await owner.request('PATCH', `${base()}/exceptions/${exception.ruleId}`, { description: 'Office scanner range', skip: { kind: 'all' } });
    expect(renamed.json.overview.exceptions[0]).toMatchObject({ ruleId: exception.ruleId, description: 'Office scanner range', skip: { kind: 'all' } });
    expect((await owner.request('PATCH', `${base()}/exceptions/${exception.ruleId}`, { enabled: false })).json.overview.exceptions[0].enabled).toBe(false);
    expect(audits('waf.exception.disable')).toHaveLength(1);

    expect((await owner.request('POST', `${base()}/exceptions`, { expression: 'true', skip: { kind: 'rulesets', rulesetIds: ['e'.repeat(32)] } })).status).toBe(400);
    expect((await owner.request('POST', `${base()}/exceptions`, { expression: 'true', skip: { kind: 'rules', rules: {} } })).status).toBe(400);

    const deleted = await owner.request('DELETE', `${base()}/exceptions/${exception.ruleId}`);
    expect(deleted.json.overview.exceptions).toEqual([]);
    expect(audits('waf.exception.delete')).toEqual([expect.objectContaining({ summary: "Delete WAF exception 'Office scanner range' (shop.example; snapshot " + deleted.json.snapshotId + ')' })]);
  });

  test('marks an exception after the deployments it skips as having no effect, and moves it to the top', async () => {
    const own = entrypoints.get(PAID_ZONE)!;
    // A skip FlareHub cannot describe: moving it must keep it exactly as it is.
    const late = stamp({ action: 'skip', expression: 'true', description: 'Too late', action_parameters: { rulesets: [OWASP], phases: ['http_ratelimit'] } });
    own.rules.push(late);
    const res = await owner.request('GET', base());
    expect(res.json.exceptions).toEqual([expect.objectContaining({ description: 'Too late', ineffective: true, position: 3 })]);

    const mark = calls.length;
    const moved = await owner.request('PATCH', `${base()}/exceptions/${late.id}`, { first: true });
    expect(moved.status).toBe(200);
    expect(writes(mark)[0]!.body).toMatchObject({ position: { index: 1 }, action_parameters: { rulesets: [OWASP], phases: ['http_ratelimit'] } });
    expect(moved.json.overview.exceptions).toEqual([expect.objectContaining({ ruleId: late.id, position: 1, ineffective: false })]);
    expect(audits('waf.exception.move')).toEqual([expect.objectContaining({ summary: expect.stringContaining("Move WAF exception 'Too late' to the top") })]);
    // Already first: nothing to do.
    expect((await owner.request('PATCH', `${base()}/exceptions/${late.id}`, { first: true })).json.changed).toBe(false);
    // Switching it off keeps the skip FlareHub does not edit.
    const off = await owner.request('PATCH', `${base()}/exceptions/${late.id}`, { enabled: false });
    expect(off.json.overview.exceptions[0]).toMatchObject({ enabled: false, skip: null });
    expect(own.rules[0]).toMatchObject({ enabled: false, action_parameters: { rulesets: [OWASP], phases: ['http_ratelimit'] } });
    expect(audits('waf.exception.disable')).toHaveLength(2);
    own.rules.splice(0, 1);
  });

  test('refuses regular expressions on plans without them', async () => {
    const res = await owner.request('POST', `${base(FREE_ZONE)}/exceptions`, { expression: 'http.request.uri.path matches "^/api"', skip: { kind: 'all' } });
    expect(res.status).toBe(422);
    expect(res.json.issues[0].code).toBe('regex_not_allowed');
  });

  test('reads a managed ruleset\'s rules and tags; refuses ids that are not managed rulesets', async () => {
    const res = await owner.request('GET', `${base()}/rulesets/${CLOUDFLARE}`);
    expect(res.status).toBe(200);
    expect(res.json.rules).toHaveLength(3);
    expect(res.json.categories).toEqual([
      { name: 'log4j', count: 1 }, { name: 'php', count: 1 }, { name: 'rce', count: 2 }, { name: 'wordpress', count: 1 }, { name: 'xss', count: 1 },
    ]);
    expect((await owner.request('GET', `${base()}/rulesets/not-an-id`)).status).toBe(400);
    expect((await owner.request('GET', `${base()}/rulesets/${entrypoints.get(PAID_ZONE)!.id}`)).status).toBe(404);
  });

  test('viewers read but cannot change managed rules', async () => {
    expect((await reader.request('GET', base())).status).toBe(200);
    expect((await reader.request('PATCH', `${base()}/deployments/${CLOUDFLARE}`, { enabled: false })).status).toBe(403);
    expect((await reader.request('POST', `${base()}/exceptions`, { expression: 'true', skip: { kind: 'all' } })).status).toBe(403);
  });

  test('removes a deployment, and rolling back its snapshot restores it', async () => {
    const res = await owner.request('DELETE', `${base()}/deployments/${CLOUDFLARE}`);
    expect(res.status).toBe(200);
    expect(res.json.overview.deployments.map((deployment: any) => deployment.rulesetId)).toEqual([OWASP]);
    expect(audits('waf.managed.remove')).toHaveLength(1);
    const rollback = await owner.request('POST', `/api/snapshots/${res.json.snapshotId}/rollback`);
    expect(rollback.status).toBe(200);
    expect((await owner.request('GET', base())).json.deployments.map((deployment: any) => deployment.rulesetId)).toEqual([OWASP, CLOUDFLARE]);
  });
});
