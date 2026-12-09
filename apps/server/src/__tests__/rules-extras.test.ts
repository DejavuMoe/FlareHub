import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import { categoryForOperation, initOpenApiCategories, OPENAPI_CATEGORIES } from '../services/openapi-index';
import { evaluateRulesetDryRun, explainExpression, probeLiveUrl } from '../services/rule-evaluator';

const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-rules-extras-'));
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
const { auditZoneRulesets } = await import('../services/rule-templates');

let app: ReturnType<typeof createApp>;
const zone = '/api/zones/zone-a';
const access = zone + '/firewall/access-rules';
const lists = '/api/accounts/acc-a/rules/lists';
const token = 'cf-rules-extras-test-token';
const storedExpression = 'starts_with(http.request.uri.path, "/admin/") and not cf.client.bot';
const mockRequest = { url: 'https://example.com/admin/entry?next=home', verifiedBot: false };
const accessRule = { mode: 'block', configuration: { target: 'ip_range', value: '198.51.100.0/24' } };

class Client {
  private cookie = '';

  async request(method: string, path: string, body?: unknown) {
    const headers = new Headers({ cookie: this.cookie });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await app.request(origin + path, { method, headers, body: JSON.stringify(body) });
    this.cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? this.cookie;
    const json = await response.json() as any;
    return { status: response.status, json };
  }
}

const owner = new Client();
const reader = new Client();
const anon = new Client();
const calls: string[] = [];
let dnssec: Record<string, unknown> = { status: 'disabled' };
const ipRules = new Map<string, Record<string, unknown>>();
const envelope = (result: unknown, result_info?: { total_pages: number }) =>
  Response.json({ success: true, result, result_info, errors: [], messages: [] });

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
    calls.push(method + ' ' + path);
    switch (method + ' ' + path) {
      case 'GET /user/tokens/verify':
        return envelope({ id: 'token', status: 'active' });
      case 'GET /accounts':
        return envelope([{ id: 'acc-a', name: 'Example account' }]);
      case 'GET /zones':
        return envelope([
          { id: 'zone-a', name: 'example.com', status: 'active', account: { id: 'acc-a' }, plan: { legacy_id: 'free' } },
          { id: 'zone-b', name: 'example.net', status: 'active', account: { id: 'acc-a' }, plan: { legacy_id: 'free' } },
        ]);
      case 'GET /zones/zone-a/dnssec':
        return envelope(dnssec);
      case 'PATCH /zones/zone-a/dnssec':
        dnssec = { ...dnssec, ...body };
        return envelope(dnssec);
      case 'GET /zones/zone-a/firewall/access_rules/rules':
        return url.searchParams.get('page') === '1'
          ? envelope([{ id: 'existing' }], { total_pages: 2 })
          : envelope([...ipRules.values()], { total_pages: 2 });
      case 'POST /zones/zone-a/firewall/access_rules/rules':
        ipRules.set('acl-1', { id: 'acl-1', ...body });
        return envelope(ipRules.get('acl-1'));
      case 'DELETE /zones/zone-a/firewall/access_rules/rules/acl-1':
        ipRules.delete('acl-1');
        return envelope({ id: 'acl-1' });
      case 'GET /accounts/acc-a/rules/lists':
        return envelope([{ id: 'list-1', name: 'site_moves', kind: 'redirect' }]);
      case 'GET /zones/zone-a/rulesets/phases/http_request_firewall_custom/entrypoint':
        return envelope({ id: 'waf', rules: [{ id: 'admin', action: 'block', expression: storedExpression }] });
      default:
        return Response.json({ success: false, errors: [{ code: 1001, message: 'Not found' }] }, { status: 404 });
    }
  });

  const password = 'test-password-rules-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  const credential = await owner.request('POST', '/api/credentials', { name: 'Test', authType: 'user_token', secret: token });
  expect(credential.status).toBe(201);
  expect(credential.json.sync).toMatchObject({ zones: 2, accounts: 1 });
  const email = 'reader@example.com';
  expect((await owner.request('POST', '/api/rbac/users', {
    email, password, bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'zone', scopeId: 'zone-a' }],
  })).status).toBe(201);
  expect((await reader.request('POST', '/api/auth/login', { email, password })).status).toBe(200);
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

function auditEntries(action: string) {
  return database.sqlite.query<{ status: string; target_scope: string }, [string]>(
    'SELECT status, target_scope FROM audit_logs WHERE action = ?'
  ).all(action);
}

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
    expect((await anon.request('GET', '/api/rules/templates')).status).toBe(401);
    // Templates are user-managed: a fresh installation ships none.
    expect((await reader.request('GET', '/api/rules/templates')).json).toEqual({ templates: [] });
    const explanation = await reader.request('POST', '/api/rules/explain', { expression: 'ssl' });
    expect(explanation.json).toEqual({ zh: '使用 HTTPS', en: 'Uses HTTPS', clauses: ['ssl'] });
    expect((await reader.request('POST', '/api/rules/explain', { expression: 'ssl and' })).status).toBe(400);

    const stored = await reader.request('POST', zone + '/rulesets/dry-run', { request: mockRequest });
    expect(stored.json).toMatchObject({ finalAction: 'block', stoppedAtRuleId: 'admin' });
    const audited = await reader.request('GET', zone + '/rulesets?phase=http_request_firewall_custom');
    expect(audited.json.audit).toMatchObject({ quota: [{ phase: 'http_request_firewall_custom', used: 1, limit: 5 }] });
    expect(audited.json.audit.recommendations).toBeUndefined();
    const mark = calls.length;
    const draft = await reader.request('POST', zone + '/rulesets/dry-run', {
      phase: 'http_request_dynamic_redirect', rules: [{ expression: 'ssl', action: 'redirect' }], request: mockRequest,
    });
    expect(draft.json.finalAction).toBe('redirect');
    expect((await reader.request('POST', '/api/zones/zone-b/rulesets/dry-run', { request: mockRequest })).status).toBe(404);
    expect(calls).toHaveLength(mark);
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
    expect((await anon.request('POST', zone + '/rulesets/probe', data)).status).toBe(401);
    expect((await reader.request('POST', '/api/zones/zone-b/rulesets/probe', data)).status).toBe(404);
    expect((await reader.request('POST', zone + '/rulesets/probe', data)).status).toBe(400);
  });
});

describe('Cloudflare zone and account extras', () => {
  test('reads and updates DNSSEC with scoped RBAC and a write audit', async () => {
    const path = zone + '/dnssec';
    expect((await reader.request('GET', path)).json).toEqual({ dnssec: { status: 'disabled' } });
    expect((await reader.request('GET', '/api/zones/zone-b/dnssec')).status).toBe(404);
    const mark = calls.length;
    expect((await reader.request('PATCH', path, { status: 'active' })).status).toBe(403);
    expect((await owner.request('PATCH', path, { status: 'pending' })).status).toBe(400);
    expect(calls).toHaveLength(mark);
    expect((await owner.request('PATCH', path, { status: 'active', dnssec_use_nsec3: true })).json).toEqual({
      dnssec: { status: 'active', dnssec_use_nsec3: true },
    });
    expect((await reader.request('GET', path)).json.dnssec.status).toBe('active');
    expect(auditEntries('dnssec.update')).toEqual([{ status: 'ok', target_scope: 'zone:zone-a' }]);
  });

  test('lists, creates and deletes IP access rules with scoped RBAC and write audits', async () => {
    expect((await reader.request('GET', access)).json).toEqual({ rules: [{ id: 'existing' }] });
    const mark = calls.length;
    expect((await reader.request('POST', access, accessRule)).status).toBe(403);
    expect((await reader.request('DELETE', access + '/acl-1')).status).toBe(403);
    expect((await owner.request('POST', access, { ...accessRule, configuration: { target: 'ip', value: 'AS1' } })).status).toBe(400);
    expect(calls).toHaveLength(mark);
    const created = await owner.request('POST', access, accessRule);
    expect(created).toEqual({ status: 201, json: { rule: { id: 'acl-1', ...accessRule } } });
    expect((await reader.request('GET', access)).json.rules).toHaveLength(2);
    expect((await owner.request('DELETE', access + '/acl-1')).json).toEqual({ deleted: true, id: 'acl-1' });
    expect((await reader.request('GET', access)).json.rules).toHaveLength(1);
    expect(auditEntries('firewall.access_rule.create')).toEqual([{ status: 'ok', target_scope: 'zone:zone-a' }]);
    expect(auditEntries('firewall.access_rule.delete')).toEqual([{ status: 'ok', target_scope: 'zone:zone-a' }]);
  });

  test('lists bulk redirects for an account and rejects a zone-only binding', async () => {
    expect((await reader.request('GET', lists)).status).toBe(404);
    expect((await owner.request('GET', lists)).json.lists).toEqual([{ id: 'list-1', name: 'site_moves', kind: 'redirect' }]);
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
    const meta = await owner.request('GET', '/api/openapi/meta');
    expect(meta.status).toBe(200);
    expect(meta.json.categories.map(({ id }: { id: string }) => id)).toEqual([...OPENAPI_CATEGORIES]);
    expect(meta.json.categories.reduce((sum: number, { count }: { count: number }) => sum + count, 0)).toBe(meta.json.operationCount);
    expect(meta.json.categories.every(({ count }: { count: number }) => count > 0)).toBe(true);

    const path = '/api/openapi/search?category=dns&method=GET';
    const all = await owner.request('GET', path);
    const page = await owner.request('GET', path + '&offset=1&limit=1');
    expect(all.json.total).toBeGreaterThan(1);
    expect(page.json).toMatchObject({ total: all.json.total, category: 'dns', results: [all.json.results[1]] });
    const fts = await owner.request('GET', path + '&q=dnssec');
    expect(fts.json.results).toEqual([expect.objectContaining({ method: 'GET', category: 'dns', path: '/zones/{zone_id}/dnssec' })]);
    expect((await owner.request('GET', '/api/openapi/search?category=ssl_tls&q=dnssec')).json.total).toBe(0);
    expect((await owner.request('GET', '/api/openapi/search?category=unknown')).status).toBe(400);
  });
});
