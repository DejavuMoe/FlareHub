import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// HTTP DDoS overrides against the demo's fake Cloudflare: Northwind's Free labs zone and Business shop start without a
// `ddos_l7` entry point; northwind.example (Enterprise, Advanced DDoS Protection) has three seeded overrides, the last
// of them behind the one for all requests.
const h = await demoHarness('http-ddos');
const { accountByKey, zoneByName } = await import('../demo/data');
const { DDOS_PHASE: PHASE, HTTP_DDOS, managedRuleset } = await import('../demo/fake-managed');
const { dispatch } = await import('../demo/router');
const free = zoneByName('northwind-labs.example');
const paid = zoneByName('northwind-shop.example');
const ent = zoneByName('northwind.example');
const ddos = managedRuleset(HTTP_DDOS)!;
const RULE_A = ddos.rules[0]!.id;
const base = (zoneId: string) => `/api/zones/${zoneId}/ddos/http`;
const ddosWrites = () => h.calls.filter((call) => call.method !== 'GET' && call.path.includes('/rulesets'));

/** Talks to the fake past FlareHub (not recorded in `h.calls`). */
async function upstream(method: string, path: string, body?: unknown) {
  const res = await dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    method, headers: { authorization: `Bearer ${accountByKey('northwind').credential.secret}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await res.json()) as { success: boolean; result: any };
}
const entrypoint = async (zoneId: string) => {
  const res = await upstream('GET', `/zones/${zoneId}/rulesets/phases/${PHASE}/entrypoint`);
  return res.success ? res.result as { id: string; rules: any[] } : null;
};
const rulesOf = async (zoneId: string) => (await entrypoint(zoneId))?.rules ?? [];

const owner = await h.owner('northwind');
const viewer = await h.user('viewer', { zone: paid.id });
const original = new Map<string, Awaited<ReturnType<typeof entrypoint>>>();
for (const zone of [free, paid, ent]) original.set(zone.id, await entrypoint(zone.id));

afterAll(async () => {
  // The fake is shared by every test file of the run: put the entry points back.
  for (const [zoneId, before] of original) {
    const now = await entrypoint(zoneId);
    if (before) await upstream('PUT', `/zones/${zoneId}/rulesets/phases/${PHASE}/entrypoint`, { rules: before.rules });
    else if (now) await upstream('DELETE', `/zones/${zoneId}/rulesets/${now.id}`);
  }
  h.cleanup();
});

describe('HTTP DDoS overrides', () => {
  test('reads Cloudflare\'s defaults before any override, with what the plan allows', async () => {
    expect(original.get(free.id)).toBeNull();
    expect(original.get(paid.id)).toBeNull();
    const res = await owner.get(base(free.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      zone: { plan: 'free' }, entrypointId: null, overrides: [], otherRules: 0, advanced: false, maxOverrides: 1,
      managed: { id: HTTP_DDOS, name: ddos.name, version: ddos.version },
    });
    const seeded = original.get(ent.id)!;
    const bank = await owner.get(base(ent.id));
    expect(bank.body).toMatchObject({ advanced: true, maxOverrides: 10, entrypointId: seeded.id });
    expect(bank.body.overrides.map((override: any) => [override.ruleId, override.position])).toEqual(seeded.rules.map((rule, i) => [rule.id, i + 1]));
    // Whatever comes after an enabled override for all requests never applies.
    const catchAll = seeded.rules.findIndex((rule) => rule.expression === 'true');
    expect(bank.body.overrides.map((override: any) => override.ineffective)).toEqual(seeded.rules.map((_, i) => i > catchAll));
  });

  test('lists the managed ruleset\'s rules and tags to override', async () => {
    const res = await owner.get(`${base(paid.id)}/rules`);
    expect(res.status).toBe(200);
    expect(res.body.rules.map((rule: any) => rule.id)).toEqual(ddos.rules.map((rule) => rule.id));
    const counts = new Map<string, number>();
    for (const rule of ddos.rules) for (const category of rule.categories) counts.set(category, (counts.get(category) ?? 0) + 1);
    expect(res.body.categories).toEqual([...counts].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => ({ name, count })));
  });

  test('the first override creates the entry point through a snapshot-tracked PUT and applies to all requests', async () => {
    const mark = ddosWrites().length;
    const res = await owner.post(`${base(free.id)}/overrides`, {
      description: 'Calmer', overrides: { sensitivity_level: 'low', action: 'managed_challenge', rules: [{ id: RULE_A.toUpperCase(), sensitivity_level: 'eoff' }] },
    });
    expect(res.status).toBe(201);
    expect(ddosWrites().slice(mark)).toEqual([expect.objectContaining({ method: 'PUT', path: `/zones/${free.id}/rulesets/phases/${PHASE}/entrypoint` })]);
    expect((await rulesOf(free.id))[0]).toMatchObject({
      action: 'execute', expression: 'true', description: 'Calmer',
      action_parameters: { id: HTTP_DDOS, overrides: { sensitivity_level: 'low', action: 'managed_challenge', rules: [{ id: RULE_A, sensitivity_level: 'eoff' }] } },
    });
    expect(res.body.overview.overrides).toEqual([expect.objectContaining({ description: 'Calmer', expression: 'true', position: 1 })]);
    const snapshot = h.database.sqlite.query<{ resource_key: string }, [string]>('SELECT resource_key FROM config_snapshots WHERE id = ?').get(res.body.snapshotId);
    expect(snapshot?.resource_key).toBe(PHASE);
    expect(h.audits('ddos.override.create')).toEqual([expect.objectContaining({
      status: 'ok', summary: expect.stringContaining("Add HTTP DDoS override 'Calmer' (all requests: sensitivity low, action managed_challenge, 1 rule override(s))"),
    })]);
  });

  test('without Enterprise: one override, for all requests, and no Log action', async () => {
    const mark = ddosWrites().length;
    const second = await owner.post(`${base(free.id)}/overrides`, { overrides: { sensitivity_level: 'medium' } });
    expect(second.status).toBe(422);
    expect(second.body.issues[0].code).toBe('plan_required');
    const scoped = await owner.post(`${base(paid.id)}/overrides`, { expression: `(http.host eq "api.${paid.name}")`, overrides: { sensitivity_level: 'low' } });
    expect(scoped.status).toBe(422);
    expect(scoped.body.issues[0].code).toBe('plan_required');
    const log = await owner.post(`${base(paid.id)}/overrides`, { overrides: { categories: [{ category: 'known-botnets', action: 'log' }] } });
    expect(log.status).toBe(422);
    expect(log.body.error).toContain('Log action');
    const scopeLater = await owner.patch(`${base(free.id)}/overrides/${(await rulesOf(free.id))[0]!.id}`, { expression: '(ip.src eq 192.0.2.1)' });
    expect(scopeLater.status).toBe(422);
    expect(ddosWrites()).toHaveLength(mark);
  });

  test('validates levels and refuses the same rule or tag twice', async () => {
    const mark = ddosWrites().length;
    expect((await owner.post(`${base(paid.id)}/overrides`, { overrides: { sensitivity_level: 'highest' } })).status).toBe(400);
    expect((await owner.post(`${base(paid.id)}/overrides`, { overrides: { action: 'js_challenge' } })).status).toBe(400);
    const twice = await owner.post(`${base(paid.id)}/overrides`, { overrides: { rules: [{ id: RULE_A, action: 'block' }, { id: RULE_A, sensitivity_level: 'low' }] } });
    expect(twice.status).toBe(400);
    expect(twice.body.error).toContain('overridden twice');
    expect(ddosWrites()).toHaveLength(mark);
  });

  test('updates an override in place; saving the same values changes nothing', async () => {
    const created = await owner.post(`${base(paid.id)}/overrides`, { overrides: { sensitivity_level: 'medium' } });
    expect(created.status).toBe(201);
    const ruleId = created.body.overview.overrides[0].ruleId;
    const res = await owner.patch(`${base(paid.id)}/overrides/${ruleId}`, {
      description: 'Checkout traffic', overrides: { sensitivity_level: 'low', categories: [{ category: 'known-botnets', action: 'block' }, { category: 'unusual-requests' }] },
    });
    expect(res.status).toBe(200);
    expect(await rulesOf(paid.id)).toEqual([expect.objectContaining({
      id: ruleId, description: 'Checkout traffic',
      // A tag entry that changes nothing is left out.
      action_parameters: { id: HTTP_DDOS, overrides: { sensitivity_level: 'low', categories: [{ category: 'known-botnets', action: 'block' }] } },
    })]);
    expect(h.audits('ddos.override.update')).toEqual([expect.objectContaining({ summary: expect.stringContaining('sensitivity low, 1 tag override(s)') })]);
    const again = await owner.patch(`${base(paid.id)}/overrides/${ruleId}`, { description: 'Checkout traffic' });
    expect(again.body.changed).toBe(false);
    expect(h.audits('ddos.override.update')).toHaveLength(1);
  });

  test('Enterprise: scoped overrides go first, Log is allowed, at most ten', async () => {
    const seeded = original.get(ent.id)!.rules.length;
    const scoped = await owner.post(`${base(ent.id)}/overrides`, {
      description: 'API', expression: '(http.request.uri.path wildcard "/api/*")', overrides: { action: 'log', sensitivity_level: 'eoff' },
    });
    expect(scoped.status).toBe(201);
    expect(scoped.body.overview.overrides.map((override: any) => override.description)).toEqual(['API', ...original.get(ent.id)!.rules.map((rule) => rule.description)]);
    for (let i = seeded + 1; i < 10; i++) {
      expect((await owner.post(`${base(ent.id)}/overrides`, { expression: `(http.host eq "h${i}.${ent.name}")`, overrides: { sensitivity_level: 'low' } })).status).toBe(201);
    }
    expect(await rulesOf(ent.id)).toHaveLength(10);
    const mark = ddosWrites().length;
    const eleventh = await owner.post(`${base(ent.id)}/overrides`, { expression: `(http.host eq "x.${ent.name}")`, overrides: {} });
    expect(eleventh.status).toBe(422);
    expect(eleventh.body.issues[0].code).toBe('limit_reached');
    expect(ddosWrites()).toHaveLength(mark);
  });

  test('an override behind one for all requests is flagged; it moves to the top, and overrides switch off and on', async () => {
    const list = async () => (await owner.get(base(ent.id))).body.overrides as any[];
    const catchAll = (await list()).find((override) => override.expression === 'true');
    expect(catchAll.ineffective).toBe(false);
    const moved = await owner.patch(`${base(ent.id)}/overrides/${catchAll.ruleId}`, { first: true });
    expect(moved.status).toBe(200);
    expect(moved.body.overview.overrides.map((override: any) => override.ineffective)).toEqual([false, ...Array(9).fill(true)]);
    expect(h.audits('ddos.override.move')).toEqual([expect.objectContaining({ summary: expect.stringContaining('to the top') })]);
    const api = (await list()).find((override) => override.description === 'API');
    const first = await owner.patch(`${base(ent.id)}/overrides/${api.ruleId}`, { first: true });
    expect(first.body.overview.overrides.slice(0, 3).map((override: any) => [override.ruleId, override.ineffective]))
      .toEqual([[api.ruleId, false], [catchAll.ruleId, false], [expect.any(String), true]]);
    const off = await owner.patch(`${base(ent.id)}/overrides/${catchAll.ruleId}`, { enabled: false });
    expect(off.body.overview.overrides.every((override: any) => !override.ineffective)).toBe(true);
    expect((await rulesOf(ent.id))[1]).toMatchObject({ id: catchAll.ruleId, enabled: false });
    expect(h.audits('ddos.override.disable')).toHaveLength(1);
    expect((await owner.patch(`${base(ent.id)}/overrides/${catchAll.ruleId}`, { enabled: true })).status).toBe(200);
    expect(h.audits('ddos.override.enable')).toHaveLength(1);
  });

  test('viewers read but cannot change overrides', async () => {
    const mark = ddosWrites().length;
    expect((await viewer.get(base(paid.id))).status).toBe(200);
    expect((await viewer.post(`${base(paid.id)}/overrides`, { overrides: {} })).status).toBe(403);
    expect((await viewer.del(`${base(paid.id)}/overrides/${(await rulesOf(paid.id))[0]!.id}`)).status).toBe(403);
    expect((await viewer.get(base(free.id))).status).toBe(404);
    expect(ddosWrites()).toHaveLength(mark);
  });

  test('a Cloudflare refusal is returned and audited', async () => {
    const ruleId = (await rulesOf(paid.id))[0]!.id;
    h.override('PATCH', /\/rulesets\/[0-9a-f]+\/rules\/[0-9a-f]+$/, () => h.cfError(403, 20206, 'not entitled'), { once: true });
    const refused = await owner.patch(`${base(paid.id)}/overrides/${ruleId}`, { description: 'Refused' });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body).toMatchObject({ cfStatus: 403 });
    expect(h.audits('ddos.override.update').at(-1)).toMatchObject({ status: 'error' });
    expect((await rulesOf(paid.id))[0]).toMatchObject({ description: 'Checkout traffic' });
  });

  test('removing an override restores the defaults, and rolling back its snapshot restores it', async () => {
    const ruleId = (await rulesOf(free.id))[0]!.id;
    const res = await owner.del(`${base(free.id)}/overrides/${ruleId}`);
    expect(res.status).toBe(200);
    expect(res.body.overview.overrides).toEqual([]);
    expect(await rulesOf(free.id)).toEqual([]);
    expect(h.audits('ddos.override.delete')).toEqual([expect.objectContaining({ summary: expect.stringContaining("Remove HTTP DDoS override 'Calmer': Cloudflare defaults apply again") })]);
    expect((await owner.del(`${base(free.id)}/overrides/${ruleId}`)).status).toBe(404);
    const rollback = await owner.post(`/api/snapshots/${res.body.snapshotId}/rollback`);
    expect(rollback.status).toBe(200);
    expect((await owner.get(base(free.id))).body.overrides).toEqual([expect.objectContaining({
      description: 'Calmer', overrides: { sensitivity_level: 'low', action: 'managed_challenge', categories: [], rules: [{ id: RULE_A, sensitivity_level: 'eoff' }] },
    })]);
  });
});
