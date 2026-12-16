import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import { DetectionSchema, detectionBody, describeDetection, serializeDetection } from '../services/leaked-credentials';

// Leaked credentials detection against the demo's fake Cloudflare (`src/demo`): Northwind Trading's account token,
// its Enterprise apex zone (one custom detection seeded) and its Free scratch zone.
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-leaked-credentials-'));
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
const free = zoneByName('northwind-labs.example');
const base = (zoneId: string) => `/api/zones/${zoneId}/leaked-credentials`;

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
const operator = new Client();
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

  const password = 'test-password-leaked-1';
  expect((await owner.request('POST', '/api/auth/bootstrap', { email: 'owner@example.com', password })).status).toBe(201);
  const credential = await owner.request('POST', '/api/credentials', {
    name: 'Northwind', authType: northwind.credential.authType, secret: northwind.credential.secret, accountIdHint: northwind.id,
  });
  expect(credential.status).toBe(201);
  const users: Array<[Client, string, string]> = [
    [operator, 'operator@example.com', BUILTIN_ROLE_IDS.OPERATOR],
    [viewer, 'viewer@example.com', BUILTIN_ROLE_IDS.VIEWER],
  ];
  for (const [client, email, roleId] of users) {
    expect((await owner.request('POST', '/api/rbac/users', { email, password, bindings: [{ roleId, scopeType: 'global' }] })).status).toBe(201);
    expect((await client.request('POST', '/api/auth/login', { email, password })).status).toBe(200);
  }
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

const JSON_USER = 'lookup_json_string(http.request.body.raw, "user")';
const JSON_SECRET = 'lookup_json_string(http.request.body.raw, "secret")';

describe('parsing and serializing', () => {
  test('the username expression is required, the password one optional, both on one line', () => {
    expect(DetectionSchema.parse({ username: `  ${JSON_USER} ` })).toEqual({ username: JSON_USER });
    expect(DetectionSchema.parse({ username: JSON_USER, password: '' })).toEqual({ username: JSON_USER });
    expect(DetectionSchema.safeParse({ username: '   ' }).success).toBe(false);
    expect(DetectionSchema.safeParse({ username: 'a\nb' }).success).toBe(false);
    expect(DetectionSchema.safeParse({ username: JSON_USER, id: 'x' }).success).toBe(false);
  });

  test('bodies leave an empty password out and Cloudflare results map to detections', () => {
    expect(detectionBody({ username: JSON_USER })).toEqual({ username: JSON_USER });
    expect(detectionBody({ username: JSON_USER, password: JSON_SECRET })).toEqual({ username: JSON_USER, password: JSON_SECRET });
    expect(serializeDetection({ id: 'd1', username: JSON_USER, password: '' })).toEqual({ id: 'd1', username: JSON_USER, password: null });
    expect(serializeDetection({ username: JSON_USER })).toBeNull();
    expect(describeDetection({ username: 'u', password: 'p' })).toBe('username u; password p');
  });
});

describe('leaked credentials detection', () => {
  test('an Enterprise zone reads its switch, its fields and its custom detections', async () => {
    const res = await viewer.request('GET', base(enterprise.id));
    expect(res.status).toBe(200);
    expect(res.json.zone).toEqual({ name: 'northwind.example', plan: 'enterprise' });
    expect(res.json.enabled).toBe(true);
    expect(res.json.customAvailable).toBe(true);
    expect(res.json.detections).toHaveLength(1);
    expect(res.json.detections[0].username).toContain('"email"');
    expect(res.json.fields.map((item: { minPlan: string }) => item.minPlan)).toEqual(['free', 'pro', 'enterprise', 'enterprise', 'enterprise']);
  });

  test('other plans have no custom detections and the list is not even asked for', async () => {
    calls.length = 0;
    const res = await viewer.request('GET', base(free.id));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ enabled: false, customAvailable: false, detections: null });
    expect(calls.some((call) => call.includes('/detections'))).toBe(false);
    const add = await owner.request('POST', base(free.id) + '/detections', { username: JSON_USER });
    expect(add.status).toBe(400);
    expect(add.json.error).toContain('Enterprise');
    expect((await owner.request('PUT', base(free.id) + '/detections/any', { username: JSON_USER })).status).toBe(400);
    expect((await owner.request('DELETE', base(free.id) + '/detections/any')).status).toBe(400);
  });

  test('turning it on and off is snapshotted, audited and needs tweaks:write', async () => {
    expect((await viewer.request('PUT', base(free.id) + '/status', { enabled: true })).status).toBe(403);
    expect((await operator.request('PUT', base(free.id) + '/status', { enabled: 'yes' })).status).toBe(400);
    const on = await operator.request('PUT', base(free.id) + '/status', { enabled: true });
    expect(on.status).toBe(200);
    expect(on.json).toMatchObject({ enabled: true, changed: true });
    expect(typeof on.json.snapshotId).toBe('string');
    expect((await viewer.request('GET', base(free.id))).json.enabled).toBe(true);
    const again = await operator.request('PUT', base(free.id) + '/status', { enabled: true });
    expect(again.json).toMatchObject({ enabled: true, changed: false, snapshotId: null });
    const off = await operator.request('PUT', base(free.id) + '/status', { enabled: false });
    expect(off.json.enabled).toBe(false);
    expect(audits('leaked_credentials.status').map((row) => row.summary.split(' (')[0])).toEqual([
      'Turn on leaked credentials detection', 'Turn off leaked credentials detection',
    ]);
    // The snapshot rolls back through the same resource.
    const snapshots = await owner.request('GET', `/api/zones/${free.id}/snapshots`);
    expect(snapshots.json.snapshots[0]).toMatchObject({ resourceType: 'leaked_credential_checks', rollbackCapability: 'tweaks:write' });
  });

  test('custom detections are added, changed and removed with audits', async () => {
    expect((await viewer.request('POST', base(enterprise.id) + '/detections', { username: JSON_USER })).status).toBe(403);
    expect((await operator.request('POST', base(enterprise.id) + '/detections', { password: JSON_SECRET })).status).toBe(400);

    const added = await operator.request('POST', base(enterprise.id) + '/detections', { username: JSON_USER, password: JSON_SECRET });
    expect(added.status).toBe(201);
    const id = added.json.detection.id as string;
    expect(added.json.detection).toEqual({ id, username: JSON_USER, password: JSON_SECRET });

    const changed = await operator.request('PUT', `${base(enterprise.id)}/detections/${id}`, { username: 'http.request.uri.args["u"][0]' });
    expect(changed.status).toBe(200);
    expect(changed.json.detection).toEqual({ id, username: 'http.request.uri.args["u"][0]', password: null });
    expect((await operator.request('PUT', `${base(enterprise.id)}/detections/missing`, { username: JSON_USER })).status).toBe(404);

    const removed = await operator.request('DELETE', `${base(enterprise.id)}/detections/${id}`);
    expect(removed.status).toBe(200);
    expect((await viewer.request('GET', base(enterprise.id))).json.detections).toHaveLength(1);
    expect((await operator.request('DELETE', `${base(enterprise.id)}/detections/${id}`)).status).toBe(404);

    expect(audits('leaked_credentials.detection.create')[0]?.summary)
      .toBe(`Add a leaked credentials detection on northwind.example: username ${JSON_USER}; password ${JSON_SECRET}`);
    expect(audits('leaked_credentials.detection.update')[0]?.summary).toContain('to username http.request.uri.args["u"][0]');
    expect(audits('leaked_credentials.detection.delete')[0]?.summary).toStartWith('Remove a leaked credentials detection from northwind.example');
  });
});
