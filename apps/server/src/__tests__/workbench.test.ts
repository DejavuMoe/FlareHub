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
const { cfRateLimiter } = await import('../cloudflare/rate-limiter');
const { BUILTIN_ROLE_IDS } = await import('@flarehub/shared');
const { parseBind, diffImport, exportBind } = await import('../services/dns');
const { jsonDiff, captureSnapshot, getSnapshot } = await import('../services/snapshots');
const { usesRegex, validateRuleset } = await import('../services/rulesets');
const { POWER_TWEAKS, resolveTarget } = await import('../services/power-tweaks');
const { setOpenApiFetch } = await import('../services/openapi-engine');
const { riskLevelFor } = await import('../services/openapi-index');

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
    rmSync(dataDir, { recursive: true, force: true });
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

  test('workbench tables exist and built-in blueprints are seeded', () => {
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
      'openapi_meta',
      'openapi_operations',
      'openapi_operations_fts',
    ]) {
      expect(tables).toContain(t);
    }
    const free = sqlite()
      .query<{ tweaks_json: string }, []>(`SELECT tweaks_json FROM blueprints WHERE name = 'Free Plan Speed & De-bloat'`)
      .get();
    const items = JSON.parse(free!.tweaks_json) as Array<{ target: string; value: unknown }>;
    expect(items).toContainEqual({ target: 'enable_js', value: false });
    expect(items).toContainEqual({ target: 'http3', value: 'on' });
    expect(items).toContainEqual({ target: 'early_hints', value: 'on' });
    expect(items).toContainEqual({ target: 'ech', value: 'on' });
    expect(sqlite().query(`SELECT 1 FROM blueprints WHERE name = 'Strict Security Baseline'`).get()).toBeTruthy();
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
    expect((await owner.put('/api/zones/zone-1/rulesets/http_request_origin', { rules: [1, 2, 3, 4].map((i) => rule(i)) })).status).toBe(422);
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
    expect(resolveTarget('setting:china_network')!.plans.pro).toBe('enterprise_required');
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
});

// ---------------------------------------------------------------------------------------
// Blueprints & bulk jobs
// ---------------------------------------------------------------------------------------
describe('Blueprints', () => {
  let freeSpeedId = '';

  test('lists built-in blueprints first', async () => {
    const res = await viewer.get('/api/blueprints');
    expect(res.status).toBe(200);
    const names = res.body.blueprints.map((b: any) => b.name);
    expect(names.slice(0, 2).sort()).toEqual(['Free Plan Speed & De-bloat', 'Strict Security Baseline']);
    freeSpeedId = res.body.blueprints.find((b: any) => b.name === 'Free Plan Speed & De-bloat').id;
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

  test('custom blueprints: validation, create, delete; built-ins are protected', async () => {
    const bad = await owner.post('/api/blueprints', { name: 'Bad', items: [{ target: 'nope', value: 'on' }] });
    expect(bad.status).toBe(400);
    const created = await owner.post('/api/blueprints', {
      name: 'HTTPS only',
      items: [{ target: 'setting:always_use_https', value: 'on' }],
    });
    expect(created.status).toBe(201);
    expect((await viewer.post('/api/blueprints', { name: 'X', items: [{ target: 'http3', value: 'on' }] })).status).toBe(403);
    expect((await owner.del(`/api/blueprints/${freeSpeedId}`)).status).toBe(409);
    expect((await owner.del(`/api/blueprints/${created.body.blueprint.id}`)).status).toBe(200);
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
    expect(op.body.operation.parameters).toEqual([{ name: 'zone_id', in: 'path', required: true }]);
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
    expect(read.body.curl).toContain('$CLOUDFLARE_API_TOKEN');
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
    const audit = sqlite()
      .query<{ summary: string }, []>(`SELECT summary FROM audit_logs WHERE action = 'openapi.execute' AND status = 'ok' ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .get()!;
    expect(audit.summary).toContain('PATCH /zones/zone-2/settings/brotli');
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
