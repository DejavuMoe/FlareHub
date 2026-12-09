import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------------------
// Isolated environment (same pattern as dev-network.test.ts): Bun shares one module registry
// across test files, so point the config at a fresh directory and re-open the database.
// ---------------------------------------------------------------------------------------
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-storage-'));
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
const { setStorageFetch, quoteIdent, R2_UPLOAD_LIMIT_BYTES } = await import('../services/storage');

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
    const bytes = new Uint8Array(await res.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json, text, bytes, headers: res.headers };
  }

  get = (path: string) => this.request('GET', path);
  post = (path: string, body?: unknown) => this.request('POST', path, body ?? {});
  put = (path: string, body: unknown) => this.request('PUT', path, body);
  patch = (path: string, body: unknown) => this.request('PATCH', path, body);
  del = (path: string) => this.request('DELETE', path);
}

// ---------------------------------------------------------------------------------------
// Stateful fake Cloudflare API (KV, D1, R2)
// ---------------------------------------------------------------------------------------
const TOKEN = 'cf-storage-token-1234567890';

interface CfCall {
  method: string;
  path: string;
  body: any;
  headers: Headers;
  query: URLSearchParams;
}
const calls: CfCall[] = [];
let seq = 1;

const kvNamespaces = new Map<string, { title: string; jurisdiction?: string }>([['ns-1', { title: 'CACHE' }]]);
const kvValues = new Map<string, Map<string, Uint8Array>>([
  [
    'ns-1',
    new Map([
      ['a', new TextEncoder().encode('A')],
      ['b', new TextEncoder().encode('B')],
      ['c', new TextEncoder().encode('C')],
      ['bin', new Uint8Array([0, 1, 2, 250, 255])],
    ]),
  ],
]);

const d1Dbs = new Map<string, Record<string, unknown>>([
  ['db-1', { uuid: 'db-1', name: 'main-db', version: 'production', created_at: '2026-01-01T00:00:00Z', file_size: 8192, num_tables: 2 }],
]);
let d1Bookmark = '00000001-00000000-00004f6d-aaaa';

interface Bucket {
  name: string;
  jurisdiction: string;
  location: string;
  storage_class: string;
  cors: unknown[] | null;
  lifecycle: unknown[];
  lock: unknown[];
  managed: boolean;
  domains: Map<string, Record<string, unknown>>;
  objects: Map<string, { bytes: Uint8Array; contentType: string; uploaded: string }>;
}
const buckets = new Map<string, Bucket>();
function addBucket(name: string, jurisdiction = 'default', extra: Partial<Bucket> = {}) {
  buckets.set(`${jurisdiction}/${name}`, {
    name,
    jurisdiction,
    location: 'WNAM',
    storage_class: 'Standard',
    cors: null,
    lifecycle: [
      { id: 'Default Multipart Abort Rule', enabled: true, conditions: { prefix: '' }, abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 604800 } } },
    ],
    lock: [],
    managed: false,
    domains: new Map(),
    objects: new Map(),
    ...extra,
  });
}
addBucket('assets');
for (const key of ['index.html', 'img/logo.png', 'img/icons/a.svg', 'docs/readme.md']) {
  buckets.get('default/assets')!.objects.set(key, {
    bytes: new TextEncoder().encode(`content of ${key}`),
    contentType: key.endsWith('.html') ? 'text/html' : 'application/octet-stream',
    uploaded: '2026-02-01T00:00:00Z',
  });
}
addBucket('vault', 'eu');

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

function sqlRaw(columns: string[], rows: unknown[][], meta: Record<string, unknown> = {}) {
  return { success: true, meta: { duration: 0.3, rows_read: rows.length, rows_written: 0, served_by_region: 'WEUR', ...meta }, results: { columns, rows } };
}

/** Very small SQL "engine" keyed on the statements the service generates. */
function runSql(sql: string): unknown[] {
  return sql
    .split(/;\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((stmt) => {
      if (stmt.startsWith('SELECT type, sql FROM sqlite_master WHERE name =')) {
        const name = /name = '((?:[^']|'')*)'/.exec(stmt)?.[1]?.replace(/''/g, "'");
        return name === 'users' || name === 'we"ird'
          ? sqlRaw(['type', 'sql'], [['table', `CREATE TABLE ${quoteIdent(name)} (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE)`]])
          : sqlRaw(['type', 'sql'], []);
      }
      if (stmt.startsWith('SELECT name, type, sql FROM sqlite_master')) {
        return sqlRaw(['name', 'type', 'sql'], [
          ['_cf_KV', 'table', null],
          ['users', 'table', 'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT)'],
          ['active_users', 'view', 'CREATE VIEW active_users AS SELECT * FROM users'],
        ]);
      }
      if (stmt.startsWith('PRAGMA table_info(')) {
        return sqlRaw(['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk'], [
          [0, 'id', 'INTEGER', 0, null, 1],
          [1, 'email', 'TEXT', 1, "'none'", 0],
        ]);
      }
      if (stmt.startsWith('PRAGMA index_list(')) {
        return sqlRaw(['seq', 'name', 'unique', 'origin', 'partial'], [[0, 'sqlite_autoindex_users_1', 1, 'u', 0]]);
      }
      if (stmt.startsWith('PRAGMA foreign_key_list(')) return sqlRaw(['id', 'seq', 'table', 'from', 'to', 'on_update', 'on_delete', 'match'], []);
      if (stmt.startsWith('PRAGMA index_info(')) return sqlRaw(['seqno', 'cid', 'name'], [[0, 1, 'email']]);
      if (stmt.includes('UNION ALL') || /COUNT\(\*\) AS n/.test(stmt)) return sqlRaw(['name', 'n'], [['users', 42]]);
      if (/^SELECT \* FROM /.test(stmt)) {
        return sqlRaw(['id', 'email'], [
          [1, 'a@example.com'],
          [2, 'b@example.com'],
          [3, 'c@example.com'],
        ]);
      }
      if (/^(INSERT|UPDATE|DELETE|CREATE|DROP)/i.test(stmt)) return sqlRaw([], [], { changes: 1, rows_written: 1, changed_db: true, last_row_id: 7 });
      return sqlRaw(['x'], [[1]]);
    });
}

async function readBody(init?: RequestInit): Promise<{ body: any; bytes: Uint8Array | null }> {
  if (!init?.body) return { body: undefined, bytes: null };
  if (init.body instanceof FormData) return { body: Object.fromEntries(init.body.entries()), bytes: null };
  if (typeof init.body === 'string') {
    try {
      return { body: JSON.parse(init.body), bytes: new TextEncoder().encode(init.body) };
    } catch {
      return { body: init.body, bytes: new TextEncoder().encode(init.body) };
    }
  }
  if (init.body instanceof ArrayBuffer) return { body: undefined, bytes: new Uint8Array(init.body) };
  if (ArrayBuffer.isView(init.body)) return { body: undefined, bytes: new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength) };
  return { body: undefined, bytes: null };
}

async function fakeCloudflare(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const path = url.pathname.replace(/^\/client\/v4/, '');
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = new Headers(init?.headers);
  const { body, bytes } = await readBody(init);
  calls.push({ method, path, body, headers, query: url.searchParams });
  if (headers.get('authorization') !== `Bearer ${TOKEN}`) return fail(401, 1000, 'Invalid API Token');

  if (path === '/user/tokens/verify') return ok({ id: 'tok', status: 'active' });
  if (path === '/accounts') return single([{ id: 'acc-A', name: 'Account A' }, { id: 'acc-B', name: 'Account B' }]);
  if (path === '/zones') {
    return single([
      { id: 'zone-1', name: 'alpha.com', status: 'active', paused: false, name_servers: [], plan: { legacy_id: 'free', name: 'Free' }, account: { id: 'acc-A', name: 'Account A' } },
    ]);
  }
  const am = /^\/accounts\/([^/]+)(\/.*)$/.exec(path);
  if (!am) return fail(404, 7003, 'No route');
  const sub = am[2]!;

  // ---- KV
  if (sub === '/storage/kv/namespaces') {
    if (method === 'GET') return single([...kvNamespaces].map(([id, ns]) => ({ id, ...ns, supports_url_encoding: true })));
    if (method === 'POST') {
      const id = `ns-${++seq}`;
      kvNamespaces.set(id, { title: body.title, ...(body.jurisdiction ? { jurisdiction: body.jurisdiction } : {}) });
      kvValues.set(id, new Map());
      return ok({ id, title: body.title, supports_url_encoding: true, ...(body.jurisdiction ? { jurisdiction: body.jurisdiction } : {}) });
    }
  }
  const kn = /^\/storage\/kv\/namespaces\/([^/]+)(\/.*)?$/.exec(sub);
  if (kn) {
    const id = decodeURIComponent(kn[1]!);
    const rest = kn[2] ?? '';
    const ns = kvNamespaces.get(id);
    if (!ns) return fail(404, 10013, 'namespace not found');
    if (!rest && method === 'PUT') {
      ns.title = body.title;
      return ok(null);
    }
    if (!rest && method === 'DELETE') {
      kvNamespaces.delete(id);
      kvValues.delete(id);
      return ok(null);
    }
    const values = kvValues.get(id)!;
    if (rest === '/bulk/delete' && method === 'POST') {
      let n = 0;
      const missing: string[] = [];
      for (const key of body as string[]) {
        if (values.delete(key)) n++;
        else missing.push(key);
      }
      return ok({ successful_key_count: n, unsuccessful_keys: missing });
    }
    if (rest === '/keys') return ok([...values.keys()].sort().map((name) => ({ name })), { result_info: { count: values.size, cursor: '' } });
    const vm = /^\/values\/([^/]+)$/.exec(rest);
    if (vm) {
      const key = decodeURIComponent(vm[1]!);
      if (method === 'GET') {
        const v = values.get(key);
        if (!v) return fail(404, 10009, 'key not found');
        return new Response(Buffer.from(v), { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(v.byteLength) } });
      }
      if (method === 'PUT') {
        values.set(key, typeof body === 'object' && body ? new TextEncoder().encode(String(body.value)) : bytes ?? new Uint8Array());
        return ok(null);
      }
    }
  }

  // ---- D1
  if (sub === '/d1/database') {
    if (method === 'GET') return ok([...d1Dbs.values()], { result_info: { page: 1, per_page: 100, count: d1Dbs.size, total_count: d1Dbs.size } });
    if (method === 'POST') {
      if ([...d1Dbs.values()].some((d) => d.name === body.name)) return fail(400, 7502, 'A database with that name already exists');
      const uuid = `db-${++seq}`;
      const db = { uuid, name: body.name, version: 'production', created_at: '2026-03-01T00:00:00Z', file_size: 0, num_tables: 0, jurisdiction: body.jurisdiction ?? null };
      d1Dbs.set(uuid, db);
      return ok(db);
    }
  }
  const dm = /^\/d1\/database\/([^/]+)(\/.*)?$/.exec(sub);
  if (dm) {
    const id = decodeURIComponent(dm[1]!);
    const rest = dm[2] ?? '';
    const db = d1Dbs.get(id);
    if (!db) return fail(404, 7404, 'The database could not be found');
    if (!rest && method === 'GET') return ok({ ...db, read_replication: { mode: 'disabled' } });
    if (!rest && method === 'PATCH') return ok({ ...db, read_replication: body.read_replication });
    if (!rest && method === 'DELETE') {
      d1Dbs.delete(id);
      return ok(null);
    }
    if (rest === '/raw' && method === 'POST') return ok(runSql(String(body?.sql ?? '')));
    if (rest === '/query' && method === 'POST') {
      // /query returns rows as objects.
      return ok(
        runSql(String(body?.sql ?? '')).map((r: any) => ({
          ...r,
          results: r.results.rows.map((row: unknown[]) => Object.fromEntries(r.results.columns.map((c: string, i: number) => [c, row[i]]))),
        }))
      );
    }
    if (rest === '/time_travel/bookmark') return ok({ bookmark: url.searchParams.get('timestamp') ? '00000000-old' : d1Bookmark });
    if (rest === '/time_travel/restore' && method === 'POST') {
      const previous = d1Bookmark;
      d1Bookmark = `00000002-${seq++}`;
      return ok({ bookmark: d1Bookmark, previous_bookmark: previous, message: 'Restored' });
    }
  }

  // ---- R2
  const jurisdiction = headers.get('cf-r2-jurisdiction') ?? 'default';
  if (sub === '/r2/buckets') {
    if (method === 'GET') {
      const list = [...buckets.values()].filter((b) => b.jurisdiction === jurisdiction);
      return ok(
        { buckets: list.map((b) => ({ name: b.name, creation_date: '2026-01-01T00:00:00Z', location: b.location, storage_class: b.storage_class, jurisdiction: b.jurisdiction })) },
        { result_info: { cursor: '', per_page: 100 } }
      );
    }
    if (method === 'POST') {
      if (buckets.has(`${jurisdiction}/${body.name}`)) return fail(409, 10004, 'The bucket you tried to create already exists');
      addBucket(body.name, jurisdiction, { location: String(body.locationHint ?? 'wnam').toUpperCase(), storage_class: body.storageClass ?? 'Standard' });
      return ok({ name: body.name, creation_date: '2026-03-01T00:00:00Z', location: body.locationHint ?? 'wnam', storage_class: body.storageClass ?? 'Standard', jurisdiction });
    }
  }
  const bm = /^\/r2\/buckets\/([^/]+)(\/.*)?$/.exec(sub);
  if (bm) {
    const bucket = buckets.get(`${jurisdiction}/${decodeURIComponent(bm[1]!)}`);
    if (!bucket) return fail(404, 10006, 'The specified bucket does not exist.');
    const rest = bm[2] ?? '';
    const bucketJson = () => ({ name: bucket.name, creation_date: '2026-01-01T00:00:00Z', location: bucket.location, storage_class: bucket.storage_class, jurisdiction: bucket.jurisdiction });
    if (!rest && method === 'GET') return ok(bucketJson());
    if (!rest && method === 'PATCH') {
      bucket.storage_class = headers.get('cf-r2-storage-class') ?? bucket.storage_class;
      return ok(bucketJson());
    }
    if (!rest && method === 'DELETE') {
      if (bucket.objects.size) return fail(409, 10008, 'The bucket you tried to delete is not empty.');
      buckets.delete(`${jurisdiction}/${bucket.name}`);
      return ok({});
    }
    if (rest === '/cors') {
      if (method === 'GET') return bucket.cors ? ok({ rules: bucket.cors }) : fail(404, 10059, 'The CORS configuration does not exist.');
      if (method === 'PUT') {
        bucket.cors = body.rules;
        return ok({});
      }
      if (method === 'DELETE') {
        bucket.cors = null;
        return ok({});
      }
    }
    if (rest === '/lifecycle') {
      if (method === 'GET') return ok({ rules: bucket.lifecycle });
      if (method === 'PUT') {
        bucket.lifecycle = body.rules;
        return ok({});
      }
    }
    if (rest === '/lock') {
      if (method === 'GET') return ok({ rules: bucket.lock });
      if (method === 'PUT') {
        bucket.lock = body.rules;
        return ok({});
      }
    }
    if (rest === '/domains/managed') {
      if (method === 'PUT') bucket.managed = Boolean(body.enabled);
      return ok({ bucketId: 'b-1', domain: `pub-${bucket.name}.r2.dev`, enabled: bucket.managed });
    }
    if (rest === '/domains/custom') {
      if (method === 'GET') return ok({ domains: [...bucket.domains.values()] });
      if (method === 'POST') {
        const d = { domain: body.domain, enabled: body.enabled, minTLS: body.minTLS ?? '1.0', zoneId: body.zoneId, zoneName: 'alpha.com', status: { ownership: 'pending', ssl: 'initializing' } };
        bucket.domains.set(body.domain, d);
        return ok({ domain: d.domain, enabled: d.enabled, minTLS: d.minTLS, zoneId: d.zoneId });
      }
    }
    const cd = /^\/domains\/custom\/([^/]+)$/.exec(rest);
    if (cd) {
      const name = decodeURIComponent(cd[1]!);
      const d = bucket.domains.get(name);
      if (!d) return fail(404, 10070, 'Custom domain not found');
      if (method === 'PUT') {
        if (body.enabled !== undefined) d.enabled = body.enabled;
        if (body.minTLS) d.minTLS = body.minTLS;
        return ok({ domain: name, enabled: d.enabled, minTLS: d.minTLS });
      }
      if (method === 'DELETE') {
        bucket.domains.delete(name);
        return ok({ domain: name });
      }
    }
    if (rest === '/objects') {
      if (method === 'GET') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const delimiter = url.searchParams.get('delimiter') ?? '';
        const objects: unknown[] = [];
        const delimited = new Set<string>();
        for (const [key, o] of [...bucket.objects].sort(([a], [b]) => a.localeCompare(b))) {
          if (!key.startsWith(prefix)) continue;
          const restKey = key.slice(prefix.length);
          const cut = delimiter ? restKey.indexOf(delimiter) : -1;
          if (cut >= 0) delimited.add(prefix + restKey.slice(0, cut + 1));
          else objects.push({ key, size: o.bytes.byteLength, etag: 'abc', last_modified: o.uploaded, storage_class: 'Standard', http_metadata: { contentType: o.contentType }, custom_metadata: { owner: 'ops' } });
        }
        return ok(objects, { result_info: { cursor: '', delimited: [...delimited], is_truncated: false, per_page: 100 } });
      }
      if (method === 'DELETE') {
        const missing = (body as string[]).filter((k) => !bucket.objects.delete(k));
        return missing.length
          ? json({ success: false, errors: missing.map(() => ({ code: 10007, message: 'The specified key does not exist.' })), messages: [], result: null })
          : ok((body as string[]).map((key) => ({ key })));
      }
    }
    const om = /^\/objects\/([^/]+)$/.exec(rest);
    if (om) {
      const key = decodeURIComponent(om[1]!);
      if (method === 'GET') {
        const o = bucket.objects.get(key);
        if (!o) return fail(404, 10007, 'The specified key does not exist.');
        return new Response(Buffer.from(o.bytes), { status: 200, headers: { 'Content-Type': o.contentType, 'Content-Length': String(o.bytes.byteLength) } });
      }
      if (method === 'PUT') {
        const data = bytes ?? new Uint8Array();
        bucket.objects.set(key, { bytes: data, contentType: headers.get('content-type') ?? 'application/octet-stream', uploaded: '2026-03-01T00:00:00Z' });
        return ok({ key, size: data.byteLength, etag: 'new-etag', storage_class: headers.get('cf-r2-storage-class') ?? 'Standard', uploaded: '2026-03-01T00:00:00Z' });
      }
      if (method === 'DELETE') {
        bucket.objects.delete(key);
        return ok({});
      }
    }
  }
  return fail(404, 7003, `No route for ${method} ${sub}`);
}

setCloudflareFetch(fakeCloudflare);
setDevPlatformFetch(fakeCloudflare);
setStorageFetch(fakeCloudflare);

const owner = new Client();
const viewer = new Client();
const operator = new Client();
const accountAdmin = new Client();

const callsSince = (mark: number) => calls.slice(mark);

function auditRows(action: string) {
  return dbModule.sqlite
    .query<{ action: string; status: string; summary: string; target_scope: string }, [string]>(
      `SELECT action, status, summary, target_scope FROM audit_logs WHERE action = ? ORDER BY created_at`
    )
    .all(action);
}

afterAll(() => {
  setCloudflareFetch();
  setDevPlatformFetch();
  setStorageFetch();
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

describe('storage setup', () => {
  test('bootstraps owner, credential and scoped users', async () => {
    expect((await owner.post('/api/auth/bootstrap', { email: 'st-owner@example.com', password: 'owner-password-123' })).status).toBe(201);
    const cred = await owner.post('/api/credentials', { name: 'Main', authType: 'user_token', secret: TOKEN });
    expect(cred.status).toBe(201);
    const users: Array<[Client, string, string, Record<string, unknown>]> = [
      [viewer, 'st-viewer@example.com', 'viewer-password-1', { roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global' }],
      [operator, 'st-operator@example.com', 'operator-password-1', { roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'account', scopeId: 'acc-A' }],
      [accountAdmin, 'st-admin@example.com', 'admin-password-12', { roleId: BUILTIN_ROLE_IDS.ADMIN, scopeType: 'account', scopeId: 'acc-A' }],
    ];
    for (const [client, email, password, binding] of users) {
      expect((await owner.post('/api/rbac/users', { email, password, bindings: [binding] })).status).toBe(201);
      expect((await client.post('/api/auth/login', { email, password })).status).toBe(200);
    }
  });
});

// ---------------------------------------------------------------------------------------
// Capability denial
// ---------------------------------------------------------------------------------------
describe('capabilities', () => {
  const writes: Array<[string, string, unknown?]> = [
    ['POST', '/kv', { title: 'X' }],
    ['PUT', '/kv/ns-1', { title: 'X' }],
    ['DELETE', '/kv/ns-1'],
    ['POST', '/kv/ns-1/bulk-delete', { keys: ['a'] }],
    ['PUT', '/kv/ns-1/values/a', { value: 'x' }],
    ['POST', '/d1', { name: 'x-db' }],
    ['PATCH', '/d1/db-1', { readReplicationMode: 'auto' }],
    ['DELETE', '/d1/db-1'],
    ['POST', '/d1/db-1/execute', { sql: 'DELETE FROM users', allowWrite: true }],
    ['POST', '/d1/db-1/restore', { bookmark: 'b' }],
    ['POST', '/r2', { name: 'new-bucket' }],
    ['PATCH', '/r2/assets', { storageClass: 'InfrequentAccess' }],
    ['DELETE', '/r2/assets'],
    ['POST', '/r2/assets/delete-objects', { keys: ['index.html'] }],
    ['DELETE', '/r2/assets/objects/index.html'],
    ['PUT', '/r2/assets/objects/x.txt', { contentBase64: 'eA==' }],
    ['PUT', '/r2/assets/managed-domain', { enabled: true }],
    ['POST', '/r2/assets/domains', { domain: 'cdn.alpha.com', zoneId: 'zone-1' }],
    ['PUT', '/r2/assets/cors', { rules: [] }],
    ['PUT', '/r2/assets/lifecycle', { rules: [] }],
    ['PUT', '/r2/assets/lock', { rules: [] }],
    ['PUT', '/r2/assets/notifications/q-1', { actions: ['PutObject'] }],
  ];

  test('viewer and operator (no platform:write) are refused every write without calling Cloudflare', async () => {
    const mark = calls.length;
    for (const client of [viewer, operator]) {
      for (const [method, path, body] of writes) {
        const res = await client.request(method, A + path, body);
        expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
      }
    }
    expect(callsSince(mark).filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  test('an account-scoped admin writes its own account but cannot reach another', async () => {
    const res = await accountAdmin.put(`${A}/r2/assets/managed-domain`, { enabled: false });
    expect(res.status).toBe(200);
    expect((await accountAdmin.post('/api/accounts/acc-B/kv', { title: 'X' })).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------
// KV
// ---------------------------------------------------------------------------------------
describe('kv namespaces', () => {
  test('create, rename and delete a namespace with audit', async () => {
    const created = await owner.post(`${A}/kv`, { title: 'SESSIONS', jurisdiction: 'eu' });
    expect(created.status).toBe(201);
    expect(created.body.namespace).toMatchObject({ title: 'SESSIONS', jurisdiction: 'eu' });
    const id = created.body.namespace.id as string;
    const createCall = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/storage/kv/namespaces')).at(-1)!;
    expect(createCall.body).toEqual({ title: 'SESSIONS', jurisdiction: 'eu' });

    const list = await viewer.get(`${A}/kv`);
    expect(list.body.namespaces.find((n: any) => n.id === id)).toMatchObject({ title: 'SESSIONS', jurisdiction: 'eu' });
    // Namespaces without a jurisdiction keep the classic shape.
    expect(list.body.namespaces.find((n: any) => n.id === 'ns-1')).toEqual({ id: 'ns-1', title: 'CACHE', supportsUrlEncoding: true });

    const renamed = await owner.put(`${A}/kv/${id}`, { title: 'SESSIONS_V2' });
    expect(renamed.status).toBe(200);
    expect(kvNamespaces.get(id)!.title).toBe('SESSIONS_V2');

    const deleted = await owner.del(`${A}/kv/${id}`);
    expect(deleted.status).toBe(200);
    expect(kvNamespaces.has(id)).toBe(false);

    expect(auditRows('kv.namespace.create').at(-1)).toMatchObject({ status: 'ok', target_scope: 'account:acc-A' });
    expect(auditRows('kv.namespace.rename').at(-1)!.summary).toContain('SESSIONS_V2');
    expect(auditRows('kv.namespace.delete').at(-1)!.summary).toContain(id);
  });

  test('validates namespace input', async () => {
    expect((await owner.post(`${A}/kv`, { title: '' })).status).toBe(400);
    expect((await owner.post(`${A}/kv`, { title: 'x', jurisdiction: 'mars' })).status).toBe(400);
  });
});

describe('kv keys', () => {
  test('bulk deletes keys and reports unsuccessful ones', async () => {
    const res = await owner.post(`${A}/kv/ns-1/bulk-delete`, { keys: ['a', 'b'] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ requested: 2, deleted: 2, unsuccessfulKeys: [] });
    expect([...kvValues.get('ns-1')!.keys()].sort()).toEqual(['bin', 'c']);
    const call = calls.filter((c) => c.path.endsWith('/bulk/delete')).at(-1)!;
    expect(call.method).toBe('POST');
    expect(call.body).toEqual(['a', 'b']);
    expect(auditRows('kv.bulk_delete').at(-1)).toMatchObject({ status: 'ok' });
    expect(auditRows('kv.bulk_delete').at(-1)!.summary).toContain("2 key(s): 'a', 'b'");

    expect((await owner.post(`${A}/kv/ns-1/bulk-delete`, { keys: [] })).status).toBe(400);
    expect((await owner.post(`${A}/kv/ns-1/bulk-delete`, { keys: Array.from({ length: 1001 }, (_, i) => `k${i}`) })).status).toBe(400);
  });

  test('writes with an absolute expiration and refuses ttl + expiration together', async () => {
    const at = Math.floor(Date.now() / 1000) + 3600;
    const res = await owner.put(`${A}/kv/ns-1/values/exp`, { value: 'soon', expiration: at });
    expect(res.status).toBe(200);
    const call = calls.filter((c) => c.method === 'PUT' && c.path.includes('/values/exp')).at(-1)!;
    expect(call.query.get('expiration')).toBe(String(at));
    expect(call.query.get('expiration_ttl')).toBeNull();
    expect((await owner.put(`${A}/kv/ns-1/values/exp`, { value: 'x', expiration: at, expirationTtl: 120 })).status).toBe(400);
    expect((await owner.put(`${A}/kv/ns-1/values/exp`, { value: 'x', expiration: Math.floor(Date.now() / 1000) })).status).toBe(400);
  });

  test('downloads a binary value as an attachment', async () => {
    const res = await viewer.get(`${A}/kv/ns-1/raw/bin`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toContain('attachment');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect([...res.bytes]).toEqual([0, 1, 2, 250, 255]);
    expect((await viewer.get(`${A}/kv/ns-1/raw/missing`)).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------
// D1
// ---------------------------------------------------------------------------------------
describe('d1 databases', () => {
  test('creates, describes, updates and deletes a database', async () => {
    const created = await owner.post(`${A}/d1`, { name: 'analytics', primaryLocationHint: 'weur' });
    expect(created.status).toBe(201);
    const uuid = created.body.database.uuid as string;
    expect(calls.filter((c) => c.method === 'POST' && c.path.endsWith('/d1/database')).at(-1)!.body).toEqual({
      name: 'analytics',
      primary_location_hint: 'weur',
    });
    // A jurisdiction wins over the location hint (only one is sent).
    const eu = await owner.post(`${A}/d1`, { name: 'eu-db', primaryLocationHint: 'weur', jurisdiction: 'eu' });
    expect(eu.status).toBe(201);
    expect(calls.filter((c) => c.method === 'POST' && c.path.endsWith('/d1/database')).at(-1)!.body).toEqual({ name: 'eu-db', jurisdiction: 'eu' });
    expect((await owner.post(`${A}/d1`, { name: '-bad name' })).status).toBe(400);
    expect((await owner.post(`${A}/d1`, { name: 'x', primaryLocationHint: 'mars' })).status).toBe(400);

    const detail = await viewer.get(`${A}/d1/${uuid}`);
    expect(detail.body.database).toMatchObject({ uuid, name: 'analytics', readReplicationMode: 'disabled' });

    const patched = await owner.patch(`${A}/d1/${uuid}`, { readReplicationMode: 'auto' });
    expect(patched.status).toBe(200);
    expect(patched.body.database.readReplicationMode).toBe('auto');

    expect((await owner.del(`${A}/d1/${uuid}`)).status).toBe(200);
    expect((await owner.del(`${A}/d1/${eu.body.database.uuid}`)).status).toBe(200);
    expect(d1Dbs.has(uuid)).toBe(false);
    expect(auditRows('d1.create').map((r) => r.status)).toEqual(['ok', 'ok']);
    expect(auditRows('d1.delete')).toHaveLength(2);
    expect(auditRows('d1.update').at(-1)!.summary).toContain('auto');
  });

  test('row counts, schema and row browsing use quoted identifiers', async () => {
    const counts = await viewer.get(`${A}/d1/db-1/row-counts`);
    expect(counts.status).toBe(200);
    expect(counts.body).toMatchObject({ counts: { users: 42 }, servedByRegion: 'WEUR' });
    const countSql = calls.filter((c) => c.path.endsWith('/raw')).at(-1)!.body.sql as string;
    expect(countSql).toBe(`SELECT 'users' AS name, COUNT(*) AS n FROM "users"`);

    const schema = await viewer.get(`${A}/d1/db-1/tables/users/schema`);
    expect(schema.status).toBe(200);
    expect(schema.body.columns).toEqual([
      { cid: 0, name: 'id', type: 'INTEGER', notNull: false, defaultValue: null, primaryKey: 1 },
      { cid: 1, name: 'email', type: 'TEXT', notNull: true, defaultValue: "'none'", primaryKey: 0 },
    ]);
    expect(schema.body.indexes).toEqual([{ name: 'sqlite_autoindex_users_1', unique: true, origin: 'u', partial: false, columns: ['email'] }]);
    expect((await viewer.get(`${A}/d1/db-1/tables/nope/schema`)).status).toBe(404);

    const mark = calls.length;
    const weird = await viewer.get(`${A}/d1/db-1/tables/${encodeURIComponent('we"ird')}/rows?limit=2&offset=4&orderBy=${encodeURIComponent('e"mail')}&direction=desc`);
    expect(weird.status).toBe(200);
    expect(callsSince(mark).at(-1)!.body.sql).toBe('SELECT * FROM "we""ird" ORDER BY "e""mail" DESC LIMIT 3 OFFSET 4');
    expect(weird.body).toMatchObject({ columns: ['id', 'email'], hasMore: true, limit: 2, offset: 4 });
    expect(weird.body.rows).toEqual([
      [1, 'a@example.com'],
      [2, 'b@example.com'],
    ]);
    expect((await viewer.get(`${A}/d1/db-1/tables/users/rows?limit=5000`)).status).toBe(400);
  });
});

describe('d1 execute', () => {
  test('requires platform:write and an explicit allowWrite flag; audits the statement', async () => {
    expect((await viewer.post(`${A}/d1/db-1/execute`, { sql: 'DELETE FROM users WHERE id = 1', allowWrite: true })).status).toBe(403);

    const mark = calls.length;
    const missing = await owner.post(`${A}/d1/db-1/execute`, { sql: 'DELETE FROM users WHERE id = 1' });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('write_not_confirmed');
    const falsy = await owner.post(`${A}/d1/db-1/execute`, { sql: 'DELETE FROM users WHERE id = 1', allowWrite: 'true' });
    expect(falsy.status).toBe(400);
    expect(callsSince(mark)).toHaveLength(0);
    expect(auditRows('d1.execute').filter((r) => r.status === 'denied')).toHaveLength(2);

    const res = await owner.post(`${A}/d1/db-1/execute`, {
      sql: "INSERT INTO users (email) VALUES ('z@example.com'); SELECT * FROM users",
      allowWrite: true,
    });
    expect(res.status).toBe(200);
    expect(res.body.statements).toHaveLength(2);
    expect(res.body.statements[0].meta).toMatchObject({ changes: 1, rowsWritten: 1, changedDb: true, lastRowId: 7 });
    expect(res.body.statements[1]).toMatchObject({ columns: ['id', 'email'], rowCount: 3, truncated: false });
    const call = callsSince(mark).at(-1)!;
    expect(call.path).toBe('/accounts/acc-A/d1/database/db-1/raw');
    expect(call.body.allowWrite).toBeUndefined();
    const audit = auditRows('d1.execute').at(-1)!;
    expect(audit.status).toBe('ok');
    expect(audit.summary).toContain("INSERT INTO users (email) VALUES ('z@example.com')");
  });

  test('the read-only query endpoint still refuses writes', async () => {
    const mark = calls.length;
    const res = await owner.post(`${A}/d1/db-1/query`, { sql: 'DELETE FROM users', allowWrite: true });
    expect(res.status).toBe(400);
    expect(callsSince(mark)).toHaveLength(0);
    const read = await viewer.post(`${A}/d1/db-1/query`, { sql: 'SELECT * FROM users' });
    expect(read.status).toBe(200);
  });
});

describe('d1 time travel', () => {
  test('reads the bookmark and restores with an audit entry', async () => {
    const current = await viewer.get(`${A}/d1/db-1/bookmark`);
    expect(current.body.bookmark).toBe(d1Bookmark);
    const old = await viewer.get(`${A}/d1/db-1/bookmark?timestamp=${encodeURIComponent('2026-01-02T03:04:05Z')}`);
    expect(old.body.bookmark).toBe('00000000-old');
    expect(calls.at(-1)!.query.get('timestamp')).toBe('2026-01-02T03:04:05.000Z');

    const previous = d1Bookmark;
    const restored = await owner.post(`${A}/d1/db-1/restore`, { timestamp: '2026-01-02T03:04:05Z' });
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ previousBookmark: previous, message: 'Restored' });
    expect(calls.at(-1)!.query.get('timestamp')).toBe('2026-01-02T03:04:05.000Z');
    expect(auditRows('d1.restore').at(-1)).toMatchObject({ status: 'ok' });

    expect((await owner.post(`${A}/d1/db-1/restore`, {})).status).toBe(400);
    expect((await owner.post(`${A}/d1/db-1/restore`, { bookmark: 'a', timestamp: '2026-01-01T00:00:00Z' })).status).toBe(400);
    expect((await owner.post(`${A}/d1/db-1/restore`, { timestamp: 'yesterday' })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------------------
// R2
// ---------------------------------------------------------------------------------------
describe('r2 buckets', () => {
  test('creates and deletes buckets (jurisdiction header, validation, audit)', async () => {
    const created = await owner.post(`${A}/r2`, { name: 'media-eu', locationHint: 'weur', storageClass: 'InfrequentAccess', jurisdiction: 'eu' });
    expect(created.status).toBe(201);
    const call = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/r2/buckets')).at(-1)!;
    expect(call.headers.get('cf-r2-jurisdiction')).toBe('eu');
    expect(call.body).toEqual({ name: 'media-eu', locationHint: 'weur', storageClass: 'InfrequentAccess' });
    expect(buckets.has('eu/media-eu')).toBe(true);

    const euList = await viewer.get(`${A}/r2?jurisdiction=eu`);
    expect(euList.body.buckets.map((b: any) => b.name).sort()).toEqual(['media-eu', 'vault']);

    for (const name of ['UPPER', 'ab', '-lead', 'trail-', 'under_score']) {
      expect({ name, status: (await owner.post(`${A}/r2`, { name })).status }).toEqual({ name, status: 400 });
    }

    const deleted = await owner.del(`${A}/r2/media-eu?jurisdiction=eu`);
    expect(deleted.status).toBe(200);
    expect(buckets.has('eu/media-eu')).toBe(false);
    expect(calls.at(-1)!.headers.get('cf-r2-jurisdiction')).toBe('eu');

    // Non-empty buckets fail at Cloudflare; the message is forwarded and audited as an error.
    const notEmpty = await owner.del(`${A}/r2/assets`);
    expect(notEmpty.status).toBe(502);
    expect(notEmpty.body.error).toContain('not empty');
    expect(auditRows('r2.bucket.create').at(-1)).toMatchObject({ status: 'ok' });
    expect(auditRows('r2.bucket.delete').map((r) => r.status)).toEqual(['ok', 'error']);
    expect((await owner.del(`${A}/r2/assets?jurisdiction=mars`)).status).toBe(400);
  });

  test('changes the default storage class through the storage-class header', async () => {
    const res = await owner.patch(`${A}/r2/assets`, { storageClass: 'InfrequentAccess' });
    expect(res.status).toBe(200);
    expect(res.body.bucket.storageClass).toBe('InfrequentAccess');
    expect(calls.at(-1)!.headers.get('cf-r2-storage-class')).toBe('InfrequentAccess');
    expect((await owner.patch(`${A}/r2/assets`, { storageClass: 'Glacier' })).status).toBe(400);
  });
});

describe('r2 settings', () => {
  test('CORS round-trip and removal', async () => {
    expect((await viewer.get(`${A}/r2/assets/cors`)).body).toEqual({ rules: [] });
    const rules = [
      {
        id: 'web',
        allowed: { origins: ['https://alpha.com'], methods: ['GET', 'HEAD'], headers: ['x-requested-with'] },
        exposeHeaders: ['ETag'],
        maxAgeSeconds: 3600,
      },
    ];
    const put = await owner.put(`${A}/r2/assets/cors`, { rules });
    expect(put.status).toBe(200);
    expect((await viewer.get(`${A}/r2/assets/cors`)).body).toEqual({ rules });
    expect((await owner.put(`${A}/r2/assets/cors`, { rules: [{ allowed: { origins: ['*'], methods: ['PATCH'] } }] })).status).toBe(400);

    const cleared = await owner.put(`${A}/r2/assets/cors`, { rules: [] });
    expect(cleared.status).toBe(200);
    expect(calls.at(-1)!.method).toBe('DELETE');
    expect((await viewer.get(`${A}/r2/assets/cors`)).body).toEqual({ rules: [] });
    expect(auditRows('r2.cors.update').map((r) => r.summary.includes('remove'))).toEqual([false, true]);
  });

  test('lifecycle round-trip keeps the default multipart rule', async () => {
    const initial = await viewer.get(`${A}/r2/assets/lifecycle`);
    expect(initial.body.rules).toHaveLength(1);
    const rules = [
      ...initial.body.rules,
      {
        id: 'expire-logs',
        enabled: true,
        conditions: { prefix: 'logs/' },
        deleteObjectsTransition: { condition: { type: 'Age', maxAge: 30 * 86400 } },
        storageClassTransitions: [{ condition: { type: 'Age', maxAge: 7 * 86400 }, storageClass: 'InfrequentAccess' }],
      },
    ];
    expect((await owner.put(`${A}/r2/assets/lifecycle`, { rules })).status).toBe(200);
    expect((await viewer.get(`${A}/r2/assets/lifecycle`)).body.rules).toEqual(rules);
    expect((await owner.put(`${A}/r2/assets/lifecycle`, { rules: [rules[1], rules[1]] })).status).toBe(400);
    expect(auditRows('r2.lifecycle.update').at(-1)).toMatchObject({ status: 'ok' });
  });

  test('bucket lock rules round-trip', async () => {
    const rules = [
      { id: 'legal', enabled: true, prefix: 'contracts/', condition: { type: 'Indefinite' } },
      { id: 'week', enabled: false, prefix: '', condition: { type: 'Age', maxAgeSeconds: 604800 } },
    ];
    expect((await owner.put(`${A}/r2/assets/lock`, { rules })).status).toBe(200);
    expect((await viewer.get(`${A}/r2/assets/lock`)).body.rules).toEqual(rules);
  });

  test('r2.dev access and custom domains', async () => {
    const enabled = await owner.put(`${A}/r2/assets/managed-domain`, { enabled: true });
    expect(enabled.body).toEqual({ domain: 'pub-assets.r2.dev', enabled: true, bucketId: 'b-1' });
    expect((await viewer.get(`${A}/r2/assets/managed-domain`)).body.enabled).toBe(true);

    const added = await owner.post(`${A}/r2/assets/domains`, { domain: 'CDN.alpha.com', zoneId: 'zone-1', minTls: '1.2' });
    expect(added.status).toBe(201);
    expect(calls.at(-1)!.body).toEqual({ domain: 'cdn.alpha.com', zoneId: 'zone-1', enabled: true, minTLS: '1.2' });
    const updated = await owner.put(`${A}/r2/assets/domains/cdn.alpha.com`, { enabled: false, minTls: '1.3' });
    expect(updated.body.domain).toMatchObject({ domain: 'cdn.alpha.com', enabled: false, minTls: '1.3' });
    const list = await viewer.get(`${A}/r2/assets/domains`);
    expect(list.body.domains).toEqual([
      { domain: 'cdn.alpha.com', enabled: false, ownershipStatus: 'pending', sslStatus: 'initializing', minTls: '1.3', zoneId: 'zone-1', zoneName: 'alpha.com' },
    ]);
    expect((await owner.put(`${A}/r2/assets/domains/cdn.alpha.com`, {})).status).toBe(400);
    expect((await owner.del(`${A}/r2/assets/domains/cdn.alpha.com`)).status).toBe(200);
    expect((await viewer.get(`${A}/r2/assets/domains`)).body.domains).toEqual([]);
    expect((await owner.post(`${A}/r2/assets/domains`, { domain: 'not a host', zoneId: 'zone-1' })).status).toBe(400);
  });
});

describe('r2 objects', () => {
  test('lists folders with a delimiter', async () => {
    const root = await viewer.get(`${A}/r2/assets/objects?delimiter=/`);
    expect(root.status).toBe(200);
    expect(root.body.prefixes).toEqual(['docs/', 'img/']);
    expect(root.body.objects.map((o: any) => o.key)).toEqual(['index.html']);
    expect(root.body.objects[0]).toMatchObject({ size: 21, httpMetadata: { contentType: 'text/html' }, customMetadata: { owner: 'ops' } });
    const img = await viewer.get(`${A}/r2/assets/objects?delimiter=/&prefix=img/`);
    expect(img.body.prefixes).toEqual(['img/icons/']);
    expect(img.body.objects.map((o: any) => o.key)).toEqual(['img/logo.png']);
  });

  test('uploads, downloads (as attachment) and deletes objects', async () => {
    const content = Buffer.from('<script>alert(1)</script>');
    const up = await owner.put(`${A}/r2/assets/objects/${encodeURIComponent('uploads/x.html')}`, {
      contentBase64: content.toString('base64'),
      contentType: 'text/html',
      storageClass: 'InfrequentAccess',
    });
    expect(up.status).toBe(200);
    expect(up.body).toMatchObject({ key: 'uploads/x.html', size: content.length, storageClass: 'InfrequentAccess' });
    const putCall = calls.at(-1)!;
    expect(putCall.path).toBe('/accounts/acc-A/r2/buckets/assets/objects/uploads%2Fx.html');
    expect(putCall.headers.get('content-type')).toBe('text/html');

    const down = await viewer.get(`${A}/r2/assets/raw/${encodeURIComponent('uploads/x.html')}`);
    expect(down.status).toBe(200);
    // User content is never served inline from FlareHub's origin.
    expect(down.headers.get('content-type')).toBe('application/octet-stream');
    expect(down.headers.get('content-disposition')).toContain('filename="x.html"');
    expect(Buffer.from(down.bytes).toString()).toBe(content.toString());

    const tooBig = await owner.put(`${A}/r2/assets/objects/big.bin`, {
      contentBase64: Buffer.alloc(R2_UPLOAD_LIMIT_BYTES + 3).toString('base64'),
    });
    expect([400, 422]).toContain(tooBig.status);
    expect((await owner.put(`${A}/r2/assets/objects/x.bin`, { contentBase64: 'not base64!' })).status).toBe(400);

    const single = await owner.del(`${A}/r2/assets/objects/${encodeURIComponent('uploads/x.html')}`);
    expect(single.status).toBe(200);

    const bulk = await owner.post(`${A}/r2/assets/delete-objects`, { keys: ['img/logo.png', 'missing.txt'] });
    expect(bulk.status).toBe(200);
    expect(bulk.body).toMatchObject({ requested: 2, deleted: 1, failed: 1 });
    expect(buckets.get('default/assets')!.objects.has('img/logo.png')).toBe(false);
    expect(auditRows('r2.objects.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect(auditRows('r2.object.put').at(-1)!.summary).toContain('uploads/x.html');
    expect((await owner.post(`${A}/r2/assets/delete-objects`, { keys: [] })).status).toBe(400);
  });
});
