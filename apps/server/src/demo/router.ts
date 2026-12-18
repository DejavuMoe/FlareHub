import { ACCOUNTS, type DemoAccount, type DemoZone } from './data';
import { sleep } from './util';

/**
 * Minimal router for the in-memory fake Cloudflare API. Product areas register handlers with
 * `route()`; `dispatch()` is installed as the transport of every Cloudflare client seam.
 *
 * Handlers receive a `FakeRequest` (credential already resolved to its demo account, path
 * parameters decoded, body pre-read) and return either a `Response` (use `ok()`, `page()`,
 * `raw()`) or any JSON value, which is wrapped in a successful Cloudflare envelope. Throw
 * `FakeError` (or call `fail()`) for a Cloudflare-style error envelope.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface CfMessage {
  code: number;
  message: string;
}

/** Raised by handlers to answer with a Cloudflare error envelope. */
export class FakeError extends Error {
  constructor(
    readonly status: number,
    readonly code: number,
    message: string,
    /** Skip the artificial latency for this answer. */
    readonly instant = false,
    /** The envelope's `messages`, for the few refusals that put their reason there. */
    readonly messages: Array<{ code: number; message: string }> = []
  ) {
    super(message);
    this.name = 'FakeError';
  }
}

export interface FakeRequest {
  method: string;
  /** Path below `/client/v4`, still percent-encoded (e.g. `/zones/<id>/dns_records`). */
  path: string;
  url: URL;
  query: URLSearchParams;
  headers: Headers;
  /** Decoded path parameters (`:name` segments and the `*rest` tail). */
  params: Record<string, string>;
  /** Demo account the request's credential belongs to. */
  account: DemoAccount;
  /** The API token the fake issued at runtime that authenticated the call; absent for the demo credentials. */
  token?: IssuedToken;
  /** Zone addressed by the `:zoneId` parameter (throws when the route has none). */
  zone: DemoZone;
  /** Parsed JSON body; `undefined` when the request has no body or it is not JSON. */
  body: any;
  /** Raw body decoded as UTF-8 text (empty string when absent). */
  text: string;
  /** Raw body bytes. */
  bytes: Uint8Array;
  /** Content type of the request body: media type lower-cased, parameters (multipart boundary) verbatim. `''` when absent. */
  contentType: string;
  /** Parses a multipart / urlencoded body (Worker uploads, KV writes with metadata …). */
  formData(): Promise<FormData>;
}

export type Handler = (req: FakeRequest) => unknown | Promise<unknown>;

interface Route {
  method: string;
  /** The pattern as registered, for the schema check. */
  pattern: string;
  segments: string[];
  literalCount: number;
  rest: string | null;
  handler: Handler;
}

const routes: Route[] = [];

/**
 * Registers a handler. `pattern` is a path below `/client/v4` made of literal segments,
 * `:param` segments and an optional final `*rest` segment that captures the remaining path
 * (slashes included). Among matching routes the one with the most literal segments wins, so
 * `/dns_records/export` beats `/dns_records/:recordId` regardless of registration order.
 * A `:zoneId` parameter must name a zone of the calling account and `:accountId` must be the
 * calling account itself; both are checked before the handler runs.
 */
export function route(method: string | string[], pattern: string, handler: Handler): void {
  const methods = Array.isArray(method) ? method : [method];
  const segments = pattern.split('/').filter(Boolean);
  let rest: string | null = null;
  const last = segments[segments.length - 1];
  if (last?.startsWith('*')) {
    rest = last.slice(1) || 'rest';
    segments.pop();
  }
  for (const m of methods) {
    routes.push({
      method: m.toUpperCase(),
      pattern,
      segments,
      literalCount: segments.filter((s) => !s.startsWith(':')).length,
      rest,
      handler,
    });
  }
}

/** Every registered route as `METHOD pattern`, for checking the fake against Cloudflare's API schema. */
export function registeredRoutes(): Array<{ method: string; pattern: string }> {
  return routes.map(({ method, pattern }) => ({ method, pattern }));
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function matchRoute(method: string, parts: string[]): { route: Route; params: Record<string, string> } | null {
  let best: { route: Route; params: Record<string, string> } | null = null;
  for (const r of routes) {
    if (r.method !== method && r.method !== '*') continue;
    if (r.rest ? parts.length <= r.segments.length : parts.length !== r.segments.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < r.segments.length; i++) {
      const pattern = r.segments[i] as string;
      const actual = parts[i] as string;
      if (pattern.startsWith(':')) params[pattern.slice(1)] = decode(actual);
      else if (pattern !== actual) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    if (r.rest) params[r.rest] = parts.slice(r.segments.length).map(decode).join('/');
    // More literal segments win; a fixed-length route beats a `*rest` route on a tie.
    const score = r.literalCount * 2 + (r.rest ? 0 : 1);
    const bestScore = best ? best.route.literalCount * 2 + (best.route.rest ? 0 : 1) : -1;
    if (score > bestScore) best = { route: r, params };
  }
  return best;
}

// ---------------------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------------------

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** Successful Cloudflare envelope. */
export function ok(
  result: unknown,
  extra: { result_info?: Record<string, unknown>; messages?: CfMessage[]; status?: number } = {}
): Response {
  const body: Record<string, unknown> = {
    success: true,
    errors: [],
    messages: extra.messages ?? [],
    result: result === undefined ? null : result,
  };
  if (extra.result_info) body.result_info = extra.result_info;
  return jsonResponse(body, extra.status ?? 200);
}

/** Cloudflare error envelope as a `Response` (handlers may also `throw new FakeError(...)`). */
export function errorResponse(status: number, code: number, message: string, messages: Array<{ code: number; message: string }> = []): Response {
  return jsonResponse({ success: false, errors: [{ code, message }], messages, result: null }, status);
}

/** Throws a Cloudflare-style error; never returns. */
export function fail(status: number, code: number, message: string): never {
  throw new FakeError(status, code, message);
}

/** Throws the generic "resource not found" error. */
export function notFound(what: string): never {
  throw new FakeError(404, 10007, `${what} not found`);
}

/** The deliberate upstream failure used by error-state fixtures (`flaky.example`). */
export function upstreamFailure(): never {
  throw new FakeError(500, 10000, 'Internal server error (simulated upstream failure in demo mode)', true);
}

/**
 * Page-number pagination (`page` / `per_page` query parameters) with the standard
 * `result_info` block. Pass the full, already filtered and sorted list.
 */
export function page<T>(items: T[], query: URLSearchParams, defaultPerPage = 20): Response {
  const perPage = Math.max(1, Number(query.get('per_page')) || defaultPerPage);
  const pageNo = Math.max(1, Number(query.get('page')) || 1);
  const slice = items.slice((pageNo - 1) * perPage, pageNo * perPage);
  return ok(slice, {
    result_info: {
      page: pageNo,
      per_page: perPage,
      count: slice.length,
      total_count: items.length,
      total_pages: Math.max(1, Math.ceil(items.length / perPage)),
    },
  });
}

/** Non-envelope response (KV values, script content, object downloads …). */
export function raw(body: BodyInit | null, contentType = 'application/octet-stream', headers: Record<string, string> = {}, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': contentType, ...headers } });
}

// ---------------------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------------------

export const stats = {
  /** Upstream calls answered since start. */
  calls: 0,
  /** `METHOD path` → hit count for calls no route handled. */
  unhandled: new Map<string, number>(),
  /** Handler crashes (bugs in the fake), newest last. */
  crashes: [] as string[],
};

const DEFAULT_LATENCY_MS = 120;
const configuredLatency = Number(process.env.FLAREHUB_DEMO_LATENCY_MS ?? DEFAULT_LATENCY_MS);
const latencyMs = Number.isFinite(configuredLatency) && configuredLatency > 0 ? configuredLatency : 0;
let latencyEnabled = true;

/** Turns the artificial upstream latency on or off (off while the demo data is seeded). */
export function setLatencyEnabled(enabled: boolean): void {
  latencyEnabled = enabled;
}

export function configuredLatencyMs(): number {
  return latencyMs;
}

function delay(): Promise<void> {
  return latencyEnabled && latencyMs > 0 ? sleep(latencyMs) : Promise.resolve();
}

const hooks: Array<() => void> = [];

let s3Handler: FetchLike | null = null;

/** Answers calls to R2's S3 endpoints (`*.r2.cloudflarestorage.com`), which have their own auth and XML bodies. */
export function setS3Handler(handler: FetchLike): void {
  s3Handler = handler;
}

/** Registers a callback that runs before every upstream call (e.g. limiter housekeeping). */
export function onUpstreamCall(hook: () => void): void {
  hooks.push(hook);
}

const writeHooks: Array<(req: FakeRequest, status: number) => void> = [];

/** Registers a callback that runs after every write a handler answered, with its HTTP status (the audit log). */
export function onFakeWrite(hook: (req: FakeRequest, status: number) => void): void {
  writeHooks.push(hook);
}

/** An API token issued through the fake token API (fake-api-tokens), as the verify endpoints report it. */
export interface IssuedToken {
  id: string;
  owner: 'account' | 'user';
  status: string;
  not_before: string | null;
  expires_on: string | null;
}

type BearerResolver = (bearer: string) => { account: DemoAccount; token: IssuedToken } | null;
const bearerResolvers: BearerResolver[] = [];

/** Lets bearer values issued at runtime authenticate, besides the demo credentials. */
export function resolveBearersWith(resolver: BearerResolver): void {
  bearerResolvers.push(resolver);
}

function callerForHeaders(headers: Headers): { account: DemoAccount; token?: IssuedToken } | null {
  const account = accountForHeaders(headers);
  if (account) return { account };
  const bearer = /^Bearer\s+(.+)$/i.exec(headers.get('authorization') ?? '')?.[1]?.trim();
  if (!bearer) return null;
  for (const resolve of bearerResolvers) {
    const caller = resolve(bearer);
    if (caller) return caller;
  }
  return null;
}

function accountForHeaders(headers: Headers): DemoAccount | null {
  const bearer = /^Bearer\s+(.+)$/i.exec(headers.get('authorization') ?? '')?.[1]?.trim();
  const key = headers.get('x-auth-key')?.trim();
  const email = headers.get('x-auth-email')?.trim().toLowerCase();
  for (const account of ACCOUNTS) {
    const cred = account.credential;
    if (cred.authType === 'global_key') {
      if (key && key === cred.secret && email === cred.email?.toLowerCase()) return account;
    } else if (bearer && bearer === cred.secret) {
      return account;
    }
  }
  return null;
}

async function readBody(init: RequestInit | undefined, url: string, method: string): Promise<{ bytes: Uint8Array; contentType: string }> {
  const headers = new Headers(init?.headers);
  if (init?.body === undefined || init.body === null || method === 'GET' || method === 'HEAD') {
    return { bytes: new Uint8Array(0), contentType: (headers.get('content-type') ?? '').toLowerCase() };
  }
  // A Request normalizes every BodyInit flavour and fills in the multipart boundary.
  const request = new Request(url, { method, headers, body: init.body });
  const bytes = new Uint8Array(await request.arrayBuffer());
  return { bytes, contentType: request.headers.get('content-type') ?? headers.get('content-type') ?? '' };
}

/**
 * The fake transport: resolves the credential, matches a route and runs its handler. Never
 * throws and never touches the network; unknown paths are logged as `[demo] unhandled ...`.
 */
export const dispatch: FetchLike = async (input, init) => {
  stats.calls++;
  for (const hook of hooks) hook();

  const url = new URL(input);
  if (s3Handler && url.hostname.endsWith('.r2.cloudflarestorage.com')) return s3Handler(input, init);
  const method = (init?.method ?? 'GET').toUpperCase();
  const path = url.pathname.replace(/^\/client\/v4/, '') || '/';
  const headers = new Headers(init?.headers);
  let handled: FakeRequest | undefined;

  try {
    const caller = callerForHeaders(headers);
    if (!caller) {
      // Same answers as Cloudflare: 1000 for a bad API token, 9103 for a bad key / email pair.
      return headers.has('x-auth-key')
        ? errorResponse(403, 9103, 'Unknown X-Auth-Key or X-Auth-Email')
        : errorResponse(401, 1000, 'Invalid API Token');
    }
    const { account, token } = caller;

    const parts = path.split('/').filter(Boolean);
    const match = matchRoute(method, parts);
    if (!match) {
      const key = `${method} ${path}`;
      stats.unhandled.set(key, (stats.unhandled.get(key) ?? 0) + 1);
      console.warn(`[demo] unhandled ${method} ${path}${url.search}`);
      return errorResponse(404, 7000, `No route for that URI (demo mode has no handler for ${method} ${path})`);
    }

    const { params } = match;
    if (params.accountId !== undefined && params.accountId !== account.id) {
      return errorResponse(403, 9109, 'Unauthorized to access requested resource');
    }
    let zone: DemoZone | undefined;
    if (params.zoneId !== undefined) {
      zone = account.zones.find((z) => z.id === params.zoneId);
      if (!zone) {
        return errorResponse(404, 7003, `Could not route to /zones/${params.zoneId}, perhaps your object identifier is invalid?`);
      }
    }

    const { bytes, contentType } = await readBody(init, url.toString(), method);
    const text = bytes.byteLength ? new TextDecoder().decode(bytes) : '';
    let body: unknown;
    if (text && !/^multipart\//i.test(contentType)) {
      try {
        body = JSON.parse(text);
      } catch {
        body = undefined;
      }
    }

    const req: FakeRequest = {
      method,
      path,
      url,
      query: url.searchParams,
      headers,
      params,
      account,
      token,
      get zone(): DemoZone {
        if (!zone) throw new Error(`Route ${method} ${path} has no :zoneId parameter`);
        return zone;
      },
      body,
      text,
      bytes,
      // Only the media type is case-insensitive: a multipart boundary must keep its case.
      contentType: contentType.replace(/^[^;]*/, (mediaType) => mediaType.toLowerCase()),
      formData: () => new Response(bytes as unknown as BodyInit, { headers: { 'Content-Type': contentType } }).formData(),
    };

    handled = req;
    const result = await match.route.handler(req);
    await delay();
    const response = result instanceof Response ? result : ok(result);
    if (method !== 'GET') for (const hook of writeHooks) hook(req, response.status);
    return response;
  } catch (err) {
    if (err instanceof FakeError) {
      // The deliberate failure fixture answers at once: FlareHub retries a failed settings list
      // setting by setting, and dozens of delayed errors would hide the error state for seconds.
      if (!err.instant) await delay();
      if (handled && method !== 'GET') for (const hook of writeHooks) hook(handled, err.status);
      return errorResponse(err.status, err.code, err.message, err.messages);
    }
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    stats.crashes.push(`${method} ${path}: ${message}`);
    console.error(`[demo] handler crashed for ${method} ${path}:`, err);
    return errorResponse(500, 10000, 'Demo fake crashed while handling the request (see the server log)');
  }
};
