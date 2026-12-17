import { createHash } from 'node:crypto';
import { Database } from 'bun:sqlite';
import { bookmarkFor, databaseOf, namespaceOf, runSql, splitStatements, type D1State, type KvEntry } from './fake-storage';
import { fail, FakeError, route } from './router';
import { hex } from './util';

/**
 * Fake Cloudflare bulk transfers: Workers KV bulk writes and bulk reads, and D1 SQL exports and imports with their
 * polling flow. Like Cloudflare, an export and an import each take a couple of polls before they finish, and the
 * files travel through signed URLs on a separate host (`TRANSFER_HOST`), which `demoTransferFetch` answers.
 */

export const TRANSFER_HOST = 'd1-transfer.flarehub-demo.example';
/** Polls before a running export or import reports its outcome. */
const POLLS_BEFORE_DONE = 1;
const SIGNED_URL_TTL_MS = 60 * 60_000;

const encoder = new TextEncoder();
const lenientUtf8 = new TextDecoder('utf-8');
const md5 = (bytes: Uint8Array) => createHash('md5').update(bytes).digest('hex');

// =======================================================================================
// KV
// =======================================================================================

const MAX_PAIRS = 10_000;

function registerKvBulkRoutes(): void {
  const base = '/accounts/:accountId/storage/kv/namespaces/:namespaceId';

  route('PUT', `${base}/bulk`, (req) => {
    const ns = namespaceOf(req);
    if (!Array.isArray(req.body)) fail(400, 10026, 'The request body must be a JSON array of key-value pairs.');
    const pairs = req.body as Array<Record<string, unknown>>;
    if (pairs.length > MAX_PAIRS) fail(400, 10046, `Too many key-value pairs: at most ${MAX_PAIRS} per request.`);
    if (req.bytes.byteLength > 100_000_000) fail(413, 10006, 'The request is larger than 100 megabytes.');
    const now = Math.floor(Date.now() / 1000);
    // Everything is checked before anything is written, like a single request should behave.
    const writes: Array<[string, KvEntry]> = pairs.map((pair, index) => {
      if (!pair || typeof pair !== 'object' || typeof pair.key !== 'string' || typeof pair.value !== 'string') {
        fail(400, 10026, `Pair ${index} needs a string key and a string value.`);
      }
      if (encoder.encode(pair.key).byteLength > 512) fail(400, 10005, 'key length of more than 512 bytes is not allowed');
      let value: Uint8Array;
      if (pair.base64 === true) {
        if (!/^[A-Za-z0-9+/\s]*={0,2}\s*$/.test(pair.value)) fail(400, 10027, `The value of '${pair.key}' is not valid base64.`);
        value = new Uint8Array(Buffer.from(pair.value, 'base64'));
      } else {
        value = encoder.encode(pair.value);
      }
      if (value.byteLength > 25 * 1024 * 1024) fail(413, 10007, `The value of '${pair.key}' is larger than 25 MiB.`);
      let expiration: number | undefined;
      if (pair.expiration_ttl !== undefined) {
        const ttl = Number(pair.expiration_ttl);
        if (!Number.isFinite(ttl) || ttl < 60) fail(400, 10034, 'invalid expiration_ttl: must be at least 60 seconds');
        expiration = now + Math.floor(ttl);
      } else if (pair.expiration !== undefined) {
        expiration = Number(pair.expiration);
        if (!Number.isFinite(expiration) || expiration < now + 60) fail(400, 10033, 'invalid expiration: must be at least 60 seconds in the future');
      }
      if (pair.metadata !== undefined && encoder.encode(JSON.stringify(pair.metadata)).byteLength > 1024) {
        fail(413, 10023, `The metadata of '${pair.key}' is larger than 1024 bytes.`);
      }
      return [pair.key, {
        value,
        ...(expiration !== undefined ? { expiration } : {}),
        ...(pair.metadata !== undefined && pair.metadata !== null ? { metadata: pair.metadata } : {}),
      }];
    });
    for (const [key, entry] of writes) ns.keys.set(key, entry);
    return { successful_key_count: writes.length, unsuccessful_keys: [] };
  });

  // Text only, like Cloudflare: binary values come back with replacement characters.
  route('POST', `${base}/bulk/get`, (req) => {
    const ns = namespaceOf(req);
    const keys = req.body?.keys;
    if (!Array.isArray(keys) || !keys.length) fail(400, 10026, 'keys must be a non-empty array of key names.');
    if (keys.length > 100) fail(400, 10046, 'At most 100 keys can be read at once.');
    const type = req.body?.type ?? 'text';
    if (type !== 'text' && type !== 'json') fail(400, 10026, "type must be 'text' or 'json'.");
    const values: Record<string, unknown> = {};
    for (const name of keys.map(String)) {
      const entry = ns.keys.get(name);
      if (!entry) {
        values[name] = null;
        continue;
      }
      const text = lenientUtf8.decode(entry.value);
      let value: unknown = text;
      if (type === 'json') {
        try {
          value = JSON.parse(text);
        } catch {
          fail(400, 10026, `The value of '${name}' is not valid JSON.`);
        }
      }
      values[name] = req.body?.withMetadata === true
        ? { value, metadata: entry.metadata ?? null, ...(entry.expiration !== undefined ? { expiration: entry.expiration } : {}) }
        : value;
    }
    return { values };
  });
}

// =======================================================================================
// D1
// =======================================================================================

interface ExportJob {
  polls: number;
  options: { noData: boolean; noSchema: boolean; tables: string[] };
  done: Record<string, unknown> | null;
}

interface ImportJob {
  polls: number;
  sql: string;
  done: Record<string, unknown> | null;
}

/** Signed URLs: a finished dump to download, or an import file waiting to be uploaded. */
type Signed =
  | { kind: 'download'; bytes: Uint8Array; expiresAt: number }
  | { kind: 'upload'; uuid: string; filename: string; expiresAt: number };

const exportJobs = new Map<string, ExportJob>();
const importJobs = new Map<string, ImportJob>();
/** Uploaded import files by database and file name. */
const uploads = new Map<string, Uint8Array>();
const signed = new Map<string, Signed>();

const jobKey = (d: D1State, bookmark: string) => `${d.uuid}:${bookmark}`;

function signedUrl(path: string, entry: Signed): string {
  const token = hex(`signed:${path}:${Date.now()}:${Math.random()}`, 40);
  signed.set(token, entry);
  return `https://${TRANSFER_HOST}/${path}/${token}`;
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' || typeof value === 'bigint') return String(value);
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString('hex')}'`;
  return `'${String(value).replace(/'/g, "''")}'`;
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** A `.sql` dump of the database the way D1 writes one: it can be imported back. */
function dump(db: Database, options: ExportJob['options']): string {
  const all = db.query("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY rowid")
    .all() as Array<{ name: string; sql: string }>;
  const missing = options.tables.filter((name) => !all.some((table) => table.name === name));
  if (missing.length) fail(400, 7500, `no such table: ${missing[0]}`);
  const tables = options.tables.length ? all.filter((table) => options.tables.includes(table.name)) : all;
  const lines = ['PRAGMA defer_foreign_keys=TRUE;'];
  for (const table of tables) {
    if (!options.noSchema) lines.push(`${table.sql};`);
    if (options.noData) continue;
    const statement = db.prepare(`SELECT * FROM ${quoteIdent(table.name)}`);
    const columns = statement.columnNames.map(quoteIdent).join(',');
    for (const row of statement.values() as unknown[][]) {
      lines.push(`INSERT INTO ${quoteIdent(table.name)} (${columns}) VALUES(${row.map(sqlLiteral).join(',')});`);
    }
  }
  if (!options.noSchema) {
    const names = new Set(tables.map((table) => table.name));
    const extras = db.query("SELECT type, tbl_name, sql FROM sqlite_master WHERE type IN ('index', 'trigger', 'view') AND sql IS NOT NULL ORDER BY rowid")
      .all() as Array<{ type: string; tbl_name: string; sql: string }>;
    for (const extra of extras) if (names.has(extra.tbl_name) || (extra.type === 'view' && !options.tables.length)) lines.push(`${extra.sql};`);
  }
  return `${lines.join('\n')}\n`;
}

function runImport(d: D1State, sql: string): Record<string, unknown> {
  const statements = splitStatements(sql);
  const before = d.db.serialize();
  const firstWriteAt = d.firstWriteAt;
  const started = performance.now();
  try {
    const results = runSql(d, sql, []);
    const sum = (key: string) => results.reduce((total, r) => total + (Number(r.meta[key]) || 0), 0);
    const last = results.at(-1)?.meta ?? {};
    return {
      success: true,
      type: 'import',
      status: 'complete',
      messages: [`Executed ${statements.length} queries`],
      result: {
        num_queries: statements.length,
        final_bookmark: bookmarkFor(d, Date.now()),
        meta: {
          served_by_region: 'WEUR',
          served_by_primary: true,
          changed_db: results.some((r) => r.meta.changed_db === true),
          changes: sum('changes'),
          rows_read: sum('rows_read'),
          rows_written: sum('rows_written'),
          last_row_id: Number(last.last_row_id) || 0,
          size_after: Number(last.size_after) || 0,
          duration: Math.round((performance.now() - started) * 1000) / 1000,
          timings: { sql_duration_ms: Math.round((performance.now() - started) * 1000) / 1000 },
        },
      },
    };
  } catch (err) {
    // An import is all or nothing.
    d.db.close();
    d.db = Database.deserialize(before);
    d.db.exec('PRAGMA foreign_keys = ON;');
    d.firstWriteAt = firstWriteAt;
    if (!(err instanceof FakeError)) throw err;
    return { success: false, type: 'import', status: 'error', error: err.message, messages: ['Import failed, no changes were made'] };
  }
}

function registerD1TransferRoutes(): void {
  const base = '/accounts/:accountId/d1/database/:databaseId';

  route('POST', `${base}/export`, (req) => {
    const d = databaseOf(req);
    if (req.body?.output_format !== 'polling') fail(400, 7400, "output_format must be 'polling'.");
    const bookmark = typeof req.body?.current_bookmark === 'string' ? (req.body.current_bookmark as string) : null;
    if (!bookmark) {
      const options = req.body?.dump_options ?? {};
      const at = bookmarkFor(d, Date.now());
      exportJobs.set(jobKey(d, at), {
        polls: 0,
        options: { noData: options.no_data === true, noSchema: options.no_schema === true, tables: Array.isArray(options.tables) ? options.tables.map(String) : [] },
        done: null,
      });
      return { success: true, type: 'export', at_bookmark: at, status: 'active', messages: ['Generating a SQL dump of your database'] };
    }
    const job = exportJobs.get(jobKey(d, bookmark));
    if (!job) fail(400, 7500, 'No export is running for this bookmark; it may have been cancelled because it was not polled.');
    if (job.done) return job.done;
    if (job.polls++ < POLLS_BEFORE_DONE) return { success: true, type: 'export', at_bookmark: bookmark, status: 'active', messages: ['Still exporting'] };
    const bytes = encoder.encode(dump(d.db, job.options));
    const filename = `${d.name}-${bookmark.slice(0, 17).replace('-', '')}.sql`;
    job.done = {
      success: true, type: 'export', at_bookmark: bookmark, status: 'complete', messages: [`Wrote ${bytes.byteLength} bytes`],
      result: { filename, signed_url: signedUrl(`export/${encodeURIComponent(filename)}`, { kind: 'download', bytes, expiresAt: Date.now() + SIGNED_URL_TTL_MS }) },
    };
    return job.done;
  });

  route('POST', `${base}/import`, (req) => {
    const d = databaseOf(req);
    const action = req.body?.action;
    if (action === 'init') {
      const etag = String(req.body?.etag ?? '');
      if (!/^[0-9a-f]{32}$/.test(etag)) fail(400, 7400, 'etag must be the MD5 hash of the file, as 32 hex characters.');
      const filename = `${d.uuid}-${etag}.sql`;
      if (uploads.has(`${d.uuid}/${filename}`)) return { success: true, type: 'import', filename };
      return {
        success: true, type: 'import', filename,
        upload_url: signedUrl('import', { kind: 'upload', uuid: d.uuid, filename, expiresAt: Date.now() + SIGNED_URL_TTL_MS }),
      };
    }
    if (action === 'ingest') {
      const etag = String(req.body?.etag ?? '');
      const filename = String(req.body?.filename ?? '');
      const file = uploads.get(`${d.uuid}/${filename}`);
      if (!file) fail(400, 7500, 'The file has not been uploaded yet.');
      if (md5(file) !== etag) fail(400, 7500, 'The uploaded file does not match its etag.');
      const at = bookmarkFor(d, Date.now());
      importJobs.set(jobKey(d, at), { polls: 0, sql: lenientUtf8.decode(file), done: null });
      return { success: true, type: 'import', at_bookmark: at, status: 'active', messages: [`Uploaded ${filename}`, 'Starting import'] };
    }
    if (action === 'poll') {
      const bookmark = String(req.body?.current_bookmark ?? '');
      const job = importJobs.get(jobKey(d, bookmark));
      if (!job) fail(400, 7500, 'No import is running for this bookmark.');
      if (job.done) return job.done;
      if (job.polls++ < POLLS_BEFORE_DONE) return { success: true, type: 'import', at_bookmark: bookmark, status: 'active', messages: ['Importing'] };
      job.done = { at_bookmark: bookmark, ...runImport(d, job.sql) };
      return job.done;
    }
    fail(400, 7400, "action must be 'init', 'ingest' or 'poll'.");
  });
}

/**
 * Answers the signed upload and download URLs of D1 transfers: a download streams the dump, an upload stores the
 * file and answers its MD5 as ETag, like R2. Installed with `setTransferFetch`.
 */
export async function demoTransferFetch(input: string, init?: RequestInit): Promise<Response> {
  const url = new URL(input);
  const token = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
  const entry = url.hostname === TRANSFER_HOST ? signed.get(token) : undefined;
  const method = (init?.method ?? 'GET').toUpperCase();
  if (!entry || entry.expiresAt < Date.now()) return new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 });
  if (entry.kind === 'download' && method === 'GET') {
    return new Response(entry.bytes as unknown as BodyInit, { headers: { 'Content-Type': 'application/sql', 'Content-Length': String(entry.bytes.byteLength) } });
  }
  if (entry.kind === 'upload' && method === 'PUT') {
    const bytes = new Uint8Array(await new Response(init?.body ?? null).arrayBuffer());
    uploads.set(`${entry.uuid}/${entry.filename}`, bytes);
    signed.delete(token);
    return new Response(null, { status: 200, headers: { ETag: `"${md5(bytes)}"` } });
  }
  return new Response('<Error><Code>MethodNotAllowed</Code></Error>', { status: 405 });
}

export function registerStorageTransferRoutes(): void {
  registerKvBulkRoutes();
  registerD1TransferRoutes();
}
