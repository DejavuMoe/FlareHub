/**
 * D1 SQL exports and imports (`POST /accounts/{account_id}/d1/database/{database_id}/{export,import}`).
 *
 * Both are long-running jobs Cloudflare drives by polling, so the server runs them in the background and the browser
 * polls the server instead:
 *
 * - export: `{ output_format: 'polling', dump_options }` starts the dump; the same call with `current_bookmark` polls
 *   it (an export that is not polled is cancelled) until `status: 'complete'` brings a signed download URL. The URL is
 *   kept on the server, which streams the file to the user.
 * - import: `{ action: 'init', etag }` (the file's MD5) returns a signed upload URL, the file is PUT there (R2 answers
 *   the MD5 as ETag), `{ action: 'ingest', etag, filename }` starts the import and `{ action: 'poll',
 *   current_bookmark }` follows it to the final counts.
 *
 * Imports and exports both block the database for their duration. Jobs live in the `d1_transfers` table and are
 * written through on every step, so a restart loses nothing: `resumeD1Transfers` (run at startup) picks up the jobs
 * an earlier process left running and keeps polling them with their last bookmark, within the original time limit.
 * An import cut short while its file was uploading cannot be resumed (the file is not kept) and is closed as failed.
 * The signed export URL is a bearer secret valid for an hour: it is stored encrypted and never sent to the browser.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  D1ExportSchema, D1ImportSchema, type D1ExportInput, type D1ImportInput, type D1ImportResult, type D1Transfer, type D1TransferKind,
  type D1TransferPhase, type D1TransferStatus,
} from '@flarehub/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import { recordAudit } from '../audit/logger';
import { cfFetch, CloudflareApiError } from '../cloudflare/client';
import { credentialToAuth, getCredentialRow } from '../cloudflare/credential-store';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { decryptSecret, encryptSecret } from '../crypto/vault';
import { db, sqlite } from '../db';
import { d1Transfers } from '../db/schema';
import { ApiError } from '../lib/errors';
import { log, requestContext } from '../lib/log';
import { accountPath, seg, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Transport for the signed upload and download URLs (outside the Cloudflare API); the demo swaps in its fake. */
let transferFetch: FetchLike | null = null;
export function setTransferFetch(fn: FetchLike | null): void {
  transferFetch = fn;
}
const signedFetch: FetchLike = (input, init) => (transferFetch ?? ((url, options) => fetch(url, options)))(input, init);

/** Poll interval and the longest a job may run, from its start (a restart does not reset it); tests shorten these. */
export const d1TransferTiming = { pollMs: 1_000, maxDurationMs: 30 * 60_000 };
/** Finished jobs stay visible this long (Cloudflare's export URL is valid for an hour). */
const KEEP_FINISHED_MS = 55 * 60_000;
const MAX_JOBS = 200;
const MAX_MESSAGES = 200;

type DumpOptions = { no_data?: true; no_schema?: true; tables?: string[] };

/** A job as its runner holds it; every change is written through to `d1_transfers` with `save`. */
interface Job {
  view: D1Transfer;
  cfAccountId: string;
  credentialId: string | null;
  /** Latest bookmark D1 answered: what the next poll (or a resumed one) sends as `current_bookmark`. */
  bookmark: string | null;
  dumpOptions: DumpOptions | null;
  /** Signed URL of a finished export, encrypted; never sent to the browser. */
  signedUrlEnc: string | null;
  startedAtMs: number;
  finishedAtMs: number | null;
  audit: { userId: string | null; ip: string | null; accessTokenId: string | null; summary: string };
  /** Runner state, not stored: the process lifecycle it belongs to and the secret to redact from errors. */
  signal: AbortSignal;
  secret: string;
}

type Row = typeof d1Transfers.$inferSelect;

/**
 * Aborted when this process lets go of its runners without finishing their jobs (`suspendD1Transfers`); the jobs stay
 * `running` in the database for the next `resumeD1Transfers`.
 */
let lifecycle = new AbortController();
/** Jobs a runner of the current lifecycle is working on. */
let active = new Set<string>();

class Suspended extends Error {}

/** Called after every await: a suspended runner stops without touching its job. */
function alive(job: Job): void {
  if (job.signal.aborted) throw new Suspended('suspended');
}

const signedUrlAad = (id: string) => `d1_transfers:${id}:signed_url`;
const iso = (ms: number) => new Date(ms).toISOString();

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function fromRow(row: Row): Job {
  return {
    cfAccountId: row.cfAccountId,
    credentialId: row.credentialId,
    bookmark: row.currentBookmark,
    dumpOptions: parseJson<DumpOptions | null>(row.dumpOptionsJson, null),
    signedUrlEnc: row.signedUrlEnc,
    startedAtMs: row.startedAt,
    finishedAtMs: row.finishedAt,
    audit: { userId: row.actorUserId, ip: row.actorIp, accessTokenId: row.actorAccessTokenId, summary: row.auditSummary },
    signal: lifecycle.signal,
    secret: '',
    view: {
      id: row.id,
      kind: row.kind as D1TransferKind,
      databaseId: row.databaseId,
      databaseName: row.databaseName,
      status: row.status as D1TransferStatus,
      phase: row.phase as D1TransferPhase,
      messages: parseJson<string[]>(row.messagesJson, []),
      startedAt: iso(row.startedAt),
      finishedAt: row.finishedAt === null ? null : iso(row.finishedAt),
      error: row.error,
      filename: row.filename,
      bytes: row.bytes,
      atBookmark: row.atBookmark,
      result: parseJson<D1ImportResult | null>(row.resultJson, null),
      downloadable: Boolean(row.signedUrlEnc),
    },
  };
}

function save(job: Job): void {
  // A runner this process let go of must not overwrite what the next one does with the job.
  if (job.signal.aborted) return;
  const values = {
    kind: job.view.kind,
    cfAccountId: job.cfAccountId,
    credentialId: job.credentialId,
    databaseId: job.view.databaseId,
    databaseName: job.view.databaseName,
    status: job.view.status,
    phase: job.view.phase,
    messagesJson: JSON.stringify(job.view.messages),
    error: job.view.error,
    filename: job.view.filename,
    bytes: job.view.bytes,
    atBookmark: job.view.atBookmark,
    currentBookmark: job.bookmark,
    dumpOptionsJson: job.dumpOptions ? JSON.stringify(job.dumpOptions) : null,
    resultJson: job.view.result ? JSON.stringify(job.view.result) : null,
    signedUrlEnc: job.signedUrlEnc,
    actorUserId: job.audit.userId,
    actorIp: job.audit.ip,
    actorAccessTokenId: job.audit.accessTokenId,
    auditSummary: job.audit.summary,
    startedAt: job.startedAtMs,
    finishedAt: job.finishedAtMs,
  };
  db.insert(d1Transfers).values({ id: job.view.id, ...values }).onConflictDoUpdate({ target: d1Transfers.id, set: values }).run();
}

/** Finished jobs go after `KEEP_FINISHED_MS`, and the oldest finished ones once there are more than `MAX_JOBS`. */
function prune(): void {
  sqlite.run('DELETE FROM d1_transfers WHERE finished_at IS NOT NULL AND finished_at < ?', [Date.now() - KEEP_FINISHED_MS]);
  sqlite.run(
    `DELETE FROM d1_transfers WHERE id IN (
       SELECT id FROM d1_transfers WHERE finished_at IS NOT NULL ORDER BY started_at, rowid
       LIMIT max(0, (SELECT count(*) FROM d1_transfers) - ?)
     )`,
    [MAX_JOBS]
  );
}

const viewOf = (job: Job): D1Transfer => ({ ...job.view, messages: [...job.view.messages], downloadable: Boolean(job.signedUrlEnc) });

const d1Path = (ctx: AccountContext, databaseId: string, sub = '') => accountPath(ctx, `/d1/database/${seg('databaseId', databaseId)}${sub}`);

/** Waits between polls; a suspended runner wakes at once (and stops at its next `alive`). */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The name of a database, which an import must be confirmed with. */
async function databaseName(ctx: AccountContext, databaseId: string): Promise<string> {
  try {
    const res = await cfFetch<Record<string, unknown>>(ctx.auth, d1Path(ctx, databaseId), { priority: ctx.priority });
    const name = res.result?.name;
    if (typeof name === 'string' && name) return name;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Database not found');
    throw err;
  }
  throw new ApiError(404, 'Database not found');
}

function assertIdle(ctx: AccountContext, databaseId: string): void {
  const busy = db.select().from(d1Transfers)
    .where(and(eq(d1Transfers.cfAccountId, ctx.cfAccountId), eq(d1Transfers.databaseId, databaseId), eq(d1Transfers.status, 'running')))
    .limit(1).get();
  if (busy) {
    throw new ApiError(409, `An ${busy.kind} of this database is still running`, { code: 'transfer_running', transfer: viewOf(fromRow(busy)) });
  }
}

function createJob(
  ctx: AccountContext, actor: Actor, summary: string, kind: D1TransferKind, databaseId: string, name: string,
  extra: Partial<D1Transfer> & { dumpOptions?: DumpOptions } = {}
): Job {
  prune();
  const { dumpOptions = null, ...view } = extra;
  const now = Date.now();
  const job: Job = {
    cfAccountId: ctx.cfAccountId,
    credentialId: ctx.auth.credentialId ?? null,
    bookmark: null,
    dumpOptions,
    signedUrlEnc: null,
    startedAtMs: now,
    finishedAtMs: null,
    audit: { userId: actor.userId, ip: actor.ip ?? null, accessTokenId: requestContext.getStore()?.accessTokenId ?? null, summary },
    signal: lifecycle.signal,
    secret: ctx.auth.secret,
    view: {
      id: randomUUID(), kind, databaseId, databaseName: name, status: 'running', phase: kind === 'export' ? 'exporting' : 'uploading',
      messages: [], startedAt: iso(now), finishedAt: null, error: null, filename: null, bytes: null,
      atBookmark: null, result: null, downloadable: false, ...view,
    },
  };
  save(job);
  return job;
}

function addMessages(job: Job, raw: unknown): void {
  if (!Array.isArray(raw)) return;
  for (const line of raw) if (typeof line === 'string' && line.trim()) job.view.messages.push(line);
  if (job.view.messages.length > MAX_MESSAGES) job.view.messages.splice(0, job.view.messages.length - MAX_MESSAGES);
}

/** Records the bookmark D1 answered: the first is the database's state at the start, the latest is what to poll. */
function noteBookmark(job: Job, raw: unknown): void {
  if (typeof raw !== 'string' || !raw) return;
  job.bookmark = raw;
  job.view.atBookmark ??= raw;
}

function finish(job: Job, err?: unknown): void {
  const now = Date.now();
  job.view.phase = 'done';
  job.view.finishedAt = iso(now);
  job.finishedAtMs = now;
  if (err === undefined) {
    job.view.status = 'complete';
  } else {
    job.view.status = 'error';
    job.view.error = sanitizeUpstreamMessage(err, [job.secret]) || 'The transfer failed';
  }
  save(job);
}

/**
 * Runs a job in the background: one audit entry when it ends (as the user who started it, also after a restart),
 * then the job is closed. A runner suspended on the way leaves both to whoever resumes the job.
 */
function launch(job: Job, run: () => Promise<void>): void {
  const mine = active;
  mine.add(job.view.id);
  const started = Date.now();
  const action = `d1.${job.view.kind}`;
  void run()
    .then(() => ({ error: undefined as unknown, failed: false }), (error: unknown) => ({ error, failed: true }))
    .then(async ({ error, failed }) => {
      if (job.signal.aborted) return;
      await recordAudit({
        actorUserId: job.audit.userId,
        actorAccessTokenId: job.audit.accessTokenId,
        action,
        targetScope: `account:${job.cfAccountId}`,
        summary: failed ? `${job.audit.summary} failed: ${sanitizeUpstreamMessage(error, [job.secret])}` : job.audit.summary,
        status: failed ? 'error' : 'ok',
        cfStatusCode: failed && error instanceof CloudflareApiError ? error.status : null,
        durationMs: Date.now() - started,
        ip: job.audit.ip,
      }).catch((auditErr) => log.error(`audit of ${action} ${job.view.id} failed:`, auditErr));
      finish(job, failed ? (error ?? new Error('The transfer failed')) : undefined);
    })
    .catch((err) => log.error(`closing ${action} ${job.view.id} failed:`, err))
    .finally(() => mine.delete(job.view.id));
}

interface PollResult {
  success?: boolean;
  status?: string;
  error?: string;
  at_bookmark?: string;
  messages?: unknown;
  upload_url?: string;
  filename?: string;
  result?: Record<string, unknown>;
}

/** Background calls run at background priority, so an interactive user is not starved by a long poll. */
const background = (ctx: AccountContext): AccountContext => ({ ...ctx, priority: 'background' });

async function callD1(job: Job, ctx: AccountContext, op: 'export' | 'import', body: Record<string, unknown>): Promise<PollResult> {
  const res = await cfFetch<PollResult>(ctx.auth, d1Path(ctx, job.view.databaseId, `/${op}`), { method: 'POST', body, priority: ctx.priority, timeoutMs: 60_000 });
  alive(job);
  const result = res.result ?? {};
  if (result.status === 'error' || result.success === false) throw new Error(result.error || `D1 reported a failed ${op}`);
  return result;
}

function deadlineError(): Error {
  return new Error(`Gave up waiting for D1 after ${Math.round(d1TransferTiming.maxDurationMs / 60_000)} minutes`);
}

function deadlineCheck(job: Job): void {
  if (Date.now() - job.startedAtMs > d1TransferTiming.maxDurationMs) throw deadlineError();
}

/** Waits one poll interval, after checking the job still has time left. */
async function pause(job: Job): Promise<void> {
  deadlineCheck(job);
  await sleep(d1TransferTiming.pollMs, job.signal);
  alive(job);
}

function assertSignedUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('D1 did not return a transfer URL');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('D1 returned an invalid transfer URL');
  }
  if (url.protocol !== 'https:') throw new Error('D1 returned a transfer URL that is not HTTPS');
  return url.toString();
}

// ---------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------

function describeExport(options: ReturnType<typeof D1ExportSchema.parse>): string {
  const what = options.noData ? 'schema only' : options.noSchema ? 'data only' : 'schema and data';
  const tables = options.tables.length ? `tables ${options.tables.slice(0, 10).join(', ')}${options.tables.length > 10 ? ', …' : ''}` : 'all tables';
  return `${what}, ${tables}`;
}

/** Starts the dump, or (with a bookmark, as after a restart) keeps polling the one already running. */
async function runExport(job: Job, ctx: AccountContext): Promise<void> {
  const dumpOptions = job.dumpOptions && Object.keys(job.dumpOptions).length ? job.dumpOptions : null;
  for (;;) {
    const result = await callD1(job, ctx, 'export', {
      output_format: 'polling',
      ...(dumpOptions ? { dump_options: dumpOptions } : {}),
      ...(job.bookmark ? { current_bookmark: job.bookmark } : {}),
    });
    addMessages(job, result.messages);
    noteBookmark(job, result.at_bookmark);
    if (result.status === 'complete') {
      const done = result.result ?? {};
      job.signedUrlEnc = encryptSecret(assertSignedUrl(done.signed_url), signedUrlAad(job.view.id));
      job.view.filename = typeof done.filename === 'string' && done.filename ? done.filename : `${job.view.databaseName}.sql`;
      return;
    }
    if (!job.bookmark) throw new Error('D1 did not return a bookmark to poll the export with');
    save(job);
    await pause(job);
  }
}

export async function startD1Export(ctx: AccountContext, actor: Actor, databaseId: string, input: D1ExportInput): Promise<D1Transfer> {
  const options = D1ExportSchema.parse(input);
  const name = await databaseName(ctx, databaseId);
  assertIdle(ctx, databaseId);
  const dumpOptions: DumpOptions = {
    ...(options.noData ? { no_data: true } : {}),
    ...(options.noSchema ? { no_schema: true } : {}),
    ...(options.tables.length ? { tables: options.tables } : {}),
  };
  const summary = `D1 ${name} (${databaseId}): export ${describeExport(options)}`;
  const job = createJob(ctx, actor, summary, 'export', databaseId, name, { dumpOptions });
  const bg = background(ctx);
  launch(job, () => runExport(job, bg));
  return viewOf(job);
}

// ---------------------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------------------

function importResult(raw: Record<string, unknown> | undefined): D1ImportResult {
  const r = raw ?? {};
  const meta = (r.meta && typeof r.meta === 'object' ? r.meta : {}) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    numQueries: num(r.num_queries),
    rowsRead: num(meta.rows_read),
    rowsWritten: num(meta.rows_written),
    changes: num(meta.changes),
    sizeAfter: num(meta.size_after),
    durationMs: num(meta.duration),
    finalBookmark: typeof r.final_bookmark === 'string' ? r.final_bookmark : null,
  };
}

async function upload(job: Job, url: string, bytes: Uint8Array, etag: string): Promise<void> {
  const res = await signedFetch(url, {
    method: 'PUT',
    body: bytes as unknown as BodyInit,
    headers: { 'Content-Type': 'application/octet-stream' },
    redirect: 'error',
    signal: AbortSignal.any([AbortSignal.timeout(10 * 60_000), job.signal]),
  });
  alive(job);
  if (!res.ok) throw new Error(`Uploading the SQL file failed (HTTP ${res.status})`);
  const returned = res.headers.get('etag')?.replace(/"/g, '');
  if (returned && returned !== etag) throw new Error('The uploaded file did not arrive intact (checksum mismatch)');
}

async function runImport(job: Job, ctx: AccountContext, bytes: Uint8Array): Promise<void> {
  const etag = createHash('md5').update(bytes).digest('hex');
  const init = await callD1(job, ctx, 'import', { action: 'init', etag });
  addMessages(job, init.messages);
  const filename = typeof init.filename === 'string' && init.filename ? init.filename : null;
  if (!filename) throw new Error('D1 did not return a file name for the upload');
  // No upload URL: D1 already holds a file with this checksum.
  if (init.upload_url) await upload(job, assertSignedUrl(init.upload_url), bytes, etag);
  // Stored before ingest is asked for: after a restart, `importing` without a bookmark means D1 may have started.
  job.view.phase = 'importing';
  save(job);
  await pollImport(job, ctx, await callD1(job, ctx, 'import', { action: 'ingest', etag, filename }));
}

/** Follows an ingested import to its final counts; `first` is the ingest answer, or null when resuming. */
async function pollImport(job: Job, ctx: AccountContext, first: PollResult | null): Promise<void> {
  let result = first;
  for (;;) {
    if (result) {
      addMessages(job, result.messages);
      noteBookmark(job, result.at_bookmark);
      if (result.status === 'complete') {
        job.view.result = importResult(result.result);
        return;
      }
      save(job);
    }
    if (!job.bookmark) throw new Error('D1 did not return a bookmark to poll the import with');
    await pause(job);
    result = await callD1(job, ctx, 'import', { action: 'poll', current_bookmark: job.bookmark });
  }
}

export async function startD1Import(ctx: AccountContext, actor: Actor, databaseId: string, input: D1ImportInput): Promise<D1Transfer> {
  const parsed = D1ImportSchema.parse(input);
  const name = await databaseName(ctx, databaseId);
  if (parsed.confirmName !== name) {
    await recordAudit({
      actorUserId: actor.userId, action: 'd1.import', targetScope: `account:${ctx.cfAccountId}`, status: 'denied', ip: actor.ip ?? null,
      summary: `D1 ${name} (${databaseId}): import ${parsed.filename.slice(0, 120)} — rejected: the typed name did not match`,
    });
    throw new ApiError(400, 'Type the database name exactly to confirm the import', { code: 'confirm_mismatch' });
  }
  assertIdle(ctx, databaseId);
  const bytes = new TextEncoder().encode(parsed.sql);
  const summary = `D1 ${name} (${databaseId}): import ${parsed.filename.slice(0, 120)} (${bytes.byteLength} bytes)`;
  const job = createJob(ctx, actor, summary, 'import', databaseId, name, { filename: parsed.filename, bytes: bytes.byteLength });
  const bg = background(ctx);
  launch(job, () => runImport(job, bg, bytes));
  return viewOf(job);
}

// ---------------------------------------------------------------------------------------
// Restarts
// ---------------------------------------------------------------------------------------

/** The account context a resumed job polls with: the credential it was started with. */
async function resumeContext(job: Job): Promise<AccountContext> {
  const row = job.credentialId ? await getCredentialRow(job.credentialId) : null;
  alive(job);
  if (!row) throw new Error('The server restarted and the credential this transfer ran with is gone; start it again');
  const auth = credentialToAuth(row);
  job.secret = auth.secret;
  return { cfAccountId: job.cfAccountId, name: job.cfAccountId, auth, priority: 'background' };
}

async function resume(job: Job): Promise<void> {
  if (Date.now() - job.startedAtMs > d1TransferTiming.maxDurationMs) throw deadlineError();
  if (job.view.kind === 'import' && job.view.phase === 'uploading') {
    throw new Error('The server restarted while the SQL file was uploading, so nothing was imported; start the import again');
  }
  if (job.view.kind === 'import' && !job.bookmark) {
    throw new Error('The server restarted while D1 was starting the import; check the database before importing again');
  }
  const ctx = await resumeContext(job);
  // An export without a bookmark never got an answer from D1: starting it again is safe, it only reads.
  if (job.view.kind === 'export') return runExport(job, ctx);
  return pollImport(job, ctx, null);
}

/**
 * Picks up the jobs an earlier process left running (server start): exports and ingesting imports keep polling from
 * their last bookmark; imports that were still uploading are closed as failed. Returns how many jobs were picked up.
 */
export function resumeD1Transfers(): number {
  prune();
  const rows = db.select().from(d1Transfers).where(eq(d1Transfers.status, 'running')).all();
  let picked = 0;
  for (const row of rows) {
    if (active.has(row.id)) continue;
    const job = fromRow(row);
    launch(job, () => resume(job));
    picked++;
  }
  return picked;
}

/**
 * Lets go of this process's runners without closing their jobs, as a process that dies does: they stop polling at
 * once and their jobs stay `running` for `resumeD1Transfers`.
 */
export function suspendD1Transfers(): void {
  lifecycle.abort();
  lifecycle = new AbortController();
  active = new Set();
}

// ---------------------------------------------------------------------------------------
// Reading jobs
// ---------------------------------------------------------------------------------------

function jobFor(ctx: AccountContext, databaseId: string, id: string): Job {
  prune();
  const row = db.select().from(d1Transfers).where(eq(d1Transfers.id, id)).get();
  if (!row || row.cfAccountId !== ctx.cfAccountId || row.databaseId !== databaseId) throw new ApiError(404, 'Transfer not found');
  return fromRow(row);
}

export function getD1Transfer(ctx: AccountContext, databaseId: string, id: string): D1Transfer {
  return viewOf(jobFor(ctx, databaseId, id));
}

/** Transfers of a database this server still remembers, newest first. */
export function listD1Transfers(ctx: AccountContext, databaseId: string): D1Transfer[] {
  prune();
  return db.select().from(d1Transfers)
    .where(and(eq(d1Transfers.cfAccountId, ctx.cfAccountId), eq(d1Transfers.databaseId, databaseId)))
    .orderBy(desc(d1Transfers.startedAt), desc(sql`rowid`))
    .all()
    .map((row) => viewOf(fromRow(row)));
}

/** The finished dump, streamed from Cloudflare's signed URL. */
export async function openD1Export(ctx: AccountContext, databaseId: string, id: string) {
  const job = jobFor(ctx, databaseId, id);
  if (job.view.kind !== 'export' || !job.signedUrlEnc) throw new ApiError(409, 'This export has no file to download yet');
  let url: string;
  try {
    url = decryptSecret(job.signedUrlEnc, signedUrlAad(job.view.id));
  } catch {
    throw new ApiError(409, 'The export link can no longer be read; export again');
  }
  const res = await signedFetch(url, { redirect: 'error', signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new ApiError(502, res.status === 403 || res.status === 404 ? 'The export link has expired; export again' : `Downloading the export failed (HTTP ${res.status})`);
  }
  const length = Number(res.headers.get('content-length'));
  return {
    body: res.body,
    filename: job.view.filename ?? `${job.view.databaseName}.sql`,
    size: res.headers.has('content-length') && Number.isFinite(length) ? length : null,
  };
}

/** Stops every runner and forgets every job (tests). */
export function resetD1Transfers(): void {
  suspendD1Transfers();
  sqlite.run('DELETE FROM d1_transfers');
}
