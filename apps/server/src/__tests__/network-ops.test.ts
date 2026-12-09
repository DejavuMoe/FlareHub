import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------------------
// Isolated environment (same pattern as dev-network.test.ts): fresh data dir, re-opened DB.
// ---------------------------------------------------------------------------------------
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-netops-'));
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
const { setDevPlatformFetch } = await import('../services/dev-platform');
const { isCidr, restoreWithheld } = await import('../services/network');

cfRateLimiter.reset();
const app = createApp();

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
    return { status: res.status, body: json, text, headers: res.headers };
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
const TOKEN = 'cf-netops-token-1234567890';
const TUNNEL_TOKEN = 'eyJhIjoiYWNjLUEiLCJ0IjoidHVuLTEiLCJzIjoiU0VDUkVUIn0-connector-token';
const TUNNEL_SECRET = 'tunnel-secret-AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=';
const SVC_SECRET = 'svc-Pa55word-xyz';
const CONNECTOR_A = '11111111-1111-4111-8111-111111111111';
const CONNECTOR_B = '22222222-2222-4222-8222-222222222222';
const VNET_ID = '33333333-3333-4333-8333-333333333333';

const ZONES = [
  { id: 'zone-1', name: 'alpha.com', account: { id: 'acc-A', name: 'Account A' } },
  { id: 'zone-2', name: 'beta.net', account: { id: 'acc-A', name: 'Account A' } },
  { id: 'zone-3', name: 'gamma.org', account: { id: 'acc-B', name: 'Account B' } },
];

interface CfCall {
  method: string;
  path: string;
  body: any;
  query: URLSearchParams;
}
const calls: CfCall[] = [];
let idSeq = 100;

interface FakeTunnel {
  id: string;
  name: string;
  status: string;
  deleted_at: string | null;
  config_src: string;
  connectors: Array<{ id: string; version: string; arch: string; run_at: string; conns: Array<Record<string, unknown>> }>;
  config: Record<string, unknown> | null;
  version: number;
}
const tunnels = new Map<string, FakeTunnel>([
  [
    'tun-1',
    {
      id: 'tun-1',
      name: 'home-lab',
      status: 'healthy',
      deleted_at: null,
      config_src: 'cloudflare',
      connectors: [
        {
          id: CONNECTOR_A,
          version: '2026.1.0',
          arch: 'linux_amd64',
          run_at: '2026-02-01T00:00:00Z',
          conns: [
            { id: 'c-1', client_id: CONNECTOR_A, client_version: '2026.1.0', colo_name: 'SJC', origin_ip: '198.51.100.5', opened_at: '2026-02-01T00:00:00Z' },
            { id: 'c-2', client_id: CONNECTOR_A, client_version: '2026.1.0', colo_name: 'LAX', origin_ip: '198.51.100.5', opened_at: '2026-02-01T00:00:01Z' },
          ],
        },
        {
          id: CONNECTOR_B,
          version: '2025.9.0',
          arch: 'linux_arm64',
          run_at: '2026-01-15T00:00:00Z',
          conns: [{ id: 'c-3', client_id: CONNECTOR_B, client_version: '2025.9.0', colo_name: 'FRA', origin_ip: '203.0.113.9', opened_at: '2026-01-15T00:00:00Z' }],
        },
      ],
      config: {
        ingress: [
          { hostname: 'app.alpha.com', service: 'http://localhost:8080' },
          { hostname: 'secure.alpha.com', service: `https://svc:${SVC_SECRET}@internal.local:8443`, originRequest: { noTLSVerify: true } },
          { service: 'http_status:404' },
        ],
        'warp-routing': { enabled: false },
      },
      version: 7,
    },
  ],
  [
    'tun-old',
    { id: 'tun-old', name: 'retired', status: 'inactive', deleted_at: '2026-01-05T00:00:00Z', config_src: 'local', connectors: [], config: null, version: 0 },
  ],
]);

function tunnelJson(t: FakeTunnel) {
  return {
    id: t.id,
    account_tag: 'acc-A',
    name: t.name,
    status: t.status,
    tun_type: 'cfd_tunnel',
    config_src: t.config_src,
    remote_config: t.config_src === 'cloudflare',
    created_at: '2026-01-01T00:00:00Z',
    deleted_at: t.deleted_at,
    conns_active_at: t.connectors.length ? '2026-02-01T00:00:00Z' : null,
    // Secrets Cloudflare may attach: must never reach FlareHub clients.
    credentials_file: { AccountTag: 'acc-A', TunnelID: t.id, TunnelSecret: TUNNEL_SECRET },
    token: TUNNEL_TOKEN,
    tunnel_secret: TUNNEL_SECRET,
    connections: t.connectors.flatMap((c) => c.conns),
  };
}

const dnsRecords = new Map<string, Map<string, Record<string, any>>>([
  [
    'zone-1',
    new Map<string, Record<string, any>>([
      ['rec-old', { id: 'rec-old', type: 'CNAME', name: 'old.alpha.com', content: 'elsewhere.example.net', proxied: false, ttl: 300 }],
      ['rec-busy', { id: 'rec-busy', type: 'A', name: 'busy.alpha.com', content: '192.0.2.10', proxied: true, ttl: 1 }],
      ['rec-app', { id: 'rec-app', type: 'CNAME', name: 'app.alpha.com', content: 'tun-1.cfargotunnel.com', proxied: true, ttl: 1 }],
      ['rec-mx1', { id: 'rec-mx1', type: 'MX', name: 'alpha.com', content: 'route1.mx.cloudflare.net', priority: 13, ttl: 1 }],
      ['rec-mx-legacy', { id: 'rec-mx-legacy', type: 'MX', name: 'alpha.com', content: 'mx.legacy-mail.net', priority: 10, ttl: 1 }],
      ['rec-spf', { id: 'rec-spf', type: 'TXT', name: 'alpha.com', content: '"v=spf1 include:_spf.legacy-mail.net ~all"', ttl: 1 }],
    ]),
  ],
  ['zone-2', new Map()],
  ['zone-3', new Map()],
]);

const teamnetRoutes = new Map<string, Record<string, any>>([
  ['route-1', { id: 'route-1', network: '10.10.0.0/16', comment: 'office', tunnel_id: 'tun-1', tunnel_name: 'home-lab', tun_type: 'cfd_tunnel', virtual_network_id: VNET_ID, created_at: '2026-01-02T00:00:00Z', deleted_at: null }],
  ['route-other', { id: 'route-other', network: '172.16.0.0/12', comment: '', tunnel_id: 'tun-other', tunnel_name: 'other', tun_type: 'cfd_tunnel', created_at: '2026-01-02T00:00:00Z', deleted_at: null }],
]);

const emailSettings = new Map<string, Record<string, any>>([
  ['zone-1', { id: 'zone-1', name: 'alpha.com', enabled: false, status: 'unconfigured', skip_wizard: true, support_subaddress: false }],
]);
const emailRules = new Map<string, Record<string, any>>([
  ['rule-1', { id: 'rule-1', name: 'Support', enabled: true, priority: 0, source: 'api', matchers: [{ type: 'literal', field: 'to', value: 'support@alpha.com' }], actions: [{ type: 'forward', value: ['ops@example.net'] }] }],
  ['rule-w', { id: 'rule-w', name: 'Worker-owned', enabled: true, priority: 1, source: 'wrangler', matchers: [{ type: 'literal', field: 'to', value: 'bot@alpha.com' }], actions: [{ type: 'worker', value: ['mail-bot'] }] }],
]);
let catchAll: Record<string, any> = { id: 'catch-1', name: 'Catch all', enabled: false, matchers: [{ type: 'all' }], actions: [{ type: 'drop' }] };
const addresses = new Map<string, Record<string, any>>([
  ['addr-1', { id: 'addr-1', email: 'ops@example.net', verified: '2026-01-02T00:00:00Z', created: '2026-01-01T00:00:00Z' }],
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
  if (typeof init?.body === 'string') {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body;
    }
  }
  calls.push({ method, path, body, query: url.searchParams });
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
    const records = dnsRecords.get(zoneId);
    if (!records) return fail(404, 1001, 'Invalid zone identifier');
    if (sub === '/dns_records' && method === 'GET') {
      const name = url.searchParams.get('name')?.toLowerCase();
      return single([...records.values()].filter((r) => !name || r.name.toLowerCase() === name));
    }
    if (sub === '/dns_records/batch' && method === 'POST') {
      const result = { deletes: [] as any[], patches: [] as any[], puts: [] as any[], posts: [] as any[] };
      for (const d of body.deletes ?? []) {
        result.deletes.push(records.get(d.id));
        records.delete(d.id);
      }
      for (const p of body.patches ?? []) {
        const rec = { ...records.get(p.id), ...p };
        records.set(p.id, rec);
        result.patches.push(rec);
      }
      for (const p of body.posts ?? []) {
        const id = `rec-${idSeq++}`;
        const rec = { ...p, id };
        records.set(id, rec);
        result.posts.push(rec);
      }
      return ok(result);
    }

    if (zoneId !== 'zone-1') return fail(404, 7003, `No route for ${method} ${sub}`);
    const settings = emailSettings.get(zoneId)!;
    if (sub === '/email/routing') {
      if (method === 'PATCH') Object.assign(settings, body);
      return ok(settings);
    }
    if (sub === '/email/routing/dns') {
      if (method === 'GET') {
        return single([
          { type: 'MX', name: 'alpha.com', content: 'route1.mx.cloudflare.net', priority: 13, ttl: 1 },
          { type: 'MX', name: 'alpha.com', content: 'route2.mx.cloudflare.net', priority: 86, ttl: 1 },
          { type: 'TXT', name: 'alpha.com', content: 'v=spf1 include:_spf.mx.cloudflare.net ~all', ttl: 1 },
          { type: 'TXT', name: 'cf2024-1._domainkey.alpha.com', content: 'v=DKIM1; h=sha256; k=rsa; p=MIIB', ttl: 1 },
        ]);
      }
      if (method === 'POST') Object.assign(settings, { enabled: true, status: 'ready' });
      if (method === 'DELETE') Object.assign(settings, { enabled: false, status: 'unconfigured' });
      if (method === 'PATCH') Object.assign(settings, { status: 'unlocked' });
      return ok(settings);
    }
    if (sub === '/email/routing/rules' && method === 'GET') return single([...emailRules.values()]);
    if (sub === '/email/routing/rules/catch_all') {
      if (method === 'PUT') catchAll = { ...catchAll, ...body };
      return ok(catchAll);
    }
    const rm = /^\/email\/routing\/rules\/([^/]+)$/.exec(sub);
    if (rm) {
      const rule = emailRules.get(decodeURIComponent(rm[1]!));
      if (!rule) return fail(404, 2020, 'Rule not found');
      if (method === 'PUT') {
        Object.keys(rule).forEach((k) => k !== 'id' && k !== 'source' && delete rule[k]);
        Object.assign(rule, body);
      }
      return ok(rule);
    }
    return fail(404, 7003, `No route for ${method} ${sub}`);
  }

  // ---- account level
  const am = /^\/accounts\/([^/]+)(\/.*)$/.exec(path);
  if (!am) return fail(404, 7003, 'No route');
  const [, accountId, sub] = am as unknown as [string, string, string];
  if (accountId !== 'acc-A' && accountId !== 'acc-B') return fail(403, 9109, 'Unauthorized to access requested resource');

  // Tunnels
  if (sub === '/cfd_tunnel') {
    if (method === 'POST') {
      const id = `tun-${idSeq++}`;
      const t: FakeTunnel = { id, name: body.name, status: 'inactive', deleted_at: null, config_src: body.config_src ?? 'local', connectors: [], config: null, version: 0 };
      tunnels.set(id, t);
      return ok(tunnelJson(t));
    }
    const deleted = url.searchParams.get('is_deleted');
    return single(
      [...tunnels.values()]
        .filter((t) => (deleted === null ? true : deleted === 'true' ? Boolean(t.deleted_at) : !t.deleted_at))
        .map(tunnelJson)
    );
  }
  const tm = /^\/cfd_tunnel\/([^/]+)(\/.*)?$/.exec(sub);
  if (tm) {
    const t = tunnels.get(decodeURIComponent(tm[1]!));
    if (!t || t.deleted_at) return fail(404, 1003, 'Tunnel not found');
    const rest = tm[2] ?? '';
    if (rest === '') {
      if (method === 'PATCH') t.name = body.name;
      if (method === 'DELETE') {
        if (t.connectors.length) return fail(400, 1022, 'Cannot delete tunnel because it has active connections');
        t.deleted_at = '2026-03-01T00:00:00Z';
      }
      return ok(tunnelJson(t));
    }
    if (rest === '/token') return ok(TUNNEL_TOKEN);
    if (rest === '/connections') {
      if (method === 'DELETE') {
        const clientId = url.searchParams.get('client_id');
        t.connectors = clientId ? t.connectors.filter((c) => c.id !== clientId) : [];
        return ok(null);
      }
      return ok(t.connectors.map((c) => ({ ...c, config_version: t.version, features: ['ha-origin'] })));
    }
    if (rest === '/configurations') {
      if (method === 'PUT') {
        t.config = body.config;
        t.version++;
      }
      return ok({ tunnel_id: t.id, version: t.version, config: t.config, source: 'cloudflare', created_at: '2026-02-01T00:00:00Z' });
    }
  }

  // Private networks
  if (sub === '/teamnet/routes') {
    if (method === 'POST') {
      const id = `route-${idSeq++}`;
      const route = { id, network: body.network, comment: body.comment ?? '', tunnel_id: body.tunnel_id, virtual_network_id: body.virtual_network_id, tun_type: 'cfd_tunnel', created_at: '2026-03-01T00:00:00Z', deleted_at: null };
      teamnetRoutes.set(id, route);
      return ok(route);
    }
    const tunnelId = url.searchParams.get('tunnel_id');
    return single([...teamnetRoutes.values()].filter((r) => !tunnelId || r.tunnel_id === tunnelId));
  }
  const rr = /^\/teamnet\/routes\/([^/]+)$/.exec(sub);
  if (rr) {
    const route = teamnetRoutes.get(decodeURIComponent(rr[1]!));
    if (!route) return fail(404, 1003, 'Route not found');
    if (method === 'PATCH') Object.assign(route, body);
    if (method === 'DELETE') teamnetRoutes.delete(route.id);
    return ok(route);
  }
  if (sub === '/teamnet/virtual_networks') {
    return single([{ id: VNET_ID, name: 'default', comment: '', is_default_network: true, created_at: '2026-01-01T00:00:00Z' }]);
  }

  // Email Routing addresses
  if (sub === '/email/routing/addresses') {
    if (method === 'POST') {
      const id = `addr-${idSeq++}`;
      const address = { id, email: body.email, verified: null, created: '2026-03-01T00:00:00Z' };
      addresses.set(id, address);
      return ok(address);
    }
    return single([...addresses.values()]);
  }
  const ad = /^\/email\/routing\/addresses\/([^/]+)$/.exec(sub);
  if (ad) {
    const address = addresses.get(decodeURIComponent(ad[1]!));
    if (!address) return fail(404, 2000, 'Address not found');
    if (method === 'DELETE') addresses.delete(address.id);
    return ok(address);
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
const writesSince = (mark: number) => callsSince(mark).filter((c) => c.method !== 'GET');

function auditRows(action: string) {
  return dbModule.sqlite
    .query<{ action: string; status: string; summary: string; target_scope: string }, [string]>(
      `SELECT action, status, summary, target_scope FROM audit_logs WHERE action = ? ORDER BY created_at`
    )
    .all(action);
}
function allAuditText() {
  return dbModule.sqlite
    .query<{ summary: string }, []>(`SELECT summary FROM audit_logs`)
    .all()
    .map((r) => r.summary)
    .join('\n');
}
const ingressOf = (id: string) => (tunnels.get(id)!.config!.ingress as Array<Record<string, any>>);

afterAll(() => {
  setCloudflareFetch();
  setDevPlatformFetch();
  try {
    dbModule.sqlite.close();
  } catch {
    // ignore
  }
  try {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows may hold SQLite WAL handles briefly (EBUSY); the temp dir is harmless.
  }
});

describe('network ops setup', () => {
  test('bootstraps owner, connects a credential and creates scoped users', async () => {
    expect((await owner.post('/api/auth/bootstrap', { email: 'no-owner@example.com', password: 'owner-password-123' })).status).toBe(201);
    const cred = await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN });
    expect(cred.status).toBe(201);
    expect(cred.body.sync).toMatchObject({ accounts: 2, zones: 3 });
    const users: Array<[string, string, Record<string, unknown>]> = [
      ['no-viewer@example.com', 'viewer-password-1', { roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global' }],
      ['no-accop@example.com', 'accop-password-1', { roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'account', scopeId: 'acc-A' }],
      ['no-zoneop@example.com', 'zoneop-password-1', { roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'zone', scopeId: 'zone-1' }],
    ];
    for (const [email, password, binding] of users) {
      expect((await owner.post('/api/rbac/users', { email, password, bindings: [binding] })).status).toBe(201);
    }
    expect((await viewer.post('/api/auth/login', { email: 'no-viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
    expect((await accountOperator.post('/api/auth/login', { email: 'no-accop@example.com', password: 'accop-password-1' })).status).toBe(200);
    expect((await zoneOperator.post('/api/auth/login', { email: 'no-zoneop@example.com', password: 'zoneop-password-1' })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------
// Tunnels
// ---------------------------------------------------------------------------------------
describe('tunnel lifecycle', () => {
  let createdId = '';

  test('creates a remotely managed tunnel without leaking credentials', async () => {
    const mark = calls.length;
    const res = await owner.post('/api/accounts/acc-A/tunnels', { name: '  edge-1 ' });
    expect(res.status).toBe(201);
    createdId = res.body.tunnel.id;
    expect(res.body.tunnel).toMatchObject({ name: 'edge-1', configSrc: 'cloudflare', connectorCount: 0 });
    expect(res.text).not.toContain(TUNNEL_SECRET);
    expect(res.text).not.toContain(TUNNEL_TOKEN);
    const call = callsSince(mark).find((c) => c.method === 'POST' && c.path === '/accounts/acc-A/cfd_tunnel')!;
    expect(call.body).toEqual({ name: 'edge-1', config_src: 'cloudflare' });
    expect(auditRows('tunnel.create')).toEqual([expect.objectContaining({ status: 'ok', target_scope: 'account:acc-A' })]);
    expect((await owner.post('/api/accounts/acc-A/tunnels', { name: '' })).status).toBe(400);
  });

  test('lists tunnels with connector counts; deleted ones only on request', async () => {
    const mark = calls.length;
    const res = await viewer.get('/api/accounts/acc-A/tunnels');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(TUNNEL_SECRET);
    expect(res.text).not.toContain(TUNNEL_TOKEN);
    const lab = res.body.tunnels.find((t: any) => t.id === 'tun-1');
    expect(lab).toMatchObject({ status: 'healthy', configSrc: 'cloudflare', connectorCount: 2 });
    expect(res.body.tunnels.some((t: any) => t.id === 'tun-old')).toBe(false);
    expect(callsSince(mark)[0]!.query.get('is_deleted')).toBe('false');

    const all = await viewer.get('/api/accounts/acc-A/tunnels?deleted=true');
    expect(all.body.tunnels.find((t: any) => t.id === 'tun-old')).toMatchObject({ deletedAt: '2026-01-05T00:00:00Z' });
    expect(callsSince(mark).at(-1)!.query.has('is_deleted')).toBe(false);
  });

  test('renames a tunnel', async () => {
    const mark = calls.length;
    const res = await accountOperator.patch(`/api/accounts/acc-A/tunnels/${createdId}`, { name: 'edge-renamed' });
    expect(res.status).toBe(200);
    expect(res.body.tunnel.name).toBe('edge-renamed');
    expect(writesSince(mark)).toEqual([expect.objectContaining({ method: 'PATCH', body: { name: 'edge-renamed' } })]);
    expect(auditRows('tunnel.rename').at(-1)).toMatchObject({ status: 'ok' });
  });

  test('reveals the connector token on demand without writing it to the audit log', async () => {
    const res = await owner.post('/api/accounts/acc-A/tunnels/tun-1/token');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ token: TUNNEL_TOKEN });
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(auditRows('tunnel.token.reveal')).toEqual([expect.objectContaining({ status: 'ok', target_scope: 'account:acc-A' })]);
    expect(allAuditText()).not.toContain(TUNNEL_TOKEN);

    const mark = calls.length;
    expect((await viewer.post('/api/accounts/acc-A/tunnels/tun-1/token')).status).toBe(403);
    expect(callsSince(mark).filter((c) => c.path.endsWith('/token'))).toHaveLength(0);
  });

  test('lists connectors and cleans up a single connector', async () => {
    const res = await viewer.get('/api/accounts/acc-A/tunnels/tun-1/connectors');
    expect(res.status).toBe(200);
    expect(res.body.connectors).toHaveLength(2);
    expect(res.body.connectors[0]).toMatchObject({
      id: CONNECTOR_A,
      version: '2026.1.0',
      arch: 'linux_amd64',
      configVersion: 7,
      connections: [
        expect.objectContaining({ coloName: 'SJC', originIp: '198.51.100.5', openedAt: '2026-02-01T00:00:00Z' }),
        expect.objectContaining({ coloName: 'LAX' }),
      ],
    });

    expect((await owner.del('/api/accounts/acc-A/tunnels/tun-1/connections?clientId=not-a-uuid')).status).toBe(400);
    const mark = calls.length;
    const cleaned = await owner.del(`/api/accounts/acc-A/tunnels/tun-1/connections?clientId=${CONNECTOR_B}`);
    expect(cleaned.status).toBe(200);
    const call = writesSince(mark)[0]!;
    expect(call).toMatchObject({ method: 'DELETE', path: '/accounts/acc-A/cfd_tunnel/tun-1/connections' });
    expect(call.query.get('client_id')).toBe(CONNECTOR_B);
    expect(tunnels.get('tun-1')!.connectors.map((c) => c.id)).toEqual([CONNECTOR_A]);
    expect(auditRows('tunnel.connections.cleanup').at(-1)).toMatchObject({ status: 'ok' });
  });

  test('delete fails while connections exist; cleanup removes them first', async () => {
    tunnels.get(createdId)!.connectors = [{ id: CONNECTOR_B, version: '2026.1.0', arch: 'linux_amd64', run_at: '2026-03-01T00:00:00Z', conns: [] }];
    const refused = await owner.del(`/api/accounts/acc-A/tunnels/${createdId}`);
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('active connections');
    expect(auditRows('tunnel.delete').at(-1)).toMatchObject({ status: 'error' });

    const mark = calls.length;
    const res = await owner.del(`/api/accounts/acc-A/tunnels/${createdId}?cleanup=true`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: createdId, deleted: true, cleanedUp: true });
    expect(writesSince(mark).map((c) => `${c.method} ${c.path}`)).toEqual([
      `DELETE /accounts/acc-A/cfd_tunnel/${createdId}/connections`,
      `DELETE /accounts/acc-A/cfd_tunnel/${createdId}`,
    ]);
    expect(auditRows('tunnel.delete').at(-1)).toMatchObject({ status: 'ok' });
  });
});

// ---------------------------------------------------------------------------------------
// Public hostnames
// ---------------------------------------------------------------------------------------
describe('public hostnames', () => {
  test('adds a hostname before the catch-all and creates the proxied CNAME', async () => {
    const mark = calls.length;
    const res = await accountOperator.post('/api/accounts/acc-A/tunnels/tun-1/ingress', {
      version: 7,
      rule: { hostname: 'New.Alpha.com', service: 'http://localhost:3000', originRequest: { noTLSVerify: true, httpHostHeader: 'internal.local', connectTimeout: 30 } },
      dns: { zoneId: 'zone-1' },
    });
    expect(res.status).toBe(201);
    expect(res.body.dns).toMatchObject({ hostname: 'new.alpha.com', zoneName: 'alpha.com', status: 'created' });
    // Credentials of other rules never leave the server …
    expect(res.text).not.toContain(SVC_SECRET);
    // … but were written back to Cloudflare untouched.
    const ingress = ingressOf('tun-1');
    expect(ingress.map((r) => r.hostname ?? '*')).toEqual(['app.alpha.com', 'secure.alpha.com', 'new.alpha.com', '*']);
    expect(ingress[1]!.service).toContain(SVC_SECRET);
    expect(ingress[2]).toEqual({
      hostname: 'new.alpha.com',
      service: 'http://localhost:3000',
      originRequest: { noTLSVerify: true, httpHostHeader: 'internal.local', connectTimeout: 30 },
    });
    expect((tunnels.get('tun-1')!.config as any)['warp-routing']).toEqual({ enabled: false });

    const batch = writesSince(mark).find((c) => c.path === '/zones/zone-1/dns_records/batch')!;
    expect(batch.body.posts).toEqual([
      expect.objectContaining({ type: 'CNAME', name: 'new.alpha.com', content: 'tun-1.cfargotunnel.com', proxied: true }),
    ]);
    expect(auditRows('tunnel.hostname.add').at(-1)).toMatchObject({ status: 'ok', target_scope: 'account:acc-A' });
    expect(auditRows('dns.create').at(-1)).toMatchObject({ status: 'ok', target_scope: 'zone:zone-1' });
    expect(auditRows('tunnel.config.prewrite').length).toBeGreaterThan(0);
    expect(allAuditText()).not.toContain(SVC_SECRET);
  });

  test('repoints an existing CNAME, refuses to clobber A records and rejects duplicates', async () => {
    const updated = await owner.post('/api/accounts/acc-A/tunnels/tun-1/ingress', {
      rule: { hostname: 'old.alpha.com', service: 'http://localhost:4000' },
      dns: { zoneId: 'zone-1' },
    });
    expect(updated.status).toBe(201);
    expect(updated.body.dns).toMatchObject({ status: 'updated', previousContent: 'elsewhere.example.net', recordId: 'rec-old' });
    expect(dnsRecords.get('zone-1')!.get('rec-old')).toMatchObject({ content: 'tun-1.cfargotunnel.com', proxied: true });

    const mark = calls.length;
    const conflict = await owner.post('/api/accounts/acc-A/tunnels/tun-1/ingress', {
      rule: { hostname: 'busy.alpha.com', service: 'http://localhost:5000' },
      dns: { zoneId: 'zone-1' },
    });
    expect(conflict.status).toBe(201);
    expect(conflict.body.dns).toMatchObject({ status: 'conflict' });
    expect(writesSince(mark).filter((c) => c.path.includes('/dns_records'))).toHaveLength(0);

    const dup = await owner.post('/api/accounts/acc-A/tunnels/tun-1/ingress', { rule: { hostname: 'busy.alpha.com', service: 'http://localhost:6000' } });
    expect(dup.status).toBe(409);
  });

  test('edits restore redacted credentials and keep other rules intact', async () => {
    const config = await viewer.get('/api/accounts/acc-A/tunnels/tun-1/config');
    const shown = config.body.config.ingress as Array<Record<string, any>>;
    const secureIndex = shown.findIndex((r) => r.hostname === 'secure.alpha.com');
    expect(shown[secureIndex]!.service).toBe('https://[REDACTED]@internal.local:8443');

    // Edit the credentialed rule: service shown redacted, only the origin settings change.
    const res = await owner.put(`/api/accounts/acc-A/tunnels/tun-1/ingress/${secureIndex}`, {
      version: config.body.version,
      rule: { hostname: 'secure.alpha.com', service: shown[secureIndex]!.service, originRequest: { noTLSVerify: false, originServerName: 'internal.local' } },
    });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(SVC_SECRET);
    expect(ingressOf('tun-1')[secureIndex]).toEqual({
      hostname: 'secure.alpha.com',
      service: `https://svc:${SVC_SECRET}@internal.local:8443`,
      originRequest: { noTLSVerify: false, originServerName: 'internal.local' },
    });

    // A stale version is refused before anything is written.
    const mark = calls.length;
    const stale = await owner.put(`/api/accounts/acc-A/tunnels/tun-1/ingress/${secureIndex}`, {
      version: config.body.version,
      rule: { hostname: 'secure.alpha.com', service: 'http://localhost:1' },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('config_changed');
    expect(writesSince(mark)).toHaveLength(0);

    // Unrelated garbage with the marker is still refused.
    const bad = await owner.put(`/api/accounts/acc-A/tunnels/tun-1/ingress/${secureIndex}`, {
      rule: { hostname: 'secure.alpha.com', service: 'https://other:[REDACTED]@elsewhere.local' },
    });
    expect(bad.status).toBe(422);
  });

  test('renaming a hostname moves its DNS route', async () => {
    const index = ingressOf('tun-1').findIndex((r) => r.hostname === 'new.alpha.com');
    const res = await owner.put(`/api/accounts/acc-A/tunnels/tun-1/ingress/${index}`, {
      rule: { hostname: 'renamed.alpha.com', service: 'http://localhost:3000' },
      dns: { zoneId: 'zone-1' },
      previousDns: { zoneId: 'zone-1' },
    });
    expect(res.status).toBe(200);
    expect(res.body.dns.map((d: any) => [d.hostname, d.status])).toEqual([
      ['new.alpha.com', 'deleted'],
      ['renamed.alpha.com', 'created'],
    ]);
    const names = [...dnsRecords.get('zone-1')!.values()].map((r) => r.name);
    expect(names).toContain('renamed.alpha.com');
    expect(names).not.toContain('new.alpha.com');
  });

  test('moves a hostname and updates the catch-all service', async () => {
    const before = ingressOf('tun-1').map((r) => r.hostname ?? '*');
    const moved = await owner.post('/api/accounts/acc-A/tunnels/tun-1/ingress/0/move', { to: 2 });
    expect(moved.status).toBe(200);
    const after = ingressOf('tun-1').map((r) => r.hostname ?? '*');
    expect(after[2]).toBe(before[0]);
    expect(after.at(-1)).toBe('*');

    const catchAll = await owner.put('/api/accounts/acc-A/tunnels/tun-1/ingress/catch-all', { service: 'http_status:503' });
    expect(catchAll.status).toBe(200);
    expect(ingressOf('tun-1').at(-1)).toEqual({ service: 'http_status:503' });
    expect((await owner.put('/api/accounts/acc-A/tunnels/tun-1/ingress/catch-all', { service: 'ftp://nope' })).status).toBe(422);
  });

  test('deleting a hostname removes its CNAME only when it points to this tunnel', async () => {
    const index = ingressOf('tun-1').findIndex((r) => r.hostname === 'renamed.alpha.com');
    const mark = calls.length;
    const res = await owner.del(`/api/accounts/acc-A/tunnels/tun-1/ingress/${index}?dnsZoneId=zone-1`);
    expect(res.status).toBe(200);
    expect(res.body.removed).toMatchObject({ hostname: 'renamed.alpha.com' });
    expect(res.body.dns).toMatchObject({ status: 'deleted' });
    expect(ingressOf('tun-1').some((r) => r.hostname === 'renamed.alpha.com')).toBe(false);
    const batch = writesSince(mark).find((c) => c.path === '/zones/zone-1/dns_records/batch')!;
    expect(batch.body.deletes).toHaveLength(1);
    expect(auditRows('dns.delete').at(-1)).toMatchObject({ status: 'ok', target_scope: 'zone:zone-1' });

    // busy.alpha.com has an A record, not a tunnel CNAME: nothing is deleted in DNS.
    const busy = ingressOf('tun-1').findIndex((r) => r.hostname === 'busy.alpha.com');
    const skipped = await owner.del(`/api/accounts/acc-A/tunnels/tun-1/ingress/${busy}?dnsZoneId=zone-1`);
    expect(skipped.body.dns).toMatchObject({ status: 'skipped' });
    expect(dnsRecords.get('zone-1')!.has('rec-busy')).toBe(true);
    expect((await owner.del('/api/accounts/acc-A/tunnels/tun-1/ingress/99')).status).toBe(404);
  });

  test('reports the DNS route of every hostname', async () => {
    const res = await viewer.get('/api/accounts/acc-A/tunnels/tun-1/hostname-dns');
    expect(res.status).toBe(200);
    const byHost = Object.fromEntries(res.body.routes.map((r: any) => [r.hostname, r.status]));
    expect(byHost['app.alpha.com']).toBe('routed');
    expect(byHost['old.alpha.com']).toBe('routed');
    expect(byHost['secure.alpha.com']).toBe('missing');
  });

  test('DNS zone must be writable, in the tunnel account and contain the hostname', async () => {
    const mark = calls.length;
    const otherAccount = await owner.post('/api/accounts/acc-A/tunnels/tun-1/ingress', {
      rule: { hostname: 'x.gamma.org', service: 'http://localhost:1' },
      dns: { zoneId: 'zone-3' },
    });
    expect(otherAccount.status).toBe(400);
    const outside = await owner.post('/api/accounts/acc-A/tunnels/tun-1/ingress', {
      rule: { hostname: 'x.beta.net', service: 'http://localhost:1' },
      dns: { zoneId: 'zone-1' },
    });
    expect(outside.status).toBe(400);
    expect(writesSince(mark)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------
// Private networks
// ---------------------------------------------------------------------------------------
describe('private networks', () => {
  test('CIDR validation', () => {
    for (const ok of ['10.0.0.0/8', '192.168.1.10/32', '2001:db8::/32', '::/0', 'fd00::1/128']) expect({ ok, valid: isCidr(ok) }).toEqual({ ok, valid: true });
    for (const bad of ['10.0.0.0', '10.0.0.256/8', '10.0.0.0/33', '2001:db8::/129', 'example.com/24', '1:2:3:4:5:6:7:8:9/64']) {
      expect({ bad, valid: isCidr(bad) }).toEqual({ bad, valid: false });
    }
  });

  test('lists, adds, updates and deletes tunnel routes', async () => {
    const list = await viewer.get('/api/accounts/acc-A/tunnels/tun-1/routes');
    expect(list.status).toBe(200);
    expect(list.body.routes).toEqual([expect.objectContaining({ id: 'route-1', network: '10.10.0.0/16', virtualNetworkId: VNET_ID })]);
    expect(calls.at(-1)!.query.get('tunnel_id')).toBe('tun-1');

    const vnets = await viewer.get('/api/accounts/acc-A/virtual-networks');
    expect(vnets.body.virtualNetworks).toEqual([expect.objectContaining({ id: VNET_ID, name: 'default', isDefault: true })]);

    expect((await owner.post('/api/accounts/acc-A/tunnels/tun-1/routes', { network: '10.0.0.0' })).status).toBe(400);
    const mark = calls.length;
    const created = await owner.post('/api/accounts/acc-A/tunnels/tun-1/routes', { network: '192.168.50.0/24', comment: 'lab', virtualNetworkId: VNET_ID });
    expect(created.status).toBe(201);
    expect(writesSince(mark)[0]!.body).toEqual({ network: '192.168.50.0/24', tunnel_id: 'tun-1', comment: 'lab', virtual_network_id: VNET_ID });

    const id = created.body.route.id;
    const patched = await owner.patch(`/api/accounts/acc-A/tunnels/tun-1/routes/${id}`, { comment: 'lab network' });
    expect(patched.status).toBe(200);
    expect(patched.body.route.comment).toBe('lab network');

    // A route of another tunnel cannot be removed through this one.
    expect((await owner.del('/api/accounts/acc-A/tunnels/tun-1/routes/route-other')).status).toBe(404);
    expect(teamnetRoutes.has('route-other')).toBe(true);

    const deleted = await owner.del(`/api/accounts/acc-A/tunnels/tun-1/routes/${id}`);
    expect(deleted.status).toBe(200);
    expect(teamnetRoutes.has(id)).toBe(false);
    for (const action of ['tunnel.route.create', 'tunnel.route.update', 'tunnel.route.delete']) {
      expect(auditRows(action)).toEqual([expect.objectContaining({ status: 'ok', target_scope: 'account:acc-A' })]);
    }
  });
});

// ---------------------------------------------------------------------------------------
// Email Routing
// ---------------------------------------------------------------------------------------
describe('email routing operations', () => {
  test('enables and disables Email Routing through the DNS endpoint', async () => {
    const mark = calls.length;
    const enabled = await zoneOperator.post('/api/zones/zone-1/email-routing/enable');
    expect(enabled.status).toBe(200);
    expect(enabled.body.settings).toMatchObject({ enabled: true, status: 'ready', supportSubaddress: false });
    const disabled = await zoneOperator.post('/api/zones/zone-1/email-routing/disable');
    expect(disabled.body.settings).toMatchObject({ enabled: false });
    expect(writesSince(mark).map((c) => [c.method, c.path, c.body])).toEqual([
      ['POST', '/zones/zone-1/email/routing/dns', { name: 'alpha.com' }],
      ['DELETE', '/zones/zone-1/email/routing/dns', { name: 'alpha.com' }],
    ]);
    expect(auditRows('email_routing.enable')).toEqual([expect.objectContaining({ status: 'ok', target_scope: 'zone:zone-1' })]);
    expect(auditRows('email_routing.disable')).toEqual([expect.objectContaining({ status: 'ok', target_scope: 'zone:zone-1' })]);

    expect((await zoneOperator.post('/api/zones/zone-1/email-routing/dns')).status).toBe(200);
    expect((await zoneOperator.post('/api/zones/zone-1/email-routing/dns/unlock')).status).toBe(200);
    const sub = await zoneOperator.patch('/api/zones/zone-1/email-routing/settings', { supportSubaddress: true });
    expect(sub.body.settings.supportSubaddress).toBe(true);
    expect(calls.at(-1)!.body).toEqual({ support_subaddress: true });
  });

  test('compares the required DNS records with the live zone', async () => {
    const res = await viewer.get('/api/zones/zone-1/email-routing/dns');
    expect(res.status).toBe(200);
    const state = Object.fromEntries(res.body.records.map((r: any) => [`${r.type} ${r.content.slice(0, 20)}`, r.state]));
    expect(state).toEqual({
      'MX route1.mx.cloudflare': 'ok',
      'MX route2.mx.cloudflare': 'missing',
      'TXT v=spf1 include:_spf.': 'mismatch',
      'TXT v=DKIM1; h=sha256; k': 'missing',
    });
    const spf = res.body.records.find((r: any) => r.type === 'TXT' && r.content.startsWith('v=spf1'));
    expect(spf.current).toEqual([expect.objectContaining({ id: 'rec-spf' })]);
    expect(res.body.extra).toEqual([expect.objectContaining({ id: 'rec-mx-legacy', content: 'mx.legacy-mail.net' })]);
  });

  test('reads and updates the catch-all rule', async () => {
    const read = await viewer.get('/api/zones/zone-1/email-routing/catch-all');
    expect(read.body.rule).toMatchObject({ enabled: false, actions: [{ type: 'drop', value: [] }] });

    expect((await owner.put('/api/zones/zone-1/email-routing/catch-all', { enabled: true, action: { type: 'forward', value: [] } })).status).toBe(400);
    const mark = calls.length;
    const res = await zoneOperator.put('/api/zones/zone-1/email-routing/catch-all', { enabled: true, action: { type: 'forward', value: ['ops@example.net'] } });
    expect(res.status).toBe(200);
    expect(res.body.rule).toMatchObject({ enabled: true, actions: [{ type: 'forward', value: ['ops@example.net'] }] });
    expect(writesSince(mark)[0]!.body).toEqual({
      enabled: true,
      matchers: [{ type: 'all' }],
      actions: [{ type: 'forward', value: ['ops@example.net'] }],
    });
    expect(auditRows('email_routing.catch_all.update').at(-1)).toMatchObject({ status: 'ok', target_scope: 'zone:zone-1' });
  });

  test('toggles a rule in place; Worker-owned rules are refused', async () => {
    const mark = calls.length;
    const res = await zoneOperator.patch('/api/zones/zone-1/email-routing/rules/rule-1', { enabled: false });
    expect(res.status).toBe(200);
    expect(res.body.rule).toMatchObject({ id: 'rule-1', enabled: false, matchers: [{ type: 'literal', value: 'support@alpha.com' }] });
    expect(writesSince(mark)[0]!.body).toEqual({
      actions: [{ type: 'forward', value: ['ops@example.net'] }],
      matchers: [{ type: 'literal', field: 'to', value: 'support@alpha.com' }],
      enabled: false,
      name: 'Support',
      priority: 0,
    });
    const wrangler = await zoneOperator.patch('/api/zones/zone-1/email-routing/rules/rule-w', { enabled: false });
    expect(wrangler.status).toBe(409);
    const list = await viewer.get('/api/zones/zone-1/email-routing');
    expect(list.body.rules.find((r: any) => r.id === 'rule-w').source).toBe('wrangler');
  });

  test('adds and deletes destination addresses', async () => {
    expect((await owner.post('/api/accounts/acc-A/email-routing/addresses', { email: 'not-an-email' })).status).toBe(400);
    const mark = calls.length;
    const created = await accountOperator.post('/api/accounts/acc-A/email-routing/addresses', { email: 'new@example.org' });
    expect(created.status).toBe(201);
    expect(created.body.address).toMatchObject({ email: 'new@example.org', verified: null });
    expect(writesSince(mark)[0]).toMatchObject({ method: 'POST', path: '/accounts/acc-A/email/routing/addresses', body: { email: 'new@example.org' } });

    const id = created.body.address.id;
    const deleted = await accountOperator.del(`/api/accounts/acc-A/email-routing/addresses/${id}`);
    expect(deleted.status).toBe(200);
    expect(addresses.has(id)).toBe(false);
    expect(auditRows('email_routing.address.create')).toEqual([expect.objectContaining({ status: 'ok', target_scope: 'account:acc-A' })]);
    expect(auditRows('email_routing.address.delete')).toEqual([expect.objectContaining({ status: 'ok', target_scope: 'account:acc-A' })]);

    // Zone-scoped operators manage their zone's rules but not account-level addresses.
    expect((await zoneOperator.post('/api/accounts/acc-A/email-routing/addresses', { email: 'z@example.org' })).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------
// Capability denial
// ---------------------------------------------------------------------------------------
describe('capability denial without dns:write', () => {
  test('viewers cannot change tunnels, routes or Email Routing', async () => {
    const mark = calls.length;
    const attempts: Array<[string, Promise<{ status: number }>]> = [
      ['create tunnel', viewer.post('/api/accounts/acc-A/tunnels', { name: 'x' })],
      ['rename tunnel', viewer.patch('/api/accounts/acc-A/tunnels/tun-1', { name: 'x' })],
      ['delete tunnel', viewer.del('/api/accounts/acc-A/tunnels/tun-1?cleanup=true')],
      ['token', viewer.post('/api/accounts/acc-A/tunnels/tun-1/token')],
      ['cleanup', viewer.del('/api/accounts/acc-A/tunnels/tun-1/connections')],
      ['add hostname', viewer.post('/api/accounts/acc-A/tunnels/tun-1/ingress', { rule: { hostname: 'v.alpha.com', service: 'http://localhost:1' } })],
      ['edit hostname', viewer.put('/api/accounts/acc-A/tunnels/tun-1/ingress/0', { rule: { hostname: 'v.alpha.com', service: 'http://localhost:1' } })],
      ['delete hostname', viewer.del('/api/accounts/acc-A/tunnels/tun-1/ingress/0')],
      ['move hostname', viewer.post('/api/accounts/acc-A/tunnels/tun-1/ingress/0/move', { to: 1 })],
      ['catch-all', viewer.put('/api/accounts/acc-A/tunnels/tun-1/ingress/catch-all', { service: 'http_status:404' })],
      ['add route', viewer.post('/api/accounts/acc-A/tunnels/tun-1/routes', { network: '10.1.0.0/16' })],
      ['delete route', viewer.del('/api/accounts/acc-A/tunnels/tun-1/routes/route-1')],
      ['add address', viewer.post('/api/accounts/acc-A/email-routing/addresses', { email: 'v@example.org' })],
      ['delete address', viewer.del('/api/accounts/acc-A/email-routing/addresses/addr-1')],
      ['enable', viewer.post('/api/zones/zone-1/email-routing/enable')],
      ['disable', viewer.post('/api/zones/zone-1/email-routing/disable')],
      ['repair dns', viewer.post('/api/zones/zone-1/email-routing/dns')],
      ['settings', viewer.patch('/api/zones/zone-1/email-routing/settings', { supportSubaddress: false })],
      ['catch-all rule', viewer.put('/api/zones/zone-1/email-routing/catch-all', { enabled: false, action: { type: 'drop' } })],
      ['toggle rule', viewer.patch('/api/zones/zone-1/email-routing/rules/rule-1', { enabled: true })],
    ];
    for (const [name, pending] of attempts) {
      expect({ name, status: (await pending).status }).toEqual({ name, status: 403 });
    }
    expect(writesSince(mark)).toHaveLength(0);
  });

  test('zone-scoped users cannot reach tunnels; operators of another account see nothing', async () => {
    expect((await zoneOperator.get('/api/accounts/acc-A/tunnels/tun-1/connectors')).status).toBe(404);
    expect((await accountOperator.post('/api/accounts/acc-B/tunnels', { name: 'x' })).status).toBe(404);
  });

  test('restoreWithheld only restores values that match the stored secret', () => {
    const real = { service: 'https://u:p@h', originRequest: { proxyAddress: 'http://a:b@proxy', api_key: 'k' } };
    expect(restoreWithheld({ service: 'https://[REDACTED]@h', originRequest: { proxyAddress: 'http://[REDACTED]@proxy' } }, real)).toEqual({
      service: 'https://u:p@h',
      originRequest: { proxyAddress: 'http://a:b@proxy', api_key: 'k' },
    });
    expect(restoreWithheld({ service: 'https://[REDACTED]@other' }, real)).toEqual({ service: 'https://[REDACTED]@other' });
  });
});
