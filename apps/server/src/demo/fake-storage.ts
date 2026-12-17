import { Database } from 'bun:sqlite';
import { maskSqlLiterals } from '../services/storage';
import type { DemoAccount } from './data';
import { seedD1Databases, seedKvNamespaces, seedR2Buckets } from './data-storage';
import { addQueueProducerSource, queuesOf } from './fake-queues';
import { fail, ok, page, raw, route, type FakeRequest } from './router';
import { hex, isoAgo, ms, newId, nowIso } from './util';

/**
 * Fake Cloudflare handlers for KV, D1 and R2 (event notifications point at the queues of
 * `fake-queues.ts`). KV and R2 keep their state in memory; every D1 database is a real in-memory
 * SQLite database, so the explorer, the console and any SQL a visitor types behave like D1.
 */

const encoder = new TextEncoder();

// =======================================================================================
// KV
// =======================================================================================

export interface KvEntry {
  value: Uint8Array;
  /** Unix seconds. */
  expiration?: number;
  metadata?: unknown;
}

export interface KvNamespace {
  id: string;
  title: string;
  keys: Map<string, KvEntry>;
  /** Set at creation only; namespaces without one keep the classic shape. */
  jurisdiction?: string;
}

const kvStates = new Map<string, Map<string, KvNamespace>>();

function kvOf(account: DemoAccount): Map<string, KvNamespace> {
  let state = kvStates.get(account.id);
  if (!state) {
    const now = Math.floor(Date.now() / 1000);
    state = new Map();
    for (const seed of seedKvNamespaces(account)) {
      const keys = new Map<string, KvEntry>();
      for (const key of seed.keys) {
        keys.set(key.name, {
          value: typeof key.value === 'string' ? encoder.encode(key.value) : key.value,
          ...(key.expiresIn ? { expiration: now + key.expiresIn } : {}),
          ...(key.metadata ? { metadata: key.metadata } : {}),
        });
      }
      state.set(seed.id, { id: seed.id, title: seed.title, keys });
    }
    kvStates.set(account.id, state);
  }
  return state;
}

export function namespaceOf(req: FakeRequest): KvNamespace {
  const ns = kvOf(req.account).get(req.params.namespaceId ?? '');
  if (!ns) fail(404, 10013, 'namespace not found');
  const now = Math.floor(Date.now() / 1000);
  for (const [name, entry] of ns.keys) if (entry.expiration !== undefined && entry.expiration <= now) ns.keys.delete(name);
  return ns;
}

const namespaceObject = (ns: KvNamespace) => ({
  id: ns.id,
  title: ns.title,
  supports_url_encoding: true,
  ...(ns.jurisdiction ? { jurisdiction: ns.jurisdiction } : {}),
});

function registerKvRoutes(): void {
  const base = '/accounts/:accountId/storage/kv/namespaces';

  route('GET', base, (req) => page([...kvOf(req.account).values()].map(namespaceObject), req.query, 20));

  route('POST', base, (req) => {
    const state = kvOf(req.account);
    const title = String(req.body?.title ?? '').trim();
    if (!title) fail(400, 10019, 'A namespace title is required.');
    if ([...state.values()].some((ns) => ns.title === title)) fail(400, 10014, 'a namespace with this account ID and title already exists');
    const jurisdiction = typeof req.body?.jurisdiction === 'string' ? (req.body.jurisdiction as string) : undefined;
    const ns: KvNamespace = { id: newId(`kv:${title}`), title, keys: new Map(), ...(jurisdiction ? { jurisdiction } : {}) };
    state.set(ns.id, ns);
    return namespaceObject(ns);
  });

  route('GET', `${base}/:namespaceId`, (req) => namespaceObject(namespaceOf(req)));

  route('PUT', `${base}/:namespaceId`, (req) => {
    const ns = namespaceOf(req);
    const title = String(req.body?.title ?? '').trim();
    if (!title) fail(400, 10019, 'A namespace title is required.');
    if ([...kvOf(req.account).values()].some((other) => other !== ns && other.title === title)) {
      fail(400, 10014, 'a namespace with this account ID and title already exists');
    }
    ns.title = title;
    return null;
  });

  route('DELETE', `${base}/:namespaceId`, (req) => {
    kvOf(req.account).delete(namespaceOf(req).id);
    return null;
  });

  route('GET', `${base}/:namespaceId/keys`, (req) => {
    const ns = namespaceOf(req);
    const prefix = req.query.get('prefix') ?? '';
    const limit = Math.min(1000, Math.max(10, Number(req.query.get('limit')) || 1000));
    const after = req.query.get('cursor') ? Buffer.from(req.query.get('cursor')!, 'base64url').toString('utf8') : null;
    const names = [...ns.keys.keys()].filter((name) => name.startsWith(prefix)).sort();
    const start = after === null ? 0 : names.findIndex((name) => name > after);
    const slice = start < 0 ? [] : names.slice(start, start + limit);
    const more = start >= 0 && start + limit < names.length;
    return ok(
      slice.map((name) => {
        const entry = ns.keys.get(name)!;
        return {
          name,
          ...(entry.expiration !== undefined ? { expiration: entry.expiration } : {}),
          ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
        };
      }),
      { result_info: { count: slice.length, cursor: more ? Buffer.from(slice[slice.length - 1]!, 'utf8').toString('base64url') : '' } }
    );
  });

  route('POST', `${base}/:namespaceId/bulk/delete`, (req) => {
    const ns = namespaceOf(req);
    const names = (Array.isArray(req.body) ? req.body : []).map(String);
    for (const name of names) ns.keys.delete(name);
    return { successful_key_count: names.length, unsuccessful_keys: [] };
  });

  route('GET', `${base}/:namespaceId/values/:key`, (req) => {
    const entry = namespaceOf(req).keys.get(req.params.key ?? '');
    if (!entry) fail(404, 10009, 'key not found');
    return raw(entry.value as unknown as BodyInit, 'application/octet-stream', { 'content-length': String(entry.value.byteLength) });
  });

  route('PUT', `${base}/:namespaceId/values/:key`, async (req) => {
    const ns = namespaceOf(req);
    const name = req.params.key ?? '';
    if (encoder.encode(name).byteLength > 512) fail(400, 10005, 'key length of more than 512 bytes is not allowed');
    let value = req.bytes;
    let metadata: unknown;
    if (/multipart\/form-data/i.test(req.contentType)) {
      const form = await req.formData();
      const part = form.get('value');
      value = typeof part === 'string' ? encoder.encode(part) : part ? new Uint8Array(await part.arrayBuffer()) : new Uint8Array();
      const meta = form.get('metadata');
      if (typeof meta === 'string' && meta) {
        try {
          metadata = JSON.parse(meta);
        } catch {
          fail(400, 10022, 'metadata must be valid json');
        }
      }
    }
    const now = Math.floor(Date.now() / 1000);
    let expiration: number | undefined;
    if (req.query.get('expiration_ttl')) {
      const ttl = Number(req.query.get('expiration_ttl'));
      if (!Number.isFinite(ttl) || ttl < 60) fail(400, 10034, 'invalid expiration_ttl: must be at least 60 seconds');
      expiration = now + Math.floor(ttl);
    } else if (req.query.get('expiration')) {
      expiration = Number(req.query.get('expiration'));
      if (!Number.isFinite(expiration) || expiration < now + 60) fail(400, 10033, 'invalid expiration: must be at least 60 seconds in the future');
    }
    ns.keys.set(name, { value, ...(expiration !== undefined ? { expiration } : {}), ...(metadata !== undefined ? { metadata } : {}) });
    return null;
  });

  route('DELETE', `${base}/:namespaceId/values/:key`, (req) => {
    namespaceOf(req).keys.delete(req.params.key ?? '');
    return null;
  });
}

// =======================================================================================
// D1
// =======================================================================================

export interface D1State {
  uuid: string;
  name: string;
  createdAt: string;
  db: Database;
  /** Serialized database as it was seeded (what a Time Travel restore to an earlier point brings back). */
  initial: Uint8Array | null;
  /** When the first write after seeding happened; null while the seeded data is untouched. */
  firstWriteAt: number | null;
  readReplication: 'auto' | 'disabled';
  jurisdiction?: string;
}

const d1States = new Map<string, Map<string, D1State>>();

function openDatabase(setup: (db: Database) => void): Database {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  // D1 keeps an internal table in every database; explorers are expected to hide it.
  db.exec('CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;');
  setup(db);
  return db;
}

function d1Of(account: DemoAccount): Map<string, D1State> {
  let state = d1States.get(account.id);
  if (!state) {
    state = new Map();
    for (const seed of seedD1Databases(account)) {
      const db = openDatabase(seed.setup);
      state.set(seed.uuid, { uuid: seed.uuid, name: seed.name, createdAt: seed.createdAt, db, initial: db.serialize(), firstWriteAt: null, readReplication: 'disabled' });
    }
    d1States.set(account.id, state);
  }
  return state;
}

export function databaseOf(req: FakeRequest): D1State {
  const found = d1Of(req.account).get(req.params.databaseId ?? '');
  if (!found) fail(404, 7404, 'The database you are trying to access does not exist.');
  return found;
}

function databaseObject(d: D1State, detail = false): Record<string, unknown> {
  const pages = (d.db.query('PRAGMA page_count').get() as { page_count: number }).page_count;
  const pageSize = (d.db.query('PRAGMA page_size').get() as { page_size: number }).page_size;
  const tables = (d.db.query("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").get() as { n: number }).n;
  return {
    uuid: d.uuid,
    name: d.name,
    version: 'production',
    created_at: d.createdAt,
    file_size: pages * pageSize,
    num_tables: tables,
    ...(d.jurisdiction ? { jurisdiction: d.jurisdiction } : {}),
    ...(detail ? { running_in_region: 'WEUR', read_replication: { mode: d.readReplication } } : {}),
  };
}

/** Splits a script into statements at top-level semicolons (quotes and comments respected). */
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end + 1;
    } else if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      let j = i + 1;
      while (j < sql.length && !(sql[j] === close && sql[j + 1] !== close)) j += sql[j] === close ? 2 : 1;
      i = j + 1;
    } else if (ch === ';') {
      out.push(sql.slice(start, i));
      start = ++i;
    } else {
      i++;
    }
  }
  out.push(sql.slice(start));
  return out.map((s) => s.trim()).filter(Boolean);
}

/** PRAGMAs D1 answers; everything else is "not authorized" like on the real service. */
const ALLOWED_PRAGMAS = new Set([
  'table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list', 'foreign_key_check',
  'foreign_keys', 'defer_foreign_keys', 'quick_check', 'integrity_check', 'page_count', 'page_size', 'freelist_count',
  'user_version', 'schema_version', 'case_sensitive_like', 'legacy_alter_table', 'optimize', 'function_list', 'collation_list',
  'pragma_list', 'compile_options', 'database_list',
]);

/** Statements that could reach outside the in-memory database or are not available on D1. */
function assertAllowedOnD1(statement: string): void {
  let masked: string;
  try {
    masked = maskSqlLiterals(statement).trim();
  } catch {
    fail(400, 7500, 'unterminated quoted string or comment: SQLITE_ERROR');
  }
  const lead = /^[A-Za-z]+/.exec(masked)?.[0]?.toUpperCase() ?? '';
  if (['ATTACH', 'DETACH', 'VACUUM'].includes(lead)) fail(400, 7500, 'not authorized: SQLITE_AUTH');
  if (['BEGIN', 'COMMIT', 'END', 'ROLLBACK', 'SAVEPOINT', 'RELEASE'].includes(lead)) {
    fail(400, 7500, 'To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements.');
  }
  if (lead === 'PRAGMA') {
    const name = /^PRAGMA\s+(?:[A-Za-z_]\w*\s*\.\s*)?([A-Za-z_]\w*)/i.exec(masked)?.[1]?.toLowerCase() ?? '';
    if (!ALLOWED_PRAGMAS.has(name)) fail(400, 7500, 'not authorized: SQLITE_AUTH');
  }
  if (/\b(?:load_extension|readfile|writefile|fts3_tokenizer)\s*\(/i.test(masked)) fail(400, 7500, 'not authorized: SQLITE_AUTH');
}

export interface StatementResult {
  columns: string[];
  rows: unknown[][];
  meta: Record<string, unknown>;
}

export function runSql(d: D1State, sql: string, params: unknown[]): StatementResult[] {
  const statements = splitStatements(sql);
  if (!statements.length) fail(400, 7500, 'No SQL statements detected.');
  const results: StatementResult[] = [];
  for (const statement of statements) {
    assertAllowedOnD1(statement);
    const started = performance.now();
    try {
      const prepared = d.db.prepare(statement);
      const args = (prepared.paramsCount > 0 ? params.slice(0, prepared.paramsCount) : []) as Array<string | number | boolean | null>;
      let columns: string[] = [];
      let rows: unknown[][] = [];
      let changes = 0;
      let lastRowId = 0;
      if (prepared.columnNames.length) {
        columns = [...prepared.columnNames];
        rows = prepared.values(...args) as unknown[][];
        // INSERT ... RETURNING and friends also change the database.
        changes = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(statement) ? rows.length : 0;
      } else {
        const outcome = prepared.run(...args);
        changes = outcome.changes;
        lastRowId = Number(outcome.lastInsertRowid);
      }
      const wrote = changes > 0 || /^\s*(?:CREATE|DROP|ALTER)\b/i.test(statement);
      if (wrote && d.firstWriteAt === null) d.firstWriteAt = Date.now();
      const pages = (d.db.query('PRAGMA page_count').get() as { page_count: number }).page_count;
      const pageSize = (d.db.query('PRAGMA page_size').get() as { page_size: number }).page_size;
      const duration = Math.round((performance.now() - started) * 1000) / 1000;
      results.push({
        columns,
        rows: rows.map((row) => row.map((cell) => (cell instanceof Uint8Array ? [...cell] : typeof cell === 'bigint' ? Number(cell) : cell))),
        meta: {
          served_by: 'v3-prod',
          served_by_region: 'WEUR',
          served_by_primary: true,
          timings: { sql_duration_ms: duration },
          duration,
          changes,
          last_row_id: lastRowId,
          changed_db: wrote,
          size_after: pages * pageSize,
          rows_read: rows.length,
          rows_written: changes,
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      fail(400, 7500, `${message}: ${/constraint/i.test(message) ? 'SQLITE_CONSTRAINT' : /authoriz/i.test(message) ? 'SQLITE_AUTH' : 'SQLITE_ERROR'}`);
    }
  }
  return results;
}

/** Time Travel bookmark of a point in time (the timestamp is recoverable from it). */
export function bookmarkFor(d: D1State, timestampMs: number): string {
  const stamp = Math.floor(timestampMs).toString(16).padStart(16, '0');
  return `${stamp.slice(0, 8)}-${stamp.slice(8)}-${hex(`d1-bookmark:${d.uuid}`, 8)}-${hex(`d1-bookmark:${d.uuid}:${stamp}`, 32)}`;
}

function bookmarkTime(bookmark: string): number | null {
  const m = /^([0-9a-f]{8})-([0-9a-f]{8})-[0-9a-f]{8}-[0-9a-f]{32}$/.exec(bookmark);
  return m ? parseInt(m[1]! + m[2]!, 16) : null;
}

function registerD1Routes(): void {
  const base = '/accounts/:accountId/d1/database';

  route('GET', base, (req) => {
    const name = req.query.get('name');
    return page([...d1Of(req.account).values()].filter((d) => !name || d.name.includes(name)).map((d) => databaseObject(d)), req.query, 100);
  });

  route('POST', base, (req) => {
    const state = d1Of(req.account);
    const name = String(req.body?.name ?? '').trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(name)) fail(400, 7400, 'Invalid database name.');
    if ([...state.values()].some((d) => d.name === name)) fail(400, 7502, `A database with the name '${name}' already exists.`);
    const h = hex(`d1:${name}:${Date.now()}`, 32);
    const db = openDatabase(() => undefined);
    const created: D1State = {
      uuid: `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-b${h.slice(17, 20)}-${h.slice(20, 32)}`,
      name,
      createdAt: nowIso(),
      db,
      // The empty database is the restore point of a database created at runtime.
      initial: db.serialize(),
      firstWriteAt: null,
      readReplication: 'disabled',
      ...(typeof req.body?.jurisdiction === 'string' ? { jurisdiction: req.body.jurisdiction as string } : {}),
    };
    state.set(created.uuid, created);
    return databaseObject(created, true);
  });

  route('GET', `${base}/:databaseId`, (req) => databaseObject(databaseOf(req), true));

  route('PATCH', `${base}/:databaseId`, (req) => {
    const d = databaseOf(req);
    const mode = req.body?.read_replication?.mode;
    if (mode === 'auto' || mode === 'disabled') d.readReplication = mode;
    return databaseObject(d, true);
  });

  route('DELETE', `${base}/:databaseId`, (req) => {
    const d = databaseOf(req);
    d1Of(req.account).delete(d.uuid);
    d.db.close();
    return null;
  });

  const sqlInput = (req: FakeRequest) => {
    const sql = typeof req.body?.sql === 'string' ? (req.body.sql as string) : '';
    if (!sql.trim()) fail(400, 7500, 'No SQL statements detected.');
    return { sql, params: Array.isArray(req.body?.params) ? (req.body.params as unknown[]) : [] };
  };

  route('POST', `${base}/:databaseId/query`, (req) => {
    const { sql, params } = sqlInput(req);
    return runSql(databaseOf(req), sql, params).map((r) => ({
      results: r.rows.map((row) => Object.fromEntries(r.columns.map((column, i) => [column, row[i]]))),
      success: true,
      meta: r.meta,
    }));
  });

  route('POST', `${base}/:databaseId/raw`, (req) => {
    const { sql, params } = sqlInput(req);
    return runSql(databaseOf(req), sql, params).map((r) => ({ results: { columns: r.columns, rows: r.rows }, success: true, meta: r.meta }));
  });

  route('GET', `${base}/:databaseId/time_travel/bookmark`, (req) => {
    const d = databaseOf(req);
    const timestamp = req.query.get('timestamp');
    const at = timestamp ? Date.parse(timestamp) : Date.now();
    if (!Number.isFinite(at)) fail(400, 7500, 'Invalid timestamp.');
    if (at < Date.now() - ms.days(30)) fail(400, 7500, 'The timestamp is outside the 30 day Time Travel retention window.');
    return { bookmark: bookmarkFor(d, Math.min(at, Date.now())) };
  });

  route('POST', `${base}/:databaseId/time_travel/restore`, (req) => {
    const d = databaseOf(req);
    const bookmark = req.query.get('bookmark');
    const timestamp = req.query.get('timestamp');
    const at = bookmark ? bookmarkTime(bookmark) : timestamp ? Date.parse(timestamp) : null;
    if (at === null || !Number.isFinite(at)) fail(400, 7500, 'Provide a valid bookmark or timestamp.');
    const previous = bookmarkFor(d, Date.now());
    // The fake keeps one restore point: the seeded (or freshly created) state. Restoring to a
    // moment up to the first write brings it back; later targets leave the data as it is.
    if (d.initial && d.firstWriteAt !== null && at <= d.firstWriteAt) {
      d.db.close();
      d.db = Database.deserialize(d.initial);
      d.db.exec('PRAGMA foreign_keys = ON;');
      d.firstWriteAt = null;
    }
    return { bookmark: bookmarkFor(d, at), previous_bookmark: previous, message: 'Resumed database' };
  });
}

// =======================================================================================
// R2
// =======================================================================================

export interface R2Object {
  key: string;
  size: number;
  etag: string;
  lastModified: string;
  storageClass: string;
  httpMetadata: Record<string, string>;
  customMetadata: Record<string, string>;
  /** Uploaded bytes; seeded objects generate their content on demand. */
  body?: Uint8Array;
}

interface R2Domain {
  domain: string;
  enabled: boolean;
  minTLS: string;
  zoneId: string;
  zoneName: string;
  /** Domains added at runtime finish validation at this time. */
  activeAt: number;
}

export interface R2Bucket {
  name: string;
  creationDate: string;
  location: string;
  storageClass: string;
  jurisdiction: string;
  objects: Map<string, R2Object>;
  domains: R2Domain[];
  managed: { enabled: boolean; domain: string; bucketId: string };
  cors: unknown[] | null;
  lifecycle: unknown[];
  lock: Array<Record<string, any>>;
  notifications: Array<{ queueId: string; queueName: string; rules: Array<Record<string, unknown>> }>;
}

const r2States = new Map<string, Map<string, R2Bucket>>();

// A bucket with event notification rules for a queue is one of the queue's producers.
addQueueProducerSource((account) => [...r2Of(account).values()].flatMap((bucket) =>
  bucket.notifications.map((n) => ({ queueId: n.queueId, producer: { type: 'r2_bucket', bucket_name: bucket.name } }))));

/** Known small text objects get real content; their listed size is the content length. */
const TEXT_BODIES: Record<string, string> = {
  'robots.txt': 'User-agent: *\nAllow: /\n',
  'README.txt':
    'northwind-backups\n=================\n\ndaily/   logical dumps written by the nightly-reports Worker at 03:00 UTC (kept 90 days, locked for 30)\nweekly/  full exports, moved to Infrequent Access (legal hold)\n\nRestore instructions: https://docs.northwind.example/runbooks/restore\n',
};

export function r2Of(account: DemoAccount): Map<string, R2Bucket> {
  let state = r2States.get(account.id);
  if (!state) {
    state = new Map();
    for (const seed of seedR2Buckets(account)) {
      const bucketId = hex(`r2-bucket:${account.key}:${seed.name}`);
      const objects = new Map<string, R2Object>();
      for (const o of seed.objects) {
        const text = TEXT_BODIES[o.key];
        objects.set(o.key, {
          key: o.key,
          size: text ? encoder.encode(text).byteLength : o.size,
          etag: hex(`r2-etag:${seed.name}:${o.key}`),
          lastModified: isoAgo(ms.hours(o.hoursAgo)),
          storageClass: o.storageClass ?? seed.storageClass,
          httpMetadata: { contentType: o.contentType, ...(o.cacheControl ? { cacheControl: o.cacheControl } : {}) },
          customMetadata: o.customMetadata ?? {},
          ...(text ? { body: encoder.encode(text) } : {}),
        });
      }
      state.set(seed.name, {
        name: seed.name,
        creationDate: isoAgo(ms.days(seed.createdDaysAgo)),
        location: seed.location,
        storageClass: seed.storageClass,
        jurisdiction: 'default',
        objects,
        domains: seed.customDomains.flatMap((d) => {
          const zone = account.zones.find((z) => z.name === d.zone);
          return zone ? [{ domain: d.hostname, enabled: true, minTLS: '1.2', zoneId: zone.id, zoneName: zone.name, activeAt: 0 }] : [];
        }),
        managed: { enabled: seed.managedDomainEnabled, domain: `pub-${bucketId}.r2.dev`, bucketId },
        cors: seed.cors,
        lifecycle: seed.lifecycle,
        lock: seed.lock as Array<Record<string, any>>,
        notifications: seed.notifications.flatMap((n) => {
          const queue = queuesOf(account).find((q) => q.queue_name === n.queue);
          if (!queue) return [];
          return [{
            queueId: queue.queue_id,
            queueName: queue.queue_name,
            rules: n.rules.map((rule, i) => ({ ruleId: hex(`r2-notification:${seed.name}:${n.queue}:${i}`), createdAt: isoAgo(ms.days(40)), ...rule })),
          }];
        }),
      });
    }
    r2States.set(account.id, state);
  }
  return state;
}

function bucketOf(req: FakeRequest): R2Bucket {
  const bucket = r2Of(req.account).get(req.params.bucketName ?? '');
  if (!bucket) fail(404, 10006, 'The specified bucket does not exist.');
  return bucket;
}

const bucketObject = (b: R2Bucket) => ({
  name: b.name,
  creation_date: b.creationDate,
  location: b.location,
  storage_class: b.storageClass,
  jurisdiction: b.jurisdiction,
});

const objectJson = (o: R2Object) => ({
  key: o.key,
  size: o.size,
  etag: o.etag,
  last_modified: o.lastModified,
  storage_class: o.storageClass,
  http_metadata: o.httpMetadata,
  custom_metadata: o.customMetadata,
});

/** The lock rule that currently protects an object, if any. */
function lockOn(bucket: R2Bucket, object: R2Object): Record<string, any> | null {
  const age = (Date.now() - Date.parse(object.lastModified)) / 1000;
  for (const rule of bucket.lock) {
    if (!rule.enabled || !object.key.startsWith(String(rule.prefix ?? ''))) continue;
    const condition = rule.condition ?? {};
    if (condition.type === 'Indefinite') return rule;
    if (condition.type === 'Age' && age < Number(condition.maxAgeSeconds)) return rule;
    if (condition.type === 'Date' && Date.now() < Date.parse(String(condition.date))) return rule;
  }
  return null;
}

/** Deterministic content of a seeded object, streamed so large objects never sit in memory. */
function generatedBody(object: R2Object): ReadableStream<Uint8Array> {
  const textual = /^text\/|json|javascript|xml|svg/.test(object.httpMetadata.contentType ?? '');
  const block = new Uint8Array(64 * 1024);
  if (textual) {
    const line = encoder.encode(`/* ${object.key}: demo placeholder content generated by the FlareHub fake R2 */\n`);
    for (let i = 0; i < block.length; i++) block[i] = line[i % line.length]!;
  } else {
    const seed = Buffer.from(hex(`r2-body:${object.key}`, 64), 'hex');
    for (let i = 0; i < block.length; i++) block[i] = seed[i % seed.length]! ^ ((i * 31) & 0xff);
  }
  let left = object.size;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (left <= 0) {
        controller.close();
        return;
      }
      const chunk = left >= block.length ? block : block.subarray(0, left);
      left -= chunk.length;
      controller.enqueue(chunk.slice());
    },
  });
}

function settleDomains(bucket: R2Bucket): void {
  for (const domain of bucket.domains) if (domain.activeAt && Date.now() >= domain.activeAt) domain.activeAt = 0;
}

const domainObject = (d: R2Domain) => ({
  domain: d.domain,
  enabled: d.enabled,
  status: d.activeAt ? { ownership: 'pending', ssl: 'initializing' } : { ownership: 'active', ssl: 'active' },
  minTLS: d.minTLS,
  zoneId: d.zoneId,
  zoneName: d.zoneName,
});

function registerR2Routes(): void {
  const base = '/accounts/:accountId/r2/buckets';

  route('GET', base, (req) => {
    const jurisdiction = req.headers.get('cf-r2-jurisdiction') ?? 'default';
    const contains = req.query.get('name_contains') ?? '';
    const perPage = Math.min(1000, Math.max(1, Number(req.query.get('per_page')) || 20));
    const after = req.query.get('cursor') ? Buffer.from(req.query.get('cursor')!, 'base64url').toString('utf8') : null;
    const names = [...r2Of(req.account).values()]
      .filter((b) => b.jurisdiction === jurisdiction && b.name.includes(contains))
      .sort((a, b) => a.name.localeCompare(b.name));
    const start = after === null ? 0 : names.findIndex((b) => b.name > after);
    const slice = start < 0 ? [] : names.slice(start, start + perPage);
    const more = start >= 0 && start + perPage < names.length;
    return ok({ buckets: slice.map(bucketObject) }, more ? { result_info: { cursor: Buffer.from(slice[slice.length - 1]!.name).toString('base64url'), per_page: perPage } } : {});
  });

  route('POST', base, (req) => {
    const state = r2Of(req.account);
    const name = String(req.body?.name ?? '');
    if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)) fail(400, 10005, 'The specified bucket name is not valid.');
    if (state.has(name)) fail(409, 10004, 'The bucket you tried to create already exists, and you own it.');
    const bucketId = newId(`r2-bucket:${name}`);
    const bucket: R2Bucket = {
      name,
      creationDate: nowIso(),
      location: String(req.body?.locationHint ?? 'weur').toUpperCase(),
      storageClass: req.body?.storageClass === 'InfrequentAccess' ? 'InfrequentAccess' : 'Standard',
      jurisdiction: req.headers.get('cf-r2-jurisdiction') ?? 'default',
      objects: new Map(),
      domains: [],
      managed: { enabled: false, domain: `pub-${bucketId}.r2.dev`, bucketId },
      cors: null,
      lifecycle: [{ id: 'Default Multipart Abort Rule', enabled: true, conditions: { prefix: '' }, abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: 604_800 } } }],
      lock: [],
      notifications: [],
    };
    state.set(name, bucket);
    return bucketObject(bucket);
  });

  route('GET', `${base}/:bucketName`, (req) => bucketObject(bucketOf(req)));

  route('PATCH', `${base}/:bucketName`, (req) => {
    const bucket = bucketOf(req);
    const storageClass = req.headers.get('cf-r2-storage-class');
    if (storageClass !== 'Standard' && storageClass !== 'InfrequentAccess') fail(400, 10062, 'The storage class is not valid.');
    bucket.storageClass = storageClass;
    return bucketObject(bucket);
  });

  route('DELETE', `${base}/:bucketName`, (req) => {
    const bucket = bucketOf(req);
    if (bucket.objects.size) fail(409, 10008, 'The bucket you tried to delete is not empty.');
    r2Of(req.account).delete(bucket.name);
    return null;
  });

  // ---- Objects ---------------------------------------------------------------------------

  route('GET', `${base}/:bucketName/objects`, (req) => {
    const bucket = bucketOf(req);
    const prefix = req.query.get('prefix') ?? '';
    const delimiter = req.query.get('delimiter') ?? '';
    const perPage = Math.min(1000, Math.max(1, Number(req.query.get('per_page')) || 20));
    const after = req.query.get('cursor') ? Buffer.from(req.query.get('cursor')!, 'base64url').toString('utf8') : null;

    // One sorted list of entries: objects, and (with a delimiter) folded common prefixes.
    const entries = new Map<string, R2Object | null>();
    for (const key of [...bucket.objects.keys()].sort()) {
      if (!key.startsWith(prefix)) continue;
      const cut = delimiter ? key.indexOf(delimiter, prefix.length) : -1;
      if (cut >= 0) entries.set(key.slice(0, cut + delimiter.length), null);
      else entries.set(key, bucket.objects.get(key)!);
    }
    const names = [...entries.keys()].sort();
    const start = after === null ? 0 : names.findIndex((name) => name > after);
    const slice = start < 0 ? [] : names.slice(start, start + perPage);
    const more = start >= 0 && start + perPage < names.length;
    const objects = slice.flatMap((name) => {
      const object = entries.get(name);
      return object ? [objectJson(object)] : [];
    });
    return ok(objects, {
      result_info: {
        per_page: perPage,
        is_truncated: more,
        delimited: slice.filter((name) => entries.get(name) === null),
        ...(more ? { cursor: Buffer.from(slice[slice.length - 1]!).toString('base64url') } : {}),
      },
    });
  });

  route('DELETE', `${base}/:bucketName/objects`, (req) => {
    const bucket = bucketOf(req);
    const keys = (Array.isArray(req.body) ? req.body : []).map(String);
    const errors: Array<{ code: number; message: string }> = [];
    for (const key of keys) {
      const object = bucket.objects.get(key);
      if (!object) continue;
      const rule = lockOn(bucket, object);
      if (rule) errors.push({ code: 10069, message: `${key}: protected by bucket lock rule '${String(rule.id)}'` });
      else bucket.objects.delete(key);
    }
    if (!errors.length) return null;
    // Partial failure: HTTP 200 with `success: false` and one error per key that stayed.
    return new Response(JSON.stringify({ success: false, errors, messages: [], result: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  route('GET', `${base}/:bucketName/objects/:objectKey`, (req) => {
    const object = bucketOf(req).objects.get(req.params.objectKey ?? '');
    if (!object) fail(404, 10007, 'The specified key does not exist.');
    const headers = { 'content-length': String(object.size), etag: `"${object.etag}"`, 'last-modified': new Date(object.lastModified).toUTCString() };
    const body = object.body ? (object.body as unknown as BodyInit) : (generatedBody(object) as unknown as BodyInit);
    return raw(body, object.httpMetadata.contentType ?? 'application/octet-stream', headers);
  });

  route('PUT', `${base}/:bucketName/objects/:objectKey`, (req) => {
    const bucket = bucketOf(req);
    const key = req.params.objectKey ?? '';
    const existing = bucket.objects.get(key);
    const rule = existing ? lockOn(bucket, existing) : null;
    if (rule) fail(409, 10069, `The object is protected by bucket lock rule '${String(rule.id)}' and cannot be overwritten.`);
    const storageClass = req.headers.get('cf-r2-storage-class') ?? bucket.storageClass;
    const object: R2Object = {
      key,
      size: req.bytes.byteLength,
      etag: hex(`r2-etag:${bucket.name}:${key}:${req.bytes.byteLength}:${Date.now()}`),
      lastModified: nowIso(),
      storageClass,
      httpMetadata: { contentType: req.contentType.split(';')[0]!.trim() || 'application/octet-stream' },
      customMetadata: {},
      body: req.bytes,
    };
    bucket.objects.set(key, object);
    return { key, size: object.size, etag: object.etag, storage_class: storageClass, uploaded: object.lastModified, version: hex(`r2-version:${object.etag}`) };
  });

  route('DELETE', `${base}/:bucketName/objects/:objectKey`, (req) => {
    const bucket = bucketOf(req);
    const object = bucket.objects.get(req.params.objectKey ?? '');
    if (!object) return null;
    const rule = lockOn(bucket, object);
    if (rule) fail(409, 10069, `The object is protected by bucket lock rule '${String(rule.id)}'.`);
    bucket.objects.delete(object.key);
    return null;
  });

  // ---- Domains ---------------------------------------------------------------------------

  route('GET', `${base}/:bucketName/domains/custom`, (req) => {
    const bucket = bucketOf(req);
    settleDomains(bucket);
    return { domains: bucket.domains.map(domainObject) };
  });

  route('POST', `${base}/:bucketName/domains/custom`, (req) => {
    const bucket = bucketOf(req);
    const domain = String(req.body?.domain ?? '').toLowerCase();
    const zone = req.account.zones.find((z) => z.id === req.body?.zoneId);
    if (!zone) fail(400, 10060, 'The zone does not belong to this account.');
    if (domain !== zone.name && !domain.endsWith(`.${zone.name}`)) fail(400, 10061, `'${domain}' is not part of zone ${zone.name}.`);
    for (const other of r2Of(req.account).values()) {
      if (other.domains.some((d) => d.domain === domain)) fail(409, 10063, `'${domain}' is already connected to bucket ${other.name}.`);
    }
    const created: R2Domain = {
      domain,
      enabled: req.body?.enabled !== false,
      minTLS: typeof req.body?.minTLS === 'string' ? req.body.minTLS : '1.0',
      zoneId: zone.id,
      zoneName: zone.name,
      activeAt: Date.now() + 20_000,
    };
    bucket.domains.push(created);
    return domainObject(created);
  });

  const domainOf = (req: FakeRequest, bucket: R2Bucket): R2Domain => {
    const found = bucket.domains.find((d) => d.domain === req.params.domain);
    if (!found) fail(404, 10064, 'The custom domain is not connected to this bucket.');
    return found;
  };

  route('GET', `${base}/:bucketName/domains/custom/:domain`, (req) => {
    const bucket = bucketOf(req);
    settleDomains(bucket);
    return domainObject(domainOf(req, bucket));
  });

  route('PUT', `${base}/:bucketName/domains/custom/:domain`, (req) => {
    const bucket = bucketOf(req);
    const domain = domainOf(req, bucket);
    if (typeof req.body?.enabled === 'boolean') domain.enabled = req.body.enabled;
    if (typeof req.body?.minTLS === 'string') domain.minTLS = req.body.minTLS;
    return domainObject(domain);
  });

  route('DELETE', `${base}/:bucketName/domains/custom/:domain`, (req) => {
    const bucket = bucketOf(req);
    const domain = domainOf(req, bucket);
    bucket.domains.splice(bucket.domains.indexOf(domain), 1);
    return { domain: domain.domain };
  });

  route('GET', `${base}/:bucketName/domains/managed`, (req) => bucketOf(req).managed);
  route('PUT', `${base}/:bucketName/domains/managed`, (req) => {
    const bucket = bucketOf(req);
    bucket.managed.enabled = req.body?.enabled === true;
    return bucket.managed;
  });

  // ---- CORS, lifecycle, lock ---------------------------------------------------------------

  route('GET', `${base}/:bucketName/cors`, (req) => {
    const bucket = bucketOf(req);
    if (!bucket.cors) fail(404, 10059, 'The CORS configuration does not exist.');
    return { rules: bucket.cors };
  });
  route('PUT', `${base}/:bucketName/cors`, (req) => {
    const bucket = bucketOf(req);
    if (!Array.isArray(req.body?.rules)) fail(400, 10040, 'The CORS configuration is not valid.');
    bucket.cors = req.body.rules;
    return null;
  });
  route('DELETE', `${base}/:bucketName/cors`, (req) => {
    const bucket = bucketOf(req);
    if (!bucket.cors) fail(404, 10059, 'The CORS configuration does not exist.');
    bucket.cors = null;
    return null;
  });

  route('GET', `${base}/:bucketName/lifecycle`, (req) => ({ rules: bucketOf(req).lifecycle }));
  route('PUT', `${base}/:bucketName/lifecycle`, (req) => {
    const bucket = bucketOf(req);
    if (!Array.isArray(req.body?.rules)) fail(400, 10041, 'The lifecycle configuration is not valid.');
    bucket.lifecycle = req.body.rules;
    return null;
  });

  route('GET', `${base}/:bucketName/lock`, (req) => ({ rules: bucketOf(req).lock }));
  route('PUT', `${base}/:bucketName/lock`, (req) => {
    const bucket = bucketOf(req);
    if (!Array.isArray(req.body?.rules)) fail(400, 10042, 'The lock configuration is not valid.');
    bucket.lock = req.body.rules;
    return null;
  });

  // ---- Event notifications -----------------------------------------------------------------

  const notifications = '/accounts/:accountId/event_notifications/r2/:bucketName/configuration';

  route('GET', notifications, (req) => {
    const bucket = bucketOf(req);
    return { bucketName: bucket.name, queues: bucket.notifications };
  });

  route('PUT', `${notifications}/queues/:queueId`, (req) => {
    const bucket = bucketOf(req);
    const queue = queuesOf(req.account).find((q) => q.queue_id === req.params.queueId);
    if (!queue) fail(404, 11000, 'The queue does not exist.');
    let target = bucket.notifications.find((n) => n.queueId === queue.queue_id);
    if (!target) {
      target = { queueId: queue.queue_id, queueName: queue.queue_name, rules: [] };
      bucket.notifications.push(target);
    }
    for (const rule of (Array.isArray(req.body?.rules) ? req.body.rules : []) as Array<Record<string, unknown>>) {
      target.rules.push({ ruleId: newId(`r2-notification:${bucket.name}`), createdAt: nowIso(), ...rule });
    }
    return null;
  });

  route('DELETE', `${notifications}/queues/:queueId`, (req) => {
    const bucket = bucketOf(req);
    const target = bucket.notifications.find((n) => n.queueId === req.params.queueId);
    if (!target) fail(404, 11001, 'No event notification rules exist for this queue.');
    const ids = Array.isArray(req.body?.ruleIds) ? (req.body.ruleIds as unknown[]).map(String) : null;
    target.rules = ids ? target.rules.filter((rule) => !ids.includes(String(rule.ruleId))) : [];
    if (!target.rules.length) bucket.notifications.splice(bucket.notifications.indexOf(target), 1);
    return null;
  });
}

export function registerStorageRoutes(): void {
  registerKvRoutes();
  registerD1Routes();
  registerR2Routes();
}
