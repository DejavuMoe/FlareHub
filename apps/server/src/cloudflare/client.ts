import type { CfAuthType } from '@flarehub/shared';
import { sha256Hex } from '../crypto/vault';
import {
  cfRateLimiter,
  rateLimitIdentityKey,
  RateLimitExceededError,
  type RequestPriority,
} from './rate-limiter';
import { MAX_UPSTREAM_MESSAGE_LENGTH, sanitizeUpstreamMessage } from './redact';

export const CF_API_BASE = (
  process.env.FLAREHUB_CF_API_BASE || 'https://api.cloudflare.com/client/v4'
).replace(/\/+$/, '');

const DEFAULT_TIMEOUT_MS = 20_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

let fetchImpl: FetchLike = (input, init) => fetch(input, init);

/** Overrides the HTTP transport used for Cloudflare calls (tests / offline mode). */
export function setCloudflareFetch(impl?: FetchLike): void {
  fetchImpl = impl ?? ((input, init) => fetch(input, init));
}

/** Decrypted credential material needed to call Cloudflare. */
export interface CfAuth {
  /** Stored credential id; rate-limit identity fallback. Absent for ad-hoc verification. */
  credentialId?: string;
  authType: CfAuthType;
  secret: string;
  accountId?: string | null;
  email?: string | null;
}

export interface CfApiMessage {
  code: number;
  message: string;
}

export interface CfResultInfo {
  page?: number;
  per_page?: number;
  total_pages?: number;
  count?: number;
  total_count?: number;
}

export interface CfEnvelope<T> {
  success: boolean;
  errors: CfApiMessage[];
  messages: CfApiMessage[];
  result: T;
  result_info?: CfResultInfo;
}

export class CloudflareApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errors: CfApiMessage[] = []
  ) {
    super(message);
    this.name = 'CloudflareApiError';
  }
}

export interface CfFetchOptions {
  method?: string;
  query?: Record<string, string | number | boolean | undefined | null>;
  body?: unknown;
  priority?: RequestPriority;
  timeoutMs?: number;
}

export function rateLimitKeyFor(auth: CfAuth): string {
  const key = rateLimitIdentityKey({
    credentialId: auth.credentialId,
    authType: auth.authType,
    email: auth.email,
    accountId: auth.accountId,
  });
  if (key) return key;
  return `adhoc:${sha256Hex(`${auth.authType}:${auth.email ?? ''}:${auth.secret}`).slice(0, 16)}`;
}

export function buildAuthHeaders(auth: CfAuth): Record<string, string> {
  if (auth.authType === 'global_key') {
    if (!auth.email) throw new Error('Global API Key requires the Cloudflare account email');
    return { 'X-Auth-Email': auth.email, 'X-Auth-Key': auth.secret };
  }
  return { Authorization: `Bearer ${auth.secret}` };
}

/**
 * Requests are sent with `redirect: 'manual'`; any 3xx (or an opaque redirect) is refused so
 * credentials are never replayed against another location.
 */
export function assertNotRedirect(res: Response): void {
  if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
    throw new CloudflareApiError(
      `Cloudflare answered with an unexpected redirect (HTTP ${res.status}); the request was not followed`,
      res.status || 302
    );
  }
}

/** The configured API base, parsed (defaults to https://api.cloudflare.com/client/v4). */
export const CF_API_BASE_URL = new URL(CF_API_BASE);
export const CF_API_ORIGIN = CF_API_BASE_URL.origin;
export const CF_API_PATH_PREFIX = `${CF_API_BASE_URL.pathname.replace(/\/+$/, '')}/`;

/**
 * Verifies that a fully built request URL still targets the Cloudflare API: same origin as
 * the API base (https://api.cloudflare.com by default) and a path under `/client/v4/`.
 */
export function assertCloudflareApiUrl(url: string | URL): URL {
  const u = typeof url === 'string' ? new URL(url) : url;
  if (u.origin !== CF_API_ORIGIN || !u.pathname.startsWith(CF_API_PATH_PREFIX) || u.username || u.password) {
    throw new CloudflareApiError(`Refusing to call a non-Cloudflare API URL (${u.origin}${u.pathname})`, 0);
  }
  return u;
}

function buildUrl(path: string, query?: CfFetchOptions['query']): string {
  const url = new URL(`${CF_API_BASE}${path.startsWith('/') ? path : `/${path}`}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  }
  return assertCloudflareApiUrl(url).toString();
}

/**
 * Keeps only the structured `{ code, message }` pairs of a Cloudflare error envelope, with
 * messages sanitized (secrets masked, length capped). Never keeps raw bodies or headers.
 */
function sanitizeErrors(raw: unknown, secrets: string[]): CfApiMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 5).map((e) => {
    const code = typeof e?.code === 'number' && Number.isFinite(e.code) ? e.code : 0;
    const message = typeof e?.message === 'string' ? sanitizeUpstreamMessage(e.message, secrets) : 'Unknown error';
    return { code, message };
  });
}

function describeErrors(errors: CfApiMessage[], fallback: string): string {
  const text = errors.length ? errors.map((e) => `${e.code}: ${e.message}`).join('; ') : fallback;
  return text.length > MAX_UPSTREAM_MESSAGE_LENGTH ? `${text.slice(0, MAX_UPSTREAM_MESSAGE_LENGTH - 1)}…` : text;
}

/**
 * Authenticated Cloudflare REST v4 call. Enforces the per-identity rate limiter, parses the
 * standard `{ success, errors, messages, result }` envelope and throws CloudflareApiError on
 * failure.
 */
export async function cfFetch<T = unknown>(
  auth: CfAuth,
  path: string,
  opts: CfFetchOptions = {}
): Promise<CfEnvelope<T>> {
  const key = rateLimitKeyFor(auth);
  cfRateLimiter.consume(key, opts.priority ?? 'interactive');

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...buildAuthHeaders(auth),
  };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }

  let res: Response;
  try {
    res = await fetchImpl(buildUrl(path, opts.query), {
      method: opts.method ?? 'GET',
      headers,
      body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      // Never follow redirects: a redirected request would forward Cloudflare credentials.
      redirect: 'manual',
    });
  } catch (err) {
    throw new CloudflareApiError(
      `Cloudflare request failed: ${sanitizeUpstreamMessage(err, [auth.secret])}`,
      0
    );
  }
  assertNotRedirect(res);

  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after'));
    cfRateLimiter.markBlocked(key, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined);
  }

  let envelope: CfEnvelope<T> | null = null;
  try {
    envelope = (await res.json()) as CfEnvelope<T>;
  } catch {
    envelope = null;
  }

  if (!envelope || typeof envelope !== 'object') {
    throw new CloudflareApiError(`Cloudflare returned a non-JSON response (HTTP ${res.status})`, res.status);
  }

  if (!res.ok || envelope.success === false) {
    const errors = sanitizeErrors(envelope.errors, [auth.secret]);
    throw new CloudflareApiError(describeErrors(errors, `HTTP ${res.status}`), res.status, errors);
  }
  const errors = sanitizeErrors(envelope.errors, [auth.secret]);

  return {
    success: true,
    errors,
    messages: Array.isArray(envelope.messages) ? envelope.messages : [],
    result: envelope.result,
    result_info: envelope.result_info,
  };
}

/** Fetches every page of a paginated list endpoint. */
export async function cfFetchAll<T>(
  auth: CfAuth,
  path: string,
  opts: CfFetchOptions & { perPage?: number; maxPages?: number } = {}
): Promise<T[]> {
  const perPage = opts.perPage ?? 50;
  const maxPages = opts.maxPages ?? 200;
  const all: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const res = await cfFetch<T[]>(auth, path, {
      ...opts,
      query: { ...opts.query, page, per_page: perPage },
    });
    const items = Array.isArray(res.result) ? res.result : [];
    all.push(...items);
    const totalPages = res.result_info?.total_pages;
    if (totalPages !== undefined ? page >= totalPages : items.length < perPage) break;
  }
  return all;
}

export interface VerifyResult {
  valid: boolean;
  authType?: CfAuthType;
  accountId?: string;
  /** Token status reported by Cloudflare (`active`, `disabled`, `expired`), or `active` for global keys. */
  status?: string;
  tokenId?: string;
  expiresOn?: string | null;
  email?: string;
  error?: string;
  httpStatus?: number;
}

interface TokenVerifyResult {
  id: string;
  status: string;
  expires_on?: string | null;
  not_before?: string | null;
}

const ACCOUNT_ID_HINT =
  'Could not discover the Cloudflare Account ID. Select Account API Token and paste the Account ID shown on the Cloudflare token creation screen.';

async function discoverAccountId(auth: CfAuth, perPage: number): Promise<string> {
  let accounts: CfEnvelope<{ id: string }[]>;
  try {
    accounts = await cfFetch(auth, '/accounts', { query: { per_page: perPage } });
  } catch (err) {
    if (!(err instanceof CloudflareApiError)) throw err;
    // The API can enforce the documented minimum page size of five.
    if (perPage === 1 && err.status === 400) return discoverAccountId(auth, 5);
    if (err.status === 403) throw new CloudflareApiError(`${ACCOUNT_ID_HINT} ${err.message}`, err.status, err.errors);
    throw err;
  }
  const accountId = Array.isArray(accounts.result)
    ? accounts.result.find((account) => typeof account?.id === 'string' && account.id.trim())?.id.trim()
    : undefined;
  if (!accountId) throw new CloudflareApiError(ACCOUNT_ID_HINT, 400);
  return accountId;
}

async function verifyAccountToken(auth: CfAuth, accountId: string): Promise<VerifyResult> {
  const authType = 'account_token';
  const res = await cfFetch<TokenVerifyResult>(
    { ...auth, authType, accountId },
    `/accounts/${encodeURIComponent(accountId)}/tokens/verify`
  );
  const verdict = tokenVerdict(res.result);
  return verdict.valid ? { ...verdict, authType, accountId } : verdict;
}

export async function verifyCredential(auth: CfAuth): Promise<VerifyResult> {
  try {
    switch (auth.authType) {
      case 'user_token': {
        try {
          const res = await cfFetch<TokenVerifyResult>(auth, '/user/tokens/verify');
          return tokenVerdict(res.result);
        } catch (err) {
          if (
            !(err instanceof CloudflareApiError) ||
            (err.status !== 401 && !err.errors.some(({ code }) => code === 1000 || code === 9109))
          ) {
            throw err;
          }
        }
        const accountId = await discoverAccountId(auth, 1);
        return await verifyAccountToken(auth, accountId);
      }
      case 'account_token': {
        const accountId = auth.accountId || (await discoverAccountId(auth, 5));
        return await verifyAccountToken(auth, accountId);
      }
      case 'global_key': {
        if (!auth.email) return { valid: false, error: 'Global API Key requires the Cloudflare account email' };
        const res = await cfFetch<{ id: string; email: string }>(auth, '/user');
        return { valid: true, status: 'active', email: res.result?.email, tokenId: res.result?.id };
      }
      default:
        return { valid: false, error: `Unsupported auth type: ${String(auth.authType)}` };
    }
  } catch (err) {
    if (err instanceof CloudflareApiError) {
      if (auth.authType === 'global_key' && err.errors.some(({ code }) => code === 6003)) {
        return {
          valid: false,
          error: 'Cloudflare 6003: For an API token, choose Account API Token or User API Token. Global API Key requires the key and its Cloudflare account email.',
          httpStatus: err.status,
        };
      }
      return { valid: false, error: sanitizeUpstreamMessage(err.message, [auth.secret]), httpStatus: err.status };
    }
    if (err instanceof RateLimitExceededError) {
      return { valid: false, error: err.message, httpStatus: 429 };
    }
    throw err;
  }
}

function tokenVerdict(result: TokenVerifyResult | undefined): VerifyResult {
  if (!result) return { valid: false, error: 'Empty verification result' };
  const valid = result.status === 'active';
  return {
    valid,
    status: result.status,
    tokenId: result.id,
    expiresOn: result.expires_on ?? null,
    error: valid ? undefined : `Token status is '${result.status}'`,
  };
}

export interface CfGraphqlOptions {
  priority?: RequestPriority;
  timeoutMs?: number;
}

/**
 * Cloudflare GraphQL Analytics API call (`POST /client/v4/graphql`). Counted against the same
 * per-identity rate-limit bucket as REST calls. GraphQL replies use `{ data, errors }` instead
 * of the REST envelope; any reported error raises CloudflareApiError.
 */
export async function cfGraphql<T = unknown>(
  auth: CfAuth,
  query: string,
  variables: Record<string, unknown> = {},
  opts: CfGraphqlOptions = {}
): Promise<T> {
  const key = rateLimitKeyFor(auth);
  cfRateLimiter.consume(key, opts.priority ?? 'interactive');

  let res: Response;
  try {
    res = await fetchImpl(assertCloudflareApiUrl(`${CF_API_BASE}/graphql`).toString(), {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...buildAuthHeaders(auth) },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      redirect: 'manual',
    });
  } catch (err) {
    throw new CloudflareApiError(`Cloudflare GraphQL request failed: ${sanitizeUpstreamMessage(err, [auth.secret])}`, 0);
  }
  assertNotRedirect(res);

  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after'));
    cfRateLimiter.markBlocked(key, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined);
  }

  type GraphqlPayload = { data?: T | null; errors?: Array<{ message?: unknown }> | null };
  let payload: GraphqlPayload | null = null;
  try {
    payload = (await res.json()) as GraphqlPayload;
  } catch {
    payload = null;
  }
  if (!payload || typeof payload !== 'object') {
    throw new CloudflareApiError(`Cloudflare GraphQL returned a non-JSON response (HTTP ${res.status})`, res.status);
  }
  const errors: CfApiMessage[] = Array.isArray(payload.errors)
    ? payload.errors.slice(0, 5).map((e) => ({
        code: 0,
        message: sanitizeUpstreamMessage(typeof e?.message === 'string' ? e.message : 'Unknown error', [auth.secret]),
      }))
    : [];
  if (!res.ok || errors.length || payload.data == null) {
    throw new CloudflareApiError(describeErrors(errors, `HTTP ${res.status}`), res.status || 400, errors);
  }
  return payload.data;
}
