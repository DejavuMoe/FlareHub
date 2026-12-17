import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { requireAuth } from '../auth/session';
import type { AppEnv } from '../lib/http';
import { subscribe } from '../services/live-events';

// ---------------------------------------------------------------------------------------
// Live events — `GET /api/events` (text/event-stream)
//
//   event: ready                     once, when the stream is open
//   event: notifications|approvals|jobs   data `{}`: refetch that data
//   event: ping                      every 25 s, so proxies keep the connection open
// ---------------------------------------------------------------------------------------

const HEARTBEAT_MS = 25_000;

export const liveEventRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/', (c) => {
    const userId = c.get('principal').userId;
    c.header('Cache-Control', 'no-cache, no-transform');
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      const queue: string[] = [];
      let wake: (() => void) | null = null;
      let open = true;
      const unsubscribe = subscribe(userId, (event) => {
        if (event === 'close') open = false;
        else queue.push(event);
        wake?.();
      });
      stream.onAbort(() => {
        open = false;
        wake?.();
      });
      try {
        await stream.writeSSE({ event: 'ready', data: '{}', retry: 5_000 });
        while (open) {
          const next = queue.shift();
          if (next) {
            await stream.writeSSE({ event: next, data: '{}' });
            continue;
          }
          // Sleep until an event arrives, the client goes away or the heartbeat is due.
          const beat = await new Promise<boolean>((resolve) => {
            const timeout = setTimeout(() => resolve(true), HEARTBEAT_MS);
            wake = () => {
              clearTimeout(timeout);
              resolve(false);
            };
          });
          wake = null;
          if (beat && open) await stream.writeSSE({ event: 'ping', data: '{}' });
        }
      } finally {
        unsubscribe();
      }
    });
  });
