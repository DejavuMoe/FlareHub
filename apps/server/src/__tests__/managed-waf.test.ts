import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// WAF managed rules against the demo's fake Cloudflare: Northwind's Business shop starts without a managed-phase
// entry point; its Free labs zone has the Free Managed Ruleset deployed and may deploy nothing else.
const h = await demoHarness('managed-waf');
const { accountByKey, zoneByName } = await import('../demo/data');
const { CLOUDFLARE_MANAGED: CLOUDFLARE, FREE_MANAGED, MANAGED_PHASE: PHASE, MANAGED_RULESETS, OWASP, OWASP_SCORE_RULE: SCORE_RULE, managedRuleset } =
  await import('../demo/fake-managed');
const { dispatch } = await import('../demo/router');
const paid = zoneByName('northwind-shop.example');
const free = zoneByName('northwind-labs.example');
const cloudflare = managedRuleset(CLOUDFLARE)!;
const ruleOf = (description: string) => cloudflare.rules.find((rule) => rule.description === description)!.id;
const LOG4J = ruleOf('Log4j Headers');
const PHP_DANGEROUS = ruleOf('PHP - Dangerous Functions');
const base = (zoneId = paid.id) => `/api/zones/${zoneId}/waf/managed`;
const wafWrites = () => h.calls.filter((call) => call.method !== 'GET' && call.path.includes('/rulesets'));

/** Talks to the fake past FlareHub (not recorded in `h.calls`). */
async function upstream(method: string, path: string, body?: unknown) {
  const res = await dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    method, headers: { authorization: `Bearer ${accountByKey('northwind').credential.secret}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await res.json()) as { success: boolean; result: any };
}
const entrypoint = async (zoneId = paid.id) => {
  const res = await upstream('GET', `/zones/${zoneId}/rulesets/phases/${PHASE}/entrypoint`);
  return res.success ? res.result as { id: string; rules: any[] } : null;
};
const rulesOf = async (zoneId = paid.id) => (await entrypoint(zoneId))?.rules ?? [];

const owner = await h.owner('northwind');
const viewer = await h.user('viewer', { zone: paid.id });
const original = new Map<string, Awaited<ReturnType<typeof entrypoint>>>();
for (const zone of [paid, free]) original.set(zone.id, await entrypoint(zone.id));

afterAll(async () => {
  // The fake is shared by every test file of the run: put the entry points back.
  for (const [zoneId, before] of original) {
    const now = await entrypoint(zoneId);
    if (before) await upstream('PUT', `/zones/${zoneId}/rulesets/phases/${PHASE}/entrypoint`, { rules: before.rules });
    else if (now) await upstream('DELETE', `/zones/${zoneId}/rulesets/${now.id}`);
  }
  h.cleanup();
});

describe('WAF managed rules', () => {
  test('lists the phase\'s managed rulesets with what the plan may deploy, and what is deployed', async () => {
    const res = await owner.get(base(free.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ zone: { plan: 'free' }, entrypointId: original.get(free.id)!.id, exceptions: [], otherRules: 0, regexAllowed: false });
    expect(res.body.deployments).toEqual([expect.objectContaining({ rulesetId: FREE_MANAGED, enabled: true, expression: 'true', position: 1 })]);
    // The phase's managed rulesets only (not the DDoS one), each available as its plans say.
    const phase = MANAGED_RULESETS.filter((ruleset) => ruleset.phase === PHASE);
    expect(res.body.rulesets.map((ruleset: any) => [ruleset.id, ruleset.available])).toEqual(phase.map((ruleset) => [ruleset.id, ruleset.plans.includes('free')]));
    expect(res.body.rulesets.find((ruleset: any) => ruleset.id === FREE_MANAGED).key).toBe('free');

    // Before anything is deployed there is no entry point.
    expect(original.get(paid.id)).toBeNull();
    expect((await owner.get(base())).body).toMatchObject({ zone: { plan: 'business' }, entrypointId: null, deployments: [], exceptions: [], otherRules: 0, regexAllowed: true });
  });

  test('refuses a ruleset the zone\'s plan does not include, before calling Cloudflare', async () => {
    const mark = wafWrites().length;
    const res = await owner.put(`${base(free.id)}/deployments/${CLOUDFLARE}`, {});
    expect(res.status).toBe(422);
    expect(res.body.issues[0].code).toBe('plan_required');
    expect(wafWrites()).toHaveLength(mark);
  });

  test('the first deployment creates the entry point through a snapshot-tracked PUT; OWASP starts at paranoia level 1', async () => {
    const mark = wafWrites().length;
    const res = await owner.put(`${base()}/deployments/${OWASP}`, {});
    expect(res.status).toBe(200);
    expect(wafWrites().slice(mark)).toEqual([expect.objectContaining({ method: 'PUT', path: `/zones/${paid.id}/rulesets/phases/${PHASE}/entrypoint` })]);
    expect(res.body.overview.deployments).toEqual([expect.objectContaining({
      rulesetId: OWASP, name: 'Cloudflare OWASP Core Ruleset', enabled: true, expression: 'true', position: 1,
      owasp: { paranoiaLevel: 1, scoreThreshold: null, action: null },
    })]);
    expect((await rulesOf())[0]).toMatchObject({
      action: 'execute', expression: 'true',
      action_parameters: { id: OWASP, overrides: { categories: [2, 3, 4].map((level) => ({ category: `paranoia-level-${level}`, enabled: false })) } },
    });
    const snapshot = h.database.sqlite.query<{ resource_key: string }, [string]>('SELECT resource_key FROM config_snapshots WHERE id = ?').get(res.body.snapshotId);
    expect(snapshot?.resource_key).toBe(PHASE);
    expect(h.audits('waf.managed.deploy')).toEqual([expect.objectContaining({ status: 'ok', summary: expect.stringContaining('Deploy Cloudflare OWASP Core Ruleset (PL1') })]);
  });

  test('deploys more rulesets after the first and updates one in place, keeping rule ids', async () => {
    let mark = wafWrites().length;
    const added = await owner.put(`${base()}/deployments/${CLOUDFLARE}`, {
      overrides: { action: 'log', categories: [{ category: 'wordpress', enabled: false }], rules: [{ id: PHP_DANGEROUS, enabled: true, action: 'block' }] },
    });
    expect(added.status).toBe(200);
    const entry = (await entrypoint())!;
    expect(wafWrites().slice(mark)).toEqual([expect.objectContaining({ method: 'POST', path: `/zones/${paid.id}/rulesets/${entry.id}/rules` })]);
    expect(added.body.overview.deployments.map((deployment: any) => deployment.rulesetId)).toEqual([OWASP, CLOUDFLARE]);
    const owaspRuleId = entry.rules[0]!.id;

    mark = wafWrites().length;
    const owasp = await owner.put(`${base()}/deployments/${OWASP}`, { owasp: { paranoiaLevel: 3, scoreThreshold: 25, action: 'log' } });
    expect(owasp.status).toBe(200);
    expect(wafWrites().slice(mark)).toEqual([expect.objectContaining({ method: 'PATCH', path: expect.stringContaining(`/rules/${owaspRuleId}`) })]);
    const [first] = await rulesOf();
    expect(first.id).toBe(owaspRuleId);
    expect(first.action_parameters.overrides).toEqual({
      categories: [{ category: 'paranoia-level-4', enabled: false }],
      rules: [{ id: SCORE_RULE, score_threshold: 25, action: 'log' }],
    });
    expect(owasp.body.overview.deployments[0].owasp).toEqual({ paranoiaLevel: 3, scoreThreshold: 25, action: 'log' });
    expect(h.audits('waf.managed.update')).toEqual([expect.objectContaining({ summary: expect.stringContaining('PL3, threshold 25, log') })]);
  });

  test('turns a deployment off and on without touching its overrides; an unchanged save writes nothing', async () => {
    const before = structuredClone((await rulesOf())[1]!.action_parameters);
    const off = await owner.patch(`${base()}/deployments/${CLOUDFLARE}`, { enabled: false });
    expect(off.status).toBe(200);
    expect((await rulesOf())[1]).toMatchObject({ enabled: false, action_parameters: before });
    expect(h.audits('waf.managed.disable')).toEqual([expect.objectContaining({ summary: expect.stringMatching(/^Disable Cloudflare Managed Ruleset/) })]);

    const current = off.body.overview.deployments[1];
    const mark = wafWrites().length;
    const same = await owner.put(`${base()}/deployments/${CLOUDFLARE}`, { enabled: false, expression: current.expression, overrides: current.overrides });
    expect(same.body).toMatchObject({ changed: false, snapshotId: null });
    expect(wafWrites()).toHaveLength(mark);
    expect((await owner.patch(`${base()}/deployments/${CLOUDFLARE}`, { enabled: true })).status).toBe(200);
  });

  test('adds exceptions in front of every deployment and edits, toggles and deletes them', async () => {
    const mark = wafWrites().length;
    const created = await owner.post(`${base()}/exceptions`, {
      description: 'Office scanner', expression: '(ip.src in {198.51.100.0/24})', skip: { kind: 'rules', rules: { [CLOUDFLARE]: [LOG4J] } },
    });
    expect(created.status).toBe(201);
    expect(wafWrites()[mark]!.body).toMatchObject({ action: 'skip', position: { index: 1 }, action_parameters: { rules: { [CLOUDFLARE]: [LOG4J] } }, logging: { enabled: true } });
    const [exception] = created.body.overview.exceptions;
    expect(exception).toMatchObject({ description: 'Office scanner', position: 1, ineffective: false, skip: { kind: 'rules' } });
    expect(created.body.overview.deployments.map((deployment: any) => deployment.position)).toEqual([2, 3]);

    const renamed = await owner.patch(`${base()}/exceptions/${exception.ruleId}`, { description: 'Office scanner range', skip: { kind: 'all' } });
    expect(renamed.body.overview.exceptions[0]).toMatchObject({ ruleId: exception.ruleId, description: 'Office scanner range', skip: { kind: 'all' } });
    expect((await owner.patch(`${base()}/exceptions/${exception.ruleId}`, { enabled: false })).body.overview.exceptions[0].enabled).toBe(false);
    expect(h.audits('waf.exception.disable')).toHaveLength(1);

    const before = wafWrites().length;
    expect((await owner.post(`${base()}/exceptions`, { expression: 'true', skip: { kind: 'rulesets', rulesetIds: ['e'.repeat(32)] } })).status).toBe(400);
    expect((await owner.post(`${base()}/exceptions`, { expression: 'true', skip: { kind: 'rules', rules: {} } })).status).toBe(400);
    expect(wafWrites()).toHaveLength(before);

    const deleted = await owner.del(`${base()}/exceptions/${exception.ruleId}`);
    expect(deleted.body.overview.exceptions).toEqual([]);
    expect(h.audits('waf.exception.delete')).toEqual([expect.objectContaining({ summary: `Delete WAF exception 'Office scanner range' (${paid.name}; snapshot ${deleted.body.snapshotId})` })]);
  });

  test('marks an exception after the deployments it skips as having no effect, and moves it to the top', async () => {
    const entry = (await entrypoint())!;
    // A skip FlareHub cannot describe, added past FlareHub: moving it must keep it exactly as it is.
    const added = await upstream('POST', `/zones/${paid.id}/rulesets/${entry.id}/rules`, {
      action: 'skip', expression: 'true', description: 'Too late', action_parameters: { rulesets: [OWASP], phases: ['http_ratelimit'] },
    });
    const late = (added.result.rules as any[]).at(-1)!;
    const res = await owner.get(base());
    expect(res.body.exceptions).toEqual([expect.objectContaining({ ruleId: late.id, description: 'Too late', ineffective: true, position: 3 })]);

    const mark = wafWrites().length;
    const moved = await owner.patch(`${base()}/exceptions/${late.id}`, { first: true });
    expect(moved.status).toBe(200);
    expect(wafWrites()[mark]!.body).toMatchObject({ position: { index: 1 }, action_parameters: { rulesets: [OWASP], phases: ['http_ratelimit'] } });
    expect(moved.body.overview.exceptions).toEqual([expect.objectContaining({ ruleId: late.id, position: 1, ineffective: false })]);
    expect(h.audits('waf.exception.move')).toEqual([expect.objectContaining({ summary: expect.stringContaining("Move WAF exception 'Too late' to the top") })]);
    // Already first: nothing to do.
    expect((await owner.patch(`${base()}/exceptions/${late.id}`, { first: true })).body.changed).toBe(false);
    // Switching it off keeps the skip FlareHub does not edit.
    const off = await owner.patch(`${base()}/exceptions/${late.id}`, { enabled: false });
    expect(off.body.overview.exceptions[0]).toMatchObject({ enabled: false, skip: null });
    expect((await rulesOf())[0]).toMatchObject({ id: late.id, enabled: false, action_parameters: { rulesets: [OWASP], phases: ['http_ratelimit'] } });
    expect(h.audits('waf.exception.disable')).toHaveLength(2);
    expect((await upstream('DELETE', `/zones/${paid.id}/rulesets/${entry.id}/rules/${late.id}`)).success).toBe(true);
  });

  test('refuses regular expressions on plans without them', async () => {
    const res = await owner.post(`${base(free.id)}/exceptions`, { expression: 'http.request.uri.path matches "^/api"', skip: { kind: 'all' } });
    expect(res.status).toBe(422);
    expect(res.body.issues[0].code).toBe('regex_not_allowed');
  });

  test('a Cloudflare refusal is returned and audited', async () => {
    h.override('POST', /\/rulesets\/[0-9a-f]+\/rules$/, () => h.cfError(400, 20120, 'invalid skip rule'), { once: true });
    const refused = await owner.post(`${base()}/exceptions`, { expression: '(ip.src eq 192.0.2.1)', skip: { kind: 'all' } });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body).toMatchObject({ cfStatus: 400 });
    expect(h.audits('waf.exception.create').at(-1)).toMatchObject({ status: 'error' });
    expect((await owner.get(base())).body.exceptions).toEqual([]);
  });

  test('reads a managed ruleset\'s rules and tags; refuses ids that are not managed rulesets', async () => {
    const res = await owner.get(`${base()}/rulesets/${CLOUDFLARE}`);
    expect(res.status).toBe(200);
    expect(res.body.rules).toHaveLength(cloudflare.rules.length);
    const counts = new Map<string, number>();
    for (const rule of cloudflare.rules) for (const category of rule.categories) counts.set(category, (counts.get(category) ?? 0) + 1);
    expect(res.body.categories).toEqual([...counts].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => ({ name, count })));
    expect((await owner.get(`${base()}/rulesets/not-an-id`)).status).toBe(400);
    expect((await owner.get(`${base()}/rulesets/${(await entrypoint())!.id}`)).status).toBe(404);
  });

  test('viewers read but cannot change managed rules', async () => {
    const mark = wafWrites().length;
    expect((await viewer.get(base())).status).toBe(200);
    expect((await viewer.patch(`${base()}/deployments/${CLOUDFLARE}`, { enabled: false })).status).toBe(403);
    expect((await viewer.post(`${base()}/exceptions`, { expression: 'true', skip: { kind: 'all' } })).status).toBe(403);
    expect((await viewer.get(base(free.id))).status).toBe(404);
    expect(wafWrites()).toHaveLength(mark);
  });

  test('removes a deployment, and rolling back its snapshot restores it', async () => {
    const res = await owner.del(`${base()}/deployments/${CLOUDFLARE}`);
    expect(res.status).toBe(200);
    expect(res.body.overview.deployments.map((deployment: any) => deployment.rulesetId)).toEqual([OWASP]);
    expect(h.audits('waf.managed.remove')).toHaveLength(1);
    const rollback = await owner.post(`/api/snapshots/${res.body.snapshotId}/rollback`);
    expect(rollback.status).toBe(200);
    expect((await owner.get(base())).body.deployments.map((deployment: any) => deployment.rulesetId)).toEqual([OWASP, CLOUDFLARE]);
  });
});
