import type {
  CreateLogpushJobInput, InstantLogEvent, InstantLogsQuery, LogpushDestinationCheck, LogpushField, LogpushJob, LogpushJobList, LogpushScope,
  UpdateLogpushJobInput,
} from '@flarehub/shared';
import {
  CreateLogpushJobSchema, datasetsFor, destinationType, INSTANT_LOG_FIELDS, InstantLogsQuerySchema, needsOwnershipChallenge, redactDestination,
  scrubDestinationSecrets, UpdateLogpushJobSchema,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch, type CfAuth } from '../cloudflare/client';
import type { RequestPriority } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { auditedWrite, seg, type AccountContext } from './dev-platform';
import type { TailSource } from './worker-tail';
import type { Actor, ZoneContext } from './zone-context';

/**
 * Logpush jobs of a zone or an account, and a zone's Instant Logs. A job's `destination_conf` often holds credentials
 * (S3 keys, SAS signatures, API tokens in `header_*` parameters): it never leaves the server unredacted, and its
 * secrets are scrubbed from Cloudflare's error messages and from audit summaries too. Editing a job reads the stored
 * destination here, so the browser never needs it back.
 */

/** Where jobs live: a zone or an account, with what is needed to call Cloudflare there. */
export interface LogpushTarget {
  scope: LogpushScope;
  auth: CfAuth;
  priority: RequestPriority;
  /** `/zones/<id>` or `/accounts/<id>`. */
  base: string;
  /** Audit target, `zone:<id>` or `account:<id>`. */
  targetScope: string;
}

export const zoneTarget = (ctx: ZoneContext): LogpushTarget => ({
  scope: 'zone', auth: ctx.auth, priority: ctx.priority, base: `/zones/${seg('zoneId', ctx.zone.cfZoneId)}`, targetScope: `zone:${ctx.zone.cfZoneId}`,
});

export const accountTarget = (ctx: AccountContext): LogpushTarget => ({
  scope: 'account', auth: ctx.auth, priority: ctx.priority, base: `/accounts/${seg('accountId', ctx.cfAccountId)}`, targetScope: `account:${ctx.cfAccountId}`,
});

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {});

/** Fields and options of the deprecated `logpull_options` string (`fields=A,B&timestamps=rfc3339&sample=0.1`). */
function legacyOptions(raw: unknown): URLSearchParams {
  const text = str(raw);
  if (!text) return new URLSearchParams();
  return new URLSearchParams(text.replace(/^\?/, ''));
}

export function serializeJob(raw: unknown): LogpushJob | null {
  const r = obj(raw);
  const id = num(r.id);
  if (id === null) return null;
  const conf = str(r.destination_conf) ?? '';
  const output = obj(r.output_options);
  const legacy = legacyOptions(r.logpull_options);
  const fields = Array.isArray(output.field_names)
    ? output.field_names.filter((field): field is string => typeof field === 'string')
    : (legacy.get('fields') ?? '').split(',').map((field) => field.trim()).filter(Boolean);
  const errorMessage = str(r.error_message);
  return {
    id,
    name: str(r.name),
    dataset: str(r.dataset) ?? 'http_requests',
    enabled: r.enabled === true,
    destination: redactDestination(conf),
    destinationType: destinationType(conf),
    fields,
    outputType: str(output.output_type),
    timestampFormat: str(output.timestamp_format) ?? legacy.get('timestamps'),
    sampleRate: num(output.sample_rate) ?? (legacy.get('sample') ? Number(legacy.get('sample')) : null),
    filter: str(r.filter),
    frequency: r.frequency === 'high' || r.frequency === 'low' ? r.frequency : null,
    maxUploadBytes: num(r.max_upload_bytes),
    maxUploadIntervalSeconds: num(r.max_upload_interval_seconds),
    maxUploadRecords: num(r.max_upload_records),
    lastComplete: str(r.last_complete),
    lastError: str(r.last_error),
    errorMessage: errorMessage && conf ? scrubDestinationSecrets(errorMessage, conf) : errorMessage,
  };
}

/** Runs a Cloudflare call whose error message may quote a destination, with that destination's secrets scrubbed out. */
async function scrubbing<T>(destinations: Array<string | null | undefined>, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof CloudflareApiError)) throw err;
    const clean = (text: string) => destinations.reduce<string>((out, conf) => (conf ? scrubDestinationSecrets(out, conf) : out), text);
    throw new CloudflareApiError(clean(err.message), err.status, err.errors.map((item) => ({ ...item, message: clean(item.message) })));
  }
}

const jobsPath = (target: LogpushTarget, suffix = '') => `${target.base}/logpush/jobs${suffix}`;
const jobPath = (target: LogpushTarget, id: number) => jobsPath(target, `/${id}`);
const label = (job: { name?: string | null; id?: number; dataset?: string }) => job.name || (job.id ? `#${job.id}` : job.dataset ?? 'job');

function assertDataset(target: LogpushTarget, dataset: string): void {
  if (!datasetsFor(target.scope).includes(dataset as never)) {
    throw new ApiError(400, `${dataset} is not a ${target.scope} dataset`, { code: 'dataset_scope' });
  }
}

/** The jobs, or `available: false` with Cloudflare's reason when the zone or account cannot use Logpush. */
export async function listJobs(target: LogpushTarget): Promise<LogpushJobList> {
  try {
    const res = await cfFetch<unknown[]>(target.auth, jobsPath(target), { priority: target.priority });
    const jobs = (Array.isArray(res.result) ? res.result : []).map(serializeJob).filter((job): job is LogpushJob => job !== null);
    return { available: true, jobs: jobs.sort((a, b) => a.id - b.id) };
  } catch (err) {
    if (err instanceof CloudflareApiError && (err.status === 403 || err.status === 401)) {
      return { available: false, reason: sanitizeUpstreamMessage(err, [target.auth.secret]), jobs: [] };
    }
    throw err;
  }
}

async function readRawJob(target: LogpushTarget, id: number): Promise<Raw> {
  try {
    const res = await cfFetch<unknown>(target.auth, jobPath(target, id), { priority: target.priority });
    if (res.result && typeof res.result === 'object') return res.result as Raw;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Logpush job not found');
    throw err;
  }
  throw new ApiError(404, 'Logpush job not found');
}

export async function getJob(target: LogpushTarget, id: number): Promise<LogpushJob> {
  const job = serializeJob(await readRawJob(target, id));
  if (!job) throw new ApiError(404, 'Logpush job not found');
  return job;
}

/** Fields a dataset offers, with Cloudflare's description of each. */
export async function listFields(target: LogpushTarget, dataset: string): Promise<LogpushField[]> {
  assertDataset(target, dataset);
  const res = await cfFetch<unknown>(target.auth, `${target.base}/logpush/datasets/${seg('dataset', dataset)}/fields`, { priority: target.priority });
  return Object.entries(obj(res.result)).map(([name, description]) => ({ name, description: typeof description === 'string' ? description : '' }));
}

/** Whether Cloudflare can push to a destination, whether it needs an ownership challenge, and whether a job already uses it. */
export async function checkDestination(target: LogpushTarget, destination: string): Promise<LogpushDestinationCheck> {
  return scrubbing([destination], async () => {
    const [validity, existing] = await Promise.all([
      cfFetch<unknown>(target.auth, `${target.base}/logpush/validate/destination`, { priority: target.priority, method: 'POST', body: { destination_conf: destination } }),
      cfFetch<unknown>(target.auth, `${target.base}/logpush/validate/destination/exists`, { priority: target.priority, method: 'POST', body: { destination_conf: destination } })
        .catch((err: unknown) => {
          // Only a hint for the form; a token that cannot ask still gets its answer from the job create.
          if (err instanceof CloudflareApiError) return null;
          throw err;
        }),
    ]);
    const v = obj(validity.result);
    const message = str(v.message);
    return {
      valid: v.valid === true,
      message: message ? scrubDestinationSecrets(message, destination) : null,
      ownershipRequired: needsOwnershipChallenge(destination),
      exists: obj(existing?.result).exists === true,
    };
  });
}

/** Makes Cloudflare write a challenge file to the destination; the token in it proves the destination is yours. */
export async function requestOwnership(target: LogpushTarget, actor: Actor, destination: string) {
  return auditedWrite(
    { actor, action: 'logpush.ownership.request', targetScope: target.targetScope, secret: target.auth.secret,
      summary: `Asked Cloudflare to write a Logpush ownership challenge to ${redactDestination(destination)}` },
    () => scrubbing([destination], async () => {
      const r = obj((await cfFetch<unknown>(target.auth, `${target.base}/logpush/ownership`, { priority: target.priority, method: 'POST', body: { destination_conf: destination } })).result);
      const message = str(r.message);
      return { filename: str(r.filename), message: message ? scrubDestinationSecrets(message, destination) : null, valid: r.valid === true };
    })
  );
}

export async function validateOwnership(target: LogpushTarget, destination: string, challenge: string): Promise<{ valid: boolean }> {
  return scrubbing([destination], async () => {
    const r = obj((await cfFetch<unknown>(target.auth, `${target.base}/logpush/ownership/validate`, {
      priority: target.priority, method: 'POST', body: { destination_conf: destination, ownership_challenge: challenge },
    })).result);
    return { valid: r.valid === true };
  });
}

type JobOptions = Omit<ReturnType<typeof UpdateLogpushJobSchema.parse>, 'destination' | 'ownershipChallenge'>;

/** `output_options` with FlareHub's choices laid over what the job has (options FlareHub does not edit are kept). */
function outputOptions(options: JobOptions, current: Raw = {}): Raw | undefined {
  const next: Raw = { ...current };
  if (options.fields) next.field_names = options.fields;
  if (options.outputType) next.output_type = options.outputType;
  if (options.timestampFormat) next.timestamp_format = options.timestampFormat;
  if (options.sampleRate !== undefined) next.sample_rate = options.sampleRate;
  return Object.keys(next).length ? next : undefined;
}

function batchLimits(options: JobOptions): Raw {
  return {
    ...(options.maxUploadBytes !== undefined ? { max_upload_bytes: options.maxUploadBytes } : {}),
    ...(options.maxUploadIntervalSeconds !== undefined ? { max_upload_interval_seconds: options.maxUploadIntervalSeconds } : {}),
    ...(options.maxUploadRecords !== undefined ? { max_upload_records: options.maxUploadRecords } : {}),
  };
}

export async function createJob(target: LogpushTarget, actor: Actor, input: CreateLogpushJobInput): Promise<LogpushJob> {
  const parsed = CreateLogpushJobSchema.parse(input);
  assertDataset(target, parsed.dataset);
  const destination = redactDestination(parsed.destination);
  const body = {
    dataset: parsed.dataset,
    destination_conf: parsed.destination,
    enabled: parsed.enabled,
    ...(parsed.name ? { name: parsed.name } : {}),
    ...(parsed.ownershipChallenge ? { ownership_challenge: parsed.ownershipChallenge } : {}),
    ...(parsed.filter ? { filter: parsed.filter } : {}),
    output_options: outputOptions(parsed),
    ...batchLimits(parsed),
  };
  return auditedWrite(
    { actor, action: 'logpush.job.create', targetScope: target.targetScope, secret: target.auth.secret,
      summary: `Created Logpush job ${label(parsed)} (${parsed.dataset} → ${destination}, ${parsed.fields.length} fields, ${parsed.enabled ? 'enabled' : 'disabled'})` },
    () => scrubbing([parsed.destination], async () => {
      const created = serializeJob((await cfFetch<unknown>(target.auth, jobsPath(target), { priority: target.priority, method: 'POST', body })).result);
      if (!created) throw new ApiError(502, 'Cloudflare did not return the new Logpush job');
      return created;
    })
  );
}

/** Changes a job; what the change leaves out keeps its current value, the stored destination included. */
export async function updateJob(target: LogpushTarget, actor: Actor, id: number, input: UpdateLogpushJobInput): Promise<LogpushJob> {
  const parsed = UpdateLogpushJobSchema.parse(input);
  const raw = await readRawJob(target, id);
  const current = serializeJob(raw);
  if (!current) throw new ApiError(404, 'Logpush job not found');
  const currentConf = str(raw.destination_conf) ?? '';
  const body: Raw = {
    destination_conf: parsed.destination ?? currentConf,
    enabled: parsed.enabled ?? current.enabled,
    ...(parsed.name !== undefined ? { name: parsed.name } : current.name ? { name: current.name } : {}),
    ...(parsed.ownershipChallenge ? { ownership_challenge: parsed.ownershipChallenge } : {}),
    // An empty filter removes it.
    ...(parsed.filter !== undefined ? { filter: parsed.filter } : current.filter ? { filter: current.filter } : {}),
    ...(outputOptions(parsed, obj(raw.output_options)) ? { output_options: outputOptions(parsed, obj(raw.output_options)) } : {}),
    ...batchLimits(parsed),
  };
  const changes = [
    parsed.enabled !== undefined && parsed.enabled !== current.enabled && (parsed.enabled ? 'enabled' : 'disabled'),
    parsed.name !== undefined && parsed.name !== (current.name ?? '') && `name ${parsed.name || '(none)'}`,
    parsed.destination !== undefined && parsed.destination !== currentConf && `destination ${redactDestination(parsed.destination)}`,
    parsed.fields && `${parsed.fields.length} fields`,
    parsed.filter !== undefined && parsed.filter !== (current.filter ?? '') && (parsed.filter ? 'filter changed' : 'filter removed'),
    (parsed.outputType || parsed.timestampFormat || parsed.sampleRate !== undefined) && 'output options',
    Object.keys(batchLimits(parsed)).length > 0 && 'batch limits',
  ].filter(Boolean).join('; ') || 'no visible change';
  return auditedWrite(
    { actor, action: 'logpush.job.update', targetScope: target.targetScope, secret: target.auth.secret, summary: `Logpush job ${label(current)} (${current.dataset}): ${changes}` },
    () => scrubbing([currentConf, parsed.destination], async () =>
      serializeJob((await cfFetch<unknown>(target.auth, jobPath(target, id), { priority: target.priority, method: 'PUT', body })).result) ?? current)
  );
}

export async function deleteJob(target: LogpushTarget, actor: Actor, id: number): Promise<void> {
  const current = await getJob(target, id);
  await auditedWrite(
    { actor, action: 'logpush.job.delete', targetScope: target.targetScope, secret: target.auth.secret,
      summary: `Deleted Logpush job ${label(current)} (${current.dataset} → ${current.destination})` },
    () => cfFetch(target.auth, jobPath(target, id), { priority: target.priority, method: 'DELETE' })
  );
}

// =======================================================================================
// Instant Logs
// =======================================================================================

/**
 * An Instant Logs session hands out a WebSocket address that streams the zone's requests as JSON lines. Whoever holds
 * the address can read the stream, so it never reaches the browser: FlareHub connects and relays (see the route).
 */
export type InstantLogsConnector = (url: string) => TailSource;

const websocketConnector: InstantLogsConnector = (url) => {
  const socket = new WebSocket(url);
  const events: Array<(raw: unknown) => void> = [];
  const closes: Array<(reason: string) => void> = [];
  let closed = false;
  const finish = (reason: string) => {
    if (closed) return;
    closed = true;
    for (const listener of closes) listener(reason);
  };
  socket.addEventListener('message', async (message) => {
    const text = typeof message.data === 'string' ? message.data : await new Response(message.data as Blob).text();
    // One message may hold several JSON lines.
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        for (const listener of events) listener(parsed);
      } catch {
        // Not a log line.
      }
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

let connector: InstantLogsConnector = websocketConnector;

/** Replaces how Instant Logs sockets are opened (demo mode and tests have no Cloudflare to connect to). */
export function setInstantLogsConnector(next: InstantLogsConnector | null): void {
  connector = next ?? websocketConnector;
}

/** Cloudflare's filter for the live view's choices. */
export function instantLogsFilter(query: ReturnType<typeof InstantLogsQuerySchema.parse>): string {
  const conditions = [
    query.host && { key: 'ClientRequestHost', operator: query.host.includes('*') ? 'contains' : 'eq', value: query.host.replaceAll('*', '') },
    query.path && { key: 'ClientRequestURI', operator: 'contains', value: query.path },
    query.minStatus && { key: 'EdgeResponseStatus', operator: 'geq', value: query.minStatus * 100 },
  ].filter(Boolean);
  return conditions.length ? JSON.stringify({ where: { and: conditions } }) : '';
}

const MAX_TEXT = 2048;
const text = (value: unknown) => {
  const out = str(value);
  return out && out.length > MAX_TEXT ? `${out.slice(0, MAX_TEXT)}…` : out;
};

/** One Instant Logs line as an InstantLogEvent; null when it is not a request. */
export function normalizeInstantLog(raw: unknown): InstantLogEvent | null {
  const r = obj(raw);
  if (!('ClientRequestHost' in r) && !('RayID' in r)) return null;
  const started = r.EdgeStartTimestamp;
  // Cloudflare sends nanoseconds, seconds or RFC 3339 depending on the timestamp format.
  const timestamp = typeof started === 'number'
    ? (started > 1e17 ? Math.round(started / 1e6) : started > 1e11 ? started : started * 1000)
    : typeof started === 'string' && !Number.isNaN(Date.parse(started)) ? Date.parse(started) : Date.now();
  return {
    timestamp,
    rayId: text(r.RayID),
    clientIp: text(r.ClientIP),
    country: text(r.ClientCountry)?.toUpperCase() ?? null,
    method: text(r.ClientRequestMethod) ?? 'GET',
    host: text(r.ClientRequestHost) ?? '',
    path: text(r.ClientRequestURI) ?? '/',
    status: num(r.EdgeResponseStatus),
    bytes: num(r.EdgeResponseBytes),
    cacheStatus: text(r.CacheCacheStatus),
    userAgent: text(r.ClientRequestUserAgent),
    colo: text(r.EdgeColoCode),
    securityAction: text(r.SecurityAction),
  };
}

export interface InstantLogsSession {
  id: string;
  source: TailSource;
}

/** Sessions of the zone (their WebSocket addresses left out). */
export async function listInstantLogSessions(ctx: ZoneContext) {
  const res = await cfFetch<unknown[]>(ctx.auth, `${zoneTarget(ctx).base}/logpush/edge/jobs`, { priority: ctx.priority });
  return (Array.isArray(res.result) ? res.result : []).map((item) => {
    const r = obj(item);
    return { sessionId: str(r.session_id), fields: str(r.fields), filter: str(r.filter), sample: num(r.sample) };
  });
}

/** Starts an Instant Logs session and connects to it. Audited: the stream carries visitors' addresses and URLs. */
export async function startInstantLogs(ctx: ZoneContext, actor: Actor, query: InstantLogsQuery): Promise<InstantLogsSession> {
  const parsed = InstantLogsQuerySchema.parse(query);
  const filter = instantLogsFilter(parsed);
  const created = await auditedWrite(
    { actor, action: 'logpush.instant_logs.start', targetScope: `zone:${ctx.zone.cfZoneId}`, secret: ctx.auth.secret,
      summary: `Started Instant Logs on ${ctx.zone.name} (sample 1/${parsed.sample}${filter ? ', filtered' : ''})` },
    async () => obj((await cfFetch<unknown>(ctx.auth, `${zoneTarget(ctx).base}/logpush/edge/jobs`, {
      priority: ctx.priority, method: 'POST', body: { fields: INSTANT_LOG_FIELDS.join(','), sample: parsed.sample, filter },
    })).result)
  );
  const url = str(created.destination_conf);
  if (!url || !/^wss:\/\//.test(url)) throw new ApiError(502, 'Cloudflare did not return an Instant Logs session to connect to');
  return { id: str(created.session_id) ?? 'session', source: connector(url) };
}
