import { CliError, EXIT, type ExitCode } from './errors';

/**
 * The FlareHub REST API as the CLI uses it: `Authorization: Bearer <token>` on every request, JSON both ways, and
 * the server's own error message (with its request id) when something is refused.
 */

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type Query = Record<string, string | number | boolean | undefined | null>;

export interface RequestOptions {
  query?: Query;
  body?: unknown;
}

export function withQuery(path: string, query: Query = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  const text = params.toString();
  return text ? `${path}?${text}` : path;
}

/** `/zones/` + id, with the id escaped. */
export const seg = (value: string) => encodeURIComponent(value);

function exitCodeFor(status: number): ExitCode {
  if (status === 401 || status === 403) return EXIT.auth;
  if (status === 404) return EXIT.notFound;
  return EXIT.error;
}

/** Turns an error response into a CliError: the server's message, field problems on their own lines, the request id. */
export async function errorFromResponse(response: Response): Promise<CliError> {
  const text = await response.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: a proxy's error page, most likely.
  }
  const requestId = (typeof body?.requestId === 'string' ? body.requestId : null) ?? response.headers.get('x-request-id') ?? undefined;
  let message = typeof body?.error === 'string' ? body.error : `${response.status} ${response.statusText || 'error'}`.trim();
  if (response.status === 401 && body?.code === 'unauthenticated') message = 'Not signed in: run "flarehub login"';
  const details: string[] = [];
  if (Array.isArray(body?.issues)) {
    for (const issue of body.issues) details.push(issue.path ? `${issue.path}: ${issue.message}` : String(issue.message));
  }
  if (Array.isArray(body?.parseErrors)) {
    for (const issue of body.parseErrors) details.push(`line ${issue.line}: ${issue.message}`);
  }
  if (Array.isArray(body?.cfErrors)) {
    for (const issue of body.cfErrors) if (issue?.message) details.push(`Cloudflare ${issue.code ?? ''}: ${issue.message}`.replace(' :', ':'));
  }
  return new CliError(message, exitCodeFor(response.status), requestId, details);
}

export class ApiClient {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchImpl: FetchLike,
    private readonly userAgent = 'flarehub-cli',
  ) {}

  private async send(method: string, path: string, { query, body }: RequestOptions, accept: string): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, accept, 'user-agent': this.userAgent };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response: Response;
    try {
      response = await this.fetchImpl(this.baseUrl + '/api' + withQuery(path, query), {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
      });
    } catch (err) {
      throw new CliError(`Could not reach ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // The API never redirects; a redirect is a proxy or a sign-in page in front of it.
    if (response.status >= 300 && response.status < 400) {
      throw new CliError(`${this.baseUrl} answered with a redirect to ${response.headers.get('location') ?? 'somewhere else'}; check the server URL`);
    }
    if (!response.ok) throw await errorFromResponse(response);
    return response;
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.send(method, path, options, 'application/json');
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    try {
      return (text ? JSON.parse(text) : undefined) as T;
    } catch {
      throw new CliError(`The server answered ${path} with something that is not JSON; is ${this.baseUrl} a FlareHub server?`);
    }
  }

  async text(path: string, query?: Query): Promise<string> {
    return (await this.send('GET', path, { query }, '*/*')).text();
  }

  get = <T>(path: string, query?: Query) => this.request<T>('GET', path, { query });
  post = <T>(path: string, body: unknown = {}) => this.request<T>('POST', path, { body });
  patch = <T>(path: string, body: unknown) => this.request<T>('PATCH', path, { body });
  del = <T>(path: string) => this.request<T>('DELETE', path);
}
