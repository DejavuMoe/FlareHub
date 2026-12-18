import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Rule-level ruleset operations against the demo's fake Cloudflare: Kite Labs' Free sandbox zone has no custom WAF
// rules yet (so the first rule creates the entry point); its other zone stays outside the scoped users' reach.
const h = await demoHarness('rules-ops');
const { accountByKey, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const kite = accountByKey('kite');
const zone = zoneByName('kite-sandbox.example');
const other = zoneByName('kitelabs.example');
const WAF = 'http_request_firewall_custom';
const base = `/api/zones/${zone.id}/rulesets`;
const rulesetWrites = () => h.calls.filter((call) => call.method !== 'GET' && call.path.includes('/rulesets'));

/** Talks to the fake past FlareHub (not recorded in `h.calls`). */
async function upstream(method: string, path: string, body?: unknown) {
  const res = await dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    method, headers: { 'x-auth-key': kite.credential.secret, 'x-auth-email': kite.credential.email!, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await res.json()) as { success: boolean; result: any };
}
const entrypoint = async () => {
  const res = await upstream('GET', `/zones/${zone.id}/rulesets/phases/${WAF}/entrypoint`);
  return res.success ? res.result as { id: string; rules: Array<Record<string, any>> } : null;
};
const ruleIds = async () => ((await entrypoint())?.rules ?? []).map((rule) => String(rule.id));
const descriptions = async () => ((await entrypoint())?.rules ?? []).map((rule) => rule.description);

function snapshots() {
  return h.database.sqlite.query<{ id: string; resource_type: string; resource_key: string; snapshot_json: string }, [string]>(
    'SELECT id, resource_type, resource_key, snapshot_json FROM config_snapshots WHERE cf_zone_id = ? ORDER BY created_at, rowid'
  ).all(zone.id);
}

const owner = await h.owner('kite');
const operator = await h.user('operator', { zone: zone.id });
const reader = await h.user('viewer', { zone: zone.id });
const existing = await entrypoint();

afterAll(async () => {
  // The fake is shared by every test file of the run: drop the entry point this file created.
  const now = await entrypoint();
  if (!existing && now) await upstream('DELETE', `/zones/${zone.id}/rulesets/${now.id}`);
  h.cleanup();
});

// ---- Rule-level operations --------------------------------------------------------------------

describe('rule-level operations', () => {
  test('the first rule creates the phase entry point through a snapshot-tracked PUT', async () => {
    expect(existing).toBeNull();
    const mark = rulesetWrites().length;
    const res = await owner.post(`${base}/${WAF}/rules`, {
      rule: { description: 'Block probes', expression: 'http.request.uri.path eq "/.env"', action: 'block' },
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ phase: WAF, changed: true, quota: { used: 1, limit: 5, remaining: 4 } });
    expect(res.body.rule).toMatchObject({ description: 'Block probes', action: 'block', id: (await ruleIds())[0] });
    expect(rulesetWrites().slice(mark)).toEqual([expect.objectContaining({ method: 'PUT', path: `/zones/${zone.id}/rulesets/phases/${WAF}/entrypoint` })]);
    const [snapshot] = snapshots();
    expect(snapshot).toMatchObject({ id: res.body.snapshotId, resource_type: 'ruleset', resource_key: WAF });
    expect(JSON.parse(snapshot!.snapshot_json).state).toEqual({ id: null, rules: [] });
    expect(h.audits('rulesets.rule.create')).toEqual([expect.objectContaining({ status: 'ok', targetScope: `zone:${zone.id}` })]);
  });

  test('creates at a position, updates, toggles and moves rules while keeping rule ids stable', async () => {
    const [firstId] = await ruleIds() as [string];
    let mark = rulesetWrites().length;
    const created = await owner.post(`${base}/${WAF}/rules`, {
      rule: { description: 'Challenge admin', expression: 'starts_with(http.request.uri.path, "/admin")', action: 'managed_challenge' },
      position: { index: 1 },
    });
    expect(created.status).toBe(201);
    const rsId = (await entrypoint())!.id;
    expect(rulesetWrites().slice(mark)).toEqual([expect.objectContaining({ method: 'POST', path: `/zones/${zone.id}/rulesets/${rsId}/rules` })]);
    expect(rulesetWrites()[mark]!.body.position).toEqual({ index: 1 });
    expect(await descriptions()).toEqual(['Challenge admin', 'Block probes']);
    const adminId = created.body.rule.id as string;
    expect(await ruleIds()).toEqual([adminId, firstId]);

    // Full update: the PATCH carries the whole rule, the id stays the same.
    mark = rulesetWrites().length;
    const updated = await owner.patch(`${base}/${WAF}/rules/${adminId}`, {
      rule: { expression: 'starts_with(http.request.uri.path, "/admin/")', action: 'block' },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.rule).toMatchObject({ id: adminId, action: 'block', description: 'Challenge admin' });
    const patch = rulesetWrites()[mark]!;
    expect(patch).toMatchObject({ method: 'PATCH', path: `/zones/${zone.id}/rulesets/${rsId}/rules/${adminId}` });
    expect(patch.body).toMatchObject({ description: 'Challenge admin', action: 'block', expression: 'starts_with(http.request.uri.path, "/admin/")' });
    expect(patch.body.id).toBeUndefined();
    expect(patch.body.last_updated).toBeUndefined();

    // Toggle.
    const disabled = await owner.patch(`${base}/${WAF}/rules/${adminId}`, { rule: { enabled: false } });
    expect(disabled.body.rule.enabled).toBe(false);
    expect(h.audits('rulesets.rule.disable')).toHaveLength(1);

    // Move to the bottom.
    mark = rulesetWrites().length;
    const moved = await owner.patch(`${base}/${WAF}/rules/${adminId}`, { position: { index: 2 } });
    expect(moved.status).toBe(200);
    expect(rulesetWrites()[mark]!.body.position).toEqual({ index: 2 });
    expect(await ruleIds()).toEqual([firstId, adminId]);
    expect(h.audits('rulesets.rule.move')).toHaveLength(1);

    // A no-op change neither writes nor snapshots.
    const before = snapshots().length;
    mark = rulesetWrites().length;
    const noop = await owner.patch(`${base}/${WAF}/rules/${adminId}`, { rule: { enabled: false }, position: { index: 2 } });
    expect(noop.body).toMatchObject({ changed: false, snapshotId: null });
    expect(rulesetWrites()).toHaveLength(mark);
    expect(snapshots()).toHaveLength(before);
  });

  test('duplicates a rule below itself (disabled) and deletes rules, each with a pre-write snapshot', async () => {
    const [firstId, adminId] = await ruleIds() as [string, string];
    const before = snapshots().length;
    const copy = await operator.post(`${base}/${WAF}/rules/${firstId}/duplicate`);
    expect(copy.status).toBe(201);
    expect(copy.body.rule).toMatchObject({ description: 'Block probes (copy)', enabled: false, action: 'block' });
    expect(await ruleIds()).toEqual([firstId, copy.body.rule.id, adminId]);

    const removed = await operator.del(`${base}/${WAF}/rules/${copy.body.rule.id}`);
    expect(removed.status).toBe(200);
    expect(removed.body).toMatchObject({ changed: true, rule: null, quota: { used: 2 } });
    expect(await ruleIds()).toEqual([firstId, adminId]);

    const taken = snapshots().slice(before);
    expect(taken).toHaveLength(2);
    expect(taken.every((row) => row.resource_type === 'ruleset' && row.resource_key === WAF)).toBe(true);
    // The delete snapshot still holds the deleted copy, so it can be rolled back.
    const state = JSON.parse(taken[1]!.snapshot_json).state;
    expect(state.rules.map((rule: { id: string }) => rule.id)).toContain(copy.body.rule.id);
    expect(h.audits('rulesets.rule.duplicate')).toHaveLength(1);
    expect(h.audits('rulesets.rule.delete')).toEqual([expect.objectContaining({ status: 'ok' })]);

    const rollback = await owner.post(`/api/snapshots/${taken[1]!.id}/rollback`);
    expect(rollback.status).toBe(200);
    expect(await descriptions()).toEqual(['Block probes', 'Block probes (copy)', 'Challenge admin']);
  });

  test('rejects plan violations before calling Cloudflare and forwards Cloudflare errors', async () => {
    const mark = rulesetWrites().length;
    const regex = await owner.post(`${base}/${WAF}/rules`, {
      rule: { description: 'Regex', expression: 'http.request.uri.path matches "^/wp-"', action: 'block' },
    });
    expect(regex.status).toBe(422);
    expect(regex.body.issues).toEqual([expect.objectContaining({ code: 'regex_not_allowed' })]);
    expect(regex.body.error).toContain("New rule ('Regex')");

    const [id] = await ruleIds() as [string];
    const regexEdit = await owner.patch(`${base}/${WAF}/rules/${id}`, { rule: { expression: 'http.host ~ "x"' } });
    expect(regexEdit.status).toBe(422);
    expect(rulesetWrites()).toHaveLength(mark);

    // Fill the Free quota (5 custom rules), then one more is rejected locally.
    for (let i = (await ruleIds()).length; i < 5; i++) {
      expect((await owner.post(`${base}/${WAF}/rules`, {
        rule: { description: `Rule ${i}`, expression: `http.request.uri.path eq "/p${i}"`, action: 'block' },
      })).status).toBe(201);
    }
    const afterFill = rulesetWrites().length;
    const over = await owner.post(`${base}/${WAF}/rules`, { rule: { expression: 'http.request.uri.path eq "/p6"', action: 'block' } });
    expect(over.status).toBe(422);
    expect(over.body.issues[0]).toMatchObject({ code: 'quota_exceeded' });
    expect((await owner.post(`${base}/${WAF}/rules/${id}/duplicate`)).status).toBe(422);
    expect(rulesetWrites()).toHaveLength(afterFill);

    // A regex rule created on a higher plan (added past FlareHub) can still be toggled, moved or deleted after a downgrade.
    // Cloudflare holds the phase to the quota too, so make room for it first.
    expect((await owner.del(`${base}/${WAF}/rules/${(await ruleIds()).at(-1)!}`)).status).toBe(200);
    const rsId = (await entrypoint())!.id;
    expect((await upstream('POST', `/zones/${zone.id}/rulesets/${rsId}/rules`, { description: 'Legacy regex', expression: 'http.host matches "^a"', action: 'log' })).success).toBe(true);
    const legacy = (await ruleIds()).at(-1)!;
    expect((await owner.patch(`${base}/${WAF}/rules/${legacy}`, { rule: { enabled: false } })).status).toBe(200);
    expect((await owner.del(`${base}/${WAF}/rules/${legacy}`)).status).toBe(200);
    expect(await ruleIds()).not.toContain(legacy);
    expect((await owner.post(`${base}/${WAF}/rules`, { rule: { description: 'Rule 4', expression: 'http.request.uri.path eq "/p4"', action: 'block' } })).status).toBe(201);

    // Cloudflare's own validation error is returned and the snapshot of the failed write is dropped.
    h.override('PATCH', /\/rulesets\/[0-9a-f]+\/rules\/[0-9a-f]+$/, (call) => String(call.body?.expression).includes('cf.unknown_field')
      ? h.cfError(400, 20005, "filter parsing error: unknown identifier 'cf.unknown_field'") : undefined, { once: true });
    const snapshotCount = snapshots().length;
    const refused = await owner.patch(`${base}/${WAF}/rules/${id}`, { rule: { expression: 'cf.unknown_field eq 1' } });
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain("unknown identifier 'cf.unknown_field'");
    expect(snapshots()).toHaveLength(snapshotCount);
    expect(h.audits('rulesets.rule.update').at(-1)).toMatchObject({ status: 'error' });
    expect((await entrypoint())!.rules[0]!.expression).toBe('http.request.uri.path eq "/.env"');
  });

  test('enforces capabilities, zone scope and parameter validation', async () => {
    const [id] = await ruleIds() as [string];
    const mark = rulesetWrites().length;
    const rule = { expression: 'ssl', action: 'block' };
    expect((await h.anonymous().post(`${base}/${WAF}/rules`, { rule })).status).toBe(401);
    expect((await reader.post(`${base}/${WAF}/rules`, { rule })).status).toBe(403);
    expect((await reader.patch(`${base}/${WAF}/rules/${id}`, { rule: { enabled: true } })).status).toBe(403);
    expect((await reader.post(`${base}/${WAF}/rules/${id}/duplicate`)).status).toBe(403);
    expect((await reader.del(`${base}/${WAF}/rules/${id}`)).status).toBe(403);
    expect((await operator.post(`/api/zones/${other.id}/rulesets/${WAF}/rules`, { rule })).status).toBe(404);
    expect((await owner.post(`${base}/not_a_phase/rules`, { rule })).status).toBe(400);
    expect((await owner.patch(`${base}/${WAF}/rules/not-an-id`, { rule: { enabled: true } })).status).toBe(400);
    expect((await owner.patch(`${base}/${WAF}/rules/${id}`, {})).status).toBe(400);
    expect((await owner.patch(`${base}/${WAF}/rules/${id}`, { position: { index: 99 } })).status).toBe(400);
    expect((await owner.patch(`${base}/${WAF}/rules/${id}`, { position: { after: id } })).status).toBe(400);
    expect((await owner.del(`${base}/${WAF}/rules/${'f'.repeat(32)}`)).status).toBe(404);
    expect(rulesetWrites()).toHaveLength(mark);
  });

  test('lists phases with quota (including compression rules) and an audit without baseline recommendations', async () => {
    const list = await reader.get(base);
    expect(list.status).toBe(200);
    const waf = list.body.phases.find((phase: any) => phase.phase === WAF);
    expect(waf).toMatchObject({ used: 5, limit: 5, rulesetId: (await entrypoint())!.id });
    expect(list.body.phases.find((phase: any) => phase.phase === 'http_response_compression')).toMatchObject({ used: 0, limit: 10 });
    expect(list.body.audit.recommendations).toBeUndefined();
    expect(list.body.audit.disabledRules.length).toBeGreaterThan(0);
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
    expect((await reader.post('/api/rules/templates', template)).status).toBe(403);
    const created = await operator.post('/api/rules/templates', template);
    expect(created.status).toBe(201);
    expect(created.body.template).toMatchObject({
      name: template.name, phase: WAF, category: 'security', tags: ['probes', 'files'],
      rule: { ...template.rule, enabled: true }, createdByName: expect.any(String),
    });
    const id = created.body.template.id as string;
    expect((await owner.post('/api/rules/templates', { ...template, name: 'block SECRET files' })).status).toBe(409);
    expect((await owner.post('/api/rules/templates', { ...template, phase: 'nope' })).status).toBe(400);
    expect((await owner.post('/api/rules/templates', { ...template, name: 'RL', phase: 'http_ratelimit' })).status).toBe(400);

    const listed = await reader.get('/api/rules/templates');
    expect(listed.body.templates.map((item: any) => item.id)).toEqual([id]);
    expect((await reader.get(`/api/rules/templates/${id}`)).body.template.id).toBe(id);

    expect((await reader.put(`/api/rules/templates/${id}`, template)).status).toBe(403);
    const updated = await owner.put(`/api/rules/templates/${id}`, {
      ...template, name: 'Block VCS folders', rule: { ...template.rule, action: 'managed_challenge', enabled: false },
    });
    expect(updated.status).toBe(200);
    expect(updated.body.template).toMatchObject({ id, name: 'Block VCS folders', rule: { action: 'managed_challenge', enabled: false } });
    expect(updated.body.template.updatedAt).toBeGreaterThanOrEqual(created.body.template.updatedAt);
    expect((await owner.put(`/api/rules/templates/${crypto.randomUUID()}`, template)).status).toBe(404);

    expect((await reader.del(`/api/rules/templates/${id}`)).status).toBe(403);
    expect((await owner.del(`/api/rules/templates/${id}`)).body).toEqual({ deleted: true, id });
    expect((await owner.del(`/api/rules/templates/${id}`)).status).toBe(404);
    expect((await reader.get('/api/rules/templates')).body.templates).toEqual([]);

    expect(h.audits('rules.template.create')).toEqual([expect.objectContaining({ status: 'ok', targetScope: 'rules:templates' })]);
    expect(h.audits('rules.template.update')).toHaveLength(1);
    expect(h.audits('rules.template.delete')).toHaveLength(1);
  });

  test('exports a portable document and imports it with skip, rename and overwrite conflict handling', async () => {
    const rateLimit = {
      name: 'Login rate limit', phase: 'http_ratelimit', category: 'security',
      rule: {
        description: 'Throttle /login', expression: 'http.request.uri.path eq "/login"', action: 'block',
        ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 10, mitigation_timeout: 10 },
      },
    };
    const first = await owner.post('/api/rules/templates', template);
    await owner.post('/api/rules/templates', rateLimit);
    const exported = await reader.get('/api/rules/templates/export');
    expect(exported.body).toMatchObject({ format: 'flarehub.rule-templates', version: 1 });
    expect(exported.body.templates).toHaveLength(2);
    expect(exported.body.templates[0]).not.toHaveProperty('id');
    expect(exported.body.templates[0]).not.toHaveProperty('createdBy');
    const only = await reader.get(`/api/rules/templates/export?ids=${first.body.template.id}`);
    expect(only.body.templates.map((item: any) => item.name)).toEqual([template.name]);

    const doc = { templates: [...exported.body.templates, { name: 'Broken', phase: WAF, rule: { action: 'block' } }] };
    expect((await reader.post('/api/rules/templates/import', doc)).status).toBe(403);

    const skipped = await operator.post('/api/rules/templates/import', doc);
    expect(skipped.body).toMatchObject({ created: 0, updated: 0, skipped: 2, invalid: 1 });
    expect(skipped.body.results[2]).toMatchObject({ status: 'invalid', name: 'Broken', error: expect.stringContaining('rule.expression') });

    const renamed = await operator.post('/api/rules/templates/import', { ...doc, onConflict: 'rename' });
    expect(renamed.body).toMatchObject({ created: 2, skipped: 0 });
    expect(renamed.body.results.map((result: any) => result.name).slice(0, 2).sort()).toEqual([
      `${template.name} (2)`, `${rateLimit.name} (2)`,
    ]);

    const changed = { ...exported.body.templates.find((item: any) => item.name === template.name), description: 'Overwritten' };
    const overwritten = await operator.post('/api/rules/templates/import', { templates: [changed], onConflict: 'overwrite' });
    expect(overwritten.body).toMatchObject({ created: 0, updated: 1 });
    const all = (await reader.get('/api/rules/templates')).body.templates;
    expect(all).toHaveLength(4);
    expect(all.find((item: any) => item.id === first.body.template.id).description).toBe('Overwritten');
    expect(h.audits('rules.template.import')).toHaveLength(3);
  });
});
