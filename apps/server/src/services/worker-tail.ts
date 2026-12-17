import type { TailEvent, TailLevel } from '@flarehub/shared';
import { cfFetch, CloudflareApiError } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { log } from '../lib/log';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Live logs of a Worker (`/accounts/{account_id}/workers/scripts/{script}/tails`). Cloudflare hands out a WebSocket URL
 * (subprotocol `trace-v1`) that streams one JSON message per invocation. FlareHub opens that socket itself and passes
 * each invocation on, trimmed to what a log viewer needs: request line, status, outcome, console output and exceptions.
 * Request headers never leave the server, since they carry cookies and tokens.
 */

/** A started tail: Cloudflare's id, its expiry, and the stream of events. */
export interface TailSession {
  id: string;
  expiresAt: string | null;
  source: TailSource;
}

/** One open tail socket, as the route consumes it. */
export interface TailSource {
  onEvent(listener: (raw: unknown) => void): void;
  /** Called once when the socket closes, by either side. */
  onClose(listener: (reason: string) => void): void;
  close(): void;
}

export type TailConnector = (url: string, scriptName: string) => TailSource;

const MAX_MESSAGE = 4_000;
const MAX_LINES = 100;
export type { TailEvent };

const LEVELS: readonly TailLevel[] = ['debug', 'info', 'log', 'warn', 'error'];

/** Opens Cloudflare's tail WebSocket. */
const websocketConnector: TailConnector = (url) => {
  const socket = new WebSocket(url, 'trace-v1');
  const events: Array<(raw: unknown) => void> = [];
  const closes: Array<(reason: string) => void> = [];
  let closed = false;
  const finish = (reason: string) => {
    if (closed) return;
    closed = true;
    for (const listener of closes) listener(reason);
  };
  socket.addEventListener('open', () => socket.send(JSON.stringify({ debug: false })));
  socket.addEventListener('message', async (message) => {
    try {
      const text = typeof message.data === 'string' ? message.data : await new Response(message.data as Blob).text();
      const parsed: unknown = JSON.parse(text);
      for (const listener of events) listener(parsed);
    } catch {
      // A message that is not JSON is not an invocation; skip it.
    }
  });
  socket.addEventListener('close', (event) => finish(event.reason || 'closed'));
  socket.addEventListener('error', () => finish('error'));
  return {
    onEvent: (listener) => void events.push(listener),
    onClose: (listener) => void closes.push(listener),
    close: () => {
      try { socket.close(1000); } catch { /* already closed */ }
      finish('stopped');
    },
  };
};

let connector: TailConnector = websocketConnector;

/** Replaces how tail sockets are opened (demo mode and tests have no Cloudflare to connect to). */
export function setTailConnector(next: TailConnector | null): void {
  connector = next ?? websocketConnector;
}

const text = (value: unknown) => {
  const out = typeof value === 'string' ? value : value === undefined ? 'undefined' : JSON.stringify(value) ?? String(value);
  return out.length > MAX_MESSAGE ? `${out.slice(0, MAX_MESSAGE)}…` : out;
};
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
type Raw = Record<string, unknown>;
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {});

/** One `trace-v1` message as a TailEvent; null when it is not an invocation. */
export function normalizeTailEvent(raw: unknown): TailEvent | null {
  const r = obj(raw);
  if (!('outcome' in r) && !('event' in r) && !('logs' in r)) return null;
  const event = obj(r.event);
  const request = obj(event.request);
  const cf = obj(request.cf);
  const kind: TailEvent['kind'] = event.request ? 'fetch' : 'cron' in event ? 'scheduled' : 'queue' in event ? 'queue'
    : 'mailFrom' in event ? 'email' : 'scheduledTime' in event ? 'alarm' : 'other';
  const timestamp = num(r.eventTimestamp) ?? Date.now();
  const logs = (Array.isArray(r.logs) ? r.logs : []).slice(0, MAX_LINES).map((line) => {
    const l = obj(line);
    const parts = Array.isArray(l.message) ? l.message : [l.message];
    const level = LEVELS.includes(l.level as TailLevel) ? l.level as TailLevel : 'log';
    return { level, timestamp: num(l.timestamp) ?? timestamp, message: text(parts.map(text).join(' ')) };
  });
  const exceptions = (Array.isArray(r.exceptions) ? r.exceptions : []).slice(0, MAX_LINES).map((item) => {
    const e = obj(item);
    return { name: str(e.name) ?? 'Error', message: text(e.message ?? ''), timestamp: num(e.timestamp) ?? timestamp };
  });
  return {
    timestamp,
    kind,
    outcome: str(r.outcome) ?? 'unknown',
    request: kind === 'fetch'
      ? { method: str(request.method) ?? 'GET', url: text(request.url ?? ''), status: num(obj(event.response).status), country: str(cf.country), colo: str(cf.colo) }
      : null,
    trigger: kind === 'scheduled' ? str(event.cron) : kind === 'queue' ? str(event.queue) : kind === 'email' ? str(event.mailFrom) : null,
    logs,
    exceptions,
  };
}

const tailsPath = (ctx: AccountContext, scriptName: string, suffix = '') =>
  accountPath(ctx, `/workers/scripts/${encodeURIComponent(scriptName)}/tails${suffix}`);

/** Starts a tail and opens its socket. Audited: live logs can carry whatever the Worker prints. */
export async function startTail(ctx: AccountContext, actor: Actor, scriptName: string): Promise<TailSession> {
  const created = await auditedWrite({
    actor, action: 'workers.tail.start', targetScope: `account:${ctx.cfAccountId}`,
    summary: `Start live logs of Worker ${scriptName}`, secret: ctx.auth.secret,
  }, async () => {
    try {
      const res = await cfFetch<Raw>(ctx.auth, tailsPath(ctx, scriptName), { method: 'POST', body: {}, priority: ctx.priority });
      return obj(res.result);
    } catch (err) {
      if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, `Worker ${scriptName} not found`);
      throw err;
    }
  });
  const id = str(created.id);
  const url = str(created.url);
  if (!id || !url) throw new ApiError(502, 'Cloudflare did not return a tail to connect to');
  return { id, expiresAt: str(created.expires_at), source: connector(url, scriptName) };
}

/** Deletes a tail at Cloudflare once its viewer is gone. Never throws: the tail expires on its own anyway. */
export async function stopTail(ctx: AccountContext, scriptName: string, id: string): Promise<void> {
  try {
    await cfFetch(ctx.auth, tailsPath(ctx, scriptName, `/${encodeURIComponent(id)}`), { method: 'DELETE', priority: ctx.priority });
  } catch (err) {
    log.warn(`could not delete tail ${id} of ${scriptName}:`, err instanceof Error ? err.message : err);
  }
}
