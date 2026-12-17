import { afterAll, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { categoryForOperation, initOpenApiCategories, OPENAPI_CATEGORIES } from '../services/openapi-index';
import { evaluateRulesetDryRun, explainExpression, probeLiveUrl } from '../services/rule-evaluator';
import { demoHarness } from './harness';

// Rule previews, the live URL probe and zone / account extras against the demo's fake Cloudflare: Northwind's Free
// labs zone (DNSSEC off; a custom rule this file adds in front of its seeded, disabled one) and its shop zone, which
// stays outside the zone-scoped reader's reach.
const h = await demoHarness('rules-extras');
const { accountByKey, zoneByName } = await import('../demo/data');
const { dispatch } = await import('../demo/router');
const { auditZoneRulesets } = await import('../services/rule-templates');
const northwind = accountByKey('northwind');
const labs = zoneByName('northwind-labs.example');
const shop = zoneByName('northwind-shop.example');
const zone = `/api/zones/${labs.id}`;
const lists = `/api/accounts/${northwind.id}/rules/lists`;
const WAF = 'http_request_firewall_custom';
const storedExpression = 'starts_with(http.request.uri.path, "/admin/") and not cf.client.bot';
const mockRequest = { url: 'https://example.com/admin/entry?next=home', verifiedBot: false };

/** Talks to the fake past FlareHub (not recorded in `h.calls`). */
async function upstream(method: string, path: string, body?: unknown) {
  const res = await dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    method, headers: { authorization: `Bearer ${northwind.credential.secret}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await res.json()) as { success: boolean; result: any };
}

const owner = await h.owner('northwind');
const reader = await h.user('viewer', { zone: labs.id });
const anon = h.anonymous();
const dnssecBefore = (await upstream('GET', `/zones/${labs.id}/dnssec`)).result;
const waf = (await upstream('GET', `/zones/${labs.id}/rulesets/phases/${WAF}/entrypoint`)).result as { id: string; rules: any[] };
// The stored rule the dry run stops at, in front of the seeded ones.
const added = await upstream('POST', `/zones/${labs.id}/rulesets/${waf.id}/rules`, {
  description: 'Admin area', expression: storedExpression, action: 'block', position: { index: 1 },
});
const adminRule = added.result.rules[0] as { id: string; expression: string };
const storedRules = added.result.rules as unknown[];

afterAll(async () => {
  // The fake is shared by every test file of the run: put the zone back as it was.
  await upstream('DELETE', `/zones/${labs.id}/rulesets/${waf.id}/rules/${adminRule.id}`);
  await upstream('PATCH', `/zones/${labs.id}/dnssec`, { status: dnssecBefore.status, dnssec_use_nsec3: dnssecBefore.dnssec_use_nsec3 });
  h.cleanup();
});

describe('Wirefilter previews', () => {
  test('explains grouping, negation and raw literals in both languages', () => {
    const expression = 'ssl and (starts_with(http.request.uri.path, "/admin") or http.user_agent contains r#"a" and b"#) and not cf.client.bot';
    const summary = explainExpression(expression);
    expect(summary.zh).toContain('使用 HTTPS 且 (请求路径 开头为');
    expect(summary.zh).toContain('不满足：已验证的机器人');
    expect(summary.en).toContain('Uses HTTPS and (Request path starts with');
    expect(summary.en).toContain('not Verified bot');
    expect(summary.clauses).toEqual([
      'ssl', 'starts_with(http.request.uri.path, "/admin")', 'http.user_agent contains r#"a" and b"#', 'cf.client.bot',
    ]);
    expect(() => explainExpression('ssl and (http.host eq "test"')).toThrow('Expected )');
  });

  test('reads custom and managed list references', () => {
    const summary = explainExpression('ip.src in $office_networks and not ip.src in $cf.open_proxies and ip.src.asnum in $partner_asns');
    expect(summary.zh).toBe('来源 IP 在列表 office_networks 中 且 不满足：来源 IP 在 Cloudflare 托管列表“开放代理”中 且 来源 AS 号 在列表 partner_asns 中');
    expect(summary.en).toBe("Source IP is in list office_networks and not Source IP is in Cloudflare's list of open proxies and Source AS number is in list partner_asns");
    expect(() => explainExpression('ip.src in $cf..vpn')).toThrow();
  });

  test('uses boolean precedence, sets, prefix, substring, regex and rule order', () => {
    const result = evaluateRulesetDryRun([
      { id: 'disabled', enabled: false, expression: 'true', action: 'block' },
      { id: 'country', expression: 'ip.src.country in {"TW" "JP"} or ssl and http.user_agent contains "Firefox"', action: 'log' },
      { id: 'method', expression: 'http.request.method eq "POST" and not ssl', action: 'block' },
      { id: 'path', expression: 'http.request.uri.path starts_with "/admin/" and not cf.client.bot and http.request.uri.query matches r"^next=\\w+$"', action: 'managed_challenge' },
      { id: 'later', expression: 'true', action: 'block' },
    ], { ...mockRequest, method: 'POST', country: 'us', headers: { 'User-Agent': 'Firefox' } });
    expect(result.evaluations.map(({ matched }) => matched)).toEqual([false, true, false, true, false]);
    expect(result.matchedRules.map(({ ruleId }) => ruleId)).toEqual(['country', 'path']);
    expect(result.finalAction).toBe('managed_challenge');
    expect(result.stoppedAtRuleId).toBe('path');
    expect(result.evaluations[4]!.explanationEn).toContain('Skipped');
  });

  test('handles IP ranges, indexed headers, wildcard case and missing data', () => {
    const rules = [
      { expression: 'ip.src in {2001:db8::/32} and cf.bot_management.score >= 10 and cf.bot_management.score lt 50', action: 'log' },
      { expression: 'http.host wildcard "EXAMPLE.*" and not (http.host strict wildcard "EXAMPLE.*")', action: 'log' },
      { expression: 'ends_with(http.request.headers["x-role"][1], "min") and http.request.method ne "POST"', action: 'skip' },
      { expression: 'not ip.src.country in $trusted_countries', action: 'block' },
      { expression: 'ssl or cf.client.bot', action: 'rewrite' },
    ];
    const result = evaluateRulesetDryRun(rules, {
      url: 'https://example.com/',
      ip: '2001:db8::1',
      botScore: 24,
      headers: { 'X-Role': ['operator', 'admin'] },
    });
    expect(result.evaluations.map(({ matched }) => matched)).toEqual([true, true, true, false, true]);
    expect(result.evaluations[3]!.error).toContain('ip.src.country');
    expect(result.finalAction).toBe('rewrite');
    expect(result.stoppedAtRuleId).toBeNull();
  });

  test('reports invalid expressions and rate-limit matches without inventing a rate count', () => {
    const result = evaluateRulesetDryRun([
      { expression: 'http.host matches "["', action: 'block' },
      {
        id: 'rate-limit-login', expression: 'http.request.uri.path eq "/login"', action: 'block',
        ratelimit: { characteristics: ['cf.colo.id', 'ip.src'], period: 10, requests_per_period: 10, mitigation_timeout: 10 },
      },
    ], { url: 'https://example.com/login', method: 'POST' });
    expect(result.evaluations[0]!.error).toBeString();
    expect(result.matchedRules).toHaveLength(1);
    expect(result.evaluations[1]!.explanationEn).toContain('rate counter unavailable');
    expect(result.finalAction).toBeNull();
  });

  test('retrieves user templates, explains, and evaluates stored or draft rules through the scoped API', async () => {
    expect(adminRule.expression).toBe(storedExpression);
    expect((await anon.get('/api/rules/templates')).status).toBe(401);
    // Templates are user-managed: a fresh installation ships none.
    expect((await reader.get('/api/rules/templates')).body).toEqual({ templates: [] });
    const explanation = await reader.post('/api/rules/explain', { expression: 'ssl' });
    expect(explanation.body).toEqual({ zh: '使用 HTTPS', en: 'Uses HTTPS', clauses: ['ssl'] });
    expect((await reader.post('/api/rules/explain', { expression: 'ssl and' })).status).toBe(400);

    const stored = await reader.post(zone + '/rulesets/dry-run', { request: mockRequest });
    expect(stored.body).toMatchObject({ finalAction: 'block', stoppedAtRuleId: adminRule.id });
    const audited = await reader.get(zone + `/rulesets?phase=${WAF}`);
    expect(audited.body.audit).toMatchObject({ quota: [{ phase: WAF, used: storedRules.length, limit: 5 }] });
    expect(audited.body.audit.recommendations).toBeUndefined();
    const mark = h.calls.length;
    const draft = await reader.post(zone + '/rulesets/dry-run', {
      phase: 'http_request_dynamic_redirect', rules: [{ expression: 'ssl', action: 'redirect' }], request: mockRequest,
    });
    expect(draft.body.finalAction).toBe('redirect');
    expect((await reader.post(`/api/zones/${shop.id}/rulesets/dry-run`, { request: mockRequest })).status).toBe(404);
    expect(h.calls).toHaveLength(mark);
  });

  test('audits quotas, disabled rules and duplicates without hardcoded baseline recommendations', () => {
    const header = {
      id: 'referrer-policy', expression: 'true', action: 'rewrite',
      action_parameters: { headers: { 'referrer-policy': { operation: 'set', value: 'strict-origin-when-cross-origin' } } },
    };
    const phase = 'http_response_headers_transform';
    const audit = auditZoneRulesets('free', [
      { phase, rules: [{ ...header, enabled: false }, { ...header, id: 'different-action', action_parameters: {} }] },
      { phase: 'http_request_firewall_custom', rules: Array.from({ length: 6 }, () => ({ expression: 'ssl', action: 'log' })) },
      { phase: 'http_request_dynamic_redirect', rules: [] },
    ]);
    expect(audit.quota[1]).toMatchObject({ used: 6, limit: 5, remaining: 0, overQuota: true });
    expect(audit.quota[2]).toMatchObject({ used: 0, limit: 10, remaining: 10, overQuota: false });
    expect(audit.disabledRules).toContainEqual({ phase, ruleId: header.id });
    expect(audit.duplicateExpressions[0]).toEqual({ phase, expression: 'true', ruleIds: [header.id, 'different-action'] });
    expect(audit.duplicateExpressions[1]).toMatchObject({ phase: 'http_request_firewall_custom', expression: 'ssl' });
    expect(Object.keys(audit).sort()).toEqual(['disabledRules', 'duplicateExpressions', 'plan', 'quota']);
  });
});

describe('live URL probe', () => {
  const resolveAddresses = mock(async (_host: string) => ['1.1.1.1']);
  const requestPinned = mock(async (_url: URL, _ip: string, _method: string, _signal: AbortSignal) => ({
    status: 302, statusText: 'Found',
    headers: { 'cf-cache-status': 'HIT', 'cf-ray': 'ray-1', server: 'cloudflare', location: 'https://elsewhere.test/' },
  }));
  const deps = { resolveAddresses, requestPinned };

  test('rejects invalid scheme, credentials, localhost, foreign and lookalike domains before DNS', async () => {
    resolveAddresses.mockClear();
    for (const url of [
      'file:///etc/passwd', 'http://localhost/', 'http://127.1/', 'https://example.com.evil.test/',
      'https://foreign.test/', 'https://notexample.com/', 'https://user:password@example.com/',
    ]) {
      await expect(probeLiveUrl('example.com', url, 'GET', deps)).rejects.toMatchObject({ status: 400 });
    }
    await expect(probeLiveUrl('127.0.0.1', 'http://127.0.0.1/', 'GET', deps)).rejects.toMatchObject({ status: 400 });
    expect(resolveAddresses).not.toHaveBeenCalled();
  });

  test('rejects a zone hostname with any non-public DNS answer', async () => {
    requestPinned.mockClear();
    for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fe80::1']) {
      await expect(probeLiveUrl('example.com', 'https://cdn.example.com/', 'GET', {
        ...deps, resolveAddresses: async () => ['1.1.1.1', ip],
      })).rejects.toMatchObject({ status: 400 });
    }
    expect(requestPinned).not.toHaveBeenCalled();
  });

  test('allows the zone and its subdomain, pinning the public IP and returning the redirect', async () => {
    requestPinned.mockClear();
    for (const host of ['example.com', 'cdn.example.com']) {
      const result = await probeLiveUrl('example.com', 'https://' + host + '/hello', 'HEAD', deps);
      expect(resolveAddresses).toHaveBeenCalledWith(host);
      expect(requestPinned).toHaveBeenLastCalledWith(new URL('https://' + host + '/hello'), '1.1.1.1', 'HEAD', expect.any(AbortSignal));
      expect(result).toMatchObject({ status: 302, cfCacheStatus: 'HIT', cfRay: 'ray-1', location: 'https://elsewhere.test/' });
    }
    expect(requestPinned).toHaveBeenCalledTimes(2);
  });

  test('requires zone access at the probe route', async () => {
    const data = { url: 'http://localhost/' };
    expect((await anon.post(zone + '/rulesets/probe', data)).status).toBe(401);
    expect((await reader.post(`/api/zones/${shop.id}/rulesets/probe`, data)).status).toBe(404);
    expect((await reader.post(zone + '/rulesets/probe', data)).status).toBe(400);
  });
});

describe('Cloudflare zone and account extras', () => {
  test('reads and updates DNSSEC with scoped RBAC and a write audit', async () => {
    const path = zone + '/dnssec';
    expect(dnssecBefore.status).toBe('disabled');
    expect((await reader.get(path)).body).toEqual({ dnssec: dnssecBefore });
    expect((await reader.get(`/api/zones/${shop.id}/dnssec`)).status).toBe(404);
    const mark = h.writes('/dnssec').length;
    expect((await reader.patch(path, { status: 'active' })).status).toBe(403);
    expect((await owner.patch(path, { status: 'pending' })).status).toBe(400);
    expect(h.writes('/dnssec')).toHaveLength(mark);
    const enabled = await owner.patch(path, { status: 'active', dnssec_use_nsec3: true });
    expect(enabled.status).toBe(200);
    // Signing starts at once; Cloudflare reports pending until the DS record is published at the registrar.
    expect(enabled.body.dnssec).toMatchObject({ status: 'pending', dnssec_use_nsec3: true, ds: expect.any(String) });
    expect(h.writes('/dnssec').at(-1)).toMatchObject({ method: 'PATCH', path: `/zones/${labs.id}/dnssec`, body: { status: 'active', dnssec_use_nsec3: true } });
    expect((await reader.get(path)).body.dnssec.status).toBe('pending');
    expect(h.audits('dnssec.update')).toEqual([expect.objectContaining({ status: 'ok', targetScope: `zone:${labs.id}` })]);

    h.override('PATCH', /\/dnssec$/, () => h.cfError(400, 1004, 'DNSSEC cannot be disabled while the DS record is published'), { once: true });
    const refused = await owner.patch(path, { status: 'disabled' });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body).toMatchObject({ cfStatus: 400 });
    expect(h.audits('dnssec.update').at(-1)).toMatchObject({ status: 'error' });
  });

  test('lists bulk redirects for an account and rejects a zone-only binding', async () => {
    expect((await reader.get(lists)).status).toBe(404);
    const expected = (await upstream('GET', `/accounts/${northwind.id}/rules/lists`)).result as Array<{ id: string; name: string; kind: string }>;
    expect(expected.some((list) => list.kind === 'redirect')).toBe(true);
    const res = await owner.get(lists);
    expect(res.status).toBe(200);
    expect(res.body.lists.map((list: any) => [list.id, list.name, list.kind])).toEqual(expected.map((list) => [list.id, list.name, list.kind]));
  });
});

describe('OpenAPI catalog', () => {
  test('classifies all eight categories and backfills an existing database', () => {
    const paths = [
      '/zones/{zone_id}/dnssec', '/zones/{zone_id}/settings/ech', '/zones/{zone_id}/purge_cache',
      '/zones/{zone_id}/firewall/access_rules/rules', '/accounts/{account_id}/rules/lists',
      '/accounts/{account_id}/workers/scripts', '/zones/{zone_id}/email/routing/rules', '/accounts/{account_id}/members',
    ];
    expect(paths.map((path) => categoryForOperation(path, 'Other'))).toEqual([...OPENAPI_CATEGORIES]);
    const db = new Database(':memory:');
    try {
      db.exec("CREATE TABLE openapi_operations (operation_id TEXT PRIMARY KEY, path TEXT NOT NULL, tag TEXT NOT NULL)");
      db.run('INSERT INTO openapi_operations VALUES (?, ?, ?)', ['old-operation', paths[0]!, 'Other']);
      initOpenApiCategories(db);
      initOpenApiCategories(db);
      expect(db.query('SELECT operation_id, category FROM openapi_operations').all()).toEqual([
        { operation_id: 'old-operation', category: 'dns' },
      ]);
    } finally {
      db.close();
    }
  });

  test('counts seed operations and combines category with pagination, method and FTS filters', async () => {
    const meta = await owner.get('/api/openapi/meta');
    expect(meta.status).toBe(200);
    expect(meta.body.categories.map(({ id }: { id: string }) => id)).toEqual([...OPENAPI_CATEGORIES]);
    expect(meta.body.categories.reduce((sum: number, { count }: { count: number }) => sum + count, 0)).toBe(meta.body.operationCount);
    expect(meta.body.categories.every(({ count }: { count: number }) => count > 0)).toBe(true);

    const path = '/api/openapi/search?category=dns&method=GET';
    const all = await owner.get(path);
    const page = await owner.get(path + '&offset=1&limit=1');
    expect(all.body.total).toBeGreaterThan(1);
    expect(page.body).toMatchObject({ total: all.body.total, category: 'dns', results: [all.body.results[1]] });
    const fts = await owner.get(path + '&q=dnssec');
    expect(fts.body.results[0]).toEqual(expect.objectContaining({ method: 'GET', category: 'dns', path: '/zones/{zone_id}/dnssec' }));
    expect((await owner.get('/api/openapi/search?category=ssl_tls&q=dnssec')).body.total).toBe(0);
    expect((await owner.get('/api/openapi/search?category=unknown')).status).toBe(400);
  });
});
