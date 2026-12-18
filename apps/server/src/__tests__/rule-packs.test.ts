import { afterAll, describe, expect, test } from 'bun:test';
import { RULE_PACK_PHASES, RULE_PACK_TWEAKS, RulePackSchema, ZONE_SETTINGS, rulePackRef } from '@flarehub/shared';
import { demoHarness } from './harness';

// Rule packs against the demo's fake Cloudflare: kite-sandbox.example (Free, no rules yet) takes the packs; kitelabs.example
// (Pro, two custom rules and a rate limiting rule) is the second zone of bulk roll-outs.
const h = await demoHarness('rule-packs');
const { accountByKey, zoneByName } = await import('../demo/data');
const { getZoneSettingDirect, setZoneSettingDirect } = await import('../demo/fake-zone');
const { resetZoneRulesets } = await import('../demo/fake-rulesets');
const { dispatch } = await import('../demo/router');
const { BUILTIN_RULE_PACKS } = await import('../data/rule-packs');
const { POWER_TWEAKS } = await import('../services/power-tweaks');
const { RULESET_PHASES, validateRule } = await import('../services/rulesets');

const kite = accountByKey('kite');
const free = zoneByName('kite-sandbox.example');
const pro = zoneByName('kitelabs.example');
const owner = await h.owner('kite');
const operator = await h.user('operator', { account: kite.id });
const viewer = await h.user('viewer', { account: kite.id });
const outsider = await h.user('operator', { zone: pro.id });

// A role that may change rules but not SSL/TLS settings.
const rulesRole = await owner.post('/api/rbac/roles', { name: 'Rules editor', capabilities: ['asset:read', 'rulesets:write', 'tweaks:write'] });
await owner.post('/api/rbac/users', { email: 'rules@harness.test', password: 'harness-password-1', bindings: [{ roleId: rulesRole.body.role.id, scopeType: 'global' }] });
const rulesEditor = new h.Client();
await rulesEditor.post('/api/auth/login', { email: 'rules@harness.test', password: 'harness-password-1' });

const SETTINGS = ['always_use_https', 'min_tls_version', 'tls_1_3', 'automatic_https_rewrites', 'security_header', 'brotli', 'polish', 'browser_check', 'email_obfuscation'];
const before = new Map(SETTINGS.flatMap((id) => [free, pro].map((zone) => [`${zone.id}:${id}`, getZoneSettingDirect(zone.id, id)] as const)));

afterAll(() => {
  for (const [key, value] of before) {
    const [zoneId, id] = key.split(':') as [string, string];
    if (value !== undefined) setZoneSettingDirect(zoneId, id, value);
  }
  resetZoneRulesets(free.id);
  resetZoneRulesets(pro.id);
  h.cleanup();
});

const zoneBase = (zoneId: string, packId: string) => `/api/zones/${zoneId}/rule-packs/${packId}`;
const rules = async (zoneId: string, phase: string) =>
  ((await owner.get(`/api/zones/${zoneId}/rulesets?phase=${phase}`)).body.phases[0].rules as Array<Record<string, any>>);

/** A small valid pack; `extra` overrides top-level fields. */
const communityPack = (extra: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  id: 'community-basics',
  name: 'Community basics',
  description: 'Two rules and a setting shared by a community member.',
  author: 'A. Contributor',
  version: '1.0.0',
  homepage: 'https://example.com/packs/community-basics',
  items: [
    {
      id: 'block-admin', kind: 'rule', title: 'Block /admin', explain: 'Nobody needs /admin on this site.', phase: 'http_request_firewall_custom',
      rule: { expression: 'starts_with(http.request.uri.path, "/admin")', action: 'block' },
    },
    { id: 'brotli', kind: 'setting', title: 'Brotli', explain: 'Smaller responses.', setting: 'brotli', value: 'on' },
  ],
  ...extra,
});

describe('built-in packs', () => {
  test('every built-in pack passes the pack schema and only names settings, tweaks and phases FlareHub knows', () => {
    const settings = new Set(ZONE_SETTINGS.map((setting) => setting.id));
    for (const input of BUILTIN_RULE_PACKS) {
      const pack = RulePackSchema.parse(input);
      for (const item of pack.items) {
        if (item.kind === 'setting') expect(settings.has(item.setting)).toBe(true);
        if (item.kind === 'rule') {
          expect(RULESET_PHASES[item.phase]).toBeDefined();
          // Every rule of the built-in packs works on the Free plan (no regex, Free rate limiting limits).
          expect(validateRule(item.phase, 'free', { ...item.rule }, 0)).toEqual([]);
        }
      }
    }
    expect(Object.keys(RULE_PACK_PHASES).every((phase) => RULESET_PHASES[phase])).toBe(true);
    // The tweak values a pack may set are the registry's.
    for (const [id, values] of Object.entries(RULE_PACK_TWEAKS)) expect(POWER_TWEAKS.find((tweak) => tweak.id === id)?.values).toEqual([...values]);
  });

  test('anyone who can read assets lists the packs with their minimum plan', async () => {
    expect((await h.anonymous().get('/api/rule-packs')).status).toBe(401);
    const res = await viewer.get('/api/rule-packs');
    expect(res.status).toBe(200);
    const byId = new Map(res.body.packs.map((pack: any) => [pack.id, pack]));
    expect([...byId.keys()]).toEqual(['static-site-hardening', 'wordpress-basics', 'api-only-origin', 'static-assets-caching']);
    expect(byId.get('static-site-hardening')).toMatchObject({ source: 'builtin', minPlan: 'free', counts: { settings: 5, rules: 3 } });
    // Polish needs Pro.
    expect(byId.get('wordpress-basics')).toMatchObject({ minPlan: 'pro' });
    const detail = await viewer.get('/api/rule-packs/static-site-hardening');
    expect(detail.body.pack.pack.items[0]).toMatchObject({ id: 'https-only', kind: 'setting', setting: 'always_use_https' });
    expect((await viewer.get('/api/rule-packs/nope')).status).toBe(404);
  });
});

describe('pack validation', () => {
  const issues = (input: unknown) => {
    const parsed = RulePackSchema.safeParse(input);
    return parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
  };

  test('refuses anything that is not plain, known data', () => {
    expect(issues(communityPack())).toEqual([]);
    // Unknown keys anywhere, including a rule ref (FlareHub sets refs itself) and a script field.
    expect(issues(communityPack({ script: 'alert(1)' })).join()).toContain('script');
    const withRef = communityPack();
    (withRef.items[0] as any).rule.ref = 'mine';
    expect(issues(withRef).join()).toContain('ref');
    // Actions that deploy code or rulesets are not available, nor parameters the action does not have.
    const execute = communityPack();
    (execute.items[0] as any).rule = { expression: 'true', action: 'execute', action_parameters: { id: 'efb7b8c949ac4650a09736fc376e9aee' } };
    expect(issues(execute).join()).toContain("Action 'execute' is not available");
    const parameter = communityPack();
    (parameter.items[0] as any).rule.action_parameters = { response: { status_code: 403 }, script: 'x' };
    expect(issues(parameter).join()).toContain("'script' is not a parameter");
    const proto = communityPack();
    (proto.items[0] as any).rule.action_parameters = JSON.parse('{"response":{"__proto__":{"polluted":true}}}');
    expect(issues(proto).join()).toContain('__proto__');
    // Settings and values come from the catalogue; ids are unique; the homepage is https.
    const setting = communityPack();
    (setting.items[1] as any).value = 'maybe';
    expect(issues(setting).join()).toContain('brotli must be "on" or "off"');
    const unknown = communityPack();
    (unknown.items[1] as any).setting = 'turbo_mode';
    expect(issues(unknown).join()).toContain("Unknown zone setting 'turbo_mode'");
    const twice = communityPack();
    (twice.items[1] as any).id = 'block-admin';
    expect(issues(twice).join()).toContain('used twice');
    expect(issues(communityPack({ homepage: 'http://example.com' })).join()).toContain('HTTPS');
    expect(issues(communityPack({ id: 'Bad_Id' })).join()).toContain('lowercase');
    expect(issues(communityPack({ schemaVersion: 2 }))).not.toEqual([]);
    // Rate limiting rules need their configuration; other phases refuse one.
    const rate = communityPack();
    (rate.items[0] as any).phase = 'http_ratelimit';
    expect(issues(rate).join()).toContain('need a ratelimit configuration');
    // Size limits.
    const big = communityPack();
    big.items = Array.from({ length: 51 }, (_, i) => ({ ...big.items[1]!, id: `s${i}`, setting: 'brotli' })) as any;
    expect(issues(big).length).toBeGreaterThan(0);
    const long = communityPack({ description: 'x'.repeat(1001) });
    expect(issues(long).join()).toContain('description');
  });
});

describe('importing and deleting packs', () => {
  test('needs system:admin, validates before storing and audits', async () => {
    expect((await operator.post('/api/rule-packs', { pack: communityPack() })).status).toBe(403);
    expect((await viewer.post('/api/rule-packs', { pack: communityPack() })).status).toBe(403);
    const bad = await owner.post('/api/rule-packs', { pack: communityPack({ homepage: 'ftp://example.com' }) });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toContain('pack.homepage');
    const huge = await owner.post('/api/rule-packs', { pack: communityPack({ description: 'x'.repeat(600 * 1024) }) });
    expect(huge.status).toBe(413);
    expect(h.database.sqlite.query('SELECT COUNT(*) AS n FROM rule_packs').get()).toEqual({ n: 0 });

    const created = await owner.post('/api/rule-packs', { pack: communityPack() });
    expect(created.status).toBe(201);
    expect(created.body.pack).toMatchObject({ id: 'community-basics', source: 'imported', importedBy: expect.any(String), counts: { settings: 1, rules: 1 } });
    expect(h.audits('rule_pack.import').at(-1)).toMatchObject({ status: 'ok', targetScope: 'global' });
    expect(h.audits('rule_pack.import').at(-1)!.summary).toContain("'Community basics' (community-basics) version 1.0.0");

    // The same id again is a conflict unless the import replaces it; a built-in pack's id is never taken.
    const again = await owner.post('/api/rule-packs', { pack: communityPack({ version: '1.1.0' }) });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ code: 'pack_exists', version: '1.0.0' });
    const replaced = await owner.post('/api/rule-packs', { pack: communityPack({ version: '1.1.0' }), replace: true });
    expect(replaced.status).toBe(200);
    expect(replaced.body).toMatchObject({ replaced: '1.0.0', pack: { version: '1.1.0' } });
    expect(h.audits('rule_pack.replace').at(-1)!.summary).toContain('1.0.0 → 1.1.0');
    expect((await owner.post('/api/rule-packs', { pack: communityPack({ id: 'wordpress-basics' }) })).body.code).toBe('pack_builtin');
    expect((await viewer.get('/api/rule-packs')).body.packs.map((pack: any) => pack.id)).toContain('community-basics');
  });

  test('deletes imported packs only', async () => {
    await owner.post('/api/rule-packs', { pack: communityPack({ id: 'throwaway' }) });
    expect((await operator.del('/api/rule-packs/throwaway')).status).toBe(403);
    expect((await owner.del('/api/rule-packs/throwaway')).status).toBe(204);
    expect(h.audits('rule_pack.delete').at(-1)!.summary).toContain('throwaway');
    expect((await owner.del('/api/rule-packs/throwaway')).status).toBe(404);
    expect((await owner.del('/api/rule-packs/static-site-hardening')).status).toBe(409);
  });
});

describe('applying a pack to one zone', () => {
  test('previews every item against the zone: current vs. target, plan gating with the reason', async () => {
    expect((await outsider.get(`${zoneBase(free.id, 'wordpress-basics')}/preview`)).status).toBeGreaterThanOrEqual(403);
    const res = await viewer.get(`${zoneBase(free.id, 'wordpress-basics')}/preview`);
    expect(res.status).toBe(200);
    expect(res.body.zone).toMatchObject({ name: 'kite-sandbox.example', plan: 'free' });
    const byId = new Map(res.body.items.map((item: any) => [item.id, item]));
    expect(byId.get('polish')).toMatchObject({ status: 'blocked', blockedBy: 'plan', minPlan: 'pro', optional: true, current: null, desired: 'lossless' });
    expect((byId.get('polish') as any).reason).toContain('Needs the Pro plan');
    expect(byId.get('login-challenge')).toMatchObject({ status: 'change', ruleAction: 'create', current: null, capability: 'rulesets:write' });
    expect((byId.get('login-challenge') as any).desired).toMatchObject({ ref: 'fhpack_wordpress-basics_login-challenge', description: '[pack:wordpress-basics] WordPress: challenge login and admin' });
    expect(byId.get('brotli')).toMatchObject({ kind: 'setting', current: 'on', desired: 'on', status: 'unchanged', capability: 'tweaks:write' });
    expect(res.body.installedRules).toEqual([]);
  });

  test('applies the chosen items through the audited write paths, tagging every rule', async () => {
    const items = ['https-only', 'min-tls', 'read-only-methods', 'probe-paths', 'security-headers'];
    expect((await viewer.post(`${zoneBase(free.id, 'static-site-hardening')}/apply`, { items })).status).toBe(403);
    const calls = h.calls.length;
    expect((await operator.post(`${zoneBase(free.id, 'static-site-hardening')}/apply`, { items: ['nope'] })).status).toBe(400);
    expect((await operator.post(`${zoneBase(free.id, 'static-site-hardening')}/apply`, { items: [] })).status).toBe(400);
    expect(h.calls.slice(calls).filter((call) => call.method !== 'GET')).toEqual([]);

    const res = await operator.post(`${zoneBase(free.id, 'static-site-hardening')}/apply`, { items });
    expect(res.status).toBe(200);
    expect(res.body.summary).toEqual({ changed: 5, unchanged: 0, skipped: 0, failed: 0 });
    expect(res.body.items.every((item: any) => item.snapshotId)).toBe(true);
    expect(res.body.items.map((item: any) => item.resource)).toEqual([
      'zone_setting:always_use_https', 'zone_setting:min_tls_version', 'ruleset:http_request_firewall_custom', 'ruleset:http_request_firewall_custom', 'ruleset:http_response_headers_transform',
    ]);
    expect(getZoneSettingDirect(free.id, 'always_use_https')).toBe('on');
    expect(getZoneSettingDirect(free.id, 'min_tls_version')).toBe('1.2');
    const waf = await rules(free.id, 'http_request_firewall_custom');
    expect(waf.map((rule) => rule.ref)).toEqual([rulePackRef('static-site-hardening', 'read-only-methods'), rulePackRef('static-site-hardening', 'probe-paths')]);
    expect(waf[0]).toMatchObject({ action: 'block', description: '[pack:static-site-hardening] Static site: allow only GET, HEAD and OPTIONS', expression: 'not http.request.method in {"GET" "HEAD" "OPTIONS"}' });
    expect((await rules(free.id, 'http_response_headers_transform'))[0]!.action_parameters.headers['X-Frame-Options']).toEqual({ operation: 'set', value: 'SAMEORIGIN' });

    expect(h.audits('rule_pack.apply').at(-1)).toMatchObject({ status: 'ok', targetScope: `zone:${free.id}` });
    expect(h.audits('rule_pack.apply').at(-1)!.summary).toContain("'Static site hardening' 1.0.0 applied to kite-sandbox.example: 5 changed");
    expect(h.audits('rulesets.rule.create').at(-1)!.summary).toContain('[pack:static-site-hardening]');
    expect(h.audits('rule_pack.apply').filter((row) => row.summary.includes('min_tls_version'))).toHaveLength(1);
  });

  test('applying again changes nothing and writes nothing', async () => {
    const items = ['https-only', 'min-tls', 'read-only-methods', 'probe-paths', 'security-headers'];
    const writes = h.writes().length;
    const res = await operator.post(`${zoneBase(free.id, 'static-site-hardening')}/apply`, { items });
    expect(res.body.summary).toEqual({ changed: 0, unchanged: 5, skipped: 0, failed: 0 });
    expect(h.writes()).toHaveLength(writes);
    expect(await rules(free.id, 'http_request_firewall_custom')).toHaveLength(2);
    const preview = await viewer.get(`${zoneBase(free.id, 'static-site-hardening')}/preview`);
    expect(preview.body.items.filter((item: any) => items.includes(item.id)).map((item: any) => item.status)).toEqual(Array(5).fill('unchanged'));
    expect(preview.body.installedRules.map((rule: any) => rule.itemId)).toEqual(['read-only-methods', 'probe-paths', 'security-headers']);
  });

  test('a new version of a pack updates its rules in place', async () => {
    const v2 = communityPack({ version: '2.0.0' });
    await owner.post('/api/rule-packs', { pack: communityPack(), replace: true });
    expect((await operator.post(`${zoneBase(free.id, 'community-basics')}/apply`, { items: ['block-admin'] })).body.summary.changed).toBe(1);
    const created = (await rules(free.id, 'http_request_firewall_custom')).find((rule) => rule.ref === rulePackRef('community-basics', 'block-admin'))!;
    (v2.items[0] as any).rule.expression = 'starts_with(http.request.uri.path, "/admin") or starts_with(http.request.uri.path, "/console")';
    await owner.post('/api/rule-packs', { pack: v2, replace: true });
    const preview = await viewer.get(`${zoneBase(free.id, 'community-basics')}/preview`);
    expect(preview.body.items[0]).toMatchObject({ status: 'change', ruleAction: 'update' });
    const res = await operator.post(`${zoneBase(free.id, 'community-basics')}/apply`, { items: ['block-admin'] });
    expect(res.body.summary.changed).toBe(1);
    const after = await rules(free.id, 'http_request_firewall_custom');
    expect(after).toHaveLength(3);
    expect(after.find((rule) => rule.ref === rulePackRef('community-basics', 'block-admin'))).toMatchObject({ id: created.id, expression: (v2.items[0] as any).rule.expression });
    expect(h.audits('rulesets.rule.update').at(-1)!.summary).toContain('[pack:community-basics]');
  });

  test('items the plan cannot take are skipped with the reason; the rule quota of the phase counts', async () => {
    const writes = h.writes('/settings/polish').length;
    const res = await owner.post(`${zoneBase(free.id, 'wordpress-basics')}/apply`, { items: ['polish', 'brotli'] });
    expect(res.body.items).toEqual([
      expect.objectContaining({ id: 'brotli', status: 'unchanged' }),
      expect.objectContaining({ id: 'polish', status: 'skipped', error: expect.stringContaining('Needs the Pro plan') }),
    ]);
    expect(h.writes('/settings/polish')).toHaveLength(writes);
    // The pack itself may ask for a higher plan than FlareHub would.
    await owner.post('/api/rule-packs', { pack: communityPack({ id: 'business-only', requires: { plan: 'business' } }) });
    expect((await viewer.get(`${zoneBase(pro.id, 'business-only')}/preview`)).body.items.map((item: any) => item.blockedBy)).toEqual(['plan', 'plan']);
    // A regular expression needs Business whatever the pack says.
    const regex = communityPack({ id: 'regex-pack' });
    (regex.items[0] as any).rule.expression = 'http.request.uri.path matches "^/admin"';
    await owner.post('/api/rule-packs', { pack: regex });
    expect((await viewer.get('/api/rule-packs')).body.packs.find((pack: any) => pack.id === 'regex-pack').minPlan).toBe('business');

    // Free allows five custom rules; three are in use, so two of four new ones fit.
    const many = communityPack({
      id: 'many-rules',
      items: Array.from({ length: 4 }, (_, i) => ({
        id: `r${i}`, kind: 'rule', title: `Rule ${i}`, explain: 'Blocks a path.', phase: 'http_request_firewall_custom',
        rule: { expression: `http.request.uri.path eq "/r${i}"`, action: 'block' },
      })),
    });
    await owner.post('/api/rule-packs', { pack: many });
    const preview = await viewer.get(`${zoneBase(free.id, 'many-rules')}/preview`);
    // On its own each new rule fits; the preview carries the quota so the dialog can add up what is chosen.
    expect(preview.body.items.map((item: any) => item.status)).toEqual(['change', 'change', 'change', 'change']);
    expect(preview.body.quota).toEqual([{ phase: 'http_request_firewall_custom', used: 3, limit: 5 }]);
  });

  test('a dry run and an apply count only the chosen new rules against the quota of their phase', async () => {
    const dryRun = (items: string[]) => operator.post('/api/rule-packs/many-rules/dry-run', { zoneIds: [free.id], items });
    // All four: the first two take the free slots, the other two are blocking issues of the dry run.
    const all = (await dryRun(['r0', 'r1', 'r2', 'r3'])).body.zones[0];
    expect(all).toMatchObject({ changes: 2, blocked: 2 });
    expect(all.items.map((item: any) => [item.status, item.blockedBy])).toEqual([['change', null], ['change', null], ['blocked', 'quota'], ['blocked', 'quota']]);
    expect(all.items[2].reason).toBe('Custom WAF Rules on the Free plan allow 5 rule(s) and 5 are in use once the earlier rules of this pack are added.');
    // Items left out take no slot: the last two alone fit.
    expect((await dryRun(['r2', 'r3'])).body.zones[0]).toMatchObject({ changes: 2, blocked: 0 });

    // Applying all four writes two and skips two with the reason: Cloudflare never sees a write over the quota.
    const writes = h.writes('/rulesets').length;
    const applied = await owner.post(`${zoneBase(free.id, 'many-rules')}/apply`, { items: ['r3', 'r2', 'r1', 'r0'] });
    expect(applied.body.items.map((item: any) => item.status)).toEqual(['changed', 'changed', 'skipped', 'skipped']);
    expect(applied.body.items[2].error).toContain('allow 5 rule(s)');
    expect(h.writes('/rulesets')).toHaveLength(writes + 2);
    // The phase is full now: what is left is blocked in the preview itself.
    const full = await viewer.get(`${zoneBase(free.id, 'many-rules')}/preview`);
    expect(full.body.items.map((item: any) => item.status)).toEqual(['unchanged', 'unchanged', 'blocked', 'blocked']);
    expect(full.body.items[3].reason).toBe('Custom WAF Rules on the Free plan allow 5 rule(s) and 5 are in use.');
    expect(full.body.quota).toEqual([{ phase: 'http_request_firewall_custom', used: 5, limit: 5 }]);
    expect((await owner.del(`${zoneBase(free.id, 'many-rules')}/rules`)).body.removed).toHaveLength(2);
  });

  test('the fake Cloudflare refuses ruleset writes over the plan quota, as Cloudflare does', async () => {
    const labs = zoneByName('northwind-labs.example');
    const secret = accountByKey('northwind').credential.secret;
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await dispatch(`https://api.cloudflare.com/client/v4/zones/${labs.id}/rulesets${path}`, {
        method, headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    const rule = (i: number) => ({ expression: `http.request.uri.path eq "/q${i}"`, action: 'block' });
    try {
      const entry = await call('GET', '/phases/http_request_firewall_custom/entrypoint');
      const id = entry.body.result.id as string;
      let count = entry.body.result.rules.length as number;
      while (count < 5) {
        expect((await call('POST', `/${id}/rules`, rule(count))).status).toBe(200);
        count++;
      }
      const refused = await call('POST', `/${id}/rules`, rule(count));
      expect(refused.status).toBe(400);
      expect(refused.body.errors).toEqual([{ code: 50001, message: 'exceeded the maximum number of rules in the phase http_request_firewall_custom: 6 out of 5' }]);
      // Replacing the whole phase is held to the same limit.
      expect((await call('PUT', '/phases/http_request_firewall_custom/entrypoint', { rules: Array.from({ length: 6 }, (_, i) => rule(i)) })).body.errors[0].code).toBe(50001);
      expect((await call('PUT', `/${id}`, { rules: Array.from({ length: 5 }, (_, i) => rule(i)) })).status).toBe(200);
      const rate = await call('PUT', '/phases/http_ratelimit/entrypoint', { rules: [1, 2].map((i) => ({ ...rule(i), ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 50, mitigation_timeout: 10 } })) });
      expect(rate.body.errors[0].message).toBe('exceeded the maximum number of rules in the phase http_ratelimit: 2 out of 1');
    } finally {
      resetZoneRulesets(labs.id);
    }
  });

  test('needs the write capability of every chosen item before anything is written', async () => {
    const writes = h.writes().length;
    const denied = await rulesEditor.post(`${zoneBase(free.id, 'static-site-hardening')}/apply`, { items: ['tls13', 'probe-paths'] });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ missing: ['ssl:write'] });
    expect(h.writes()).toHaveLength(writes);
    const allowed = await rulesEditor.post(`${zoneBase(free.id, 'static-site-hardening')}/apply`, { items: ['probe-paths'] });
    expect(allowed.status).toBe(200);
    expect((await outsider.post(`${zoneBase(free.id, 'static-site-hardening')}/apply`, { items: ['probe-paths'] })).status).toBeGreaterThanOrEqual(403);
  });

  test('a Cloudflare refusal fails that item only and is audited', async () => {
    const restore = h.override('PATCH', /\/settings\/security_header$/, () => h.cfError(403, 1015, 'Not allowed to edit setting security_header'), { once: true });
    const res = await owner.post(`${zoneBase(free.id, 'static-site-hardening')}/apply`, { items: ['hsts', 'tls13'] });
    restore();
    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([
      expect.objectContaining({ id: 'tls13', status: 'unchanged' }),
      expect.objectContaining({ id: 'hsts', status: 'failed', error: expect.stringContaining('Not allowed to edit setting security_header') }),
    ]);
    expect(h.audits('rule_pack.apply').at(-1)).toMatchObject({ status: 'error' });
    expect(h.audits('rule_pack.apply').at(-1)!.summary).toContain('1 failed');
    expect(h.audits('rule_pack.apply').filter((row) => row.summary.includes('security_header')).at(-1)).toMatchObject({ status: 'error' });
  });

  test("removes the pack's rules and nothing else", async () => {
    expect((await viewer.del(`${zoneBase(free.id, 'static-site-hardening')}/rules`)).status).toBe(403);
    expect((await operator.del(`${zoneBase(free.id, 'Bad_Id')}/rules`)).status).toBe(400);
    const res = await operator.del(`${zoneBase(free.id, 'static-site-hardening')}/rules`, { items: ['probe-paths'] });
    expect(res.status).toBe(200);
    expect(res.body.removed).toEqual([expect.objectContaining({ phase: 'http_request_firewall_custom', ref: rulePackRef('static-site-hardening', 'probe-paths'), snapshotId: expect.any(String) })]);
    const all = await operator.del(`${zoneBase(free.id, 'static-site-hardening')}/rules`);
    expect(all.body.removed.map((rule: any) => rule.ref).sort()).toEqual([
      rulePackRef('static-site-hardening', 'read-only-methods'), rulePackRef('static-site-hardening', 'security-headers'),
    ].sort());
    expect((await rules(free.id, 'http_request_firewall_custom')).map((rule) => rule.ref)).toEqual([rulePackRef('community-basics', 'block-admin')]);
    expect(h.audits('rule_pack.remove').at(-1)!.summary).toContain('2 removed');
    // A deleted pack's rules can still be removed by its id.
    await owner.del('/api/rule-packs/community-basics');
    expect((await operator.del(`${zoneBase(free.id, 'community-basics')}/rules`)).body.removed).toHaveLength(1);
  });
});

describe('rolling a pack out to many zones', () => {
  test('previews and runs a bulk job, checking every zone first', async () => {
    const zoneIds = [free.id, pro.id];
    const items = ['read-only-methods', 'https-only'];
    expect((await viewer.post('/api/rule-packs/static-site-hardening/apply', { zoneIds, items })).status).toBe(403);
    expect((await rulesEditor.post('/api/rule-packs/static-site-hardening/apply', { zoneIds, items })).status).toBe(403);

    const dry = await operator.post('/api/rule-packs/static-site-hardening/dry-run', { zoneIds, items });
    expect(dry.status).toBe(200);
    expect(dry.body.zones.map((zone: any) => zone.zoneName)).toEqual(['kite-sandbox.example', 'kitelabs.example']);
    expect(dry.body.zones[1]).toMatchObject({ plan: 'pro', changes: expect.any(Number) });

    const queued = await operator.post('/api/rule-packs/static-site-hardening/apply', { zoneIds, items });
    expect(queued.status).toBe(202);
    let job: any;
    for (let i = 0; i < 100; i++) {
      job = (await operator.get(`/api/bulk-jobs/${queued.body.jobId}`)).body;
      if (!['queued', 'running'].includes(job.job.status)) break;
      await Bun.sleep(20);
    }
    expect(job.job).toMatchObject({ kind: 'rule_pack_apply', status: 'completed', totalItems: 4, params: { packId: 'static-site-hardening' } });
    expect(job.items.map((item: any) => item.target)).toEqual(Array(2).fill(['static-site-hardening/https-only', 'static-site-hardening/read-only-methods']).flat());
    expect(job.items.map((item: any) => item.status)).toEqual(['unchanged', 'ok', 'unchanged', 'ok']);
    expect((await rules(pro.id, 'http_request_firewall_custom')).at(-1)!.ref).toBe(rulePackRef('static-site-hardening', 'read-only-methods'));
    expect(h.audits('rule_pack.bulk_apply').at(-1)!.summary).toContain('queued on 2 zone(s)');
    expect(h.audits('rule_pack.apply').filter((row) => row.targetScope === `zone:${pro.id}`)).toHaveLength(1);
  });
});
