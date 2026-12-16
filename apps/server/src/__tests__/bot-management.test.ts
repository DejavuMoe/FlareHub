import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-bots-'));
const origin = 'http://localhost:3459';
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

let app: ReturnType<typeof createApp>;
const token = 'cf-bots-test-token';
const FREE_ZONE = 'zone-bot-free';
const PRO_ZONE = 'zone-bot-pro';
const ENT_ZONE = 'zone-bot-ent';
const base = (zone: string) => `/api/zones/${zone}/bots`;

class Client {
  private cookie = '';

  async request(method: string, path: string, body?: unknown) {
    const headers = new Headers({ cookie: this.cookie });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await app.request(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    this.cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? this.cookie;
    return { status: response.status, json: await response.json() as any };
  }
}

const owner = new Client();
const reader = new Client();

// ---- Fake Cloudflare: one bot configuration per zone, shaped by its product -------------------------

const COMMON = { enable_js: true, ai_bots_protection: 'block', crawler_protection: 'disabled', is_robots_txt_managed: false, ai_training: 'disabled', using_latest_model: true };
const PRODUCT_FIELDS: Record<string, string[]> = {
  [FREE_ZONE]: ['fight_mode'],
  [PRO_ZONE]: ['sbfm_definitely_automated', 'sbfm_verified_bots', 'sbfm_static_resource_protection', 'optimize_wordpress'],
  [ENT_ZONE]: ['auto_update_model', 'bm_cookie_enabled', 'suppress_session_score'],
};
const configs = new Map<string, Record<string, unknown>>();
const calls: Array<{ method: string; path: string; body?: any }> = [];

function seed() {
  configs.set(FREE_ZONE, { ...COMMON, fight_mode: true, stale_zone_configuration: { sbfm_definitely_automated: 'block', sbfm_likely_automated: null } });
  configs.set(PRO_ZONE, { ...COMMON, sbfm_definitely_automated: 'managed_challenge', sbfm_verified_bots: 'allow', sbfm_static_resource_protection: false, optimize_wordpress: false });
  configs.set(ENT_ZONE, { ...COMMON, auto_update_model: true, bm_cookie_enabled: true, suppress_session_score: false, ai_agents: { openai_agent: 'disabled' } });
}

const envelope = (result: unknown) => Response.json({ success: true, result, errors: [], messages: [] });
const failure = (status: number, code: number, message: string) =>
  Response.json({ success: false, result: null, errors: [{ code, message }], messages: [] }, { status });

beforeAll(async () => {
  database.openDatabase(config.dbPath);
  database.initDatabase();
  app = createApp();
  cfRateLimiter.reset();
  seed();
  setCloudflareFetch(async (input, init) => {
    const url = new URL(input);
    const path = url.pathname.replace(/^\/client\/v4/, '');
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/user/tokens/verify') return envelope({ id: 'token', status: 'active' });
    if (method === 'GET' && path === '/accounts') return envelope([{ id: 'acc-bots', name: 'Bots account' }]);
    if (method === 'GET' && path === '/zones') {
      return envelope([
        { id: FREE_ZONE, name: 'blog.example', status: 'active', account: { id: 'acc-bots' }, plan: { legacy_id: 'free' } },
        { id: PRO_ZONE, name: 'shop.example', status: 'active', account: { id: 'acc-bots' }, plan: { legacy_id: 'pro' } },
        { id: ENT_ZONE, name: 'bank.example', status: 'active', account: { id: 'acc-bots' }, plan: { legacy_id: 'enterprise' } },
      ]);
    }
    const zone = /^\/zones\/(zone-bot-[a-z]+)\/bot_management$/.exec(path)?.[1];
    if (!zone) return failure(404, 1001, `No route for ${method} ${path}`);
    const current = configs.get(zone)!;
    if (method === 'PUT') {
      const allowed = new Set([...Object.keys(COMMON), 'jsd_api_results_enabled', 'content_bots_protection', 'ai_agents', ...PRODUCT_FIELDS[zone]!]);
      const foreign = Object.keys(body).filter((key) => !allowed.has(key));
      if (foreign.length) return failure(400, 1004, `invalid fields: ${foreign.join(', ')}`);
      Object.assign(current, body);
    }
    return envelope({ ...current });
  });

  const password = 'test-password-bots-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  expect((await owner.request('POST', '/api/credentials', { name: 'Test', authType: 'user_token', secret: token })).status).toBe(201);
  expect((await owner.request('POST', '/api/rbac/users', {
    email: 'reader@example.com', password, bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'zone', scopeId: PRO_ZONE }],
  })).status).toBe(201);
  expect((await reader.request('POST', '/api/auth/login', { email: 'reader@example.com', password })).status).toBe(200);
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

function audits(action: string) {
  return database.sqlite.query<{ status: string; summary: string }, [string]>(
    'SELECT status, summary FROM audit_logs WHERE action = ? ORDER BY created_at'
  ).all(action);
}

const writes = (mark: number) => calls.slice(mark).filter((call) => call.method !== 'GET');

describe('bot protection', () => {
  test('reads each zone\'s product with only its settings, and what an earlier plan left active', async () => {
    const free = await owner.request('GET', base(FREE_ZONE));
    expect(free.status).toBe(200);
    expect(free.json).toMatchObject({ zone: { plan: 'free' }, variant: 'fight_mode', usingLatestModel: true, stale: { sbfm_definitely_automated: 'block' } });
    expect(free.json.settings).toEqual({ fight_mode: true, enable_js: true, ai_bots_protection: 'block', crawler_protection: 'disabled', is_robots_txt_managed: false, ai_training: 'disabled' });
    expect((await owner.request('GET', base(PRO_ZONE))).json).toMatchObject({ variant: 'sbfm_pro', stale: null, settings: { sbfm_definitely_automated: 'managed_challenge' } });
    const ent = await owner.request('GET', base(ENT_ZONE));
    expect(ent.json).toMatchObject({ variant: 'enterprise', settings: { auto_update_model: true, ai_agents: { openai_agent: 'disabled' } } });
    expect(ent.json.settings).not.toHaveProperty('fight_mode');
  });

  test('a change goes through a snapshot-tracked PUT of the whole configuration; the same values change nothing', async () => {
    const mark = calls.length;
    const res = await owner.request('PATCH', base(PRO_ZONE), { sbfm_definitely_automated: 'block', ai_bots_protection: 'disabled' });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ changed: true, overview: { settings: { sbfm_definitely_automated: 'block', ai_bots_protection: 'disabled' } } });
    const [put] = writes(mark);
    expect(put).toMatchObject({ method: 'PUT', path: `/zones/${PRO_ZONE}/bot_management` });
    // Read-only fields stay out; the settings not changed are sent as they were.
    expect(put!.body).toEqual({
      enable_js: true, ai_bots_protection: 'disabled', crawler_protection: 'disabled', is_robots_txt_managed: false, ai_training: 'disabled',
      sbfm_definitely_automated: 'block', sbfm_verified_bots: 'allow', sbfm_static_resource_protection: false, optimize_wordpress: false,
    });
    expect(audits('bots.update')).toEqual([expect.objectContaining({
      status: 'ok', summary: expect.stringContaining('Update bot protection: sbfm_definitely_automated managed_challenge → block; ai_bots_protection block → disabled'),
    })]);
    const again = await owner.request('PATCH', base(PRO_ZONE), { sbfm_definitely_automated: 'block' });
    expect(again.json).toMatchObject({ changed: false, snapshotId: null });
    expect(writes(mark)).toHaveLength(1);
  });

  test('settings of another product are refused before Cloudflare', async () => {
    const mark = calls.length;
    for (const [zone, body] of [
      [PRO_ZONE, { fight_mode: false }],
      [PRO_ZONE, { sbfm_likely_automated: 'block' }],
      [FREE_ZONE, { sbfm_verified_bots: 'block' }],
      [FREE_ZONE, { auto_update_model: false }],
      [ENT_ZONE, { sbfm_definitely_automated: 'block' }],
    ] as const) {
      const res = await owner.request('PATCH', base(zone), body);
      expect(res.status).toBe(422);
      expect(res.json.issues[0]).toMatchObject({ code: 'plan_required', path: [Object.keys(body)[0]] });
    }
    expect(writes(mark)).toEqual([]);
  });

  test('validates values', async () => {
    expect((await owner.request('PATCH', base(FREE_ZONE), { ai_training: 'maybe' })).status).toBe(400);
    expect((await owner.request('PATCH', base(FREE_ZONE), { fight_mode: 'yes' })).status).toBe(400);
    expect((await owner.request('PATCH', base(FREE_ZONE), { using_latest_model: false })).status).toBe(400);
    expect((await owner.request('PATCH', base(FREE_ZONE), {})).status).toBe(400);
    expect((await owner.request('PATCH', base(ENT_ZONE), { ai_agents: { 'Not An Agent': 'block' } })).status).toBe(400);
    expect((await owner.request('PATCH', base(ENT_ZONE), { ai_agents: { openai_agent: 'block', anthropic_agent: 'only_on_ad_pages' } })).status).toBe(200);
    expect(configs.get(ENT_ZONE)!.ai_agents).toEqual({ openai_agent: 'block', anthropic_agent: 'only_on_ad_pages' });
  });

  test('viewers read but cannot change bot protection', async () => {
    expect((await reader.request('GET', base(PRO_ZONE))).status).toBe(200);
    expect((await reader.request('PATCH', base(PRO_ZONE), { enable_js: false })).status).toBe(403);
  });

  test('rolling back the snapshot restores the earlier settings', async () => {
    const res = await owner.request('PATCH', base(FREE_ZONE), { fight_mode: false, is_robots_txt_managed: true });
    expect(res.json.changed).toBe(true);
    expect((await owner.request('POST', `/api/snapshots/${res.json.snapshotId}/rollback`)).status).toBe(200);
    expect((await owner.request('GET', base(FREE_ZONE))).json.settings).toMatchObject({ fight_mode: true, is_robots_txt_managed: false });
  });

  test('the residual JavaScript tweak leaves fight_mode out on a Super Bot Fight Mode zone', async () => {
    const mark = calls.length;
    const res = await owner.request('POST', `/api/zones/${PRO_ZONE}/tweaks/enable_js/apply`, {});
    expect(res.status).toBe(200);
    expect(writes(mark)[0]?.body).toEqual({ enable_js: false });
  });
});
