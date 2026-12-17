import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as router from '../demo/router';
import { demoHarness } from './harness';

// KV, D1 and R2 against the demo's fake Cloudflare: Northwind's namespaces, its D1 databases (real in-memory SQLite)
// and its buckets (northwind-assets with folders and a custom domain, northwind-backups with lock rules,
// northwind-logs with neither CORS nor custom domains). The fake's state is shared by every test file of a run, so
// seeded resources this file changes are put back, and everything it creates is removed.

// The harness records JSON bodies and paths only: R2 headers and binary bodies are read from the transport's arguments.
const transport = spyOn(router, 'dispatch');
const h = await demoHarness('storage');
const { accountByKey, catalogFor, zoneByName } = await import('../demo/data');
const { R2_UPLOAD_LIMIT_BYTES } = await import('../services/storage');

const nw = accountByKey('northwind');
const aurora = accountByKey('aurora');
const cdn = zoneByName('northwind-cdn.example');
const A = `/api/accounts/${nw.id}`;
const UP = `/accounts/${nw.id}`;
const catalog = catalogFor(nw);
const sessionsNs = catalog.kv.find((ns) => ns.title === 'storefront-sessions')!.id;
const ordersDb = catalog.d1.find((db) => db.name === 'orders-db')!.uuid;

/** Calls the fake directly with Northwind's credential (to read or seed its state). */
async function cfRaw(method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}): Promise<Response> {
  return router.dispatch(`https://api.cloudflare.com/client/v4${path}`, {
    method,
    headers: { authorization: `Bearer ${nw.credential.secret}`, ...headers },
    body,
  });
}
/** JSON call to the fake; returns the envelope's result (null on an error envelope). */
async function cf(method: string, path: string, body?: unknown): Promise<any> {
  const res = await cfRaw(method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? {} : { 'content-type': 'application/json' });
  return ((await res.json()) as { result: unknown }).result;
}

/** The last item matching `match` (`Array.prototype.findLast` is above the configured lib). */
const lastOf = <T,>(items: T[], match: (item: T) => boolean): T | undefined => [...items].reverse().find(match);

/** The last request FlareHub sent upstream for `method` on a path ending in `suffix`, re-readable. */
function sent(method: string, suffix: string): Request {
  const call = lastOf(transport.mock.calls, ([input, init]) => (init?.method ?? 'GET') === method && new URL(input).pathname.endsWith(suffix));
  if (!call) throw new Error(`no ${method} …${suffix} was sent`);
  return new Request(call[0], call[1]);
}

/** Downloads through FlareHub as `client`, keeping the bytes (the harness client decodes bodies as text). */
async function download(client: InstanceType<typeof h.Client>, path: string) {
  const cookies = (client as unknown as { cookies: Map<string, string> }).cookies;
  const res = await h.app.request(`http://localhost:3456${path}`, { headers: { cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } });
  return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
}

// Scratch resources (created upstream, removed in afterAll): a KV namespace with known keys and a D1 database with
// a table whose name and column need quoting.
const scratchNs = (await cf('POST', `${UP}/storage/kv/namespaces`, { title: 'harness-scratch' })).id as string;
for (const key of ['a', 'b', 'c']) await cfRaw('PUT', `${UP}/storage/kv/namespaces/${scratchNs}/values/${key}`, key.toUpperCase());
await cfRaw('PUT', `${UP}/storage/kv/namespaces/${scratchNs}/values/bin`, new Uint8Array([0, 1, 2, 250, 255]), { 'content-type': 'application/octet-stream' });
const scratchDb = (await cf('POST', `${UP}/d1/database`, { name: 'harness-scratch' })).uuid as string;
await cf('POST', `${UP}/d1/database/${scratchDb}/raw`, {
  sql: `CREATE TABLE "we""ird" (id INTEGER PRIMARY KEY, "e""mail" TEXT NOT NULL); INSERT INTO "we""ird" ("e""mail") VALUES ${'abcdefg'.split('').map((l) => `('${l}@example.com')`).join(', ')}`,
});

const owner = await h.owner('northwind', 'aurora');
const viewer = await h.user('viewer');
const operator = await h.user('operator', { account: nw.id });
const accountAdmin = await h.user('admin', { account: nw.id });
const callsSince = (mark: number) => h.calls.slice(mark);

afterAll(async () => {
  await cf('DELETE', `${UP}/storage/kv/namespaces/${scratchNs}`);
  await cf('DELETE', `${UP}/d1/database/${scratchDb}`);
  transport.mockRestore();
  h.cleanup();
});

// ---------------------------------------------------------------------------------------
// Capability denial
// ---------------------------------------------------------------------------------------
describe('capabilities', () => {
  const writes: Array<[string, string, unknown?]> = [
    ['POST', '/kv', { title: 'X' }],
    ['PUT', `/kv/${sessionsNs}`, { title: 'X' }],
    ['DELETE', `/kv/${sessionsNs}`],
    ['POST', `/kv/${sessionsNs}/bulk-delete`, { keys: ['a'] }],
    ['PUT', `/kv/${sessionsNs}/values/a`, { value: 'x' }],
    ['POST', '/d1', { name: 'x-db' }],
    ['PATCH', `/d1/${ordersDb}`, { readReplicationMode: 'auto' }],
    ['DELETE', `/d1/${ordersDb}`],
    ['POST', `/d1/${ordersDb}/execute`, { sql: 'DELETE FROM customers', allowWrite: true }],
    ['POST', `/d1/${ordersDb}/restore`, { bookmark: 'b' }],
    ['POST', '/r2', { name: 'new-bucket' }],
    ['PATCH', '/r2/northwind-assets', { storageClass: 'InfrequentAccess' }],
    ['DELETE', '/r2/northwind-assets'],
    ['POST', '/r2/northwind-assets/delete-objects', { keys: ['robots.txt'] }],
    ['DELETE', '/r2/northwind-assets/objects/robots.txt'],
    ['PUT', '/r2/northwind-assets/objects/x.txt', { contentBase64: 'eA==' }],
    ['PUT', '/r2/northwind-assets/managed-domain', { enabled: true }],
    ['POST', '/r2/northwind-assets/domains', { domain: `cdn.${cdn.name}`, zoneId: cdn.id }],
    ['PUT', '/r2/northwind-assets/cors', { rules: [] }],
    ['PUT', '/r2/northwind-assets/lifecycle', { rules: [] }],
    ['PUT', '/r2/northwind-assets/lock', { rules: [] }],
    ['PUT', '/r2/northwind-assets/notifications/q-1', { actions: ['PutObject'] }],
  ];

  test('viewer and operator (no platform:write) are refused every write without calling Cloudflare', async () => {
    const mark = h.calls.length;
    for (const client of [viewer, operator]) {
      for (const [method, path, body] of writes) {
        const res = await client.request(method, A + path, body);
        expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
      }
    }
    expect(callsSince(mark).filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  test('an account-scoped admin writes its own account but cannot reach another', async () => {
    const res = await accountAdmin.put(`${A}/r2/northwind-assets/managed-domain`, { enabled: false });
    expect(res.status).toBe(200);
    expect((await owner.get(`/api/accounts/${aurora.id}/kv`)).status).toBe(200);
    expect((await accountAdmin.post(`/api/accounts/${aurora.id}/kv`, { title: 'X' })).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------
// KV
// ---------------------------------------------------------------------------------------
describe('kv namespaces', () => {
  test('create, rename and delete a namespace with audit', async () => {
    const created = await owner.post(`${A}/kv`, { title: 'HARNESS_SESSIONS', jurisdiction: 'eu' });
    expect(created.status).toBe(201);
    expect(created.body.namespace).toMatchObject({ title: 'HARNESS_SESSIONS', jurisdiction: 'eu' });
    const id = created.body.namespace.id as string;
    const createCall = lastOf(h.calls, (c) => c.method === 'POST' && c.path.endsWith('/storage/kv/namespaces'))!;
    expect(createCall.body).toEqual({ title: 'HARNESS_SESSIONS', jurisdiction: 'eu' });

    const list = await viewer.get(`${A}/kv`);
    expect(list.body.namespaces.find((n: any) => n.id === id)).toMatchObject({ title: 'HARNESS_SESSIONS', jurisdiction: 'eu' });
    // Namespaces without a jurisdiction keep the classic shape.
    expect(list.body.namespaces.find((n: any) => n.id === sessionsNs)).toEqual({ id: sessionsNs, title: 'storefront-sessions', supportsUrlEncoding: true });

    const renamed = await owner.put(`${A}/kv/${id}`, { title: 'HARNESS_SESSIONS_V2' });
    expect(renamed.status).toBe(200);
    expect((await cf('GET', `${UP}/storage/kv/namespaces/${id}`)).title).toBe('HARNESS_SESSIONS_V2');

    const deleted = await owner.del(`${A}/kv/${id}`);
    expect(deleted.status).toBe(200);
    expect(await cf('GET', `${UP}/storage/kv/namespaces/${id}`)).toBeNull();

    expect(h.audits('kv.namespace.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${nw.id}` });
    expect(h.audits('kv.namespace.rename').at(-1)!.summary).toContain('HARNESS_SESSIONS_V2');
    expect(h.audits('kv.namespace.delete').at(-1)!.summary).toContain(id);
  });

  test('validates namespace input', async () => {
    expect((await owner.post(`${A}/kv`, { title: '' })).status).toBe(400);
    expect((await owner.post(`${A}/kv`, { title: 'x', jurisdiction: 'mars' })).status).toBe(400);
  });
});

describe('kv keys', () => {
  test('bulk deletes keys and reports unsuccessful ones', async () => {
    const res = await owner.post(`${A}/kv/${scratchNs}/bulk-delete`, { keys: ['a', 'b'] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ requested: 2, deleted: 2, unsuccessfulKeys: [] });
    expect((await viewer.get(`${A}/kv/${scratchNs}/keys`)).body.keys.map((k: any) => k.name)).toEqual(['bin', 'c']);
    const call = lastOf(h.calls, (c) => c.path.endsWith('/bulk/delete'))!;
    expect(call.method).toBe('POST');
    expect(call.body).toEqual(['a', 'b']);
    expect(h.audits('kv.bulk_delete').at(-1)).toMatchObject({ status: 'ok' });
    expect(h.audits('kv.bulk_delete').at(-1)!.summary).toContain("2 key(s): 'a', 'b'");

    // Keys Cloudflare could not delete are passed on.
    h.override('POST', /\/bulk\/delete$/, () => h.cfOk({ successful_key_count: 1, unsuccessful_keys: ['zz'] }), { once: true });
    expect((await owner.post(`${A}/kv/${scratchNs}/bulk-delete`, { keys: ['c', 'zz'] })).body).toEqual({ requested: 2, deleted: 1, unsuccessfulKeys: ['zz'] });

    expect((await owner.post(`${A}/kv/${scratchNs}/bulk-delete`, { keys: [] })).status).toBe(400);
    expect((await owner.post(`${A}/kv/${scratchNs}/bulk-delete`, { keys: Array.from({ length: 10_001 }, (_, i) => `k${i}`) })).status).toBe(400);
  });

  test('writes with an absolute expiration and refuses ttl + expiration together', async () => {
    const at = Math.floor(Date.now() / 1000) + 3600;
    const res = await owner.put(`${A}/kv/${scratchNs}/values/exp`, { value: 'soon', expiration: at });
    expect(res.status).toBe(200);
    const query = new URLSearchParams(lastOf(h.calls, (c) => c.method === 'PUT' && c.path.endsWith('/values/exp'))!.search);
    expect(query.get('expiration')).toBe(String(at));
    expect(query.get('expiration_ttl')).toBeNull();
    expect((await viewer.get(`${A}/kv/${scratchNs}/keys`)).body.keys.find((k: any) => k.name === 'exp')).toMatchObject({ expiration: at });
    expect((await owner.put(`${A}/kv/${scratchNs}/values/exp`, { value: 'x', expiration: at, expirationTtl: 120 })).status).toBe(400);
    expect((await owner.put(`${A}/kv/${scratchNs}/values/exp`, { value: 'x', expiration: Math.floor(Date.now() / 1000) })).status).toBe(400);
  });

  test('downloads a binary value as an attachment', async () => {
    const res = await download(viewer, `${A}/kv/${scratchNs}/raw/bin`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toContain('attachment');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect([...res.bytes]).toEqual([0, 1, 2, 250, 255]);
    expect((await viewer.get(`${A}/kv/${scratchNs}/raw/missing`)).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------
// D1
// ---------------------------------------------------------------------------------------
describe('d1 databases', () => {
  test('creates, describes, updates and deletes a database', async () => {
    const created = await owner.post(`${A}/d1`, { name: 'harness-analytics', primaryLocationHint: 'weur' });
    expect(created.status).toBe(201);
    const uuid = created.body.database.uuid as string;
    expect(lastOf(h.calls, (c) => c.method === 'POST' && c.path.endsWith('/d1/database'))!.body).toEqual({
      name: 'harness-analytics',
      primary_location_hint: 'weur',
    });
    // A jurisdiction wins over the location hint (only one is sent).
    const eu = await owner.post(`${A}/d1`, { name: 'harness-eu-db', primaryLocationHint: 'weur', jurisdiction: 'eu' });
    expect(eu.status).toBe(201);
    expect(lastOf(h.calls, (c) => c.method === 'POST' && c.path.endsWith('/d1/database'))!.body).toEqual({ name: 'harness-eu-db', jurisdiction: 'eu' });
    expect((await owner.post(`${A}/d1`, { name: '-bad name' })).status).toBe(400);
    expect((await owner.post(`${A}/d1`, { name: 'x', primaryLocationHint: 'mars' })).status).toBe(400);

    const detail = await viewer.get(`${A}/d1/${uuid}`);
    expect(detail.body.database).toMatchObject({ uuid, name: 'harness-analytics', readReplicationMode: 'disabled' });

    const patched = await owner.patch(`${A}/d1/${uuid}`, { readReplicationMode: 'auto' });
    expect(patched.status).toBe(200);
    expect(patched.body.database.readReplicationMode).toBe('auto');

    expect((await owner.del(`${A}/d1/${uuid}`)).status).toBe(200);
    expect((await owner.del(`${A}/d1/${eu.body.database.uuid}`)).status).toBe(200);
    expect(await cf('GET', `${UP}/d1/database/${uuid}`)).toBeNull();
    expect(h.audits('d1.create').map((r) => r.status)).toEqual(['ok', 'ok']);
    expect(h.audits('d1.delete')).toHaveLength(2);
    expect(h.audits('d1.update').at(-1)!.summary).toContain('auto');
  });

  test('row counts, schema and row browsing use quoted identifiers', async () => {
    const counts = await viewer.get(`${A}/d1/${ordersDb}/row-counts`);
    expect(counts.status).toBe(200);
    const [direct] = await cf('POST', `${UP}/d1/database/${ordersDb}/query`, { sql: 'SELECT COUNT(*) AS n FROM customers' });
    expect(counts.body).toMatchObject({ counts: { customers: direct.results[0].n }, servedByRegion: 'WEUR' });
    expect(counts.body.counts).not.toHaveProperty('_cf_KV');
    const countSql = lastOf(h.calls, (c) => c.path.endsWith('/raw'))!.body.sql as string;
    expect(countSql).toContain(`SELECT 'customers' AS name, COUNT(*) AS n FROM "customers"`);

    const schema = await viewer.get(`${A}/d1/${ordersDb}/tables/customers/schema`);
    expect(schema.status).toBe(200);
    expect(schema.body.columns.slice(0, 2)).toEqual([
      { cid: 0, name: 'id', type: 'INTEGER', notNull: false, defaultValue: null, primaryKey: 1 },
      { cid: 1, name: 'email', type: 'TEXT', notNull: true, defaultValue: null, primaryKey: 0 },
    ]);
    expect(schema.body.columns.find((c: any) => c.name === 'marketing_opt_in')).toMatchObject({ notNull: true, defaultValue: '0' });
    expect(schema.body.indexes).toContainEqual({ name: 'sqlite_autoindex_customers_1', unique: true, origin: 'u', partial: false, columns: ['email'] });
    expect((await viewer.get(`${A}/d1/${ordersDb}/tables/nope/schema`)).status).toBe(404);

    const mark = h.calls.length;
    const weird = await viewer.get(`${A}/d1/${scratchDb}/tables/${encodeURIComponent('we"ird')}/rows?limit=2&offset=4&orderBy=${encodeURIComponent('e"mail')}&direction=desc`);
    expect(weird.status).toBe(200);
    expect(callsSince(mark).at(-1)!.body.sql).toBe('SELECT * FROM "we""ird" ORDER BY "e""mail" DESC LIMIT 3 OFFSET 4');
    expect(weird.body).toMatchObject({ columns: ['id', 'e"mail'], hasMore: true, limit: 2, offset: 4 });
    expect(weird.body.rows).toEqual([
      [3, 'c@example.com'],
      [2, 'b@example.com'],
    ]);
    expect((await viewer.get(`${A}/d1/${ordersDb}/tables/customers/rows?limit=5000`)).status).toBe(400);
  });
});

describe('d1 execute', () => {
  test('requires platform:write and an explicit allowWrite flag; audits the statement', async () => {
    const insert = `INSERT INTO "we""ird" ("e""mail") VALUES ('z@example.com')`;
    expect((await viewer.post(`${A}/d1/${scratchDb}/execute`, { sql: insert, allowWrite: true })).status).toBe(403);

    const mark = h.calls.length;
    const missing = await owner.post(`${A}/d1/${scratchDb}/execute`, { sql: insert });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('write_not_confirmed');
    const falsy = await owner.post(`${A}/d1/${scratchDb}/execute`, { sql: insert, allowWrite: 'true' });
    expect(falsy.status).toBe(400);
    expect(callsSince(mark)).toHaveLength(0);
    expect(h.audits('d1.execute').filter((r) => r.status === 'denied')).toHaveLength(2);

    const res = await owner.post(`${A}/d1/${scratchDb}/execute`, { sql: `${insert}; SELECT * FROM "we""ird"`, allowWrite: true });
    expect(res.status).toBe(200);
    expect(res.body.statements).toHaveLength(2);
    expect(res.body.statements[0].meta).toMatchObject({ changes: 1, rowsWritten: 1, changedDb: true, lastRowId: 8 });
    expect(res.body.statements[1]).toMatchObject({ columns: ['id', 'e"mail'], rowCount: 8, truncated: false });
    const call = callsSince(mark).at(-1)!;
    expect(call.path).toBe(`${UP}/d1/database/${scratchDb}/raw`);
    expect(call.body.allowWrite).toBeUndefined();
    const audit = h.audits('d1.execute').at(-1)!;
    expect(audit.status).toBe('ok');
    expect(audit.summary).toContain(insert);
  });

  test('the read-only query endpoint still refuses writes', async () => {
    const mark = h.calls.length;
    const res = await owner.post(`${A}/d1/${scratchDb}/query`, { sql: 'DELETE FROM customers', allowWrite: true });
    expect(res.status).toBe(400);
    expect(callsSince(mark)).toHaveLength(0);
    const read = await viewer.post(`${A}/d1/${ordersDb}/query`, { sql: 'SELECT * FROM customers LIMIT 3' });
    expect(read.status).toBe(200);
  });
});

describe('d1 time travel', () => {
  test('reads the bookmark and restores with an audit entry', async () => {
    const current = await viewer.get(`${A}/d1/${scratchDb}/bookmark`);
    expect(current.status).toBe(200);
    expect(current.body.bookmark).toMatch(/^[0-9a-f]{8}-[0-9a-f]{8}-/);
    const at = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000);
    const typed = at.toISOString().replace('.000Z', 'Z');
    const old = await viewer.get(`${A}/d1/${scratchDb}/bookmark?timestamp=${encodeURIComponent(typed)}`);
    expect(new URLSearchParams(h.calls.at(-1)!.search).get('timestamp')).toBe(at.toISOString());
    expect(old.body.bookmark).toBe((await cf('GET', `${UP}/d1/database/${scratchDb}/time_travel/bookmark?timestamp=${at.toISOString()}`)).bookmark);

    const restored = await owner.post(`${A}/d1/${scratchDb}/restore`, { timestamp: typed });
    expect(restored.status).toBe(200);
    expect(restored.body.previousBookmark).toMatch(/^[0-9a-f]{8}-/);
    expect(restored.body.message).toBeTruthy();
    expect(new URLSearchParams(h.calls.at(-1)!.search).get('timestamp')).toBe(at.toISOString());
    expect(h.audits('d1.restore').at(-1)).toMatchObject({ status: 'ok' });

    expect((await owner.post(`${A}/d1/${scratchDb}/restore`, {})).status).toBe(400);
    expect((await owner.post(`${A}/d1/${scratchDb}/restore`, { bookmark: 'a', timestamp: typed })).status).toBe(400);
    expect((await owner.post(`${A}/d1/${scratchDb}/restore`, { timestamp: 'yesterday' })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------
// R2
// ---------------------------------------------------------------------------------------
describe('r2 buckets', () => {
  test('creates and deletes buckets (jurisdiction header, validation, audit)', async () => {
    const created = await owner.post(`${A}/r2`, { name: 'harness-media-eu', locationHint: 'weur', storageClass: 'InfrequentAccess', jurisdiction: 'eu' });
    expect(created.status).toBe(201);
    const call = sent('POST', `${UP}/r2/buckets`);
    expect(call.headers.get('cf-r2-jurisdiction')).toBe('eu');
    expect(await call.json()).toEqual({ name: 'harness-media-eu', locationHint: 'weur', storageClass: 'InfrequentAccess' });

    expect((await viewer.get(`${A}/r2?jurisdiction=eu`)).body.buckets.map((b: any) => b.name)).toEqual(['harness-media-eu']);
    expect((await viewer.get(`${A}/r2`)).body.buckets.map((b: any) => b.name)).not.toContain('harness-media-eu');

    for (const name of ['UPPER', 'ab', '-lead', 'trail-', 'under_score']) {
      expect({ name, status: (await owner.post(`${A}/r2`, { name })).status }).toEqual({ name, status: 400 });
    }

    const deleted = await owner.del(`${A}/r2/harness-media-eu?jurisdiction=eu`);
    expect(deleted.status).toBe(200);
    expect(sent('DELETE', '/r2/buckets/harness-media-eu').headers.get('cf-r2-jurisdiction')).toBe('eu');
    expect((await viewer.get(`${A}/r2?jurisdiction=eu`)).body.buckets).toEqual([]);

    // Non-empty buckets fail at Cloudflare; the message is forwarded and audited as an error.
    const notEmpty = await owner.del(`${A}/r2/northwind-assets`);
    expect(notEmpty.status).toBe(502);
    expect(notEmpty.body.error).toContain('not empty');
    expect(h.audits('r2.bucket.create').at(-1)).toMatchObject({ status: 'ok' });
    expect(h.audits('r2.bucket.delete').map((r) => r.status)).toEqual(['ok', 'error']);
    expect((await owner.del(`${A}/r2/northwind-assets?jurisdiction=mars`)).status).toBe(400);
  });

  test('changes the default storage class through the storage-class header', async () => {
    const res = await owner.patch(`${A}/r2/northwind-assets`, { storageClass: 'InfrequentAccess' });
    expect(res.status).toBe(200);
    expect(res.body.bucket.storageClass).toBe('InfrequentAccess');
    expect(sent('PATCH', '/r2/buckets/northwind-assets').headers.get('cf-r2-storage-class')).toBe('InfrequentAccess');
    expect((await owner.patch(`${A}/r2/northwind-assets`, { storageClass: 'Glacier' })).status).toBe(400);
    expect((await owner.patch(`${A}/r2/northwind-assets`, { storageClass: 'Standard' })).body.bucket.storageClass).toBe('Standard');
  });
});

describe('r2 settings', () => {
  test('CORS round-trip and removal', async () => {
    expect((await viewer.get(`${A}/r2/northwind-logs/cors`)).body).toEqual({ rules: [] });
    const rules = [
      {
        id: 'web',
        allowed: { origins: ['https://northwind.example'], methods: ['GET', 'HEAD'], headers: ['x-requested-with'] },
        exposeHeaders: ['ETag'],
        maxAgeSeconds: 3600,
      },
    ];
    const put = await owner.put(`${A}/r2/northwind-logs/cors`, { rules });
    expect(put.status).toBe(200);
    expect((await viewer.get(`${A}/r2/northwind-logs/cors`)).body).toEqual({ rules });
    expect((await owner.put(`${A}/r2/northwind-logs/cors`, { rules: [{ allowed: { origins: ['*'], methods: ['PATCH'] } }] })).status).toBe(400);

    const cleared = await owner.put(`${A}/r2/northwind-logs/cors`, { rules: [] });
    expect(cleared.status).toBe(200);
    expect(h.calls.at(-1)!.method).toBe('DELETE');
    expect((await viewer.get(`${A}/r2/northwind-logs/cors`)).body).toEqual({ rules: [] });
    expect(h.audits('r2.cors.update').map((r) => r.summary.includes('remove'))).toEqual([false, true]);
  });

  test('lifecycle round-trip keeps the existing rules', async () => {
    const initial = await viewer.get(`${A}/r2/northwind-logs/lifecycle`);
    expect(initial.body.rules.map((r: any) => r.id)).toContain('Default Multipart Abort Rule');
    const rules = [
      ...initial.body.rules,
      {
        id: 'harness-expire-tmp',
        enabled: true,
        conditions: { prefix: 'tmp/' },
        deleteObjectsTransition: { condition: { type: 'Age', maxAge: 30 * 86400 } },
        storageClassTransitions: [{ condition: { type: 'Age', maxAge: 7 * 86400 }, storageClass: 'InfrequentAccess' }],
      },
    ];
    expect((await owner.put(`${A}/r2/northwind-logs/lifecycle`, { rules })).status).toBe(200);
    expect((await viewer.get(`${A}/r2/northwind-logs/lifecycle`)).body.rules).toEqual(rules);
    expect((await owner.put(`${A}/r2/northwind-logs/lifecycle`, { rules: [rules.at(-1), rules.at(-1)] })).status).toBe(400);
    expect(h.audits('r2.lifecycle.update').at(-1)).toMatchObject({ status: 'ok' });
    expect((await owner.put(`${A}/r2/northwind-logs/lifecycle`, { rules: initial.body.rules })).status).toBe(200);
  });

  test('bucket lock rules round-trip', async () => {
    const rules = [
      { id: 'legal', enabled: true, prefix: 'contracts/', condition: { type: 'Indefinite' } },
      { id: 'week', enabled: false, prefix: '', condition: { type: 'Age', maxAgeSeconds: 604800 } },
    ];
    expect((await owner.put(`${A}/r2/northwind-logs/lock`, { rules })).status).toBe(200);
    expect((await viewer.get(`${A}/r2/northwind-logs/lock`)).body.rules).toEqual(rules);
    expect((await owner.put(`${A}/r2/northwind-logs/lock`, { rules: [] })).status).toBe(200);
    expect((await viewer.get(`${A}/r2/northwind-logs/lock`)).body.rules).toEqual([]);
  });

  test('r2.dev access and custom domains', async () => {
    const managed = await cf('GET', `${UP}/r2/buckets/northwind-assets/domains/managed`);
    const enabled = await owner.put(`${A}/r2/northwind-assets/managed-domain`, { enabled: true });
    expect(enabled.body).toEqual({ domain: managed.domain, enabled: true, bucketId: managed.bucketId });
    expect((await viewer.get(`${A}/r2/northwind-assets/managed-domain`)).body.enabled).toBe(true);
    expect((await owner.put(`${A}/r2/northwind-assets/managed-domain`, { enabled: false })).body.enabled).toBe(false);

    const host = `cdn.${cdn.name}`;
    const added = await owner.post(`${A}/r2/northwind-assets/domains`, { domain: host.toUpperCase(), zoneId: cdn.id, minTls: '1.2' });
    expect(added.status).toBe(201);
    expect(h.calls.at(-1)!.body).toEqual({ domain: host, zoneId: cdn.id, enabled: true, minTLS: '1.2' });
    const updated = await owner.put(`${A}/r2/northwind-assets/domains/${host}`, { enabled: false, minTls: '1.3' });
    expect(updated.body.domain).toMatchObject({ domain: host, enabled: false, minTls: '1.3' });
    const list = await viewer.get(`${A}/r2/northwind-assets/domains`);
    expect(list.body.domains).toContainEqual({
      domain: host, enabled: false, ownershipStatus: 'pending', sslStatus: 'initializing', minTls: '1.3', zoneId: cdn.id, zoneName: cdn.name,
    });
    expect((await owner.put(`${A}/r2/northwind-assets/domains/${host}`, {})).status).toBe(400);
    expect((await owner.del(`${A}/r2/northwind-assets/domains/${host}`)).status).toBe(200);
    const seeded = catalog.r2.find((b) => b.name === 'northwind-assets')!.domains.map((d) => d.hostname);
    expect((await viewer.get(`${A}/r2/northwind-assets/domains`)).body.domains.map((d: any) => d.domain)).toEqual(seeded);
    expect((await owner.post(`${A}/r2/northwind-assets/domains`, { domain: 'not a host', zoneId: cdn.id })).status).toBe(400);
  });
});

describe('r2 objects', () => {
  test('lists folders with a delimiter', async () => {
    const root = await viewer.get(`${A}/r2/northwind-assets/objects?delimiter=/`);
    expect(root.status).toBe(200);
    expect(root.body.prefixes).toEqual(['catalog/', 'css/', 'fonts/', 'images/', 'js/', 'video/']);
    expect(root.body.objects.map((o: any) => o.key)).toEqual(['favicon.ico', 'manifest.webmanifest', 'robots.txt']);
    const robots = await (await cfRaw('GET', `${UP}/r2/buckets/northwind-assets/objects/robots.txt`)).text();
    expect(root.body.objects.find((o: any) => o.key === 'robots.txt')).toMatchObject({ size: robots.length, httpMetadata: { contentType: 'text/plain' } });
    const catalogue = await viewer.get(`${A}/r2/northwind-assets/objects?delimiter=/&prefix=catalog/`);
    expect(catalogue.body.prefixes).toEqual(['catalog/2025/', 'catalog/2026/']);
    expect(catalogue.body.objects).toEqual([]);
    const year = await viewer.get(`${A}/r2/northwind-assets/objects?delimiter=/&prefix=catalog/2026/`);
    expect(year.body.objects.find((o: any) => o.key === 'catalog/2026/winter-lookbook.pdf')).toMatchObject({ customMetadata: { campaign: 'winter-2026' } });
  });

  test('uploads, downloads (as attachment) and deletes objects', async () => {
    const content = Buffer.from('<script>alert(1)</script>');
    const up = await owner.put(`${A}/r2/northwind-assets/objects/${encodeURIComponent('uploads/x.html')}`, {
      contentBase64: content.toString('base64'),
      contentType: 'text/html',
      storageClass: 'InfrequentAccess',
    });
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({ key: 'uploads/x.html', size: content.length, storageClass: 'InfrequentAccess' });
    expect(h.calls.at(-1)!.path).toBe(`${UP}/r2/buckets/northwind-assets/objects/uploads%2Fx.html`);
    const putCall = sent('PUT', '/objects/uploads%2Fx.html');
    expect(putCall.headers.get('content-type')).toBe('text/html');
    expect(putCall.headers.get('cf-r2-storage-class')).toBe('InfrequentAccess');
    expect(Buffer.from(await putCall.arrayBuffer()).equals(content)).toBe(true);

    const down = await download(viewer, `${A}/r2/northwind-assets/raw/${encodeURIComponent('uploads/x.html')}`);
    expect(down.status).toBe(200);
    // User content is never served inline from FlareHub's origin.
    expect(down.headers.get('content-type')).toBe('application/octet-stream');
    expect(down.headers.get('content-disposition')).toContain('filename="x.html"');
    expect(Buffer.from(down.bytes).equals(content)).toBe(true);

    const tooBig = await owner.put(`${A}/r2/northwind-assets/objects/big.bin`, {
      contentBase64: Buffer.alloc(R2_UPLOAD_LIMIT_BYTES + 3).toString('base64'),
    });
    expect([400, 422]).toContain(tooBig.status);
    expect((await owner.put(`${A}/r2/northwind-assets/objects/x.bin`, { contentBase64: 'not base64!' })).status).toBe(400);

    const single = await owner.del(`${A}/r2/northwind-assets/objects/${encodeURIComponent('uploads/x.html')}`);
    expect(single.status).toBe(200);
    expect((await viewer.get(`${A}/r2/northwind-assets/objects?prefix=uploads/`)).body.objects).toEqual([]);
    expect(h.audits('r2.object.put').at(-1)!.summary).toContain('uploads/x.html');
    expect((await owner.post(`${A}/r2/northwind-assets/delete-objects`, { keys: [] })).status).toBe(400);
  });

  test('bulk deletes report the objects a lock rule kept', async () => {
    // northwind-backups holds its weekly exports indefinitely.
    const weekly = (await viewer.get(`${A}/r2/northwind-backups/objects?prefix=weekly/`)).body.objects[0].key as string;
    await owner.put(`${A}/r2/northwind-backups/objects/${encodeURIComponent('scratch/tmp.txt')}`, { contentBase64: Buffer.from('tmp').toString('base64') });
    const bulk = await owner.post(`${A}/r2/northwind-backups/delete-objects`, { keys: ['scratch/tmp.txt', weekly] });
    expect(bulk.status).toBe(200);
    expect(bulk.body).toMatchObject({ requested: 2, deleted: 1, failed: 1 });
    expect(bulk.body.errors[0]).toContain('legal-hold-weekly');
    const left = (await viewer.get(`${A}/r2/northwind-backups/objects?prefix=weekly/`)).body.objects.map((o: any) => o.key);
    expect(left).toContain(weekly);
    expect((await viewer.get(`${A}/r2/northwind-backups/objects?prefix=scratch/`)).body.objects).toEqual([]);
    expect(h.audits('r2.objects.delete').at(-1)).toMatchObject({ status: 'ok' });
  });
});
