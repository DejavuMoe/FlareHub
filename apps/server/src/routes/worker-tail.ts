import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { ApiError } from '../lib/errors';
import type { AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import { normalizeTailEvent, startTail, stopTail, type TailEvent } from '../services/worker-tail';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Live logs — `GET /api/accounts/:accountId/workers/:scriptName/tail` (text/event-stream)
//
//   event: ready     { id, expiresAt }    once the tail is connected
//   event: log       TailEvent            one per invocation
//   event: dropped   { count }            invocations skipped because they came faster than RATE_LIMIT a second
//   event: end       { reason }           the tail closed (stopped, expired, timeout, error); the stream ends
//   event: ping      {}                   every 25 s
//
// Live logs show whatever the Worker prints, secrets included if its code logs them, so watching them needs the same
// `platform:write` as changing the Worker, and every start is audited. Closing the stream deletes the tail.
// ---------------------------------------------------------------------------------------

const WRITE = 'platform:write' as const;
const HEARTBEAT_MS = 25_000;
/** Longest a viewer may watch in one go; reconnecting starts a new, audited tail. */
export const TAIL_MAX_MS = 30 * 60_000;
/** Invocations passed on per second; the rest are counted and reported. */
export const RATE_LIMIT = 50;
/** Tails open at once, per user and for the whole instance. */
export const MAX_TAILS_PER_USER = 3;
export const MAX_TAILS = 20;

const open = new Map<string, number>();
let total = 0;

export async function tailStream(c: Context<AppEnv>) {
  const scriptName = assertPathSegment('scriptName', c.req.param('scriptName'));
  const ctx = await accountFromRequest(c, WRITE);
  const userId = c.get('principal').userId;
  if ((open.get(userId) ?? 0) >= MAX_TAILS_PER_USER) throw new ApiError(429, `At most ${MAX_TAILS_PER_USER} live log views at once; close one first`);
  if (total >= MAX_TAILS) throw new ApiError(429, 'Too many live log views are open on this instance; try again shortly');
  const session = await startTail(ctx, actorFrom(c), scriptName);
  open.set(userId, (open.get(userId) ?? 0) + 1);
  total++;

  c.header('Cache-Control', 'no-cache, no-transform');
  c.header('X-Accel-Buffering', 'no');
  return streamSSE(c, async (stream) => {
    const queue: TailEvent[] = [];
    let ended: string | null = null;
    let dropped = 0;
    let windowStart = Date.now();
    let inWindow = 0;
    let wake: (() => void) | null = null;
    session.source.onEvent((raw) => {
      const event = normalizeTailEvent(raw);
      if (!event) return;
      const now = Date.now();
      if (now - windowStart >= 1000) { windowStart = now; inWindow = 0; }
      if (++inWindow > RATE_LIMIT) dropped++;
      else queue.push(event);
      wake?.();
    });
    session.source.onClose((reason) => { ended ??= reason; wake?.(); });
    stream.onAbort(() => { ended ??= 'stopped'; wake?.(); });
    const deadline = setTimeout(() => { ended ??= 'timeout'; wake?.(); }, TAIL_MAX_MS);
    try {
      await stream.writeSSE({ event: 'ready', data: JSON.stringify({ id: session.id, expiresAt: session.expiresAt }) });
      while (!ended || queue.length) {
        const next = queue.shift();
        if (next) {
          await stream.writeSSE({ event: 'log', data: JSON.stringify(next) });
          continue;
        }
        if (dropped) {
          await stream.writeSSE({ event: 'dropped', data: JSON.stringify({ count: dropped }) });
          dropped = 0;
        }
        if (ended) break;
        const beat = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(true), HEARTBEAT_MS);
          wake = () => { clearTimeout(timer); resolve(false); };
        });
        wake = null;
        if (beat && !ended) await stream.writeSSE({ event: 'ping', data: '{}' });
      }
      if (!stream.aborted) await stream.writeSSE({ event: 'end', data: JSON.stringify({ reason: ended }) });
    } finally {
      clearTimeout(deadline);
      session.source.close();
      open.set(userId, Math.max(0, (open.get(userId) ?? 1) - 1));
      total = Math.max(0, total - 1);
      await stopTail(ctx, scriptName, session.id);
    }
  });
}
