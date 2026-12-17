import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------------------
// Isolated environment. Bun shares one module registry across test files, so when another
// suite ran first `config` / `db` are already loaded (and its database closed): point the
// config at a fresh directory and re-open the database handle explicitly.
// ---------------------------------------------------------------------------------------
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-workbench-'));
process.env.FLAREHUB_DATA_DIR = dataDir;
process.env.FLAREHUB_ORIGIN = 'http://localhost:3456';
process.env.FLAREHUB_WEB_DIST = join(dataDir, 'no-web-dist');
delete process.env.FLAREHUB_DB_PATH;
delete process.env.FLAREHUB_MASTER_KEY;
delete process.env.FLAREHUB_MASTER_KEY_FILE;

const { config } = await import('../config');
config.dataDir = dataDir;
config.dbPath = join(dataDir, 'flarehub.db');
config.masterKeyPath = join(dataDir, 'master.key');
config.webDistDir = join(dataDir, 'no-web-dist');

const dbModule = await import('../db');
dbModule.openDatabase(config.dbPath);
dbModule.initDatabase();
const sqlite = () => dbModule.sqlite;

const { createApp } = await import('../app');
const { setCloudflareFetch } = await import('../cloudflare/client');
const { cfRateLimiter, RateLimitExceededError } = await import('../cloudflare/rate-limiter');
const { BUILTIN_ROLE_IDS } = await import('@flarehub/shared');
const { parseBind, diffImport, exportBind, replaceContent } = await import('../services/dns');
const { jsonDiff, captureSnapshot, getSnapshot, executeDnsChange, DnsChangeError } = await import('../services/snapshots');
const { usesRegex, validateRuleset } = await import('../services/rulesets');
const { POWER_TWEAKS, resolveTarget } = await import('../services/power-tweaks');
const { setOpenApiFetch, validatePathParam, buildOperationUrl } = await import('../services/openapi-engine');
const { riskLevelFor, extractOperations } = await import('../services/openapi-index');
const { cfFetch, assertCloudflareApiUrl, CloudflareApiError } = await import('../cloudflare/client');
const { findZone, zoneContextFor } = await import('../services/zone-context');
const { ApiError } = await import('../lib/errors');

cfRateLimiter.reset();
const app = createApp();

// ---------------------------------------------------------------------------------------
// HTTP client with a cookie jar
// ---------------------------------------------------------------------------------------
class Client {
  private cookies = new Map<string, string>();

  async request(method: string, path: string, body?: unknown) {
    const headers: Record<string, string> = {};
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await app.request(`http://localhost:3456${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const idx = pair!.indexOf('=');
      const name = pair!.slice(0, idx).trim();
      const value = pair!.slice(idx + 1).trim();
      if (!value || /max-age=0/i.test(sc)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json, headers: res.headers };
  }

  get = (path: string) => this.request('GET', path);
  post = (path: string, body?: unknown) => this.request('POST', path, body ?? {});
  put = (path: string, body: unknown) => this.request('PUT', path, body);
  patch = (path: string, body: unknown) => this.request('PATCH', path, body);
  del = (path: string) => this.request('DELETE', path);
}

// ---------------------------------------------------------------------------------------
// Stateful fake Cloudflare API
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-workbench-token-1234567890';
const OLD_IP = '203.0.113.10';
const NEW_IP = '203.0.113.99';

type Rec = Record<string, any> & { id: string; type: string; name: string; content: string; ttl: number };

const ZONES = [
  { id: 'zone-1', name: 'alpha.com', plan: 'free', account: { id: 'acc-A', name: 'Account A' } },
  { id: 'zone-2', name: 'beta.net', plan: 'pro', account: { id: 'acc-A', name: 'Account A' } },
  { id: 'zone-3', name: 'gamma.org', plan: 'free', account: { id: 'acc-B', name: 'Account B' } },
];

const rec = (id: string, type: string, name: string, content: string, extra: Partial<Rec> = {}): Rec => ({
  id,
  type,
  name,
  content,
  ttl: 1,
  proxied: false,
  proxiable: ['A', 'AAAA', 'CNAME'].includes(type),
  comment: null,
  ...extra,
});

const dns = new Map<string, Map<string, Rec>>([
  [
    'zone-1',
    new Map(
      [
        rec('r1', 'A', 'alpha.com', OLD_IP, { proxied: true }),
        rec('r2', 'A', 'www.alpha.com', OLD_IP),
        rec('r3', 'TXT', 'alpha.com', `v=spf1 ip4:${OLD_IP} -all`, { ttl: 3600 }),
        rec('r4', 'MX', 'alpha.com', 'mail.alpha.com', { priority: 10, ttl: 3600 }),
        rec('r5', 'CNAME', 'blog.alpha.com', 'ghs.example.net', { proxied: true }),
      ].map((r) => [r.id, r])
    ),
  ],
  [
    'zone-2',
    new Map(
      [rec('b1', 'A', 'beta.net', OLD_IP, { proxied: true }), rec('b2', 'AAAA', 'beta.net', '2001:db8::1')].map((r) => [
        r.id,
        r,
      ])
    ),
  ],
  [
    'zone-3',
    new Map(
      [rec('g1', 'A', 'api.gamma.org', OLD_IP), rec('g2', 'A', 'gamma.org', '198.51.100.7')].map((r) => [r.id, r])
    ),
  ],
]);

const defaultSettings = () =>
  new Map<string, unknown>([
    ['ssl', 'full'],
    ['always_use_https', 'off'],
    ['min_tls_version', '1.0'],
    ['tls_1_3', 'on'],
    ['tls_client_auth', 'on'],
    ['automatic_https_rewrites', 'off'],
    ['security_header', { strict_transport_security: { enabled: false, max_age: 0, include_subdomains: false, preload: false, nosniff: false } }],
    ['http3', 'off'],
    ['0rtt', 'off'],
    ['early_hints', 'off'],
    ['brotli', 'on'],
    ['email_obfuscation', 'on'],
    ['rocket_loader', 'on'],
    ['mirage', 'off'],
    ['development_mode', 'off'],
    ['browser_cache_ttl', 14400],
    ['cache_level', 'aggressive'],
  ]);
// `ech` is deliberately missing from the settings list (only the per-setting endpoint has it).
const settings = new Map(ZONES.map((z) => [z.id, defaultSettings()]));
const ech = new Map(ZONES.map((z) => [z.id, 'off']));
const botManagement = new Map(
  ZONES.map((z) => [z.id, { fight_mode: false, enable_js: true, using_latest_model: true } as Record<string, unknown>])
);
const universalSsl = new Map(ZONES.map((z) => [z.id, true]));
// zone-1 has no Advanced Certificate Manager: Total TLS does not exist there.
const totalTls = new Map<string, { enabled: boolean; certificate_authority: string }>([['zone-2', { enabled: false, certificate_authority: 'lets_encrypt' }]]);
const tiered = new Map(ZONES.map((z) => [z.id, 'off']));
const smartTiered = new Map(ZONES.map((z) => [z.id, 'off']));
const leaked = new Map(ZONES.map((z) => [z.id, false]));
const rulesets = new Map<string, { id: string; rules: Array<Record<string, unknown>> }>();

interface CfCall {
  method: string;
  path: string;
  body: any;
}
const calls: CfCall[] = [];
let idSeq = 100;
/** Per-test override: return a Response to short-circuit the fake, or null to fall through. */
let cfIntercept: ((path: string, method: string, body: any, init?: RequestInit) => Response | null) | null = null;

function ok(result: unknown, extra: Record<string, unknown> = {}) {
  return new Response(JSON.stringify({ success: true, errors: [], messages: [], result, ...extra }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}
function fail(status: number, code: number, message: string) {
  return new Response(JSON.stringify({ success: false, errors: [{ code, message }], messages: [], result: null }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
const single = (r: unknown) => ok(r, { result_info: { page: 1, per_page: 500, total_pages: 1 } });

function applyRecordInput(target: Rec, input: Record<string, any>) {
  for (const [k, v] of Object.entries(input)) if (k !== 'id') target[k] = v;
  target.proxiable = ['A', 'AAAA', 'CNAME'].includes(target.type);
}

function graphqlResponse(query: string) {
  const zones: any[] = [];
  if (query.includes('httpRequests1hGroups') || query.includes('httpRequests1dGroups')) {
    const hourly = query.includes('httpRequests1hGroups');
    const base = Date.UTC(2026, 11, 1);
    zones.push({
      series: [0, 1].map((i) => ({
        dimensions: hourly
          ? { datetime: new Date(base + i * 3600_000).toISOString() }
          : { date: new Date(base + i * 86400_000).toISOString().slice(0, 10) },
        sum: {
          requests: 1000 + i,
          cachedRequests: 600,
          bytes: 50_000,
          cachedBytes: 30_000,
          threats: 3,
          responseStatusMap: [
            { edgeResponseStatus: 200, requests: 900 },
            { edgeResponseStatus: 404, requests: 100 + i },
          ],
        },
      })),
    });
  } else if (query.includes('dnsAnalyticsAdaptiveGroups')) {
    zones.push({
      series: [
        { count: 40, dimensions: { datetimeHour: '2026-12-01T00:00:00Z', responseCode: 'NOERROR', queryType: 'A' } },
        { count: 2, dimensions: { datetimeHour: '2026-12-01T00:00:00Z', responseCode: 'NXDOMAIN', queryType: 'AAAA' } },
      ],
    });
  }
  return new Response(JSON.stringify({ data: { viewer: { zones } }, errors: null }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

setCloudflareFetch(async (input, init) => {
  const url = new URL(input);
  const path = url.pathname.replace(/^\/client\/v4/, '');
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ method, path, body });
  const intercepted = cfIntercept?.(path, method, body, init);
  if (intercepted) return intercepted;
  if (new Headers(init?.headers).get('authorization') !== `Bearer ${TOKEN}`) {
    return fail(401, 1000, 'Invalid API Token');
  }

  if (path === '/graphql') return graphqlResponse(body.query);
  if (path === '/user/tokens/verify') return ok({ id: 'tok', status: 'active' });
  if (path === '/accounts') return single([{ id: 'acc-A', name: 'Account A' }, { id: 'acc-B', name: 'Account B' }]);
  if (path === '/zones') {
    return single(
      ZONES.map((z) => ({
        id: z.id,
        name: z.name,
        status: 'active',
        paused: false,
        name_servers: ['ada.ns.cloudflare.com'],
        plan: { legacy_id: z.plan, name: `${z.plan} plan` },
        account: z.account,
      }))
    );
  }
  const acc = /^\/accounts\/([^/]+)\/workers\/scripts$/.exec(path);
  if (acc) return single([{ id: 'worker-1' }]);

  const m = /^\/zones\/([^/]+)(\/.*)?$/.exec(path);
  if (!m) return fail(404, 7003, 'No route');
  const zoneId = m[1]!;
  const sub = m[2] ?? '';
  const records = dns.get(zoneId);
  if (!records) return fail(404, 1001, 'Invalid zone identifier');

  // DNS
  if (sub === '/dns_records' && method === 'GET') return single([...records.values()]);
  if (sub === '/dns_records/batch' && method === 'POST') {
    const result = { deletes: [] as Rec[], patches: [] as Rec[], puts: [] as Rec[], posts: [] as Rec[] };
    for (const d of body.deletes ?? []) {
      const r = records.get(d.id);
      if (!r) return fail(404, 81044, `Record ${d.id} does not exist`);
      records.delete(d.id);
      result.deletes.push(r);
    }
    for (const p of body.patches ?? []) {
      const r = records.get(p.id);
      if (!r) return fail(404, 81044, `Record ${p.id} does not exist`);
      applyRecordInput(r, p);
      result.patches.push({ ...r });
    }
    for (const p of body.puts ?? []) {
      const r = records.get(p.id);
      if (!r) return fail(404, 81044, `Record ${p.id} does not exist`);
      const fresh = rec(p.id, p.type, p.name, p.content ?? '');
      applyRecordInput(fresh, p);
      records.set(p.id, fresh);
      result.puts.push({ ...fresh });
    }
    for (const p of body.posts ?? []) {
      const fresh = rec(`new-${idSeq++}`, p.type, p.name, p.content ?? '');
      applyRecordInput(fresh, p);
      records.set(fresh.id, fresh);
      result.posts.push({ ...fresh });
    }
    return ok(result);
  }
  const recMatch = /^\/dns_records\/([^/]+)$/.exec(sub);
  if (recMatch) {
    const r = records.get(recMatch[1]!);
    if (method === 'GET') return r ? ok(r) : fail(404, 81044, 'Record does not exist');
    if (method === 'DELETE') {
      if (!r) return fail(404, 81044, 'Record does not exist');
      records.delete(r.id);
      return ok({ id: r.id });
    }
  }

  // Zone settings
  const zs = settings.get(zoneId)!;
  if (sub === '/settings' && method === 'GET') return ok([...zs].map(([id, value]) => ({ id, value, editable: true, time_remaining: 0 })));
  if (sub === '/settings' && method === 'PATCH') return fail(400, 1015, 'Deprecated batch endpoint');
  if (sub === '/settings/ech') {
    if (method === 'PATCH') ech.set(zoneId, body.value);
    return ok({ id: 'ech', value: ech.get(zoneId) });
  }
  const set = /^\/settings\/([a-z0-9_]+)$/.exec(sub);
  if (set) {
    const id = set[1]!;
    if (method === 'PATCH') zs.set(id, body.value);
    if (!zs.has(id)) return fail(404, 1006, 'Unrecognized zone setting name');
    return ok({ id, value: zs.get(id) });
  }

  if (sub === '/bot_management') {
    if (method === 'PUT') botManagement.set(zoneId, { ...botManagement.get(zoneId), ...body });
    return ok(botManagement.get(zoneId));
  }
  if (sub === '/ssl/universal/settings') {
    if (method === 'PATCH') universalSsl.set(zoneId, body.enabled);
    return ok({ enabled: universalSsl.get(zoneId) });
  }
  if (sub === '/acm/total_tls') {
    if (!totalTls.has(zoneId)) return fail(403, 1450, 'Advanced Certificate Manager is not active for this zone');
    if (method === 'POST') totalTls.set(zoneId, { enabled: body.enabled, certificate_authority: body.certificate_authority });
    return ok(totalTls.get(zoneId));
  }
  if (sub === '/argo/tiered_caching') {
    if (method === 'PATCH') tiered.set(zoneId, body.value);
    return ok({ id: 'tiered_caching', value: tiered.get(zoneId) });
  }
  if (sub === '/cache/tiered_cache_smart_topology_enable') {
    if (method === 'PATCH') smartTiered.set(zoneId, body.value);
    return ok({ id: 'tiered_cache_smart_topology_enable', value: smartTiered.get(zoneId) });
  }
  if (sub === '/leaked-credential-checks') {
    if (method === 'POST') leaked.set(zoneId, body.enabled);
    return ok({ enabled: leaked.get(zoneId) });
  }
  const phase = /^\/rulesets\/phases\/([a-z_]+)\/entrypoint$/.exec(sub);
  if (phase) {
    const key = `${zoneId}|${phase[1]}`;
    if (method === 'PUT') {
      rulesets.set(key, {
        id: rulesets.get(key)?.id ?? `rs-${idSeq++}`,
        rules: body.rules.map((r: Record<string, unknown>, i: number) => ({ ...r, id: `rule-${i}`, version: '1' })),
      });
    }
    const rs = rulesets.get(key);
    return rs ? ok({ ...rs, phase: phase[1], kind: 'zone' }) : fail(404, 10003, 'Not found');
  }
  if (sub === '/purge_cache' && method === 'POST') return ok({ id: zoneId });
  return fail(404, 7003, `No route for ${method} ${sub}`);
});

const owner = new Client();
const viewer = new Client();
const operator = new Client();

const callsSince = (mark: number) => calls.slice(mark);

afterAll(() => {
  setCloudflareFetch();
  setOpenApiFetch();
  try {
    dbModule.sqlite.close();
  } catch {
    // ignore
  }
  try {
    try {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows may hold SQLite WAL handles briefly (EBUSY); the temp dir is harmless.
    }
  } catch {
    // Windows may keep WAL handles briefly.
  }
});

// ---------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------
describe('workbench setup', () => {
  test('bootstraps owner, connects a credential and creates scoped users', async () => {
    const boot = await owner.post('/api/auth/bootstrap', { email: 'wb-owner@example.com', password: 'owner-password-123' });
    expect(boot.status).toBe(201);
    const cred = await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN });
    expect(cred.status).toBe(201);
    expect(cred.body.sync).toMatchObject({ accounts: 2, zones: 3 });

    const v = await owner.post('/api/rbac/users', {
      email: 'wb-viewer@example.com',
      password: 'viewer-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global' }],
    });
    expect(v.status).toBe(201);
    const o = await owner.post('/api/rbac/users', {
      email: 'wb-operator@example.com',
      password: 'operator-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'zone', scopeId: 'zone-1' }],
    });
    expect(o.status).toBe(201);
    expect((await viewer.post('/api/auth/login', { email: 'wb-viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
    expect((await operator.post('/api/auth/login', { email: 'wb-operator@example.com', password: 'operator-password-1' })).status).toBe(200);
  });

  test('workbench tables exist and no blueprints are seeded', () => {
    const tables = sqlite()
      .query<{ name: string }, []>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all()
      .map((r) => r.name);
    for (const t of [
      'config_snapshots',
      'blueprints',
      'bulk_jobs',
      'bulk_job_items',
      'analytics_archive_policies',
      'analytics_http_series',
      'analytics_dns_series',
      'analytics_security_series',
      'openapi_meta',
      'openapi_operations',
      'openapi_operations_fts',
    ]) {
      expect(tables).toContain(t);
    }
    expect(sqlite().query<{ n: number }, []>('SELECT COUNT(*) AS n FROM blueprints').get()!.n).toBe(0);
  });

  test('legacy built-in blueprints are kept only while something references them', async () => {
    const { retireBuiltinBlueprints } = await import('../db/workbench-tables');
    const db = sqlite();
    const insert = db.prepare(
      `INSERT INTO blueprints (id, name, description, tweaks_json, is_builtin, created_at, updated_at) VALUES (?, ?, '', '[]', 1, 0, 0)`
    );
    insert.run('bp_legacy_unused', 'Legacy unused');
    insert.run('bp_legacy_used', 'Legacy used');
    db.run(`INSERT INTO bulk_jobs (id, kind, blueprint_id, status, created_at) VALUES ('job_legacy', 'blueprint_apply', 'bp_legacy_used', 'completed', 0)`);
    retireBuiltinBlueprints(db);
    expect(db.query(`SELECT 1 FROM blueprints WHERE id = 'bp_legacy_unused'`).get()).toBeNull();
    expect(db.query<{ is_builtin: number }, []>(`SELECT is_builtin FROM blueprints WHERE id = 'bp_legacy_used'`).get()!.is_builtin).toBe(0);
    db.run(`DELETE FROM bulk_jobs WHERE id = 'job_legacy'`);
    db.run(`DELETE FROM blueprints WHERE id = 'bp_legacy_used'`);
  });
});

// ---------------------------------------------------------------------------------------
// DNS workbench
// ---------------------------------------------------------------------------------------
describe('DNS workbench', () => {
  test('first load syncs from Cloudflare, then serves the SWR cache and indexes records in FTS', async () => {
    const first = await owner.get('/api/zones/zone-1/dns');
    expect(first.status).toBe(200);
    expect(first.body.source).toBe('cloudflare');
    expect(first.body.records).toHaveLength(5);

    const mark = calls.length;
    const second = await owner.get('/api/zones/zone-1/dns');
    expect(second.body.source).toBe('cache');
    expect(second.body.records).toHaveLength(5);
    expect(callsSince(mark)).toHaveLength(0);

    for (const z of ['zone-2', 'zone-3']) expect((await owner.get(`/api/zones/${z}/dns?refresh=true`)).body.source).toBe('cloudflare');

    const search = await owner.get('/api/assets/search?q=blog&type=dns');
    expect(search.body.results.map((r: any) => r.title)).toContain('blog.alpha.com');
  });

  test('zone access is scoped: operator sees zone-1 only, viewer cannot write', async () => {
    expect((await operator.get('/api/zones/zone-1/dns')).status).toBe(200);
    expect((await operator.get('/api/zones/zone-3/dns')).status).toBe(404);
    const denied = await viewer.post('/api/zones/zone-1/dns', { type: 'A', name: 'x.alpha.com', content: '192.0.2.1' });
    expect(denied.status).toBe(403);
  });

  test('cross-account reverse search finds every zone using an IP, scoped by RBAC', async () => {
    const res = await owner.get(`/api/dns/reverse-search?q=${OLD_IP}`);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(5); // r1, r2, r3 (TXT contains), b1, g1
    expect(res.body.zones.map((z: any) => z.cfZoneId).sort()).toEqual(['zone-1', 'zone-2', 'zone-3']);
    expect(res.body.accounts.sort()).toEqual(['acc-A', 'acc-B']);

    const exact = await owner.get(`/api/dns/reverse-search?q=${OLD_IP}&mode=exact`);
    expect(exact.body.total).toBe(4);

    const scoped = await operator.get(`/api/dns/reverse-search?q=${OLD_IP}`);
    expect(scoped.body.total).toBe(3);
    expect(scoped.body.results.every((r: any) => r.cfZoneId === 'zone-1')).toBe(true);
  });

  test('reverse search covers zones whose DNS tab was never opened and reports index coverage', async () => {
    // Two zones that show up in Cloudflare later: the credential sync lists them, nobody opens them.
    const SERVER_IP = '192.0.2.44';
    ZONES.push(
      { id: 'zone-4', name: 'delta.io', plan: 'free', account: { id: 'acc-B', name: 'Account B' } },
      { id: 'zone-5', name: 'epsilon.dev', plan: 'free', account: { id: 'acc-B', name: 'Account B' } }
    );
    dns.set('zone-4', new Map([['d1', rec('d1', 'A', 'edge.delta.io', SERVER_IP)]]));
    dns.set('zone-5', new Map([['e1', rec('e1', 'A', 'epsilon.dev', SERVER_IP)]]));
    // zone-5's token cannot read DNS (yet).
    let denyEpsilon = true;
    cfIntercept = (path) =>
      denyEpsilon && path === '/zones/zone-5/dns_records' ? fail(403, 10000, 'Authentication error') : null;
    const credentialId = (await owner.get('/api/credentials')).body.credentials[0].id;
    try {
      expect((await owner.post(`/api/credentials/${credentialId}/sync`)).body.sync.zones).toBe(5);

      const first = await owner.get(`/api/dns/reverse-search?q=${SERVER_IP}`);
      expect(first.status).toBe(200);
      expect(first.body.results.map((r: any) => r.record.id)).toEqual(['d1']);
      expect(first.body.coverage).toMatchObject({ zones: 5, indexed: 4, syncing: 0 });
      expect(first.body.coverage.failed).toEqual([
        { cfZoneId: 'zone-5', zoneName: 'epsilon.dev', error: expect.stringContaining('Authentication error') },
      ]);

      // A failed zone is not retried on every search…
      let mark = calls.length;
      await owner.get(`/api/dns/reverse-search?q=${SERVER_IP}`);
      expect(callsSince(mark).filter((call) => call.path === '/zones/zone-5/dns_records')).toHaveLength(0);

      // …but a forced refresh retries it at once and re-syncs every visible zone.
      denyEpsilon = false;
      mark = calls.length;
      const refreshed = await owner.get(`/api/dns/reverse-search?q=${SERVER_IP}&refresh=true`);
      expect(refreshed.body.results.map((r: any) => r.record.id).sort()).toEqual(['d1', 'e1']);
      expect(refreshed.body.coverage).toMatchObject({ zones: 5, indexed: 5, syncing: 0, failed: [] });
      expect(new Set(callsSince(mark).map((call) => call.path))).toEqual(
        new Set(['zone-1', 'zone-2', 'zone-3', 'zone-4', 'zone-5'].map((id) => `/zones/${id}/dns_records`))
      );

      // RBAC still scopes the search and its coverage to the caller's zones.
      const scoped = await operator.get(`/api/dns/reverse-search?q=${SERVER_IP}`);
      expect(scoped.body.total).toBe(0);
      expect(scoped.body.coverage).toMatchObject({ zones: 1, indexed: 1, failed: [] });
    } finally {
      cfIntercept = null;
      ZONES.splice(3);
      dns.delete('zone-4');
      dns.delete('zone-5');
      await owner.post(`/api/credentials/${credentialId}/sync`);
    }
  });

  test('replaceContent keeps IP addresses whole and inserts the replacement literally', () => {
    const ip = '203.0.113.10';
    const to = '198.51.100.1';
    // Longer addresses that merely contain the IP are left alone.
    expect(replaceContent('203.0.113.100', ip, to, 'contains')).toBeNull();
    expect(replaceContent('1203.0.113.10', ip, to, 'contains')).toBeNull();
    expect(replaceContent('10.203.0.113.10', ip, to, 'contains')).toBeNull();
    expect(replaceContent('203.0.113.10.5', ip, to, 'contains')).toBeNull();
    // Whole addresses are replaced wherever they stand.
    expect(replaceContent(`v=spf1 ip4:${ip}/32 ip4:203.0.113.100 -all`, ip, to, 'contains')).toBe(`v=spf1 ip4:${to}/32 ip4:203.0.113.100 -all`);
    expect(replaceContent(`${ip}.nip.io`, ip, to, 'contains')).toBe(`${to}.nip.io`);
    expect(replaceContent(`"${ip}"`, ip, to, 'contains')).toBe(`"${to}"`);
    // IPv6: case-insensitive, SPF's ip6: prefix allowed, longer addresses left alone.
    expect(replaceContent('v=spf1 ip6:2001:DB8::1/64 -all', '2001:db8::1', '2001:db8::2', 'contains')).toBe('v=spf1 ip6:2001:db8::2/64 -all');
    expect(replaceContent('2001:db8::10', '2001:db8::1', '2001:db8::2', 'contains')).toBeNull();
    expect(replaceContent('2001:db8::1:5', '2001:db8::1', '2001:db8::2', 'contains')).toBeNull();
    expect(replaceContent('fd00:2001:db8::1', '2001:db8::1', '2001:db8::2', 'contains')).toBeNull();
    // Anything else is a plain case-insensitive substring; the replacement is never a pattern.
    expect(replaceContent('a.cdn.example b.CDN.example', 'cdn.', 'edge.', 'contains')).toBe('a.edge.example b.edge.example');
    expect(replaceContent('old-host', 'old', '$&-x', 'contains')).toBe('$&-x-host');
    expect(replaceContent(ip, ip, to, 'exact')).toBe(to);
    expect(replaceContent(`ip4:${ip}`, ip, to, 'exact')).toBeNull();
  });

  test('searching for an IP address skips longer addresses that contain it', async () => {
    const zone3 = dns.get('zone-3')!;
    zone3.set('g3', rec('g3', 'A', 'old.gamma.org', `${OLD_IP}0`));
    zone3.set('g4', rec('g4', 'TXT', 'gamma.org', `v=spf1 ip4:${OLD_IP}/32 ip4:${OLD_IP}0 -all`));
    try {
      await owner.get('/api/zones/zone-3/dns?refresh=true');
      const found = await owner.get(`/api/dns/reverse-search?q=${OLD_IP}`);
      const inZone3 = found.body.results.filter((r: any) => r.cfZoneId === 'zone-3').map((r: any) => r.record.id);
      expect(inZone3.sort()).toEqual(['g1', 'g4']);

      const preview = await owner.post('/api/dns/bulk-replace/preview', { find: OLD_IP, replace: NEW_IP, mode: 'contains', zoneIds: ['zone-3'] });
      expect(preview.body.changes.map((c: any) => [c.recordId, c.after]).sort()).toEqual([
        ['g1', NEW_IP],
        ['g4', `v=spf1 ip4:${NEW_IP}/32 ip4:${OLD_IP}0 -all`],
      ]);
    } finally {
      zone3.delete('g3');
      zone3.delete('g4');
      await owner.get('/api/zones/zone-3/dns?refresh=true');
    }
  });

  test('bulk replace preview is a dry run with a per-record diff', async () => {
    const mark = calls.length;
    const res = await owner.post('/api/dns/bulk-replace/preview', { find: OLD_IP, replace: NEW_IP });
    expect(res.status).toBe(200);
    expect(res.body.dryRun).toBe(true);
    expect(res.body.total).toBe(4);
    expect(res.body.zones).toBe(3);
    const r1 = res.body.changes.find((ch: any) => ch.recordId === 'r1');
    expect(r1).toMatchObject({ cfZoneId: 'zone-1', before: OLD_IP, after: NEW_IP, writable: true });
    expect(callsSince(mark)).toHaveLength(0);

    const contains = await owner.post('/api/dns/bulk-replace/preview', { find: OLD_IP, replace: NEW_IP, mode: 'contains' });
    const txt = contains.body.changes.find((ch: any) => ch.recordId === 'r3');
    expect(txt.after).toBe(`v=spf1 ip4:${NEW_IP} -all`);

    const op = await operator.post('/api/dns/bulk-replace/preview', { find: OLD_IP, replace: NEW_IP });
    expect(op.body.total).toBe(2);
  });

  test('bulk replace execute is RBAC-guarded, snapshots each zone and reports per record', async () => {
    const denied = await operator.post('/api/dns/bulk-replace/execute', {
      find: OLD_IP,
      replace: NEW_IP,
      selection: [{ zoneId: 'zone-3', recordId: 'g1' }],
    });
    expect(denied.status).toBe(404); // zone-3 is invisible to the operator: nothing matches

    const snapshotsBefore = sqlite().query<{ n: number }, []>('SELECT COUNT(*) AS n FROM config_snapshots').get()!.n;
    const res = await owner.post('/api/dns/bulk-replace/execute', { find: OLD_IP, replace: NEW_IP });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('completed');
    expect(res.body.report).toEqual({ total: 4, ok: 4, failed: 0, skipped: 0 });
    expect(dns.get('zone-1')!.get('r1')!.content).toBe(NEW_IP);
    expect(dns.get('zone-3')!.get('g1')!.content).toBe(NEW_IP);
    expect(dns.get('zone-1')!.get('r3')!.content).toContain(OLD_IP); // exact mode leaves TXT alone
    const snapshotsAfter = sqlite().query<{ n: number }, []>('SELECT COUNT(*) AS n FROM config_snapshots').get()!.n;
    expect(snapshotsAfter - snapshotsBefore).toBe(3);

    const job = await owner.get(`/api/bulk-jobs/${res.body.jobId}`);
    expect(job.body.job.kind).toBe('dns_bulk_replace');
    expect(job.body.items).toHaveLength(4);
  });

  test('snapshot list, diff against live state and one-click rollback', async () => {
    const list = await owner.get('/api/zones/zone-1/snapshots');
    expect(list.status).toBe(200);
    const snap = list.body.snapshots.find((s: any) => s.resourceType === 'dns_records');
    expect(snap.summary).toContain('Bulk replace');
    // The list says what a rollback needs, so the UI offers it only to someone allowed to do it.
    expect(snap.rollbackCapability).toBe('dns:write');

    const diff = await owner.get(`/api/snapshots/${snap.id}/diff`);
    expect(diff.status).toBe(200);
    expect(diff.body.changes).toContainEqual({ path: 'r1.content', kind: 'changed', before: OLD_IP, after: NEW_IP });
    expect(diff.body.changes).toContainEqual({ path: 'r2.content', kind: 'changed', before: OLD_IP, after: NEW_IP });

    expect((await viewer.post(`/api/snapshots/${snap.id}/rollback`)).status).toBe(403);
    const rb = await owner.post(`/api/snapshots/${snap.id}/rollback`);
    expect(rb.status).toBe(200);
    expect(rb.body.changed).toBe(true);
    expect(rb.body.newSnapshotId).toBeTruthy();
    expect(dns.get('zone-1')!.get('r1')!.content).toBe(OLD_IP);
    expect(dns.get('zone-1')!.get('r1')!.proxied).toBe(true);

    const audit = sqlite()
      .query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'snapshot.rollback' AND status = 'ok'`)
      .get()!.n;
    expect(audit).toBe(1);
    // The rollback's own snapshot holds the pre-rollback (replaced) state.
    const after = getSnapshot(rb.body.newSnapshotId)!;
    expect(JSON.parse(after.snapshotJson).state.r1.content).toBe(NEW_IP);
  });

  test('create / update / delete records with pre-write snapshots and audit entries', async () => {
    const created = await owner.post('/api/zones/zone-1/dns', { type: 'A', name: 'api.alpha.com', content: '192.0.2.5', proxied: true });
    expect(created.status).toBe(201);
    const id = created.body.record.id;
    expect(dns.get('zone-1')!.get(id)).toMatchObject({ name: 'api.alpha.com', proxied: true });
    const createSnap = JSON.parse(getSnapshot(created.body.snapshotId)!.snapshotJson);
    expect(createSnap.state).toEqual({ [id]: null }); // rollback of a create deletes the record

    const updated = await owner.patch(`/api/zones/zone-1/dns/${id}`, { content: '192.0.2.6' });
    expect(updated.status).toBe(200);
    expect(updated.body.record.content).toBe('192.0.2.6');
    const updSnap = JSON.parse(getSnapshot(updated.body.snapshotId)!.snapshotJson);
    expect(updSnap.state[id].content).toBe('192.0.2.5');

    const deleted = await owner.del(`/api/zones/zone-1/dns/${id}`);
    expect(deleted.status).toBe(200);
    expect(dns.get('zone-1')!.has(id)).toBe(false);
    const cached = sqlite().query(`SELECT 1 FROM cf_dns_records_cache WHERE cf_record_id = ?`).get(id);
    expect(cached).toBeNull();

    const actions = sqlite()
      .query<{ action: string }, []>(`SELECT action FROM audit_logs WHERE action LIKE 'dns.%' AND status = 'ok'`)
      .all()
      .map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['dns.create', 'dns.update', 'dns.delete', 'dns.bulk_replace']));
  });

  test('batch toggles proxied (skipping non-proxiable types) and sets TTL', async () => {
    const res = await owner.post('/api/zones/zone-1/dns/batch', { action: 'set_proxied', recordIds: ['r2', 'r3'], proxied: true });
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);
    expect(res.body.skipped).toEqual(['r3']);
    expect(dns.get('zone-1')!.get('r2')!.proxied).toBe(true);

    const ttl = await owner.post('/api/zones/zone-1/dns/batch', { action: 'set_ttl', recordIds: ['r4', 'r5'], ttl: 300 });
    expect(ttl.body.updated).toBe(2);
    expect(dns.get('zone-1')!.get('r4')!.ttl).toBe(300);
    expect((await owner.post('/api/zones/zone-1/dns/batch', { action: 'set_ttl', recordIds: ['r4'] })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------
// BIND / JSON import & export
// ---------------------------------------------------------------------------------------
describe('BIND / JSON import & export', () => {
  const BIND = `$ORIGIN gamma.org.
$TTL 3600
; SOA is ignored by the importer
@   IN  SOA ns1.gamma.org. hostmaster.gamma.org. (
        2026120901 ; serial
        7200 3600 1209600 300 )
gamma.org.      1     IN  A     198.51.100.7   ; unchanged
api             300   IN  A     ${NEW_IP} ; cf_tags=cf-proxied:false
www             3600  IN  CNAME gamma.org.     ; cf_tags=cf-proxied:true
@               3600  IN  MX    10 mx1.gamma.org.
@               3600  IN  TXT   "v=spf1 " "include:_spf.example.net -all"
`;

  test('parseBind understands $ORIGIN, $TTL, @, multi-line SOA, MX and chunked TXT', () => {
    const parsed = parseBind(BIND, 'gamma.org');
    expect(parsed.errors).toEqual([]);
    expect(parsed.records).toHaveLength(5);
    expect(parsed.records.find((r) => r.type === 'MX')).toMatchObject({ name: 'gamma.org', content: 'mx1.gamma.org', priority: 10 });
    expect(parsed.records.find((r) => r.type === 'TXT')!.content).toBe('v=spf1 include:_spf.example.net -all');
    expect(parsed.records.find((r) => r.type === 'CNAME')).toMatchObject({ name: 'www.gamma.org', content: 'gamma.org', proxied: true });
    expect(parsed.records.find((r) => r.name === 'api.gamma.org')).toMatchObject({ ttl: 300, proxied: false });
  });

  test('import preview returns the added / modified / unchanged / removed diff', async () => {
    dns.get('zone-3')!.set('g3', rec('g3', 'A', 'old.gamma.org', '192.0.2.200'));
    const mark = calls.length;
    const res = await owner.post('/api/zones/zone-3/dns/import/preview', { format: 'bind', content: BIND });
    expect(res.status).toBe(200);
    expect(res.body.summary).toEqual({ added: 3, modified: 1, unchanged: 1, removed: 1 });
    expect(res.body.modified[0]).toMatchObject({ id: 'g1', changes: ['ttl'] });
    expect(res.body.removed[0].id).toBe('g3');
    expect(res.body.added.map((r: any) => r.type).sort()).toEqual(['CNAME', 'MX', 'TXT']);
    expect(callsSince(mark).filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  test('diffImport treats a lone same-name record with new content as modified', () => {
    const current = [rec('x1', 'A', 'host.example.com', '192.0.2.1'), rec('x2', 'A', 'other.example.com', '192.0.2.2')];
    const parsed = parseBind('host 1 IN A 192.0.2.9\nother 1 IN A 192.0.2.2\n', 'example.com');
    const diff = diffImport(current as any, parsed.records, 'example.com');
    expect(diff.summary).toEqual({ added: 0, modified: 1, unchanged: 1, removed: 0 });
    expect(diff.modified[0]!.changes).toEqual(['content']);
  });

  test('import apply writes the diff in one batch with a snapshot; removal is opt-in', async () => {
    const res = await owner.post('/api/zones/zone-3/dns/import/apply', { format: 'bind', content: BIND });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ applied: true, created: 3, updated: 1, deleted: 0 });
    expect(dns.get('zone-3')!.has('g3')).toBe(true);
    expect(dns.get('zone-3')!.get('g1')!.ttl).toBe(300);
    const snap = JSON.parse(getSnapshot(res.body.snapshotId)!.snapshotJson);
    expect(snap.state.g1.ttl).toBe(1);
    expect(Object.values(snap.state).filter((v) => v === null)).toHaveLength(3); // created records

    const again = await owner.post('/api/zones/zone-3/dns/import/preview', { format: 'bind', content: BIND });
    expect(again.body.summary).toEqual({ added: 0, modified: 0, unchanged: 5, removed: 1 });

    const bad = await owner.post('/api/zones/zone-3/dns/import/apply', { format: 'bind', content: 'foo IN BOGUS x\n' });
    expect(bad.status).toBe(422);
  });

  test('JSON import and BIND / JSON export', async () => {
    const preview = await owner.post('/api/zones/zone-2/dns/import/preview', {
      format: 'json',
      content: { records: [{ type: 'A', name: '@', content: OLD_IP, proxied: true }, { type: 'TXT', name: 'v', content: 'hello' }] },
      removeMissing: true,
    });
    expect(preview.status).toBe(200);
    expect(preview.body.summary).toMatchObject({ added: 1, removed: 1 });

    const bind = await owner.get('/api/zones/zone-1/dns/export?format=bind');
    expect(bind.status).toBe(200);
    expect(bind.headers.get('content-type')).toContain('text/dns');
    expect(bind.body).toContain('$ORIGIN alpha.com.');
    expect(bind.body).toMatch(/alpha\.com\.\t300\tIN\tMX\t10 mail\.alpha\.com\./);
    expect(bind.body).toContain('cf-proxied:true');
    const roundTrip = parseBind(bind.body, 'alpha.com');
    expect(roundTrip.errors).toEqual([]);
    expect(roundTrip.records).toHaveLength(5);

    const json = await owner.get('/api/zones/zone-1/dns/export?format=json');
    expect(json.body.records).toHaveLength(5);
    expect(exportBind('x.com', [])).toContain('$TTL 3600');
  });
});

// ---------------------------------------------------------------------------------------
// Rulesets
// ---------------------------------------------------------------------------------------
describe('Rulesets free-plan guard', () => {
  const rule = (i: number, expression = `http.request.uri.path eq "/p${i}"`) => ({
    description: `rule ${i}`,
    expression,
    action: 'block',
  });

  test('regex detection ignores string literals', () => {
    expect(usesRegex('http.request.uri.path matches "^/admin"').uses).toBe(true);
    expect(usesRegex('http.host ~ "x"').uses).toBe(true);
    expect(usesRegex('http.user_agent contains "matches"').uses).toBe(false);
    expect(usesRegex('http.request.uri.path wildcard r"/admin/*"').uses).toBe(false);
    expect(validateRuleset('http_ratelimit', 'free', [{ expression: 'true', action: 'block', ratelimit: { period: 60, characteristics: ['ip.src', 'cf.colo.id', 'http.host'] } }]).map((i) => i.code)).toEqual([
      'ratelimit_free_restriction',
      'ratelimit_free_restriction',
    ]);
  });

  test('rejects more than 5 custom WAF rules on Free with an actionable message, before calling Cloudflare', async () => {
    const mark = calls.length;
    const res = await owner.put('/api/zones/zone-1/rulesets/http_request_firewall_custom', {
      rules: [1, 2, 3, 4, 5, 6].map((i) => rule(i)),
    });
    expect(res.status).toBe(422);
    expect(res.body.issues[0].code).toBe('quota_exceeded');
    expect(res.body.error).toContain('at most 5 Custom WAF Rules');
    expect(res.body.error).toContain('Remove 1 rule(s)');
    expect(callsSince(mark).filter((c) => c.method === 'PUT')).toHaveLength(0);
  });

  test('rejects the regex `matches` operator on Free (and Pro), accepts it nowhere below Business', async () => {
    const res = await owner.put('/api/zones/zone-1/rulesets/http_request_firewall_custom', {
      rules: [rule(1), rule(2, 'http.request.uri.path matches "^/wp-(admin|login)"')],
    });
    expect(res.status).toBe(422);
    expect(res.body.issues).toEqual([expect.objectContaining({ code: 'regex_not_allowed', ruleIndex: 1 })]);
    expect(res.body.error).toContain("Rule #2 ('rule 2')");

    const pro = await owner.put('/api/zones/zone-2/rulesets/http_request_firewall_custom', {
      rules: [1, 2, 3, 4, 5, 6].map((i) => rule(i)),
    });
    expect(pro.status).toBe(200); // Pro allows 20 custom rules
    // Origin Rules: Free allows 10 (not 3).
    const origin11 = await owner.put('/api/zones/zone-1/rulesets/http_request_origin', {
      rules: Array.from({ length: 11 }, (_, i) => rule(i + 1)),
    });
    expect(origin11.status).toBe(422);
    const origin10 = await owner.put('/api/zones/zone-1/rulesets/http_request_origin', {
      rules: Array.from({ length: 10 }, (_, i) => rule(i + 1)),
    });
    expect(origin10.status).toBe(200);
    expect((await owner.put('/api/zones/zone-1/rulesets/not_a_phase', { rules: [] })).status).toBe(422);
  });

  test('valid rules are written to the phase entrypoint with a snapshot and show in the quota view', async () => {
    const mark = calls.length;
    const res = await owner.put('/api/zones/zone-1/rulesets/http_request_firewall_custom', { rules: [rule(1), rule(2)] });
    expect(res.status).toBe(200);
    expect(res.body.quota).toEqual({ used: 2, limit: 5, remaining: 3 });
    expect(res.body.snapshotId).toBeTruthy();
    const put = callsSince(mark).find((c) => c.method === 'PUT')!;
    expect(put.path).toBe('/zones/zone-1/rulesets/phases/http_request_firewall_custom/entrypoint');
    expect(put.body.rules).toHaveLength(2);

    const list = await owner.get('/api/zones/zone-1/rulesets');
    const waf = list.body.phases.find((p: any) => p.phase === 'http_request_firewall_custom');
    expect(waf).toMatchObject({ used: 2, limit: 5, remaining: 3 });
    expect(list.body.regexAllowed).toBe(false);
    expect(list.body.phases.find((p: any) => p.phase === 'http_ratelimit').limit).toBe(1);

    expect((await operator.put('/api/zones/zone-2/rulesets/http_config_settings', { rules: [] })).status).toBe(404);
    expect((await viewer.put('/api/zones/zone-1/rulesets/http_config_settings', { rules: [] })).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------------------
// Power Tweaks
// ---------------------------------------------------------------------------------------
describe('Power Tweaks', () => {
  test('registry covers the first batch of tweaks with Plan Matrix badges', () => {
    expect(POWER_TWEAKS.map((t) => t.id).sort()).toEqual(
      ['0rtt', 'brotli', 'early_hints', 'ech', 'email_obfuscation', 'enable_js', 'http3', 'leaked_credential_check', 'mirage', 'rocket_loader', 'tiered_cache'].sort()
    );
    expect(resolveTarget('mirage')!.plans.free).toBe('pro_required');
    expect(resolveTarget('setting:china_network_enabled')!.plans.pro).toBe('enterprise_required');
    expect(resolveTarget('setting:polish')!.plans).toMatchObject({ free: 'pro_required', pro: 'available' });
    expect(resolveTarget('setting:china_network')).toBeNull(); // not a Cloudflare setting id
    expect(resolveTarget('nope')).toBeNull();
  });

  test('audit compares live settings with the registry', async () => {
    const res = await owner.get('/api/zones/zone-1/tweaks');
    expect(res.status).toBe(200);
    const byId = new Map(res.body.tweaks.map((t: any) => [t.id, t]));
    expect(byId.get('enable_js')).toMatchObject({ availability: 'api_only', current: true, recommended: false, compliant: false, purgeRecommended: true });
    expect(byId.get('mirage')).toMatchObject({ availability: 'pro_required' });
    expect(byId.get('ech')).toMatchObject({ current: 'off', compliant: false }); // read through the per-setting endpoint
    expect(byId.get('brotli')).toMatchObject({ current: 'on', compliant: true });

    const pro = await owner.get('/api/zones/zone-2/tweaks');
    expect(pro.body.tweaks.find((t: any) => t.id === 'mirage').availability).toBe('available');
  });

  test('enable_js sends exactly {"fight_mode": false, "enable_js": false} to PUT /bot_management', async () => {
    const mark = calls.length;
    const res = await owner.post('/api/zones/zone-1/tweaks/enable_js/apply', {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ changed: true, before: true, after: false, purgeRecommended: true });
    expect(res.body.purgeHint).toContain('purge_everything');
    const put = callsSince(mark).find((c) => c.method === 'PUT')!;
    expect(put.path).toBe('/zones/zone-1/bot_management');
    expect(put.body).toEqual({ fight_mode: false, enable_js: false });
    expect(res.body.request).toEqual({ fight_mode: false, enable_js: false });

    const snap = getSnapshot(res.body.snapshotId)!;
    expect(snap.resourceType).toBe('bot_management');
    expect(JSON.parse(snap.snapshotJson).state.enable_js).toBe(true);

    const again = await owner.post('/api/zones/zone-1/tweaks/enable_js/apply', {});
    expect(again.body).toMatchObject({ changed: false, snapshotId: null });
  });

  test('plan-gated tweaks are refused, settings use the single-setting endpoint, viewers are denied', async () => {
    const mirage = await owner.post('/api/zones/zone-1/tweaks/mirage/apply', {});
    expect(mirage.status).toBe(422);
    expect(mirage.body.availability).toBe('pro_required');

    const mark = calls.length;
    const http3 = await owner.post('/api/zones/zone-1/tweaks/http3/apply', {});
    expect(http3.status).toBe(200);
    expect(callsSince(mark).filter((c) => c.method === 'PATCH').map((c) => c.path)).toEqual(['/zones/zone-1/settings/http3']);
    expect(settings.get('zone-1')!.get('http3')).toBe('on');

    expect((await owner.post('/api/zones/zone-1/tweaks/http3/apply', { value: 'maybe' })).status).toBe(400);
    expect((await viewer.post('/api/zones/zone-1/tweaks/http3/apply', {})).status).toBe(403);
    expect((await owner.post('/api/zones/zone-1/tweaks/unknown/apply', {})).status).toBe(404);
  });

  test('zone settings: every catalogue setting is listed and single settings are validated, snapshotted and audited', async () => {
    const list = await viewer.get('/api/zones/zone-1/settings');
    expect(list.status).toBe(200);
    const byId = new Map(list.body.settings.map((s: any) => [s.id, s]));
    expect(byId.get('brotli')).toMatchObject({ value: 'on', available: true });
    expect(byId.get('cache_level')).toMatchObject({ value: 'aggressive', available: true });
    // Settings neither endpoint knows are reported as unavailable, not as errors for the whole page.
    expect(byId.get('fonts')).toMatchObject({ available: false });

    expect((await viewer.patch('/api/zones/zone-1/settings/brotli', { value: 'off' })).status).toBe(403);
    expect((await owner.patch('/api/zones/zone-1/settings/brotli', { value: 'sometimes' })).status).toBe(400);
    expect((await owner.patch('/api/zones/zone-1/settings/not_a_setting', { value: 'on' })).status).toBe(404);

    const changed = await owner.patch('/api/zones/zone-1/settings/browser_cache_ttl', { value: 7200 });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({ changed: true, before: 14400, after: 7200 });
    expect(changed.body.snapshotId).toBeTruthy();
    expect(settings.get('zone-1')!.get('browser_cache_ttl')).toBe(7200);
    const same = await owner.patch('/api/zones/zone-1/settings/browser_cache_ttl', { value: 7200 });
    expect(same.body.changed).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------
// Blueprints & bulk jobs
// ---------------------------------------------------------------------------------------
describe('Blueprints', () => {
  let freeSpeedId = '';

  test('creates a blueprint and lists it with its targets resolved', async () => {
    const created = await owner.post('/api/blueprints', {
      name: 'Free Plan Speed & De-bloat',
      items: [
        { target: 'enable_js', value: false },
        { target: 'http3', value: 'on' },
        { target: 'early_hints', value: 'on' },
        { target: 'ech', value: 'on' },
        { target: '0rtt', value: 'on' },
        { target: 'brotli', value: 'on' },
        { target: 'tiered_cache', value: 'on' },
        { target: 'rocket_loader', value: 'off' },
        { target: 'email_obfuscation', value: 'off' },
        { target: 'mirage', value: 'off' },
      ],
    });
    expect(created.status).toBe(201);
    const res = await viewer.get('/api/blueprints');
    expect(res.status).toBe(200);
    const found = res.body.blueprints.find((b: any) => b.name === 'Free Plan Speed & De-bloat');
    expect(found.items).toHaveLength(10);
    expect(found).not.toHaveProperty('isBuiltin');
    freeSpeedId = found.id;

    const targets = await viewer.get('/api/blueprints/targets');
    expect(targets.status).toBe(200);
    expect(targets.body.tweaks.map((t: any) => t.id)).toContain('enable_js');
  });

  test('dry-run produces a cross-account, per-zone Before/After diff without writing', async () => {
    const mark = calls.length;
    const res = await owner.post(`/api/blueprints/${freeSpeedId}/dry-run`, { zoneIds: ['zone-1', 'zone-2', 'zone-3'] });
    expect(res.status).toBe(200);
    expect(res.body.summary).toMatchObject({ zones: 3, accounts: 2, errors: 0 });
    expect(callsSince(mark).filter((c) => c.method !== 'GET')).toHaveLength(0);

    const z1 = res.body.zones.find((z: any) => z.cfZoneId === 'zone-1');
    const item = (zone: any, target: string) => zone.items.find((i: any) => i.target === target);
    expect(item(z1, 'enable_js')).toMatchObject({ before: false, after: false, action: 'unchanged' }); // applied earlier
    expect(item(z1, 'http3')).toMatchObject({ action: 'unchanged' });
    expect(item(z1, 'early_hints')).toMatchObject({ before: 'off', after: 'on', action: 'change' });
    expect(item(z1, 'ech')).toMatchObject({ before: 'off', after: 'on', action: 'change' });
    expect(item(z1, 'mirage')).toMatchObject({ action: 'skip' }); // pro_required on Free
    const z3 = res.body.zones.find((z: any) => z.cfZoneId === 'zone-3');
    expect(item(z3, 'enable_js')).toMatchObject({ before: true, after: false, action: 'change' });
    const z2 = res.body.zones.find((z: any) => z.cfZoneId === 'zone-2');
    expect(item(z2, 'mirage')).toMatchObject({ action: 'unchanged' });
  });

  test('apply creates a bulk job, executes through the limiter and reports per item', async () => {
    expect((await viewer.post(`/api/blueprints/${freeSpeedId}/apply?wait=true`, { zoneIds: ['zone-1'] })).status).toBe(403);

    const res = await owner.post(`/api/blueprints/${freeSpeedId}/apply?wait=true`, { zoneIds: ['zone-1', 'zone-3'] });
    expect(res.status).toBe(200);
    expect(res.body.job.kind).toBe('blueprint_apply');
    expect(res.body.job.status).toBe('completed');
    expect(res.body.job.failedItems).toBe(0);
    expect(res.body.job.skippedItems).toBe(2); // mirage on both Free zones
    expect(botManagement.get('zone-3')).toMatchObject({ fight_mode: false, enable_js: false });
    expect(ech.get('zone-3')).toBe('on');
    expect(tiered.get('zone-1')).toBe('on');
    expect(settings.get('zone-3')!.get('rocket_loader')).toBe('off');

    const statuses = new Map(res.body.items.map((i: any) => [`${i.cfZoneId}:${i.target}`, i.status]));
    expect(statuses.get('zone-1:enable_js')).toBe('unchanged');
    expect(statuses.get('zone-3:enable_js')).toBe('ok');
    expect(statuses.get('zone-1:mirage')).toBe('skipped');

    const job = await owner.get(`/api/bulk-jobs/${res.body.job.id}`);
    expect(job.status).toBe(200);
    expect(job.body.items).toHaveLength(20);
    expect(calls.some((c) => c.method === 'PATCH' && /^\/zones\/[^/]+\/settings$/.test(c.path))).toBe(false);
  });

  test('custom blueprints: catalogue validation, create, update, delete', async () => {
    const bad = await owner.post('/api/blueprints', { name: 'Bad', items: [{ target: 'nope', value: 'on' }] });
    expect(bad.status).toBe(400);
    const unknownSetting = await owner.post('/api/blueprints', { name: 'Bad', items: [{ target: 'setting:not_a_setting', value: 'on' }] });
    expect(unknownSetting.status).toBe(400);
    const badEnum = await owner.post('/api/blueprints', { name: 'Bad', items: [{ target: 'setting:ssl', value: 'bogus' }] });
    expect(badEnum.status).toBe(400);
    const badRange = await owner.post('/api/blueprints', { name: 'Bad', items: [{ target: 'setting:browser_cache_ttl', value: -5 }] });
    expect(badRange.status).toBe(400);

    const created = await owner.post('/api/blueprints', {
      name: 'HTTPS only',
      items: [{ target: 'setting:always_use_https', value: 'on' }],
    });
    expect(created.status).toBe(201);
    const id = created.body.blueprint.id;
    expect((await viewer.post('/api/blueprints', { name: 'X', items: [{ target: 'http3', value: 'on' }] })).status).toBe(403);

    const update = { name: 'HTTPS + TLS 1.2', description: 'Edited', items: [
      { target: 'setting:always_use_https', value: 'on' },
      { target: 'setting:min_tls_version', value: '1.2' },
      { target: 'setting:browser_cache_ttl', value: 14400 },
    ] };
    expect((await viewer.put(`/api/blueprints/${id}`, update)).status).toBe(403);
    expect((await owner.put(`/api/blueprints/${id}`, { ...update, items: [{ target: 'setting:min_tls_version', value: '9' }] })).status).toBe(400);
    const updated = await owner.put(`/api/blueprints/${id}`, update);
    expect(updated.status).toBe(200);
    expect(updated.body.blueprint).toMatchObject({ name: 'HTTPS + TLS 1.2', description: 'Edited' });
    expect(updated.body.blueprint.items).toHaveLength(3);

    expect((await owner.del(`/api/blueprints/${id}`)).status).toBe(200);
    expect((await owner.get(`/api/blueprints/${id}`)).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------
// SSL / Cache / Analytics
// ---------------------------------------------------------------------------------------
describe('SSL, cache and analytics', () => {
  test('SSL overview and guarded updates through single-setting endpoints', async () => {
    const res = await owner.get('/api/zones/zone-2/ssl');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ssl: 'full', universalSsl: true, minTlsVersion: '1.0', ech: 'off' });

    const risky = await owner.patch('/api/zones/zone-2/ssl', { ssl: 'off' });
    expect(risky.status).toBe(409);
    expect(risky.body.requiresConfirmation).toBe(true);

    const mark = calls.length;
    const upd = await owner.patch('/api/zones/zone-2/ssl', { minTlsVersion: '1.2', universalSsl: true, alwaysUseHttps: 'on' });
    expect(upd.status).toBe(200);
    expect(upd.body.results.map((r: any) => r.field).sort()).toEqual(['alwaysUseHttps', 'minTlsVersion', 'universalSsl']);
    const patches = callsSince(mark).filter((c) => c.method === 'PATCH').map((c) => c.path).sort();
    expect(patches).toEqual(['/zones/zone-2/settings/always_use_https', '/zones/zone-2/settings/min_tls_version']);
    expect(settings.get('zone-2')!.get('min_tls_version')).toBe('1.2');
  });

  test('Total TLS and Authenticated Origin Pulls', async () => {
    expect((await owner.get('/api/zones/zone-2/ssl')).body).toMatchObject({
      originPulls: 'on', totalTls: { enabled: false, certificateAuthority: 'lets_encrypt' },
    });
    // A zone without the add-on still gets its SSL page; Total TLS is simply not there.
    const without = await owner.get('/api/zones/zone-1/ssl');
    expect(without.status).toBe(200);
    expect(without.body.totalTls).toBeNull();

    expect((await viewer.patch('/api/zones/zone-2/ssl', { totalTls: { enabled: true } })).status).toBe(403);
    const mark = calls.length;
    const on = await owner.patch('/api/zones/zone-2/ssl', { totalTls: { enabled: true } });
    expect(on.status).toBe(200);
    expect(on.body.results[0]).toMatchObject({ field: 'totalTls', ok: true, changed: true });
    expect(on.body.results[0].snapshotId).toBeTruthy();
    // Switching on keeps the authority that was already chosen.
    expect(callsSince(mark)).toContainEqual({
      method: 'POST', path: '/zones/zone-2/acm/total_tls', body: { enabled: true, certificate_authority: 'lets_encrypt' },
    });
    await owner.patch('/api/zones/zone-2/ssl', { totalTls: { enabled: true, certificateAuthority: 'google' } });
    expect(totalTls.get('zone-2')).toEqual({ enabled: true, certificate_authority: 'google' });
    const refused = await owner.patch('/api/zones/zone-1/ssl', { totalTls: { enabled: true } });
    expect(refused.status).toBe(502);
    expect(refused.body.results[0]).toMatchObject({ field: 'totalTls', ok: false });

    const risky = await owner.patch('/api/zones/zone-2/ssl', { originPulls: 'off' });
    expect(risky.status).toBe(409);
    expect(settings.get('zone-2')!.get('tls_client_auth')).toBe('on');
    expect((await owner.patch('/api/zones/zone-2/ssl', { originPulls: 'off', confirm: true })).status).toBe(200);
    expect(settings.get('zone-2')!.get('tls_client_auth')).toBe('off');
  });

  test('cache purge modes and cache settings', async () => {
    const mark = calls.length;
    const purge = await owner.post('/api/zones/zone-1/cache/purge', { purge_everything: true });
    expect(purge.status).toBe(200);
    expect(callsSince(mark)).toContainEqual({ method: 'POST', path: '/zones/zone-1/purge_cache', body: { purge_everything: true } });
    expect((await owner.post('/api/zones/zone-1/cache/purge', { files: ['https://alpha.com/a.js'], tags: ['x'] })).status).toBe(400);
    expect((await viewer.post('/api/zones/zone-1/cache/purge', { purge_everything: true })).status).toBe(403);

    const upd = await owner.patch('/api/zones/zone-1/cache/settings', { developmentMode: 'on', browserCacheTtl: 7200 });
    expect(upd.status).toBe(200);
    const s = await owner.get('/api/zones/zone-1/cache/settings');
    expect(s.body).toMatchObject({ developmentMode: { value: 'on' }, browserCacheTtl: 7200, tieredCache: 'on' });
  });

  test('GraphQL analytics and the local archive', async () => {
    const res = await owner.get('/api/zones/zone-1/analytics?range=24h');
    expect(res.status).toBe(200);
    expect(res.body.source).toBe('cloudflare');
    expect(res.body.http).toHaveLength(2);
    expect(res.body.totals).toMatchObject({ requests: 2001, cachedRequests: 1200, threats: 6, dnsQueries: 42 });
    expect(res.body.totals.statusCodes['404']).toBe(201);
    const gql = calls.filter((c) => c.path === '/graphql').map((c) => c.body.query as string);
    expect(gql.some((q) => q.includes('httpRequests1hGroups'))).toBe(true);
    expect(gql.some((q) => q.includes('dnsAnalyticsAdaptiveGroups'))).toBe(true);

    const month = await owner.get('/api/zones/zone-1/analytics?range=30d');
    expect(month.body.granularity).toBe('day');
    expect(month.body.notes.join(' ')).toContain('7 days');

    expect((await viewer.put('/api/zones/zone-1/analytics/archive-policy', { enabled: true })).status).toBe(403);
    const policy = await owner.put('/api/zones/zone-1/analytics/archive-policy', { enabled: true, granularity: 'day', retentionDays: 400 });
    expect(policy.body.policy).toMatchObject({ enabled: true, granularity: 'day', retentionDays: 400 });
    const pull = await owner.post('/api/zones/zone-1/analytics/archive-now');
    expect(pull.status).toBe(200);
    expect(pull.body.pulled).toMatchObject({ http: 2, dns: 1 });
    const archive = await owner.get('/api/zones/zone-1/analytics?range=archive');
    expect(archive.body.source).toBe('archive');
    expect(archive.body.http).toHaveLength(2);
    expect(archive.body.dns[0]).toMatchObject({ queryCount: 42, rcodes: { NOERROR: 40, NXDOMAIN: 2 } });
  });
});

// ---------------------------------------------------------------------------------------
// OpenAPI engine
// ---------------------------------------------------------------------------------------
describe('OpenAPI engine', () => {
  test('bundled seed is indexed on first start', async () => {
    const meta = await viewer.get('/api/openapi/meta');
    expect(meta.status).toBe(200);
    expect(meta.body.source).toBe('seed');
    expect(meta.body.operationCount).toBeGreaterThanOrEqual(100);
    const tags = meta.body.tags.map((t: any) => t.tag);
    for (const t of ['DNS Records for a Zone', 'Zone Rulesets', 'Bot Settings', 'R2 Bucket', 'D1', 'Cloudflare Tunnel', 'Pages Project']) {
      expect(tags).toContain(t);
    }
  });

  test('FTS5 search with tag / method filters', async () => {
    const res = await viewer.get('/api/openapi/search?q=dns%20records');
    expect(res.status).toBe(200);
    expect(res.body.total).toBeGreaterThan(3);
    expect(res.body.results.slice(0, 5).every((r: any) => r.path.includes('dns_records'))).toBe(true);

    const del = await viewer.get('/api/openapi/search?q=dns%20record&method=DELETE');
    expect(del.body.results.map((r: any) => r.operationId)).toContain('dns-records-for-a-zone-delete-dns-record');
    expect(del.body.results.every((r: any) => r.method === 'DELETE' && r.riskLevel === 'L2')).toBe(true);

    const tagged = await viewer.get('/api/openapi/search?tag=R2%20Bucket');
    expect(tagged.body.total).toBeGreaterThan(0);
    expect(tagged.body.results.every((r: any) => r.tag === 'R2 Bucket')).toBe(true);

    const ech = await viewer.get('/api/openapi/search?q=encrypted%20clienthello');
    expect(ech.body.results[0].path).toBe('/zones/{zone_id}/settings/ech');

    const op = await viewer.get('/api/openapi/operations/bot-management-for-a-zone-update-config');
    expect(op.body.operation).toMatchObject({ method: 'PUT', path: '/zones/{zone_id}/bot_management', requiredCapability: 'openapi:execute_write' });
    expect(op.body.operation.parameters).toEqual([expect.objectContaining({ name: 'zone_id', in: 'path', required: true })]);
    expect(riskLevelFor('POST', '/graphql')).toBe('L0');
    // Reads that return secrets need openapi:execute_write, not just openapi:read.
    expect(riskLevelFor('GET', '/accounts/{account_id}/cfd_tunnel/{tunnel_id}/token')).toBe('L1');
    expect(riskLevelFor('GET', '/accounts/{account_id}/workers/scripts/{script_name}/secrets')).toBe('L1');
    expect(riskLevelFor('GET', '/user/tokens/verify')).toBe('L0');
    const tunnelToken = await viewer.get('/api/openapi/operations/cloudflare-tunnel-get-a-cloudflare-tunnel-token');
    expect(tunnelToken.body.operation.requiredCapability).toBe('openapi:execute_write');
  });

  test('execute: GET needs openapi:read, writes need openapi:execute_write; credentials and path params are injected', async () => {
    const read = await viewer.post('/api/openapi/execute', {
      operationId: 'dns-records-for-a-zone-list-dns-records',
      zoneId: 'zone-1',
    });
    expect(read.status).toBe(200);
    expect(read.body.ok).toBe(true);
    expect(read.body.request.path).toBe('/zones/zone-1/dns_records');
    expect(read.body.curl).toContain('-H "Authorization: Bearer $CF_API_TOKEN"');
    expect(read.body.curl).not.toContain(TOKEN);

    const mark = calls.length;
    const write = await viewer.post('/api/openapi/execute', {
      operationId: 'dns-records-for-a-zone-delete-dns-record',
      params: { path: { zone_id: 'zone-1', dns_record_id: 'r5' } },
    });
    expect(write.status).toBe(403);
    expect(write.body.error).toContain('openapi:execute_write');
    expect(callsSince(mark)).toHaveLength(0);
    const denied = sqlite()
      .query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'openapi.execute' AND status = 'denied'`)
      .get()!.n;
    expect(denied).toBe(1);

    // The zone-scoped operator holds openapi:read only inside zone-1.
    expect((await operator.post('/api/openapi/execute', { operationId: 'dns-records-for-a-zone-list-dns-records', zoneId: 'zone-3' })).status).toBe(404);
    // Account-scoped operation: the owner's credential is injected for acc-B.
    const workers = await owner.post('/api/openapi/execute', { operationId: 'worker-script-list-workers', accountId: 'acc-B' });
    expect(workers.body).toMatchObject({ ok: true, request: { path: '/accounts/acc-B/workers/scripts' } });

    const missing = await owner.post('/api/openapi/execute', { operationId: 'dns-records-for-a-zone-delete-dns-record', zoneId: 'zone-1' });
    expect(missing.status).toBe(400);
    expect(missing.body.error).toContain('dns_record_id');

    const patch = await owner.post('/api/openapi/execute', {
      operationId: 'zone-settings-edit-single-setting',
      params: { path: { zone_id: 'zone-2', setting_id: 'brotli' } },
      body: { value: 'off' },
      reason: 'test',
    });
    expect(patch.body.ok).toBe(true);
    expect(settings.get('zone-2')!.get('brotli')).toBe('off');
    // Raw writes take a best-effort pre-write snapshot of the touched resource.
    expect(patch.body.snapshotId).toBeTruthy();
    const settingSnap = getSnapshot(patch.body.snapshotId)!;
    expect(settingSnap).toMatchObject({ cfZoneId: 'zone-2', resourceType: 'zone_setting', resourceKey: 'brotli' });
    expect(JSON.parse(settingSnap.snapshotJson).state).toBe('on');
    const audit = sqlite()
      .query<{ summary: string }, []>(`SELECT summary FROM audit_logs WHERE action = 'openapi.execute' AND status = 'ok' ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get()!;
    expect(audit.summary).toContain('PATCH /zones/zone-2/settings/brotli');
  });

  test('path params cannot escape their segment and URLs must stay on api.cloudflare.com/client/v4', () => {
    for (const bad of ['..', '.', '%2e%2e', 'a/b', 'a\\b', '%2F', 'x%2fy', '%5C', 'a\u0000b', '%00', '%0a', '%zz', '']) {
      let err: unknown = null;
      try {
        validatePathParam('zone_id', bad);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ApiError);
      expect((err as InstanceType<typeof ApiError>).status).toBe(400);
    }
    expect(() => validatePathParam('zone_id', 'zone-1')).not.toThrow();
    expect(buildOperationUrl('/zones/{zone_id}/dns_records/{dns_record_id}', { zone_id: 'zone-1', dns_record_id: 'r 1' })).toEqual({
      path: '/zones/zone-1/dns_records/r%201',
      url: 'https://api.cloudflare.com/client/v4/zones/zone-1/dns_records/r%201',
    });
    expect(() => buildOperationUrl('/zones/{zone_id}/dns_records', { zone_id: '..' })).toThrow();
    expect(() => buildOperationUrl('/zones/{zone_id}/dns_records', {})).toThrow(/zone_id/);

    expect(assertCloudflareApiUrl('https://api.cloudflare.com/client/v4/zones').href).toBe('https://api.cloudflare.com/client/v4/zones');
    for (const bad of [
      'https://evil.example/client/v4/zones',
      'http://api.cloudflare.com/client/v4/zones',
      'https://api.cloudflare.com/client/v5/zones',
      'https://api.cloudflare.com/client/v4/../../other',
      'https://user:pw@api.cloudflare.com/client/v4/zones',
      'https://api.cloudflare.com.evil.example/client/v4/zones',
    ]) {
      expect(() => assertCloudflareApiUrl(bad)).toThrow(CloudflareApiError);
    }
  });

  test('raw execute rejects traversal params before any credential is used', async () => {
    const mark = calls.length;
    const res = await owner.post('/api/openapi/execute', {
      operationId: 'dns-records-for-a-zone-delete-dns-record',
      params: { path: { zone_id: 'zone-1', dns_record_id: '..%2F..%2Fsettings' } },
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('dns_record_id');
    const dots = await owner.post('/api/openapi/execute', {
      operationId: 'dns-records-for-a-zone-delete-dns-record',
      params: { path: { zone_id: 'zone-1', dns_record_id: '..' } },
    });
    expect(dots.status).toBe(400);
    expect(callsSince(mark)).toHaveLength(0);
  });

  test('cfFetch never follows redirects', async () => {
    const ctx = await zoneContextFor(findZone('zone-1')!);
    let seenRedirectMode: string | undefined;
    cfIntercept = (_path, _method, _body, init) => {
      seenRedirectMode = init?.redirect;
      return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } });
    };
    try {
      await expect(cfFetch(ctx.auth, '/zones/zone-1')).rejects.toThrow(/redirect/);
      expect(seenRedirectMode).toBe('manual');
    } finally {
      cfIntercept = null;
    }
  });

  test('every scope in the path is authorized: zone/account mismatch and account scope for zone-scoped users', async () => {
    sqlite().run(
      `INSERT INTO openapi_operations (operation_id, method, path, tag, summary, description, risk_level, spec_json)
       VALUES ('test-mixed-scope', 'GET', '/accounts/{account_id}/zones/{zone_id}/thing', 'Test', 'Mixed scope', '', 'L0', '{}')`
    );
    const mark = calls.length;
    const mismatch = await owner.post('/api/openapi/execute', {
      operationId: 'test-mixed-scope',
      params: { path: { account_id: 'acc-B', zone_id: 'zone-1' } },
    });
    expect(mismatch.status).toBe(403);
    expect(mismatch.body.error).toContain('does not belong');
    // The operator holds openapi:read on zone-1 only, not on its account acc-A.
    const account = await operator.post('/api/openapi/execute', { operationId: 'test-mixed-scope', zoneId: 'zone-1' });
    expect(account.status).toBe(403);
    expect(account.body.error).toContain('account acc-A');
    expect(callsSince(mark)).toHaveLength(0);
  });

  test('the retired PATCH /zones/{zone_id}/settings batch endpoint is never executed', async () => {
    sqlite().run(
      `INSERT INTO openapi_operations (operation_id, method, path, tag, summary, description, risk_level, spec_json)
       VALUES ('zone-settings-edit-zone-settings-info', 'PATCH', '/zones/{zone_id}/settings', 'Zone Settings', 'Edit settings', '', 'L2', '{}')`
    );
    const mark = calls.length;
    const res = await owner.post('/api/openapi/execute', {
      operationId: 'zone-settings-edit-zone-settings-info',
      zoneId: 'zone-1',
      body: { items: [{ id: 'brotli', value: 'off' }] },
    });
    expect(res.status).toBe(410);
    expect(res.body.error).toContain('PATCH /zones/{zone_id}/settings/{setting_id}');
    expect(callsSince(mark)).toHaveLength(0);
  });

  test('raw DNS delete keeps a pre-write snapshot of the record', async () => {
    const created = await owner.post('/api/zones/zone-2/dns', { type: 'A', name: 'raw.beta.net', content: '192.0.2.55' });
    expect(created.status).toBe(201);
    const id = created.body.record.id as string;
    const res = await owner.post('/api/openapi/execute', {
      operationId: 'dns-records-for-a-zone-delete-dns-record',
      params: { path: { zone_id: 'zone-2', dns_record_id: id } },
    });
    expect(res.body.ok).toBe(true);
    expect(dns.get('zone-2')!.has(id)).toBe(false);
    const snap = getSnapshot(res.body.snapshotId)!;
    expect(snap.resourceType).toBe('dns_records');
    expect(JSON.parse(snap.snapshotJson).state[id]).toMatchObject({ id, name: 'raw.beta.net', content: '192.0.2.55' });
    const audit = sqlite()
      .query<{ id: string }, [string]>(`SELECT id FROM audit_logs WHERE id = ?`)
      .get(snap.triggerAuditId!);
    expect(audit).toBeTruthy();
  });

  test('sync rebuilds the index from the upstream schema (admin only)', async () => {
    expect((await viewer.post('/api/openapi/sync')).status).toBe(403);
    setOpenApiFetch(async (url) => {
      if (url.includes('api.github.com')) return new Response('a'.repeat(40), { status: 200 });
      return new Response(
        JSON.stringify({
          openapi: '3.0.3',
          components: { parameters: { zone: { name: 'zone_id', in: 'path', required: true, schema: { type: 'string' } } } },
          paths: {
            '/zones/{zone_id}/settings': {
              parameters: [{ $ref: '#/components/parameters/zone' }],
              patch: { operationId: 'zone-settings-edit-zone-settings-info', tags: ['Zone Settings'], summary: 'Retired batch edit' },
            },
            '/zones/{zone_id}/snippets': {
              parameters: [{ $ref: '#/components/parameters/zone' }],
              get: { operationId: 'zone-snippets', tags: ['Snippets'], summary: 'List zone snippets' },
              put: {
                operationId: 'zone-snippets-put',
                tags: ['Snippets'],
                summary: 'Upload a snippet',
                requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } } } } } },
              },
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    const res = await owner.post('/api/openapi/sync');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ operationCount: 2, schemaCommitSha: 'a'.repeat(40) });
    expect(res.body.meta.source).toBe('github');
    const found = await owner.get('/api/openapi/search?q=snippet');
    expect(found.body.total).toBe(2);
    const op = await owner.get('/api/openapi/operations/zone-snippets-put');
    expect(op.body.operation.parameters[0]).toMatchObject({ name: 'zone_id', in: 'path', required: true });
    expect(op.body.operation.requestBody.properties.name.type).toBe('string');
    // The retired batch endpoint is dropped from the index.
    expect((await owner.get('/api/openapi/operations/zone-settings-edit-zone-settings-info')).status).toBe(404);
    expect(
      extractOperations({ paths: { '/zones/{zone_id}/settings': { get: { operationId: 'a' }, patch: { operationId: 'b' } } } }).map(
        (o) => o.operationId
      )
    ).toEqual(['a']);
  });
});

// ---------------------------------------------------------------------------------------
// Snapshot primitives
// ---------------------------------------------------------------------------------------
describe('snapshot primitives', () => {
  test('captureSnapshot stores the pre-write payload linked to an audit id', () => {
    const id = captureSnapshot('zone-9', 'zone_setting', 'test', { ref: { type: 'zone_setting', key: 'http3' }, state: 'off' }, 'audit-1');
    const row = getSnapshot(id)!;
    expect(row).toMatchObject({ cfZoneId: 'zone-9', resourceType: 'zone_setting', resourceKey: 'http3', triggerAuditId: 'audit-1' });
    expect(JSON.parse(row.snapshotJson).state).toBe('off');
  });

  test('jsonDiff matches array items by id / ref and reports added, removed and changed paths', () => {
    const before = { rules: [{ ref: 'a', action: 'block' }, { ref: 'b', action: 'log' }], mode: 'full' };
    const after = { rules: [{ ref: 'a', action: 'challenge' }, { ref: 'c', action: 'log' }], mode: 'full' };
    expect(jsonDiff(before, after)).toEqual([
      { path: 'rules[a].action', kind: 'changed', before: 'block', after: 'challenge' },
      { path: 'rules[b]', kind: 'removed', before: { ref: 'b', action: 'log' }, after: null },
      { path: 'rules[c]', kind: 'added', before: null, after: { ref: 'c', action: 'log' } },
    ]);
    expect(jsonDiff({ a: 1 }, { a: 1 })).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// Review fixes: per-zone bulk RBAC and partial DNS batch failures
// ---------------------------------------------------------------------------------------
describe('per-zone bulk:execute and partial DNS failures', () => {
  const bulkUser = new Client();
  const IP = '192.0.2.77';

  test('bulk:execute is checked on every target zone (DNS bulk replace and blueprints)', async () => {
    const role = await owner.post('/api/rbac/roles', {
      name: 'Global DNS editor',
      capabilities: ['asset:read', 'dns:write', 'tweaks:write', 'ssl:write'],
    });
    expect(role.status).toBe(201);
    const user = await owner.post('/api/rbac/users', {
      email: 'wb-bulk@example.com',
      password: 'bulk-password-123',
      bindings: [
        { roleId: role.body.role.id, scopeType: 'global' },
        { roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'zone', scopeId: 'zone-1' },
      ],
    });
    expect(user.status).toBe(201);
    expect((await bulkUser.post('/api/auth/login', { email: 'wb-bulk@example.com', password: 'bulk-password-123' })).status).toBe(200);

    for (const z of ['zone-1', 'zone-3']) {
      expect((await owner.post(`/api/zones/${z}/dns`, { type: 'A', name: `bulk.${findZone(z)!.name}`, content: IP })).status).toBe(201);
    }
    const preview = await bulkUser.post('/api/dns/bulk-replace/preview', { find: IP, replace: '192.0.2.78' });
    expect(preview.body.total).toBe(2);
    const writable = Object.fromEntries(preview.body.changes.map((ch: any) => [ch.cfZoneId, ch.writable]));
    expect(writable).toEqual({ 'zone-1': true, 'zone-3': false });

    const z3 = preview.body.changes.find((ch: any) => ch.cfZoneId === 'zone-3');
    const mark = calls.length;
    const denied = await bulkUser.post('/api/dns/bulk-replace/execute', {
      find: IP,
      replace: '192.0.2.78',
      selection: [{ zoneId: 'zone-3', recordId: z3.recordId }],
    });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toContain('bulk:execute');
    expect(callsSince(mark).filter((c) => c.method !== 'GET')).toHaveLength(0);

    const exec = await bulkUser.post('/api/dns/bulk-replace/execute', { find: IP, replace: '192.0.2.78' });
    expect(exec.status).toBe(200);
    expect(exec.body.items.map((i: any) => i.cfZoneId)).toEqual(['zone-1']);
    expect([...dns.get('zone-3')!.values()].some((r) => r.content === IP)).toBe(true);

    const list = await owner.get('/api/blueprints');
    const blueprintId = list.body.blueprints.find((b: any) => b.name === 'Free Plan Speed & De-bloat').id;
    const dry = await bulkUser.post(`/api/blueprints/${blueprintId}/dry-run`, { zoneIds: ['zone-1', 'zone-3'] });
    expect(dry.status).toBe(200);
    const byZone = Object.fromEntries(dry.body.zones.map((z: any) => [z.cfZoneId, z]));
    expect(byZone['zone-1'].items).toBeDefined();
    expect(byZone['zone-3'].error).toContain('bulk:execute');

    const apply = await bulkUser.post(`/api/blueprints/${blueprintId}/apply?wait=true`, { zoneIds: ['zone-1', 'zone-3'] });
    expect(apply.status).toBe(403);
    expect(apply.body.error).toContain('gamma.org: bulk:execute');
    expect(apply.body.error).not.toContain('alpha.com: bulk:execute');
  });

  test('a failed single-record write keeps its snapshot and reports per-record results', async () => {
    cfIntercept = (path, method, body) =>
      path === '/zones/zone-2/dns_records/batch' && method === 'POST' && body?.posts?.some((p: any) => p.name.startsWith('fail-'))
        ? fail(400, 9005, 'Content for A record is invalid')
        : null;
    try {
      const res = await owner.post('/api/zones/zone-2/dns', { type: 'A', name: 'fail-one.beta.net', content: '192.0.2.1' });
      expect(res.status).toBe(502);
      expect(res.body).toMatchObject({ partiallyApplied: false, applied: 0, failed: 1, cfStatus: 400 });
      expect(res.body.recordResults).toEqual([
        expect.objectContaining({ op: 'post', name: 'fail-one.beta.net', status: 'failed' }),
      ]);
      expect(getSnapshot(res.body.snapshotId)).toBeTruthy();
    } finally {
      cfIntercept = null;
    }
  });

  test('a mid-batch chunk failure keeps the snapshot, records applied creates and reports each record', async () => {
    const before = dns.get('zone-2')!.size;
    cfIntercept = (path, method, body) =>
      path === '/zones/zone-2/dns_records/batch' && method === 'POST' && body?.posts?.some((p: any) => p.name.startsWith('fail-'))
        ? fail(400, 9005, 'Content for A record is invalid')
        : null;
    const posts = Array.from({ length: 205 }, (_, i) => ({
      type: 'A',
      name: i === 202 ? 'fail-me.beta.net' : `chunk-${i}.beta.net`,
      content: '192.0.2.10',
      ttl: 1,
    }));
    const ctx = await zoneContextFor(findZone('zone-2')!);
    let err: any = null;
    try {
      await executeDnsChange(ctx, { posts }, { actor: { userId: null }, action: 'dns.import', summary: 'Chunked import' });
    } catch (e) {
      err = e;
    } finally {
      cfIntercept = null;
    }
    expect(err).toBeInstanceOf(DnsChangeError);
    expect(err.status).toBe(502);
    expect(err.details).toMatchObject({ partiallyApplied: true, applied: 200, failed: 5, notAttempted: 0 });
    // First chunk (200 creates) landed upstream and in the local cache.
    expect(dns.get('zone-2')!.size).toBe(before + 200);
    const cached = sqlite()
      .query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM cf_dns_records_cache WHERE cf_zone_id = 'zone-2' AND name LIKE 'chunk-%'`)
      .get()!.n;
    expect(cached).toBe(200);
    // The snapshot survives and maps every created record to null so a rollback deletes them.
    const snap = getSnapshot(err.snapshotId)!;
    const state = JSON.parse(snap.snapshotJson).state as Record<string, unknown>;
    expect(Object.values(state).filter((v) => v === null)).toHaveLength(200);
    const results = err.details.recordResults as Array<{ status: string; id: string | null }>;
    expect(results).toHaveLength(205);
    expect(results.slice(0, 200).every((r) => r.status === 'ok' && r.id)).toBe(true);
    expect(results.slice(200).every((r) => r.status === 'failed')).toBe(true);
    const audit = sqlite()
      .query<{ status: string; summary: string }, [string]>(`SELECT status, summary FROM audit_logs WHERE id = ?`)
      .get(err.details.auditId)!;
    expect(audit.status).toBe('error');
    expect(audit.summary).toContain('partially applied (200/205)');
    expect(audit.summary).toContain(err.snapshotId);

    // One-click rollback removes exactly the records the partial batch created.
    const rollback = await owner.post(`/api/snapshots/${err.snapshotId}/rollback`);
    expect(rollback.status).toBe(200);
    expect(dns.get('zone-2')!.size).toBe(before);
  });

  test('rate-limit exhaustion maps a failed DNS change to 429 with the snapshot id', () => {
    const limited = new DnsChangeError(new RateLimitExceededError('cred', 1500, 'budget exhausted'), 'budget exhausted', {
      snapshotId: 'snap-1',
      auditId: 'audit-1',
      recordResults: [{ op: 'patch', id: 'r1', status: 'not_attempted' }],
    });
    expect(limited.status).toBe(429);
    expect(limited.rateLimited).toBe(true);
    expect(limited.details).toMatchObject({ snapshotId: 'snap-1', retryAfterMs: 1500, notAttempted: 1, partiallyApplied: false });
  });
});

describe('bulk job lifecycle', () => {
  const jobRow = (id: string) => sqlite().query<{ status: string; ok_items: number; skipped_items: number; finished_at: number | null }, [string]>(
    'SELECT status, ok_items, skipped_items, finished_at FROM bulk_jobs WHERE id = ?'
  ).get(id)!;
  const itemRows = (id: string) => sqlite().query<{ status: string; error: string | null }, [string]>(
    'SELECT status, error FROM bulk_job_items WHERE job_id = ? ORDER BY seq'
  ).all(id);

  test('jobs left open by an earlier process are closed as interrupted on start', async () => {
    const { recoverInterruptedBulkJobs } = await import('../services/power-tweaks');
    const db = sqlite();
    const now = Date.now();
    db.run(`INSERT INTO bulk_jobs (id, kind, status, total_items, created_at, started_at) VALUES ('job_dead', 'blueprint_apply', 'running', 2, ?, ?)`, [now, now]);
    db.run(`INSERT INTO bulk_jobs (id, kind, status, total_items, created_at) VALUES ('job_never', 'blueprint_apply', 'queued', 1, ?)`, [now]);
    db.run(`INSERT INTO bulk_jobs (id, kind, status, total_items, ok_items, created_at, finished_at) VALUES ('job_done', 'blueprint_apply', 'completed', 1, 1, ?, ?)`, [now, now]);
    const item = `INSERT INTO bulk_job_items (id, job_id, seq, cf_zone_id, zone_name, target, status, updated_at) VALUES (?, ?, ?, 'zone-1', 'alpha.com', ?, ?, ?)`;
    db.run(item, ['it_1', 'job_dead', 0, 'http3', 'ok', now]);
    db.run(item, ['it_2', 'job_dead', 1, 'early_hints', 'pending', now]);
    db.run(item, ['it_3', 'job_never', 0, 'http3', 'pending', now]);
    db.run(item, ['it_4', 'job_done', 0, 'http3', 'ok', now]);

    expect(recoverInterruptedBulkJobs()).toBe(2);
    expect(jobRow('job_dead')).toMatchObject({ status: 'interrupted', ok_items: 1, skipped_items: 1 });
    expect(jobRow('job_dead').finished_at).not.toBeNull();
    expect(itemRows('job_dead').map((i) => i.status)).toEqual(['ok', 'skipped']);
    expect(itemRows('job_dead')[1]!.error).toContain('restarted');
    expect(jobRow('job_never')).toMatchObject({ status: 'interrupted', ok_items: 0, skipped_items: 1 });
    expect(jobRow('job_done')).toMatchObject({ status: 'completed', ok_items: 1 });
    // Nothing left to close the second time.
    expect(recoverInterruptedBulkJobs()).toBe(0);

    const seen = await owner.get('/api/bulk-jobs/job_dead');
    expect(seen.status).toBe(200);
    expect(seen.body.job.status).toBe('interrupted');
    db.run(`DELETE FROM bulk_jobs WHERE id IN ('job_dead', 'job_never', 'job_done')`);
  });

  test('a job started while the server is shutting down writes nothing and ends as interrupted', async () => {
    const { drainBulkJobs, resetBulkJobDrain } = await import('../services/power-tweaks');
    const list = await owner.get('/api/blueprints');
    const blueprintId = list.body.blueprints.find((b: any) => b.name === 'Free Plan Speed & De-bloat').id;
    let writes = 0;
    cfIntercept = (_path, method) => {
      if (method !== 'GET') writes += 1;
      return null;
    };
    await drainBulkJobs(0);
    try {
      const res = await owner.post(`/api/blueprints/${blueprintId}/apply?wait=true`, { zoneIds: ['zone-1', 'zone-3'] });
      expect(res.status).toBe(200);
      expect(res.body.job.status).toBe('interrupted');
      expect(res.body.job.okItems).toBe(0);
      expect(res.body.job.skippedItems).toBe(res.body.job.totalItems);
      expect(res.body.items.every((i: any) => i.status === 'skipped' && i.error.includes('shutting down'))).toBe(true);
      expect(writes).toBe(0);
    } finally {
      resetBulkJobDrain();
      cfIntercept = null;
    }
  });
});

describe('search index bookkeeping', () => {
  test('after every DNS write above, each cached record owns exactly one search row', () => {
    const db = sqlite();
    const cached = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM cf_dns_records_cache').get()!.n;
    const indexed = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM cf_assets_fts WHERE asset_type = 'dns'`).get()!.n;
    const paired = db.query<{ n: number }, []>(
      `SELECT COUNT(*) AS n FROM cf_dns_records_cache c JOIN cf_assets_fts f ON f.rowid = c.fts_rowid
       WHERE f.asset_type = 'dns' AND f.asset_id = c.cf_record_id AND f.cf_zone_id = c.cf_zone_id AND f.title = c.name`
    ).get()!.n;
    expect(cached).toBeGreaterThan(0);
    expect(indexed).toBe(cached);
    expect(paired).toBe(cached);
  });
});
