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
 * Imports and exports both block the database for their duration. Jobs live in memory: a restart forgets them (the
 * job at Cloudflare is cancelled once nobody polls it).
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  D1ExportSchema, D1ImportSchema, type D1ExportInput, type D1ImportInput, type D1ImportResult, type D1Transfer, type D1TransferKind,
} from '@flarehub/shared';
import { recordAudit } from '../audit/logger';
import { cfFetch, CloudflareApiError } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, seg, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Transport for the signed upload and download URLs (outside the Cloudflare API); the demo swaps in its fake. */
let transferFetch: FetchLike | null = null;
export function setTransferFetch(fn: FetchLike | null): void {
  transferFetch = fn;
}
const signedFetch: FetchLike = (input, init) => (transferFetch ?? ((url, options) => fetch(url, options)))(input, init);

/** Poll interval and the longest a job may run; tests shorten the interval. */
export const d1TransferTiming = { pollMs: 1_000, maxDurationMs: 30 * 60_000 };
/** Finished jobs stay visible this long (Cloudflare's export URL is valid for an hour). */
const KEEP_FINISHED_MS = 55 * 60_000;
const MAX_JOBS = 200;
const MAX_MESSAGES = 200;

interface Job {
  view: D1Transfer;
  cfAccountId: string;
  /** Signed URL of a finished export; never sent to the browser. */
  signedUrl: string | null;
  finishedAtMs: number | null;
}

const jobs = new Map<string, Job>();

function prune(): void {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.finishedAtMs !== null && now - job.finishedAtMs > KEEP_FINISHED_MS) jobs.delete(id);
  }
  while (jobs.size > MAX_JOBS) {
    const oldest = [...jobs.entries()].find(([, job]) => job.finishedAtMs !== null);
    if (!oldest) break;
    jobs.delete(oldest[0]);
  }
}

const viewOf = (job: Job): D1Transfer => ({ ...job.view, messages: [...job.view.messages], downloadable: Boolean(job.signedUrl) });

const d1Path = (ctx: AccountContext, databaseId: string, sub = '') => accountPath(ctx, `/d1/database/${seg('databaseId', databaseId)}${sub}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
  const busy = [...jobs.values()].find((job) => job.cfAccountId === ctx.cfAccountId && job.view.databaseId === databaseId && job.view.status === 'running');
  if (busy) {
    throw new ApiError(409, `An ${busy.view.kind} of this database is still running`, { code: 'transfer_running', transfer: viewOf(busy) });
  }
}

function createJob(ctx: AccountContext, kind: D1TransferKind, databaseId: string, name: string, extra: Partial<D1Transfer> = {}): Job {
  prune();
  const job: Job = {
    cfAccountId: ctx.cfAccountId,
    signedUrl: null,
    finishedAtMs: null,
    view: {
      id: randomUUID(), kind, databaseId, databaseName: name, status: 'running', phase: kind === 'export' ? 'exporting' : 'uploading',
      messages: [], startedAt: new Date().toISOString(), finishedAt: null, error: null, filename: null, bytes: null,
      atBookmark: null, result: null, downloadable: false, ...extra,
    },
  };
  jobs.set(job.view.id, job);
  return job;
}

function addMessages(job: Job, raw: unknown): void {
  if (!Array.isArray(raw)) return;
  for (const line of raw) if (typeof line === 'string' && line.trim()) job.view.messages.push(line);
  if (job.view.messages.length > MAX_MESSAGES) job.view.messages.splice(0, job.view.messages.length - MAX_MESSAGES);
}

function finish(job: Job, ctx: AccountContext, err?: unknown): void {
  job.view.phase = 'done';
  job.view.finishedAt = new Date().toISOString();
  job.finishedAtMs = Date.now();
  if (err === undefined) {
    job.view.status = 'complete';
  } else {
    job.view.status = 'error';
    job.view.error = sanitizeUpstreamMessage(err, [ctx.auth.secret]) || 'The transfer failed';
  }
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

async function callD1(ctx: AccountContext, databaseId: string, op: 'export' | 'import', body: Record<string, unknown>): Promise<PollResult> {
  const res = await cfFetch<PollResult>(ctx.auth, d1Path(ctx, databaseId, `/${op}`), { method: 'POST', body, priority: ctx.priority, timeoutMs: 60_000 });
  const result = res.result ?? {};
  if (result.status === 'error' || result.success === false) throw new Error(result.error || `D1 reported a failed ${op}`);
  return result;
}

function deadlineCheck(started: number): void {
  if (Date.now() - started > d1TransferTiming.maxDurationMs) throw new Error('Gave up waiting for D1 after 30 minutes');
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

async function runExport(job: Job, ctx: AccountContext, options: ReturnType<typeof D1ExportSchema.parse>): Promise<void> {
  const started = Date.now();
  const dumpOptions = {
    ...(options.noData ? { no_data: true } : {}),
    ...(options.noSchema ? { no_schema: true } : {}),
    ...(options.tables.length ? { tables: options.tables } : {}),
  };
  let bookmark: string | undefined;
  for (;;) {
    const result = await callD1(ctx, job.view.databaseId, 'export', {
      output_format: 'polling',
      ...(Object.keys(dumpOptions).length ? { dump_options: dumpOptions } : {}),
      ...(bookmark ? { current_bookmark: bookmark } : {}),
    });
    addMessages(job, result.messages);
    if (typeof result.at_bookmark === 'string' && result.at_bookmark) {
      bookmark = result.at_bookmark;
      job.view.atBookmark ??= bookmark;
    }
    if (result.status === 'complete') {
      const done = result.result ?? {};
      job.signedUrl = assertSignedUrl(done.signed_url);
      job.view.filename = typeof done.filename === 'string' && done.filename ? done.filename : `${job.view.databaseName}.sql`;
      return;
    }
    if (!bookmark) throw new Error('D1 did not return a bookmark to poll the export with');
    deadlineCheck(started);
    await sleep(d1TransferTiming.pollMs);
  }
}

export async function startD1Export(ctx: AccountContext, actor: Actor, databaseId: string, input: D1ExportInput): Promise<D1Transfer> {
  const options = D1ExportSchema.parse(input);
  const name = await databaseName(ctx, databaseId);
  assertIdle(ctx, databaseId);
  const job = createJob(ctx, 'export', databaseId, name);
  const bg = background(ctx);
  void auditedWrite(
    { actor, action: 'd1.export', targetScope: `account:${ctx.cfAccountId}`, summary: `D1 ${name} (${databaseId}): export ${describeExport(options)}`, secret: ctx.auth.secret },
    () => runExport(job, bg, options),
  ).then(() => finish(job, ctx), (err) => finish(job, ctx, err));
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

async function upload(url: string, bytes: Uint8Array, etag: string): Promise<void> {
  const res = await signedFetch(url, {
    method: 'PUT',
    body: bytes as unknown as BodyInit,
    headers: { 'Content-Type': 'application/octet-stream' },
    redirect: 'error',
    signal: AbortSignal.timeout(10 * 60_000),
  });
  if (!res.ok) throw new Error(`Uploading the SQL file failed (HTTP ${res.status})`);
  const returned = res.headers.get('etag')?.replace(/"/g, '');
  if (returned && returned !== etag) throw new Error('The uploaded file did not arrive intact (checksum mismatch)');
}

async function runImport(job: Job, ctx: AccountContext, bytes: Uint8Array): Promise<void> {
  const started = Date.now();
  const etag = createHash('md5').update(bytes).digest('hex');
  const init = await callD1(ctx, job.view.databaseId, 'import', { action: 'init', etag });
  addMessages(job, init.messages);
  const filename = typeof init.filename === 'string' && init.filename ? init.filename : null;
  if (!filename) throw new Error('D1 did not return a file name for the upload');
  // No upload URL: D1 already holds a file with this checksum.
  if (init.upload_url) await upload(assertSignedUrl(init.upload_url), bytes, etag);
  job.view.phase = 'importing';
  let result = await callD1(ctx, job.view.databaseId, 'import', { action: 'ingest', etag, filename });
  for (;;) {
    addMessages(job, result.messages);
    if (typeof result.at_bookmark === 'string' && result.at_bookmark) job.view.atBookmark ??= result.at_bookmark;
    if (result.status === 'complete') {
      job.view.result = importResult(result.result);
      return;
    }
    const bookmark = result.at_bookmark ?? job.view.atBookmark;
    if (!bookmark) throw new Error('D1 did not return a bookmark to poll the import with');
    deadlineCheck(started);
    await sleep(d1TransferTiming.pollMs);
    result = await callD1(ctx, job.view.databaseId, 'import', { action: 'poll', current_bookmark: bookmark });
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
  const job = createJob(ctx, 'import', databaseId, name, { filename: parsed.filename, bytes: bytes.byteLength });
  const bg = background(ctx);
  void auditedWrite(
    {
      actor, action: 'd1.import', targetScope: `account:${ctx.cfAccountId}`, secret: ctx.auth.secret,
      summary: `D1 ${name} (${databaseId}): import ${parsed.filename.slice(0, 120)} (${bytes.byteLength} bytes)`,
    },
    () => runImport(job, bg, bytes),
  ).then(() => finish(job, ctx), (err) => finish(job, ctx, err));
  return viewOf(job);
}

// ---------------------------------------------------------------------------------------
// Reading jobs
// ---------------------------------------------------------------------------------------

function jobFor(ctx: AccountContext, databaseId: string, id: string): Job {
  prune();
  const job = jobs.get(id);
  if (!job || job.cfAccountId !== ctx.cfAccountId || job.view.databaseId !== databaseId) throw new ApiError(404, 'Transfer not found');
  return job;
}

export function getD1Transfer(ctx: AccountContext, databaseId: string, id: string): D1Transfer {
  return viewOf(jobFor(ctx, databaseId, id));
}

/** Transfers of a database this server still remembers, newest first. */
export function listD1Transfers(ctx: AccountContext, databaseId: string): D1Transfer[] {
  prune();
  return [...jobs.values()]
    .filter((job) => job.cfAccountId === ctx.cfAccountId && job.view.databaseId === databaseId)
    .map(viewOf)
    .reverse();
}

/** The finished dump, streamed from Cloudflare's signed URL. */
export async function openD1Export(ctx: AccountContext, databaseId: string, id: string) {
  const job = jobFor(ctx, databaseId, id);
  if (job.view.kind !== 'export' || !job.signedUrl) throw new ApiError(409, 'This export has no file to download yet');
  const res = await signedFetch(job.signedUrl, { redirect: 'error', signal: AbortSignal.timeout(10 * 60_000) });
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

/** Forgets every job (tests). */
export function resetD1Transfers(): void {
  jobs.clear();
}
