import type { Context } from 'hono';
import type { Capability } from '@flarehub/shared';
import { recordAudit } from '../audit/logger';
import { hasCapability, type AuthPrincipal } from '../auth/rbac';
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
  type CfAuth,
  type CfResultInfo,
  type FetchLike,
} from '../cloudflare/client';
import { credentialToAuth, getCredentialRow } from '../cloudflare/credential-store';
import { cfRateLimiter, type RequestPriority } from '../cloudflare/rate-limiter';
import { MAX_UPSTREAM_MESSAGE_LENGTH, sanitizeUpstreamMessage } from '../cloudflare/redact';
import { sqlite } from '../db';
import { ApiError } from '../lib/errors';
import type { AppEnv } from '../lib/http';
import type { Actor } from './zone-context';

// =======================================================================================
// Account context (shared by the Developer Platform and Network services)
// =======================================================================================

/** Everything needed to call Cloudflare on behalf of one account. */
export interface AccountContext {
  cfAccountId: string;
  name: string;
  auth: CfAuth;
  priority: RequestPriority;
}

interface AccountDbRow {
  credential_id: string;
  cf_account_id: string;
  name: string;
  auth_type: string;
  account_id_hint: string | null;
}

/**
 * The cached account row to operate through: an active credential first, then the most
 * recently synced copy. Account-scoped tokens only ever act on their own account.
 */
function findAccount(cfAccountId: string): AccountDbRow | null {
  const rows = sqlite
    .query<AccountDbRow, [string]>(
      `SELECT a.credential_id, a.cf_account_id, a.name, c.auth_type, c.account_id_hint
         FROM cf_accounts a JOIN cf_credentials c ON c.id = a.credential_id
        WHERE a.cf_account_id = ?
        ORDER BY (c.status = 'active') DESC, a.synced_at DESC`
    )
    .all(cfAccountId);
  return rows.find((r) => r.auth_type !== 'account_token' || r.account_id_hint === cfAccountId) ?? null;
}

/**
 * Resolves a Cloudflare account for a principal and enforces a capability on it. Account-level
 * resources (Workers, KV, D1, R2, Tunnels …) need a global or account-scoped binding: a
 * zone-scoped binding never grants them. Unknown accounts and accounts the caller cannot read
 * both answer 404 so account ids of other tenants are not disclosed.
 */
export async function resolveAccountFor(
  principal: AuthPrincipal,
  cfAccountId: string,
  capability: Capability = 'asset:read',
  priority: RequestPriority = 'interactive'
): Promise<AccountContext> {
  assertPathSegment('accountId', cfAccountId);
  const account = findAccount(cfAccountId);
  if (!account || !hasCapability(principal, 'asset:read', { cfAccountId })) {
    throw new ApiError(404, 'Account not found or not accessible');
  }
  if (capability !== 'asset:read' && !hasCapability(principal, capability, { cfAccountId })) {
    throw new ApiError(403, `Forbidden: missing capability '${capability}' for account ${account.name}`);
  }
  const cred = await getCredentialRow(account.credential_id);
  if (!cred) throw new ApiError(404, `No credential available for account ${account.name}`);
  return { cfAccountId, name: account.name, auth: credentialToAuth(cred), priority };
}

/** Route helper: `:accountId` from the path, resolved for the session principal. */
export function accountFromRequest(c: Context<AppEnv>, capability: Capability = 'asset:read'): Promise<AccountContext> {
  const accountId = c.req.param('accountId');
  if (!accountId) throw new ApiError(400, 'Missing account id');
  return resolveAccountFor(c.get('principal'), accountId, capability);
}

/**
 * Validates a user-supplied path parameter that is substituted into a Cloudflare API path:
 * non-empty, bounded, no control characters and not a dot segment (which URL normalization
 * would collapse into a different path). Slashes are fine — the value is percent-encoded.
 */
export function assertPathSegment(name: string, value: string | undefined): string {
  if (
    !value ||
    value.length > 512 ||
    /[\u0000-\u001f\u007f]/.test(value) ||
    /^\.{1,2}$/.test(value.trim())
  ) {
    throw new ApiError(400, `Invalid path parameter '${name}'`);
  }
  return value;
}

/** Percent-encodes validated path segments. */
export function seg(name: string, value: string | undefined): string {
  return encodeURIComponent(assertPathSegment(name, value));
}

export function accountPath(ctx: AccountContext, sub: string): string {
  return `/accounts/${encodeURIComponent(ctx.cfAccountId)}${sub}`;
}

// =======================================================================================
// Redaction helpers
// =======================================================================================

const SENSITIVE_KEY = /secret|token|password|passwd|credential|private|key_base64|jwk|certificate_pem|api_key/i;

/** Recursively removes keys that look like secret material. */
export function stripSensitive(value: unknown, depth = 0): unknown {
  if (depth > 20) return null;
  if (Array.isArray(value)) return value.map((v) => stripSensitive(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(k)) continue;
      out[k] = stripSensitive(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** A Worker / Pages binding with secret values removed (names and types stay visible). */
export interface SafeBinding {
  name: string;
  type: string;
  redacted?: true;
  [k: string]: unknown;
}

function isSecretBindingType(type: string): boolean {
  return /secret/i.test(type);
}

/**
 * Normalizes a Worker binding: plain vars keep their value, secret bindings only expose their
 * name and type, and any secret-looking field of other binding types is dropped.
 */
export function redactBinding(raw: unknown): SafeBinding {
  const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const name = typeof b.name === 'string' ? b.name : '';
  const type = typeof b.type === 'string' ? b.type : 'unknown';
  if (isSecretBindingType(type)) return { name, type, redacted: true };
  const out: SafeBinding = { name, type };
  for (const [k, v] of Object.entries(b)) {
    if (k === 'name' || k === 'type' || SENSITIVE_KEY.test(k)) continue;
    out[k] = stripSensitive(v);
  }
  return out;
}

/** Pages env vars: `{ NAME: { type, value } }` → names/types with secret values withheld. */
function redactEnvVars(raw: unknown): Array<{ name: string; type: string; value?: string; redacted?: true }> {
  if (!raw || typeof raw !== 'object') return [];
  return Object.entries(raw as Record<string, unknown>).map(([name, v]) => {
    const entry = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
    const type = typeof entry.type === 'string' ? entry.type : 'plain_text';
    if (isSecretBindingType(type)) return { name, type, redacted: true as const };
    return { name, type, value: typeof entry.value === 'string' ? entry.value : undefined };
  });
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function pageInfo(info: CfResultInfo | undefined) {
  return info
    ? {
        page: info.page ?? null,
        perPage: info.per_page ?? null,
        totalPages: info.total_pages ?? null,
        count: info.count ?? null,
        totalCount: info.total_count ?? null,
      }
    : null;
}

// =======================================================================================
// Raw transport (KV values are not JSON envelopes)
// =======================================================================================

let rawFetch: FetchLike = (input, init) => fetch(input, init);

/**
 * Overrides the transport used for Cloudflare calls whose body is not a JSON envelope
 * (KV value reads/writes). Tests point it at the same fake as `setCloudflareFetch`.
 */
export function setDevPlatformFetch(impl?: FetchLike): void {
  rawFetch = impl ?? ((input, init) => fetch(input, init));
}

interface RawRequest {
  method: string;
  query?: Record<string, string | number | undefined>;
  body?: BodyInit;
  contentType?: string;
}

/**
 * Authenticated raw Cloudflare call with the same guarantees as `cfFetch`: rate limiting,
 * strict API URL check, no redirects and sanitized errors.
 */
async function cfRaw(ctx: AccountContext, path: string, req: RawRequest): Promise<Response> {
  const key = rateLimitKeyFor(ctx.auth);
  cfRateLimiter.consume(key, ctx.priority);
  const url = new URL(`${CF_API_BASE}${path}`);
  for (const [k, v] of Object.entries(req.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
  assertCloudflareApiUrl(url);

  const headers: Record<string, string> = { ...buildAuthHeaders(ctx.auth) };
  if (req.contentType) headers['Content-Type'] = req.contentType;
  let res: Response;
  try {
    res = await rawFetch(url.toString(), {
      method: req.method,
      headers,
      body: req.body,
      signal: AbortSignal.timeout(20_000),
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
    let errors: CfApiMessage[] = [];
    try {
      const body = (await res.json()) as { errors?: unknown };
      if (Array.isArray(body?.errors)) {
        errors = body.errors.slice(0, 5).map((e: any) => ({
          code: typeof e?.code === 'number' ? e.code : 0,
          message: sanitizeUpstreamMessage(typeof e?.message === 'string' ? e.message : 'Unknown error', [ctx.auth.secret]),
        }));
      }
    } catch {
      // non-JSON error body
    }
    const text = errors.length ? errors.map((e) => `${e.code}: ${e.message}`).join('; ') : `HTTP ${res.status}`;
    throw new CloudflareApiError(text.slice(0, MAX_UPSTREAM_MESSAGE_LENGTH), res.status, errors);
  }
  return res;
}

/** Reads at most `limit` bytes of a body; reports whether more bytes were available. */
async function readCapped(res: Response, limit: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes, truncated };
}

// =======================================================================================
// Audit helper
// =======================================================================================

/**
 * Runs a write and records one audit entry for it (ok or error). Cloudflare messages are
 * sanitized before they are persisted.
 */
export async function auditedWrite<T>(
  opts: { actor: Actor; action: string; targetScope: string; summary: string; secret: string },
  fn: () => Promise<T>
): Promise<T> {
  const started = Date.now();
  try {
    const result = await fn();
    await recordAudit({
      actorUserId: opts.actor.userId,
      action: opts.action,
      targetScope: opts.targetScope,
      summary: opts.summary,
      status: 'ok',
      durationMs: Date.now() - started,
      ip: opts.actor.ip ?? null,
    });
    return result;
  } catch (err) {
    await recordAudit({
      actorUserId: opts.actor.userId,
      action: opts.action,
      targetScope: opts.targetScope,
      summary: `${opts.summary} failed: ${sanitizeUpstreamMessage(err, [opts.secret])}`,
      status: 'error',
      cfStatusCode: err instanceof CloudflareApiError ? err.status : null,
      durationMs: Date.now() - started,
      ip: opts.actor.ip ?? null,
    });
    throw err;
  }
}

// =======================================================================================
// Workers
// =======================================================================================

export async function listWorkers(ctx: AccountContext) {
  const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, '/workers/scripts'), { priority: ctx.priority });
  const scripts = (Array.isArray(res.result) ? res.result : []).map((raw) => {
    const s = (raw ?? {}) as Record<string, unknown>;
    return {
      id: str(s.id) ?? '',
      etag: str(s.etag),
      createdOn: str(s.created_on),
      modifiedOn: str(s.modified_on),
      usageModel: str(s.usage_model),
      handlers: Array.isArray(s.handlers) ? s.handlers.filter((h) => typeof h === 'string') : [],
      compatibilityDate: str(s.compatibility_date),
      compatibilityFlags: Array.isArray(s.compatibility_flags) ? s.compatibility_flags : [],
      logpush: typeof s.logpush === 'boolean' ? s.logpush : null,
      placementMode: str(s.placement_mode) ?? str((s.placement as Record<string, unknown> | undefined)?.mode),
      hasAssets: typeof s.has_assets === 'boolean' ? s.has_assets : null,
    };
  });
  return { scripts };
}

export async function getWorkerSettings(ctx: AccountContext, scriptName: string) {
  const res = await cfFetch<Record<string, unknown>>(
    ctx.auth,
    accountPath(ctx, `/workers/scripts/${seg('scriptName', scriptName)}/settings`),
    { priority: ctx.priority }
  );
  const s = res.result ?? {};
  const bindings = (Array.isArray(s.bindings) ? s.bindings : []).map(redactBinding);
  return {
    scriptName,
    bindings,
    vars: bindings
      .filter((b) => b.type === 'plain_text' || b.type === 'json')
      .map((b) => ({ name: b.name, type: b.type, value: b.type === 'json' ? b.json : b.text })),
    secrets: bindings.filter((b) => b.redacted).map((b) => ({ name: b.name, type: b.type })),
    compatibilityDate: str(s.compatibility_date),
    compatibilityFlags: Array.isArray(s.compatibility_flags) ? s.compatibility_flags : [],
    usageModel: str(s.usage_model),
    logpush: typeof s.logpush === 'boolean' ? s.logpush : null,
    placement: stripSensitive(s.placement ?? null),
    tailConsumers: stripSensitive(s.tail_consumers ?? []),
    observability: stripSensitive(s.observability ?? null),
    limits: stripSensitive(s.limits ?? null),
  };
}

export async function listWorkerRoutes(auth: CfAuth, cfZoneId: string) {
  const res = await cfFetch<unknown[]>(auth, `/zones/${encodeURIComponent(cfZoneId)}/workers/routes`);
  const routes = (Array.isArray(res.result) ? res.result : []).map((raw) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    return { id: str(r.id) ?? '', pattern: str(r.pattern) ?? '', script: str(r.script) };
  });
  return { routes };
}

// =======================================================================================
// Pages
// =======================================================================================

export async function listPagesProjects(ctx: AccountContext, page: number, perPage: number) {
  const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, '/pages/projects'), {
    priority: ctx.priority,
    query: { page, per_page: perPage },
  });
  const projects = (Array.isArray(res.result) ? res.result : []).map((raw) => {
    const p = (raw ?? {}) as Record<string, any>;
    const source = p.source && typeof p.source === 'object' ? p.source : null;
    const configs = p.deployment_configs ?? {};
    return {
      id: str(p.id) ?? '',
      name: str(p.name) ?? '',
      subdomain: str(p.subdomain),
      domains: Array.isArray(p.domains) ? p.domains.filter((d: unknown) => typeof d === 'string') : [],
      productionBranch: str(p.production_branch),
      createdOn: str(p.created_on),
      source: source
        ? {
            type: str(source.type),
            owner: str(source.config?.owner),
            repoName: str(source.config?.repo_name),
            productionBranch: str(source.config?.production_branch),
          }
        : null,
      latestDeployment: p.latest_deployment ? summarizeDeployment(p.latest_deployment) : null,
      envVars: {
        production: redactEnvVars(configs.production?.env_vars),
        preview: redactEnvVars(configs.preview?.env_vars),
      },
    };
  });
  return { projects, resultInfo: pageInfo(res.result_info) };
}

function summarizeDeployment(raw: unknown) {
  const d = (raw ?? {}) as Record<string, any>;
  const trigger = d.deployment_trigger ?? {};
  return {
    id: str(d.id) ?? '',
    shortId: str(d.short_id),
    environment: str(d.environment),
    url: str(d.url),
    createdOn: str(d.created_on),
    modifiedOn: str(d.modified_on),
    aliases: Array.isArray(d.aliases) ? d.aliases.filter((a: unknown) => typeof a === 'string') : [],
    isSkipped: typeof d.is_skipped === 'boolean' ? d.is_skipped : null,
    latestStage: d.latest_stage
      ? { name: str(d.latest_stage.name), status: str(d.latest_stage.status), endedOn: str(d.latest_stage.ended_on) }
      : null,
    trigger: {
      type: str(trigger.type),
      branch: str(trigger.metadata?.branch),
      commitHash: str(trigger.metadata?.commit_hash),
      commitMessage: str(trigger.metadata?.commit_message),
    },
  };
}

export async function listPagesDeployments(ctx: AccountContext, projectName: string, page: number, perPage: number) {
  const res = await cfFetch<unknown[]>(
    ctx.auth,
    accountPath(ctx, `/pages/projects/${seg('projectName', projectName)}/deployments`),
    { priority: ctx.priority, query: { page, per_page: perPage } }
  );
  return {
    projectName,
    deployments: (Array.isArray(res.result) ? res.result : []).map(summarizeDeployment),
    resultInfo: pageInfo(res.result_info),
  };
}

// =======================================================================================
// KV
// =======================================================================================

/** KV value previews are capped so a large value cannot exhaust server memory. */
export const KV_PREVIEW_LIMIT_BYTES = 64 * 1024;
/** Largest value accepted for writes from the UI (Cloudflare's own limit is 25 MiB). */
export const KV_WRITE_LIMIT_BYTES = 1024 * 1024;

export async function listKvNamespaces(ctx: AccountContext) {
  const items = await cfFetchAll<Record<string, unknown>>(ctx.auth, accountPath(ctx, '/storage/kv/namespaces'), {
    priority: ctx.priority,
    perPage: 100,
    maxPages: 50,
  });
  return {
    namespaces: items.map((n) => ({
      id: str(n.id) ?? '',
      title: str(n.title) ?? '',
      supportsUrlEncoding: typeof n.supports_url_encoding === 'boolean' ? n.supports_url_encoding : null,
    })),
  };
}

export async function listKvKeys(
  ctx: AccountContext,
  namespaceId: string,
  opts: { prefix?: string; cursor?: string; limit?: number }
) {
  const res = await cfFetch<unknown[]>(
    ctx.auth,
    accountPath(ctx, `/storage/kv/namespaces/${seg('namespaceId', namespaceId)}/keys`),
    {
      priority: ctx.priority,
      query: { prefix: opts.prefix || undefined, cursor: opts.cursor || undefined, limit: opts.limit },
    }
  );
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

function kvValuePath(ctx: AccountContext, namespaceId: string, key: string): string {
  return accountPath(ctx, `/storage/kv/namespaces/${seg('namespaceId', namespaceId)}/values/${seg('key', key)}`);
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

export async function writeKvValue(
  ctx: AccountContext,
  namespaceId: string,
  key: string,
  input: { value: string; expirationTtl?: number; metadata?: Record<string, unknown> }
) {
  const path = kvValuePath(ctx, namespaceId, key);
  const query = { expiration_ttl: input.expirationTtl };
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

export async function listD1Databases(ctx: AccountContext) {
  const items = await cfFetchAll<Record<string, unknown>>(ctx.auth, accountPath(ctx, '/d1/database'), {
    priority: ctx.priority,
    perPage: 100,
    maxPages: 20,
  });
  return {
    databases: items.map((d) => ({
      uuid: str(d.uuid) ?? '',
      name: str(d.name) ?? '',
      version: str(d.version),
      createdAt: str(d.created_at),
      fileSize: typeof d.file_size === 'number' ? d.file_size : null,
      numTables: typeof d.num_tables === 'number' ? d.num_tables : null,
    })),
  };
}

export const D1_MAX_SQL_LENGTH = 10_000;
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

async function runD1(ctx: AccountContext, databaseId: string, sql: string, params: D1Param[] = []) {
  const res = await cfFetch<D1QueryResult[]>(
    ctx.auth,
    accountPath(ctx, `/d1/database/${seg('databaseId', databaseId)}/query`),
    { method: 'POST', body: params.length ? { sql, params } : { sql }, priority: ctx.priority }
  );
  return Array.isArray(res.result) ? res.result : [];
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

// =======================================================================================
// R2
// =======================================================================================

export async function listR2Buckets(ctx: AccountContext, opts: { cursor?: string; nameContains?: string; perPage?: number }) {
  const res = await cfFetch<{ buckets?: unknown[] }>(ctx.auth, accountPath(ctx, '/r2/buckets'), {
    priority: ctx.priority,
    query: { cursor: opts.cursor || undefined, name_contains: opts.nameContains || undefined, per_page: opts.perPage },
  });
  const info = (res.result_info ?? {}) as CfResultInfo & { cursor?: string };
  const buckets = (Array.isArray(res.result?.buckets) ? res.result.buckets : []).map((raw) => {
    const b = (raw ?? {}) as Record<string, unknown>;
    return {
      name: str(b.name) ?? '',
      creationDate: str(b.creation_date),
      location: str(b.location),
      storageClass: str(b.storage_class),
      jurisdiction: str(b.jurisdiction),
    };
  });
  return { buckets, cursor: info.cursor ? info.cursor : null };
}

export async function listR2CustomDomains(ctx: AccountContext, bucketName: string) {
  const res = await cfFetch<{ domains?: unknown[] }>(
    ctx.auth,
    accountPath(ctx, `/r2/buckets/${seg('bucketName', bucketName)}/domains/custom`),
    { priority: ctx.priority }
  );
  const domains = (Array.isArray(res.result?.domains) ? res.result.domains : []).map((raw) => {
    const d = (raw ?? {}) as Record<string, any>;
    return {
      domain: str(d.domain) ?? '',
      enabled: typeof d.enabled === 'boolean' ? d.enabled : null,
      ownershipStatus: str(d.status?.ownership),
      sslStatus: str(d.status?.ssl),
      minTls: str(d.minTLS),
      zoneId: str(d.zoneId),
      zoneName: str(d.zoneName),
    };
  });
  return { bucketName, domains };
}
