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
export function redactEnvVars(raw: unknown): Array<{ name: string; type: string; value?: string; redacted?: true }> {
  if (!raw || typeof raw !== 'object') return [];
  return Object.entries(raw as Record<string, unknown>).map(([name, v]) => {
    const entry = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
    const type = typeof entry.type === 'string' ? entry.type : 'plain_text';
    if (isSecretBindingType(type)) return { name, type, redacted: true as const };
    return { name, type, value: typeof entry.value === 'string' ? entry.value : undefined };
  });
}

export function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

export function pageInfo(info: CfResultInfo | undefined) {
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

export interface RawRequest {
  method: string;
  query?: Record<string, string | number | undefined>;
  body?: BodyInit;
  contentType?: string;
}

/**
 * Authenticated raw Cloudflare call with the same guarantees as `cfFetch`: rate limiting,
 * strict API URL check, no redirects and sanitized errors.
 */
export async function cfRaw(ctx: AccountContext, path: string, req: RawRequest): Promise<Response> {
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
export async function readCapped(res: Response, limit: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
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

// Workers / Pages live in ./compute, KV / D1 / R2 in ./storage.
