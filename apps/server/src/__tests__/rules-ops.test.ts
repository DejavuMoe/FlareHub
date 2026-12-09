import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-rules-ops-'));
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
const token = 'cf-rules-ops-test-token';
const WAF = 'http_request_firewall_custom';
const base = '/api/zones/zone-a/rulesets';

class Client {
  private cookie = '';

  async request(method: string, path: string, body?: unknown) {
    const headers = new Headers({ cookie: this.cookie });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await app.request(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    this.cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? this.cookie;
    const json = await response.json() as any;
    return { status: response.status, json };
  }
}

const owner = new Client();
const operator = new Client();
const reader = new Client();

// ---- Fake Cloudflare Rulesets Engine --------------------------------------------------------

type Rule = Record<string, unknown> & { id: string };
interface Ruleset { id: string; phase: string; rules: Rule[] }

const calls: Array<{ method: string; path: string; body?: any }> = [];
const rulesets = new Map<string, Ruleset>(); // phase → entry point ruleset of zone-a
let seq = 0;
const hexId = () => (++seq).toString(16).padStart(32, '0');
const envelope = (result: unknown) => Response.json({ success: true, result, errors: [], messages: [] });
const failure = (status: number, code: number, message: string) =>
  Response.json({ success: false, result: null, errors: [{ code, message }], messages: [] }, { status });

function stamp(rule: Record<string, unknown>, id = hexId()): Rule {
  const { position: _position, ...rest } = rule;
  return { ...rest, id, version: String(Number(rule.version ?? 0) + 1), last_updated: new Date(Date.now() + seq).toISOString() };
}

function place(rules: Rule[], rule: Rule, position?: { index?: number; before?: string; after?: string }) {
  if (position?.index !== undefined) rules.splice(Math.min(position.index - 1, rules.length), 0, rule);
  else if (position?.before) rules.splice(Math.max(0, rules.findIndex((r) => r.id === position.before)), 0, rule);
  else if (position?.after) rules.splice(rules.findIndex((r) => r.id === position.after) + 1, 0, rule);
  else rules.push(rule);
}

function rulesetById(id: string) {
  return [...rulesets.values()].find((rs) => rs.id === id);
}

const view = (rs: Ruleset) => ({ id: rs.id, name: 'default', kind: 'zone', phase: rs.phase, rules: rs.rules.map((r) => ({ ...r })) });

beforeAll(async () => {
  database.openDatabase(config.dbPath);
  database.initDatabase();
  app = createApp();
  cfRateLimiter.reset();
  setCloudflareFetch(async (input, init) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token);
    const url = new URL(input);
    const path = url.pathname.replace(/^\/client\/v4/, '');
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/user/tokens/verify') return envelope({ id: 'token', status: 'active' });
    if (method === 'GET' && path === '/accounts') return envelope([{ id: 'acc-a', name: 'Example account' }]);
    if (method === 'GET' && path === '/zones') {
      return envelope([
        { id: 'zone-a', name: 'example.com', status: 'active', account: { id: 'acc-a' }, plan: { legacy_id: 'free' } },
        { id: 'zone-b', name: 'example.net', status: 'active', account: { id: 'acc-a' }, plan: { legacy_id: 'free' } },
      ]);
    }
    const entry = /^\/zones\/zone-a\/rulesets\/phases\/([a-z_]+)\/entrypoint$/.exec(path);
    if (entry) {
      const phase = entry[1]!;
      if (method === 'PUT') {
        const rs: Ruleset = { id: rulesets.get(phase)?.id ?? hexId(), phase, rules: [] };
        for (const rule of body.rules as Array<Record<string, unknown>>) rs.rules.push(stamp(rule));
        rulesets.set(phase, rs);
      }
      const rs = rulesets.get(phase);
      return rs ? envelope(view(rs)) : failure(404, 10003, 'Not found');
    }
    const ruleOp = /^\/zones\/zone-a\/rulesets\/([0-9a-f]{32})\/rules(?:\/([0-9a-f]{32}))?$/.exec(path);
    if (ruleOp) {
      const rs = rulesetById(ruleOp[1]!);
      if (!rs) return failure(404, 10003, 'Ruleset not found');
      if (typeof body?.expression === 'string' && body.expression.includes('cf.unknown_field')) {
        return failure(400, 20005, "filter parsing error: unknown identifier 'cf.unknown_field'");
      }
      const ruleId = ruleOp[2];
      if (method === 'POST' && !ruleId) {
        place(rs.rules, stamp(body), body.position);
        return envelope(view(rs));
      }
      const index = rs.rules.findIndex((r) => r.id === ruleId);
      if (index < 0) return failure(404, 10004, 'Rule not found');
      if (method === 'PATCH') {
        const [old] = rs.rules.splice(index, 1);
        const next = stamp({ ...body, version: old!.version }, old!.id);
        place(rs.rules, next, body.position ?? { index: index + 1 });
        return envelope(view(rs));
      }
      if (method === 'DELETE') {
        rs.rules.splice(index, 1);
        return envelope(view(rs));
      }
    }
    return failure(404, 1001, `No route for ${method} ${path}`);
  });

  const password = 'test-password-rules-ops-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  const credential = await owner.request('POST', '/api/credentials', { name: 'Test', authType: 'user_token', secret: token });
  expect(credential.status).toBe(201);
  for (const [client, email, roleId] of [
    [operator, 'operator@example.com', BUILTIN_ROLE_IDS.OPERATOR],
    [reader, 'reader@example.com', BUILTIN_ROLE_IDS.VIEWER],
  ] as const) {
    expect((await owner.request('POST', '/api/rbac/users', {
      email, password, bindings: [{ roleId, scopeType: 'zone', scopeId: 'zone-a' }],
    })).status).toBe(201);
    expect((await client.request('POST', '/api/auth/login', { email, password })).status).toBe(200);
  }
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
  return database.sqlite.query<{ status: string; summary: string; target_scope: string }, [string]>(
    'SELECT status, summary, target_scope FROM audit_logs WHERE action = ? ORDER BY created_at'
  ).all(action);
}

function snapshots() {
  return database.sqlite.query<{ id: string; resource_type: string; resource_key: string; snapshot_json: string }, []>(
    "SELECT id, resource_type, resource_key, snapshot_json FROM config_snapshots WHERE cf_zone_id = 'zone-a' ORDER BY created_at"
  ).all();
}

const writes = (mark: number) => calls.slice(mark).filter((call) => call.method !== 'GET');
const ruleIds = () => rulesets.get(WAF)!.rules.map((rule) => String(rule.id));
const descriptions = () => rulesets.get(WAF)!.rules.map((rule) => rule.description);

// ---- Rule-level operations --------------------------------------------------------------------

describe('rule-level operations', () => {
  test('the first rule creates the phase entry point through a snapshot-tracked PUT', async () => {
    const mark = calls.length;
    const res = await owner.request('POST', `${base}/${WAF}/rules`, {
      rule: { description: 'Block probes', expression: 'http.request.uri.path eq "/.env"', action: 'block' },
    });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ phase: WAF, changed: true, quota: { used: 1, limit: 5, remaining: 4 } });
    expect(res.json.rule).toMatchObject({ description: 'Block probes', action: 'block', id: expect.any(String) });
    expect(writes(mark)).toEqual([expect.objectContaining({ method: 'PUT', path: `/zones/zone-a/rulesets/phases/${WAF}/entrypoint` })]);
    const [snapshot] = snapshots();
    expect(snapshot).toMatchObject({ id: res.json.snapshotId, resource_type: 'ruleset', resource_key: WAF });
    expect(JSON.parse(snapshot!.snapshot_json).state).toEqual({ id: null, rules: [] });
    expect(audits('rulesets.rule.create')).toEqual([expect.objectContaining({ status: 'ok', target_scope: 'zone:zone-a' })]);
  });

  test('creates at a position, updates, toggles and moves rules while keeping rule ids stable', async () => {
    const firstId = ruleIds()[0]!;
    let mark = calls.length;
    const created = await owner.request('POST', `${base}/${WAF}/rules`, {
      rule: { description: 'Challenge admin', expression: 'starts_with(http.request.uri.path, "/admin")', action: 'managed_challenge' },
      position: { index: 1 },
    });
    expect(created.status).toBe(201);
    const rsId = rulesets.get(WAF)!.id;
    expect(writes(mark)).toEqual([expect.objectContaining({ method: 'POST', path: `/zones/zone-a/rulesets/${rsId}/rules` })]);
    expect(writes(mark)[0]!.body.position).toEqual({ index: 1 });
    expect(descriptions()).toEqual(['Challenge admin', 'Block probes']);
    const adminId = created.json.rule.id as string;
    expect(ruleIds()).toEqual([adminId, firstId]);

    // Full update: the PATCH carries the whole rule, the id stays the same.
    mark = calls.length;
    const updated = await owner.request('PATCH', `${base}/${WAF}/rules/${adminId}`, {
      rule: { expression: 'starts_with(http.request.uri.path, "/admin/")', action: 'block' },
    });
    expect(updated.status).toBe(200);
    expect(updated.json.rule).toMatchObject({ id: adminId, action: 'block', description: 'Challenge admin' });
    const patch = writes(mark)[0]!;
    expect(patch).toMatchObject({ method: 'PATCH', path: `/zones/zone-a/rulesets/${rsId}/rules/${adminId}` });
    expect(patch.body).toMatchObject({ description: 'Challenge admin', action: 'block', expression: 'starts_with(http.request.uri.path, "/admin/")' });
    expect(patch.body.id).toBeUndefined();
    expect(patch.body.last_updated).toBeUndefined();

    // Toggle.
    const disabled = await owner.request('PATCH', `${base}/${WAF}/rules/${adminId}`, { rule: { enabled: false } });
    expect(disabled.json.rule.enabled).toBe(false);
    expect(audits('rulesets.rule.disable')).toHaveLength(1);

    // Move to the bottom.
    mark = calls.length;
    const moved = await owner.request('PATCH', `${base}/${WAF}/rules/${adminId}`, { position: { index: 2 } });
    expect(moved.status).toBe(200);
    expect(writes(mark)[0]!.body.position).toEqual({ index: 2 });
    expect(ruleIds()).toEqual([firstId, adminId]);
    expect(audits('rulesets.rule.move')).toHaveLength(1);

    // A no-op change neither writes nor snapshots.
    const before = snapshots().length;
    mark = calls.length;
    const noop = await owner.request('PATCH', `${base}/${WAF}/rules/${adminId}`, { rule: { enabled: false }, position: { index: 2 } });
    expect(noop.json).toMatchObject({ changed: false, snapshotId: null });
    expect(writes(mark)).toEqual([]);
    expect(snapshots()).toHaveLength(before);
  });

  test('duplicates a rule below itself (disabled) and deletes rules, each with a pre-write snapshot', async () => {
    const [firstId, adminId] = ruleIds() as [string, string];
    const before = snapshots().length;
    const copy = await operator.request('POST', `${base}/${WAF}/rules/${firstId}/duplicate`);
    expect(copy.status).toBe(201);
    expect(copy.json.rule).toMatchObject({ description: 'Block probes (copy)', enabled: false, action: 'block' });
    expect(ruleIds()).toEqual([firstId, copy.json.rule.id, adminId]);

    const removed = await operator.request('DELETE', `${base}/${WAF}/rules/${copy.json.rule.id}`);
    expect(removed.status).toBe(200);
    expect(removed.json).toMatchObject({ changed: true, rule: null, quota: { used: 2 } });
    expect(ruleIds()).toEqual([firstId, adminId]);

    const taken = snapshots().slice(before);
    expect(taken).toHaveLength(2);
    expect(taken.every((row) => row.resource_type === 'ruleset' && row.resource_key === WAF)).toBe(true);
    // The delete snapshot still holds the deleted copy, so it can be rolled back.
    const state = JSON.parse(taken[1]!.snapshot_json).state;
    expect(state.rules.map((rule: Rule) => rule.id)).toContain(copy.json.rule.id);
    expect(audits('rulesets.rule.duplicate')).toHaveLength(1);
    expect(audits('rulesets.rule.delete')).toEqual([expect.objectContaining({ status: 'ok' })]);

    const rollback = await owner.request('POST', `/api/snapshots/${taken[1]!.id}/rollback`);
    expect(rollback.status).toBe(200);
    expect(descriptions()).toEqual(['Block probes', 'Block probes (copy)', 'Challenge admin']);
  });

  test('rejects plan violations before calling Cloudflare and forwards Cloudflare errors', async () => {
    const mark = calls.length;
    const regex = await owner.request('POST', `${base}/${WAF}/rules`, {
      rule: { description: 'Regex', expression: 'http.request.uri.path matches "^/wp-"', action: 'block' },
    });
    expect(regex.status).toBe(422);
    expect(regex.json.issues).toEqual([expect.objectContaining({ code: 'regex_not_allowed' })]);
    expect(regex.json.error).toContain("New rule ('Regex')");

    const id = ruleIds()[0]!;
    const regexEdit = await owner.request('PATCH', `${base}/${WAF}/rules/${id}`, { rule: { expression: 'http.host ~ "x"' } });
    expect(regexEdit.status).toBe(422);
    expect(writes(mark)).toEqual([]);

    // Fill the Free quota (5 custom rules), then one more is rejected locally.
    for (let i = rulesets.get(WAF)!.rules.length; i < 5; i++) {
      expect((await owner.request('POST', `${base}/${WAF}/rules`, {
        rule: { description: `Rule ${i}`, expression: `http.request.uri.path eq "/p${i}"`, action: 'block' },
      })).status).toBe(201);
    }
    const afterFill = calls.length;
    const over = await owner.request('POST', `${base}/${WAF}/rules`, {
      rule: { expression: 'http.request.uri.path eq "/p6"', action: 'block' },
    });
    expect(over.status).toBe(422);
    expect(over.json.issues[0]).toMatchObject({ code: 'quota_exceeded' });
    expect((await owner.request('POST', `${base}/${WAF}/rules/${id}/duplicate`)).status).toBe(422);
    expect(writes(afterFill)).toEqual([]);

    // A regex rule created on a higher plan can still be toggled, moved or deleted after a downgrade.
    rulesets.get(WAF)!.rules.push(stamp({ description: 'Legacy regex', expression: 'http.host matches "^a"', action: 'log' }));
    const legacy = ruleIds().at(-1)!;
    expect((await owner.request('PATCH', `${base}/${WAF}/rules/${legacy}`, { rule: { enabled: false } })).status).toBe(200);
    expect((await owner.request('DELETE', `${base}/${WAF}/rules/${legacy}`)).status).toBe(200);

    // Cloudflare's own validation error is returned and the snapshot of the failed write is dropped.
    const snapshotCount = snapshots().length;
    const upstream = await owner.request('PATCH', `${base}/${WAF}/rules/${id}`, { rule: { expression: 'cf.unknown_field eq 1' } });
    expect(upstream.status).toBe(502);
    expect(upstream.json.error).toContain("unknown identifier 'cf.unknown_field'");
    expect(snapshots()).toHaveLength(snapshotCount);
    expect(audits('rulesets.rule.update').at(-1)).toMatchObject({ status: 'error' });
  });

  test('enforces capabilities, zone scope and parameter validation', async () => {
    const id = ruleIds()[0]!;
    const mark = calls.length;
    const rule = { expression: 'ssl', action: 'block' };
    expect((await reader.request('POST', `${base}/${WAF}/rules`, { rule })).status).toBe(403);
    expect((await reader.request('PATCH', `${base}/${WAF}/rules/${id}`, { rule: { enabled: true } })).status).toBe(403);
    expect((await reader.request('POST', `${base}/${WAF}/rules/${id}/duplicate`)).status).toBe(403);
    expect((await reader.request('DELETE', `${base}/${WAF}/rules/${id}`)).status).toBe(403);
    expect((await operator.request('POST', `/api/zones/zone-b/rulesets/${WAF}/rules`, { rule })).status).toBe(404);
    expect((await owner.request('POST', `${base}/not_a_phase/rules`, { rule })).status).toBe(400);
    expect((await owner.request('PATCH', `${base}/${WAF}/rules/not-an-id`, { rule: { enabled: true } })).status).toBe(400);
    expect((await owner.request('PATCH', `${base}/${WAF}/rules/${id}`, {})).status).toBe(400);
    expect((await owner.request('PATCH', `${base}/${WAF}/rules/${id}`, { position: { index: 99 } })).status).toBe(400);
    expect((await owner.request('PATCH', `${base}/${WAF}/rules/${id}`, { position: { after: id } })).status).toBe(400);
    expect((await owner.request('DELETE', `${base}/${WAF}/rules/${'f'.repeat(32)}`)).status).toBe(404);
    expect(writes(mark)).toEqual([]);
  });

  test('lists phases with quota (including compression rules) and an audit without baseline recommendations', async () => {
    const list = await reader.request('GET', base);
    expect(list.status).toBe(200);
    const waf = list.json.phases.find((phase: any) => phase.phase === WAF);
    expect(waf).toMatchObject({ used: 5, limit: 5, rulesetId: rulesets.get(WAF)!.id });
    expect(list.json.phases.find((phase: any) => phase.phase === 'http_response_compression')).toMatchObject({ used: 0, limit: 10 });
    expect(list.json.audit.recommendations).toBeUndefined();
    expect(list.json.audit.disabledRules.length).toBeGreaterThan(0);
  });
});

// ---- User-managed templates -----------------------------------------------------------------

describe('rule templates', () => {
  const template = {
    name: 'Block secret files',
    description: 'Stops .env and .git probes',
    phase: WAF,
    category: 'security',
    tags: ['probes', 'probes', ' files '],
    rule: { description: 'Block secret files', expression: 'http.request.uri.path contains "/.git"', action: 'block' },
  };

  test('creates, lists, updates and deletes templates with rulesets:write and audits each write', async () => {
    expect((await reader.request('POST', '/api/rules/templates', template)).status).toBe(403);
    const created = await operator.request('POST', '/api/rules/templates', template);
    expect(created.status).toBe(201);
    expect(created.json.template).toMatchObject({
      name: template.name, phase: WAF, category: 'security', tags: ['probes', 'files'],
      rule: { ...template.rule, enabled: true }, createdByName: expect.any(String),
    });
    const id = created.json.template.id as string;
    expect((await owner.request('POST', '/api/rules/templates', { ...template, name: 'block SECRET files' })).status).toBe(409);
    expect((await owner.request('POST', '/api/rules/templates', { ...template, phase: 'nope' })).status).toBe(400);
    expect((await owner.request('POST', '/api/rules/templates', { ...template, name: 'RL', phase: 'http_ratelimit' })).status).toBe(400);

    const listed = await reader.request('GET', '/api/rules/templates');
    expect(listed.json.templates.map((item: any) => item.id)).toEqual([id]);
    expect((await reader.request('GET', `/api/rules/templates/${id}`)).json.template.id).toBe(id);

    expect((await reader.request('PUT', `/api/rules/templates/${id}`, template)).status).toBe(403);
    const updated = await owner.request('PUT', `/api/rules/templates/${id}`, {
      ...template, name: 'Block VCS folders', rule: { ...template.rule, action: 'managed_challenge', enabled: false },
    });
    expect(updated.status).toBe(200);
    expect(updated.json.template).toMatchObject({ id, name: 'Block VCS folders', rule: { action: 'managed_challenge', enabled: false } });
    expect(updated.json.template.updatedAt).toBeGreaterThanOrEqual(created.json.template.updatedAt);
    expect((await owner.request('PUT', `/api/rules/templates/${crypto.randomUUID()}`, template)).status).toBe(404);

    expect((await reader.request('DELETE', `/api/rules/templates/${id}`)).status).toBe(403);
    expect((await owner.request('DELETE', `/api/rules/templates/${id}`)).json).toEqual({ deleted: true, id });
    expect((await owner.request('DELETE', `/api/rules/templates/${id}`)).status).toBe(404);
    expect((await reader.request('GET', '/api/rules/templates')).json.templates).toEqual([]);

    expect(audits('rules.template.create')).toEqual([expect.objectContaining({ status: 'ok', target_scope: 'rules:templates' })]);
    expect(audits('rules.template.update')).toHaveLength(1);
    expect(audits('rules.template.delete')).toHaveLength(1);
  });

  test('exports a portable document and imports it with skip, rename and overwrite conflict handling', async () => {
    const rateLimit = {
      name: 'Login rate limit', phase: 'http_ratelimit', category: 'security',
      rule: {
        description: 'Throttle /login', expression: 'http.request.uri.path eq "/login"', action: 'block',
        ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 10, mitigation_timeout: 10 },
      },
    };
    const first = await owner.request('POST', '/api/rules/templates', template);
    await owner.request('POST', '/api/rules/templates', rateLimit);
    const exported = await reader.request('GET', '/api/rules/templates/export');
    expect(exported.json).toMatchObject({ format: 'flarehub.rule-templates', version: 1 });
    expect(exported.json.templates).toHaveLength(2);
    expect(exported.json.templates[0]).not.toHaveProperty('id');
    expect(exported.json.templates[0]).not.toHaveProperty('createdBy');
    const only = await reader.request('GET', `/api/rules/templates/export?ids=${first.json.template.id}`);
    expect(only.json.templates.map((item: any) => item.name)).toEqual([template.name]);

    const doc = { templates: [...exported.json.templates, { name: 'Broken', phase: WAF, rule: { action: 'block' } }] };
    expect((await reader.request('POST', '/api/rules/templates/import', doc)).status).toBe(403);

    const skipped = await operator.request('POST', '/api/rules/templates/import', doc);
    expect(skipped.json).toMatchObject({ created: 0, updated: 0, skipped: 2, invalid: 1 });
    expect(skipped.json.results[2]).toMatchObject({ status: 'invalid', name: 'Broken', error: expect.stringContaining('rule.expression') });

    const renamed = await operator.request('POST', '/api/rules/templates/import', { ...doc, onConflict: 'rename' });
    expect(renamed.json).toMatchObject({ created: 2, skipped: 0 });
    expect(renamed.json.results.map((result: any) => result.name).slice(0, 2).sort()).toEqual([
      `${template.name} (2)`, `${rateLimit.name} (2)`,
    ]);

    const changed = { ...exported.json.templates.find((item: any) => item.name === template.name), description: 'Overwritten' };
    const overwritten = await operator.request('POST', '/api/rules/templates/import', { templates: [changed], onConflict: 'overwrite' });
    expect(overwritten.json).toMatchObject({ created: 0, updated: 1 });
    const all = (await reader.request('GET', '/api/rules/templates')).json.templates;
    expect(all).toHaveLength(4);
    expect(all.find((item: any) => item.id === first.json.template.id).description).toBe('Overwritten');
    expect(audits('rules.template.import')).toHaveLength(3);
  });
});
