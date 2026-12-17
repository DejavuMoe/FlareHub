import type {
  CreateWorkerDeploymentInput, WorkerAnalytics, WorkerAnalyticsPoint, WorkerAnalyticsRange, WorkerAnalyticsTotals, WorkerDeploymentView,
  WorkerVersionAnalytics, WorkerVersionDetail,
} from '@flarehub/shared';
import { CreateWorkerDeploymentSchema } from '@flarehub/shared';
import { cfFetch, cfGraphql, CloudflareApiError } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, redactBinding, seg, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Worker versions, gradual deployments and invocation analytics.
 *
 * - A version's detail (`GET …/workers/scripts/{script_name}/versions/{version_id}`) pins bindings, the compatibility
 *   date and flags and the handlers its code exports. Secret bindings keep their name and type only.
 * - A deployment (`POST …/deployments`, strategy `percentage`) sends traffic to one version, or splits it between two
 *   whose shares add up to 100. Promotion and rollback are deployments too; every one is audited with the versions'
 *   numbers ("Deployed storefront-api: v14 10%, v13 90%").
 * - Analytics read the GraphQL Analytics API's account-scoped `workersInvocationsAdaptive` dataset, broken down by
 *   hour and by `scriptVersion`. Cloudflare hands Workers metrics out in windows of at most a week, so a 30-day range
 *   is asked for as aliased weekly windows in one request. CPU quantiles of several rows (versions, weeks or the
 *   hours of a day) are merged as their request-weighted mean: close, but not an exact quantile of the whole.
 */

type Raw = Record<string, any>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {});
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

const scriptPath = (ctx: AccountContext, scriptName: string, sub = '') =>
  accountPath(ctx, `/workers/scripts/${seg('scriptName', scriptName)}${sub}`);
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;

// =======================================================================================
// Versions
// =======================================================================================

export function serializeVersionDetail(raw: unknown): WorkerVersionDetail | null {
  const v = obj(raw);
  const id = str(v.id);
  if (!id) return null;
  const meta = obj(v.metadata);
  const annotations = obj(v.annotations ?? meta.annotations);
  const resources = obj(v.resources);
  const script = obj(resources.script);
  const runtime = obj(resources.script_runtime);
  return {
    id,
    number: num(v.number),
    createdOn: str(meta.created_on),
    authorEmail: str(meta.author_email),
    source: str(meta.source),
    message: str(annotations['workers/message']),
    tag: str(annotations['workers/tag']),
    triggeredBy: str(annotations['workers/triggered_by']),
    compatibilityDate: str(runtime.compatibility_date),
    compatibilityFlags: strings(runtime.compatibility_flags),
    usageModel: str(runtime.usage_model),
    handlers: strings(script.handlers),
    etag: str(script.etag),
    bindings: (Array.isArray(resources.bindings) ? resources.bindings : []).map(redactBinding),
  };
}

export async function getVersion(ctx: AccountContext, scriptName: string, versionId: string): Promise<WorkerVersionDetail> {
  let version: WorkerVersionDetail | null = null;
  try {
    const res = await cfFetch<unknown>(ctx.auth, scriptPath(ctx, scriptName, `/versions/${seg('versionId', versionId)}`), { priority: ctx.priority });
    version = serializeVersionDetail(res.result);
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, `Version ${versionId} does not exist on Worker ${scriptName}`);
    throw err;
  }
  if (!version) throw new ApiError(404, `Version ${versionId} does not exist on Worker ${scriptName}`);
  return version;
}

// =======================================================================================
// Deployments
// =======================================================================================

export function serializeDeployment(raw: unknown): WorkerDeploymentView {
  const d = obj(raw);
  const annotations = obj(d.annotations);
  return {
    id: str(d.id) ?? '',
    createdOn: str(d.created_on),
    source: str(d.source),
    strategy: str(d.strategy),
    authorEmail: str(d.author_email),
    message: str(annotations['workers/message']),
    triggeredBy: str(annotations['workers/triggered_by']),
    versions: (Array.isArray(d.versions) ? d.versions : []).map((entry: unknown) => {
      const version = obj(entry);
      return { versionId: str(version.version_id) ?? '', percentage: num(version.percentage) ?? 0 };
    }),
  };
}

const INTENT_LABEL = { gradual: 'gradual rollout', promote: 'promotion', rollback: 'rollback' } as const;

/**
 * Deploys one version at 100% or splits traffic between two. Both versions are read first: an unknown id answers 404
 * before anything changes, and the audit entry names versions by number.
 */
export async function createDeployment(ctx: AccountContext, actor: Actor, scriptName: string, input: CreateWorkerDeploymentInput) {
  const parsed = CreateWorkerDeploymentSchema.parse(input);
  const versions = await Promise.all(parsed.versions.map(async (entry) => ({ ...entry, version: await getVersion(ctx, scriptName, entry.versionId) })));
  const split = [...versions]
    .sort((a, b) => (b.version.number ?? 0) - (a.version.number ?? 0))
    .map((entry) => `${entry.version.number != null ? `v${entry.version.number}` : entry.versionId.slice(0, 8)} ${entry.percentage}%`)
    .join(', ');
  const notes = [parsed.intent && INTENT_LABEL[parsed.intent], parsed.message && `"${parsed.message.length > 120 ? `${parsed.message.slice(0, 117)}...` : parsed.message}"`]
    .filter(Boolean).join(', ');
  const body: Record<string, unknown> = {
    strategy: 'percentage',
    versions: parsed.versions.map((entry) => ({ version_id: entry.versionId, percentage: entry.percentage })),
  };
  if (parsed.message) body.annotations = { 'workers/message': parsed.message };
  return auditedWrite(
    {
      actor, action: 'workers.deployment.create', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Deployed ${scriptName}: ${split}${notes ? ` (${notes})` : ''} on ${ctx.name}`,
    },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, scriptPath(ctx, scriptName, '/deployments'), { priority: ctx.priority, method: 'POST', body });
      return { deployment: serializeDeployment(res.result) };
    }
  );
}

// =======================================================================================
// Analytics
// =======================================================================================

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Longest window one `workersInvocationsAdaptive` selection covers. */
export const ANALYTICS_WINDOW_MS = 7 * DAY;
const RANGE_MS: Record<WorkerAnalyticsRange, number> = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY };
const METRICS = 'sum { requests errors subrequests } quantiles { cpuTimeP50 cpuTimeP99 }';

/** One request: per window an hourly series (`s{i}`) and its totals (`t{i}`), optionally by version. */
export function analyticsQuery(windows: number, byVersion: boolean): string {
  const variables = ['$accountTag: string', '$scriptName: string'];
  const fields: string[] = [];
  for (let i = 0; i < windows; i++) {
    variables.push(`$since${i}: Time`, `$until${i}: Time`);
    const filter = `{ scriptName: $scriptName, datetime_geq: $since${i}, datetime_leq: $until${i} }`;
    fields.push(`s${i}: workersInvocationsAdaptive(limit: 10000, filter: ${filter}, orderBy: [datetimeHour_ASC]) { ${METRICS} dimensions { datetimeHour${byVersion ? ' scriptVersion' : ''} } }`);
    fields.push(`t${i}: workersInvocationsAdaptive(limit: 100, filter: ${filter}) { ${METRICS}${byVersion ? ' dimensions { scriptVersion }' : ''} }`);
  }
  return `query FlarehubWorkerAnalytics(${variables.join(', ')}) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      ${fields.join('\n      ')}
    }
  }
}`;
}

interface Group {
  sum?: { requests?: number; errors?: number; subrequests?: number };
  quantiles?: { cpuTimeP50?: number; cpuTimeP99?: number };
  dimensions?: { datetimeHour?: string; scriptVersion?: string };
}

/** Running sums for one bucket or one version; quantiles weighted by requests. */
class Acc {
  requests = 0;
  errors = 0;
  subrequests = 0;
  private p50 = 0;
  private p99 = 0;
  private weight = 0;

  add(group: Group) {
    const requests = num(group.sum?.requests) ?? 0;
    this.requests += requests;
    this.errors += num(group.sum?.errors) ?? 0;
    this.subrequests += num(group.sum?.subrequests) ?? 0;
    const p50 = num(group.quantiles?.cpuTimeP50);
    const p99 = num(group.quantiles?.cpuTimeP99);
    if (requests > 0 && p50 !== null && p99 !== null) {
      this.p50 += p50 * requests;
      this.p99 += p99 * requests;
      this.weight += requests;
    }
  }

  /** Microseconds in, milliseconds out. */
  cpu(which: 'p50' | 'p99'): number | null {
    if (!this.weight) return null;
    return Math.round(((which === 'p50' ? this.p50 : this.p99) / this.weight)) / 1000;
  }

  totals(): WorkerAnalyticsTotals {
    return {
      requests: this.requests, errors: this.errors, subrequests: this.subrequests,
      errorRate: this.requests ? this.errors / this.requests : 0,
      cpuP50Ms: this.cpu('p50'), cpuP99Ms: this.cpu('p99'),
    };
  }
}

/** The range ends with the current hour, so the newest bucket fills up as the hour goes on. */
export function analyticsWindow(range: WorkerAnalyticsRange, now = Date.now()) {
  const until = Math.floor(now / HOUR) * HOUR + HOUR;
  const since = until - RANGE_MS[range];
  const windows: Array<[number, number]> = [];
  for (let start = since; start < until; start += ANALYTICS_WINDOW_MS) windows.push([start, Math.min(until, start + ANALYTICS_WINDOW_MS)]);
  return { since, until, windows };
}

async function queryAnalytics(ctx: AccountContext, scriptName: string, windows: Array<[number, number]>, byVersion: boolean) {
  const variables: Record<string, unknown> = { accountTag: ctx.cfAccountId, scriptName };
  windows.forEach(([start, end], i) => {
    variables[`since${i}`] = new Date(start).toISOString();
    // `datetime_leq` is inclusive: stop a second short of the next window.
    variables[`until${i}`] = new Date(end - 1000).toISOString();
  });
  const data = await cfGraphql<{ viewer?: { accounts?: Array<Record<string, Group[]>> } }>(
    ctx.auth, analyticsQuery(windows.length, byVersion), variables, { priority: ctx.priority });
  return data.viewer?.accounts?.[0] ?? {};
}

export async function getWorkerAnalytics(ctx: AccountContext, scriptName: string, range: WorkerAnalyticsRange, now = Date.now()): Promise<WorkerAnalytics> {
  const { since, until, windows } = analyticsWindow(range, now);
  let byVersion = true;
  let account: Record<string, Group[]>;
  try {
    account = await queryAnalytics(ctx, scriptName, windows, true);
  } catch (err) {
    // Without the version dimension the charts still work; only the per-version comparison is missing.
    if (!(err instanceof CloudflareApiError) || !/scriptVersion/i.test(err.message)) throw err;
    byVersion = false;
    account = await queryAnalytics(ctx, scriptName, windows, false);
  }

  const granularity = range === '30d' ? 'day' : 'hour';
  const bucket = granularity === 'day' ? DAY : HOUR;
  const count = Math.round((until - since) / bucket);
  const slot = (stamp: string | undefined) => {
    const ts = stamp ? Date.parse(stamp) : Number.NaN;
    const index = Math.floor((ts - since) / bucket);
    return Number.isFinite(index) && index >= 0 && index < count ? index : -1;
  };
  const buckets = Array.from({ length: count }, () => new Acc());
  const versionBuckets = new Map<string, Acc[]>();
  const overall = new Acc();
  const versionTotals = new Map<string, Acc>();

  windows.forEach((_, i) => {
    for (const group of Array.isArray(account[`s${i}`]) ? account[`s${i}`]! : []) {
      const index = slot(group.dimensions?.datetimeHour);
      if (index < 0) continue;
      buckets[index]!.add(group);
      const version = str(group.dimensions?.scriptVersion);
      if (!byVersion || !version) continue;
      if (!versionBuckets.has(version)) versionBuckets.set(version, Array.from({ length: count }, () => new Acc()));
      versionBuckets.get(version)![index]!.add(group);
    }
    for (const group of Array.isArray(account[`t${i}`]) ? account[`t${i}`]! : []) {
      overall.add(group);
      const version = str(group.dimensions?.scriptVersion);
      if (!byVersion || !version) continue;
      if (!versionTotals.has(version)) versionTotals.set(version, new Acc());
      versionTotals.get(version)!.add(group);
    }
  });

  const stamp = (index: number) => since + index * bucket;
  const series: WorkerAnalyticsPoint[] = buckets.map((acc, index) => ({
    ts: stamp(index), requests: acc.requests, errors: acc.errors, subrequests: acc.subrequests, cpuP50Ms: acc.cpu('p50'), cpuP99Ms: acc.cpu('p99'),
  }));
  const versions: WorkerVersionAnalytics[] = [...versionTotals.entries()]
    .map(([versionId, acc]) => ({
      versionId,
      totals: acc.totals(),
      series: (versionBuckets.get(versionId) ?? buckets.map(() => new Acc())).map((point, index) => ({ ts: stamp(index), requests: point.requests, errors: point.errors })),
    }))
    .filter((version) => version.totals.requests > 0)
    .sort((a, b) => b.totals.requests - a.totals.requests);

  return {
    scriptName, range, granularity, since: new Date(since).toISOString(), until: new Date(until).toISOString(),
    totals: overall.totals(), series, versions,
  };
}
