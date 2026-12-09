import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------------------
// Isolated environment (same pattern as dev-network.test.ts): Bun shares one module registry
// across test files, so point the config at a fresh directory and re-open the database.
// ---------------------------------------------------------------------------------------
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-compute-'));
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
const { PAGES_PROJECTS_MAX_PER_PAGE, CronSchema } = await import('../services/compute');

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
  patch = (path: string, body?: unknown) => this.request('PATCH', path, body ?? {});
  del = (path: string) => this.request('DELETE', path);
}

// ---------------------------------------------------------------------------------------
// Stateful fake Cloudflare API (Workers + Pages)
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-compute-token-1234567890';
const WORKER_SECRET = 'worker-secret-value-must-never-leak';
const NEW_WORKER_SECRET = 'new-worker-secret-value-never-returned';
const PAGES_SECRET = 'pages-secret-value-must-never-leak';
const NEW_PAGES_SECRET = 'new-pages-secret-value-never-returned';
const ANALYTICS_TOKEN = 'web-analytics-token-never-returned';

const ZONES = [
  { id: 'zone-1', name: 'alpha.com', account: { id: 'acc-A', name: 'Account A' } },
  { id: 'zone-3', name: 'gamma.org', account: { id: 'acc-B', name: 'Account B' } },
];

interface Part { name: string; type: string; filename: string | null; text: string }
interface CfCall {
  method: string;
  path: string;
  body: any;
  parts: Part[] | null;
  query: URLSearchParams;
}
const calls: CfCall[] = [];
let idSeq = 100;

const workers = new Set(['api-worker']);
let workerBindings: Array<Record<string, unknown>> = [
  { name: 'API_BASE', type: 'plain_text', text: 'https://api.example.net' },
  { name: 'FEATURES', type: 'json', json: { beta: true } },
  { name: 'API_TOKEN', type: 'secret_text', text: WORKER_SECRET },
  { name: 'CACHE', type: 'kv_namespace', namespace_id: 'ns-1' },
];
let scriptSettings: Record<string, any> = {
  logpush: false,
  observability: { enabled: false, logs: { enabled: false, invocation_logs: true, destinations: ['dest-1'] } },
  tail_consumers: [{ service: 'tail-a', environment: 'production' }],
};
let schedules: Array<{ cron: string }> = [{ cron: '*/30 * * * *' }];
const subdomainEnabled = new Map<string, boolean>();
const workerDomains = new Map<string, Record<string, unknown>>([
  ['dom-1', { id: 'dom-1', hostname: 'api.alpha.com', service: 'api-worker', zone_id: 'zone-1', zone_name: 'alpha.com', enabled: true }],
]);
const zoneRoutes = new Map<string, Record<string, unknown>>([['route-1', { id: 'route-1', pattern: 'alpha.com/api/*', script: 'api-worker' }]]);

const projects = new Map<string, Record<string, any>>([
  ['site', {
    id: 'proj-1',
    name: 'site',
    subdomain: 'site.pages.dev',
    domains: ['site.pages.dev'],
    production_branch: 'main',
    created_on: '2026-01-01T00:00:00Z',
    build_config: { build_command: 'npm run build', destination_dir: 'dist', root_dir: '', web_analytics_tag: 'tag-1', web_analytics_token: ANALYTICS_TOKEN },
    deployment_configs: {
      production: {
        env_vars: { NODE_VERSION: { type: 'plain_text', value: '22' }, STRIPE_KEY: { type: 'secret_text', value: PAGES_SECRET } },
        compatibility_date: '2026-01-01',
        kv_namespaces: { CACHE: { namespace_id: 'ns-1' } },
      },
      preview: { env_vars: {} },
    },
  }],
]);
// 12 extra projects so the list spans more than one 10-item page.
for (let i = 0; i < 12; i++) projects.set(`p${i}`, { id: `pid-${i}`, name: `p${i}`, production_branch: 'main', deployment_configs: {} });
const pagesDomains = new Map<string, Record<string, unknown>>([
  ['www.alpha.com', {
    id: 'pd-1', name: 'www.alpha.com', status: 'pending', zone_tag: 'zone-1', certificate_authority: 'google',
    validation_data: { method: 'txt', status: 'pending', txt_name: '_cf-custom-hostname.www.alpha.com', txt_value: 'abc' },
    verification_data: { status: 'pending' },
  }],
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

function deepMerge(target: Record<string, any>, patch: Record<string, any>) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete target[k];
    else if (v && typeof v === 'object' && !Array.isArray(v)) target[k] = deepMerge({ ...(target[k] ?? {}) }, v);
    else target[k] = v;
  }
  return target;
}

async function scriptContentResponse() {
  const form = new FormData();
  form.append('worker.js', new Blob(['export default { fetch() { return new Response("hi"); } };'], { type: 'application/javascript+module' }), 'worker.js');
  form.append('util.js', new Blob(['export const x = 1;'], { type: 'application/javascript+module' }), 'util.js');
  const encoded = new Response(form);
  // Read the boundary before consuming the body (Bun drops it afterwards).
  const contentType = encoded.headers.get('content-type')!;
  const bytes = await encoded.arrayBuffer();
  return new Response(bytes, { headers: { 'content-type': contentType, 'cf-entrypoint': 'worker.js' } });
}

async function fakeCloudflare(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const path = url.pathname.replace(/^\/client\/v4/, '');
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  let body: any;
  let parts: Part[] | null = null;
  if (init?.body instanceof FormData) {
    parts = [];
    for (const [name, value] of init.body.entries() as Iterable<[string, string | Blob]>) {
      if (typeof value === 'string') parts.push({ name, type: 'text/plain', filename: null, text: value });
      else parts.push({ name, type: value.type, filename: value instanceof File ? value.name : null, text: await value.text() });
    }
    body = Object.fromEntries(parts.map((p) => [p.name, p.type.startsWith('application/json') ? JSON.parse(p.text) : p.text]));
  } else if (typeof init?.body === 'string') {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body;
    }
  }
  calls.push({ method, path, body, parts, query: url.searchParams });
  if (headers.get('authorization') !== `Bearer ${TOKEN}`) return fail(401, 1000, 'Invalid API Token');

  if (path === '/user/tokens/verify') return ok({ id: 'tok', status: 'active' });
  if (path === '/accounts') return single([{ id: 'acc-A', name: 'Account A' }, { id: 'acc-B', name: 'Account B' }]);
  if (path === '/zones') {
    return single(ZONES.map((z) => ({
      id: z.id, name: z.name, status: 'active', paused: false, name_servers: ['ada.ns.cloudflare.com'],
      plan: { legacy_id: 'free', name: 'Free plan' }, account: z.account,
    })));
  }

  // ---- zone level: Worker routes
  const zm = /^\/zones\/([^/]+)\/workers\/routes(?:\/([^/]+))?$/.exec(path);
  if (zm) {
    const routeId = zm[2] ? decodeURIComponent(zm[2]) : null;
    if (!routeId && method === 'GET') return ok([...zoneRoutes.values()]);
    if (!routeId && method === 'POST') {
      const id = `route-${idSeq++}`;
      const route = { id, pattern: body.pattern, ...(body.script ? { script: body.script } : {}) };
      zoneRoutes.set(id, route);
      return ok(route);
    }
    if (routeId && !zoneRoutes.has(routeId)) return fail(404, 10020, 'Route not found');
    if (routeId && method === 'PUT') {
      const route = { id: routeId, pattern: body.pattern, ...(body.script ? { script: body.script } : {}) };
      zoneRoutes.set(routeId, route);
      return ok(route);
    }
    if (routeId && method === 'DELETE') {
      zoneRoutes.delete(routeId);
      return ok({ id: routeId });
    }
  }

  const am = /^\/accounts\/([^/]+)(\/.*)$/.exec(path);
  if (!am) return fail(404, 7003, 'No route');
  const [, accountId, sub] = am as unknown as [string, string, string];
  if (accountId !== 'acc-A' && accountId !== 'acc-B') return fail(403, 9109, 'Unauthorized');

  // ---- Workers
  if (sub === '/workers/scripts') {
    return ok([...workers].map((id) => ({
      id, etag: 'e1', created_on: '2026-01-01T00:00:00Z', modified_on: '2026-02-01T00:00:00Z', usage_model: 'standard',
      handlers: ['fetch'], compatibility_date: '2026-01-01', routes: id === 'api-worker' ? [{ id: 'route-1', pattern: 'alpha.com/api/*', script: id }] : null,
    })));
  }
  if (sub === '/workers/subdomain') return ok({ subdomain: 'acme' });
  if (sub === '/workers/domains') {
    if (method === 'GET') {
      const service = url.searchParams.get('service');
      return ok([...workerDomains.values()].filter((d) => !service || d.service === service));
    }
    if (method === 'PUT') {
      const id = `dom-${idSeq++}`;
      const domain = { id, hostname: body.hostname, service: body.service, zone_id: body.zone_id, zone_name: 'alpha.com', enabled: true };
      workerDomains.set(id, domain);
      return ok(domain);
    }
  }
  const wd = /^\/workers\/domains\/([^/]+)$/.exec(sub);
  if (wd && method === 'DELETE') {
    workerDomains.delete(decodeURIComponent(wd[1]!));
    return json({ success: true, errors: [], messages: [] });
  }
  const ws = /^\/workers\/scripts\/([^/]+)(\/.*)?$/.exec(sub);
  if (ws) {
    const name = decodeURIComponent(ws[1]!);
    const rest = ws[2] ?? '';
    if (rest === '' && method === 'PUT') {
      workers.add(name);
      return ok({ id: name, created_on: '2026-03-01T00:00:00Z', modified_on: '2026-03-01T00:00:00Z', handlers: ['fetch'] });
    }
    if (!workers.has(name)) return fail(404, 10007, 'workers.api.error.script_not_found');
    if (rest === '' && method === 'DELETE') {
      workers.delete(name);
      return ok(null);
    }
    if (rest === '/settings' && method === 'GET') {
      return ok({ bindings: workerBindings, compatibility_date: '2026-01-01', compatibility_flags: ['nodejs_compat'], usage_model: 'standard', ...scriptSettings });
    }
    if (rest === '/settings' && method === 'PATCH') {
      const settings = body.settings;
      if (settings.bindings) {
        workerBindings = settings.bindings.map((b: any) => (b.type === 'inherit' ? workerBindings.find((x) => x.name === b.name)! : b));
      }
      return ok({ bindings: workerBindings });
    }
    if (rest === '/script-settings' && method === 'GET') return ok(scriptSettings);
    if (rest === '/script-settings' && method === 'PATCH') {
      scriptSettings = { ...scriptSettings, ...body };
      return ok(scriptSettings);
    }
    if (rest === '/secrets' && method === 'PUT') {
      workerBindings = [...workerBindings.filter((b) => b.name !== body.name), { name: body.name, type: body.type, text: body.text }];
      return ok({ name: body.name, type: body.type });
    }
    const sec = /^\/secrets\/([^/]+)$/.exec(rest);
    if (sec && method === 'DELETE') {
      workerBindings = workerBindings.filter((b) => b.name !== decodeURIComponent(sec[1]!));
      return ok(null);
    }
    if (rest === '/deployments' && method === 'GET') {
      return ok({
        deployments: [
          { id: 'dep-old', created_on: '2026-01-01T00:00:00Z', source: 'wrangler', strategy: 'percentage', author_email: 'a@example.com', versions: [{ version_id: 'v-1', percentage: 100 }] },
          { id: 'dep-new', created_on: '2026-02-01T00:00:00Z', source: 'api', strategy: 'percentage', author_email: 'b@example.com', annotations: { 'workers/message': 'ship it' }, versions: [{ version_id: 'v-2', percentage: 100 }] },
        ],
      });
    }
    if (rest === '/deployments' && method === 'POST') {
      return ok({ id: 'dep-rollback', created_on: '2026-03-01T00:00:00Z', source: 'api', strategy: body.strategy, versions: body.versions, annotations: body.annotations });
    }
    if (rest === '/versions' && method === 'GET') {
      return ok({
        items: [
          { id: 'v-2', number: 2, metadata: { author_email: 'b@example.com', created_on: '2026-02-01T00:00:00Z', source: 'api' } },
          { id: 'v-1', number: 1, metadata: { author_email: 'a@example.com', created_on: '2026-01-01T00:00:00Z', source: 'wrangler' } },
        ],
      });
    }
    if (rest === '/content/v2' && method === 'GET') return scriptContentResponse();
    if (rest === '/content' && method === 'PUT') return ok({ id: name, modified_on: '2026-03-02T00:00:00Z', etag: 'e2', handlers: ['fetch'] });
    if (rest === '/schedules' && method === 'GET') return ok({ schedules });
    if (rest === '/schedules' && method === 'PUT') {
      schedules = body;
      return ok({ schedules });
    }
    if (rest === '/subdomain' && method === 'GET') return ok({ enabled: subdomainEnabled.get(name) ?? false, previews_enabled: false });
    if (rest === '/subdomain' && method === 'POST') {
      subdomainEnabled.set(name, body.enabled);
      return ok({ enabled: body.enabled, previews_enabled: Boolean(body.previews_enabled) });
    }
  }

  // ---- Pages
  if (sub === '/pages/projects' && method === 'GET') {
    const perPage = Number(url.searchParams.get('per_page') ?? 10);
    // Cloudflare rejects larger pages with 8000024.
    if (perPage > 10) return fail(400, 8000024, 'Invalid list options provided. Review the page or per_page parameter.');
    const page = Number(url.searchParams.get('page') ?? 1);
    const all = [...projects.values()];
    return ok(all.slice((page - 1) * perPage, page * perPage), {
      result_info: { page, per_page: perPage, count: Math.min(perPage, all.length), total_count: all.length, total_pages: Math.ceil(all.length / perPage) },
    });
  }
  if (sub === '/pages/projects' && method === 'POST') {
    if (projects.has(body.name)) return fail(409, 8000002, 'A project with this name already exists.');
    const project = { id: `pid-${idSeq++}`, name: body.name, production_branch: body.production_branch, subdomain: `${body.name}.pages.dev`, deployment_configs: {} };
    projects.set(body.name, project);
    return ok(project);
  }
  const pm = /^\/pages\/projects\/([^/]+)(\/.*)?$/.exec(sub);
  if (pm) {
    const name = decodeURIComponent(pm[1]!);
    const rest = pm[2] ?? '';
    const project = projects.get(name);
    if (!project) return fail(404, 8000007, 'Project not found');
    if (rest === '' && method === 'GET') return ok(project);
    if (rest === '' && method === 'PATCH') return ok(deepMerge(project, body));
    if (rest === '' && method === 'DELETE') {
      projects.delete(name);
      return ok(null);
    }
    if (rest === '/purge_build_cache' && method === 'POST') return ok(null);
    if (rest === '/deployments' && method === 'GET') {
      return ok([{
        id: 'pdep-1', short_id: 'abc', environment: 'production', url: 'https://abc.site.pages.dev', created_on: '2026-02-01T00:00:00Z',
        latest_stage: { name: 'deploy', status: 'success' }, deployment_trigger: { type: 'ad_hoc', metadata: { branch: 'main' } },
        env_vars: { STRIPE_KEY: { type: 'secret_text', value: PAGES_SECRET } },
      }], { result_info: { page: 1, per_page: 10, count: 1, total_count: 1 } });
    }
    const dm = /^\/deployments\/([^/]+)(\/.*)?$/.exec(rest);
    if (dm) {
      const id = decodeURIComponent(dm[1]!);
      const action = dm[2] ?? '';
      if (action === '/retry' || action === '/rollback') return ok({ id: `${id}-${action.slice(1)}`, environment: 'production' });
      if (action === '/history/logs') {
        return ok({ total: 2, includes_container_logs: false, data: [{ ts: '2026-02-01T00:00:00Z', line: 'Cloning repository' }, { ts: '2026-02-01T00:00:01Z', line: 'Success' }] });
      }
      if (action === '' && method === 'DELETE') return ok(null);
    }
    if (rest === '/domains' && method === 'GET') return ok([...pagesDomains.values()], { result_info: { page: 1, per_page: 25, total_count: pagesDomains.size } });
    if (rest === '/domains' && method === 'POST') {
      const domain = { id: `pd-${idSeq++}`, name: body.name, status: 'initializing', validation_data: { method: 'http', status: 'initializing' }, verification_data: { status: 'pending' } };
      pagesDomains.set(body.name, domain);
      return ok(domain);
    }
    const dom = /^\/domains\/([^/]+)$/.exec(rest);
    if (dom) {
      const domainName = decodeURIComponent(dom[1]!);
      const domain = pagesDomains.get(domainName);
      if (!domain) return fail(404, 8000016, 'Domain not found');
      if (method === 'PATCH') return ok({ ...domain, status: 'pending' });
      if (method === 'DELETE') {
        pagesDomains.delete(domainName);
        return ok(null);
      }
    }
  }

  return fail(404, 7003, `No route for ${method} ${sub}`);
}

setCloudflareFetch(fakeCloudflare);
setDevPlatformFetch(fakeCloudflare);

const owner = new Client();
const viewer = new Client();
const operator = new Client();

const callsSince = (mark: number) => calls.slice(mark);

function auditRows(action: string) {
  return dbModule.sqlite
    .query<{ action: string; status: string; summary: string; target_scope: string }, [string]>(
      `SELECT action, status, summary, target_scope FROM audit_logs WHERE action = ? ORDER BY created_at`
    )
    .all(action);
}
function allAuditText() {
  return dbModule.sqlite.query<{ summary: string }, []>(`SELECT summary FROM audit_logs`).all().map((r) => r.summary).join('\n');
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
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Windows may hold SQLite WAL handles briefly (EBUSY); the temp dir is harmless.
  }
});

const A = '/api/accounts/acc-A';

// ---------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------
describe('compute setup', () => {
  test('bootstraps owner, connects a credential and creates read-only users', async () => {
    expect((await owner.post('/api/auth/bootstrap', { email: 'cmp-owner@example.com', password: 'owner-password-123' })).status).toBe(201);
    const cred = await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN });
    expect(cred.status).toBe(201);
    const users: Array<[string, string, Record<string, unknown>]> = [
      ['cmp-viewer@example.com', 'viewer-password-1', { roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global' }],
      ['cmp-op@example.com', 'operator-password-1', { roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'account', scopeId: 'acc-A' }],
    ];
    for (const [email, password, binding] of users) {
      expect((await owner.post('/api/rbac/users', { email, password, bindings: [binding] })).status).toBe(201);
    }
    expect((await viewer.post('/api/auth/login', { email: 'cmp-viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
    expect((await operator.post('/api/auth/login', { email: 'cmp-op@example.com', password: 'operator-password-1' })).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------
// Capability denial: no `platform:write` → 403 and nothing reaches Cloudflare
// ---------------------------------------------------------------------------------------
describe('capability enforcement', () => {
  test('viewer and operator cannot write Workers or Pages', async () => {
    const mark = calls.length;
    const attempts: Array<[Client, string, string, unknown?]> = [
      [viewer, 'POST', `${A}/workers`, { name: 'blocked' }],
      [operator, 'POST', `${A}/workers`, { name: 'blocked' }],
      [viewer, 'DELETE', `${A}/workers/api-worker`],
      [operator, 'PUT', `${A}/workers/api-worker/secrets`, { name: 'X', value: 'y' }],
      [operator, 'PUT', `${A}/workers/api-worker/vars/X`, { type: 'plain_text', value: 'y' }],
      [viewer, 'PATCH', `${A}/workers/api-worker/settings`, { logpush: true }],
      [viewer, 'PUT', `${A}/workers/api-worker/schedules`, { crons: ['0 * * * *'] }],
      [viewer, 'POST', `${A}/workers/api-worker/deployments`, { versionId: 'v-1' }],
      [operator, 'POST', `${A}/pages`, { name: 'blocked', productionBranch: 'main' }],
      [viewer, 'DELETE', `${A}/pages/site`],
      [operator, 'PUT', `${A}/pages/site/env/production/X`, { type: 'secret_text', value: 'y' }],
      [viewer, 'POST', `${A}/pages/site/purge-build-cache`],
      [operator, 'POST', '/api/zones/zone-1/workers/routes', { pattern: 'alpha.com/x/*', script: 'api-worker' }],
    ];
    for (const [client, method, path, body] of attempts) {
      const res = await client.request(method, path, body);
      expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
    }
    expect(callsSince(mark).filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  test('reads stay available to the viewer', async () => {
    expect((await viewer.get(`${A}/workers`)).status).toBe(200);
    expect((await viewer.get(`${A}/pages`)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------
describe('pages projects', () => {
  test('list never asks Cloudflare for more than 10 projects per page', async () => {
    const mark = calls.length;
    const res = await viewer.get(`${A}/pages?perPage=25`);
    expect(res.status).toBe(200);
    expect(res.body.projects).toHaveLength(PAGES_PROJECTS_MAX_PER_PAGE);
    expect(res.body.resultInfo).toMatchObject({ page: 1, perPage: 10, totalCount: 13, totalPages: 2 });
    const call = callsSince(mark).find((c) => c.path === '/accounts/acc-A/pages/projects')!;
    expect(call.query.get('per_page')).toBe('10');

    const second = await viewer.get(`${A}/pages?page=2`);
    expect(second.status).toBe(200);
    expect(second.body.projects).toHaveLength(3);
    expect(calls.at(-1)!.query.get('per_page')).toBe('10');
    expect(calls.at(-1)!.query.get('page')).toBe('2');
  });

  test('project detail hides secret env values and analytics tokens', async () => {
    const res = await viewer.get(`${A}/pages/site`);
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(PAGES_SECRET);
    expect(res.text).not.toContain(ANALYTICS_TOKEN);
    expect(res.body.project.buildConfig).toEqual({
      buildCommand: 'npm run build', destinationDir: 'dist', rootDir: '', buildCaching: null, webAnalyticsTag: 'tag-1',
    });
    expect(res.body.project.deploymentConfigs.production.envVars).toEqual([
      { name: 'NODE_VERSION', type: 'plain_text', value: '22' },
      { name: 'STRIPE_KEY', type: 'secret_text', redacted: true },
    ]);
    expect(res.body.project.deploymentConfigs.production.bindings).toEqual([{ name: 'CACHE', type: 'kv_namespace' }]);
  });

  test('creates a direct-upload project and rejects invalid names', async () => {
    expect((await owner.post(`${A}/pages`, { name: 'Bad Name', productionBranch: 'main' })).status).toBe(400);
    const mark = calls.length;
    const res = await owner.post(`${A}/pages`, { name: 'docs', productionBranch: 'main' });
    expect(res.status).toBe(201);
    expect(res.body.project).toMatchObject({ name: 'docs', productionBranch: 'main', subdomain: 'docs.pages.dev' });
    const call = callsSince(mark).find((c) => c.method === 'POST')!;
    expect(call.body).toEqual({ name: 'docs', production_branch: 'main' });
    expect(auditRows('pages.project.create').at(-1)).toMatchObject({ status: 'ok', target_scope: 'account:acc-A' });
  });

  test('secret env vars are write-only and deleting sends null', async () => {
    const mark = calls.length;
    const put = await owner.put(`${A}/pages/site/env/production/API_KEY`, { type: 'secret_text', value: NEW_PAGES_SECRET });
    expect(put.status).toBe(200);
    expect(put.text).not.toContain(NEW_PAGES_SECRET);
    expect(put.text).not.toContain(PAGES_SECRET);
    expect(put.body.project.deploymentConfigs.production.envVars).toContainEqual({ name: 'API_KEY', type: 'secret_text', redacted: true });
    const patch = callsSince(mark).find((c) => c.method === 'PATCH')!;
    expect(patch.body).toEqual({ deployment_configs: { production: { env_vars: { API_KEY: { type: 'secret_text', value: NEW_PAGES_SECRET } } } } });

    const del = await owner.del(`${A}/pages/site/env/production/NODE_VERSION`);
    expect(del.status).toBe(200);
    expect(calls.at(-1)!.body).toEqual({ deployment_configs: { production: { env_vars: { NODE_VERSION: null } } } });
    expect(del.body.project.deploymentConfigs.production.envVars.map((v: any) => v.name)).not.toContain('NODE_VERSION');

    expect((await owner.put(`${A}/pages/site/env/staging/X`, { type: 'plain_text', value: 'v' })).status).toBe(400);
    expect(allAuditText()).not.toContain(NEW_PAGES_SECRET);
    expect(auditRows('pages.env.put').at(-1)!.summary).toContain('API_KEY');
  });

  test('settings update merges the build config so the analytics token is preserved', async () => {
    const mark = calls.length;
    const res = await owner.patch(`${A}/pages/site`, {
      productionBranch: 'release',
      buildConfig: { buildCommand: 'pnpm build' },
      deploymentConfigs: { preview: { compatibilityDate: '2026-05-01', compatibilityFlags: ['nodejs_compat'] } },
    });
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(ANALYTICS_TOKEN);
    const patch = callsSince(mark).find((c) => c.method === 'PATCH')!;
    expect(patch.body).toMatchObject({
      production_branch: 'release',
      build_config: { build_command: 'pnpm build', destination_dir: 'dist', web_analytics_token: ANALYTICS_TOKEN },
      deployment_configs: { preview: { compatibility_date: '2026-05-01', compatibility_flags: ['nodejs_compat'] } },
    });
    expect(res.body.project).toMatchObject({ productionBranch: 'release', buildConfig: { buildCommand: 'pnpm build' } });
    expect((await owner.patch(`${A}/pages/site`, {})).status).toBe(400);
  });

  test('deployments: list, retry, rollback, delete (force) and build logs', async () => {
    const list = await viewer.get(`${A}/pages/site/deployments?env=production`);
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(PAGES_SECRET);
    expect(calls.at(-1)!.query.get('env')).toBe('production');
    expect(list.body.deployments[0]).toMatchObject({ id: 'pdep-1', environment: 'production', trigger: { branch: 'main' } });

    expect((await owner.post(`${A}/pages/site/deployments/pdep-1/retry`)).body.deployment.id).toBe('pdep-1-retry');
    expect((await owner.post(`${A}/pages/site/deployments/pdep-1/rollback`)).body.deployment.id).toBe('pdep-1-rollback');
    const del = await owner.del(`${A}/pages/site/deployments/pdep-1?force=true`);
    expect(del.status).toBe(200);
    expect(calls.at(-1)!).toMatchObject({ method: 'DELETE', path: '/accounts/acc-A/pages/projects/site/deployments/pdep-1' });
    expect(calls.at(-1)!.query.get('force')).toBe('true');

    const logs = await viewer.get(`${A}/pages/site/deployments/pdep-1/logs`);
    expect(logs.body).toMatchObject({ total: 2, truncated: false, lines: [{ line: 'Cloning repository' }, { line: 'Success' }] });
    expect(auditRows('pages.deployment.rollback')).toHaveLength(1);
  });

  test('custom domains: list (≤ 25 per page), add, retry validation, delete', async () => {
    const list = await viewer.get(`${A}/pages/site/domains?perPage=100`);
    expect(list.status).toBe(200);
    expect(calls.at(-1)!.query.get('per_page')).toBe('25');
    expect(list.body.domains[0]).toMatchObject({
      name: 'www.alpha.com', status: 'pending', validation: { method: 'txt', txtName: '_cf-custom-hostname.www.alpha.com', txtValue: 'abc' },
    });
    expect((await owner.post(`${A}/pages/site/domains`, { name: 'not a domain' })).status).toBe(400);
    const add = await owner.post(`${A}/pages/site/domains`, { name: 'Shop.Alpha.com' });
    expect(add.status).toBe(201);
    expect(calls.at(-1)!.body).toEqual({ name: 'shop.alpha.com' });
    expect((await owner.patch(`${A}/pages/site/domains/www.alpha.com`)).body.domain.status).toBe('pending');
    expect((await owner.del(`${A}/pages/site/domains/shop.alpha.com`)).status).toBe(200);
    expect(auditRows('pages.domain.delete').at(-1)).toMatchObject({ status: 'ok' });
  });

  test('purges the build cache and deletes a project', async () => {
    expect((await owner.post(`${A}/pages/site/purge-build-cache`)).status).toBe(200);
    expect(calls.at(-1)!).toMatchObject({ method: 'POST', path: '/accounts/acc-A/pages/projects/site/purge_build_cache' });
    expect((await owner.del(`${A}/pages/docs`)).status).toBe(200);
    expect(projects.has('docs')).toBe(false);
    expect(auditRows('pages.project.delete').at(-1)).toMatchObject({ status: 'ok' });
  });
});

// ---------------------------------------------------------------------------------------
// Workers
// ---------------------------------------------------------------------------------------
describe('workers', () => {
  test('list includes the routes attached to each script', async () => {
    const res = await viewer.get(`${A}/workers`);
    expect(res.body.scripts[0]).toMatchObject({ id: 'api-worker', routes: [{ id: 'route-1', pattern: 'alpha.com/api/*' }] });
    expect((await viewer.get(`${A}/workers-subdomain`)).body).toEqual({ subdomain: 'acme' });
  });

  test('create refuses to overwrite an existing Worker', async () => {
    const mark = calls.length;
    const res = await owner.post(`${A}/workers`, { name: 'api-worker' });
    expect(res.status).toBe(409);
    expect(callsSince(mark).some((c) => c.method === 'PUT')).toBe(false);
    expect((await owner.post(`${A}/workers`, { name: 'Bad_Name' })).status).toBe(400);
  });

  test('creates a Hello World module Worker and enables workers.dev', async () => {
    const mark = calls.length;
    const res = await owner.post(`${A}/workers`, { name: 'hello', compatibilityDate: '2026-06-01' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ script: { id: 'hello' }, workersDev: true, workersDevError: null });
    const upload = callsSince(mark).find((c) => c.method === 'PUT' && c.path === '/accounts/acc-A/workers/scripts/hello')!;
    expect(upload.body.metadata).toEqual({ main_module: 'worker.js', compatibility_date: '2026-06-01' });
    const module = upload.parts!.find((p) => p.name === 'worker.js')!;
    expect(module.type).toBe('application/javascript+module');
    expect(module.text).toContain('export default');
    expect(callsSince(mark).find((c) => c.path.endsWith('/hello/subdomain'))!.body).toEqual({ enabled: true });
    expect(auditRows('workers.script.create').at(-1)).toMatchObject({ status: 'ok', target_scope: 'account:acc-A' });
  });

  test('plain variables are patched with every other binding inherited', async () => {
    const mark = calls.length;
    const res = await owner.put(`${A}/workers/api-worker/vars/REGION`, { type: 'plain_text', value: 'eu' });
    expect(res.status).toBe(200);
    const patch = callsSince(mark).find((c) => c.method === 'PATCH')!;
    expect(patch.path).toBe('/accounts/acc-A/workers/scripts/api-worker/settings');
    expect(patch.parts!.find((p) => p.name === 'settings')!.type).toStartWith('application/json');
    expect(patch.body.settings.bindings).toEqual([
      { type: 'inherit', name: 'API_BASE' },
      { type: 'inherit', name: 'FEATURES' },
      { type: 'inherit', name: 'API_TOKEN' },
      { type: 'inherit', name: 'CACHE' },
      { type: 'plain_text', name: 'REGION', text: 'eu' },
    ]);
    // The secret never travels through FlareHub, even though the PATCH carries the full binding list.
    expect(JSON.stringify(patch.body)).not.toContain(WORKER_SECRET);

    const updateJson = await owner.put(`${A}/workers/api-worker/vars/FEATURES`, { type: 'json', value: '{"beta":false}' });
    expect(updateJson.status).toBe(200);
    expect(calls.at(-1)!.body.settings.bindings).toContainEqual({ type: 'json', name: 'FEATURES', json: { beta: false } });
    expect((await owner.put(`${A}/workers/api-worker/vars/FEATURES`, { type: 'json', value: '{nope' })).status).toBe(400);
    expect((await owner.put(`${A}/workers/api-worker/vars/API_TOKEN`, { type: 'plain_text', value: 'x' })).status).toBe(409);

    const del = await owner.del(`${A}/workers/api-worker/vars/REGION`);
    expect(del.status).toBe(200);
    expect(calls.at(-1)!.body.settings.bindings.map((b: any) => b.name)).not.toContain('REGION');
    expect((await owner.del(`${A}/workers/api-worker/vars/CACHE`)).status).toBe(409);
  });

  test('secrets are write-only: forwarded once, never returned or audited', async () => {
    const mark = calls.length;
    const res = await owner.put(`${A}/workers/api-worker/secrets`, { name: 'WEBHOOK_KEY', value: NEW_WORKER_SECRET });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'WEBHOOK_KEY', type: 'secret_text' });
    expect(callsSince(mark).find((c) => c.method === 'PUT')!.body).toEqual({ name: 'WEBHOOK_KEY', text: NEW_WORKER_SECRET, type: 'secret_text' });

    const settings = await viewer.get(`${A}/workers/api-worker/settings`);
    expect(settings.text).not.toContain(NEW_WORKER_SECRET);
    expect(settings.text).not.toContain(WORKER_SECRET);
    expect(settings.body.secrets).toContainEqual({ name: 'WEBHOOK_KEY', type: 'secret_text' });
    expect(allAuditText()).not.toContain(NEW_WORKER_SECRET);

    expect((await owner.del(`${A}/workers/api-worker/secrets/WEBHOOK_KEY`)).status).toBe(200);
    expect(calls.at(-1)!).toMatchObject({ method: 'DELETE', path: '/accounts/acc-A/workers/scripts/api-worker/secrets/WEBHOOK_KEY' });
  });

  test('settings: runtime via versioned PATCH, observability merged into script-settings', async () => {
    const mark = calls.length;
    const res = await owner.patch(`${A}/workers/api-worker/settings`, {
      compatibilityDate: '2026-04-01',
      compatibilityFlags: ['nodejs_compat'],
      observability: { enabled: true, headSamplingRate: 0.5 },
      tailConsumers: ['tail-a', 'tail-b'],
      logpush: true,
    });
    expect(res.status).toBe(200);
    const writes = callsSince(mark).filter((c) => c.method === 'PATCH');
    expect(writes[0]!.body.settings).toEqual({ compatibility_date: '2026-04-01', compatibility_flags: ['nodejs_compat'] });
    expect(writes[1]!.body).toEqual({
      logpush: true,
      observability: { enabled: true, head_sampling_rate: 0.5, logs: { enabled: true, invocation_logs: true, destinations: ['dest-1'] } },
      tail_consumers: [{ service: 'tail-a', environment: 'production' }, { service: 'tail-b' }],
    });
    expect((await owner.patch(`${A}/workers/api-worker/settings`, { compatibilityDate: '01/02/2026' })).status).toBe(400);
    expect((await owner.patch(`${A}/workers/api-worker/settings`, {})).status).toBe(400);
  });

  test('deployments are newest first and a version can be redeployed at 100%', async () => {
    const list = await viewer.get(`${A}/workers/api-worker/deployments`);
    expect(list.body.deployments.map((d: any) => d.id)).toEqual(['dep-new', 'dep-old']);
    expect(list.body.deployments[0]).toMatchObject({ message: 'ship it', authorEmail: 'b@example.com', versions: [{ versionId: 'v-2', percentage: 100 }] });
    const versions = await viewer.get(`${A}/workers/api-worker/versions?perPage=10`);
    expect(versions.body.versions[1]).toMatchObject({ id: 'v-1', number: 1, source: 'wrangler', authorEmail: 'a@example.com' });
    expect(versions.body.hasMore).toBe(false);

    const deploy = await owner.post(`${A}/workers/api-worker/deployments`, { versionId: 'v-1', message: 'Rollback' });
    expect(deploy.status).toBe(201);
    expect(calls.at(-1)!.body).toEqual({
      strategy: 'percentage', versions: [{ version_id: 'v-1', percentage: 100 }], annotations: { 'workers/message': 'Rollback' },
    });
    expect(auditRows('workers.deployment.create').at(-1)).toMatchObject({ status: 'ok' });
  });

  test('code: reads multipart modules and re-uploads edited content', async () => {
    const res = await viewer.get(`${A}/workers/api-worker/content`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ format: 'modules', mainModule: 'worker.js', truncated: false, editable: true });
    expect(res.body.modules.map((m: any) => [m.name, m.contentType])).toEqual([
      ['worker.js', 'application/javascript+module'],
      ['util.js', 'application/javascript+module'],
    ]);
    expect(res.body.modules[1].content).toBe('export const x = 1;');

    const put = await owner.put(`${A}/workers/api-worker/content`, {
      format: 'modules',
      mainModule: 'worker.js',
      modules: res.body.modules.map((m: any) => ({ name: m.name, contentType: m.contentType, content: m.name === 'util.js' ? 'export const x = 2;' : m.content })),
    });
    expect(put.status).toBe(200);
    const upload = calls.at(-1)!;
    expect(upload).toMatchObject({ method: 'PUT', path: '/accounts/acc-A/workers/scripts/api-worker/content' });
    expect(upload.body.metadata).toEqual({ main_module: 'worker.js' });
    expect(upload.parts!.find((p) => p.name === 'util.js')).toMatchObject({ text: 'export const x = 2;', filename: 'util.js' });
    const bad = await owner.put(`${A}/workers/api-worker/content`, { format: 'modules', mainModule: 'missing.js', modules: [{ name: 'a.js', contentType: 'application/javascript+module', content: '' }] });
    expect(bad.status).toBe(400);
  });

  test('cron triggers replace the full list and are validated', async () => {
    expect((await viewer.get(`${A}/workers/api-worker/schedules`)).body.schedules).toEqual([{ cron: '*/30 * * * *', createdOn: null, modifiedOn: null }]);
    const res = await owner.put(`${A}/workers/api-worker/schedules`, { crons: ['0 3 * * *', '*/5  * * * *', '0 3 * * *'] });
    expect(res.status).toBe(200);
    expect(calls.at(-1)!.body).toEqual([{ cron: '0 3 * * *' }, { cron: '*/5 * * * *' }]);
    expect((await owner.put(`${A}/workers/api-worker/schedules`, { crons: ['every day'] })).status).toBe(400);
    expect(CronSchema.safeParse('0 0 * * MON').success).toBe(true);
    expect(CronSchema.safeParse('* * * *').success).toBe(false);
  });

  test('workers.dev toggle and custom domains', async () => {
    expect((await viewer.get(`${A}/workers/api-worker/subdomain`)).body).toEqual({ enabled: false, previewsEnabled: false });
    expect((await owner.post(`${A}/workers/api-worker/subdomain`, { enabled: true })).body.enabled).toBe(true);
    expect(auditRows('workers.subdomain.update').at(-1)!.summary).toContain('Enable');

    const domains = await viewer.get(`${A}/workers/api-worker/domains`);
    expect(calls.at(-1)!.query.get('service')).toBe('api-worker');
    expect(domains.body.domains).toEqual([expect.objectContaining({ id: 'dom-1', hostname: 'api.alpha.com', zoneName: 'alpha.com' })]);
    const attach = await owner.post(`${A}/workers/api-worker/domains`, { hostname: 'edge.alpha.com', zoneId: 'zone-1' });
    expect(attach.status).toBe(201);
    expect(calls.at(-1)!.body).toEqual({ hostname: 'edge.alpha.com', service: 'api-worker', zone_id: 'zone-1' });
    const id = attach.body.domain.id;
    expect((await owner.del(`${A}/workers/api-worker/domains/${id}`)).status).toBe(200);
    expect(workerDomains.has(id)).toBe(false);
  });

  test('zone routes: create, update, delete with audit', async () => {
    const created = await owner.post('/api/zones/zone-1/workers/routes', { pattern: 'alpha.com/v2/*', script: 'api-worker' });
    expect(created.status).toBe(201);
    expect(calls.at(-1)!.body).toEqual({ pattern: 'alpha.com/v2/*', script: 'api-worker' });
    const id = created.body.route.id;
    const updated = await owner.put(`/api/zones/zone-1/workers/routes/${id}`, { pattern: 'alpha.com/v3/*', script: null });
    expect(updated.status).toBe(200);
    expect(calls.at(-1)!.body).toEqual({ pattern: 'alpha.com/v3/*' });
    expect((await owner.post('/api/zones/zone-1/workers/routes', { pattern: 'alpha.com/ bad' })).status).toBe(400);
    expect((await owner.del(`/api/zones/zone-1/workers/routes/${id}`)).status).toBe(200);
    expect(zoneRoutes.has(id)).toBe(false);
    expect(auditRows('workers.route.create').at(-1)).toMatchObject({ status: 'ok', target_scope: 'zone:zone-1' });
    expect(auditRows('workers.route.delete')).toHaveLength(1);
  });

  test('deletes a Worker', async () => {
    const res = await owner.del(`${A}/workers/hello`);
    expect(res.status).toBe(200);
    expect(workers.has('hello')).toBe(false);
    expect(auditRows('workers.script.delete').at(-1)).toMatchObject({ status: 'ok' });
    // Cloudflare errors are forwarded (and audited as failures).
    expect((await owner.del(`${A}/workers/hello`)).status).toBe(502);
    expect(auditRows('workers.script.delete').at(-1)).toMatchObject({ status: 'error' });
  });
});
