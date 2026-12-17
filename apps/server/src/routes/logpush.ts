import { CreateLogpushJobSchema, InstantLogsQuerySchema, LogpushDestinationSchema, LogpushOwnershipSchema, UpdateLogpushJobSchema, type InstantLogEvent } from '@flarehub/shared';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  accountTarget, checkDestination, createJob, deleteJob, getJob, listFields, listInstantLogSessions, listJobs, normalizeInstantLog,
  requestOwnership, startInstantLogs, updateJob, validateOwnership, zoneTarget, type LogpushTarget,
} from '../services/logpush';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Logpush — `/api/zones/:zoneId/logpush` and `/api/accounts/:accountId/logpush`
//
//   GET                               { available, jobs } or { available: false, reason, jobs: [] }
//   GET    /datasets/:dataset/fields  { fields: [{ name, description }] }
//   POST   /destination/check         { valid, message, ownershipRequired, exists }    { destination }
//   POST   /ownership                 { filename, message, valid }                     { destination }; Cloudflare writes the challenge file
//   POST   /ownership/validate        { valid }                                         { destination, challenge }
//   POST   /jobs                      { job }    201
//   GET    /jobs/:jobId               { job }
//   PUT    /jobs/:jobId               { job }    what is left out stays, the stored destination included
//   DELETE /jobs/:jobId
//
// Zone only:
//   GET    /instant-logs              { sessions }     the zone's Instant Logs sessions, without their WebSocket addresses
//   GET    /instant-logs/stream?sample=&host=&path=&minStatus=   text/event-stream
//     event: ready { id }  ·  event: log InstantLogEvent  ·  event: dropped { count }  ·  event: end { reason }  ·  event: ping {}
//
// Destinations are always shown redacted. A job copies a zone's or an account's logs to a place of the job author's
// choosing, which is a way to take every visitor's address and URL (zone datasets) or the whole Cloudflare audit
// trail and Zero Trust traffic (account datasets) out of the account, and its destination holds third-party
// credentials. So:
// - zone jobs (and Instant Logs, which shows the same requests live) need `zone:manage`, the zone administration
//   capability, which an account- or zone-scoped Admin can hold and Operators do not;
// - account jobs need `credential:manage`, like the account's API tokens: it is global-only, so no account-scoped role
//   can quietly mirror the account's audit log elsewhere.
// Destination checks and ownership challenges need the same capability, since they make Cloudflare write to the
// destination. Reading jobs and dataset fields needs `asset:read`.
// ---------------------------------------------------------------------------------------

const ZONE_WRITE = 'zone:manage' as const;
const ACCOUNT_WRITE = 'credential:manage' as const;

const jobId = (value: string | undefined): number => {
  const id = Number(assertPathSegment('jobId', value));
  if (!Number.isInteger(id) || id < 1) throw new ApiError(400, "Invalid path parameter 'jobId'");
  return id;
};

/** The same job routes for a zone and for an account; `resolve` picks the target and checks the capability. */
function jobRoutes(resolve: (c: Context<AppEnv>, write: boolean) => Promise<LogpushTarget>) {
  return new Hono<AppEnv>()
    .use(requireAuth)

    .get('/', async (c) => c.json(await listJobs(await resolve(c, false))))

    .get('/datasets/:dataset/fields', async (c) => {
      const target = await resolve(c, false);
      return c.json({ fields: await listFields(target, assertPathSegment('dataset', c.req.param('dataset'))) });
    })

    .post('/destination/check', jsonBody(LogpushDestinationSchema), async (c) => {
      const target = await resolve(c, true);
      return c.json(await checkDestination(target, c.req.valid('json').destination));
    })

    .post('/ownership', jsonBody(LogpushDestinationSchema), async (c) => {
      const target = await resolve(c, true);
      return c.json(await requestOwnership(target, actorFrom(c), c.req.valid('json').destination));
    })

    .post('/ownership/validate', jsonBody(LogpushOwnershipSchema), async (c) => {
      const target = await resolve(c, true);
      const { destination, challenge } = c.req.valid('json');
      return c.json(await validateOwnership(target, destination, challenge));
    })

    .post('/jobs', jsonBody(CreateLogpushJobSchema), async (c) => {
      const target = await resolve(c, true);
      return c.json({ job: await createJob(target, actorFrom(c), c.req.valid('json')) }, 201);
    })

    .get('/jobs/:jobId', async (c) => {
      const target = await resolve(c, false);
      return c.json({ job: await getJob(target, jobId(c.req.param('jobId'))) });
    })

    .put('/jobs/:jobId', jsonBody(UpdateLogpushJobSchema), async (c) => {
      const target = await resolve(c, true);
      return c.json({ job: await updateJob(target, actorFrom(c), jobId(c.req.param('jobId')), c.req.valid('json')) });
    })

    .delete('/jobs/:jobId', async (c) => {
      const target = await resolve(c, true);
      await deleteJob(target, actorFrom(c), jobId(c.req.param('jobId')));
      return c.body(null, 204);
    });
}

const HEARTBEAT_MS = 25_000;
/** Longest one live view runs; starting again opens a new, audited session. */
export const INSTANT_LOGS_MAX_MS = 30 * 60_000;
/** Requests passed on per second; the rest are counted and reported. */
export const INSTANT_LOGS_RATE = 50;
export const MAX_INSTANT_LOGS_PER_USER = 2;
export const MAX_INSTANT_LOGS = 10;

const open = new Map<string, number>();
let total = 0;

async function instantLogsStream(c: Context<AppEnv>) {
  const ctx = await zoneFromRequest(c, ZONE_WRITE);
  const query = InstantLogsQuerySchema.safeParse(c.req.query());
  if (!query.success) throw new ApiError(400, 'Invalid Instant Logs options');
  const userId = c.get('principal').userId;
  if ((open.get(userId) ?? 0) >= MAX_INSTANT_LOGS_PER_USER) throw new ApiError(429, `At most ${MAX_INSTANT_LOGS_PER_USER} Instant Logs views at once; close one first`);
  if (total >= MAX_INSTANT_LOGS) throw new ApiError(429, 'Too many Instant Logs views are open on this instance; try again shortly');
  const session = await startInstantLogs(ctx, actorFrom(c), query.data);
  open.set(userId, (open.get(userId) ?? 0) + 1);
  total++;

  c.header('Cache-Control', 'no-cache, no-transform');
  c.header('X-Accel-Buffering', 'no');
  return streamSSE(c, async (stream) => {
    const queue: InstantLogEvent[] = [];
    let ended: string | null = null;
    let dropped = 0;
    let windowStart = Date.now();
    let inWindow = 0;
    let wake: (() => void) | null = null;
    session.source.onEvent((raw) => {
      const event = normalizeInstantLog(raw);
      if (!event) return;
      const now = Date.now();
      if (now - windowStart >= 1000) { windowStart = now; inWindow = 0; }
      if (++inWindow > INSTANT_LOGS_RATE) dropped++;
      else queue.push(event);
      wake?.();
    });
    session.source.onClose((reason) => { ended ??= reason; wake?.(); });
    stream.onAbort(() => { ended ??= 'stopped'; wake?.(); });
    const deadline = setTimeout(() => { ended ??= 'timeout'; wake?.(); }, INSTANT_LOGS_MAX_MS);
    try {
      await stream.writeSSE({ event: 'ready', data: JSON.stringify({ id: session.id }) });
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
      // Closing the socket ends the session at Cloudflare.
      session.source.close();
      open.set(userId, Math.max(0, (open.get(userId) ?? 1) - 1));
      total = Math.max(0, total - 1);
    }
  });
}

export const zoneLogpushRoutes = jobRoutes(async (c, write) => zoneTarget(await zoneFromRequest(c, write ? ZONE_WRITE : 'asset:read')))
  .get('/instant-logs', async (c) => c.json({ sessions: await listInstantLogSessions(await zoneFromRequest(c, ZONE_WRITE)) }))
  .get('/instant-logs/stream', queryParams(InstantLogsQuerySchema), instantLogsStream);

export const accountLogpushRoutes = jobRoutes(async (c, write) => accountTarget(await accountFromRequest(c, write ? ACCOUNT_WRITE : 'asset:read')));
