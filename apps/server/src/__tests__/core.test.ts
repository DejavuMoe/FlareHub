import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as OTPAuth from 'otpauth';

// ---------------------------------------------------------------------------------------
// Isolated environment: config/db read env at import time, so set it before importing.
// ---------------------------------------------------------------------------------------
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-test-'));
process.env.FLAREHUB_DATA_DIR = dataDir;
process.env.FLAREHUB_ORIGIN = 'http://localhost:3456';
process.env.FLAREHUB_WEB_DIST = join(dataDir, 'no-web-dist');
delete process.env.FLAREHUB_DB_PATH;
delete process.env.FLAREHUB_MASTER_KEY;
delete process.env.FLAREHUB_MASTER_KEY_FILE;

// Bun shares one module registry across test files: `config` / `db` may already be loaded by
// another suite (whose database it closed), so repoint config and open our own isolated DB.
const { config } = await import('../config');
config.dataDir = dataDir;
config.dbPath = join(dataDir, 'flarehub.db');
config.masterKeyPath = join(dataDir, 'master.key');
config.webDistDir = join(dataDir, 'no-web-dist');

const dbModule = await import('../db');
dbModule.openDatabase(config.dbPath);
const { initDatabase } = dbModule;
// Live accessor: `openDatabase` swaps the handle, so never cache it.
const sqlite = () => dbModule.sqlite;
const { createApp } = await import('../app');
const { decryptSecret } = await import('../crypto/vault');
const { setCloudflareFetch } = await import('../cloudflare/client');
const { SlidingWindowRateLimiter, RateLimitExceededError } = await import(
  '../cloudflare/rate-limiter'
);
const { sanitizeUpstreamMessage, withholdPrivateKeys, WITHHELD } = await import('../cloudflare/redact');
const { recordAudit } = await import('../audit/logger');
const { isValidSetupToken } = await import('../routes/auth');
const { detectServerEgressIp } = await import('../cloudflare/egress-ip');
const { buildFtsQuery } = await import('../routes/assets');
const { BUILTIN_ROLE_IDS } = await import('@flarehub/shared');

initDatabase();
const app = createApp();

// ---------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------
class Client {
  private cookies = new Map<string, string>();

  async request(method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
    const headers: Record<string, string> = { ...extraHeaders };
    if (this.cookies.size) {
      headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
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
  post = (path: string, body?: unknown, headers?: Record<string, string>) =>
    this.request('POST', path, body ?? {}, headers);
  put = (path: string, body: unknown) => this.request('PUT', path, body);
  patch = (path: string, body: unknown) => this.request('PATCH', path, body);
  del = (path: string) => this.request('DELETE', path);
}

const OWNER = { email: 'Owner@Example.com', password: 'correct-horse-battery', displayName: 'Owner' };
const USER_TOKEN = 'cf-user-token-GOOD-1234567890';
const ACCOUNT_TOKEN = 'cf-account-token-GOOD-1234567890';
const MIN_PAGE_ACCOUNT_TOKEN = 'cf-account-token-MINPAGE-1234567890';
const NO_ACCOUNT_READ_TOKEN = 'cf-account-token-NOREAD-1234567890';
const EMPTY_ACCOUNT_LIST_TOKEN = 'cf-account-token-EMPTYLIST-1234567890';
// Cloudflare (or a proxy in between) echoing the secret back in an error message.
const LEAKY_TOKEN = 'leaky-secret-value-01';

// Fake Cloudflare API: 2 accounts, 3 zones spread over 2 pages.
const ZONES = [
  {
    id: 'zone-a',
    name: 'example.com',
    status: 'active',
    paused: false,
    name_servers: ['ada.ns.cloudflare.com', 'bob.ns.cloudflare.com'],
    plan: { legacy_id: 'free', name: 'Free Website' },
    account: { id: 'acc00000000000000000000000000001', name: 'Acme Corp' },
  },
  {
    id: 'zone-b',
    name: 'shop-example.net',
    status: 'active',
    paused: false,
    name_servers: ['ada.ns.cloudflare.com'],
    plan: { legacy_id: 'pro', name: 'Pro Website' },
    account: { id: 'acc00000000000000000000000000001', name: 'Acme Corp' },
  },
  {
    id: 'zone-c',
    name: 'beta.io',
    status: 'pending',
    paused: false,
    name_servers: [],
    plan: { legacy_id: 'free', name: 'Free Website' },
    account: { id: 'acc-2', name: 'Beta Labs' },
  },
];
const cfCalls: string[] = [];
const discoveryPages: string[] = [];

function cfJson(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

setCloudflareFetch(async (input, init) => {
  const url = new URL(input);
  const path = url.pathname.replace(/^\/client\/v4/, '');
  cfCalls.push(path);
  const headers = new Headers(init?.headers);
  const auth = headers.get('authorization');
  if (path === '/user' && headers.get('x-auth-key') === ACCOUNT_TOKEN) {
    return cfJson({ success: false, errors: [{ code: 6003, message: 'Invalid request headers' }] }, 400);
  }
  const isAccountToken = [ACCOUNT_TOKEN, MIN_PAGE_ACCOUNT_TOKEN, NO_ACCOUNT_READ_TOKEN, EMPTY_ACCOUNT_LIST_TOKEN].some(
    (token) => auth === `Bearer ${token}`
  );
  if (isAccountToken && path === '/accounts') {
    const perPage = url.searchParams.get('per_page') ?? '';
    discoveryPages.push(perPage);
    if (auth === `Bearer ${NO_ACCOUNT_READ_TOKEN}`) {
      return cfJson({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, 403);
    }
    if (auth === `Bearer ${EMPTY_ACCOUNT_LIST_TOKEN}`) return cfJson({ success: true, result: [] });
    if (auth === `Bearer ${MIN_PAGE_ACCOUNT_TOKEN}` && perPage === '1') {
      return cfJson({ success: false, errors: [{ code: 1000, message: 'per_page must be at least 5' }] }, 400);
    }
    return cfJson({ success: true, result: [{ id: 'acc00000000000000000000000000001', name: 'Acme Corp' }] });
  }
  if (auth === `Bearer ${LEAKY_TOKEN}`) {
    return cfJson(
      {
        success: false,
        errors: [
          {
            code: 9109,
            message: `Unauthorized: token ${LEAKY_TOKEN} rejected; received Authorization: Bearer ${LEAKY_TOKEN} X-Auth-Key: 0123456789abcdef0123456789abcdef01234 ${'x'.repeat(1000)}`,
          },
        ],
        messages: [],
        result: null,
      },
      403
    );
  }
  if (auth !== `Bearer ${USER_TOKEN}` && (!isAccountToken || path === '/user/tokens/verify')) {
    return cfJson({ success: false, errors: [{ code: 1000, message: 'Invalid API Token' }], messages: [], result: null }, 401);
  }
  if (path === '/user/tokens/verify') {
    return cfJson({ success: true, errors: [], messages: [], result: { id: 'tok-1', status: 'active' } });
  }
  if (isAccountToken && path === '/accounts/acc00000000000000000000000000001/tokens/verify') {
    return cfJson({ success: true, result: { id: 'tok-account-1', status: 'active' } });
  }
  if (isAccountToken && path === '/accounts/acc00000000000000000000000000001') {
    return cfJson({ success: true, result: { id: 'acc00000000000000000000000000001', name: 'Acme Corp' } });
  }
  if (path === '/accounts') {
    return cfJson({
      success: true,
      errors: [],
      messages: [],
      result: [
        { id: 'acc00000000000000000000000000001', name: 'Acme Corp' },
        { id: 'acc-2', name: 'Beta Labs' },
      ],
      result_info: { page: 1, per_page: 50, total_pages: 1, count: 2, total_count: 2 },
    });
  }
  if (path === '/zones') {
    const page = Number(url.searchParams.get('page') ?? 1);
    const zones = isAccountToken ? ZONES.filter((zone) => zone.account.id === url.searchParams.get('account.id')) : ZONES;
    const result = page === 1 ? zones.slice(0, 2) : zones.slice(2);
    return cfJson({
      success: true,
      errors: [],
      messages: [],
      result,
      result_info: {
        page,
        per_page: 2,
        total_pages: Math.ceil(zones.length / 2),
        count: result.length,
        total_count: zones.length,
      },
    });
  }
  return cfJson({ success: false, errors: [{ code: 7003, message: 'No route' }], messages: [], result: null }, 404);
});

const owner = new Client();
let credentialId = '';
let viewerId = '';

afterAll(() => {
  setCloudflareFetch();
  try {
    sqlite().close();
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
    // Windows may keep WAL handles briefly; the temp dir is harmless.
  }
});

// ---------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------
describe('owner bootstrap & sessions', () => {
  test('status reports bootstrap needed on an empty database', async () => {
    const res = await owner.get('/api/auth/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ needsBootstrap: true, setupTokenRequired: false, authenticated: false, sso: { access: false, ssoOnly: false } });
  });

  test('protected routes reject anonymous callers', async () => {
    expect((await new Client().get('/api/auth/me')).status).toBe(401);
    expect((await new Client().get('/api/credentials')).status).toBe(401);
  });

  test('FLAREHUB_SETUP_TOKEN, when set, gates bootstrap; unset keeps setup open', () => {
    delete process.env.FLAREHUB_SETUP_TOKEN;
    expect(isValidSetupToken(undefined)).toBe(true);
    process.env.FLAREHUB_SETUP_TOKEN = 'setup-token-xyz';
    try {
      expect(isValidSetupToken(undefined)).toBe(false);
      expect(isValidSetupToken('wrong')).toBe(false);
      expect(isValidSetupToken('setup-token-xyz')).toBe(true);
    } finally {
      delete process.env.FLAREHUB_SETUP_TOKEN;
    }
  });

  test('bootstrap rejects a missing or wrong setup token when one is configured', async () => {
    process.env.FLAREHUB_SETUP_TOKEN = 'setup-token-xyz';
    try {
      const status = await new Client().get('/api/auth/status');
      expect(status.body.setupTokenRequired).toBe(true);

      const missing = await new Client().post('/api/auth/bootstrap', OWNER);
      expect(missing.status).toBe(403);
      const wrongHeader = await new Client().post('/api/auth/bootstrap', OWNER, { 'x-setup-token': 'nope' });
      expect(wrongHeader.status).toBe(403);
      const wrongBody = await new Client().post('/api/auth/bootstrap', { ...OWNER, setupToken: 'nope' });
      expect(wrongBody.status).toBe(403);
      expect(sqlite().query<{ n: number }, []>('SELECT COUNT(*) AS n FROM users').get()!.n).toBe(0);
    } finally {
      delete process.env.FLAREHUB_SETUP_TOKEN;
    }
  });

  test('bootstrap creates the Owner with argon2id and starts a session', async () => {
    // FLAREHUB_SETUP_TOKEN is unset here: first-run web setup works out of the box.
    const res = await owner.post('/api/auth/bootstrap', OWNER);
    expect(res.status).toBe(201);
    expect(res.body.user.isOwner).toBe(true);
    expect(res.body.user.email).toBe('owner@example.com');
    expect(res.body.user.bindings[0]).toMatchObject({ roleId: BUILTIN_ROLE_IDS.OWNER, scopeType: 'global' });

    const row = sqlite().query<{ password_hash: string }, []>('SELECT password_hash FROM users').get();
    expect(row!.password_hash.startsWith('$argon2id$')).toBe(true);

    const status = await owner.get('/api/auth/status');
    expect(status.body.needsBootstrap).toBe(false);
    expect(status.body.authenticated).toBe(true);
  });

  test.skipIf(process.platform === 'win32')('creates SQLite database, WAL and shared memory files with mode 0600', () => {
    for (const file of ['flarehub.db', 'flarehub.db-wal', 'flarehub.db-shm']) {
      expect(statSync(join(dataDir, file)).mode & 0o777).toBe(0o600);
    }
  });

  test('bootstrap is refused once a user exists', async () => {
    const res = await new Client().post('/api/auth/bootstrap', { ...OWNER, email: 'evil@example.com' });
    expect(res.status).toBe(409);
  });

  test('logout revokes the session and login restores it', async () => {
    expect((await owner.post('/api/auth/logout')).status).toBe(200);
    expect((await owner.get('/api/auth/me')).status).toBe(401);

    const bad = await owner.post('/api/auth/login', { email: OWNER.email, password: 'wrong-password!' });
    expect(bad.status).toBe(401);

    const ok = await owner.post('/api/auth/login', { email: OWNER.email, password: OWNER.password });
    expect(ok.status).toBe(200);
    const me = await owner.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('owner@example.com');
  });

  test('password change verifies the current password and signs out other sessions', async () => {
    const other = new Client();
    expect((await other.post('/api/auth/login', { email: OWNER.email, password: OWNER.password })).status).toBe(200);

    expect((await owner.post('/api/auth/password', { currentPassword: 'wrong-password!', newPassword: 'brand-new-password-1' })).status).toBe(400);
    expect((await owner.post('/api/auth/password', { currentPassword: OWNER.password, newPassword: 'short' })).status).toBe(400);
    const changed = await owner.post('/api/auth/password', { currentPassword: OWNER.password, newPassword: 'brand-new-password-1' });
    expect(changed.status).toBe(200);
    expect((await owner.get('/api/auth/me')).status).toBe(200);
    expect((await other.get('/api/auth/me')).status).toBe(401);
    expect((await new Client().post('/api/auth/login', { email: OWNER.email, password: OWNER.password })).status).toBe(401);

    // Restore the original password for the rest of the suite.
    expect((await owner.post('/api/auth/password', { currentPassword: 'brand-new-password-1', newPassword: OWNER.password })).status).toBe(200);
  });

  test('an invalid body names each field with the zod code and limit, never the value', async () => {
    const res = await owner.post('/api/auth/password', { currentPassword: '', newPassword: 'short-pw' });
    expect(res.status).toBe(400);
    expect(res.body.issues).toEqual([
      expect.objectContaining({ path: 'currentPassword', code: 'too_small', origin: 'string', minimum: 1 }),
      expect.objectContaining({ path: 'newPassword', code: 'too_small', origin: 'string', minimum: 10 }),
    ]);
    expect(JSON.stringify(res.body)).not.toContain('short-pw');

    const scoped = await owner.post('/api/rbac/users', {
      email: 'scoped@example.com', password: 'long-enough-password', bindings: [{ roleId: 'role_viewer', scopeType: 'zone', scopeId: '' }],
    });
    expect(scoped.status).toBe(400);
    expect(scoped.body.issues).toEqual([expect.objectContaining({ path: 'bindings.0.scopeId', code: 'custom', params: { key: 'scopeRequired' } })]);
  });
});

describe('TOTP 2FA', () => {
  let secret = '';
  const totp = () =>
    new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), algorithm: 'SHA1', digits: 6, period: 30 });

  test('setup stores an encrypted secret and enable requires a valid code', async () => {
    const setup = await owner.post('/api/auth/totp/setup');
    expect(setup.status).toBe(200);
    secret = setup.body.secret;
    expect(setup.body.otpauthUrl).toStartWith('otpauth://totp/');

    const row = sqlite()
      .query<{ id: string; totp_secret_enc: string }, []>('SELECT id, totp_secret_enc FROM users WHERE is_owner = 1')
      .get()!;
    expect(row.totp_secret_enc.startsWith('enc:v1:')).toBe(true);
    expect(row.totp_secret_enc.includes(secret)).toBe(false);
    expect(decryptSecret(row.totp_secret_enc, `user_totp:${row.id}`)).toBe(secret);

    expect((await owner.post('/api/auth/totp/enable', { code: '000000' })).status).toBe(400);
    const enable = await owner.post('/api/auth/totp/enable', { code: totp().generate() });
    expect(enable.status).toBe(200);
    expect(enable.body.totpEnabled).toBe(true);
  });

  test('login demands the second factor once TOTP is enabled', async () => {
    await owner.post('/api/auth/logout');

    const noCode = await owner.post('/api/auth/login', { email: OWNER.email, password: OWNER.password });
    expect(noCode.status).toBe(401);
    expect(noCode.body.totpRequired).toBe(true);

    const wrong = await owner.post('/api/auth/login', { email: OWNER.email, password: OWNER.password, totpCode: '123456' });
    expect(wrong.status).toBe(401);

    // The enable code was consumed (replay protection); use the next time step.
    const code = totp().generate({ timestamp: Date.now() + 30_000 });
    const ok = await owner.post('/api/auth/login', { email: OWNER.email, password: OWNER.password, totpCode: code });
    expect(ok.status).toBe(200);
    expect(ok.body.user.totpEnabled).toBe(true);

    // Replaying the same code is rejected.
    const replay = await new Client().post('/api/auth/login', { email: OWNER.email, password: OWNER.password, totpCode: code });
    expect(replay.status).toBe(401);
  });

  test('TOTP can be disabled with the account password', async () => {
    expect((await owner.post('/api/auth/totp/disable', { password: 'nope-nope-nope' })).status).toBe(400);
    const res = await owner.post('/api/auth/totp/disable', { password: OWNER.password });
    expect(res.status).toBe(200);
    expect((await owner.get('/api/auth/me')).body.user.totpEnabled).toBe(false);
  });
});

describe('credential vault & Cloudflare sync', () => {
  test('egress IP probe exposes IPv4/IPv6 with graceful fallback', async () => {
    const result = await detectServerEgressIp({
      force: true,
      probes: { ipv4: ['https://v4.test/a', 'https://v4.test/b'], ipv6: ['https://v6.test'] },
      fetchImpl: async (url) => {
        if (url === 'https://v4.test/a') return new Response('not-an-ip');
        if (url === 'https://v4.test/b') return new Response('203.0.113.7\n');
        throw new Error('network unreachable');
      },
    });
    expect(result).toMatchObject({ ipv4: '203.0.113.7', ipv6: null, cached: false });
  });

  test('invalid tokens are rejected by Cloudflare verification', async () => {
    const res = await owner.post('/api/credentials', { name: 'Bad', authType: 'user_token', secret: 'not-a-valid-token' });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Invalid API Token');
    expect(cfCalls).toContain('/user/tokens/verify');
  });

  test.each([
    [
      'discovers an Account ID for an account token', 'account_token', ACCOUNT_TOKEN, ['5'],
      ['/accounts', '/accounts/acc00000000000000000000000000001/tokens/verify'],
    ],
    [
      'recognizes an account token entered as a user token', 'user_token', ACCOUNT_TOKEN, ['1'],
      ['/user/tokens/verify', '/accounts', '/accounts/acc00000000000000000000000000001/tokens/verify'],
    ],
    [
      'retries account discovery with the minimum page size', 'user_token', MIN_PAGE_ACCOUNT_TOKEN, ['1', '5'],
      ['/user/tokens/verify', '/accounts', '/accounts', '/accounts/acc00000000000000000000000000001/tokens/verify'],
    ],
  ] as const)('%s', async (_name, authType, secret, pages, verifyCalls) => {
    const start = cfCalls.length;
    const pageStart = discoveryPages.length;
    const res = await owner.post('/api/credentials', { name: 'Account token', authType, secret });
    expect(res.status).toBe(201);
    expect(res.body.verification).toMatchObject({ valid: true, authType: 'account_token', accountId: 'acc00000000000000000000000000001' });
    expect(res.body.credential).toMatchObject({ authType: 'account_token', accountIdHint: 'acc00000000000000000000000000001' });
    expect(res.body.sync).toMatchObject({ accounts: 1, zones: 2 });
    expect(cfCalls.slice(start, start + verifyCalls.length)).toEqual([...verifyCalls]);
    expect(discoveryPages.slice(pageStart)).toEqual([...pages]);
    const id = res.body.credential.id;
    const verifyStart = cfCalls.length;
    expect((await owner.post(`/api/credentials/${id}/verify`)).body.verification.valid).toBe(true);
    expect(cfCalls.slice(verifyStart)).toEqual(['/accounts/acc00000000000000000000000000001/tokens/verify']);
    expect((await owner.del(`/api/credentials/${id}`)).status).toBe(200);
  });

  test.each([
    ['HTTP 403', NO_ACCOUNT_READ_TOKEN, 403],
    ['an empty list', EMPTY_ACCOUNT_LIST_TOKEN, 400],
  ])('requests an Account ID if automatic discovery returns %s', async (_label, secret, status) => {
    const credential = { name: 'Without account discovery', authType: 'account_token', secret };
    const res = await owner.post('/api/credentials', credential);
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('paste the Account ID shown on the Cloudflare token creation screen');
    expect(res.body.verification.httpStatus).toBe(status);

    const start = cfCalls.length;
    const created = await owner.post('/api/credentials', { ...credential, accountIdHint: 'acc00000000000000000000000000001' });
    expect(created.status).toBe(201);
    expect(cfCalls[start]).toBe('/accounts/acc00000000000000000000000000001/tokens/verify');
    expect((await owner.del(`/api/credentials/${created.body.credential.id}`)).status).toBe(200);
  });

  test('verifying a stored unverified user token saves the detected type and Account ID', async () => {
    const res = await owner.post('/api/credentials?skipVerify=true', {
      name: 'Offline account token', authType: 'user_token', secret: ACCOUNT_TOKEN,
    });
    expect(res.status).toBe(201);
    const id = res.body.credential.id;
    const verified = await owner.post(`/api/credentials/${id}/verify`);
    expect(verified.status).toBe(200);
    expect(verified.body.credential).toMatchObject({ authType: 'account_token', accountIdHint: 'acc00000000000000000000000000001', status: 'active' });
    expect((await owner.del(`/api/credentials/${id}`)).status).toBe(200);
  });

  test('Global API Key error 6003 says which credential types accept an API token', async () => {
    const res = await owner.post('/api/credentials', {
      name: 'Wrong type', authType: 'global_key', secret: ACCOUNT_TOKEN, emailHint: OWNER.email,
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Cloudflare 6003');
    expect(res.body.error).toContain('choose Account API Token or User API Token');
  });

  test('upstream Cloudflare errors are sanitized before being returned or persisted', async () => {
    const res = await owner.post('/api/credentials', { name: 'Leaky', authType: 'user_token', secret: LEAKY_TOKEN });
    expect(res.status).toBe(400);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(LEAKY_TOKEN);
    expect(raw).not.toContain('0123456789abcdef0123456789abcdef01234');
    expect(res.body.error).toContain('9109');
    expect(res.body.verification.error.length).toBeLessThanOrEqual(300);

    // Stored without verification, then synced: last_error must be sanitized too.
    const created = await owner.post('/api/credentials?skipVerify=true', {
      name: 'Leaky offline',
      authType: 'user_token',
      secret: LEAKY_TOKEN,
    });
    expect(created.status).toBe(201);
    const id = created.body.credential.id;
    const sync = await owner.post(`/api/credentials/${id}/sync`);
    expect(sync.status).toBe(502);
    expect(JSON.stringify(sync.body)).not.toContain(LEAKY_TOKEN);

    const verify = await owner.post(`/api/credentials/${id}/verify`);
    expect(verify.status).toBe(200);
    expect(verify.body.verification.valid).toBe(false);
    expect(JSON.stringify(verify.body)).not.toContain(LEAKY_TOKEN);

    const row = sqlite()
      .query<{ last_error: string }, [string]>('SELECT last_error FROM cf_credentials WHERE id = ?')
      .get(id)!;
    expect(row.last_error).not.toContain(LEAKY_TOKEN);
    expect(row.last_error.length).toBeLessThanOrEqual(320);

    const audit = sqlite().query<{ summary: string }, []>('SELECT summary FROM audit_logs').all();
    expect(audit.some((a) => a.summary.includes(LEAKY_TOKEN))).toBe(false);

    expect((await owner.del(`/api/credentials/${id}`)).status).toBe(200);
  });

  test('sanitizeUpstreamMessage masks secret-looking content and caps length', () => {
    const msg = sanitizeUpstreamMessage(
      'Authorization: Bearer abc.def-123 X-Auth-Key=deadbeef api_token: "tok123" ' +
        'zone 023e105f4ecef8ad9ca31a8372d0c353 opaque ' +
        'A'.repeat(40) +
        ' mysecret!',
      ['mysecret!']
    );
    expect(msg).not.toContain('abc.def-123');
    expect(msg).not.toContain('deadbeef');
    expect(msg).not.toContain('tok123');
    expect(msg).not.toContain('A'.repeat(40));
    expect(msg).not.toContain('mysecret!');
    expect(msg).toContain('023e105f4ecef8ad9ca31a8372d0c353'); // 32-hex ids stay readable
    expect(sanitizeUpstreamMessage('y'.repeat(5000)).length).toBeLessThanOrEqual(300);
    expect(sanitizeUpstreamMessage('line1\n\n\tline2')).toBe('line1 line2');
  });

  test('sanitizeUpstreamMessage keeps UUIDs readable but not tokens that contain one', () => {
    const uuid = '7c3f9a12-5b4e-4d8a-9f1c-2e6b8d0a4f57';
    expect(sanitizeUpstreamMessage(`certificate ${uuid} revoked`)).toBe(`certificate ${uuid} revoked`);
    expect(sanitizeUpstreamMessage(uuid.toUpperCase())).toBe(uuid.toUpperCase());
    expect(sanitizeUpstreamMessage(`${uuid}abcd`)).toBe('[REDACTED]');
    expect(sanitizeUpstreamMessage(`x${uuid}`)).toBe('[REDACTED]');
    expect(sanitizeUpstreamMessage('A'.repeat(36))).toBe('[REDACTED]');
  });

  test('withholdPrivateKeys drops key material at any depth and leaves the rest alone', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIGH\n-----END PRIVATE KEY-----';
    const result = withholdPrivateKeys([
      { id: 'c1', certificate: '-----BEGIN CERTIFICATE-----', private_key: pem, status: 'active' },
      { id: 'c2', nested: { privateKey: pem, private_key: null, keys: [{ 'private-key': pem }] } },
      'text', 3,
    ]);
    expect(result).toEqual([
      { id: 'c1', certificate: '-----BEGIN CERTIFICATE-----', private_key: WITHHELD, status: 'active' },
      { id: 'c2', nested: { privateKey: WITHHELD, private_key: null, keys: [{ 'private-key': WITHHELD }] } },
      'text', 3,
    ]);
    expect(JSON.stringify(result)).not.toContain('BEGIN PRIVATE KEY');
  });

  test('valid user token is verified, encrypted at rest, and synced (paginated)', async () => {
    const res = await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: USER_TOKEN });
    expect(res.status).toBe(201);
    expect(res.body.verification.valid).toBe(true);
    expect(res.body.sync).toMatchObject({ accounts: 2, zones: 3 });
    expect(res.body.credential.status).toBe('active');
    expect(res.body.credential.rateLimit).toMatchObject({ limit: 1200, windowSeconds: 300, warning: false });
    expect(res.body.credential.rateLimit.used).toBeGreaterThanOrEqual(4); // verify + accounts + 2 zone pages
    expect(JSON.stringify(res.body)).not.toContain(USER_TOKEN);
    credentialId = res.body.credential.id;

    const row = sqlite()
      .query<{ encrypted_secret: string }, [string]>('SELECT encrypted_secret FROM cf_credentials WHERE id = ?')
      .get(credentialId)!;
    expect(row.encrypted_secret.startsWith('enc:v1:')).toBe(true);
    expect(row.encrypted_secret.includes(USER_TOKEN)).toBe(false);
    expect(decryptSecret(row.encrypted_secret, `cf_cred:${credentialId}`)).toBe(USER_TOKEN);
    // AAD binds the ciphertext to its row id.
    expect(() => decryptSecret(row.encrypted_secret, 'cf_cred:another-id')).toThrow();

    const zoneCount = sqlite().query<{ n: number }, []>('SELECT COUNT(*) AS n FROM cf_zones').get()!.n;
    const ftsCount = sqlite().query<{ n: number }, []>('SELECT COUNT(*) AS n FROM cf_assets_fts').get()!.n;
    expect(zoneCount).toBe(3);
    expect(ftsCount).toBe(5); // 2 accounts + 3 zones
  });

  test('skipVerify stores an unverified credential without calling Cloudflare', async () => {
    const before = cfCalls.length;
    const res = await owner.post('/api/credentials?skipVerify=true', {
      name: 'Offline',
      authType: 'global_key',
      secret: 'global-key-abcdef',
      emailHint: 'ops@example.com',
    });
    expect(res.status).toBe(201);
    expect(res.body.credential.status).toBe('unverified');
    expect(res.body.credential.securityWarning).toContain('Global API Key');
    expect(cfCalls.length).toBe(before);

    const list = await owner.get('/api/credentials');
    expect(list.body.credentials).toHaveLength(2);
    expect(JSON.stringify(list.body)).not.toContain('global-key-abcdef');

    expect((await owner.del(`/api/credentials/${res.body.credential.id}`)).status).toBe(200);
  });

  test('re-verify and re-sync are idempotent', async () => {
    const verify = await owner.post(`/api/credentials/${credentialId}/verify`);
    expect(verify.status).toBe(200);
    expect(verify.body.verification.valid).toBe(true);

    const sync = await owner.post(`/api/credentials/${credentialId}/sync`);
    expect(sync.status).toBe(200);
    expect(sync.body.sync).toMatchObject({ accounts: 2, zones: 3 });
    expect(sqlite().query<{ n: number }, []>('SELECT COUNT(*) AS n FROM cf_assets_fts').get()!.n).toBe(5);
  });

  test('credentials of the same Cloudflare identity share one rate-limit bucket', async () => {
    const mk = (name: string) =>
      owner.post('/api/credentials?skipVerify=true', {
        name,
        authType: 'global_key',
        secret: `global-key-${name}-abcdef`,
        emailHint: 'Shared@Example.com',
      });
    const a = (await mk('a')).body.credential;
    const b = (await mk('b')).body.credential;
    expect(a.rateLimit.identity).toBe('email:shared@example.com');
    expect(b.rateLimit.identity).toBe('email:shared@example.com');

    await owner.post(`/api/credentials/${a.id}/verify`);
    const list = (await owner.get('/api/credentials')).body.credentials;
    const usedA = list.find((x: any) => x.id === a.id).rateLimit.used;
    const usedB = list.find((x: any) => x.id === b.id).rateLimit.used;
    expect(usedA).toBeGreaterThanOrEqual(1);
    expect(usedB).toBe(usedA);
    expect(list.find((x: any) => x.id === credentialId).rateLimit.identity).toBe(`cred:${credentialId}`);

    await owner.del(`/api/credentials/${a.id}`);
    await owner.del(`/api/credentials/${b.id}`);
  });

  test('FTS5 search finds zones by name, nameserver and id', async () => {
    const byName = await owner.get('/api/assets/search?q=example');
    expect(byName.status).toBe(200);
    const names = byName.body.results.map((r: any) => r.title).sort();
    expect(names).toEqual(['example.com', 'shop-example.net']);

    const byPrefix = await owner.get('/api/assets/search?q=sho');
    expect(byPrefix.body.results.map((r: any) => r.title)).toEqual(['shop-example.net']);

    const byNs = await owner.get('/api/assets/search?q=bob.ns');
    expect(byNs.body.results.map((r: any) => r.title)).toEqual(['example.com']);

    const accounts = await owner.get('/api/assets/search?q=acme&type=account');
    expect(accounts.body.results).toHaveLength(1);
    expect(accounts.body.results[0]).toMatchObject({ type: 'account', cfAccountId: 'acc00000000000000000000000000001' });

    // FTS syntax in user input must not break the query.
    const hostile = await owner.get(`/api/assets/search?q=${encodeURIComponent('"exa* OR NEAR(')}`);
    expect(hostile.status).toBe(200);
  });

  test('buildFtsQuery quotes every token', () => {
    expect(buildFtsQuery('Example.COM')).toBe('"example"* "com"*');
    expect(buildFtsQuery('" OR *')).toBe('"or"*');
    expect(buildFtsQuery('  ...  ')).toBeNull();
  });
});

describe('RBAC enforcement', () => {
  const viewer = new Client();
  const operator = new Client();

  test('Owner creates a global Viewer and a zone-scoped Operator', async () => {
    const v = await owner.post('/api/rbac/users', {
      email: 'viewer@example.com',
      password: 'viewer-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global' }],
    });
    expect(v.status).toBe(201);
    viewerId = v.body.user.id;

    const o = await owner.post('/api/rbac/users', {
      email: 'operator@example.com',
      password: 'operator-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'zone', scopeId: 'zone-a' }],
    });
    expect(o.status).toBe(201);

    // The Owner role can never be granted.
    const sneaky = await owner.post('/api/rbac/users', {
      email: 'sneaky@example.com',
      password: 'sneaky-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.OWNER, scopeType: 'global' }],
    });
    expect(sneaky.status).toBe(400);

    // Scoped bindings need a scope id.
    const noScope = await owner.post('/api/rbac/users', {
      email: 'noscope@example.com',
      password: 'noscope-password-1',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'zone' }],
    });
    expect(noScope.status).toBe(400);

    expect((await viewer.post('/api/auth/login', { email: 'viewer@example.com', password: 'viewer-password-1' })).status).toBe(200);
    expect((await operator.post('/api/auth/login', { email: 'operator@example.com', password: 'operator-password-1' })).status).toBe(200);
  });

  test('Viewer gets 403 on credential:manage and system:admin routes', async () => {
    expect((await viewer.get('/api/credentials')).status).toBe(403);
    expect((await viewer.post('/api/credentials', { name: 'x', authType: 'user_token', secret: USER_TOKEN })).status).toBe(403);
    expect((await viewer.post(`/api/credentials/${credentialId}/sync`)).status).toBe(403);
    expect((await viewer.del(`/api/credentials/${credentialId}`)).status).toBe(403);
    expect((await viewer.get('/api/credentials/egress-ip')).status).toBe(403);
    expect((await viewer.get('/api/rbac/users')).status).toBe(403);
    expect((await viewer.get('/api/rbac/roles')).status).toBe(403);
    expect((await viewer.post('/api/rbac/roles', { name: 'Hax', capabilities: ['system:admin'] })).status).toBe(403);
  });

  test('global Viewer sees every zone', async () => {
    const res = await viewer.get('/api/assets/zones');
    expect(res.status).toBe(200);
    expect(res.body.zones.map((z: any) => z.name)).toEqual(['beta.io', 'example.com', 'shop-example.net']);
  });

  test('zone-scoped Operator only sees its allowed zone', async () => {
    const zones = await operator.get('/api/assets/zones');
    expect(zones.status).toBe(200);
    expect(zones.body.zones.map((z: any) => z.cfZoneId)).toEqual(['zone-a']);

    const accounts = await operator.get('/api/assets/accounts');
    expect(accounts.body.accounts.map((a: any) => a.cfAccountId)).toEqual(['acc00000000000000000000000000001']);
    expect(accounts.body.accounts[0].zoneCount).toBe(1);

    const search = await operator.get('/api/assets/search?q=example');
    expect(search.body.results.map((r: any) => r.title)).toEqual(['example.com']);

    const beta = await operator.get('/api/assets/search?q=beta');
    expect(beta.body.results).toEqual([]);

    // Zone-scoped Operator lacks system:admin / credential:manage.
    expect((await operator.get('/api/rbac/users')).status).toBe(403);
    expect((await operator.get('/api/credentials')).status).toBe(403);
  });

  test('search applies RBAC scope before LIMIT', async () => {
    // 600 better-ranked hits in an account the Operator cannot see.
    const insert = sqlite().prepare(
      `INSERT INTO cf_assets_fts (asset_type, asset_id, cf_account_id, cf_zone_id, title, subtitle, content)
       VALUES ('zone', ?, 'acc-noise', ?, ?, 'noise', 'example example example')`
    );
    sqlite().transaction(() => {
      for (let i = 0; i < 600; i++) insert.run(`noise-${i}`, `noise-zone-${i}`, `example${i}.example`);
    })();
    try {
      const scoped = await operator.get('/api/assets/search?q=example&limit=1');
      expect(scoped.status).toBe(200);
      expect(scoped.body.results.map((r: any) => r.cfZoneId)).toEqual(['zone-a']);

      const all = await owner.get('/api/assets/search?q=example&limit=5');
      expect(all.body.results).toHaveLength(5);
      expect(all.body.results.some((r: any) => r.cfAccountId === 'acc-noise')).toBe(true);
    } finally {
      sqlite().run(`DELETE FROM cf_assets_fts WHERE cf_account_id = 'acc-noise'`);
    }
  });

  test('passkey ceremonies require user verification', async () => {
    const login = await new Client().post('/api/auth/passkey/login/options', {});
    expect(login.status).toBe(200);
    expect(login.body.userVerification).toBe('required');

    const register = await operator.post('/api/auth/passkey/register/options');
    expect(register.status).toBe(200);
    expect(register.body.authenticatorSelection.userVerification).toBe('required');
  });

  test('a zone-scoped Admin binding does not grant global-only capabilities', async () => {
    const res = await owner.post('/api/rbac/users', {
      email: 'zone-admin@example.com',
      password: 'zone-admin-password',
      bindings: [{ roleId: BUILTIN_ROLE_IDS.ADMIN, scopeType: 'zone', scopeId: 'zone-b' }],
    });
    expect(res.status).toBe(201);
    const zoneAdmin = new Client();
    await zoneAdmin.post('/api/auth/login', { email: 'zone-admin@example.com', password: 'zone-admin-password' });
    expect((await zoneAdmin.get('/api/rbac/users')).status).toBe(403);
    expect((await zoneAdmin.get('/api/credentials')).status).toBe(403);
    const zones = await zoneAdmin.get('/api/assets/zones');
    expect(zones.body.zones.map((z: any) => z.cfZoneId)).toEqual(['zone-b']);
  });

  test('roles: built-ins are protected, custom roles can be created and deleted', async () => {
    const roles = await owner.get('/api/rbac/roles');
    expect(roles.status).toBe(200);
    expect(roles.body.roles.filter((r: any) => r.isBuiltin)).toHaveLength(4);

    expect((await owner.del(`/api/rbac/roles/${BUILTIN_ROLE_IDS.VIEWER}`)).status).toBe(403);

    const created = await owner.post('/api/rbac/roles', { name: 'DNS Editor', capabilities: ['asset:read', 'dns:write'] });
    expect(created.status).toBe(201);
    expect((await owner.post('/api/rbac/roles', { name: 'DNS Editor', capabilities: ['asset:read'] })).status).toBe(409);
    expect((await owner.put(`/api/rbac/roles/${BUILTIN_ROLE_IDS.VIEWER}`, { name: 'Viewer+', capabilities: ['asset:read'] })).status).toBe(403);
    const edited = await owner.put(`/api/rbac/roles/${created.body.role.id}`, { name: 'DNS Admin', capabilities: ['asset:read', 'dns:write', 'cache:purge'] });
    expect(edited.status).toBe(200);
    expect(edited.body.role).toMatchObject({ name: 'DNS Admin', capabilities: ['asset:read', 'dns:write', 'cache:purge'] });
    expect((await owner.del(`/api/rbac/roles/${created.body.role.id}`)).status).toBe(200);
  });

  test('the Owner cannot be demoted or disabled', async () => {
    const ownerId = (await owner.get('/api/auth/me')).body.user.userId;
    const demote = await owner.put(`/api/rbac/users/${ownerId}/bindings`, {
      bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global' }],
    });
    expect(demote.status).toBe(403);
    expect((await owner.patch(`/api/rbac/users/${ownerId}/status`, { status: 'disabled' })).status).toBe(403);
  });

  test('re-scoping and disabling users take effect immediately', async () => {
    const rescoped = await owner.put(`/api/rbac/users/${viewerId}/bindings`, {
      bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'account', scopeId: 'acc-2' }],
    });
    expect(rescoped.status).toBe(200);
    const zones = await viewer.get('/api/assets/zones');
    expect(zones.body.zones.map((z: any) => z.name)).toEqual(['beta.io']);

    const disabled = await owner.patch(`/api/rbac/users/${viewerId}/status`, { status: 'disabled' });
    expect(disabled.status).toBe(200);
    expect(disabled.body.user.status).toBe('disabled');
    expect((await viewer.get('/api/auth/me')).status).toBe(401);
    expect((await viewer.post('/api/auth/login', { email: 'viewer@example.com', password: 'viewer-password-1' })).status).toBe(401);
  });
});

describe('audit log', () => {
  test('admins see all entries, other users only their own', async () => {
    const all = await owner.get('/api/audit?pageSize=200');
    expect(all.status).toBe(200);
    expect(all.body.scope).toBe('all');
    const actions = new Set(all.body.entries.map((e: any) => e.action));
    for (const a of ['auth.bootstrap', 'auth.login', 'credential.create', 'credential.sync', 'rbac.user.create']) {
      expect(actions.has(a)).toBe(true);
    }
    expect(all.body.entries.some((e: any) => e.summary.includes(USER_TOKEN))).toBe(false);

    const paged = await owner.get('/api/audit?page=2&pageSize=5');
    expect(paged.body.entries).toHaveLength(5);
    expect(paged.body.total).toBe(all.body.total);

    const operator = new Client();
    await operator.post('/api/auth/login', { email: 'operator@example.com', password: 'operator-password-1' });
    const own = await operator.get('/api/audit');
    expect(own.status).toBe(200);
    expect(own.body.scope).toBe('scoped');
    expect(own.body.entries.length).toBeGreaterThan(0);
    expect(own.body.entries.every((e: any) => e.actorEmail === 'operator@example.com')).toBe(true);
  });

  test('scoped users only see entries targeting their authorized scopes', async () => {
    const ownerId = (await owner.get('/api/auth/me')).body.user.userId;
    for (const targetScope of ['zone:zone-a', 'zone:zone-b', 'zone:zone-c', 'account:acc00000000000000000000000000001', 'account:acc-2']) {
      await recordAudit({ actorUserId: ownerId, action: 'test.scoped', targetScope, summary: targetScope, status: 'ok' });
    }
    const scopesFor = async (client: Client) =>
      (await client.get('/api/audit?action=test.scoped&pageSize=200')).body.entries.map((e: any) => e.targetScope).sort();

    // Zone-scoped Operator (zone-a): only zone:zone-a.
    const operator = new Client();
    await operator.post('/api/auth/login', { email: 'operator@example.com', password: 'operator-password-1' });
    expect(await scopesFor(operator)).toEqual(['zone:zone-a']);
    const operatorAll = (await operator.get('/api/audit?pageSize=200')).body.entries;
    expect(operatorAll.some((e: any) => e.action === 'credential.create')).toBe(false); // owner's global actions

    // Account-scoped Viewer (acc00000000000000000000000000001): the account plus every zone inside it.
    const mkUser = async (email: string, scopeType: string, scopeId?: string) => {
      const res = await owner.post('/api/rbac/users', {
        email,
        password: 'audit-user-password',
        bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType, scopeId }],
      });
      expect(res.status).toBe(201);
      const client = new Client();
      await client.post('/api/auth/login', { email, password: 'audit-user-password' });
      return client;
    };
    const acctViewer = await mkUser('acct-viewer@example.com', 'account', 'acc00000000000000000000000000001');
    expect(await scopesFor(acctViewer)).toEqual(['account:acc00000000000000000000000000001', 'zone:zone-a', 'zone:zone-b']);

    // Global Viewer: everything.
    const globalViewer = await mkUser('global-viewer@example.com', 'global');
    const all = await globalViewer.get('/api/audit?action=test.scoped&pageSize=200');
    expect(all.body.scope).toBe('all');
    expect(all.body.entries).toHaveLength(5);
  });
});

describe('rate limiter', () => {
  test('tracks usage, warns at 80%, defers background work and blocks at the limit', () => {
    let now = 1_000_000;
    const warnings: string[] = [];
    const limiter = new SlidingWindowRateLimiter({
      limit: 10,
      windowMs: 1_000,
      now: () => now,
      onWarning: (key) => warnings.push(key),
    });

    for (let i = 0; i < 7; i++) limiter.consume('cred:a', 'background');
    expect(limiter.status('cred:a')).toMatchObject({ used: 7, limit: 10, warning: false });

    limiter.consume('cred:a');
    expect(limiter.status('cred:a').warning).toBe(true);
    expect(warnings).toEqual(['cred:a']);

    expect(() => limiter.consume('cred:a', 'background')).toThrow(RateLimitExceededError);
    limiter.consume('cred:a');
    limiter.consume('cred:a');
    expect(() => limiter.consume('cred:a')).toThrow(RateLimitExceededError);
    expect(limiter.status('cred:b').used).toBe(0); // identities are isolated

    now += 1_001; // window slides
    expect(limiter.status('cred:a')).toMatchObject({ used: 0, warning: false });
    limiter.consume('cred:a');

    limiter.markBlocked('cred:a');
    expect(() => limiter.consume('cred:a')).toThrow(RateLimitExceededError);
    expect(limiter.status('cred:a').warning).toBe(true);
  });
});

describe('static SPA hosting', () => {
  let distApp: ReturnType<typeof createApp>;

  beforeAll(() => {
    const dist = join(dataDir, 'web-dist');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<!doctype html><div id="root"></div>');
    writeFileSync(join(dist, 'assets', 'app.js'), 'console.log(1)');
    distApp = createApp({ webDistDir: dist });
  });

  test('serves files, falls back to index.html, and never shadows /api or /mcp', async () => {
    const deep = await distApp.request('/zones/example.com/dns');
    expect(deep.status).toBe(200);
    expect(await deep.text()).toContain('id="root"');

    const asset = await distApp.request('/assets/app.js');
    expect(asset.status).toBe(200);
    expect(asset.headers.get('cache-control')).toContain('immutable');

    expect((await distApp.request('/assets/missing.js')).status).toBe(404);
    expect((await distApp.request('/../../etc/passwd')).status).not.toBe(500);

    const api = await distApp.request('/api/does-not-exist');
    expect(api.status).toBe(404);
    expect(await api.json()).toEqual({ error: 'Not found' });

    expect((await distApp.request('/mcp')).status).toBe(404);
    expect((await distApp.request('/api/health')).status).toBe(200);
  });
});
