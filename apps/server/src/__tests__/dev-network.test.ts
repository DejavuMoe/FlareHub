import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------------------
// Isolated environment. Bun shares one module registry across test files, so when another
// suite ran first `config` / `db` are already loaded (and its database closed): point the
// config at a fresh directory and re-open the database handle explicitly.
// ---------------------------------------------------------------------------------------
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-devnet-'));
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

const { createApp } = await import('../app');
const { setCloudflareFetch } = await import('../cloudflare/client');
const { cfRateLimiter } = await import('../cloudflare/rate-limiter');
const { BUILTIN_ROLE_IDS } = await import('@flarehub/shared');
const { setDevPlatformFetch, redactBinding } = await import('../services/dev-platform');
const { assertReadOnlySql, KV_PREVIEW_LIMIT_BYTES } = await import('../services/storage');
const { validateIngress, redactUrlCredentials } = await import('../services/network');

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
    return { status: res.status, body: json, text };
  }

  get = (path: string) => this.request('GET', path);
  post = (path: string, body?: unknown) => this.request('POST', path, body ?? {});
  put = (path: string, body: unknown) => this.request('PUT', path, body);
  del = (path: string) => this.request('DELETE', path);
}

// ---------------------------------------------------------------------------------------
// Stateful fake Cloudflare API
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-devnet-token-1234567890';
const TUNNEL_SECRET = 'tunnel-secret-AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';
const WORKER_SECRET = 'worker-secret-value-should-never-leak';
const PAGES_SECRET = 'pages-secret-value-should-never-leak';

const ZONES = [
  { id: 'zone-1', name: 'alpha.com', account: { id: 'acc-A', name: 'Account A' } },
  { id: 'zone-3', name: 'gamma.org', account: { id: 'acc-B', name: 'Account B' } },
];

interface CfCall {
  method: string;
  path: string;
  body: any;
  contentType: string | null;
  query: URLSearchParams;
}
const calls: CfCall[] = [];
let idSeq = 100;

const kv = new Map<string, Map<string, Uint8Array>>([
  [
    'ns-1',
    new Map<string, Uint8Array>([
      ['greeting', new TextEncoder().encode('hello world')],
      ['dir/a b', new TextEncoder().encode('nested key')],
      ['big', new TextEncoder().encode('x'.repeat(100 * 1024))],
      ['binary', new Uint8Array([0xff, 0xfe, 0x00, 0x81, 0x92])],
    ]),
  ],
]);
let tunnelConfig: Record<string, unknown> = {
  ingress: [{ hostname: 'app.alpha.com', service: 'http://localhost:8080' }, { service: 'http_status:404' }],
  'warp-routing': { enabled: false },
};
let tunnelVersion = 3;
const emailRules = new Map<string, Map<string, Record<string, unknown>>>([
  [
    'zone-1',
    new Map([
      [
        'rule-1',
        {
          id: 'rule-1',
          tag: 'rule-1',
          name: 'Support',
          enabled: true,
          priority: 0,
          matchers: [{ type: 'literal', field: 'to', value: 'support@alpha.com' }],
          actions: [{ type: 'forward', value: ['ops@example.net'] }],
        },
      ],
    ]),
  ],
  ['zone-3', new Map()],
]);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
function ok(result: unknown, extra: Record<string, unknown> = {}) {
  return json({ success: true, errors: [], messages: [], result, ...extra });
}
function fail(status: number, code: number, message: string) {
  return json({ success: false, errors: [{ code, message }], messages: [], result: null }, status);
}
const single = (r: unknown) => ok(r, { result_info: { page: 1, per_page: 100, total_pages: 1 } });

async function fakeCloudflare(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const path = url.pathname.replace(/^\/client\/v4/, '');
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  let body: any;
  if (init?.body instanceof FormData) body = Object.fromEntries(init.body.entries());
  else if (typeof init?.body === 'string') {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body;
    }
  }
  calls.push({ method, path, body, contentType: headers.get('content-type'), query: url.searchParams });
  if (headers.get('authorization') !== `Bearer ${TOKEN}`) return fail(401, 1000, 'Invalid API Token');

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
        plan: { legacy_id: 'free', name: 'Free plan' },
        account: z.account,
      }))
    );
  }

  // ---- zone level
  const zm = /^\/zones\/([^/]+)(\/.*)$/.exec(path);
  if (zm) {
    const [, zoneId, sub] = zm as unknown as [string, string, string];
    if (sub === '/workers/routes') {
      return ok([{ id: 'route-1', pattern: 'alpha.com/api/*', script: 'api-worker' }]);
    }
    const rules = emailRules.get(zoneId);
    if (!rules) return fail(404, 1001, 'Invalid zone identifier');
    if (sub === '/email/routing') {
      return ok({ id: zoneId, tag: zoneId, name: 'alpha.com', enabled: true, status: 'ready', skip_wizard: true });
    }
    if (sub === '/email/routing/rules') {
      if (method === 'GET') return single([...rules.values()]);
      if (method === 'POST') {
        const id = `rule-${idSeq++}`;
        const rule = { ...body, id, tag: id };
        rules.set(id, rule);
        return ok(rule);
      }
    }
    const rm = /^\/email\/routing\/rules\/([^/]+)$/.exec(sub);
    if (rm) {
      const id = decodeURIComponent(rm[1]!);
      const existing = rules.get(id);
      if (!existing) return fail(404, 2020, 'Rule not found');
      if (method === 'PUT') {
        const rule = { ...body, id, tag: id };
        rules.set(id, rule);
        return ok(rule);
      }
      if (method === 'DELETE') {
        rules.delete(id);
        return ok(existing);
      }
    }
    return fail(404, 7003, `No route for ${method} ${sub}`);
  }

  // ---- account level
  const am = /^\/accounts\/([^/]+)(\/.*)$/.exec(path);
  if (!am) return fail(404, 7003, 'No route');
  const [, accountId, sub] = am as unknown as [string, string, string];
  if (accountId !== 'acc-A' && accountId !== 'acc-B') return fail(403, 9109, 'Unauthorized to access requested resource');

  if (sub === '/workers/scripts') {
    return ok([
      {
        id: 'api-worker',
        etag: 'e1',
        created_on: '2026-01-01T00:00:00Z',
        modified_on: '2026-02-01T00:00:00Z',
        usage_model: 'standard',
        handlers: ['fetch', 'scheduled'],
        compatibility_date: '2026-01-01',
      },
    ]);
  }
  const ws = /^\/workers\/scripts\/([^/]+)\/settings$/.exec(sub);
  if (ws) {
    if (decodeURIComponent(ws[1]!) !== 'api-worker') return fail(404, 10007, 'Worker not found');
    return ok({
      bindings: [
        { name: 'API_BASE', type: 'plain_text', text: 'https://api.example.net' },
        { name: 'FEATURES', type: 'json', json: { beta: true } },
        { name: 'API_TOKEN', type: 'secret_text', text: WORKER_SECRET },
        { name: 'SIGNING_KEY', type: 'secret_key', algorithm: { name: 'HMAC' }, key_base64: WORKER_SECRET, usages: ['sign'] },
        { name: 'CACHE', type: 'kv_namespace', namespace_id: 'ns-1' },
        { name: 'DB', type: 'd1', id: 'db-1' },
      ],
      compatibility_date: '2026-01-01',
      compatibility_flags: ['nodejs_compat'],
      usage_model: 'standard',
      logpush: false,
    });
  }
  if (sub === '/pages/projects') {
    return ok(
      [
        {
          id: 'proj-1',
          name: 'site',
          subdomain: 'site.pages.dev',
          domains: ['site.pages.dev', 'www.alpha.com'],
          production_branch: 'main',
          created_on: '2026-01-01T00:00:00Z',
          source: { type: 'github', config: { owner: 'acme', repo_name: 'site', production_branch: 'main' } },
          deployment_configs: {
            production: {
              env_vars: {
                NODE_VERSION: { type: 'plain_text', value: '22' },
                STRIPE_KEY: { type: 'secret_text', value: PAGES_SECRET },
              },
            },
          },
          latest_deployment: { id: 'dep-1', environment: 'production', url: 'https://abc.site.pages.dev' },
        },
      ],
      { result_info: { page: 1, per_page: 25, count: 1, total_count: 1 } }
    );
  }
  if (sub === '/pages/projects/site/deployments') {
    return ok(
      [
        {
          id: 'dep-1',
          short_id: 'abc',
          environment: 'production',
          url: 'https://abc.site.pages.dev',
          created_on: '2026-02-01T00:00:00Z',
          latest_stage: { name: 'deploy', status: 'success', ended_on: '2026-02-01T00:01:00Z' },
          deployment_trigger: { type: 'github:push', metadata: { branch: 'main', commit_hash: 'deadbeef', commit_message: 'ship' } },
          env_vars: { STRIPE_KEY: { type: 'secret_text', value: PAGES_SECRET } },
        },
      ],
      { result_info: { page: 1, per_page: 25, count: 1, total_count: 1 } }
    );
  }

  // KV
  if (sub === '/storage/kv/namespaces') return single([{ id: 'ns-1', title: 'CACHE', supports_url_encoding: true }]);
  const kk = /^\/storage\/kv\/namespaces\/([^/]+)\/keys$/.exec(sub);
  if (kk) {
    const ns = kv.get(decodeURIComponent(kk[1]!));
    if (!ns) return fail(404, 10013, 'namespace not found');
    const prefix = url.searchParams.get('prefix') ?? '';
    const names = [...ns.keys()].filter((k) => k.startsWith(prefix)).sort();
    const cursor = url.searchParams.get('cursor');
    const start = cursor ? Number(cursor) : 0;
    const page = names.slice(start, start + 2);
    const nextCursor = start + 2 < names.length ? String(start + 2) : '';
    return ok(
      page.map((name) => ({ name, expiration: null, metadata: name === 'greeting' ? { lang: 'en' } : undefined })),
      { result_info: { count: page.length, cursor: nextCursor } }
    );
  }
  const kvv = /^\/storage\/kv\/namespaces\/([^/]+)\/values\/([^/]+)$/.exec(sub);
  if (kvv) {
    const ns = kv.get(decodeURIComponent(kvv[1]!));
    const key = decodeURIComponent(kvv[2]!);
    if (!ns) return fail(404, 10013, 'namespace not found');
    if (method === 'GET') {
      const v = ns.get(key);
      if (!v) return fail(404, 10009, 'key not found');
      return new Response(Buffer.from(v), { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(v.byteLength) } });
    }
    if (method === 'PUT') {
      const value = typeof body === 'object' && body ? String(body.value) : String(init?.body ?? '');
      ns.set(key, new TextEncoder().encode(value));
      return ok(null);
    }
    if (method === 'DELETE') {
      ns.delete(key);
      return ok(null);
    }
  }

  // D1
  if (sub === '/d1/database') {
    return ok([{ uuid: 'db-1', name: 'main-db', version: 'production', created_at: '2026-01-01T00:00:00Z', file_size: 12288, num_tables: 2 }], {
      result_info: { page: 1, per_page: 100, count: 1, total_count: 1 },
    });
  }
  const d1q = /^\/d1\/database\/([^/]+)\/query$/.exec(sub);
  if (d1q && method === 'POST') {
    const sql = String(body?.sql ?? '');
    if (sql.includes('sqlite_master')) {
      return ok([
        {
          success: true,
          meta: { duration: 0.1, rows_read: 3 },
          results: [
            { name: '_cf_KV', type: 'table', sql: 'CREATE TABLE _cf_KV (key TEXT)' },
            { name: 'posts', type: 'table', sql: 'CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)' },
            { name: 'users', type: 'table', sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)' },
          ],
        },
      ]);
    }
    return ok([
      {
        success: true,
        meta: { duration: 0.2, rows_read: 2, rows_written: 0 },
        results: [
          { id: 1, email: 'a@example.com' },
          { id: 2, email: 'b@example.com' },
        ],
      },
    ]);
  }

  // R2
  if (sub === '/r2/buckets') {
    return ok(
      { buckets: [{ name: 'assets', creation_date: '2026-01-01T00:00:00Z', location: 'WNAM', storage_class: 'Standard' }] },
      { result_info: { cursor: '', per_page: 100 } }
    );
  }
  if (sub === '/r2/buckets/assets/domains/custom') {
    return ok({
      domains: [
        { domain: 'cdn.alpha.com', enabled: true, status: { ownership: 'active', ssl: 'active' }, minTLS: '1.2', zoneId: 'zone-1', zoneName: 'alpha.com' },
      ],
    });
  }

  // Tunnels
  if (sub === '/cfd_tunnel') {
    return single([
      {
        id: 'tun-1',
        account_tag: accountId,
        name: 'home-lab',
        status: 'healthy',
        tun_type: 'cfd_tunnel',
        remote_config: true,
        created_at: '2026-01-01T00:00:00Z',
        deleted_at: null,
        conns_active_at: '2026-02-01T00:00:00Z',
        credentials_file: { AccountTag: accountId, TunnelID: 'tun-1', TunnelSecret: TUNNEL_SECRET },
        token: TUNNEL_SECRET,
        tunnel_secret: TUNNEL_SECRET,
        metadata: { secret: TUNNEL_SECRET },
        connections: [
          { id: 'conn-1', colo_name: 'SJC', client_id: 'cli-1', client_version: '2026.1.0', origin_ip: '198.51.100.5', opened_at: '2026-02-01T00:00:00Z', is_pending_reconnect: false },
        ],
      },
    ]);
  }
  const tc = /^\/cfd_tunnel\/([^/]+)\/configurations$/.exec(sub);
  if (tc) {
    if (decodeURIComponent(tc[1]!) !== 'tun-1') return fail(404, 1003, 'Tunnel not found');
    if (method === 'PUT') {
      tunnelConfig = body.config;
      tunnelVersion++;
    }
    return ok({ tunnel_id: 'tun-1', version: tunnelVersion, config: tunnelConfig, source: 'cloudflare', created_at: '2026-02-01T00:00:00Z' });
  }

  // Email Routing addresses
  if (sub === '/email/routing/addresses') {
    return single([{ id: 'addr-1', tag: 'addr-1', email: 'ops@example.net', verified: '2026-01-02T00:00:00Z', created: '2026-01-01T00:00:00Z' }]);
  }

  return fail(404, 7003, `No route for ${method} ${sub}`);
}

setCloudflareFetch(fakeCloudflare);
setDevPlatformFetch(fakeCloudflare);

const owner = new Client();
const viewer = new Client();
const accountOperator = new Client();
const zoneOperator = new Client();

const callsSince = (mark: number) => calls.slice(mark);

function auditRows(action: string) {
  return dbModule.sqlite
    .query<{ action: string; status: string; summary: string; target_scope: string }, [string]>(
      `SELECT action, status, summary, target_scope FROM audit_logs WHERE action = ? ORDER BY created_at`
    )
    .all(action);
}

afterAll(() => {
  setCloudflareFetch();
  setDevPlatformFetch();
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
describe('dev/network setup', () => {
  test('bootstraps owner, connects a credential and creates scoped users', async () => {
    const boot = await owner.post('/api/auth/bootstrap', { email: 'dn-owner@example.com', password: 'owner-password-123' });
    expect(boot.status).toBe(201);
    const cred = await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN });
    expect(cred.status).toBe(201);
    expect(cred.body.sync).toMatchObject({ accounts: 2, zones: 2 });

    const users: Array<[string, string, Record<string, unknown>]> = [
      ['dn-viewer@example.com', 'viewer-password-1', { roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global' }],
      ['dn-accop@example.com', 'accop-password-1', { roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'account', scopeId: 'acc-A' }],
      ['dn-zoneop@example.com', 'zoneop-password-1', { roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'zone', scopeId: 'zone-1' }],
    ];
    for (const [email, password, binding] of users) {
      const res = await owner.post('/api/rbac/users', { email, password, bindings: [binding] });
      expect(res.status).toBe(201);
    }
    expect((await viewer.post('/api/auth/login', { email: 'dn-viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
    expect((await accountOperator.post('/api/auth/login', { email: 'dn-accop@example.com', password: 'accop-password-1' })).status).toBe(200);
    expect((await zoneOperator.post('/api/auth/login', { email: 'dn-zoneop@example.com', password: 'zoneop-password-1' })).status).toBe(200);
  });

  test('routes require a session', async () => {
    const anon = new Client();
    expect((await anon.get('/api/accounts/acc-A/workers')).status).toBe(401);
    expect((await anon.get('/api/accounts/acc-A/tunnels')).status).toBe(401);
    expect((await anon.get('/api/zones/zone-1/email-routing')).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------------------
describe('workers', () => {
  test('lists worker scripts for an account', async () => {
    const res = await viewer.get('/api/accounts/acc-A/workers');
    expect(res.status).toBe(200);
    expect(res.body.scripts).toHaveLength(1);
    expect(res.body.scripts[0]).toMatchObject({ id: 'api-worker', handlers: ['fetch', 'scheduled'], usageModel: 'standard' });
  });

  test('worker settings expose vars and binding names but never secret values', async () => {
    const res = await viewer.get('/api/accounts/acc-A/workers/api-worker/settings');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(WORKER_SECRET);
    expect(res.body.vars).toEqual([
      { name: 'API_BASE', type: 'plain_text', value: 'https://api.example.net' },
      { name: 'FEATURES', type: 'json', value: { beta: true } },
    ]);
    expect(res.body.secrets).toEqual([
      { name: 'API_TOKEN', type: 'secret_text' },
      { name: 'SIGNING_KEY', type: 'secret_key' },
    ]);
    const byName = Object.fromEntries(res.body.bindings.map((b: any) => [b.name, b]));
    expect(byName.API_TOKEN).toEqual({ name: 'API_TOKEN', type: 'secret_text', redacted: true });
    expect(byName.CACHE).toMatchObject({ type: 'kv_namespace', namespace_id: 'ns-1' });
    expect(byName.DB).toMatchObject({ type: 'd1', id: 'db-1' });
    expect(res.body.compatibilityFlags).toEqual(['nodejs_compat']);
  });

  test('redactBinding drops secret-looking fields on non-secret bindings', () => {
    expect(redactBinding({ name: 'X', type: 'service', service: 'svc', api_token: 'leak' })).toEqual({
      name: 'X',
      type: 'service',
      service: 'svc',
    });
  });

  test('unknown worker surfaces a sanitized Cloudflare error', async () => {
    const res = await viewer.get('/api/accounts/acc-A/workers/missing/settings');
    expect(res.status).toBe(502);
    expect(res.body.cfStatus).toBe(404);
  });

  test('zone worker routes are zone scoped', async () => {
    const res = await zoneOperator.get('/api/zones/zone-1/workers/routes');
    expect(res.status).toBe(200);
    expect(res.body.routes).toEqual([{ id: 'route-1', pattern: 'alpha.com/api/*', script: 'api-worker' }]);
    expect((await zoneOperator.get('/api/zones/zone-3/workers/routes')).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------
describe('pages', () => {
  test('lists projects with env var names and secret values withheld', async () => {
    const res = await viewer.get('/api/accounts/acc-A/pages?perPage=25');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(PAGES_SECRET);
    const [p] = res.body.projects;
    expect(p).toMatchObject({
      name: 'site',
      subdomain: 'site.pages.dev',
      productionBranch: 'main',
      source: { type: 'github', owner: 'acme', repoName: 'site' },
    });
    expect(p.envVars.production).toEqual([
      { name: 'NODE_VERSION', type: 'plain_text', value: '22' },
      { name: 'STRIPE_KEY', type: 'secret_text', redacted: true },
    ]);
    expect(res.body.resultInfo).toMatchObject({ page: 1, totalCount: 1 });
  });

  test('lists deployments for a project', async () => {
    const mark = calls.length;
    const res = await viewer.get('/api/accounts/acc-A/pages/site/deployments?page=1&perPage=10');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(PAGES_SECRET);
    expect(res.body.deployments[0]).toMatchObject({
      id: 'dep-1',
      environment: 'production',
      latestStage: { status: 'success' },
      trigger: { branch: 'main', commitHash: 'deadbeef' },
    });
    const call = callsSince(mark).find((c) => c.path.endsWith('/deployments'))!;
    expect(call.query.get('per_page')).toBe('10');
  });
});

// ---------------------------------------------------------------------------------------
// KV
// ---------------------------------------------------------------------------------------
describe('kv', () => {
  test('lists namespaces', async () => {
    const res = await viewer.get('/api/accounts/acc-A/kv');
    expect(res.status).toBe(200);
    expect(res.body.namespaces).toEqual([{ id: 'ns-1', title: 'CACHE', supportsUrlEncoding: true }]);
  });

  test('lists keys with prefix and cursor pagination', async () => {
    const first = await viewer.get('/api/accounts/acc-A/kv/ns-1/keys');
    expect(first.status).toBe(200);
    expect(first.body.keys.map((k: any) => k.name)).toEqual(['big', 'binary']);
    expect(first.body.cursor).toBe('2');
    const second = await viewer.get(`/api/accounts/acc-A/kv/ns-1/keys?cursor=${first.body.cursor}`);
    expect(second.body.keys.map((k: any) => k.name)).toEqual(['dir/a b', 'greeting']);
    expect(second.body.cursor).toBeNull();
    const prefixed = await viewer.get('/api/accounts/acc-A/kv/ns-1/keys?prefix=gr');
    expect(prefixed.body.keys).toEqual([{ name: 'greeting', expiration: null, metadata: { lang: 'en' } }]);
  });

  test('reads a text value, including keys with slashes', async () => {
    const res = await viewer.get('/api/accounts/acc-A/kv/ns-1/values/greeting');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ key: 'greeting', encoding: 'utf8', value: 'hello world', truncated: false, size: 11 });
    const nested = await viewer.get(`/api/accounts/acc-A/kv/ns-1/values/${encodeURIComponent('dir/a b')}`);
    expect(nested.status).toBe(200);
    expect(nested.body).toMatchObject({ key: 'dir/a b', value: 'nested key' });
  });

  test('caps large value previews at 64 KB', async () => {
    const res = await viewer.get('/api/accounts/acc-A/kv/ns-1/values/big');
    expect(res.status).toBe(200);
    expect(res.body.truncated).toBe(true);
    expect(res.body.value.length).toBe(KV_PREVIEW_LIMIT_BYTES);
    expect(res.body.size).toBe(100 * 1024);
  });

  test('binary values are returned as base64 and missing keys answer 404', async () => {
    const res = await viewer.get('/api/accounts/acc-A/kv/ns-1/values/binary');
    expect(res.body.encoding).toBe('base64');
    expect(Buffer.from(res.body.value, 'base64')).toEqual(Buffer.from([0xff, 0xfe, 0x00, 0x81, 0x92]));
    expect((await viewer.get('/api/accounts/acc-A/kv/ns-1/values/nope')).status).toBe(404);
  });

  test('viewer and operator cannot write KV; owner writes and deletes with audit', async () => {
    const mark = calls.length;
    expect((await viewer.put('/api/accounts/acc-A/kv/ns-1/values/new', { value: 'v' })).status).toBe(403);
    expect((await viewer.del('/api/accounts/acc-A/kv/ns-1/values/greeting')).status).toBe(403);
    expect((await accountOperator.put('/api/accounts/acc-A/kv/ns-1/values/new', { value: 'v' })).status).toBe(403);
    expect(callsSince(mark).filter((c) => c.method !== 'GET')).toHaveLength(0);

    const put = await owner.put('/api/accounts/acc-A/kv/ns-1/values/new', { value: 'fresh value', expirationTtl: 120 });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ key: 'new', bytes: 11 });
    const putCall = callsSince(mark).find((c) => c.method === 'PUT')!;
    expect(putCall.contentType).toContain('text/plain');
    expect(putCall.body).toBe('fresh value');
    expect(putCall.query.get('expiration_ttl')).toBe('120');
    expect(new TextDecoder().decode(kv.get('ns-1')!.get('new')!)).toBe('fresh value');

    const withMeta = await owner.put('/api/accounts/acc-A/kv/ns-1/values/meta', { value: 'm', metadata: { a: 1 } });
    expect(withMeta.status).toBe(200);
    const metaCall = callsSince(mark).filter((c) => c.method === 'PUT').at(-1)!;
    expect(metaCall.body).toEqual({ value: 'm', metadata: '{"a":1}' });

    const del = await owner.del('/api/accounts/acc-A/kv/ns-1/values/new');
    expect(del.status).toBe(200);
    expect(kv.get('ns-1')!.has('new')).toBe(false);

    expect(auditRows('kv.put').map((r) => [r.status, r.target_scope])).toEqual([
      ['ok', 'account:acc-A'],
      ['ok', 'account:acc-A'],
    ]);
    expect(auditRows('kv.delete')).toHaveLength(1);
  });

  test('rejects dot-segment keys and short TTLs', async () => {
    const mark = calls.length;
    // Dot segments are collapsed by URL normalization before routing; control characters are refused.
    expect((await owner.put('/api/accounts/acc-A/kv/ns-1/values/%2E%2E', { value: 'x' })).status).toBe(404);
    expect((await owner.put('/api/accounts/acc-A/kv/ns-1/values/a%01b', { value: 'x' })).status).toBe(400);
    expect((await owner.get('/api/accounts/acc-A/kv/ns-1/values/a%0Ab')).status).toBe(400);
    expect(callsSince(mark).filter((c) => c.path.includes('/values/'))).toHaveLength(0);
    expect((await owner.put('/api/accounts/acc-A/kv/ns-1/values/k', { value: 'x', expirationTtl: 5 })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------
// D1
// ---------------------------------------------------------------------------------------
describe('d1', () => {
  test('lists databases', async () => {
    const res = await viewer.get('/api/accounts/acc-A/d1');
    expect(res.status).toBe(200);
    expect(res.body.databases).toEqual([
      { uuid: 'db-1', name: 'main-db', version: 'production', createdAt: '2026-01-01T00:00:00Z', fileSize: 12288, numTables: 2 },
    ]);
  });

  test('lists tables through the fixed sqlite_master query', async () => {
    const mark = calls.length;
    const res = await viewer.get('/api/accounts/acc-A/d1/db-1/tables');
    expect(res.status).toBe(200);
    expect(res.body.tables.map((t: any) => t.name)).toEqual(['posts', 'users']);
    const call = callsSince(mark).find((c) => c.path.endsWith('/query'))!;
    expect(call.method).toBe('POST');
    expect(call.body.sql).toContain('FROM sqlite_master');
  });

  test('runs read-only queries', async () => {
    const res = await viewer.post('/api/accounts/acc-A/d1/db-1/query', { sql: 'SELECT id, email FROM users WHERE id > ?;', params: [0] });
    expect(res.status).toBe(200);
    expect(res.body.columns).toEqual(['id', 'email']);
    expect(res.body.rows).toHaveLength(2);
    expect(res.body.meta).toMatchObject({ rowsRead: 2, rowsWritten: 0 });
    expect(auditRows('d1.query').at(-1)).toMatchObject({ status: 'ok', target_scope: 'account:acc-A' });
  });

  test('blocks mutating and multi-statement SQL before reaching Cloudflare', async () => {
    const blocked = [
      'DROP TABLE users',
      'DELETE FROM users',
      "INSERT INTO users (email) VALUES ('x@example.com')",
      'UPDATE users SET email = NULL',
      'SELECT 1; DROP TABLE users',
      'SELECT * FROM users; DELETE FROM users;',
      'WITH x AS (SELECT 1) DELETE FROM users',
      "REPLACE INTO users VALUES (1, 'a')",
      'PRAGMA user_version = 7',
      'PRAGMA writable_schema',
      "ATTACH DATABASE 'x.db' AS x",
      'CREATE TABLE t (a)',
      'VACUUM',
      'SELECT 1 /* unterminated',
      "SELECT 'unterminated",
      // Quoted identifiers flush against a keyword must not hide it from the word-boundary guard.
      'WITH x AS (SELECT 1) REPLACE INTO"users" VALUES (1)',
      'WITH x AS (SELECT 1) INSERT INTO"users" VALUES (1)',
      'WITH x AS (SELECT 1) REPLACE INTO`users` VALUES (1)',
      'WITH x AS (SELECT 1) REPLACE INTO[users] VALUES (1)',
      "WITH x AS (SELECT 1) REPLACE INTO'users' VALUES (1)",
      'WITH x AS (SELECT 1) DELETE FROM"users"',
      'SELECT 1 FROM"t"UNION SELECT 1;DELETE FROM"users"',
    ];
    const mark = calls.length;
    for (const sql of blocked) {
      const res = await viewer.post('/api/accounts/acc-A/d1/db-1/query', { sql });
      expect({ sql, status: res.status }).toEqual({ sql, status: 400 });
    }
    expect(callsSince(mark).filter((c) => c.path.endsWith('/query'))).toHaveLength(0);
    expect(auditRows('d1.query').filter((r) => r.status === 'denied').length).toBe(blocked.length);
  });

  test('SQL guard keeps keyword boundaries when literals touch keywords', () => {
    for (const sql of [
      'WITH x AS (SELECT 1) REPLACE INTO"users" VALUES (1)',
      'WITH x AS (SELECT 1) INSERT INTO"users" VALUES (1)',
      'WITH x AS (SELECT 1)REPLACE/**/INTO"users" VALUES (1)',
    ]) {
      expect(() => assertReadOnlySql(sql)).toThrow(/data-modifying keyword/);
    }
    expect(() => assertReadOnlySql(`SELECT"id"FROM"users"WHERE"email"='a'`)).not.toThrow();
  });

  test('SQL guard allows read-only forms and keywords inside literals', () => {
    for (const sql of [
      'select * from users',
      '  SELECT 1;  ',
      "SELECT 'DROP TABLE users; --' AS s",
      'SELECT replace(email, \'a\', \'b\') FROM "delete"',
      'WITH recent AS (SELECT * FROM posts) SELECT * FROM recent',
      'EXPLAIN QUERY PLAN SELECT * FROM users',
      "PRAGMA table_info('users')",
      'PRAGMA user_version',
      '-- comment\nSELECT 1',
    ]) {
      expect(() => assertReadOnlySql(sql)).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------------------
// R2
// ---------------------------------------------------------------------------------------
describe('r2', () => {
  test('lists buckets and custom domains', async () => {
    const res = await viewer.get('/api/accounts/acc-A/r2');
    expect(res.status).toBe(200);
    expect(res.body.buckets[0]).toMatchObject({ name: 'assets', location: 'WNAM', storageClass: 'Standard' });
    expect(res.body.cursor).toBeNull();
    const domains = await viewer.get('/api/accounts/acc-A/r2/assets/domains');
    expect(domains.status).toBe(200);
    expect(domains.body.domains).toEqual([
      { domain: 'cdn.alpha.com', enabled: true, ownershipStatus: 'active', sslStatus: 'active', minTls: '1.2', zoneId: 'zone-1', zoneName: 'alpha.com' },
    ]);
  });
});

// ---------------------------------------------------------------------------------------
// Tunnels
// ---------------------------------------------------------------------------------------
describe('tunnels', () => {
  test('lists tunnels without credentials, tokens or secrets', async () => {
    const mark = calls.length;
    const res = await viewer.get('/api/accounts/acc-A/tunnels');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(TUNNEL_SECRET);
    expect(res.text).not.toMatch(/credentials_file|tunnel_secret|"token"/);
    expect(res.body.tunnels[0]).toMatchObject({
      id: 'tun-1',
      name: 'home-lab',
      status: 'healthy',
      createdAt: '2026-01-01T00:00:00Z',
      connections: [{ id: 'conn-1', coloName: 'SJC', clientVersion: '2026.1.0' }],
    });
    expect(callsSince(mark)[0]!.query.get('is_deleted')).toBe('false');
  });

  test('reads tunnel configuration', async () => {
    const res = await viewer.get('/api/accounts/acc-A/tunnels/tun-1/config');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ tunnelId: 'tun-1', version: 3 });
    expect(res.body.config.ingress).toHaveLength(2);
  });

  test('ingress validation requires a trailing catch-all', () => {
    expect(() => validateIngress([{ hostname: 'a.alpha.com', service: 'http://localhost:1' }, { service: 'http_status:404' }])).not.toThrow();
    expect(() => validateIngress([{ hostname: 'a.alpha.com', service: 'http://localhost:1' }])).toThrow();
    expect(() => validateIngress([{ service: 'http_status:404' }, { hostname: 'a.alpha.com', service: 'http://localhost:1' }])).toThrow();
    expect(() => validateIngress([{ hostname: 'a.alpha.com', path: '/x', service: 'http_status:404' }])).toThrow();
    expect(() => validateIngress([{ hostname: 'bad host', service: 'ftp://x' }, { service: 'http_status:404' }])).toThrow();
  });

  test('rejects ingress without catch-all and denies viewers', async () => {
    const mark = calls.length;
    const bad = await owner.put('/api/accounts/acc-A/tunnels/tun-1/config', {
      config: { ingress: [{ hostname: 'app.alpha.com', service: 'http://localhost:8080' }] },
    });
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('invalid_ingress');
    expect(bad.body.issues.join(' ')).toContain('catch-all');

    const denied = await viewer.put('/api/accounts/acc-A/tunnels/tun-1/config', {
      config: { ingress: [{ service: 'http_status:404' }] },
    });
    expect(denied.status).toBe(403);
    expect(callsSince(mark).filter((c) => c.method === 'PUT')).toHaveLength(0);
  });

  test('account operator updates ingress with a pre-write audit entry', async () => {
    const next = {
      config: {
        ingress: [
          { hostname: 'app.alpha.com', service: 'http://localhost:8080' },
          { hostname: 'ssh.alpha.com', service: 'ssh://localhost:22' },
          { service: 'http_status:404' },
        ],
      },
    };
    const res = await accountOperator.put('/api/accounts/acc-A/tunnels/tun-1/config', next);
    expect(res.status).toBe(200);
    expect(res.body.before.version).toBe(3);
    expect(res.body.after.version).toBe(4);
    expect(res.body.after.config.ingress).toHaveLength(3);
    expect(tunnelConfig.ingress).toEqual(next.config.ingress);

    const pre = auditRows('tunnel.config.prewrite');
    expect(pre).toHaveLength(1);
    expect(pre[0]!.summary).toContain('app.alpha.com → http://localhost:8080');
    expect(pre[0]!.summary).not.toContain('ssh.alpha.com');
    const upd = auditRows('tunnel.config.update');
    expect(upd.at(-1)).toMatchObject({ status: 'ok', target_scope: 'account:acc-A' });
    expect(upd.at(-1)!.summary).toContain(res.body.preWriteAuditId);
  });

  test('credentials embedded in ingress service URLs are redacted in responses and audit logs', async () => {
    expect(redactUrlCredentials('https://user:secret@internal.local')).toBe('https://[REDACTED]@internal.local');
    expect(redactUrlCredentials('http_status:404')).toBe('http_status:404');

    const SVC_SECRET = 'svc-Pa55word-xyz';
    const RAW_AT_SECRET = 'raw@at-secret-pw';
    const withCreds = {
      config: {
        ingress: [
          { hostname: 'app.alpha.com', service: `https://svc-user:${SVC_SECRET}@internal.local:8443` },
          { hostname: 'legacy.alpha.com', service: `http://admin:${RAW_AT_SECRET}@legacy.local/path` },
          { service: 'http_status:404' },
        ],
        originRequest: { proxyAddress: `http://proxy:${SVC_SECRET}@proxy.local:3128` },
      },
    };
    const put = await owner.put('/api/accounts/acc-A/tunnels/tun-1/config', withCreds);
    expect(put.status).toBe(200);
    // Cloudflare received the real credentials …
    expect((tunnelConfig.ingress as any[])[0].service).toContain(SVC_SECRET);
    // … but the API response never echoes them.
    expect(put.text).not.toContain(SVC_SECRET);
    expect(put.text).not.toContain('raw@at');
    expect(put.body.after.config.ingress.map((r: any) => r.service)).toEqual([
      'https://[REDACTED]@internal.local:8443',
      'http://[REDACTED]@legacy.local/path',
      'http_status:404',
    ]);
    expect(put.body.after.config.originRequest.proxyAddress).toBe('http://[REDACTED]@proxy.local:3128');

    const read = await viewer.get('/api/accounts/acc-A/tunnels/tun-1/config');
    expect(read.status).toBe(200);
    expect(read.text).not.toContain(SVC_SECRET);
    expect(read.text).not.toContain('raw@at');
    expect(read.body.config.ingress[0].service).toBe('https://[REDACTED]@internal.local:8443');

    // The next write captures the credentialed config in its pre-write audit entry.
    const plain = { config: { ingress: [{ hostname: 'app.alpha.com', service: 'http://localhost:8080' }, { service: 'http_status:404' }] } };
    expect((await owner.put('/api/accounts/acc-A/tunnels/tun-1/config', plain)).status).toBe(200);
    const pre = auditRows('tunnel.config.prewrite').at(-1)!;
    expect(pre.summary).toContain('app.alpha.com → https://[REDACTED]@internal.local:8443');
    const allSummaries = dbModule.sqlite
      .query<{ summary: string }, []>(`SELECT summary FROM audit_logs WHERE action LIKE 'tunnel.%'`)
      .all()
      .map((r) => r.summary)
      .join(' | ');
    expect(allSummaries).toContain('[REDACTED]@');
    expect(allSummaries).not.toContain(SVC_SECRET);
    expect(allSummaries).not.toContain('raw@at');

    // Writing back a redacted config would replace the real credentials with the marker.
    const mark = calls.length;
    const echoed = await owner.put('/api/accounts/acc-A/tunnels/tun-1/config', {
      config: { ingress: [{ hostname: 'app.alpha.com', service: 'https://[REDACTED]@internal.local:8443' }, { service: 'http_status:404' }] },
    });
    expect(echoed.status).toBe(422);
    expect(echoed.body.issues.join(' ')).toContain('redacted');
    expect(callsSince(mark).filter((c) => c.method === 'PUT')).toHaveLength(0);

    // The marker is rejected anywhere in the config, not only in ingress services.
    const nested = await owner.put('/api/accounts/acc-A/tunnels/tun-1/config', {
      config: {
        ingress: [{ hostname: 'app.alpha.com', service: 'http://localhost:8080' }, { service: 'http_status:404' }],
        originRequest: { proxyAddress: 'http://[REDACTED]@proxy.local:3128' },
        'warp-routing': { enabled: true, note: '[REDACTED]' },
      },
    });
    expect(nested.status).toBe(422);
    expect(nested.body.issues).toEqual([
      expect.stringContaining('config.originRequest.proxyAddress'),
      expect.stringContaining('config.warp-routing.note'),
    ]);
    expect(callsSince(mark).filter((c) => c.method === 'PUT')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------
// Email Routing
// ---------------------------------------------------------------------------------------
describe('email routing', () => {
  test('reads settings and rules for a zone', async () => {
    const res = await zoneOperator.get('/api/zones/zone-1/email-routing');
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({ enabled: true, status: 'ready' });
    expect(res.body.rules[0]).toMatchObject({
      id: 'rule-1',
      matchers: [{ type: 'literal', field: 'to', value: 'support@alpha.com' }],
      actions: [{ type: 'forward', value: ['ops@example.net'] }],
    });
  });

  test('rule CRUD is audited and zone scoped', async () => {
    const input = {
      name: 'Sales',
      matchers: [{ type: 'literal', field: 'to', value: 'sales@alpha.com' }],
      actions: [{ type: 'forward', value: ['sales@example.net'] }],
    };
    const created = await zoneOperator.post('/api/zones/zone-1/email-routing/rules', input);
    expect(created.status).toBe(201);
    const id = created.body.rule.id;
    expect(created.body.rule).toMatchObject({ name: 'Sales', enabled: true });

    const updated = await zoneOperator.put(`/api/zones/zone-1/email-routing/rules/${id}`, {
      ...input,
      enabled: false,
      actions: [{ type: 'drop' }],
    });
    expect(updated.status).toBe(200);
    expect(updated.body.rule).toMatchObject({ enabled: false, actions: [{ type: 'drop', value: [] }] });

    const deleted = await zoneOperator.del(`/api/zones/zone-1/email-routing/rules/${id}`);
    expect(deleted.status).toBe(200);
    expect(emailRules.get('zone-1')!.has(id)).toBe(false);

    for (const action of ['email_routing.rule.create', 'email_routing.rule.update', 'email_routing.rule.delete']) {
      expect(auditRows(action)).toEqual([expect.objectContaining({ status: 'ok', target_scope: 'zone:zone-1' })]);
    }

    // Zone 3 is outside the operator's scope: not even visible.
    expect((await zoneOperator.get('/api/zones/zone-3/email-routing')).status).toBe(404);
    expect((await zoneOperator.post('/api/zones/zone-3/email-routing/rules', input)).status).toBe(404);
  });

  test('viewer cannot change rules and invalid rules are rejected', async () => {
    const mark = calls.length;
    const input = { matchers: [{ type: 'literal', field: 'to', value: 'x@alpha.com' }], actions: [{ type: 'drop' }] };
    expect((await viewer.post('/api/zones/zone-1/email-routing/rules', input)).status).toBe(403);
    expect((await viewer.del('/api/zones/zone-1/email-routing/rules/rule-1')).status).toBe(403);
    expect(
      (await owner.post('/api/zones/zone-1/email-routing/rules', { matchers: [], actions: [{ type: 'drop' }] })).status
    ).toBe(400);
    expect(
      (await owner.post('/api/zones/zone-1/email-routing/rules', {
        matchers: [{ type: 'literal', field: 'to', value: 'not-an-email' }],
        actions: [{ type: 'drop' }],
      })).status
    ).toBe(400);
    expect(callsSince(mark).filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  test('lists destination addresses for an account', async () => {
    const res = await viewer.get('/api/accounts/acc-A/email-routing/addresses');
    expect(res.status).toBe(200);
    expect(res.body.addresses).toEqual([
      { id: 'addr-1', email: 'ops@example.net', verified: '2026-01-02T00:00:00Z', created: '2026-01-01T00:00:00Z', modified: null },
    ]);
  });
});

// ---------------------------------------------------------------------------------------
// RBAC scoping
// ---------------------------------------------------------------------------------------
describe('account scoping', () => {
  test('account-scoped operator sees only its own account', async () => {
    expect((await accountOperator.get('/api/accounts/acc-A/workers')).status).toBe(200);
    for (const path of ['workers', 'kv', 'd1', 'r2', 'tunnels', 'pages', 'email-routing/addresses']) {
      expect({ path, status: (await accountOperator.get(`/api/accounts/acc-B/${path}`)).status }).toEqual({ path, status: 404 });
    }
    expect((await accountOperator.put('/api/accounts/acc-B/tunnels/tun-1/config', { config: { ingress: [{ service: 'http_status:404' }] } })).status).toBe(404);
  });

  test('zone-scoped users cannot reach account-level resources', async () => {
    for (const path of ['workers', 'kv', 'd1', 'r2', 'tunnels']) {
      expect({ path, status: (await zoneOperator.get(`/api/accounts/acc-A/${path}`)).status }).toEqual({ path, status: 404 });
    }
  });

  test('unknown accounts answer 404 without calling Cloudflare', async () => {
    const mark = calls.length;
    expect((await owner.get('/api/accounts/acc-unknown/workers')).status).toBe(404);
    expect(callsSince(mark)).toHaveLength(0);
  });

  test('global viewer reads every account', async () => {
    expect((await viewer.get('/api/accounts/acc-B/tunnels')).status).toBe(200);
  });
});
