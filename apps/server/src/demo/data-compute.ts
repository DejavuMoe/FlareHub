import { catalogFor, type DemoAccount, type DemoAccountKey, type DemoCatalog } from './data';
import { daysAgo, daysAhead, hex, isoAgo, ms, randInt, uuid } from './util';

/**
 * Seed data and state shapes of the compute area (Workers and Pages). Resource identities
 * (script names, routes, custom domains, crons, project names, bound KV / D1 / R2 resources)
 * come from the cross-product catalogue in `data.ts`; this module adds everything else: source
 * code, bindings, version and deployment history, build logs.
 */

// =======================================================================================
// State shapes
// =======================================================================================

export interface WorkerModule {
  name: string;
  /** Declared part type, e.g. `application/javascript+module` or `application/wasm`. */
  contentType: string;
  data: Uint8Array;
}

export interface WorkerBinding {
  name: string;
  type: string;
  [key: string]: unknown;
}

/** Everything a Worker version pins: code, runtime settings and bindings. */
export interface WorkerSnapshot {
  format: 'modules' | 'service-worker';
  mainModule: string;
  modules: WorkerModule[];
  handlers: string[];
  compatibilityDate: string;
  compatibilityFlags: string[];
  usageModel: string;
  bindings: WorkerBinding[];
}

export interface WorkerVersionState {
  id: string;
  number: number;
  createdOn: string;
  authorEmail: string;
  source: string;
  message: string | null;
  tag: string | null;
  triggeredBy: string;
  /** Versions created at runtime keep their own snapshot; seeded ones share the script baseline. */
  snapshot?: WorkerSnapshot;
}

export interface WorkerDeploymentState {
  id: string;
  createdOn: string;
  source: string;
  authorEmail: string;
  message: string | null;
  triggeredBy: string;
  versions: Array<{ version_id: string; percentage: number }>;
}

export interface WorkerScriptState extends WorkerSnapshot {
  name: string;
  createdOn: string;
  modifiedOn: string;
  etag: string;
  logpush: boolean;
  /** `{}` (default placement) or `{ mode: 'smart' }`. */
  placement: Record<string, unknown>;
  observability: Record<string, unknown>;
  tailConsumers: Array<Record<string, unknown>>;
  limits: Record<string, unknown> | null;
  tags: string[];
  hasAssets: boolean;
  lastDeployedFrom: string;
  schedules: Array<{ cron: string; created_on: string; modified_on: string }>;
  subdomain: { enabled: boolean; previewsEnabled: boolean };
  /** Newest first. */
  versions: WorkerVersionState[];
  /** Newest first; the first entry is the active deployment. */
  deployments: WorkerDeploymentState[];
  /** Snapshot shared by the seeded versions (what a rollback to one of them restores). */
  baseline: WorkerSnapshot;
}

export interface WorkerRouteState {
  id: string;
  pattern: string;
  /** Null for a route that disables Workers on the pattern. */
  script: string | null;
}

export interface WorkerDomainState {
  id: string;
  hostname: string;
  service: string;
  zoneId: string;
  zoneName: string;
  certId: string;
}

export type PagesEnvName = 'production' | 'preview';
export type PagesOutcome = 'success' | 'failure' | 'active' | 'canceled' | 'skipped';

export interface PagesStage {
  name: string;
  started_on: string | null;
  ended_on: string | null;
  status: string;
}

export interface PagesDeploymentState {
  id: string;
  shortId: string;
  environment: PagesEnvName;
  url: string;
  createdOn: string;
  trigger: { type: string; branch: string; commitHash: string; commitMessage: string; commitDirty: boolean };
  outcome: PagesOutcome;
  /** Stage a failed build stopped in. */
  failedStage: 'build' | 'deploy';
  stages: PagesStage[];
  skipReason: string | null;
  aliases: string[];
  /** Builds started at runtime finish successfully once this wall-clock time has passed. */
  completesAt: number | null;
}

export interface PagesDomainState {
  id: string;
  name: string;
  status: string;
  createdOn: string;
  certificateAuthority: string | null;
  zoneTag: string | null;
  validation: { status: string; method: string; txt_name?: string; txt_value?: string; error_message?: string };
  verification: { status: string; error_message?: string };
}

export interface PagesProjectState {
  id: string;
  name: string;
  subdomain: string;
  productionBranch: string;
  createdOn: string;
  /** Git integration (`{ type, config }`); null for Direct Upload projects. */
  source: { type: string; config: Record<string, unknown> } | null;
  framework: string;
  usesFunctions: boolean;
  buildConfig: Record<string, unknown>;
  /** Raw Cloudflare shape per environment (`env_vars`, `kv_namespaces`, `compatibility_date` …). */
  deploymentConfigs: Record<PagesEnvName, Record<string, any>>;
  domains: PagesDomainState[];
  /** Newest first. */
  deployments: PagesDeploymentState[];
  /** Deployment serving production traffic. */
  canonicalId: string | null;
  /** Routes printed by the fake build log. */
  logRoutes: string[];
}

export interface ComputeState {
  /** Account-level `<subdomain>.workers.dev`; null when the account never registered one. */
  workersSubdomain: string | null;
  scripts: Map<string, WorkerScriptState>;
  /** Zone id → Worker routes of that zone. */
  routes: Map<string, WorkerRouteState[]>;
  domains: WorkerDomainState[];
  projects: Map<string, PagesProjectState>;
}

// =======================================================================================
// Small helpers
// =======================================================================================

const utf8 = new TextEncoder();
/** Template tag for embedded source code: keeps backslashes verbatim. */
const js = String.raw;
/** Calendar date `days` before the demo started (compatibility dates). */
const dateAgo = (days: number) => daysAgo(days).slice(0, 10);
const hoursAgoIso = (hours: number, extraMs = 0) => isoAgo(ms.hours(hours) - extraMs);

export const MODULE_TYPE = 'application/javascript+module';
export const SERVICE_WORKER_TYPE = 'application/javascript';

export function textModule(name: string, source: string, contentType = MODULE_TYPE): WorkerModule {
  return { name, contentType, data: utf8.encode(source.replace(/^\n/, '')) };
}

/** Email recorded on versions and deployments made through the API token of an account. */
export function apiAuthor(account: DemoAccount): string {
  if (account.credential.email) return account.credential.email;
  return account.key === 'northwind' ? 'riley@northwind.example' : `api-token@${account.zones[0]?.name ?? 'demo.example'}`;
}

export function snapshotOf(script: WorkerSnapshot): WorkerSnapshot {
  return structuredClone({
    format: script.format,
    mainModule: script.mainModule,
    modules: script.modules,
    handlers: script.handlers,
    compatibilityDate: script.compatibilityDate,
    compatibilityFlags: script.compatibilityFlags,
    usageModel: script.usageModel,
    bindings: script.bindings,
  });
}

export function scriptEtag(name: string, modifiedOn: string): string {
  return hex(`etag:${name}:${modifiedOn}`, 64);
}

// =======================================================================================
// Workers: source code
// =======================================================================================

const STOREFRONT_INDEX = js`
import { Router } from './router.js';
import { cartTotals } from './lib/cart.js';

const router = new Router();

router.get('/api/products', async (request, env) => {
  const { results } = await env.DB.prepare(
    'SELECT sku, name, price_cents, stock FROM products WHERE active = 1 ORDER BY name LIMIT 50'
  ).all();
  return Response.json({ products: results }, { headers: { 'Cache-Control': 'public, max-age=60' } });
});

router.get('/api/cart', async (request, env) => {
  const session = await env.SESSIONS.get(sessionKey(request), 'json');
  return Response.json(cartTotals(session?.items ?? [], env.CURRENCY));
});

router.post('/api/checkout', async (request, env, ctx) => {
  // edge-auth answers 200 with the customer id when the session cookie is valid.
  const auth = await env.AUTH.fetch(new Request('https://auth.internal/verify', { headers: request.headers }));
  if (!auth.ok) return Response.json({ error: 'Sign in to check out' }, { status: 401 });

  const order = await request.json();
  const { meta } = await env.DB.prepare('INSERT INTO orders (customer_id, total_cents, status) VALUES (?, ?, ?)')
    .bind(order.customerId, order.totalCents, 'pending')
    .run();
  ctx.waitUntil(env.ORDER_EVENTS.send({ type: 'order.created', orderId: meta.last_row_id }));
  return Response.json({ orderId: meta.last_row_id }, { status: 201 });
});

function sessionKey(request) {
  const cookie = request.headers.get('Cookie') ?? '';
  return 'session:' + (/nw_session=([a-f0-9]+)/.exec(cookie)?.[1] ?? 'anonymous');
}

export default {
  async fetch(request, env, ctx) {
    const flags = (await env.FLAGS.get('storefront', 'json')) ?? {};
    if (flags.maintenance) {
      return new Response('Back soon', { status: 503, headers: { 'Retry-After': '120' } });
    }
    return router.handle(request, env, ctx);
  },
};
`;

const STOREFRONT_ROUTER = js`
/** Minimal method + path router: exact paths and a trailing wildcard. */
export class Router {
  routes = [];

  get(path, handler) {
    return this.add('GET', path, handler);
  }

  post(path, handler) {
    return this.add('POST', path, handler);
  }

  add(method, path, handler) {
    this.routes.push({ method, path, handler });
    return this;
  }

  handle(request, env, ctx) {
    const { pathname } = new URL(request.url);
    const match = this.routes.find((r) => r.method === request.method && matches(r.path, pathname));
    if (!match) return Response.json({ error: 'Not found' }, { status: 404 });
    return match.handler(request, env, ctx);
  }
}

function matches(pattern, pathname) {
  return pattern.endsWith('*') ? pathname.startsWith(pattern.slice(0, -1)) : pattern === pathname;
}
`;

const STOREFRONT_CART = js`
const FREE_SHIPPING_FROM_CENTS = 7500;
const FLAT_SHIPPING_CENTS = 695;

/** Sums a cart and returns the totals shown on the storefront. */
export function cartTotals(items, currency = 'USD') {
  const subtotalCents = items.reduce((sum, item) => sum + item.priceCents * item.quantity, 0);
  const shippingCents = subtotalCents === 0 || subtotalCents >= FREE_SHIPPING_FROM_CENTS ? 0 : FLAT_SHIPPING_CENTS;
  return {
    currency,
    items,
    subtotalCents,
    shippingCents,
    totalCents: subtotalCents + shippingCents,
  };
}
`;

const EDGE_AUTH = js`
const encoder = new TextEncoder();

async function verifySession(token, secret) {
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify('HMAC', key, base64UrlDecode(signature), encoder.encode(payload));
  if (!valid) return null;
  const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)));
  return claims.exp * 1000 > Date.now() ? claims : null;
}

function base64UrlDecode(value) {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const token = /(?:^|; )nw_session=([^;]+)/.exec(request.headers.get('Cookie') ?? '')?.[1];
    const claims = token ? await verifySession(token, env.JWT_SIGNING_KEY) : null;

    // Service-binding callers (storefront-api) only need a verdict.
    if (url.pathname === '/verify') {
      return claims ? Response.json({ sub: claims.sub, roles: claims.roles }) : new Response('Unauthorized', { status: 401 });
    }

    if (!claims || !env.ALLOWED_AUDIENCES.includes(claims.aud)) {
      const login = new URL('/login', env.ISSUER);
      login.searchParams.set('return_to', url.toString());
      return Response.redirect(login.toString(), 302);
    }

    if (await env.SESSIONS.get('revoked:' + claims.sid)) {
      return new Response('Session revoked', { status: 401 });
    }

    const upstream = new Request(request);
    upstream.headers.set('X-Northwind-User', claims.sub);
    return fetch(upstream);
  },
};
`;

const IMAGE_RESIZER = js`
import resizeModule from './resize.wasm';

const WIDTHS = [320, 640, 960, 1280, 1920, 2560];

function pickWidth(requested, max) {
  const wanted = Math.min(Number(requested) || max, max);
  return WIDTHS.find((width) => width >= wanted) ?? max;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const width = pickWidth(url.searchParams.get('w'), Number(env.MAX_WIDTH));
    const accept = request.headers.get('Accept') ?? '';
    const format = env.ALLOWED_FORMATS.find((candidate) => accept.includes('image/' + candidate)) ?? 'jpeg';
    const cacheKey = new Request(url.origin + url.pathname + '?w=' + width + '&f=' + format);

    const cached = await caches.default.match(cacheKey);
    if (cached) return cached;

    const original = await env.IMAGES.get(url.pathname.slice(1));
    if (!original) return new Response('Image not found', { status: 404 });

    const { instance } = await WebAssembly.instantiate(resizeModule);
    const resized = resize(instance, await original.arrayBuffer(), width, format);
    const response = new Response(resized, {
      headers: { 'Content-Type': 'image/' + format, 'Cache-Control': 'public, max-age=31536000, immutable' },
    });
    ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
    return response;
  },
};

function resize(instance, input, width, format) {
  const { memory, alloc, resize_image, result_ptr, result_len } = instance.exports;
  const ptr = alloc(input.byteLength);
  new Uint8Array(memory.buffer, ptr, input.byteLength).set(new Uint8Array(input));
  resize_image(ptr, input.byteLength, width, format === 'avif' ? 2 : format === 'webp' ? 1 : 0);
  return new Uint8Array(memory.buffer, result_ptr(), result_len()).slice();
}
`;

/** Stand-in for the compiled codec: the Wasm magic number and version followed by filler bytes. */
function fakeWasm(): Uint8Array {
  const filler = Buffer.from(hex('wasm:image-resizer', 2 * 2040), 'hex');
  return new Uint8Array(Buffer.concat([Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]), filler]));
}

const ORDER_WEBHOOKS = js`
const encoder = new TextEncoder();

async function signatureIsValid(request, body, secret) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
  const expected = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return request.headers.get('X-Carrier-Signature') === expected;
}

export default {
  // Carriers and the payment provider call this endpoint; events are queued and acknowledged fast.
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const body = await request.text();
    if (!(await signatureIsValid(request, body, env.WEBHOOK_SIGNING_SECRET))) {
      env.METRICS.writeDataPoint({ blobs: ['rejected'], indexes: ['signature'] });
      return new Response('Invalid signature', { status: 401 });
    }
    await env.ORDER_EVENTS.send(JSON.parse(body));
    return new Response(null, { status: 202 });
  },

  async queue(batch, env) {
    for (const message of batch.messages) {
      const event = message.body;
      try {
        await env.DB.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?')
          .bind(event.status, new Date().toISOString(), event.orderId)
          .run();
        message.ack();
      } catch (err) {
        // Give up on poison messages instead of blocking the batch forever.
        if (message.attempts >= Number(env.RETRY_LIMIT)) message.ack();
        else message.retry({ delaySeconds: 30 * message.attempts });
      }
    }
  },
};
`;

const GEO_REDIRECT = js`
// Legacy service-worker script: sends first-time visitors to their regional storefront.
// Bindings are globals in this format: CONFIG (KV), DEFAULT_LOCALE, LOCALE_MAP.

addEventListener('fetch', (event) => {
  event.respondWith(handle(event.request));
});

async function handle(request) {
  const url = new URL(request.url);
  const cookie = request.headers.get('Cookie') || '';
  if (url.pathname !== '/' || cookie.includes('nw_locale=')) {
    return fetch(request);
  }

  const country = (request.cf && request.cf.country) || 'XX';
  const locale = LOCALE_MAP[country] || DEFAULT_LOCALE;
  const paused = await CONFIG.get('geo-redirect:paused');
  if (paused === 'true' || locale === DEFAULT_LOCALE) {
    return fetch(request);
  }

  return new Response(null, {
    status: 302,
    headers: {
      Location: url.origin + '/' + locale + '/',
      'Set-Cookie': 'nw_locale=' + locale + '; Path=/; Max-Age=2592000; SameSite=Lax',
      Vary: 'CF-IPCountry',
    },
  });
}
`;

const NIGHTLY_REPORTS = js`
export default {
  // 03:00 UTC: full daily report. Every 15 minutes: roll the request counters up.
  async scheduled(controller, env, ctx) {
    if (controller.cron === '0 3 * * *') ctx.waitUntil(dailyReport(env, new Date(controller.scheduledTime)));
    else ctx.waitUntil(rollUpCounters(env));
  },

  // Tail events from storefront-api feed the error-rate section of the report.
  async tail(events, env) {
    const failures = events.filter((event) => event.outcome !== 'ok').length;
    if (!failures) return;
    await env.ANALYTICS.prepare('INSERT INTO worker_failures (bucket, failures) VALUES (?, ?)')
      .bind(new Date().toISOString().slice(0, 13), failures)
      .run();
  },
};

async function dailyReport(env, day) {
  const date = new Date(day.getTime() - 86400000).toISOString().slice(0, 10);
  const { results } = await env.ORDERS.prepare(
    'SELECT status, COUNT(*) AS orders, SUM(total_cents) AS revenue_cents FROM orders WHERE date(created_at) = ? GROUP BY status'
  ).bind(date).all();

  const rows = results.map((row) => [row.status, row.orders, row.revenue_cents].join(','));
  const csv = ['status,orders,revenue_cents', ...rows].join('\n');
  await env.REPORTS.put('reports/daily/' + date + '.csv', csv, { httpMetadata: { contentType: 'text/csv' } });
  await env.LOGS.put('report-runs/' + date + '.json', JSON.stringify({ date, rows: rows.length, finishedAt: new Date().toISOString() }));

  await fetch(env.REPORT_WEBHOOK_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.REPORT_WEBHOOK_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ date, recipients: env.REPORT_RECIPIENTS.split(',') }),
  });
}

async function rollUpCounters(env) {
  await env.ANALYTICS.prepare(
    "INSERT INTO request_rollups (bucket, requests) SELECT strftime('%Y-%m-%dT%H:%M', ts), COUNT(*) FROM events WHERE ts > datetime('now', '-15 minutes') GROUP BY 1"
  ).run();
}
`;

const PORTFOLIO_ROUTER = js`
const CACHE_TTL_SECONDS = 300;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const slug = url.pathname.replace(/^\/work\/?/, '').replace(/\/$/, '') || 'index';

    const cached = await env.CACHE.get('work:' + slug, { type: 'text' });
    if (cached) return html(cached, 'HIT');

    const object = await env.MEDIA.get('work/' + slug + '/index.html');
    if (!object) return Response.redirect('https://' + env.CANONICAL_HOST + '/work/', 302);

    const body = await object.text();
    ctx.waitUntil(env.CACHE.put('work:' + slug, body, { expirationTtl: CACHE_TTL_SECONDS }));
    return html(body, 'MISS');
  },
};

function html(body, cacheStatus) {
  return new Response(body, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Portfolio-Cache': cacheStatus },
  });
}
`;

const CONTACT_FORM = js`
export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const form = await request.formData();
    const inquiry = {
      name: String(form.get('name') ?? '').slice(0, 120),
      email: String(form.get('email') ?? '').slice(0, 254),
      body: String(form.get('message') ?? '').slice(0, 4000),
    };
    if (!inquiry.email.includes('@') || !inquiry.body) {
      return Response.json({ error: 'Invalid submission' }, { status: 422 });
    }

    await env.CMS.prepare('INSERT INTO inquiries (name, email, body, received_at) VALUES (?, ?, ?, ?)')
      .bind(inquiry.name, inquiry.email, inquiry.body, new Date().toISOString())
      .run();
    return Response.redirect(env.THANK_YOU_URL, 303);
  },

  // Mondays 08:00 UTC: mail a digest of last week's inquiries to the studio.
  async scheduled(controller, env) {
    const { results } = await env.CMS.prepare(
      "SELECT name, email, received_at FROM inquiries WHERE received_at > datetime('now', '-7 days') ORDER BY received_at"
    ).all();
    if (!results.length) return;
    await fetch(env.MAIL_API_URL, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.MAIL_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: env.NOTIFY_ADDRESS, subject: 'Weekly inquiries: ' + results.length, inquiries: results }),
    });
  },
};
`;

/** Starter used for catalogue Workers without a dedicated seed (keeps the demo booting). */
export const HELLO_WORLD = js`
export default {
  async fetch(request, env, ctx) {
    return new Response('Hello World!');
  },
};
`;

// =======================================================================================
// Workers: seeds
// =======================================================================================

interface CommitSeed {
  /** Hours before the demo started. */
  hoursAgo: number;
  author: string;
  source: 'wrangler' | 'dash' | 'api';
  message?: string;
  tag?: string;
  /** `secret` for a secret change; code uploads otherwise. */
  triggeredBy?: string;
  /** Uploaded but never deployed. */
  undeployed?: boolean;
  /** Gradual rollout: share of traffic on this version (the rest stays on the previous one). */
  rollout?: number;
}

interface WorkerSeed {
  handlers: string[];
  format?: 'service-worker';
  usageModel?: string;
  /** Age of the compatibility date in days. */
  compatDaysAgo: number;
  compatFlags?: string[];
  smartPlacement?: boolean;
  logpush?: boolean;
  /** Workers Logs head sampling rate; omitted = observability off. */
  observability?: number;
  tailConsumers?: string[];
  cpuMs?: number;
  /** workers.dev route and preview URLs. */
  workersDev?: [enabled: boolean, previews: boolean];
  mainModule: string;
  modules: WorkerModule[];
  bindings: WorkerBinding[];
  /** Oldest first; each commit is one version (and normally one deployment). */
  history: CommitSeed[];
}

function commit(daysBack: number, author: string, source: CommitSeed['source'], message?: string, extra: Partial<CommitSeed> = {}): CommitSeed {
  return { hoursAgo: daysBack * 24, author, source, message, ...extra };
}

/** Binding builders that resolve catalogue resources (and fail loudly when one is missing). */
function bindingsFor(catalog: DemoCatalog) {
  const need = <T>(value: T | undefined, what: string): T => {
    if (value === undefined) throw new Error(`Demo catalogue has no ${what}`);
    return value;
  };
  return {
    kv: (name: string, title: string): WorkerBinding => ({
      type: 'kv_namespace',
      name,
      namespace_id: need(catalog.kv.find((ns) => ns.title === title), `KV namespace '${title}'`).id,
    }),
    d1: (name: string, database: string): WorkerBinding => ({
      type: 'd1',
      name,
      id: need(catalog.d1.find((db) => db.name === database), `D1 database '${database}'`).uuid,
    }),
    r2: (name: string, bucket: string): WorkerBinding => ({
      type: 'r2_bucket',
      name,
      bucket_name: need(catalog.r2.find((b) => b.name === bucket), `R2 bucket '${bucket}'`).name,
    }),
    service: (name: string, service: string): WorkerBinding => ({
      type: 'service',
      name,
      service: need(catalog.workers.find((w) => w.name === service), `Worker '${service}'`).name,
      environment: 'production',
    }),
  };
}

const text = (name: string, value: string): WorkerBinding => ({ type: 'plain_text', name, text: value });
const json = (name: string, value: unknown): WorkerBinding => ({ type: 'json', name, json: value });
/** Secret values are write-only: the fake never stores them. */
const secret = (name: string): WorkerBinding => ({ type: 'secret_text', name });

const NW = {
  riley: 'riley@northwind.example',
  sam: 'sam.okafor@northwind.example',
  mei: 'mei.tanaka@northwind.example',
  ci: 'ci-deploy@northwind.example',
};
const AU = { lena: 'lena@aurora-studio.example', bot: 'deploy-bot@aurora-studio.example' };

function northwindWorkers(catalog: DemoCatalog): Record<string, WorkerSeed> {
  const b = bindingsFor(catalog);
  return {
    'storefront-api': {
      handlers: ['fetch'],
      compatDaysAgo: 41,
      compatFlags: ['nodejs_compat'],
      observability: 0.25,
      tailConsumers: ['nightly-reports'],
      workersDev: [true, true],
      mainModule: 'index.js',
      modules: [
        textModule('index.js', STOREFRONT_INDEX),
        textModule('router.js', STOREFRONT_ROUTER),
        textModule('lib/cart.js', STOREFRONT_CART),
      ],
      bindings: [
        text('ENVIRONMENT', 'production'),
        text('CURRENCY', 'USD'),
        text('API_BASE_URL', 'https://api.northwind.example'),
        text(
          'CORS_ALLOWED_ORIGINS',
          'https://northwind.example,https://www.northwind.example,https://northwind-shop.example,https://www.northwind-shop.example,https://docs.northwind.example,https://northwind-storefront.pages.dev,https://launch-countdown.pages.dev'
        ),
        json('RATE_LIMITS', {
          anonymous: { requestsPerMinute: 60, burst: 20 },
          customer: { requestsPerMinute: 300, burst: 60 },
          partner: { requestsPerMinute: 1200, burst: 200 },
        }),
        secret('PAYMENT_API_KEY'),
        secret('SESSION_ENCRYPTION_KEY'),
        b.kv('SESSIONS', 'storefront-sessions'),
        b.kv('FLAGS', 'feature-flags'),
        b.d1('DB', 'orders-db'),
        b.r2('ASSETS', 'northwind-assets'),
        b.service('AUTH', 'edge-auth'),
        { type: 'queue', name: 'ORDER_EVENTS', queue_name: 'order-events' },
      ],
      history: [
        commit(96, NW.mei, 'wrangler', 'Initial storefront API: products and cart'),
        commit(88, NW.mei, 'wrangler', 'Add checkout endpoint backed by orders-db'),
        commit(80, NW.sam, 'wrangler', 'Verify sessions through the edge-auth service binding'),
        commit(71, NW.ci, 'wrangler', 'Release v1.3.0', { tag: 'v1.3.0' }),
        commit(60, NW.mei, 'wrangler', 'Cache product listings for 60 seconds'),
        commit(52, NW.sam, 'dash', 'Hotfix: answer 503 with Retry-After while the maintenance flag is on'),
        commit(41, NW.ci, 'wrangler', 'Release v1.4.0', { tag: 'v1.4.0' }),
        commit(33, NW.mei, 'wrangler', 'Publish order.created events to the order-events queue'),
        commit(24, NW.ci, 'wrangler', 'Release v1.5.0', { tag: 'v1.5.0' }),
        commit(15, NW.sam, 'wrangler', 'Raise the free shipping threshold to 75.00'),
        commit(
          9,
          NW.ci,
          'wrangler',
          'Release v1.5.1: fix rounding of cart totals when a discount code and free shipping are combined, and stop double-counting gift cards in the subtotal (SHOP-2291, SHOP-2304)',
          { tag: 'v1.5.1' }
        ),
        commit(4, NW.mei, 'wrangler', 'Experiment: one-page checkout behind the checkout_v2 flag', { undeployed: true }),
        commit(2, NW.riley, 'dash', undefined, { triggeredBy: 'secret' }),
        { hoursAgo: 26, author: NW.ci, source: 'wrangler', message: 'Release v1.6.0: gradual rollout, 10% first', tag: 'v1.6.0', rollout: 10 },
      ],
    },
    'edge-auth': {
      handlers: ['fetch'],
      compatDaysAgo: 77,
      compatFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      smartPlacement: true,
      observability: 1,
      workersDev: [false, false],
      mainModule: 'worker.js',
      modules: [textModule('worker.js', EDGE_AUTH)],
      bindings: [
        text('ISSUER', 'https://auth.northwind.example'),
        text('SESSION_TTL_SECONDS', '86400'),
        json('ALLOWED_AUDIENCES', ['storefront', 'docs', 'partner-portal']),
        secret('JWT_SIGNING_KEY'),
        secret('OIDC_CLIENT_SECRET'),
        { type: 'secret_key', name: 'COOKIE_SIGNING_KEY', format: 'raw', algorithm: { name: 'HMAC', hash: 'SHA-256' }, usages: ['sign', 'verify'] },
        b.kv('SESSIONS', 'storefront-sessions'),
        b.kv('CONFIG', 'edge-config'),
      ],
      history: [
        commit(150, NW.sam, 'wrangler', 'Session verification worker'),
        commit(131, NW.sam, 'wrangler', 'Redirect unauthenticated visitors to the login page'),
        commit(104, NW.sam, 'wrangler', 'Expose /verify for service bindings'),
        commit(77, NW.ci, 'wrangler', 'Rename the session cookie to nw_session'),
        commit(58, NW.sam, 'dash', 'Check the revocation list in KV'),
        commit(37, NW.ci, 'wrangler', 'Shorten the session lifetime to 24 hours'),
        commit(19, NW.riley, 'dash', undefined, { triggeredBy: 'secret' }),
        commit(6, NW.ci, 'wrangler', 'Forward the user id header to the origin'),
        { hoursAgo: 5, author: NW.sam, source: 'wrangler', message: 'Accept tokens signed with the rotated key' },
      ],
    },
    'image-resizer': {
      handlers: ['fetch'],
      compatDaysAgo: 160,
      cpuMs: 200,
      workersDev: [true, false],
      mainModule: 'index.js',
      modules: [textModule('index.js', IMAGE_RESIZER), { name: 'resize.wasm', contentType: 'application/wasm', data: fakeWasm() }],
      bindings: [
        text('MAX_WIDTH', '2560'),
        json('ALLOWED_FORMATS', ['avif', 'webp', 'jpeg', 'png']),
        b.r2('IMAGES', 'northwind-assets'),
      ],
      history: [
        commit(210, NW.mei, 'wrangler', 'Resize images from R2 with a Wasm codec'),
        commit(160, NW.mei, 'wrangler', 'Negotiate AVIF and WebP from the Accept header'),
        commit(70, NW.mei, 'wrangler', 'Snap requested widths to the standard breakpoints'),
        commit(12, NW.ci, 'wrangler', 'Raise the maximum width to 2560px for retina hero images'),
      ],
    },
    'order-webhooks': {
      handlers: ['fetch', 'queue'],
      compatDaysAgo: 50,
      compatFlags: ['nodejs_compat'],
      logpush: true,
      observability: 0.5,
      workersDev: [false, false],
      mainModule: 'index.js',
      modules: [textModule('index.js', ORDER_WEBHOOKS)],
      bindings: [
        text('RETRY_LIMIT', '5'),
        text(
          'CARRIER_ALLOWED_SOURCES',
          '192.0.2.0/27,192.0.2.64/27,198.51.100.0/26,198.51.100.128/25,203.0.113.16/28,203.0.113.96/27,2001:db8:c0de::/48,2001:db8:feed:10::/60,2001:db8:feed:20::/60'
        ),
        secret('WEBHOOK_SIGNING_SECRET'),
        secret('CARRIER_API_TOKEN'),
        b.d1('DB', 'orders-db'),
        { type: 'queue', name: 'ORDER_EVENTS', queue_name: 'order-events' },
        { type: 'analytics_engine', name: 'METRICS', dataset: 'order_webhook_metrics' },
      ],
      history: [
        commit(64, NW.sam, 'wrangler', 'Carrier webhook receiver'),
        commit(50, NW.sam, 'wrangler', 'Queue events instead of writing to D1 inline'),
        commit(29, NW.ci, 'wrangler', 'Retry failed updates with backoff'),
        commit(8, NW.sam, 'dash', 'Count rejected signatures in Analytics Engine'),
        commit(3, NW.ci, 'wrangler', 'Acknowledge poison messages after the retry limit'),
      ],
    },
    'geo-redirect': {
      handlers: ['fetch'],
      format: 'service-worker',
      usageModel: 'bundled',
      compatDaysAgo: 900,
      workersDev: [false, false],
      mainModule: 'worker.js',
      modules: [textModule('worker.js', GEO_REDIRECT, SERVICE_WORKER_TYPE)],
      bindings: [
        text('DEFAULT_LOCALE', 'en'),
        json('LOCALE_MAP', { DE: 'de', AT: 'de', CH: 'de', FR: 'fr', BE: 'fr', ES: 'es', MX: 'es', JP: 'ja', BR: 'pt' }),
        b.kv('CONFIG', 'edge-config'),
      ],
      history: [
        commit(900, NW.riley, 'dash'),
        commit(380, NW.riley, 'dash', 'Respect the nw_locale cookie'),
      ],
    },
    'nightly-reports': {
      handlers: ['scheduled', 'tail'],
      compatDaysAgo: 22,
      compatFlags: ['nodejs_compat'],
      observability: 1,
      cpuMs: 30_000,
      workersDev: [false, false],
      mainModule: 'index.js',
      modules: [textModule('index.js', NIGHTLY_REPORTS)],
      bindings: [
        text('REPORT_TIMEZONE', 'UTC'),
        text('REPORT_WEBHOOK_URL', 'https://intranet.northwind.example/hooks/reports'),
        text(
          'REPORT_RECIPIENTS',
          'finance@northwind.example,operations@northwind.example,warehouse-leads@northwind.example,riley@northwind.example,sam.okafor@northwind.example,mei.tanaka@northwind.example'
        ),
        secret('REPORT_WEBHOOK_TOKEN'),
        b.d1('ANALYTICS', 'analytics-events'),
        b.d1('ORDERS', 'orders-db'),
        b.r2('REPORTS', 'northwind-backups'),
        b.r2('LOGS', 'northwind-logs'),
      ],
      history: [
        commit(45, NW.mei, 'wrangler', 'Daily order report to R2'),
        commit(22, NW.mei, 'wrangler', 'Roll request counters up every 15 minutes'),
        commit(7, NW.mei, 'wrangler', 'Record storefront-api failures from tail events'),
      ],
    },
  };
}

function auroraWorkers(catalog: DemoCatalog): Record<string, WorkerSeed> {
  const b = bindingsFor(catalog);
  return {
    'portfolio-router': {
      handlers: ['fetch'],
      compatDaysAgo: 120,
      observability: 1,
      workersDev: [true, false],
      mainModule: 'index.js',
      modules: [textModule('index.js', PORTFOLIO_ROUTER)],
      bindings: [text('CANONICAL_HOST', 'www.aurora-studio.example'), b.kv('CACHE', 'content-cache'), b.r2('MEDIA', 'aurora-media')],
      history: [
        commit(120, AU.lena, 'wrangler', 'Serve case studies from R2'),
        commit(63, AU.lena, 'wrangler', 'Cache rendered pages in KV for five minutes'),
        commit(11, AU.bot, 'wrangler', 'Redirect unknown slugs to the work index'),
      ],
    },
    'contact-form': {
      handlers: ['fetch', 'scheduled'],
      compatDaysAgo: 75,
      compatFlags: ['nodejs_compat'],
      workersDev: [false, false],
      mainModule: 'index.js',
      modules: [textModule('index.js', CONTACT_FORM)],
      bindings: [
        text('THANK_YOU_URL', 'https://www.aurora-studio.example/thanks'),
        text('MAIL_API_URL', 'https://mail.aurora-studio.example/v1/send'),
        text('NOTIFY_ADDRESS', 'hello@aurora-studio.example'),
        secret('MAIL_API_KEY'),
        b.d1('CMS', 'press-cms'),
      ],
      history: [
        commit(75, AU.lena, 'wrangler', 'Store contact form submissions in D1'),
        commit(48, AU.lena, 'wrangler', 'Weekly inquiry digest'),
        commit(20, AU.lena, 'dash', undefined, { triggeredBy: 'secret' }),
        commit(2, AU.bot, 'wrangler', 'Reject submissions without a message body'),
      ],
    },
  };
}

const WORKER_SEEDS: Record<DemoAccountKey, (catalog: DemoCatalog) => Record<string, WorkerSeed>> = {
  northwind: northwindWorkers,
  aurora: auroraWorkers,
  kite: () => ({}),
};

function fallbackWorkerSeed(author: string): WorkerSeed {
  return {
    handlers: ['fetch'],
    compatDaysAgo: 30,
    workersDev: [true, false],
    mainModule: 'worker.js',
    modules: [textModule('worker.js', HELLO_WORLD)],
    bindings: [],
    history: [commit(30, author, 'dash')],
  };
}

export function observabilitySettings(rate: number | undefined): Record<string, unknown> {
  if (rate === undefined) return { enabled: false };
  return { enabled: true, head_sampling_rate: rate, logs: { enabled: true, invocation_logs: true, head_sampling_rate: rate } };
}

function buildWorker(account: DemoAccount, name: string, seed: WorkerSeed, crons: string[]): WorkerScriptState {
  const versions: WorkerVersionState[] = [];
  const deployments: WorkerDeploymentState[] = [];
  seed.history.forEach((c, index) => {
    const number = index + 1;
    const triggeredBy = c.triggeredBy ?? 'upload';
    const version: WorkerVersionState = {
      id: uuid(`worker-version:${account.key}:${name}:${number}`),
      number,
      createdOn: hoursAgoIso(c.hoursAgo),
      authorEmail: c.author,
      source: c.source,
      message: c.message ?? null,
      tag: c.tag ?? null,
      triggeredBy,
    };
    versions.push(version);
    if (c.undeployed) return;
    const previous = deployments[deployments.length - 1]?.versions[0]?.version_id;
    const split = c.rollout !== undefined && previous !== undefined;
    deployments.push({
      id: uuid(`worker-deployment:${account.key}:${name}:${number}`),
      // The deployment follows its upload by a few seconds.
      createdOn: hoursAgoIso(c.hoursAgo, -ms.minutes(0.3)),
      source: c.source,
      authorEmail: c.author,
      message: c.message ?? null,
      triggeredBy: split ? 'deployment' : triggeredBy,
      versions: split
        ? [
            { version_id: previous, percentage: 100 - (c.rollout as number) },
            { version_id: version.id, percentage: c.rollout as number },
          ]
        : [{ version_id: version.id, percentage: 100 }],
    });
  });
  versions.reverse();
  deployments.reverse();

  const createdOn = versions[versions.length - 1]?.createdOn ?? daysAgo(1);
  const modifiedOn = deployments[0]?.createdOn ?? createdOn;
  const snapshot: WorkerSnapshot = {
    format: seed.format ?? 'modules',
    mainModule: seed.mainModule,
    modules: seed.modules,
    handlers: seed.handlers,
    compatibilityDate: dateAgo(seed.compatDaysAgo),
    compatibilityFlags: seed.compatFlags ?? [],
    usageModel: seed.usageModel ?? 'standard',
    bindings: seed.bindings,
  };
  return {
    ...snapshotOf(snapshot),
    name,
    createdOn,
    modifiedOn,
    etag: scriptEtag(name, modifiedOn),
    logpush: seed.logpush ?? false,
    placement: seed.smartPlacement ? { mode: 'smart' } : {},
    observability: observabilitySettings(seed.observability),
    tailConsumers: (seed.tailConsumers ?? []).map((service) => ({ service, environment: 'production' })),
    limits: seed.cpuMs ? { cpu_ms: seed.cpuMs } : null,
    tags: [],
    hasAssets: false,
    lastDeployedFrom: deployments[0]?.source ?? 'dash',
    schedules: crons.map((cron, i) => {
      const at = daysAgo(Math.max(1, Math.min(seed.compatDaysAgo, 40) - i * 9));
      return { cron, created_on: at, modified_on: at };
    }),
    subdomain: { enabled: seed.workersDev?.[0] ?? false, previewsEnabled: seed.workersDev?.[1] ?? false },
    versions,
    deployments,
    baseline: snapshotOf(snapshot),
  };
}

// =======================================================================================
// Pages: seeds
// =======================================================================================

interface PagesDeploymentSeed {
  minutesAgo: number;
  env: PagesEnvName;
  branch: string;
  message: string;
  outcome: PagesOutcome;
  failedStage?: 'build' | 'deploy';
  /** Direct Upload from a working tree with uncommitted changes. */
  dirty?: boolean;
}

interface PagesProjectSeed {
  createdDaysAgo: number;
  productionBranch: string;
  source?: { type: 'github' | 'gitlab'; owner: string; repo: string; previews?: 'all' | 'none' | 'custom' };
  framework: string;
  usesFunctions?: boolean;
  build: { command: string; output: string; root?: string; caching?: boolean; analytics?: boolean };
  compatDaysAgo: number;
  compatFlags?: string[];
  env: Record<PagesEnvName, Record<string, { type: 'plain_text' | 'secret_text'; value: string }>>;
  bindings?: Partial<Record<PagesEnvName, Record<string, Record<string, unknown>>>>;
  /** Extra custom domain that is still waiting for DNS (not part of the catalogue). */
  pendingDomain?: string;
  logRoutes: string[];
  deployments: PagesDeploymentSeed[];
}

const HOUR = 60;
const DAY = 24 * HOUR;
const plain = (value: string) => ({ type: 'plain_text' as const, value });
/** Secret values are write-only: Cloudflare (and the fake) answer an empty value. */
const hidden = () => ({ type: 'secret_text' as const, value: '' });

function deploy(
  minutesAgo: number,
  env: PagesEnvName,
  branch: string,
  outcome: PagesOutcome,
  message: string,
  extra: Partial<PagesDeploymentSeed> = {}
): PagesDeploymentSeed {
  return { minutesAgo, env, branch, outcome, message, ...extra };
}

function northwindPages(catalog: DemoCatalog): Record<string, PagesProjectSeed> {
  const kv = (title: string) => ({ namespace_id: catalog.kv.find((ns) => ns.title === title)?.id ?? hex(`kv:${title}`) });
  const d1 = (name: string) => ({ id: catalog.d1.find((db) => db.name === name)?.uuid ?? uuid(`d1:${name}`) });
  return {
    'northwind-docs': {
      createdDaysAgo: 402,
      productionBranch: 'main',
      source: { type: 'github', owner: 'northwind', repo: 'docs', previews: 'all' },
      framework: 'astro',
      build: { command: 'npm run build', output: 'dist', caching: true, analytics: true },
      compatDaysAgo: 120,
      env: {
        production: {
          NODE_VERSION: plain('22'),
          DOCS_BASE_URL: plain('https://docs.northwind.example'),
          SEARCH_INDEX_NAME: plain('northwind-docs-production'),
          EDIT_LINK_PATTERN: plain('https://git.northwind.example/northwind/docs/-/edit/main/src/content/docs/{path}?return_to=https%3A%2F%2Fdocs.northwind.example%2F{slug}'),
          SEARCH_ADMIN_KEY: hidden(),
        },
        preview: {
          NODE_VERSION: plain('22'),
          DOCS_BASE_URL: plain('https://northwind-docs.pages.dev'),
          SEARCH_INDEX_NAME: plain('northwind-docs-preview'),
          SHOW_DRAFTS: plain('true'),
        },
      },
      logRoutes: [
        '/index.html',
        '/getting-started/index.html',
        '/getting-started/authentication/index.html',
        '/guides/orders/index.html',
        '/guides/orders/bulk-import/index.html',
        '/guides/returns/index.html',
        '/guides/shipping/index.html',
        '/guides/warehouse-api/index.html',
        '/reference/orders/index.html',
        '/reference/products/index.html',
        '/reference/webhooks/index.html',
        '/reference/rate-limits/index.html',
        '/changelog/index.html',
        '/404.html',
      ],
      deployments: [
        deploy(35, 'preview', 'feat/api-reference-v2', 'failure', 'Regenerate the API reference from the OpenAPI 3.1 description'),
        deploy(
          3 * HOUR,
          'production',
          'main',
          'success',
          'Document the new bulk order endpoints and add rate-limit tables for every plan tier, including the partner sandbox limits that were previously only described in the onboarding PDF (DOCS-412, DOCS-415, DOCS-419)'
        ),
        deploy(9 * HOUR, 'preview', 'fix/typos-shipping-guide', 'success', 'Fix typos in the shipping guide'),
        deploy(DAY + 2 * HOUR, 'production', 'main', 'success', 'Fix broken anchors on the returns policy page'),
        deploy(DAY + 7 * HOUR, 'preview', 'feat/api-reference-v2', 'canceled', 'WIP: split the reference into per-resource pages'),
        deploy(2 * DAY + 5 * HOUR, 'production', 'main', 'failure', 'Upgrade the docs toolchain to Node 22'),
        deploy(2 * DAY + 3 * HOUR, 'production', 'main', 'success', 'Revert "Upgrade the docs toolchain to Node 22"'),
        deploy(4 * DAY, 'preview', 'chore/bump-search-index', 'success', 'Bump the search indexer and rebuild the index on every deploy'),
        deploy(6 * DAY, 'production', 'main', 'success', 'Add the warehouse API quickstart'),
        deploy(8 * DAY, 'preview', 'chore/update-readme', 'skipped', 'Update the contributor README [skip ci]'),
        deploy(11 * DAY, 'production', 'main', 'success', 'Explain idempotency keys for order creation'),
        deploy(15 * DAY, 'preview', 'feat/dark-mode-diagrams', 'success', 'Render architecture diagrams for dark mode'),
        deploy(21 * DAY, 'production', 'main', 'success', 'Add the webhook signature verification guide'),
        deploy(30 * DAY, 'production', 'main', 'success', 'Publish the changelog for the March release'),
      ],
    },
    'northwind-storefront': {
      createdDaysAgo: 310,
      productionBranch: 'main',
      source: { type: 'github', owner: 'northwind', repo: 'storefront-web', previews: 'custom' },
      framework: 'sveltekit',
      usesFunctions: true,
      build: { command: 'npm run build', output: '.svelte-kit/cloudflare', root: 'apps/storefront', caching: true, analytics: true },
      compatDaysAgo: 41,
      compatFlags: ['nodejs_compat'],
      env: {
        production: {
          NODE_VERSION: plain('22'),
          PUBLIC_API_BASE: plain('https://api.northwind.example'),
          PUBLIC_ASSET_HOST: plain('https://assets.northwind-cdn.example'),
          PUBLIC_CSP_SOURCES: plain(
            "default-src 'self'; img-src 'self' https://assets.northwind-cdn.example https://img.northwind-cdn.example data:; connect-src 'self' https://api.northwind.example https://auth.northwind.example; frame-ancestors 'none'; base-uri 'self'"
          ),
          SESSION_SECRET: hidden(),
          PAYMENT_WEBHOOK_SECRET: hidden(),
        },
        preview: {
          NODE_VERSION: plain('22'),
          PUBLIC_API_BASE: plain('https://storefront-api.northwind-trading.workers.dev'),
          PUBLIC_ASSET_HOST: plain('https://assets.northwind-cdn.example'),
          SESSION_SECRET: hidden(),
        },
      },
      bindings: {
        production: {
          kv_namespaces: { SESSIONS: kv('storefront-sessions'), FLAGS: kv('feature-flags') },
          d1_databases: { DB: d1('orders-db') },
          r2_buckets: { ASSETS: { name: 'northwind-assets' } },
          services: { API: { service: 'storefront-api', environment: 'production' } },
        },
        preview: {
          kv_namespaces: { SESSIONS: kv('storefront-sessions'), FLAGS: kv('feature-flags') },
          services: { API: { service: 'storefront-api', environment: 'production' } },
        },
      },
      logRoutes: [
        '/index.html',
        '/products/index.html',
        '/products/[sku] (server)',
        '/cart (server)',
        '/checkout (server)',
        '/account/orders (server)',
        '/shipping-and-returns/index.html',
        '/about/index.html',
      ],
      deployments: [
        deploy(6, 'preview', 'feat/one-page-checkout', 'active', 'Collapse shipping and payment into a single checkout step'),
        deploy(2 * HOUR, 'production', 'main', 'success', 'Show estimated delivery dates on the cart page'),
        deploy(5 * HOUR, 'preview', 'feat/one-page-checkout', 'success', 'Add the address autocomplete component'),
        deploy(DAY + HOUR, 'production', 'main', 'success', 'Lazy-load product gallery images below the fold'),
        deploy(2 * DAY, 'preview', 'fix/payment-sheet-focus-trap', 'failure', 'Fix the focus trap in the payment sheet', { failedStage: 'deploy' }),
        deploy(3 * DAY + 4 * HOUR, 'production', 'main', 'success', 'Raise the free shipping banner threshold to 75.00'),
        deploy(5 * DAY, 'production', 'main', 'canceled', 'Add the spring sale landing page'),
        deploy(5 * DAY - 20, 'production', 'main', 'success', 'Add the spring sale landing page (fix the hero image path)'),
        deploy(9 * DAY, 'production', 'main', 'success', 'Upgrade the framework adapter and enable build caching'),
      ],
    },
    'launch-countdown': {
      createdDaysAgo: 3,
      productionBranch: 'main',
      framework: '',
      build: { command: '', output: '' },
      compatDaysAgo: 3,
      env: { production: { LAUNCH_AT: plain(`${daysAhead(18).slice(0, 10)}T09:00:00Z`) }, preview: {} },
      pendingDomain: 'www.northwind-launch.example',
      logRoutes: [],
      deployments: [
        deploy(20 * HOUR, 'production', 'main', 'success', 'Tighten the countdown copy', { dirty: true }),
        deploy(2 * DAY, 'preview', 'teaser-video', 'success', 'Try the teaser video as the page background'),
        deploy(3 * DAY - 30, 'production', 'main', 'success', 'Countdown page'),
      ],
    },
  };
}

function auroraPages(): Record<string, PagesProjectSeed> {
  return {
    'aurora-portfolio': {
      createdDaysAgo: 365,
      productionBranch: 'main',
      source: { type: 'gitlab', owner: 'aurora-studio', repo: 'portfolio', previews: 'all' },
      framework: 'eleventy',
      build: { command: 'npx @11ty/eleventy', output: '_site', caching: false },
      compatDaysAgo: 200,
      env: {
        production: { NODE_VERSION: plain('20'), SITE_URL: plain('https://www.aurora-studio.example'), CMS_READ_TOKEN: hidden() },
        preview: { NODE_VERSION: plain('20'), SITE_URL: plain('https://aurora-portfolio.pages.dev'), SHOW_DRAFTS: plain('true') },
      },
      bindings: { production: { r2_buckets: { MEDIA: { name: 'aurora-media' } } }, preview: { r2_buckets: { MEDIA: { name: 'aurora-media' } } } },
      logRoutes: [
        '/index.html',
        '/work/index.html',
        '/work/harbor-lights/index.html',
        '/work/paper-moon-identity/index.html',
        '/work/tidewater-festival/index.html',
        '/studio/index.html',
        '/contact/index.html',
      ],
      deployments: [
        deploy(4 * HOUR, 'production', 'main', 'success', 'Publish the Harbor Lights case study'),
        deploy(DAY + 3 * HOUR, 'preview', 'case-study/harbor-lights', 'success', 'Harbor Lights: final photography and credits'),
        deploy(2 * DAY, 'preview', 'case-study/harbor-lights', 'failure', 'Harbor Lights: first draft'),
        deploy(4 * DAY, 'production', 'main', 'success', 'Compress hero videos and add poster frames'),
        deploy(9 * DAY, 'production', 'main', 'success', 'New studio page with the team grid'),
        deploy(16 * DAY, 'production', 'main', 'canceled', 'Experiment with view transitions'),
      ],
    },
  };
}

const PAGES_SEEDS: Record<DemoAccountKey, (catalog: DemoCatalog) => Record<string, PagesProjectSeed>> = {
  northwind: northwindPages,
  aurora: auroraPages,
  kite: () => ({}),
};

function fallbackPagesSeed(): PagesProjectSeed {
  return {
    createdDaysAgo: 30,
    productionBranch: 'main',
    framework: '',
    build: { command: '', output: '' },
    compatDaysAgo: 30,
    env: { production: {}, preview: {} },
    logRoutes: [],
    deployments: [deploy(DAY, 'production', 'main', 'success', 'Initial upload')],
  };
}

// ---------------------------------------------------------------------------------------
// Pages: deployments
// ---------------------------------------------------------------------------------------

const STAGE_NAMES = ['queued', 'initialize', 'clone_repo', 'build', 'deploy'] as const;
/** Stage durations of a build started at runtime (it finishes after their sum). */
export const RUNTIME_STAGE_MS = [1_000, 2_000, 2_000, 6_000, 3_000];

/** Stage timeline of a deployment. `durations` are milliseconds per stage, in pipeline order. */
export function buildStages(outcome: PagesOutcome, failedStage: 'build' | 'deploy', startMs: number, durations: number[]): PagesStage[] {
  if (outcome === 'skipped') {
    return STAGE_NAMES.map((name) => ({ name, started_on: null, ended_on: null, status: 'skipped' }));
  }
  const stopIndex = outcome === 'success' ? STAGE_NAMES.length : outcome === 'failure' && failedStage === 'deploy' ? 4 : 3;
  let t = startMs;
  return STAGE_NAMES.map((name, i) => {
    const duration = durations[i] ?? 1_000;
    if (i > stopIndex) return { name, started_on: null, ended_on: null, status: 'idle' };
    const started = new Date(t).toISOString();
    if (i === stopIndex && outcome === 'active') return { name, started_on: started, ended_on: null, status: 'active' };
    // A stage that fails or is canceled stops part-way through.
    t += i === stopIndex ? Math.round(duration * 0.6) : duration;
    return { name, started_on: started, ended_on: new Date(t).toISOString(), status: i === stopIndex ? outcome : 'success' };
  });
}

function seedStageDurations(seedKey: string, directUpload: boolean): number[] {
  if (directUpload) return [0, 1_000, 0, 1_000, randInt(`${seedKey}:deploy`, 3, 8) * 1_000];
  return [
    randInt(`${seedKey}:queued`, 1, 5) * 1_000,
    randInt(`${seedKey}:init`, 3, 9) * 1_000,
    randInt(`${seedKey}:clone`, 2, 6) * 1_000,
    randInt(`${seedKey}:build`, 28, 150) * 1_000,
    randInt(`${seedKey}:deploy`, 6, 19) * 1_000,
  ];
}

export function branchAlias(projectName: string, branch: string): string {
  const slug = branch.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28);
  return `https://${slug}.${projectName}.pages.dev`;
}

function buildPagesDeployment(account: DemoAccount, projectName: string, seed: PagesProjectSeed, d: PagesDeploymentSeed, index: number): PagesDeploymentState {
  const key = `pages-deployment:${account.key}:${projectName}:${d.minutesAgo}`;
  const id = uuid(key);
  const createdMs = Date.parse(isoAgo(ms.minutes(d.minutesAgo)));
  const failedStage = d.failedStage ?? 'build';
  // The newest preview deployment of a branch owns the branch alias.
  const newestOfBranch = seed.deployments.findIndex((other) => other.env === d.env && other.branch === d.branch) === index;
  const aliased = d.env === 'preview' && newestOfBranch && d.outcome === 'success';
  return {
    id,
    shortId: id.slice(0, 8),
    environment: d.env,
    url: `https://${id.slice(0, 8)}.${projectName}.pages.dev`,
    createdOn: new Date(createdMs).toISOString(),
    trigger: {
      type: seed.source ? `${seed.source.type}:push` : 'ad_hoc',
      branch: d.branch,
      commitHash: hex(`commit:${key}`, 40),
      commitMessage: d.message,
      commitDirty: d.dirty ?? false,
    },
    outcome: d.outcome,
    failedStage,
    stages: buildStages(d.outcome, failedStage, createdMs, seedStageDurations(key, !seed.source)),
    skipReason: d.outcome === 'skipped' ? 'The commit message contains [skip ci]' : null,
    aliases: aliased ? [branchAlias(projectName, d.branch)] : [],
    completesAt: null,
  };
}

/** Default per-environment configuration of a new Pages project. */
export function defaultDeploymentConfig(compatibilityDate: string): Record<string, any> {
  return {
    env_vars: {},
    compatibility_date: compatibilityDate,
    compatibility_flags: [],
    always_use_latest_compatibility_date: false,
    build_image_major_version: 3,
    fail_open: true,
    usage_model: 'standard',
  };
}

function activeDomain(account: DemoAccount, name: string, createdDaysAgo: number): PagesDomainState {
  const zone = account.zones.filter((z) => name === z.name || name.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0];
  return {
    id: hex(`pages-domain:${name}`),
    name,
    status: 'active',
    createdOn: daysAgo(createdDaysAgo),
    certificateAuthority: 'lets_encrypt',
    zoneTag: zone?.id ?? null,
    validation: { status: 'active', method: 'http' },
    verification: { status: 'active' },
  };
}

function pendingDomain(account: DemoAccount, name: string, target: string): PagesDomainState {
  const zone = account.zones.filter((z) => name === z.name || name.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0];
  return {
    id: hex(`pages-domain:${name}`),
    name,
    status: 'pending',
    createdOn: daysAgo(2),
    certificateAuthority: 'lets_encrypt',
    zoneTag: zone?.id ?? null,
    validation: {
      status: 'pending',
      method: 'txt',
      txt_name: `_acme-challenge.${name}`,
      txt_value: hex(`pages-domain-txt:${name}`, 43),
    },
    verification: { status: 'pending', error_message: `CNAME record for ${name} does not point to ${target} yet` },
  };
}

function buildProject(account: DemoAccount, entry: DemoCatalog['pages'][number], seed: PagesProjectSeed): PagesProjectState {
  const configFor = (env: PagesEnvName): Record<string, any> => ({
    ...defaultDeploymentConfig(dateAgo(seed.compatDaysAgo)),
    compatibility_flags: [...(seed.compatFlags ?? [])],
    env_vars: structuredClone(seed.env[env]),
    ...structuredClone(seed.bindings?.[env] ?? {}),
  });
  const deployments = seed.deployments
    .map((d, index) => buildPagesDeployment(account, entry.name, seed, d, index))
    .sort((a, b) => b.createdOn.localeCompare(a.createdOn));
  const domains = entry.domains.map((name, i) => activeDomain(account, name, Math.max(1, seed.createdDaysAgo - 2 - i * 40)));
  if (seed.pendingDomain) domains.push(pendingDomain(account, seed.pendingDomain, entry.subdomain));
  return {
    id: uuid(`pages-project:${account.key}:${entry.name}`),
    name: entry.name,
    subdomain: entry.subdomain,
    productionBranch: seed.productionBranch,
    createdOn: daysAgo(seed.createdDaysAgo),
    source: seed.source
      ? {
          type: seed.source.type,
          config: {
            owner: seed.source.owner,
            repo_name: seed.source.repo,
            production_branch: seed.productionBranch,
            pr_comments_enabled: true,
            deployments_enabled: true,
            production_deployments_enabled: true,
            preview_deployment_setting: seed.source.previews ?? 'all',
            preview_branch_includes: seed.source.previews === 'custom' ? ['feat/*', 'fix/*'] : ['*'],
            preview_branch_excludes: [],
            path_includes: ['*'],
            path_excludes: [],
          },
        }
      : null,
    framework: seed.framework,
    usesFunctions: seed.usesFunctions ?? false,
    buildConfig: {
      build_command: seed.build.command,
      destination_dir: seed.build.output,
      root_dir: seed.build.root ?? '',
      build_caching: seed.build.caching ?? null,
      web_analytics_tag: seed.build.analytics ? hex(`pages-analytics-tag:${entry.name}`) : null,
      // Withheld by FlareHub; present so the redaction is exercised.
      web_analytics_token: seed.build.analytics ? hex(`pages-analytics-token:${entry.name}`) : null,
    },
    deploymentConfigs: { production: configFor('production'), preview: configFor('preview') },
    domains,
    deployments,
    canonicalId: deployments.find((d) => d.environment === 'production' && d.outcome === 'success')?.id ?? null,
    logRoutes: seed.logRoutes,
  };
}

// ---------------------------------------------------------------------------------------
// Pages: build logs
// ---------------------------------------------------------------------------------------

const BUILD_SCRIPTS: Record<string, string[]> = {
  astro: ['astro check', 'astro build'],
  sveltekit: ['vite build'],
  eleventy: ['eleventy --quiet'],
};

/** Build log of a deployment (`GET …/history/logs`), derived from its current state. */
export function pagesBuildLog(project: PagesProjectState, d: PagesDeploymentState): Array<{ ts: string; line: string }> {
  if (d.outcome === 'skipped') return [];
  const seedKey = `pages-log:${d.id}`;
  const lines: Array<{ ts: string; line: string }> = [];
  let t = Date.parse(d.createdOn);
  const emit = (line: string, stepMs = 350) => {
    t += stepMs;
    lines.push({ ts: new Date(t).toISOString(), line });
  };
  const assets = randInt(`${seedKey}:assets`, 38, 420);
  const changed = randInt(`${seedKey}:changed`, 2, Math.min(assets, 60));
  const upload = () => {
    emit("Deploying your site to Cloudflare's global network...", 900);
    emit(`Uploading... (${assets - changed}/${assets})`, 600);
    emit(`Uploading... (${assets}/${assets})`, 1_400);
    emit(`Success: Uploaded ${changed} files (${assets - changed} already uploaded) (${(randInt(`${seedKey}:sec`, 90, 420) / 100).toFixed(2)} sec)`);
    emit('Upload complete!');
    emit('Success: Assets published!', 1_200);
    emit('Success: Your site was deployed!', 2_000);
  };

  if (!project.source) {
    // Direct Upload: no build container, only the asset upload.
    emit(`Direct Upload from branch ${d.trigger.branch}${d.trigger.commitDirty ? ' (working tree has uncommitted changes)' : ''}`);
    upload();
    return lines;
  }

  const config = project.source.config;
  const command = String(project.buildConfig.build_command || 'npm run build');
  const root = String(project.buildConfig.root_dir || '');
  const output = String(project.buildConfig.destination_dir || 'dist');
  const packages = randInt(`${seedKey}:packages`, 412, 1_388);
  emit('Cloning repository...');
  emit(`From ${project.source.type} repository ${String(config.owner)}/${String(config.repo_name)}`, 1_800);
  emit(` * branch            ${d.trigger.commitHash} -> FETCH_HEAD`);
  emit('');
  emit(`HEAD is now at ${d.trigger.commitHash.slice(0, 7)} ${d.trigger.commitMessage.split('\n')[0]}`);
  emit('');
  emit('Success: Finished cloning repository files', 700);
  emit(project.buildConfig.build_caching ? 'Restoring from dependencies cache' : 'Build caching is disabled for this project', 1_500);
  if (project.buildConfig.build_caching) emit('Restoring from build output cache', 900);
  emit(`Detected the following tools from environment: npm@10.9.2, nodejs@${String(project.deploymentConfigs[d.environment].env_vars?.NODE_VERSION?.value ?? '22')}.16.0`);
  if (root) emit(`Changing to the project root directory: /opt/buildhome/repo/${root}`);
  emit('Installing project dependencies: npm clean-install --progress=false', 800);
  emit(
    'npm warn deprecated: several transitive dependencies of the documentation toolchain (glob-stream, inflight, rimraf, lodash.isequal, sourcemap-codec, read-package-tree, request-promise-native) are no longer maintained; run `npm ls --all` locally to see which direct dependency pulls each of them in',
    6_000
  );
  emit(`added ${packages} packages, and audited ${packages + 1} packages in ${randInt(`${seedKey}:install`, 9, 31)}s`, 14_000);
  emit('');
  emit(`${randInt(`${seedKey}:funding`, 80, 260)} packages are looking for funding`);
  emit('  run `npm fund` for details');
  emit('');
  emit('found 0 vulnerabilities');
  emit(`Executing user command: ${command}`, 600);
  emit('');
  emit(`> ${project.name}@${randInt(`${seedKey}:major`, 1, 4)}.${randInt(`${seedKey}:minor`, 0, 18)}.0 build`);
  for (const script of BUILD_SCRIPTS[project.framework] ?? ['build']) emit(`> ${script}`);
  emit('');

  const stopsInBuild = d.outcome === 'active' || d.outcome === 'canceled' || (d.outcome === 'failure' && d.failedStage === 'build');
  const routes = stopsInBuild ? project.logRoutes.slice(0, Math.ceil(project.logRoutes.length / 2)) : project.logRoutes;
  emit(`[build] output directory: /opt/buildhome/repo/${root ? `${root}/` : ''}${output}/`, 1_200);
  emit('[build] Collecting build info...', 500);
  emit(`[build] Completed in ${randInt(`${seedKey}:info`, 180, 940)}ms.`, 900);
  emit('[build] Building entrypoints...', 300);
  emit(`[vite] ${randInt(`${seedKey}:modules`, 180, 2_400)} modules transformed.`, 7_000);
  emit(`[vite] built in ${(randInt(`${seedKey}:vite`, 310, 1_480) / 100).toFixed(2)}s`, 400);
  emit('[build] Generating routes');
  for (const path of routes) emit(`  generated ${path} (+${randInt(`${seedKey}:${path}`, 4, 96)}ms)`, 180);

  if (d.outcome === 'active') return lines;
  if (d.outcome === 'canceled') {
    emit('Failed: build was canceled', 2_000);
    return lines;
  }
  if (d.outcome === 'failure' && d.failedStage === 'build') {
    emit('');
    emit(`[ERROR] Could not resolve "./generated/openapi.json" from "src/lib/reference.ts"`, 1_500);
    emit('');
    emit('    src/lib/reference.ts:3:21:');
    emit(`      3 | import description from './generated/openapi.json';`);
    emit('        |                      ^');
    emit('');
    emit('  The file is created by `npm run generate`, which is not part of the build command of this project.');
    emit('');
    emit('Failed: Error while executing user command. Exited with error code: 1', 900);
    emit('Failed: build command exited with code: 1');
    emit('Failed: error occurred while running build command');
    return lines;
  }

  emit(`[build] ${project.logRoutes.length} route(s) built in ${(randInt(`${seedKey}:total`, 620, 4_200) / 100).toFixed(2)}s`, 600);
  emit('[build] Complete!');
  emit('Finished', 500);
  if (project.usesFunctions) {
    emit('Found Functions directory at /functions. Uploading.', 700);
    emit('Compiled Worker successfully', 2_200);
  } else {
    emit('Note: No functions dir at /functions found. Skipping.', 700);
  }
  emit('Validating asset output directory', 600);
  if (d.outcome === 'failure') {
    emit("Deploying your site to Cloudflare's global network...", 900);
    emit(`Uploading... (${assets}/${assets})`, 1_800);
    emit('Success: Assets published!', 900);
    emit('Error: Failed to publish your Function. Got error: Script startup exceeded CPU time limit.', 3_000);
    emit('Failed: generating Pages Functions failed. Check the logs above for more information.');
    return lines;
  }
  upload();
  return lines;
}

// =======================================================================================
// Account state
// =======================================================================================

/** Builds the initial Workers / Pages state of an account from the catalogue. */
export function seedComputeState(account: DemoAccount): ComputeState {
  const catalog = catalogFor(account);
  const zoneId = (name: string) => account.zones.find((z) => z.name === name)?.id;
  const state: ComputeState = {
    workersSubdomain: catalog.workersSubdomain,
    scripts: new Map(),
    routes: new Map(),
    domains: [],
    projects: new Map(),
  };

  const workerSeeds = WORKER_SEEDS[account.key](catalog);
  for (const entry of catalog.workers) {
    const seed = workerSeeds[entry.name] ?? fallbackWorkerSeed(apiAuthor(account));
    state.scripts.set(entry.name, buildWorker(account, entry.name, seed, entry.crons));
    for (const r of entry.routes) {
      const id = zoneId(r.zone);
      if (!id) continue;
      const list = state.routes.get(id) ?? [];
      list.push({ id: hex(`worker-route:${r.pattern}`), pattern: r.pattern, script: entry.name });
      state.routes.set(id, list);
    }
    for (const d of entry.domains) {
      const id = zoneId(d.zone);
      if (!id) continue;
      state.domains.push({
        id: hex(`worker-domain:${d.hostname}`),
        hostname: d.hostname,
        service: entry.name,
        zoneId: id,
        zoneName: d.zone,
        certId: uuid(`worker-domain-cert:${d.hostname}`),
      });
    }
  }

  // A route without a script: Workers are bypassed for static assets of the shop.
  const shop = zoneId('northwind-shop.example');
  if (account.key === 'northwind' && shop) {
    const pattern = 'northwind-shop.example/static/*';
    state.routes.set(shop, [...(state.routes.get(shop) ?? []), { id: hex(`worker-route:${pattern}`), pattern, script: null }]);
  }

  const pagesSeeds = PAGES_SEEDS[account.key](catalog);
  for (const entry of catalog.pages) {
    state.projects.set(entry.name, buildProject(account, entry, pagesSeeds[entry.name] ?? fallbackPagesSeed()));
  }
  return state;
}
