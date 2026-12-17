import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The server's one way to write a log line.
 *
 * `FLAREHUB_LOG_FORMAT=json` prints one JSON object per line (`ts`, `level`, `msg`, `detail`, `requestId`) for log
 * collectors; the default `text` keeps the familiar `[flarehub] …` lines. Either way a line written while a
 * request is being handled carries that request's id, the same one the client gets in `X-Request-Id`.
 *
 * The format is read from the environment here rather than from `config`: a line may have to be written before
 * the configuration has finished loading, and that is exactly when it matters.
 */

type Level = 'info' | 'warn' | 'error';

/**
 * What the current request is known by, for the code running on its behalf. `accessTokenId` is set once the request
 * is authenticated with a personal access token, so the audit log can say which token acted.
 */
export const requestContext = new AsyncLocalStorage<{ requestId: string; accessTokenId?: string }>();

export const currentRequestId = () => requestContext.getStore()?.requestId;

const jsonFormat = () => process.env.FLAREHUB_LOG_FORMAT?.trim().toLowerCase() === 'json';

function plain(value: unknown): unknown {
  if (value instanceof Error) return value.message;
  if (value === undefined) return null;
  return value;
}

function write(level: Level, message: string, details: unknown[]): void {
  const requestId = currentRequestId();
  const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  if (jsonFormat()) {
    const failure = details.find((detail): detail is Error => detail instanceof Error);
    sink(JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg: message,
      ...(details.length ? { detail: details.map(plain) } : {}),
      // Where an unexpected failure came from; warnings are expected situations and need no stack.
      ...(level === 'error' && failure?.stack ? { stack: failure.stack } : {}),
      ...(requestId ? { requestId } : {}),
    }));
    return;
  }
  // Text: errors keep their stack, as the console prints it.
  sink(`[flarehub] ${message}`, ...details.map((detail) => (level === 'error' ? detail : plain(detail))), ...(requestId ? [`(request ${requestId})`] : []));
}

export const log = {
  info: (message: string, ...details: unknown[]) => write('info', message, details),
  warn: (message: string, ...details: unknown[]) => write('warn', message, details),
  error: (message: string, ...details: unknown[]) => write('error', message, details),
};

/** A request id a client or proxy may hand in: short, printable, nothing that could forge a log line. */
const INBOUND_ID = /^[A-Za-z0-9._-]{8,64}$/;

export function requestIdFrom(header: string | undefined): string {
  return header && INBOUND_ID.test(header) ? header : crypto.randomUUID();
}
