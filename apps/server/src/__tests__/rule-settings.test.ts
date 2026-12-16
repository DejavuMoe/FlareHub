import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

// Managed Transforms and URL normalization against the demo's fake Cloudflare (`src/demo`): northwind.example
// (Enterprise: location, True-Client-IP and X-Powered-By transforms on; RFC 3986 normalization of incoming and origin
// URLs), northwind-cdn.example (Pro: security headers on; defaults) and northwind-labs.example (Free).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-rule-settings-'));
const origin = 'http://localhost:3456';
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
const { accountByKey, zoneByName } = await import('../demo/data');
const { registerFakeRoutes } = await import('../demo/fake-routes');
const { dispatch, setLatencyEnabled } = await import('../demo/router');

const northwind = accountByKey('northwind');
const enterprise = zoneByName('northwind.example');
const pro = zoneByName('northwind-cdn.example');
const free = zoneByName('northwind-labs.example');
const transforms = (zoneId: string) => `/api/zones/${zoneId}/managed-transforms`;
const normalization = (zoneId: string) => `/api/zones/${zoneId}/url-normalization`;

let app: ReturnType<typeof createApp>;
const calls: string[] = [];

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
const viewer = new Client();

beforeAll(async () => {
  database.openDatabase(config.dbPath);
  database.initDatabase();
  app = createApp();
  cfRateLimiter.reset();
  registerFakeRoutes();
  setLatencyEnabled(false);
  setCloudflareFetch(async (input, init) => {
    calls.push(`${init?.method ?? 'GET'} ${new URL(input).pathname.replace(/^\/client\/v4/, '')}`);
    return dispatch(input, init);
  });

  const password = 'test-password-settings-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  const credential = await owner.request('POST', '/api/credentials', {
    name: 'Northwind', authType: northwind.credential.authType, secret: northwind.credential.secret, accountIdHint: northwind.id,
  });
  expect(credential.status).toBe(201);
  const email = 'viewer@example.com';
  expect((await owner.request('POST', '/api/rbac/users', { email, password, bindings: [{ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global' }] })).status).toBe(201);
  expect((await viewer.request('POST', '/api/auth/login', { email, password })).status).toBe(200);
});

afterAll(() => {
  setCloudflareFetch();
  setLatencyEnabled(true);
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

const issuesOf = (json: any) => (json.issues ?? []).map((issue: any) => [issue.path, issue.format ?? issue.params?.key ?? issue.code]);

const states = (json: any) => json.transforms.map((t: any) => `${t.direction}:${t.id}=${t.enabled ? 'on' : 'off'}${t.has_conflict ? '!' : ''}`);

describe('managed transforms', () => {
  test('list what the plan allows, request ones first, in display order, with their conflicts', async () => {
    const res = await viewer.request('GET', transforms(enterprise.id));
    expect(res.status).toBe(200);
    expect(res.json.plan).toBe('enterprise');
    expect(states(res.json)).toEqual([
      'request:add_visitor_location_headers=on',
      'request:add_true_client_ip_headers=on',
      'request:remove_visitor_ip_headers=off!',
      'request:add_client_certificate_headers=off',
      'request:add_bot_protection_headers=off',
      'request:add_waf_credential_check_status_header=off',
      'request:add_waf_content_scan_status_header=off',
      'response:add_security_headers=off',
      'response:remove_x-powered-by_header=on',
    ]);
    expect(res.json.transforms[2].conflicts_with).toEqual(['add_true_client_ip_headers']);
    expect(states((await viewer.request('GET', transforms(free.id))).json)).toEqual([
      'request:add_visitor_location_headers=off',
      'request:remove_visitor_ip_headers=off',
      'request:add_waf_credential_check_status_header=off',
      'response:add_security_headers=off',
      'response:remove_x-powered-by_header=off',
    ]);
  });

  test('writes need rights, a transform the zone has and no conflict; a no-op sends nothing', async () => {
    const on = (id: string) => ({ managed_request_headers: [{ id, enabled: true }] });
    expect((await viewer.request('PATCH', transforms(pro.id), on('add_visitor_location_headers'))).status).toBe(403);
    expect((await owner.request('PATCH', transforms(pro.id), {})).status).toBe(400);
    const missing = await owner.request('PATCH', transforms(free.id), on('add_true_client_ip_headers'));
    expect([missing.status, missing.json.code]).toEqual([404, 'unknown_transform']);
    const wrongSide = await owner.request('PATCH', transforms(pro.id), on('add_security_headers'));
    expect([wrongSide.status, wrongSide.json.code]).toEqual([404, 'unknown_transform']);

    calls.length = 0;
    const clash = await owner.request('PATCH', transforms(enterprise.id), on('remove_visitor_ip_headers'));
    expect([clash.status, clash.json.code, clash.json.conflictsWith]).toEqual([422, 'transform_conflict', 'add_true_client_ip_headers']);
    const same = await owner.request('PATCH', transforms(enterprise.id), on('add_visitor_location_headers'));
    expect([same.status, same.json.changed]).toEqual([200, false]);
    expect(calls.filter((call) => !call.startsWith('GET'))).toEqual([]);
    expect(audits('managed_transforms.update')).toEqual([]);
  });

  test('turn transforms on and off, also swapping two that conflict in one change', async () => {
    const swapped = await owner.request('PATCH', transforms(enterprise.id), {
      managed_request_headers: [{ id: 'add_true_client_ip_headers', enabled: false }, { id: 'remove_visitor_ip_headers', enabled: true }],
      managed_response_headers: [{ id: 'add_security_headers', enabled: true }],
    });
    expect([swapped.status, swapped.json.changed]).toEqual([200, true]);
    expect(states(swapped.json).slice(0, 3)).toEqual([
      'request:add_visitor_location_headers=on',
      'request:add_true_client_ip_headers=off!',
      'request:remove_visitor_ip_headers=on',
    ]);
    expect(states(swapped.json).slice(-2)).toEqual(['response:add_security_headers=on', 'response:remove_x-powered-by_header=on']);

    calls.length = 0;
    const back = await owner.request('PATCH', transforms(enterprise.id), {
      managed_request_headers: [{ id: 'remove_visitor_ip_headers', enabled: false }, { id: 'add_true_client_ip_headers', enabled: true }, { id: 'add_visitor_location_headers', enabled: true }],
    });
    expect(back.json.changed).toBe(true);
    expect(calls.filter((call) => !call.startsWith('GET'))).toEqual([expect.stringMatching(/^PATCH \/zones\/[0-9a-f]+\/managed_headers$/)]);
    expect(audits('managed_transforms.update').map((a) => [a.status, a.summary])).toEqual([
      ['ok', 'Turn on remove_visitor_ip_headers, add_security_headers and turn off add_true_client_ip_headers (managed transforms) on northwind.example'],
      ['ok', 'Turn on add_true_client_ip_headers and turn off remove_visitor_ip_headers (managed transforms) on northwind.example'],
    ]);
  });
});

describe('URL normalization', () => {
  test('read the settings; writes need rights and known values; a no-op sends nothing', async () => {
    expect((await viewer.request('GET', normalization(enterprise.id))).json).toEqual({ type: 'rfc3986', scope: 'both' });
    expect((await viewer.request('GET', normalization(pro.id))).json).toEqual({ type: 'cloudflare', scope: 'incoming' });
    expect((await viewer.request('PUT', normalization(pro.id), { type: 'rfc3986', scope: 'incoming' })).status).toBe(403);
    expect(issuesOf((await owner.request('PUT', normalization(pro.id), { type: 'strict', scope: 'incoming' })).json).map((i: any) => i[0])).toEqual(['type']);
    expect(issuesOf((await owner.request('PUT', normalization(pro.id), { type: 'rfc3986', scope: 'origin' })).json).map((i: any) => i[0])).toEqual(['scope']);
    calls.length = 0;
    const same = await owner.request('PUT', normalization(pro.id), { type: 'cloudflare', scope: 'incoming' });
    expect([same.status, same.json.changed]).toEqual([200, false]);
    expect(calls.filter((call) => !call.startsWith('GET'))).toEqual([]);
    expect(audits('url_normalization.update')).toEqual([]);
  });

  test('change the type and scope, and turn it off', async () => {
    const changed = await owner.request('PUT', normalization(pro.id), { type: 'rfc3986', scope: 'both' });
    expect([changed.status, changed.json]).toEqual([200, { type: 'rfc3986', scope: 'both', changed: true }]);
    const off = await owner.request('PUT', normalization(pro.id), { type: 'rfc3986', scope: 'none' });
    expect(off.json).toEqual({ type: 'rfc3986', scope: 'none', changed: true });
    expect((await viewer.request('GET', normalization(pro.id))).json).toEqual({ type: 'rfc3986', scope: 'none' });
    expect(audits('url_normalization.update').map((a) => [a.status, a.summary])).toEqual([
      ['ok', 'Set URL normalization on northwind-cdn.example to RFC 3986, incoming URLs and requests to the origin (was Cloudflare, incoming URLs only)'],
      ['ok', 'Set URL normalization on northwind-cdn.example to RFC 3986, off (was RFC 3986, incoming URLs and requests to the origin)'],
    ]);
  });
});
