/**
 * Shared plumbing of the demo verification script (`verify.ts`): a cookie-keeping HTTP client
 * for a running demo server and a failure collector. Each product area contributes one
 * `verify-*.ts` module that receives a `VerifyContext`.
 */

export interface VerifyAccount {
  cfAccountId: string;
  name: string;
  [k: string]: unknown;
}

export interface VerifyZone {
  cfZoneId: string;
  cfAccountId: string;
  name: string;
  status: string;
  paused: boolean;
  [k: string]: unknown;
}

export interface VerifyResponse {
  status: number;
  /** Parsed JSON when the body is JSON, the raw text otherwise. */
  body: any;
  headers: Headers;
}

export interface RequestOptions {
  /** Accepted status code(s). Default: any 2xx. */
  expect?: number | number[];
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** Send this body as-is (string / bytes / FormData) instead of JSON-encoding `body`. */
  rawBody?: BodyInit;
}

export interface Failure {
  area: string;
  request: string;
  status: number | string;
  detail: string;
}

export interface VerifyContext {
  baseUrl: string;
  accounts: VerifyAccount[];
  zones: VerifyZone[];
  /** Account by display name (e.g. `Northwind Trading`); throws when missing. */
  account(name: string): VerifyAccount;
  /** Zone by name (e.g. `northwind.example`); throws when missing. */
  zone(name: string): VerifyZone;
  /** GET that must answer 2xx (or `opts.expect`); a mismatch is recorded as a failure. Returns the parsed body. */
  get(path: string, opts?: RequestOptions): Promise<any>;
  /** Write request (JSON body) that must answer 2xx (or `opts.expect`). Returns the parsed body. */
  send(method: string, path: string, body?: unknown, opts?: RequestOptions): Promise<any>;
  /** The session cookies as a `Cookie` header, for requests the helpers cannot make (an event stream). */
  cookie(): string;
  /** Plain request: nothing is recorded, the caller inspects the response. */
  request(method: string, path: string, body?: unknown, opts?: RequestOptions): Promise<VerifyResponse>;
  /** Records a failure unless `condition` is truthy. */
  check(condition: unknown, label: string, detail?: string): void;
  /** Runs `fn` with failures attributed to `area`; a thrown error becomes a failure instead of aborting the run. */
  section(area: string, fn: () => Promise<void>): Promise<void>;
  failures: Failure[];
  /** Number of requests / checks that passed. */
  passed: number;
}

export function createVerifyContext(baseUrl: string): VerifyContext {
  const cookies = new Map<string, string>();
  let area = 'general';

  async function request(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<VerifyResponse> {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (cookies.size) headers.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    let payload: BodyInit | undefined;
    if (opts.rawBody !== undefined) payload = opts.rawBody;
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${path}`, { method, headers, body: payload, redirect: 'manual' });
    for (const sc of res.headers.getSetCookie()) {
      const pair = sc.split(';')[0] ?? '';
      const idx = pair.indexOf('=');
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (!value || /max-age=0/i.test(sc)) cookies.delete(name);
      else cookies.set(name, value);
    }
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // not JSON: keep the text
    }
    return { status: res.status, body: parsed, headers: res.headers };
  }

  function accepted(status: number, expect: RequestOptions['expect']): boolean {
    if (expect === undefined) return status >= 200 && status < 300;
    return Array.isArray(expect) ? expect.includes(status) : status === expect;
  }

  function describe(body: unknown): string {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return (text ?? '').slice(0, 300);
  }

  const ctx: VerifyContext = {
    baseUrl,
    accounts: [],
    zones: [],
    failures: [],
    passed: 0,
    account(name) {
      const found = ctx.accounts.find((a) => a.name === name);
      if (!found) throw new Error(`Demo account '${name}' is not visible`);
      return found;
    },
    zone(name) {
      const found = ctx.zones.find((z) => z.name === name);
      if (!found) throw new Error(`Demo zone '${name}' is not visible`);
      return found;
    },
    request,
    cookie: () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
    async get(path, opts) {
      return ctx.send('GET', path, undefined, opts);
    },
    async send(method, path, body, opts = {}) {
      let res: VerifyResponse;
      try {
        res = await request(method, path, body, opts);
      } catch (err) {
        ctx.failures.push({ area, request: `${method} ${path}`, status: 'ERR', detail: err instanceof Error ? err.message : String(err) });
        return null;
      }
      if (accepted(res.status, opts.expect)) ctx.passed++;
      else ctx.failures.push({ area, request: `${method} ${path}`, status: res.status, detail: describe(res.body) });
      return res.body;
    },
    check(condition, label, detail = '') {
      if (condition) ctx.passed++;
      else ctx.failures.push({ area, request: label, status: 'CHECK', detail });
    },
    async section(name, fn) {
      const previous = area;
      area = name;
      try {
        await fn();
      } catch (err) {
        ctx.failures.push({ area: name, request: '(section aborted)', status: 'ERR', detail: err instanceof Error ? (err.stack ?? err.message) : String(err) });
      } finally {
        area = previous;
      }
    },
  };
  return ctx;
}
