import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';

// Live events (server-sent) and the global bulk job list.
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-live-'));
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

let app: ReturnType<typeof createApp>;
const calls: string[] = [];
const graphql: Array<{ query: string; variables: any }> = [];

class Client {
  private cookie = '';

  async request(method: string, path: string, body?: unknown) {
    const headers = new Headers({ cookie: this.cookie });
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await app.request(origin + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    this.cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? this.cookie;
    const text = await response.text();
    return { status: response.status, json: (text ? JSON.parse(text) : null) as any };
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
    if (new URL(input).pathname.endsWith('/graphql') && typeof init?.body === 'string') graphql.push(JSON.parse(init.body));
    return dispatch(input, init);
  });

  const password = 'test-password-live-1';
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
    const bindings = client === operator ? [{ roleId, scopeType: 'zone', scopeId: enterprise.id }] : [{ roleId, scopeType: 'global' }];
    expect((await owner.request('POST', '/api/rbac/users', { email, password, bindings })).status).toBe(201);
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


const { closeAllStreams, publish, subscribe, liveSubscriberCount } = await import('../services/live-events');
const { createBulkJob, finalizeBulkJob } = await import('../services/power-tweaks');

const settle = () => new Promise((resolve) => setTimeout(resolve, 600));

describe('live events', () => {
  test('a burst reaches each listener once per kind, and only the users it names', async () => {
    const a: string[] = [];
    const b: string[] = [];
    const offA = subscribe('user-a', (event) => a.push(event));
    const offB = subscribe('user-b', (event) => b.push(event));
    for (let i = 0; i < 5; i++) publish('jobs');
    publish('notifications', ['user-a']);
    await settle();
    expect(a.sort()).toEqual(['jobs', 'notifications']);
    expect(b).toEqual(['jobs']);
    offA();
    offB();
    expect(liveSubscriberCount()).toBe(0);
  });

  test('the stream opens with ready, then carries events; it needs a session', async () => {
    expect((await app.request(origin + '/api/events')).status).toBe(401);
    const cookie = (owner as any).cookie as string;
    const controller = new AbortController();
    const response = await app.request(origin + '/api/events', { headers: { cookie }, signal: controller.signal });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const until = async (needle: string) => {
      while (!text.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value);
      }
      return text.includes(needle);
    };
    expect(await until('event: ready')).toBe(true);
    publish('approvals');
    expect(await until('event: approvals')).toBe(true);
    expect(text).toContain('data: {}');
    await reader.cancel();
    controller.abort();
    await settle();
    expect(liveSubscriberCount()).toBe(0);
  });

  test('shutdown ends open streams', async () => {
    const cookie = (owner as any).cookie as string;
    const response = await app.request(origin + '/api/events', { headers: { cookie } });
    const reader = response.body!.getReader();
    await reader.read();
    expect(liveSubscriberCount()).toBe(1);
    closeAllStreams();
    let done = false;
    for (let i = 0; i < 5 && !done; i++) done = (await reader.read()).done;
    expect(done).toBe(true);
    expect(liveSubscriberCount()).toBe(0);
  });
});

describe('bulk job list', () => {
  test('lists recent jobs newest first; a scoped user sees only their own', async () => {
    const me = (await owner.request('GET', '/api/auth/me')).json;
    const ownerId = me.user.userId;
    const first = createBulkJob({ kind: 'blueprint_apply', params: {}, createdBy: ownerId, items: [{ cfZoneId: enterprise.id, zoneName: enterprise.name, target: 'setting:ssl' }] });
    finalizeBulkJob(first);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = createBulkJob({ kind: 'dns_bulk_replace', params: { find: 'a' }, createdBy: ownerId, items: [] });

    const all = await owner.request('GET', '/api/bulk-jobs');
    expect(all.status).toBe(200);
    expect(all.json.jobs.map((job: any) => job.id).slice(0, 2)).toEqual([second, first]);
    expect(all.json.jobs[0]).toMatchObject({ kind: 'dns_bulk_replace', status: 'queued', createdByName: expect.any(String) });
    expect(all.json.jobs[0].items).toBeUndefined();

    const active = await owner.request('GET', '/api/bulk-jobs?status=active');
    expect(active.json.jobs.map((job: any) => job.id)).toEqual([second]);
    const finished = await owner.request('GET', '/api/bulk-jobs?status=finished');
    expect(finished.json.jobs.map((job: any) => job.id)).toEqual([first]);
    expect(finished.json.jobs[0].status).toBe('interrupted');

    expect((await viewer.request('GET', '/api/bulk-jobs')).json.jobs).toHaveLength(2);
    expect((await operator.request('GET', '/api/bulk-jobs')).json.jobs).toHaveLength(0);
    expect((await operator.request('GET', `/api/bulk-jobs/${first}`)).status).toBe(404);
    expect((await owner.request('GET', '/api/bulk-jobs?limit=0')).status).toBe(400);
  });
});
