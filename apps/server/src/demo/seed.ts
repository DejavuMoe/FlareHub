import type { Hono } from 'hono';
import { sqlite } from '../db';
import type { AppEnv } from '../lib/http';
import { OWNER, SHARED_IPS, accountByKey, allZones, zoneByName, type DemoAccount } from './data';
import { demoOrigin } from './env';
import { setZoneSettingDirect } from './fake-zone';
import { hex, ms } from './util';

/**
 * Seeds the FlareHub side of the demo through the app's own HTTP API, so audit entries,
 * snapshots, jobs, approvals and notifications are produced by the real code paths. The only
 * direct database access is back-dating: every block of seed work is moved into the past
 * after it ran, which spreads the history over the last days.
 */

export type DemoApp = Hono<AppEnv>;

export interface ApiResponse {
  status: number;
  body: any;
}

/** Cookie-keeping client for `app.request()` (one instance per signed-in user). */
export class DemoClient {
  private readonly cookies = new Map<string, string>();

  constructor(
    private readonly app: DemoApp,
    /** Source address recorded in audit entries (documentation range). */
    private readonly ip = '198.51.100.77'
  ) {}

  async request(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<ApiResponse> {
    const headers: Record<string, string> = {
      'X-Forwarded-For': this.ip,
      'User-Agent': 'Mozilla/5.0 (FlareHub demo seed)',
      ...extraHeaders,
    };
    if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await this.app.request(`${demoOrigin}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const sc of res.headers.getSetCookie()) {
      const pair = sc.split(';')[0] ?? '';
      const idx = pair.indexOf('=');
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (!value || /max-age=0/i.test(sc)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // not JSON
    }
    return { status: res.status, body: parsed };
  }

  get = (path: string) => this.request('GET', path);
  post = (path: string, body: unknown = {}) => this.request('POST', path, body);
  put = (path: string, body: unknown = {}) => this.request('PUT', path, body);
  patch = (path: string, body: unknown = {}) => this.request('PATCH', path, body);
  del = (path: string) => this.request('DELETE', path);

  /** Like `request`, but a non-2xx answer aborts the seed step with a readable error. */
  async must(method: string, path: string, body?: unknown): Promise<any> {
    const res = await this.request(method, path, body);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`${method} ${path} answered ${res.status}: ${JSON.stringify(res.body).slice(0, 400)}`);
    }
    return res.body;
  }
}

/** Names of the seed steps that failed (reported by the start banner). */
export const failedSeedSteps: string[] = [];

/** Runs one seed step; a failure is logged and the remaining steps still run. */
export async function step(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    failedSeedSteps.push(name);
    console.error(`[demo] seed step '${name}' failed:`, err instanceof Error ? err.message : err);
  }
}

// ---------------------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------------------

export interface DemoUser {
  key: 'morgan' | 'jordan' | 'casey' | 'avery' | 'sam';
  email: string;
  displayName: string;
  /** Shown in the start banner. */
  access: string;
  /** Source address of this person's requests (documentation ranges). */
  ip: string;
}

/** Everyone besides the owner; all of them sign in with the owner's demo password. */
export const DEMO_USERS: DemoUser[] = [
  { key: 'morgan', email: 'morgan@northwind.example', displayName: 'Morgan', access: 'Admin (global)', ip: '198.51.100.42' },
  { key: 'jordan', email: 'jordan@northwind.example', displayName: 'Jordan', access: 'Operator, Northwind Trading account only', ip: '203.0.113.61' },
  { key: 'casey', email: 'casey@aurora-studio.example', displayName: 'Casey', access: 'Viewer, aurora-studio.example + aurora-press.example only', ip: '192.0.2.118' },
  { key: 'avery', email: 'avery@northwind.example', displayName: 'Avery', access: "custom role 'DNS editor' on northwind-docs.example + northwind-labs.example", ip: '203.0.113.140' },
  { key: 'sam', email: 'sam@northwind.example', displayName: 'Sam', access: 'Operator (global), disabled', ip: '192.0.2.201' },
];

const OWNER_IP = '198.51.100.77';
const AGENT_IP = '198.51.100.90';
const STRANGER_IP = '203.0.113.250';

// ---------------------------------------------------------------------------------------
// Timeline: every block of seed work is moved back in time after it ran
// ---------------------------------------------------------------------------------------

/** Timestamp columns (epoch ms) that are back-dated; caches and sessions stay untouched. */
const TIMELINE_COLUMNS: Record<string, string[]> = {
  audit_logs: ['created_at'],
  config_snapshots: ['created_at'],
  blueprints: ['created_at', 'updated_at'],
  bulk_jobs: ['created_at', 'started_at', 'finished_at'],
  bulk_job_items: ['updated_at'],
  drift_monitors: ['last_checked_at', 'created_at', 'updated_at'],
  drift_runs: ['created_at'],
  in_app_notifications: ['read_at', 'created_at'],
  rule_templates: ['created_at', 'updated_at'],
  rule_packs: ['created_at', 'updated_at'],
  mcp_tokens: ['last_used_at', 'created_at'],
  notification_channels: ['created_at'],
  users: ['created_at', 'updated_at'],
  roles: ['created_at'],
  user_role_bindings: ['created_at'],
  cf_credentials: ['created_at', 'updated_at'],
  approval_requests: ['decided_at', 'created_at'],
};

/** One real millisecond of seed work becomes this many milliseconds on the timeline. */
const STRETCH = 240;
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Moves every row written since `since` to `ago` milliseconds in the past. Offsets inside the
 * block are stretched (so consecutive actions are seconds or minutes apart, in the original
 * order) but never reach the present.
 */
function backdate(since: number, ago: number): void {
  const target = Date.now() - ago;
  const cap = Math.max(0, Math.min(ago - 30_000, 40 * 60_000));
  const moved = (column: string) => `? + MIN((${column} - ?) * ${STRETCH}, ?)`;
  for (const [table, columns] of Object.entries(TIMELINE_COLUMNS)) {
    for (const column of columns) {
      sqlite.query(`UPDATE ${table} SET ${column} = ${moved(column)} WHERE ${column} >= ?`).run(target, since, cap, since);
    }
  }
}

/**
 * Approvals keep their 24 h lifetime relative to the back-dated creation time. Runs last:
 * until then every request stays decidable by the seed.
 */
function settleApprovalLifetimes(): void {
  sqlite.query(`UPDATE approval_requests SET expires_at = created_at + ${APPROVAL_TTL_MS}`).run();
}

/** Runs one seed step as if it had happened `ago` milliseconds ago. */
async function at(ago: number, name: string, fn: () => Promise<void>): Promise<void> {
  const since = Date.now();
  await step(name, fn);
  backdate(since, ago);
}

const D = ms.days;
const H = ms.hours;
const M = ms.minutes;

// ---------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------

function credentialBody(account: DemoAccount): Record<string, unknown> {
  const cred = account.credential;
  return {
    name: cred.name,
    authType: cred.authType,
    secret: cred.secret,
    ...(cred.authType === 'account_token' ? { accountIdHint: account.id } : {}),
    ...(cred.email ? { emailHint: cred.email } : {}),
  };
}

/** Signs a user in as if it had happened `ago` milliseconds ago. */
async function signInAt(app: DemoApp, person: DemoUser, ago: number): Promise<DemoClient> {
  const client = new DemoClient(app, person.ip);
  await at(ago, `sign in ${person.key}`, async () => {
    await client.must('POST', '/api/auth/login', { email: person.email, password: OWNER.password });
  });
  return client;
}

let rpcId = 0;

/** Calls one MCP tool with a FlareHub MCP token, like an external agent would. */
async function mcpCall(app: DemoApp, token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const res = await app.request(`${demoOrigin}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'X-Forwarded-For': AGENT_IP,
      'User-Agent': 'demo-ops-agent/1.0',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await res.json().catch(() => null)) as any;
  if (res.status !== 200 || !body?.result) throw new Error(`MCP ${name} answered ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  if (body.result.isError) throw new Error(`MCP ${name} failed: ${JSON.stringify(body.result.content).slice(0, 300)}`);
  return body.result.structuredContent ?? body.result;
}

/** Queues a write through MCP and returns the id of the approval request it produced. */
async function mcpQueue(app: DemoApp, token: string, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await mcpCall(app, token, name, args);
  if (result.status !== 'pending_approval' || !result.approvalId) {
    throw new Error(`MCP ${name} was expected to wait for approval: ${JSON.stringify(result).slice(0, 300)}`);
  }
  return result.approvalId as string;
}

async function dnsRecordId(client: DemoClient, zoneId: string, name: string, type: string): Promise<string> {
  const list = await client.must('GET', `/api/zones/${zoneId}/dns`);
  const record = (list.records as Array<{ id: string; name: string; type: string }>).find((r) => r.name === name && r.type === type);
  if (!record) throw new Error(`DNS record ${type} ${name} not found`);
  return record.id;
}

// ---------------------------------------------------------------------------------------
// Seed content
// ---------------------------------------------------------------------------------------

/** An imported (community) rule pack, next to the built-in ones. */
const COMMUNITY_PACK = {
  schemaVersion: 1,
  id: 'docs-site-extras',
  name: 'Docs site extras',
  description: 'What the Northwind platform team adds to every documentation site: preview hosts stay out of search engines and old doc paths redirect to the current ones.',
  author: 'Northwind platform team',
  version: '1.2.0',
  homepage: 'https://packs.northwind.example/docs-site-extras',
  items: [
    {
      id: 'noindex-previews', kind: 'rule', title: 'Keep preview hosts out of search engines',
      explain: 'Adds X-Robots-Tag: noindex, nofollow to every response from a preview.* hostname, so search engines never list unreleased pages.',
      phase: 'http_response_headers_transform',
      rule: { description: 'Docs: noindex preview hosts', expression: 'starts_with(http.host, "preview.")', action: 'rewrite', action_parameters: { headers: { 'X-Robots-Tag': { operation: 'set', value: 'noindex, nofollow' } } } },
    },
    {
      id: 'latest-redirect', kind: 'rule', title: 'Redirect /docs/latest to the current docs',
      explain: 'Old links to /docs/latest/... are sent to the same page under /docs/ with a permanent redirect, keeping the query string.',
      phase: 'http_request_dynamic_redirect',
      rule: {
        description: 'Docs: /docs/latest → /docs',
        expression: 'starts_with(http.request.uri.path, "/docs/latest/")',
        action: 'redirect',
        action_parameters: { from_value: { status_code: 301, preserve_query_string: true, target_url: { expression: 'concat("/docs/", substring(http.request.uri.path, 13))' } } },
      },
    },
    { id: 'early-hints', kind: 'setting', title: 'Early Hints', explain: 'Browsers start loading stylesheets and fonts while the page is on its way.', setting: 'early_hints', value: 'on' },
  ],
};

const RULE_TEMPLATES = [
  {
    name: 'Block CMS probes',
    description: 'Drops scanners that look for common CMS login and RPC endpoints on sites that do not run one.',
    phase: 'http_request_firewall_custom',
    category: 'Security',
    tags: ['waf', 'scanners'],
    rule: {
      description: 'Block CMS login and XML-RPC probes',
      expression:
        '(http.request.uri.path contains "/wp-login.php") or (http.request.uri.path contains "/xmlrpc.php") or (http.request.uri.path contains "/wp-admin/")',
      action: 'block',
    },
  },
  {
    name: 'Challenge sign-in outside home markets',
    description: 'Managed challenge on the sign-in form for visitors outside the countries the business serves.',
    phase: 'http_request_firewall_custom',
    category: 'Security',
    tags: ['waf', 'login', 'geo'],
    rule: {
      description: 'Managed challenge on /login outside home markets',
      expression: '(http.request.uri.path eq "/login") and not (ip.geoip.country in {"DE" "FR" "NL" "GB" "US"})',
      action: 'managed_challenge',
    },
  },
  {
    name: 'Rate limit login attempts',
    description: 'At most 20 sign-in attempts per minute and client address; offenders are blocked for ten minutes.',
    phase: 'http_ratelimit',
    category: 'Security',
    tags: ['rate-limit', 'login'],
    rule: {
      description: 'Rate limit POST /login',
      expression: '(http.request.uri.path eq "/login") and (http.request.method eq "POST")',
      action: 'block',
      ratelimit: { characteristics: ['ip.src', 'cf.colo.id'], period: 60, requests_per_period: 20, mitigation_timeout: 600 },
    },
  },
  {
    name: 'Redirect apex to www',
    description: 'Permanent redirect from the bare domain to the www host, keeping path and query string.',
    phase: 'http_request_dynamic_redirect',
    category: 'Redirects',
    tags: ['redirect', 'seo'],
    rule: {
      description: 'Apex to www (301)',
      expression: '(http.host eq "northwind-shop.example")',
      action: 'redirect',
      action_parameters: {
        from_value: {
          status_code: 301,
          target_url: { expression: 'concat("https://www.", http.host, http.request.uri.path)' },
          preserve_query_string: true,
        },
      },
    },
  },
  {
    name: 'Cache static assets for 30 days',
    description: 'Long edge and browser TTLs for fingerprinted assets under /assets/ and common static file types.',
    phase: 'http_request_cache_settings',
    category: 'Performance',
    tags: ['cache', 'static'],
    rule: {
      description: 'Cache static assets (edge 30 d, browser 1 d)',
      expression:
        '(starts_with(http.request.uri.path, "/assets/")) or (http.request.uri.path.extension in {"css" "js" "woff2" "svg" "png" "jpg" "webp" "avif"})',
      action: 'set_cache_settings',
      action_parameters: {
        cache: true,
        edge_ttl: { mode: 'override_origin', default: 2_592_000 },
        browser_ttl: { mode: 'override_origin', default: 86_400 },
      },
    },
  },
  {
    name: 'Security response headers',
    description: 'Adds the usual hardening headers to every response and removes the origin server banner.',
    phase: 'http_response_headers_transform',
    category: 'Headers',
    tags: ['headers', 'hardening'],
    rule: {
      description: 'Set security headers',
      expression: 'true',
      action: 'rewrite',
      action_parameters: {
        headers: {
          'X-Content-Type-Options': { operation: 'set', value: 'nosniff' },
          'Referrer-Policy': { operation: 'set', value: 'strict-origin-when-cross-origin' },
          'X-Frame-Options': { operation: 'set', value: 'DENY' },
          Server: { operation: 'remove' },
        },
      },
    },
  },
];

const BLUEPRINTS = {
  baseline: {
    name: 'Baseline security',
    description: 'TLS and security floor every production zone has to meet. Checked continuously by the drift monitors.',
    items: [
      { target: 'setting:ssl', value: 'strict' },
      { target: 'setting:always_use_https', value: 'on' },
      { target: 'setting:automatic_https_rewrites', value: 'on' },
      { target: 'setting:min_tls_version', value: '1.2' },
      { target: 'setting:tls_1_3', value: 'on' },
      { target: 'setting:security_level', value: 'medium' },
      { target: 'setting:browser_check', value: 'on' },
      { target: 'leaked_credential_check', value: true },
      { target: 'ech', value: 'on' },
    ],
  },
  performance: {
    name: 'Performance defaults',
    description: 'Protocol and caching defaults for public sites. Image optimisation needs Pro or higher and is skipped on Free zones.',
    items: [
      { target: 'http3', value: 'on' },
      { target: '0rtt', value: 'on' },
      { target: 'early_hints', value: 'on' },
      { target: 'brotli', value: 'on' },
      { target: 'tiered_cache', value: 'on' },
      { target: 'setting:polish', value: 'lossless' },
      { target: 'setting:webp', value: 'on' },
      { target: 'rocket_loader', value: 'off' },
      { target: 'setting:always_online', value: 'on' },
      { target: 'setting:browser_cache_ttl', value: 14_400 },
    ],
  },
  launch: {
    name: 'Launch-day hardening',
    description: 'Temporary posture for launch days: stricter challenges, no development mode, no script rewriting.',
    items: [
      { target: 'setting:security_level', value: 'high' },
      { target: 'setting:waf', value: 'on' },
      { target: 'setting:development_mode', value: 'off' },
      { target: 'setting:hotlink_protection', value: 'on' },
      { target: 'setting:opportunistic_encryption', value: 'on' },
      { target: 'email_obfuscation', value: 'off' },
      { target: 'enable_js', value: false },
    ],
  },
};

type BlueprintKey = keyof typeof BLUEPRINTS;
type MonitorKey = 'apex' | 'shop' | 'flaky' | 'aurora';

// ---------------------------------------------------------------------------------------
// The seed itself
// ---------------------------------------------------------------------------------------

export async function seedDemo(app: DemoApp): Promise<void> {
  const northwind = accountByKey('northwind');
  const aurora = accountByKey('aurora');
  const kite = accountByKey('kite');
  const zone = (name: string) => zoneByName(name).id;
  const person = (key: DemoUser['key']) => DEMO_USERS.find((u) => u.key === key)!;

  // Built-in roles exist since installation.
  sqlite.query('UPDATE roles SET created_at = ?').run(Date.now() - D(30));

  const owner = new DemoClient(app, OWNER_IP);
  const userIds = new Map<DemoUser['key'], string>();
  const blueprintIds: Record<BlueprintKey, string> = { baseline: '', performance: '', launch: '' };
  const monitorIds: Record<MonitorKey, string> = { apex: '', shop: '', flaky: '', aurora: '' };
  let agentToken = '';
  let approvalId = '';

  // ---- Installation and Cloudflare accounts -------------------------------------------

  await at(D(30), 'bootstrap', async () => {
    await owner.must('POST', '/api/auth/bootstrap', OWNER);
    await owner.must('POST', '/api/credentials', credentialBody(northwind));
  });
  await at(D(21), 'credential aurora', async () => {
    await owner.must('POST', '/api/credentials', credentialBody(aurora));
  });
  await at(D(12), 'credential kite', async () => {
    await owner.must('POST', '/api/credentials', credentialBody(kite));
  });

  // A first write on a zone whose DNS records were never listed would leave a partial local
  // cache, so list every zone once before anybody edits records.
  await step('load dns records', async () => {
    for (const z of allZones()) await owner.must('GET', `/api/zones/${z.id}/dns?refresh=true`);
  });

  // ---- Team -----------------------------------------------------------------------------

  await at(D(7) + H(2), 'team', async () => {
    const role = await owner.must('POST', '/api/rbac/roles', {
      name: 'DNS editor',
      description: 'Reads assets, edits DNS records and purges cache. No access to SSL, rules or settings.',
      capabilities: ['asset:read', 'dns:write', 'cache:purge'],
    });
    const customRoleId = role.role.id as string;
    const bindings: Record<DemoUser['key'], unknown[]> = {
      morgan: [{ roleId: 'role_admin', scopeType: 'global' }],
      jordan: [{ roleId: 'role_operator', scopeType: 'account', scopeId: northwind.id }],
      casey: [
        { roleId: 'role_viewer', scopeType: 'zone', scopeId: zone('aurora-studio.example') },
        { roleId: 'role_viewer', scopeType: 'zone', scopeId: zone('aurora-press.example') },
      ],
      avery: [
        { roleId: customRoleId, scopeType: 'zone', scopeId: zone('northwind-docs.example') },
        { roleId: customRoleId, scopeType: 'zone', scopeId: zone('northwind-labs.example') },
      ],
      sam: [{ roleId: 'role_operator', scopeType: 'global' }],
    };
    for (const member of DEMO_USERS) {
      const created = await owner.must('POST', '/api/rbac/users', {
        email: member.email,
        password: OWNER.password,
        displayName: member.displayName,
        bindings: bindings[member.key],
      });
      userIds.set(member.key, created.user.id as string);
    }
  });

  await at(D(7), 'rejected credential', async () => {
    // A revoked token somebody tried to connect: Cloudflare rejects it, the audit log keeps the error.
    await owner.post('/api/credentials', { name: 'Legacy CI token', authType: 'user_token', secret: `demo-revoked-${hex('revoked-token', 24)}` });
  });

  const morgan = await signInAt(app, person('morgan'), D(6) + H(23));
  const jordan = await signInAt(app, person('jordan'), D(6) + H(21));
  const sam = await signInAt(app, person('sam'), D(6) + H(20));

  // ---- Rule templates, notification channels, blueprints -----------------------------

  await at(D(6) + H(19), 'rule templates', async () => {
    for (const template of RULE_TEMPLATES.slice(0, 4)) await owner.must('POST', '/api/rules/templates', template);
    for (const template of RULE_TEMPLATES.slice(4)) await morgan.must('POST', '/api/rules/templates', template);
  });

  await at(D(6) + H(18), 'sam edits labs dns', async () => {
    await sam.must('POST', `/api/zones/${zone('northwind-labs.example')}/dns`, {
      type: 'A',
      name: 'sandbox.northwind-labs.example',
      content: '198.51.100.141',
      ttl: 300,
      proxied: false,
      comment: 'contractor sandbox, remove after the pilot',
    });
  });

  await at(D(6) + H(3), 'notification channels', async () => {
    const webhook = await morgan.must('POST', '/api/notifications/channels', {
      name: 'Ops webhook',
      type: 'webhook',
      events: ['approval.pending', 'drift.detected'],
      config: { webhookUrl: 'https://hooks.northwind.example/flarehub/events', secret: `demo-${hex('webhook-secret', 24)}` },
    });
    await morgan.must('POST', '/api/notifications/channels', {
      name: '#infra-alerts',
      type: 'slack',
      events: ['drift.detected'],
      config: { webhookUrl: `https://chat.northwind.example/hooks/${hex('slack-hook', 20)}` },
    });
    await morgan.must('POST', '/api/notifications/channels', {
      name: 'On-call (paused during the migration)',
      type: 'discord',
      enabled: false,
      events: ['approval.pending'],
      config: { webhookUrl: `https://chat.aurora-studio.example/api/webhooks/${hex('discord-hook', 18)}` },
    });
    await morgan.post(`/api/notifications/channels/${webhook.id}/test`);
  });

  await at(D(5) + H(22), 'blueprints', async () => {
    for (const key of Object.keys(BLUEPRINTS) as BlueprintKey[]) {
      const author = key === 'launch' ? morgan : owner;
      const created = await author.must('POST', '/api/blueprints', BLUEPRINTS[key]);
      blueprintIds[key] = created.blueprint.id as string;
    }
  });

  await at(D(5) + H(21), 'baseline rollout', async () => {
    const zoneIds = ['northwind.example', 'northwind-shop.example', 'northwind-cdn.example', 'northwind-docs.example', 'aurora-studio.example'].map(zone);
    await owner.must('POST', `/api/blueprints/${blueprintIds.baseline}/dry-run`, { zoneIds });
    await owner.must('POST', `/api/blueprints/${blueprintIds.baseline}/apply?wait=true`, { zoneIds });
  });

  // A community rule pack the platform team shares between their installations.
  await at(D(5) + H(20), 'rule pack', async () => {
    await morgan.must('POST', '/api/rule-packs', { pack: COMMUNITY_PACK });
  });

  // ---- Day-to-day work ------------------------------------------------------------------

  await at(D(5) + H(2), 'jordan works on the shop', async () => {
    const shop = zone('northwind-shop.example');
    const created = await jordan.must('POST', `/api/zones/${shop}/dns`, {
      type: 'A',
      name: 'promo.northwind-shop.example',
      content: '203.0.113.44',
      ttl: 1,
      proxied: true,
      comment: 'winter campaign landing page',
    });
    await jordan.must('PATCH', `/api/zones/${shop}/dns/${created.record.id}`, {
      type: 'A',
      name: 'promo.northwind-shop.example',
      content: '203.0.113.45',
      ttl: 1,
      proxied: true,
      comment: 'winter campaign landing page (new origin)',
    });
    await jordan.must('POST', `/api/zones/${shop}/rulesets/http_request_firewall_custom/rules`, {
      rule: {
        description: 'Challenge checkout requests without a user agent',
        expression: '(starts_with(http.request.uri.path, "/checkout")) and (http.user_agent eq "")',
        action: 'managed_challenge',
        enabled: true,
      },
    });
    await jordan.must('POST', `/api/zones/${shop}/cache/purge`, {
      files: ['https://www.northwind-shop.example/', 'https://www.northwind-shop.example/assets/app.css'],
    });
  });

  await at(D(4) + H(20), 'drift monitors', async () => {
    const create = async (key: MonitorKey, body: Record<string, unknown>) => {
      const created = await owner.must('POST', '/api/drift/monitors', body);
      monitorIds[key] = created.monitor.id as string;
    };
    await create('apex', { name: 'Apex baseline', blueprintId: blueprintIds.baseline, cfZoneId: zone('northwind.example'), intervalMinutes: 60 });
    await create('shop', { name: 'Shop baseline', blueprintId: blueprintIds.baseline, cfZoneId: zone('northwind-shop.example'), intervalMinutes: 60 });
    await create('flaky', {
      name: 'Flaky zone baseline',
      blueprintId: blueprintIds.baseline,
      cfZoneId: zone('flaky.example'),
      intervalMinutes: 720,
      alertOnDrift: false,
    });
    await create('aurora', {
      name: 'Aurora performance (not started yet)',
      blueprintId: blueprintIds.performance,
      cfZoneId: zone('aurora-studio.example'),
      intervalMinutes: 1440,
      enabled: false,
    });
  });
  const check = (key: MonitorKey, ago: number) =>
    at(ago, `drift check ${key}`, async () => {
      await owner.must('POST', `/api/drift/monitors/${monitorIds[key]}/check`);
    });
  await check('apex', D(4) + H(19));
  await check('shop', D(4) + H(19));
  await check('flaky', D(4) + H(19));

  const avery = await signInAt(app, person('avery'), D(4) + H(4));
  await at(D(4) + H(3), 'avery edits docs dns', async () => {
    const docs = zone('northwind-docs.example');
    await avery.must('POST', `/api/zones/${docs}/dns`, {
      type: 'TXT',
      name: '_docs-verify.northwind-docs.example',
      content: `"docs-site-verification=${hex('docs-verify', 32)}"`,
      ttl: 3600,
    });
    await avery.must('POST', `/api/zones/${docs}/dns`, {
      type: 'CNAME',
      name: 'v3.northwind-docs.example',
      content: 'northwind-docs.pages.dev',
      ttl: 1,
      proxied: true,
      comment: 'v3 documentation preview',
    });
  });

  // ---- MCP tokens and the first agent requests -----------------------------------------

  await at(D(3) + H(23), 'mcp tokens', async () => {
    await owner.must('POST', '/api/mcp/tokens', { name: 'Desktop assistant (read-only)', maxRiskLevel: 'L0' });
    const agent = await owner.must('POST', '/api/mcp/tokens', {
      name: 'Ops agent (Northwind)',
      maxRiskLevel: 'L2',
      scopes: [{ scopeType: 'account', scopeId: northwind.id }],
    });
    agentToken = agent.token as string;
  });

  await at(D(3) + H(22), 'agent asks for a dns record', async () => {
    await mcpCall(app, agentToken, 'list_zones', {});
    await mcpCall(app, agentToken, 'get_zone_plan_limits', { zone_id: zone('northwind.example') });
    approvalId = await mcpQueue(app, agentToken, 'upsert_dns_record', {
      zone_id: zone('northwind.example'),
      record: { type: 'CNAME', name: 'maintenance', content: 'northwind-status.example', ttl: 300, proxied: false, comment: 'maintenance page alias' },
      reason: 'Point maintenance.northwind.example at the status page before the maintenance window.',
    });
  });
  await at(D(3) + H(21) + M(35), 'morgan approves', async () => {
    await morgan.must('POST', `/api/approvals/${approvalId}/approve`);
  });

  // Approved, but Cloudflare refuses it (the name already has address records): the request
  // ends as 'failed' and shows the upstream error.
  await at(D(3) + H(12), 'agent asks for a conflicting record', async () => {
    approvalId = await mcpQueue(app, agentToken, 'upsert_dns_record', {
      zone_id: zone('northwind.example'),
      record: { type: 'CNAME', name: 'status', content: 'northwind-status.example', ttl: 300, proxied: false },
      reason: 'Alias status.northwind.example to the dedicated status zone.',
    });
  });
  await at(D(3) + H(11) + M(30), 'owner approves the conflicting record', async () => {
    await owner.must('POST', `/api/approvals/${approvalId}/approve`);
  });

  await signInAt(app, person('casey'), D(3) + H(5));
  await check('apex', D(3) + H(4));
  await check('shop', D(3) + H(4));

  await at(D(2) + H(20), 'performance rollout', async () => {
    const zoneIds = ['northwind-shop.example', 'northwind-docs.example', 'northwind-labs.example'].map(zone);
    await jordan.must('POST', `/api/blueprints/${blueprintIds.performance}/apply?wait=true`, { zoneIds });
  });

  await at(D(2) + H(8), 'agent asks for a full purge', async () => {
    approvalId = await mcpQueue(app, agentToken, 'purge_zone_cache', {
      zone_id: zone('northwind-cdn.example'),
      purge_everything: true,
      reason: 'Image variants look stale after the resizer deploy; purge the whole CDN zone.',
    });
  });
  await at(D(2) + H(7) + M(40), 'owner rejects', async () => {
    await owner.must('POST', `/api/approvals/${approvalId}/reject`);
  });

  await at(D(2) + H(6), 'sam is disabled', async () => {
    await morgan.must('PATCH', `/api/rbac/users/${userIds.get('sam')}/status`, { status: 'disabled' });
  });
  await at(D(2) + H(5), 'sam cannot sign in', async () => {
    await new DemoClient(app, person('sam').ip).post('/api/auth/login', { email: person('sam').email, password: OWNER.password });
  });

  // Somebody loosened the shop zone in the Cloudflare dashboard: FlareHub only learns about
  // it from the next drift check.
  setZoneSettingDirect(zone('northwind-shop.example'), 'min_tls_version', '1.0');
  setZoneSettingDirect(zone('northwind-shop.example'), 'security_level', 'essentially_off');

  await check('apex', D(1) + H(22));
  await check('shop', D(1) + H(22));

  await at(D(1) + H(20), 'launch hardening', async () => {
    const zoneIds = ['northwind-launch.example', 'flaky.example'].map(zone);
    await morgan.must('POST', `/api/blueprints/${blueprintIds.launch}/apply?wait=true`, { zoneIds });
    // The flaky zone answers 500 on ruleset reads, so this write fails and is audited as an error.
    await morgan.post(`/api/zones/${zone('flaky.example')}/rulesets/http_request_firewall_custom/rules`, {
      rule: { description: 'Block CMS login and XML-RPC probes', expression: RULE_TEMPLATES[0]!.rule.expression, action: 'block' },
    });
  });

  await at(D(1) + H(6), 'owner tunes zones', async () => {
    await owner.must('PATCH', `/api/zones/${zone('aurora-press.example')}/ssl`, { minTlsVersion: '1.2' });
    await owner.must('PATCH', `/api/zones/${zone('northwind-cdn.example')}/settings/browser_cache_ttl`, { value: 86_400 });
    await owner.must('PATCH', `/api/zones/${zone('northwind-docs.example')}/settings/security_level`, { value: 'under_attack' });
  });
  await at(D(1) + H(5) + M(20), 'owner rolls back', async () => {
    const list = await owner.must('GET', `/api/zones/${zone('northwind-docs.example')}/snapshots?limit=1`);
    const latest = list.snapshots[0];
    if (!latest) throw new Error('no snapshot to roll back');
    await owner.must('POST', `/api/snapshots/${latest.id}/rollback`);
  });

  // Nobody decides this one: it expires 24 hours after the request.
  await at(D(1) + H(3), 'agent request that expires', async () => {
    await mcpQueue(app, agentToken, 'apply_power_tweak', {
      zone_id: zone('northwind-docs.example'),
      setting: 'http3',
      value: false,
      reason: 'A monitoring probe reports QUIC handshake failures; turn HTTP/3 off while investigating.',
    });
  });

  await at(H(20), 'inbox cleanup', async () => {
    for (const client of [owner, morgan]) {
      const inbox = await client.must('GET', '/api/notifications/inbox?limit=100');
      for (const item of inbox.notifications as Array<{ id: string; readAt: number | null }>) {
        if (!item.readAt) await client.must('POST', `/api/notifications/inbox/${item.id}/read`);
      }
    }
  });

  await at(H(9), 'jordan batch edits', async () => {
    const shop = zone('northwind-shop.example');
    const promo = await dnsRecordId(jordan, shop, 'promo.northwind-shop.example', 'A');
    await jordan.must('POST', `/api/zones/${shop}/dns/batch`, { action: 'set_ttl', recordIds: [promo], ttl: 1 });
    await jordan.must('POST', `/api/zones/${shop}/cache/purge`, { files: ['https://www.northwind-shop.example/promo'] });
  });

  await check('apex', H(6));
  await check('shop', H(6));
  await check('flaky', H(5));

  await at(H(2), 'avery updates v3 preview', async () => {
    const docs = zone('northwind-docs.example');
    const preview = await dnsRecordId(avery, docs, 'v3.northwind-docs.example', 'CNAME');
    await avery.must('PATCH', `/api/zones/${docs}/dns/${preview}`, {
      type: 'CNAME',
      name: 'v3.northwind-docs.example',
      content: 'v3-preview.northwind-docs.pages.dev',
      ttl: 1,
      proxied: true,
      comment: 'v3 documentation preview (release branch)',
    });
  });

  await at(M(55), 'unknown sign-in attempts', async () => {
    const stranger = new DemoClient(app, STRANGER_IP);
    await stranger.post('/api/auth/login', { email: 'admin@northwind.example', password: 'not-the-password' });
    await stranger.post('/api/auth/login', { email: OWNER.email, password: 'not-the-password' });
  });

  await check('shop', M(35));
  await check('apex', M(20));

  // ---- What is waiting for the owner right now -----------------------------------------

  await at(M(12), 'pending purge approval', async () => {
    await mcpQueue(app, agentToken, 'purge_zone_cache', {
      zone_id: zone('northwind-shop.example'),
      purge_everything: true,
      reason: 'Release 2026.12.3 renamed the asset bundles; cached HTML still points at the old files.',
    });
  });
  await at(M(4), 'pending dns approval', async () => {
    await mcpQueue(app, agentToken, 'upsert_dns_record', {
      zone_id: zone('northwind.example'),
      record: { type: 'A', name: 'canary', content: SHARED_IPS.lb, ttl: 120, proxied: true, comment: 'canary for the storefront API' },
      reason: 'Expose the canary build of storefront-api behind the shared load balancer.',
    });
  });

  settleApprovalLifetimes();

  // Reverse search and bulk replace read the local DNS cache: bring it in line with the fake
  // (records written through MCP approvals never passed the cache).
  await step('refresh dns cache', async () => {
    for (const z of allZones()) await owner.must('GET', `/api/zones/${z.id}/dns?refresh=true`);
  });
}
