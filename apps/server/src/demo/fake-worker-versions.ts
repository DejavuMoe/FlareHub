import type { DemoAccount } from './data';
import type { WorkerScriptState, WorkerVersionState } from './data-compute';
import { workerScriptOf } from './fake-compute';
import { fail, route } from './router';
import { hex, rand } from './util';

// ---------------------------------------------------------------------------------------
// Worker version details (`GET …/workers/scripts/{script_name}/versions/{version_id}`) and Workers invocation
// analytics (the GraphQL Analytics API's account-scoped `workersInvocationsAdaptive`).
//
// The traffic model is deterministic: every hour of every Worker has a fixed request count derived from the Worker's
// name and the timestamp (day/night rhythm, quieter weekends, noise). The hour's traffic goes to the versions of the
// deployment that was active at the time, in its percentages, so a deployment made in the UI shows up in the current
// hour at once. In a gradual deployment the newer version, while it has the smaller share, fails noticeably more
// often: the canary story the analytics tab is for. Like Cloudflare, one selection covers at most a week.
// ---------------------------------------------------------------------------------------

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MAX_WINDOW_MS = 7 * DAY;

interface Profile {
  daily: number;
  subrequests: number;
  cpuP50Us: number;
  errorRate: number;
  /** Cron-driven Workers run around the clock. */
  flat?: boolean;
}

const PROFILES: Record<string, Profile> = {
  'storefront-api': { daily: 1_150_000, subrequests: 2.4, cpuP50Us: 3_200, errorRate: 0.0035 },
  'edge-auth': { daily: 1_900_000, subrequests: 0.6, cpuP50Us: 1_400, errorRate: 0.0012 },
  'image-resizer': { daily: 420_000, subrequests: 1, cpuP50Us: 38_000, errorRate: 0.0021 },
  'order-webhooks': { daily: 36_000, subrequests: 1.8, cpuP50Us: 4_600, errorRate: 0.0068 },
  'geo-redirect': { daily: 160_000, subrequests: 0.05, cpuP50Us: 600, errorRate: 0.0004 },
  'nightly-reports': { daily: 140, subrequests: 42, cpuP50Us: 910_000, errorRate: 0.007, flat: true },
  'portfolio-router': { daily: 18_000, subrequests: 1.2, cpuP50Us: 2_100, errorRate: 0.0015 },
  'contact-form': { daily: 260, subrequests: 1.5, cpuP50Us: 5_400, errorRate: 0.011 },
};

function profileOf(name: string): Profile {
  return PROFILES[name] ?? {
    daily: 2_000 + Math.round(rand(`wv-daily:${name}`) * 30_000),
    subrequests: 0.3 + rand(`wv-sub:${name}`) * 1.5,
    cpuP50Us: 1_500 + rand(`wv-cpu:${name}`) * 4_000,
    errorRate: 0.001 + rand(`wv-err:${name}`) * 0.004,
  };
}

// ---- Version details ------------------------------------------------------------------

function versionDetail(script: WorkerScriptState, version: WorkerVersionState): Record<string, unknown> {
  const snapshot = version.snapshot ?? script.baseline;
  const annotations: Record<string, string> = { 'workers/triggered_by': version.triggeredBy };
  if (version.message) annotations['workers/message'] = version.message;
  if (version.tag) annotations['workers/tag'] = version.tag;
  // Versions uploaded at runtime hash their modules; seeded ones stand for distinct commits.
  const etag = version.snapshot
    ? hex(`etag:${snapshot.modules.map((m) => `${m.name}:${m.data.byteLength}:${hex(new TextDecoder().decode(m.data), 16)}`).join('|')}`, 64)
    : hex(`etag:${version.id}`, 64);
  return {
    id: version.id,
    number: version.number,
    metadata: {
      created_on: version.createdOn,
      modified_on: version.createdOn,
      author_email: version.authorEmail,
      author_id: hex(`author:${version.authorEmail}`),
      source: version.source,
      hasPreview: false,
    },
    annotations,
    resources: {
      bindings: snapshot.bindings.map((binding) => (binding.type === 'secret_text' ? { type: 'secret_text', name: binding.name } : structuredClone(binding))),
      script: { etag, handlers: snapshot.handlers, last_deployed_from: script.lastDeployedFrom },
      // The schema: a version without flags leaves the field out.
      script_runtime: {
        compatibility_date: snapshot.compatibilityDate,
        ...(snapshot.compatibilityFlags.length ? { compatibility_flags: snapshot.compatibilityFlags } : {}),
        usage_model: snapshot.usageModel,
      },
    },
  };
}

export function registerWorkerVersionRoutes(): void {
  route('GET', '/accounts/:accountId/workers/scripts/:scriptName/versions/:versionId', (req) => {
    const script = workerScriptOf(req.account, req.params.scriptName!);
    if (!script) fail(404, 10007, 'This Worker does not exist on your account.');
    const version = script.versions.find((item) => item.id === req.params.versionId);
    if (!version) fail(404, 10220, 'The version does not exist.');
    return versionDetail(script, version);
  });
}

// ---- Analytics ------------------------------------------------------------------------

interface Row {
  hour: number;
  version: string;
  requests: number;
  errors: number;
  subrequests: number;
  p50: number;
  p99: number;
}

/** The deployment serving at `at` (deployments are newest first), or none before the first one. */
function deploymentAt(script: WorkerScriptState, at: number) {
  return script.deployments.find((deployment) => Date.parse(deployment.createdOn) <= at);
}

function hourRows(script: WorkerScriptState, hour: number, now: number): Row[] {
  if (hour + HOUR <= Date.parse(script.createdOn) || hour > now) return [];
  const deployment = deploymentAt(script, Math.min(hour + HOUR, now));
  if (!deployment) return [];
  const profile = profileOf(script.name);
  const date = new Date(hour);
  const diurnal = profile.flat ? 1 : 1 + 0.6 * Math.cos(((date.getUTCHours() - 15) / 24) * 2 * Math.PI);
  const weekend = !profile.flat && (date.getUTCDay() === 0 || date.getUTCDay() === 6) ? 0.78 : 1;
  const noise = 0.88 + rand(`wv-noise:${script.name}:${hour}`) * 0.24;
  // The running hour has only seen part of its traffic.
  const elapsed = Math.min(1, Math.max(0, (now - hour) / HOUR));
  const total = (profile.daily / 24) * diurnal * weekend * noise * elapsed;
  const numberOf = (id: string) => script.versions.find((version) => version.id === id)?.number ?? 0;
  const newest = deployment.versions.length > 1 ? deployment.versions.reduce((a, b) => (numberOf(b.version_id) > numberOf(a.version_id) ? b : a)) : null;
  return deployment.versions.map((share) => {
    const requests = Math.round((total * share.percentage) / 100);
    const canary = newest?.version_id === share.version_id && share.percentage < 50 ? 2.4 : 1;
    const errorRate = profile.errorRate * (0.75 + rand(`wv-verr:${share.version_id}`) * 0.5) * canary * (0.7 + rand(`wv-enoise:${share.version_id}:${hour}`) * 0.6);
    const p50 = profile.cpuP50Us * (0.9 + rand(`wv-vcpu:${share.version_id}`) * 0.25) * (0.92 + diurnal * 0.08) * (0.95 + rand(`wv-cnoise:${share.version_id}:${hour}`) * 0.1);
    return {
      hour,
      version: share.version_id,
      requests,
      errors: Math.round(requests * errorRate),
      subrequests: Math.round(requests * profile.subrequests * (0.95 + rand(`wv-snoise:${script.name}:${hour}`) * 0.1)),
      p50,
      p99: p50 * (5.5 + rand(`wv-tail:${share.version_id}:${hour}`) * 2),
    };
  }).filter((row) => row.requests > 0);
}

/** Rows merged the way a GraphQL group-by does; quantiles as the request-weighted mean. */
function group(rows: Row[], dimensions: Record<string, string>) {
  const requests = rows.reduce((sum, row) => sum + row.requests, 0);
  const weighted = (pick: (row: Row) => number) => (requests ? rows.reduce((sum, row) => sum + pick(row) * row.requests, 0) / requests : 0);
  return {
    sum: { requests, errors: rows.reduce((sum, row) => sum + row.errors, 0), subrequests: rows.reduce((sum, row) => sum + row.subrequests, 0) },
    quantiles: { cpuTimeP50: Math.round(weighted((row) => row.p50)), cpuTimeP99: Math.round(weighted((row) => row.p99)) },
    ...(Object.keys(dimensions).length ? { dimensions } : {}),
  };
}

function groupBy(rows: Row[], key: (row: Row) => string, dimensions: (row: Row) => Record<string, string>) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) groups.set(key(row), [...(groups.get(key(row)) ?? []), row]);
  return [...groups.values()].map((members) => group(members, dimensions(members[0]!)));
}

const SELECTION = /(\w+)\s*:\s*workersInvocationsAdaptive\s*\(([^)]*)\)\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g;

/**
 * Answers a `workersInvocationsAdaptive` query (account-scoped, filtered by `scriptName`, `datetime_geq` and
 * `datetime_leq`, grouped by any of `datetimeHour` and `scriptVersion`), or null for any other query.
 */
export function answerWorkersAnalytics(account: DemoAccount, query: string, variables: Record<string, unknown>): unknown {
  if (!query.includes('workersInvocationsAdaptive')) return null;
  if (variables.accountTag !== account.id) return { data: { viewer: { accounts: [] } }, errors: null };
  const script = typeof variables.scriptName === 'string' ? workerScriptOf(account, variables.scriptName) : undefined;
  const now = Date.now();
  const result: Record<string, unknown[]> = {};
  for (const [, alias, args, body] of query.matchAll(SELECTION)) {
    const value = (filter: string) => {
      const ref = new RegExp(`${filter}\\s*:\\s*\\$(\\w+)`).exec(args!)?.[1];
      const parsed = ref && typeof variables[ref] === 'string' ? Date.parse(variables[ref] as string) : Number.NaN;
      return Number.isFinite(parsed) ? parsed : null;
    };
    const since = value('datetime_geq');
    const until = value('datetime_leq');
    if (since === null || until === null) return { data: null, errors: [{ message: `${alias}: filter needs datetime_geq and datetime_leq` }] };
    if (until - since > MAX_WINDOW_MS) return { data: null, errors: [{ message: `${alias}: the time range cannot exceed 1 week` }] };
    const dimensions = /dimensions\s*\{([^}]*)\}/.exec(body!)?.[1] ?? '';
    const byHour = /\bdatetimeHour\b/.test(dimensions);
    const byVersion = /\bscriptVersion\b/.test(dimensions);
    const rows: Row[] = [];
    if (script) {
      for (let hour = Math.floor(since / HOUR) * HOUR; hour <= until; hour += HOUR) {
        rows.push(...hourRows(script, hour, now));
      }
    }
    const dims = (row: Row): Record<string, string> => ({
      ...(byHour ? { datetimeHour: new Date(row.hour).toISOString().replace('.000Z', 'Z') } : {}),
      ...(byVersion ? { scriptVersion: row.version } : {}),
    });
    const limit = Number(/limit\s*:\s*(\d+)/.exec(args!)?.[1] ?? 100);
    result[alias!] = (byHour || byVersion ? groupBy(rows, (row) => JSON.stringify(dims(row)), dims) : rows.length ? [group(rows, {})] : []).slice(0, limit);
  }
  return { data: { viewer: { accounts: [result] } }, errors: null };
}
