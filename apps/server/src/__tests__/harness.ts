import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import type { DemoAccountKey } from '../demo/data';

/**
 * Test harness: an isolated FlareHub (its own data directory and SQLite file) wired to the demo's
 * stateful fake Cloudflare (`src/demo`), so tests exercise the same upstream behaviour the demo and
 * the self-check do instead of each keeping a hand-written fake.
 *
 * ```ts
 * const h = await demoHarness('certificates');
 * const owner = await h.owner('northwind');        // bootstraps, adds the account's credential
 * const viewer = await h.user('viewer', { zone: zone.id });
 * h.override('POST', /\/ssl\/certificate_packs\/order$/, () => h.cfError(403, 1450, 'ACM is not active'), { once: true });
 * ```
 *
 * Every upstream call is recorded in `h.calls`. `override()` answers matching calls before the fake
 * does — for failures the fake never produces on its own (a refused order, an unreadable quota).
 */

export interface UpstreamCall {
  method: string;
  /** Path below `/client/v4`. */
  path: string;
  search: string;
  /** Parsed JSON body, when there is one. */
  body: any;
}

export interface Reply {
  status: number;
  body: any;
  headers: Headers;
}

type Override = {
  method: string;
  pattern: RegExp;
  handler: (call: UpstreamCall) => Response | undefined | Promise<Response | undefined>;
  once: boolean;
};

const ROLE_IDS = {
  owner: BUILTIN_ROLE_IDS.OWNER,
  admin: BUILTIN_ROLE_IDS.ADMIN,
  operator: BUILTIN_ROLE_IDS.OPERATOR,
  viewer: BUILTIN_ROLE_IDS.VIEWER,
} as const;

export type RoleName = keyof typeof ROLE_IDS;
export type Scope = { zone: string } | { account: string } | 'global';

const ORIGIN = 'http://localhost:3456';
const PASSWORD = 'harness-password-1';

export async function demoHarness(name: string) {
  const dataDir = mkdtempSync(join(tmpdir(), `flarehub-${name}-`));
  process.env.FLAREHUB_DATA_DIR = dataDir;
  process.env.FLAREHUB_ORIGIN = ORIGIN;
  process.env.FLAREHUB_WEB_DIST = join(dataDir, 'no-web-dist');
  delete process.env.FLAREHUB_DB_PATH;
  delete process.env.FLAREHUB_MASTER_KEY;
  delete process.env.FLAREHUB_MASTER_KEY_FILE;

  // Re-pointed explicitly: another test file in the same run may have loaded the config first.
  const { config } = await import('../config');
  config.dataDir = dataDir;
  config.dbPath = join(dataDir, 'flarehub.db');
  config.masterKeyPath = join(dataDir, 'master.key');
  config.webDistDir = join(dataDir, 'no-web-dist');

  const database = await import('../db');
  database.openDatabase(config.dbPath);
  database.initDatabase();
  // Module state outlives the previous file's database: a zone synced there is not synced here.
  (await import('../services/dns')).forgetDnsSyncMarkers();

  const { createApp } = await import('../app');
  const { setCloudflareFetch } = await import('../cloudflare/client');
  const { cfRateLimiter } = await import('../cloudflare/rate-limiter');
  const { accountByKey } = await import('../demo/data');
  const { registerFakeRoutes } = await import('../demo/fake-routes');
  const { dispatch, errorResponse, ok, setLatencyEnabled } = await import('../demo/router');

  const app = createApp();
  cfRateLimiter.reset();
  registerFakeRoutes();
  setLatencyEnabled(false);
  const { setTailConnector } = await import('../services/worker-tail');
  setTailConnector((await import('../demo/fake-compute')).demoTailConnector);

  const calls: UpstreamCall[] = [];
  const overrides: Override[] = [];
  setCloudflareFetch(async (input, init) => {
    const url = new URL(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: UpstreamCall = { method, path: url.pathname.replace(/^\/client\/v4/, ''), search: url.search, body };
    calls.push(call);
    for (const override of overrides) {
      if ((override.method !== '*' && override.method !== method) || !override.pattern.test(call.path)) continue;
      const answer = await override.handler(call);
      if (!answer) continue;
      if (override.once) overrides.splice(overrides.indexOf(override), 1);
      return answer;
    }
    return dispatch(input, init);
  });

  class Client {
    private cookies = new Map<string, string>();

    async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
      const sent = new Headers(headers);
      if (this.cookies.size) sent.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
      if (body !== undefined && !sent.has('content-type')) sent.set('content-type', 'application/json');
      const response = await app.request(ORIGIN + path, {
        method, headers: sent, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      });
      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(';');
        const at = pair!.indexOf('=');
        const key = pair!.slice(0, at).trim();
        const value = pair!.slice(at + 1).trim();
        if (!value || /max-age=0/i.test(cookie)) this.cookies.delete(key);
        else this.cookies.set(key, value);
      }
      const text = await response.text();
      let parsed: any = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // Not JSON (exports, downloads): keep the text.
      }
      return { status: response.status, body: parsed, headers: response.headers };
    }

    /** The raw response of a GET, for a stream the test reads part of; abort `signal` to hang up. */
    open = (path: string, signal?: AbortSignal) => {
      const sent = new Headers();
      if (this.cookies.size) sent.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
      return app.request(ORIGIN + path, { headers: sent, signal });
    };

    get = (path: string) => this.request('GET', path);
    post = (path: string, body: unknown = {}) => this.request('POST', path, body);
    put = (path: string, body: unknown = {}) => this.request('PUT', path, body);
    patch = (path: string, body: unknown = {}) => this.request('PATCH', path, body);
    del = (path: string, body?: unknown) => this.request('DELETE', path, body);
  }

  let ownerClient: Client | null = null;
  let users = 0;

  const harness = {
    app,
    config,
    database,
    calls,
    Client,
    /** A client with no session. */
    anonymous: () => new Client(),
    /**
     * The first user (bootstrapped as owner), with the credentials of the given demo accounts stored.
     * Call once, before `user()`.
     */
    async owner(...accounts: DemoAccountKey[]) {
      if (ownerClient) throw new Error('owner() already called');
      const client = new Client();
      const boot = await client.post('/api/auth/bootstrap', { email: 'owner@harness.test', password: PASSWORD });
      if (boot.status !== 201) throw new Error(`bootstrap failed: ${boot.status} ${JSON.stringify(boot.body)}`);
      for (const key of accounts) {
        const account = accountByKey(key);
        const stored = await client.post('/api/credentials', {
          name: account.credential.name, authType: account.credential.authType, secret: account.credential.secret,
          ...(account.credential.email ? { emailHint: account.credential.email } : {}), accountIdHint: account.id,
        });
        if (stored.status !== 201) throw new Error(`credential for ${key} failed: ${stored.status} ${JSON.stringify(stored.body)}`);
      }
      ownerClient = client;
      return client;
    },
    /** Another signed-in user with one role binding (`scope` defaults to global). */
    async user(role: RoleName, scope: Scope = 'global') {
      if (!ownerClient) throw new Error('call owner() first');
      const email = `${role}-${++users}@harness.test`;
      const binding = scope === 'global' ? { roleId: ROLE_IDS[role], scopeType: 'global' }
        : 'zone' in scope ? { roleId: ROLE_IDS[role], scopeType: 'zone', scopeId: scope.zone }
        : { roleId: ROLE_IDS[role], scopeType: 'account', scopeId: scope.account };
      const created = await ownerClient.post('/api/rbac/users', { email, password: PASSWORD, bindings: [binding] });
      if (created.status !== 201) throw new Error(`user ${email} failed: ${created.status} ${JSON.stringify(created.body)}`);
      const client = new Client();
      const login = await client.post('/api/auth/login', { email, password: PASSWORD });
      if (login.status !== 200) throw new Error(`login ${email} failed: ${login.status}`);
      return client;
    },
    /** Answers matching upstream calls before the fake does; a handler returning undefined passes the call on. */
    override(method: string, pattern: RegExp, handler: Override['handler'], options: { once?: boolean } = {}) {
      const entry: Override = { method: method.toUpperCase(), pattern, handler, once: options.once ?? false };
      overrides.unshift(entry);
      return () => {
        const at = overrides.indexOf(entry);
        if (at >= 0) overrides.splice(at, 1);
      };
    },
    /** A Cloudflare error envelope, for overrides. */
    cfError: (status: number, code: number, message: string) => errorResponse(status, code, message),
    /** A Cloudflare success envelope, for overrides. */
    cfOk: (result: unknown) => ok(result),
    /** Upstream writes (anything but GET) whose path contains `fragment`. */
    writes: (fragment = '') => calls.filter((call) => call.method !== 'GET' && call.path.includes(fragment)),
    /** Audit rows for an action, oldest first. */
    audits: (action: string) => database.sqlite
      .query<{ status: string; summary: string; targetScope: string; cfStatusCode: number | null }, [string]>(
        'SELECT status, summary, target_scope AS targetScope, cf_status_code AS cfStatusCode FROM audit_logs WHERE action = ? ORDER BY created_at, rowid',
      ).all(action),
    cleanup() {
      setCloudflareFetch();
      setTailConnector(null);
      setLatencyEnabled(true);
      cfRateLimiter.reset();
      try {
        database.sqlite.close();
      } catch {
        // Already closed.
      }
      try {
        rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Windows may hold SQLite WAL handles briefly (EBUSY); the temp dir is harmless.
      }
    },
  };
  return harness;
}

export type Harness = Awaited<ReturnType<typeof demoHarness>>;
