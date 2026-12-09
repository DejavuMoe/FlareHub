/**
 * KV, D1 and R2 (storage) operations for the Developer Platform pages.
 * Shared account plumbing (context, redaction, raw transport, audit) lives in ./dev-platform.
 */
import {
  assertCloudflareApiUrl,
  assertNotRedirect,
  buildAuthHeaders,
  CF_API_BASE,
  cfFetch,
  cfFetchAll,
  CloudflareApiError,
  rateLimitKeyFor,
  type CfApiMessage,
  type CfEnvelope,
  type CfResultInfo,
  type FetchLike,
} from '../cloudflare/client';
import { cfRateLimiter } from '../cloudflare/rate-limiter';
import { MAX_UPSTREAM_MESSAGE_LENGTH, sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { accountPath, cfRaw, readCapped, seg, str, type AccountContext } from './dev-platform';

// =======================================================================================
// Transport with extra headers / long timeouts
// =======================================================================================
//
// `cfFetch` / `cfRaw` send no custom headers and abort after 20 s. R2 needs the
// `cf-r2-jurisdiction` and `cf-r2-storage-class` headers, and object downloads/uploads need
// longer timeouts, so those calls go through this transport (same guarantees: rate limiting,
// strict API URL check, no redirects, sanitized errors). Calls without extra headers keep
// using `cfFetch` / `cfRaw`.

let storageFetch: FetchLike = (input, init) => fetch(input, init);

/** Overrides the transport of `storageRaw` (tests point it at the same fake as `setCloudflareFetch`). */
export function setStorageFetch(impl?: FetchLike): void {
  storageFetch = impl ?? ((input, init) => fetch(input, init));
}

interface StorageRequest {
  method: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: BodyInit;
  contentType?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

async function storageRaw(ctx: AccountContext, path: string, req: StorageRequest): Promise<Response> {
  const key = rateLimitKeyFor(ctx.auth);
  cfRateLimiter.consume(key, ctx.priority);
  const url = new URL(`${CF_API_BASE}${path}`);
  for (const [k, v] of Object.entries(req.query ?? {})) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  assertCloudflareApiUrl(url);

  const headers: Record<string, string> = { ...req.headers, ...buildAuthHeaders(ctx.auth) };
  if (req.contentType) headers['Content-Type'] = req.contentType;
  let res: Response;
  try {
    res = await storageFetch(url.toString(), {
      method: req.method,
      headers,
      body: req.body,
      signal: AbortSignal.timeout(req.timeoutMs ?? 20_000),
      redirect: 'manual',
    });
  } catch (err) {
    throw new CloudflareApiError(`Cloudflare request failed: ${sanitizeUpstreamMessage(err, [ctx.auth.secret])}`, 0);
  }
  assertNotRedirect(res);
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after'));
    cfRateLimiter.markBlocked(key, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined);
  }
  if (!res.ok) {
    const errors = await readErrors(res, ctx);
    throw new CloudflareApiError(describe(errors, res.status), res.status, errors);
  }
  return res;
}

async function readErrors(res: Response, ctx: AccountContext): Promise<CfApiMessage[]> {
  try {
    const body = (await res.json()) as { errors?: unknown };
    if (!Array.isArray(body?.errors)) return [];
    return body.errors.slice(0, 5).map((e: any) => ({
      code: typeof e?.code === 'number' ? e.code : 0,
      message: sanitizeUpstreamMessage(typeof e?.message === 'string' ? e.message : 'Unknown error', [ctx.auth.secret]),
    }));
  } catch {
    return [];
  }
}

function describe(errors: CfApiMessage[], status: number): string {
  const text = errors.length ? errors.map((e) => `${e.code}: ${e.message}`).join('; ') : `HTTP ${status}`;
  return text.slice(0, MAX_UPSTREAM_MESSAGE_LENGTH);
}

/** JSON-envelope call through `storageRaw`. */
async function storageJson<T>(
  ctx: AccountContext,
  path: string,
  req: Omit<StorageRequest, 'body' | 'contentType'> & { json?: unknown }
): Promise<CfEnvelope<T>> {
  const res = await storageRaw(ctx, path, {
    ...req,
    body: req.json === undefined ? undefined : JSON.stringify(req.json),
    contentType: req.json === undefined ? undefined : 'application/json',
  });
  let envelope: CfEnvelope<T> | null = null;
  try {
    envelope = (await res.json()) as CfEnvelope<T>;
  } catch {
    envelope = null;
  }
  if (!envelope || typeof envelope !== 'object') {
    throw new CloudflareApiError(`Cloudflare returned a non-JSON response (HTTP ${res.status})`, res.status);
  }
  if (envelope.success === false) {
    const errors = (Array.isArray(envelope.errors) ? envelope.errors : []).slice(0, 5).map((e: any) => ({
      code: typeof e?.code === 'number' ? e.code : 0,
      message: sanitizeUpstreamMessage(typeof e?.message === 'string' ? e.message : 'Unknown error', [ctx.auth.secret]),
    }));
    throw new CloudflareApiError(describe(errors, res.status), res.status, errors);
  }
  return {
    success: true,
    errors: [],
    messages: Array.isArray(envelope.messages) ? envelope.messages : [],
    result: envelope.result,
    result_info: envelope.result_info,
  };
}

/** Wraps a body stream so it errors once more than `limit` bytes have passed. */
function capStream(body: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > limit) {
          controller.error(new Error('Download exceeded the size limit'));
          return;
        }
        controller.enqueue(chunk);
      },
    })
  );
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

function isNotFound(err: unknown, hint: RegExp): boolean {
  return (
    err instanceof CloudflareApiError &&
    err.status === 404 &&
    (err.errors.length === 0 || err.errors.some((e) => hint.test(e.message)))
  );
}

/** Download headers: always an attachment, never sniffed, never cached (user content on our origin). */
export function attachmentHeaders(filename: string, size: number | null): Record<string, string> {
  const base = filename.split('/').filter(Boolean).pop() || 'download';
  const ascii = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_').slice(0, 150) || 'download';
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base).slice(0, 600)}`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  };
  if (size != null) headers['Content-Length'] = String(size);
  return headers;
}

// =======================================================================================
// KV
// =======================================================================================

/** KV value previews are capped so a large value cannot exhaust server memory. */
export const KV_PREVIEW_LIMIT_BYTES = 64 * 1024;
/** Largest value accepted for writes from the UI (Cloudflare's own limit is 25 MiB). */
export const KV_WRITE_LIMIT_BYTES = 1024 * 1024;
/** Cloudflare's KV value limit; downloads stream through the server up to this size. */
export const KV_DOWNLOAD_LIMIT_BYTES = 25 * 1024 * 1024;
/** Keys per bulk delete request from the UI (Cloudflare accepts up to 10,000). */
export const KV_BULK_DELETE_MAX = 1000;
export const KV_JURISDICTIONS = ['eu', 'fedramp', 'us'] as const;

function kvNamespacePath(ctx: AccountContext, namespaceId: string): string {
  return accountPath(ctx, `/storage/kv/namespaces/${seg('namespaceId', namespaceId)}`);
}

function normalizeNamespace(n: Record<string, unknown>) {
  const jurisdiction = str(n.jurisdiction);
  return {
    id: str(n.id) ?? '',
    title: str(n.title) ?? '',
    supportsUrlEncoding: typeof n.supports_url_encoding === 'boolean' ? n.supports_url_encoding : null,
    // Only present for namespaces restricted to a jurisdiction (keeps the classic shape otherwise).
    ...(jurisdiction ? { jurisdiction } : {}),
  };
}

export async function listKvNamespaces(ctx: AccountContext) {
  const items = await cfFetchAll<Record<string, unknown>>(ctx.auth, accountPath(ctx, '/storage/kv/namespaces'), {
    priority: ctx.priority,
    perPage: 100,
    maxPages: 50,
  });
  return { namespaces: items.map(normalizeNamespace) };
}

export async function createKvNamespace(ctx: AccountContext, input: { title: string; jurisdiction?: string }) {
  const res = await cfFetch<Record<string, unknown>>(ctx.auth, accountPath(ctx, '/storage/kv/namespaces'), {
    method: 'POST',
    body: { title: input.title, ...(input.jurisdiction ? { jurisdiction: input.jurisdiction } : {}) },
    priority: ctx.priority,
  });
  return { namespace: normalizeNamespace((res.result ?? {}) as Record<string, unknown>) };
}

export async function renameKvNamespace(ctx: AccountContext, namespaceId: string, title: string) {
  await cfFetch(ctx.auth, kvNamespacePath(ctx, namespaceId), { method: 'PUT', body: { title }, priority: ctx.priority });
  return { id: namespaceId, title };
}

export async function deleteKvNamespace(ctx: AccountContext, namespaceId: string) {
  await cfFetch(ctx.auth, kvNamespacePath(ctx, namespaceId), { method: 'DELETE', priority: ctx.priority });
  return { id: namespaceId, deleted: true as const };
}

export async function listKvKeys(
  ctx: AccountContext,
  namespaceId: string,
  opts: { prefix?: string; cursor?: string; limit?: number }
) {
  const res = await cfFetch<unknown[]>(ctx.auth, `${kvNamespacePath(ctx, namespaceId)}/keys`, {
    priority: ctx.priority,
    query: { prefix: opts.prefix || undefined, cursor: opts.cursor || undefined, limit: opts.limit },
  });
  const info = (res.result_info ?? {}) as CfResultInfo & { cursor?: string };
  return {
    keys: (Array.isArray(res.result) ? res.result : []).map((raw) => {
      const k = (raw ?? {}) as Record<string, unknown>;
      return {
        name: str(k.name) ?? '',
        expiration: typeof k.expiration === 'number' ? k.expiration : null,
        metadata: k.metadata ?? null,
      };
    }),
    cursor: info.cursor ? info.cursor : null,
  };
}

export async function bulkDeleteKvKeys(ctx: AccountContext, namespaceId: string, keys: string[]) {
  const res = await cfFetch<{ successful_key_count?: number; unsuccessful_keys?: unknown[] }>(
    ctx.auth,
    `${kvNamespacePath(ctx, namespaceId)}/bulk/delete`,
    { method: 'POST', body: keys, priority: ctx.priority }
  );
  const result = res.result ?? {};
  const unsuccessful = (Array.isArray(result.unsuccessful_keys) ? result.unsuccessful_keys : []).filter(
    (k): k is string => typeof k === 'string'
  );
  return {
    requested: keys.length,
    deleted: typeof result.successful_key_count === 'number' ? result.successful_key_count : keys.length - unsuccessful.length,
    unsuccessfulKeys: unsuccessful,
  };
}

function kvValuePath(ctx: AccountContext, namespaceId: string, key: string): string {
  return `${kvNamespacePath(ctx, namespaceId)}/values/${seg('key', key)}`;
}

export async function readKvValue(ctx: AccountContext, namespaceId: string, key: string) {
  let res: Response;
  try {
    res = await cfRaw(ctx, kvValuePath(ctx, namespaceId, key), { method: 'GET' });
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Key not found');
    throw err;
  }
  const lengthHeader = Number(res.headers.get('content-length'));
  const { bytes, truncated } = await readCapped(res, KV_PREVIEW_LIMIT_BYTES);
  let encoding: 'utf8' | 'base64' = 'utf8';
  let value: string;
  try {
    value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // A truncated multi-byte sequence at the cut is still text.
    if (truncated) {
      try {
        value = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, Math.max(0, bytes.length - 3)));
      } catch {
        encoding = 'base64';
        value = Buffer.from(bytes).toString('base64');
      }
    } else {
      encoding = 'base64';
      value = Buffer.from(bytes).toString('base64');
    }
  }
  return {
    key,
    encoding,
    value,
    truncated,
    previewBytes: bytes.byteLength,
    size: Number.isFinite(lengthHeader) && lengthHeader > 0 ? lengthHeader : truncated ? null : bytes.byteLength,
    previewLimitBytes: KV_PREVIEW_LIMIT_BYTES,
  };
}

/** Streams a full KV value (binary-safe) for download. */
export async function openKvValue(ctx: AccountContext, namespaceId: string, key: string) {
  let res: Response;
  try {
    res = await storageRaw(ctx, kvValuePath(ctx, namespaceId, key), { method: 'GET', timeoutMs: 120_000 });
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Key not found');
    throw err;
  }
  const length = Number(res.headers.get('content-length'));
  const size = Number.isFinite(length) && length >= 0 && res.headers.has('content-length') ? length : null;
  if (size != null && size > KV_DOWNLOAD_LIMIT_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw new ApiError(422, 'Value is larger than the download limit');
  }
  return { body: res.body ? capStream(res.body, KV_DOWNLOAD_LIMIT_BYTES) : null, size };
}

export async function writeKvValue(
  ctx: AccountContext,
  namespaceId: string,
  key: string,
  input: { value: string; expirationTtl?: number; expiration?: number; metadata?: Record<string, unknown> }
) {
  const path = kvValuePath(ctx, namespaceId, key);
  // `expiration_ttl` wins over `expiration` at Cloudflare; only one is ever sent.
  const query = input.expirationTtl ? { expiration_ttl: input.expirationTtl } : { expiration: input.expiration };
  if (input.metadata) {
    const form = new FormData();
    form.set('value', input.value);
    form.set('metadata', JSON.stringify(input.metadata));
    await cfRaw(ctx, path, { method: 'PUT', query, body: form });
  } else {
    await cfRaw(ctx, path, { method: 'PUT', query, body: input.value, contentType: 'text/plain; charset=utf-8' });
  }
  return { key, bytes: Buffer.byteLength(input.value, 'utf8') };
}

export async function deleteKvValue(ctx: AccountContext, namespaceId: string, key: string) {
  await cfFetch(ctx.auth, kvValuePath(ctx, namespaceId, key), { method: 'DELETE', priority: ctx.priority });
  return { key, deleted: true };
}

// =======================================================================================
// D1
// =======================================================================================

export const D1_LOCATION_HINTS = ['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc'] as const;
export const D1_JURISDICTIONS = ['eu', 'fedramp', 'us'] as const;

function d1Path(ctx: AccountContext, databaseId: string): string {
  return accountPath(ctx, `/d1/database/${seg('databaseId', databaseId)}`);
}

export async function listD1Databases(ctx: AccountContext) {
  const items = await cfFetchAll<Record<string, unknown>>(ctx.auth, accountPath(ctx, '/d1/database'), {
    priority: ctx.priority,
    perPage: 100,
    maxPages: 20,
  });
  return {
    databases: items.map((d) => {
      const jurisdiction = str(d.jurisdiction);
      return {
        uuid: str(d.uuid) ?? '',
        name: str(d.name) ?? '',
        version: str(d.version),
        createdAt: str(d.created_at),
        fileSize: typeof d.file_size === 'number' ? d.file_size : null,
        numTables: typeof d.num_tables === 'number' ? d.num_tables : null,
        ...(jurisdiction ? { jurisdiction } : {}),
      };
    }),
  };
}

function normalizeD1Detail(d: Record<string, any>) {
  return {
    uuid: str(d.uuid) ?? '',
    name: str(d.name) ?? '',
    version: str(d.version),
    createdAt: str(d.created_at),
    fileSize: num(d.file_size),
    numTables: num(d.num_tables),
    jurisdiction: str(d.jurisdiction),
    readReplicationMode: str(d.read_replication?.mode),
  };
}

export async function getD1Database(ctx: AccountContext, databaseId: string) {
  const res = await cfFetch<Record<string, unknown>>(ctx.auth, d1Path(ctx, databaseId), { priority: ctx.priority });
  return { database: normalizeD1Detail((res.result ?? {}) as Record<string, unknown>) };
}

export async function createD1Database(
  ctx: AccountContext,
  input: { name: string; primaryLocationHint?: string; jurisdiction?: string }
) {
  const body: Record<string, unknown> = { name: input.name };
  // A jurisdiction overrides the location hint at Cloudflare; only one is sent.
  if (input.jurisdiction) body.jurisdiction = input.jurisdiction;
  else if (input.primaryLocationHint) body.primary_location_hint = input.primaryLocationHint;
  const res = await cfFetch<Record<string, unknown>>(ctx.auth, accountPath(ctx, '/d1/database'), {
    method: 'POST',
    body,
    priority: ctx.priority,
  });
  return { database: normalizeD1Detail((res.result ?? {}) as Record<string, unknown>) };
}

export async function updateD1Database(ctx: AccountContext, databaseId: string, input: { readReplicationMode: 'auto' | 'disabled' }) {
  const res = await cfFetch<Record<string, unknown>>(ctx.auth, d1Path(ctx, databaseId), {
    method: 'PATCH',
    body: { read_replication: { mode: input.readReplicationMode } },
    priority: ctx.priority,
  });
  return { database: normalizeD1Detail((res.result ?? {}) as Record<string, unknown>) };
}

export async function deleteD1Database(ctx: AccountContext, databaseId: string) {
  await cfFetch(ctx.auth, d1Path(ctx, databaseId), { method: 'DELETE', priority: ctx.priority });
  return { uuid: databaseId, deleted: true as const };
}

export const D1_MAX_SQL_LENGTH = 10_000;
/** Statement text accepted by the write-capable console (D1's own statement limit is 100 KB). */
export const D1_EXECUTE_MAX_SQL_LENGTH = 100_000;
export const D1_MAX_ROWS = 1000;

const READ_ONLY_LEADS = new Set(['SELECT', 'PRAGMA', 'EXPLAIN', 'WITH']);
const MUTATING_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|ATTACH|DETACH|VACUUM|REINDEX|TRUNCATE|UPSERT|GRANT|REVOKE|ANALYZE)\b|\bREPLACE\s+INTO\b|\bON\s+CONFLICT\b/i;
/** PRAGMAs that only report information (no assignment form is ever accepted). */
const READ_ONLY_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'table_list',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'foreign_key_check',
  'integrity_check',
  'quick_check',
  'database_list',
  'collation_list',
  'function_list',
  'pragma_list',
  'compile_options',
  'user_version',
  'schema_version',
  'page_count',
  'page_size',
  'freelist_count',
]);

export class SqlGuardError extends ApiError {
  constructor(message: string) {
    super(400, message, { code: 'sql_not_read_only' });
  }
}

/**
 * Replaces string literals, quoted identifiers and comments with single spaces so the
 * remaining text can be inspected for statement separators and keywords. Throws on an
 * unterminated literal or comment.
 */
export function maskSqlLiterals(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end + 1;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end === -1) throw new SqlGuardError('Unterminated comment in SQL');
      i = end + 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      let j = i + 1;
      while (true) {
        if (j >= sql.length) throw new SqlGuardError('Unterminated quoted literal in SQL');
        if (sql[j] === close) {
          // Doubled quote is an escaped quote inside the literal (not for [identifiers]).
          if (close !== ']' && sql[j + 1] === close) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      // A space (never a word character) keeps keyword word boundaries intact, so
      // `REPLACE INTO"tbl"` still reads as `REPLACE INTO ` to the keyword guard.
      out += ' ';
      i = j + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Strict read-only guard for the D1 explorer: exactly one statement that starts with SELECT,
 * PRAGMA (information-only, no assignment), EXPLAIN or WITH, and no data/schema-changing
 * keyword anywhere outside string literals.
 */
export function assertReadOnlySql(sql: string): string {
  if (typeof sql !== 'string' || !sql.trim()) throw new SqlGuardError('SQL is required');
  if (sql.length > D1_MAX_SQL_LENGTH) throw new SqlGuardError(`SQL is longer than ${D1_MAX_SQL_LENGTH} characters`);
  const masked = maskSqlLiterals(sql).trim().replace(/;\s*$/, '').trim();
  if (!masked) throw new SqlGuardError('SQL is required');
  if (masked.includes(';')) throw new SqlGuardError('Only a single SQL statement is allowed');

  const lead = /^[A-Za-z]+/.exec(masked)?.[0]?.toUpperCase() ?? '';
  if (!READ_ONLY_LEADS.has(lead)) {
    throw new SqlGuardError('Only read-only statements (SELECT, PRAGMA, EXPLAIN, WITH) are allowed');
  }
  const mutating = MUTATING_KEYWORDS.exec(masked);
  if (mutating) throw new SqlGuardError(`Statement contains a data-modifying keyword (${mutating[0].toUpperCase()})`);

  if (lead === 'PRAGMA') {
    const m = /^PRAGMA\s+(?:[A-Za-z_][\w]*\s*\.\s*)?([A-Za-z_]\w*)\s*(\(\s*[^()=]*\))?$/i.exec(masked);
    if (!m || !READ_ONLY_PRAGMAS.has(m[1]!.toLowerCase())) {
      throw new SqlGuardError('Only information PRAGMAs without assignment are allowed');
    }
    const name = m[1]!.toLowerCase();
    if (m[2] && ['user_version', 'schema_version', 'page_size'].includes(name)) {
      throw new SqlGuardError(`PRAGMA ${name} may only be read`);
    }
  }
  return sql.trim().replace(/;\s*$/, '');
}

type D1Param = string | number | boolean | null;

interface D1QueryResult {
  results?: unknown[];
  success?: boolean;
  meta?: Record<string, unknown>;
}

interface D1RawResult {
  results?: { columns?: unknown[]; rows?: unknown[] };
  success?: boolean;
  meta?: Record<string, unknown>;
}

async function runD1(ctx: AccountContext, databaseId: string, sql: string, params: D1Param[] = []) {
  const res = await cfFetch<D1QueryResult[]>(ctx.auth, `${d1Path(ctx, databaseId)}/query`, {
    method: 'POST',
    body: params.length ? { sql, params } : { sql },
    priority: ctx.priority,
  });
  return Array.isArray(res.result) ? res.result : [];
}

/** `/raw` returns rows as arrays with an explicit column list (kept even for empty results). */
async function runD1Raw(ctx: AccountContext, databaseId: string, sql: string, params: D1Param[] = []) {
  const res = await cfFetch<D1RawResult[]>(ctx.auth, `${d1Path(ctx, databaseId)}/raw`, {
    method: 'POST',
    body: params.length ? { sql, params } : { sql },
    priority: ctx.priority,
  });
  return (Array.isArray(res.result) ? res.result : []).map((r) => {
    const columns = (Array.isArray(r?.results?.columns) ? r.results.columns : []).map((c) => String(c));
    const rows = (Array.isArray(r?.results?.rows) ? r.results.rows : []).map((row) => (Array.isArray(row) ? row : []));
    return { columns, rows, meta: normalizeD1Meta(r?.meta) };
  });
}

function normalizeD1Meta(raw: unknown) {
  const meta = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    duration: num(meta.duration),
    rowsRead: num(meta.rows_read),
    rowsWritten: num(meta.rows_written),
    changes: num(meta.changes),
    lastRowId: num(meta.last_row_id),
    changedDb: bool(meta.changed_db),
    sizeAfter: num(meta.size_after),
    servedByRegion: str(meta.served_by_region),
  };
}

/** Rows of a raw result as objects keyed by column name (for PRAGMA output). */
function rowObjects(result: { columns: string[]; rows: unknown[][] } | undefined): Array<Record<string, unknown>> {
  if (!result) return [];
  return result.rows.map((row) => Object.fromEntries(result.columns.map((c, i) => [c, row[i]])));
}

export const D1_TABLES_SQL =
  "SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name;";

export async function listD1Tables(ctx: AccountContext, databaseId: string) {
  const [first] = await runD1(ctx, databaseId, D1_TABLES_SQL);
  const rows = Array.isArray(first?.results) ? first!.results : [];
  return {
    tables: rows
      .map((raw) => {
        const r = (raw ?? {}) as Record<string, unknown>;
        return { name: str(r.name) ?? '', type: str(r.type) ?? 'table', sql: str(r.sql) };
      })
      .filter((t) => t.name && !t.name.startsWith('_cf_')),
  };
}

/** SQLite identifier quoting ("a""b"); safe for any name without NUL. */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function assertSqlName(kind: string, name: string | undefined): string {
  if (!name || name.length > 512 || /[\u0000-\u001f\u007f]/.test(name)) throw new ApiError(400, `Invalid ${kind} name`);
  return name;
}

/** Most tables counted in one request; more would make the compound SELECT too large. */
export const D1_ROW_COUNT_MAX_TABLES = 200;

/** Row count per table (one UNION ALL statement) and the region that served it. */
export async function countD1Rows(ctx: AccountContext, databaseId: string) {
  const { tables } = await listD1Tables(ctx, databaseId);
  const real = tables.filter((t) => t.type === 'table').slice(0, D1_ROW_COUNT_MAX_TABLES);
  if (!real.length) return { counts: {} as Record<string, number>, servedByRegion: null, truncated: false };
  const sql = real
    .map((t) => `SELECT ${quoteLiteral(t.name)} AS name, COUNT(*) AS n FROM ${quoteIdent(t.name)}`)
    .join(' UNION ALL ');
  const [first] = await runD1Raw(ctx, databaseId, sql);
  const counts: Record<string, number> = {};
  for (const row of rowObjects(first)) {
    if (typeof row.name === 'string' && typeof row.n === 'number') counts[row.name] = row.n;
  }
  return {
    counts,
    servedByRegion: first?.meta.servedByRegion ?? null,
    truncated: tables.filter((t) => t.type === 'table').length > real.length,
  };
}

export const D1_SCHEMA_MAX_INDEXES = 64;

/** Columns, indexes and foreign keys of one table or view (fixed PRAGMA batch, identifiers quoted). */
export async function describeD1Table(ctx: AccountContext, databaseId: string, table: string) {
  assertSqlName('table', table);
  const ident = quoteIdent(table);
  const results = await runD1Raw(
    ctx,
    databaseId,
    `SELECT type, sql FROM sqlite_master WHERE name = ${quoteLiteral(table)} AND type IN ('table','view'); ` +
      `PRAGMA table_info(${ident}); PRAGMA index_list(${ident}); PRAGMA foreign_key_list(${ident})`
  );
  const [master] = rowObjects(results[0]);
  if (!master) throw new ApiError(404, 'Table not found');
  const columns = rowObjects(results[1]).map((c) => ({
    cid: num(c.cid),
    name: String(c.name ?? ''),
    type: typeof c.type === 'string' ? c.type : '',
    notNull: c.notnull === 1 || c.notnull === true,
    defaultValue: c.dflt_value == null ? null : String(c.dflt_value),
    primaryKey: typeof c.pk === 'number' ? c.pk : 0,
  }));
  const indexList = rowObjects(results[2])
    .map((i) => ({
      name: String(i.name ?? ''),
      unique: i.unique === 1 || i.unique === true,
      origin: typeof i.origin === 'string' ? i.origin : null,
      partial: i.partial === 1 || i.partial === true,
    }))
    .filter((i) => i.name)
    .slice(0, D1_SCHEMA_MAX_INDEXES);
  const foreignKeys = rowObjects(results[3]).map((f) => ({
    id: num(f.id),
    seq: num(f.seq),
    table: String(f.table ?? ''),
    from: String(f.from ?? ''),
    to: f.to == null ? null : String(f.to),
    onUpdate: typeof f.on_update === 'string' ? f.on_update : null,
    onDelete: typeof f.on_delete === 'string' ? f.on_delete : null,
  }));

  let indexColumns: string[][] = [];
  if (indexList.length) {
    const infos = await runD1Raw(ctx, databaseId, indexList.map((i) => `PRAGMA index_info(${quoteIdent(i.name)})`).join('; '));
    indexColumns = indexList.map((_, n) =>
      rowObjects(infos[n])
        .sort((a, b) => Number(a.seqno ?? 0) - Number(b.seqno ?? 0))
        .map((c) => (c.name == null ? '(expression)' : String(c.name)))
    );
  }
  return {
    name: table,
    type: str(master.type) ?? 'table',
    sql: str(master.sql),
    columns,
    indexes: indexList.map((i, n) => ({ ...i, columns: indexColumns[n] ?? [] })),
    foreignKeys,
  };
}

export const D1_BROWSE_MAX_LIMIT = 500;

/** One page of a table's rows (`SELECT *` with quoted identifiers, LIMIT/OFFSET from validated integers). */
export async function browseD1Rows(
  ctx: AccountContext,
  databaseId: string,
  table: string,
  opts: { limit: number; offset: number; orderBy?: string; direction?: 'asc' | 'desc' }
) {
  assertSqlName('table', table);
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit)), D1_BROWSE_MAX_LIMIT);
  const offset = Math.max(0, Math.trunc(opts.offset));
  let sql = `SELECT * FROM ${quoteIdent(table)}`;
  if (opts.orderBy) {
    assertSqlName('column', opts.orderBy);
    sql += ` ORDER BY ${quoteIdent(opts.orderBy)} ${opts.direction === 'desc' ? 'DESC' : 'ASC'}`;
  }
  sql += ` LIMIT ${limit + 1} OFFSET ${offset}`;
  const [first] = await runD1Raw(ctx, databaseId, sql);
  const rows = first?.rows ?? [];
  return {
    table,
    columns: first?.columns ?? [],
    rows: rows.slice(0, limit),
    hasMore: rows.length > limit,
    limit,
    offset,
    meta: first?.meta ?? normalizeD1Meta(null),
  };
}

export async function queryD1ReadOnly(ctx: AccountContext, databaseId: string, sql: string, params: D1Param[] = []) {
  const statement = assertReadOnlySql(sql);
  const [first] = await runD1(ctx, databaseId, statement, params);
  const rows = Array.isArray(first?.results) ? first!.results : [];
  const meta = (first?.meta ?? {}) as Record<string, unknown>;
  const columns = rows.length && rows[0] && typeof rows[0] === 'object' ? Object.keys(rows[0] as object) : [];
  return {
    columns,
    rows: rows.slice(0, D1_MAX_ROWS),
    rowCount: rows.length,
    truncated: rows.length > D1_MAX_ROWS,
    meta: {
      duration: typeof meta.duration === 'number' ? meta.duration : null,
      rowsRead: typeof meta.rows_read === 'number' ? meta.rows_read : null,
      rowsWritten: typeof meta.rows_written === 'number' ? meta.rows_written : null,
    },
  };
}

/**
 * Write-capable console: runs any SQL (multiple statements run as one batch at D1) and returns
 * every statement's columns, rows (as arrays, capped) and meta. The caller enforces the
 * capability, the explicit `allowWrite` flag and the audit entry.
 */
export async function executeD1(ctx: AccountContext, databaseId: string, sql: string, params: D1Param[] = []) {
  if (!sql.trim()) throw new ApiError(400, 'SQL is required');
  const results = await runD1Raw(ctx, databaseId, sql, params);
  return {
    statements: results.map((r) => ({
      columns: r.columns,
      rows: r.rows.slice(0, D1_MAX_ROWS),
      rowCount: r.rows.length,
      truncated: r.rows.length > D1_MAX_ROWS,
      meta: r.meta,
    })),
  };
}

export async function getD1Bookmark(ctx: AccountContext, databaseId: string, timestamp?: string) {
  const res = await cfFetch<{ bookmark?: unknown }>(ctx.auth, `${d1Path(ctx, databaseId)}/time_travel/bookmark`, {
    priority: ctx.priority,
    query: { timestamp: timestamp || undefined },
  });
  return { bookmark: str(res.result?.bookmark), timestamp: timestamp ?? null };
}

export async function restoreD1(ctx: AccountContext, databaseId: string, target: { bookmark?: string; timestamp?: string }) {
  const res = await cfFetch<{ bookmark?: unknown; previous_bookmark?: unknown; message?: unknown }>(
    ctx.auth,
    `${d1Path(ctx, databaseId)}/time_travel/restore`,
    {
      method: 'POST',
      priority: ctx.priority,
      query: target.bookmark ? { bookmark: target.bookmark } : { timestamp: target.timestamp },
    }
  );
  return {
    bookmark: str(res.result?.bookmark),
    previousBookmark: str(res.result?.previous_bookmark),
    message: str(res.result?.message),
  };
}

// =======================================================================================
// R2
// =======================================================================================

export const R2_JURISDICTIONS = ['default', 'eu', 'us', 'fedramp', 'fedramp-high'] as const;
export type R2Jurisdiction = (typeof R2_JURISDICTIONS)[number];
export const R2_LOCATION_HINTS = ['apac', 'eeur', 'enam', 'weur', 'wnam', 'oc'] as const;
export const R2_STORAGE_CLASSES = ['Standard', 'InfrequentAccess'] as const;
export const R2_CORS_METHODS = ['GET', 'PUT', 'POST', 'DELETE', 'HEAD'] as const;
export const R2_NOTIFICATION_ACTIONS = [
  'PutObject',
  'CopyObject',
  'DeleteObject',
  'CompleteMultipartUpload',
  'LifecycleDeletion',
] as const;
/** Largest object accepted for uploads through FlareHub (JSON/base64 body). */
export const R2_UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024;
/** Largest object streamed through FlareHub for downloads. */
export const R2_DOWNLOAD_LIMIT_BYTES = 200 * 1024 * 1024;
export const R2_BULK_DELETE_MAX = 1000;

interface R2CallOptions {
  method?: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  headers?: Record<string, string>;
}

/** R2 JSON call: plain `cfFetch` unless a jurisdiction or storage-class header is needed. */
async function r2Json<T>(ctx: AccountContext, jurisdiction: R2Jurisdiction | undefined, path: string, opts: R2CallOptions = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  if (jurisdiction && jurisdiction !== 'default') headers['cf-r2-jurisdiction'] = jurisdiction;
  if (!Object.keys(headers).length) {
    return cfFetch<T>(ctx.auth, path, { method: opts.method, query: opts.query, body: opts.body, priority: ctx.priority });
  }
  return storageJson<T>(ctx, path, { method: opts.method ?? 'GET', query: opts.query, json: opts.body, headers });
}

function jurisdictionHeaders(jurisdiction: R2Jurisdiction | undefined): Record<string, string> {
  return jurisdiction && jurisdiction !== 'default' ? { 'cf-r2-jurisdiction': jurisdiction } : {};
}

function bucketPath(ctx: AccountContext, bucketName: string, sub = ''): string {
  return accountPath(ctx, `/r2/buckets/${seg('bucketName', bucketName)}${sub}`);
}

/** R2 object keys may be up to 1024 bytes (longer than the generic 512-character segment cap). */
function objectSeg(key: string | undefined): string {
  if (
    !key ||
    Buffer.byteLength(key, 'utf8') > 1024 ||
    /[\u0000-\u001f\u007f]/.test(key) ||
    /^\.{1,2}$/.test(key.trim())
  ) {
    throw new ApiError(400, "Invalid path parameter 'objectKey'");
  }
  return encodeURIComponent(key);
}

function normalizeBucket(raw: unknown) {
  const b = (raw ?? {}) as Record<string, unknown>;
  return {
    name: str(b.name) ?? '',
    creationDate: str(b.creation_date),
    location: str(b.location),
    storageClass: str(b.storage_class),
    jurisdiction: str(b.jurisdiction),
  };
}

export async function listR2Buckets(
  ctx: AccountContext,
  opts: { cursor?: string; nameContains?: string; perPage?: number; jurisdiction?: R2Jurisdiction }
) {
  const res = await r2Json<{ buckets?: unknown[] }>(ctx, opts.jurisdiction, accountPath(ctx, '/r2/buckets'), {
    query: { cursor: opts.cursor || undefined, name_contains: opts.nameContains || undefined, per_page: opts.perPage },
  });
  const info = (res.result_info ?? {}) as CfResultInfo & { cursor?: string };
  const buckets = (Array.isArray(res.result?.buckets) ? res.result.buckets : []).map(normalizeBucket);
  return { buckets, cursor: info.cursor ? info.cursor : null };
}

export async function getR2Bucket(ctx: AccountContext, bucketName: string, jurisdiction?: R2Jurisdiction) {
  const res = await r2Json<unknown>(ctx, jurisdiction, bucketPath(ctx, bucketName));
  return { bucket: normalizeBucket(res.result) };
}

export async function createR2Bucket(
  ctx: AccountContext,
  input: { name: string; locationHint?: string; storageClass?: string; jurisdiction?: R2Jurisdiction }
) {
  const body: Record<string, unknown> = { name: input.name };
  if (input.locationHint) body.locationHint = input.locationHint;
  if (input.storageClass) body.storageClass = input.storageClass;
  const res = await r2Json<unknown>(ctx, input.jurisdiction, accountPath(ctx, '/r2/buckets'), { method: 'POST', body });
  return { bucket: normalizeBucket(res.result) };
}

export async function updateR2BucketStorageClass(
  ctx: AccountContext,
  bucketName: string,
  jurisdiction: R2Jurisdiction | undefined,
  storageClass: string
) {
  const res = await r2Json<unknown>(ctx, jurisdiction, bucketPath(ctx, bucketName), {
    method: 'PATCH',
    headers: { 'cf-r2-storage-class': storageClass },
  });
  return { bucket: normalizeBucket(res.result) };
}

export async function deleteR2Bucket(ctx: AccountContext, bucketName: string, jurisdiction?: R2Jurisdiction) {
  await r2Json(ctx, jurisdiction, bucketPath(ctx, bucketName), { method: 'DELETE' });
  return { name: bucketName, deleted: true as const };
}

function normalizeObject(raw: unknown) {
  const o = (raw ?? {}) as Record<string, any>;
  const http = (o.http_metadata && typeof o.http_metadata === 'object' ? o.http_metadata : {}) as Record<string, unknown>;
  const custom = (o.custom_metadata && typeof o.custom_metadata === 'object' ? o.custom_metadata : {}) as Record<string, unknown>;
  return {
    key: str(o.key) ?? '',
    size: num(o.size),
    etag: str(o.etag),
    lastModified: str(o.last_modified),
    storageClass: str(o.storage_class),
    httpMetadata: {
      contentType: str(http.contentType),
      contentEncoding: str(http.contentEncoding),
      contentLanguage: str(http.contentLanguage),
      contentDisposition: str(http.contentDisposition),
      cacheControl: str(http.cacheControl),
      cacheExpiry: str(http.cacheExpiry),
    },
    customMetadata: Object.fromEntries(
      Object.entries(custom).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    ),
  };
}

export async function listR2Objects(
  ctx: AccountContext,
  bucketName: string,
  opts: { prefix?: string; delimiter?: string; cursor?: string; perPage?: number; jurisdiction?: R2Jurisdiction }
) {
  const res = await r2Json<unknown[]>(ctx, opts.jurisdiction, bucketPath(ctx, bucketName, '/objects'), {
    query: {
      prefix: opts.prefix || undefined,
      delimiter: opts.delimiter || undefined,
      cursor: opts.cursor || undefined,
      per_page: opts.perPage,
    },
  });
  const info = (res.result_info ?? {}) as { cursor?: string; delimited?: unknown[]; is_truncated?: boolean };
  return {
    objects: (Array.isArray(res.result) ? res.result : []).map(normalizeObject),
    prefixes: (Array.isArray(info.delimited) ? info.delimited : []).filter((p): p is string => typeof p === 'string'),
    cursor: info.cursor ? info.cursor : null,
    truncated: info.is_truncated === true || Boolean(info.cursor),
  };
}

/**
 * Deletes up to 1000 objects. Cloudflare answers HTTP 200 with `success: false` and one error per
 * failed key when some keys could not be deleted (the others are deleted).
 */
export async function deleteR2Objects(ctx: AccountContext, bucketName: string, jurisdiction: R2Jurisdiction | undefined, keys: string[]) {
  try {
    await r2Json(ctx, jurisdiction, bucketPath(ctx, bucketName, '/objects'), { method: 'DELETE', body: keys });
    return { requested: keys.length, deleted: keys.length, failed: 0, errors: [] as string[] };
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 200) {
      const failed = Math.min(keys.length, Math.max(1, err.errors.length));
      return { requested: keys.length, deleted: keys.length - failed, failed, errors: err.errors.map((e) => e.message) };
    }
    throw err;
  }
}

export async function deleteR2Object(ctx: AccountContext, bucketName: string, jurisdiction: R2Jurisdiction | undefined, key: string) {
  await r2Json(ctx, jurisdiction, bucketPath(ctx, bucketName, `/objects/${objectSeg(key)}`), { method: 'DELETE' });
  return { key, deleted: true as const };
}

/** Streams an object for download (attachment only; capped at R2_DOWNLOAD_LIMIT_BYTES). */
export async function openR2Object(ctx: AccountContext, bucketName: string, jurisdiction: R2Jurisdiction | undefined, key: string) {
  let res: Response;
  try {
    res = await storageRaw(ctx, bucketPath(ctx, bucketName, `/objects/${objectSeg(key)}`), {
      method: 'GET',
      headers: jurisdictionHeaders(jurisdiction),
      timeoutMs: 10 * 60_000,
    });
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Object not found');
    throw err;
  }
  const size = res.headers.has('content-length') ? Number(res.headers.get('content-length')) : null;
  if (size != null && Number.isFinite(size) && size > R2_DOWNLOAD_LIMIT_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw new ApiError(422, `Object is larger than the ${R2_DOWNLOAD_LIMIT_BYTES / 1024 / 1024} MiB download limit; use the S3 API or a Worker`);
  }
  return {
    body: res.body ? capStream(res.body, R2_DOWNLOAD_LIMIT_BYTES) : null,
    size: size != null && Number.isFinite(size) ? size : null,
  };
}

export async function putR2Object(
  ctx: AccountContext,
  bucketName: string,
  jurisdiction: R2Jurisdiction | undefined,
  key: string,
  input: { bytes: Uint8Array; contentType?: string; storageClass?: string }
) {
  if (input.bytes.byteLength > R2_UPLOAD_LIMIT_BYTES) throw new ApiError(422, 'File is larger than the upload limit');
  const headers = jurisdictionHeaders(jurisdiction);
  if (input.storageClass) headers['cf-r2-storage-class'] = input.storageClass;
  const res = await storageRaw(ctx, bucketPath(ctx, bucketName, `/objects/${objectSeg(key)}`), {
    method: 'PUT',
    headers,
    body: input.bytes.buffer.slice(input.bytes.byteOffset, input.bytes.byteOffset + input.bytes.byteLength) as ArrayBuffer,
    contentType: input.contentType || 'application/octet-stream',
    timeoutMs: 5 * 60_000,
  });
  let result: Record<string, unknown> = {};
  try {
    const envelope = (await res.json()) as { result?: unknown };
    if (envelope?.result && typeof envelope.result === 'object') result = envelope.result as Record<string, unknown>;
  } catch {
    // Upload succeeded (2xx) but the body was not JSON; report what was sent.
  }
  return {
    key: str(result.key) ?? key,
    size: num(result.size) ?? input.bytes.byteLength,
    etag: str(result.etag),
    storageClass: str(result.storage_class),
    uploaded: str(result.uploaded),
  };
}

// ---------------------------------------------------------------- R2 domains

function normalizeCustomDomain(raw: unknown) {
  const d = (raw ?? {}) as Record<string, any>;
  const ciphers = Array.isArray(d.ciphers) ? d.ciphers.filter((c: unknown): c is string => typeof c === 'string') : null;
  return {
    domain: str(d.domain) ?? '',
    enabled: typeof d.enabled === 'boolean' ? d.enabled : null,
    ownershipStatus: str(d.status?.ownership),
    sslStatus: str(d.status?.ssl),
    minTls: str(d.minTLS),
    zoneId: str(d.zoneId),
    zoneName: str(d.zoneName),
    ...(ciphers && ciphers.length ? { ciphers } : {}),
  };
}

export async function listR2CustomDomains(ctx: AccountContext, bucketName: string, jurisdiction?: R2Jurisdiction) {
  const res = await r2Json<{ domains?: unknown[] }>(ctx, jurisdiction, bucketPath(ctx, bucketName, '/domains/custom'));
  const domains = (Array.isArray(res.result?.domains) ? res.result.domains : []).map(normalizeCustomDomain);
  return { bucketName, domains };
}

export async function addR2CustomDomain(
  ctx: AccountContext,
  bucketName: string,
  jurisdiction: R2Jurisdiction | undefined,
  input: { domain: string; zoneId: string; enabled: boolean; minTls?: string }
) {
  const res = await r2Json<unknown>(ctx, jurisdiction, bucketPath(ctx, bucketName, '/domains/custom'), {
    method: 'POST',
    body: { domain: input.domain, zoneId: input.zoneId, enabled: input.enabled, ...(input.minTls ? { minTLS: input.minTls } : {}) },
  });
  return { domain: normalizeCustomDomain(res.result) };
}

export async function updateR2CustomDomain(
  ctx: AccountContext,
  bucketName: string,
  jurisdiction: R2Jurisdiction | undefined,
  domain: string,
  input: { enabled?: boolean; minTls?: string }
) {
  const body: Record<string, unknown> = {};
  if (input.enabled !== undefined) body.enabled = input.enabled;
  if (input.minTls) body.minTLS = input.minTls;
  const res = await r2Json<unknown>(ctx, jurisdiction, bucketPath(ctx, bucketName, `/domains/custom/${seg('domain', domain)}`), {
    method: 'PUT',
    body,
  });
  return { domain: normalizeCustomDomain({ domain, ...(res.result as object) }) };
}

export async function removeR2CustomDomain(ctx: AccountContext, bucketName: string, jurisdiction: R2Jurisdiction | undefined, domain: string) {
  await r2Json(ctx, jurisdiction, bucketPath(ctx, bucketName, `/domains/custom/${seg('domain', domain)}`), { method: 'DELETE' });
  return { domain, removed: true as const };
}

export async function getR2ManagedDomain(ctx: AccountContext, bucketName: string, jurisdiction?: R2Jurisdiction) {
  const res = await r2Json<{ domain?: unknown; enabled?: unknown; bucketId?: unknown }>(
    ctx,
    jurisdiction,
    bucketPath(ctx, bucketName, '/domains/managed')
  );
  return { domain: str(res.result?.domain), enabled: res.result?.enabled === true, bucketId: str(res.result?.bucketId) };
}

export async function setR2ManagedDomain(ctx: AccountContext, bucketName: string, jurisdiction: R2Jurisdiction | undefined, enabled: boolean) {
  const res = await r2Json<{ domain?: unknown; enabled?: unknown; bucketId?: unknown }>(
    ctx,
    jurisdiction,
    bucketPath(ctx, bucketName, '/domains/managed'),
    { method: 'PUT', body: { enabled } }
  );
  return { domain: str(res.result?.domain), enabled: res.result?.enabled === true, bucketId: str(res.result?.bucketId) };
}

// ---------------------------------------------------------------- R2 CORS / lifecycle / lock

export interface R2CorsRule {
  id?: string;
  allowed: { origins: string[]; methods: string[]; headers?: string[] };
  exposeHeaders?: string[];
  maxAgeSeconds?: number;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function normalizeCorsRule(raw: unknown): R2CorsRule {
  const r = (raw ?? {}) as Record<string, any>;
  const rule: R2CorsRule = {
    allowed: { origins: strings(r.allowed?.origins), methods: strings(r.allowed?.methods), headers: strings(r.allowed?.headers) },
    exposeHeaders: strings(r.exposeHeaders),
  };
  if (typeof r.id === 'string' && r.id) rule.id = r.id;
  if (typeof r.maxAgeSeconds === 'number') rule.maxAgeSeconds = r.maxAgeSeconds;
  return rule;
}

export async function getR2Cors(ctx: AccountContext, bucketName: string, jurisdiction?: R2Jurisdiction) {
  try {
    const res = await r2Json<{ rules?: unknown[] }>(ctx, jurisdiction, bucketPath(ctx, bucketName, '/cors'));
    return { rules: (Array.isArray(res.result?.rules) ? res.result.rules : []).map(normalizeCorsRule) };
  } catch (err) {
    // No policy configured answers 404 ("The CORS configuration does not exist").
    if (isNotFound(err, /cors/i)) return { rules: [] as R2CorsRule[] };
    throw err;
  }
}

/** Replaces the CORS policy; an empty rule list removes it. */
export async function setR2Cors(ctx: AccountContext, bucketName: string, jurisdiction: R2Jurisdiction | undefined, rules: R2CorsRule[]) {
  if (!rules.length) {
    try {
      await r2Json(ctx, jurisdiction, bucketPath(ctx, bucketName, '/cors'), { method: 'DELETE' });
    } catch (err) {
      if (!isNotFound(err, /cors/i)) throw err;
    }
    return { rules: [] as R2CorsRule[] };
  }
  await r2Json(ctx, jurisdiction, bucketPath(ctx, bucketName, '/cors'), { method: 'PUT', body: { rules } });
  return { rules };
}

export type R2AgeOrDate = { type: 'Age'; maxAge: number } | { type: 'Date'; date: string };

export interface R2LifecycleRule {
  id: string;
  enabled: boolean;
  conditions: { prefix: string };
  deleteObjectsTransition?: { condition: R2AgeOrDate };
  abortMultipartUploadsTransition?: { condition: { type: 'Age'; maxAge: number } };
  storageClassTransitions?: Array<{ condition: R2AgeOrDate; storageClass: 'InfrequentAccess' }>;
}

function ageOrDate(raw: unknown): R2AgeOrDate | null {
  const c = (raw ?? {}) as Record<string, unknown>;
  if (c.type === 'Age' && typeof c.maxAge === 'number') return { type: 'Age', maxAge: c.maxAge };
  if (c.type === 'Date' && typeof c.date === 'string') return { type: 'Date', date: c.date };
  return null;
}

function normalizeLifecycleRule(raw: unknown): R2LifecycleRule {
  const r = (raw ?? {}) as Record<string, any>;
  const rule: R2LifecycleRule = {
    id: str(r.id) ?? '',
    enabled: r.enabled === true,
    conditions: { prefix: str(r.conditions?.prefix) ?? '' },
  };
  const del = ageOrDate(r.deleteObjectsTransition?.condition);
  if (del) rule.deleteObjectsTransition = { condition: del };
  const abort = ageOrDate(r.abortMultipartUploadsTransition?.condition);
  if (abort?.type === 'Age') rule.abortMultipartUploadsTransition = { condition: abort };
  const transitions = (Array.isArray(r.storageClassTransitions) ? r.storageClassTransitions : [])
    .map((t: any) => ({ condition: ageOrDate(t?.condition), storageClass: t?.storageClass }))
    .filter((t: any): t is { condition: R2AgeOrDate; storageClass: 'InfrequentAccess' } => Boolean(t.condition) && t.storageClass === 'InfrequentAccess');
  if (transitions.length) rule.storageClassTransitions = transitions;
  return rule;
}

export async function getR2Lifecycle(ctx: AccountContext, bucketName: string, jurisdiction?: R2Jurisdiction) {
  try {
    const res = await r2Json<{ rules?: unknown[] }>(ctx, jurisdiction, bucketPath(ctx, bucketName, '/lifecycle'));
    return { rules: (Array.isArray(res.result?.rules) ? res.result.rules : []).map(normalizeLifecycleRule) };
  } catch (err) {
    if (isNotFound(err, /lifecycle/i)) return { rules: [] as R2LifecycleRule[] };
    throw err;
  }
}

export async function setR2Lifecycle(ctx: AccountContext, bucketName: string, jurisdiction: R2Jurisdiction | undefined, rules: R2LifecycleRule[]) {
  await r2Json(ctx, jurisdiction, bucketPath(ctx, bucketName, '/lifecycle'), { method: 'PUT', body: { rules } });
  return { rules };
}

export type R2LockCondition = { type: 'Age'; maxAgeSeconds: number } | { type: 'Date'; date: string } | { type: 'Indefinite' };

export interface R2LockRule {
  id: string;
  enabled: boolean;
  prefix?: string;
  condition: R2LockCondition;
}

function normalizeLockRule(raw: unknown): R2LockRule | null {
  const r = (raw ?? {}) as Record<string, any>;
  const c = (r.condition ?? {}) as Record<string, unknown>;
  let condition: R2LockCondition | null = null;
  if (c.type === 'Age' && typeof c.maxAgeSeconds === 'number') condition = { type: 'Age', maxAgeSeconds: c.maxAgeSeconds };
  else if (c.type === 'Date' && typeof c.date === 'string') condition = { type: 'Date', date: c.date };
  else if (c.type === 'Indefinite') condition = { type: 'Indefinite' };
  if (!condition) return null;
  return { id: str(r.id) ?? '', enabled: r.enabled === true, prefix: str(r.prefix) ?? '', condition };
}

export async function getR2Lock(ctx: AccountContext, bucketName: string, jurisdiction?: R2Jurisdiction) {
  try {
    const res = await r2Json<{ rules?: unknown[] }>(ctx, jurisdiction, bucketPath(ctx, bucketName, '/lock'));
    return {
      rules: (Array.isArray(res.result?.rules) ? res.result.rules : [])
        .map(normalizeLockRule)
        .filter((r): r is R2LockRule => r !== null),
    };
  } catch (err) {
    if (isNotFound(err, /lock/i)) return { rules: [] as R2LockRule[] };
    throw err;
  }
}

export async function setR2Lock(ctx: AccountContext, bucketName: string, jurisdiction: R2Jurisdiction | undefined, rules: R2LockRule[]) {
  await r2Json(ctx, jurisdiction, bucketPath(ctx, bucketName, '/lock'), { method: 'PUT', body: { rules } });
  return { rules };
}

// ---------------------------------------------------------------- R2 event notifications

function notificationPath(ctx: AccountContext, bucketName: string, sub = ''): string {
  return accountPath(ctx, `/event_notifications/r2/${seg('bucketName', bucketName)}/configuration${sub}`);
}

export async function getR2Notifications(ctx: AccountContext, bucketName: string, jurisdiction?: R2Jurisdiction) {
  try {
    const res = await r2Json<{ queues?: unknown[] }>(ctx, jurisdiction, notificationPath(ctx, bucketName));
    return {
      queues: (Array.isArray(res.result?.queues) ? res.result.queues : []).map((raw) => {
        const q = (raw ?? {}) as Record<string, any>;
        return {
          queueId: str(q.queueId) ?? '',
          queueName: str(q.queueName),
          rules: (Array.isArray(q.rules) ? q.rules : []).map((rule: any) => ({
            ruleId: str(rule?.ruleId),
            actions: strings(rule?.actions),
            prefix: str(rule?.prefix),
            suffix: str(rule?.suffix),
            description: str(rule?.description),
            createdAt: str(rule?.createdAt),
          })),
        };
      }),
    };
  } catch (err) {
    if (isNotFound(err, /notification|configuration/i)) return { queues: [] };
    throw err;
  }
}

export async function addR2NotificationRule(
  ctx: AccountContext,
  bucketName: string,
  jurisdiction: R2Jurisdiction | undefined,
  queueId: string,
  rule: { actions: string[]; prefix?: string; suffix?: string; description?: string }
) {
  const body = {
    rules: [
      {
        actions: rule.actions,
        ...(rule.prefix ? { prefix: rule.prefix } : {}),
        ...(rule.suffix ? { suffix: rule.suffix } : {}),
        ...(rule.description ? { description: rule.description } : {}),
      },
    ],
  };
  await r2Json(ctx, jurisdiction, notificationPath(ctx, bucketName, `/queues/${seg('queueId', queueId)}`), { method: 'PUT', body });
  return { queueId, added: true as const };
}

export async function deleteR2NotificationRules(
  ctx: AccountContext,
  bucketName: string,
  jurisdiction: R2Jurisdiction | undefined,
  queueId: string,
  ruleIds?: string[]
) {
  await r2Json(ctx, jurisdiction, notificationPath(ctx, bucketName, `/queues/${seg('queueId', queueId)}`), {
    method: 'DELETE',
    body: ruleIds?.length ? { ruleIds } : undefined,
  });
  return { queueId, deleted: true as const };
}

/** Queues of the account (event notification targets). */
export async function listQueues(ctx: AccountContext) {
  const items = await cfFetchAll<Record<string, unknown>>(ctx.auth, accountPath(ctx, '/queues'), {
    priority: ctx.priority,
    perPage: 100,
    maxPages: 10,
  });
  return {
    queues: items
      .map((q) => ({ id: str(q.queue_id) ?? '', name: str(q.queue_name) ?? '' }))
      .filter((q) => q.id),
  };
}
