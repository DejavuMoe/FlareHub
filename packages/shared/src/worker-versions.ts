import { z } from 'zod';
import { keyed } from './validation';

/**
 * Worker versions, gradual deployments and invocation analytics. A deployment splits a Worker's traffic between at
 * most two versions (`/accounts/{account_id}/workers/scripts/{script_name}/deployments`, strategy `percentage`);
 * analytics come from the GraphQL Analytics API (`workersInvocationsAdaptive`, account-scoped).
 */

/** Cloudflare serves a deployment from one version, or splits it between two. */
export const WORKER_DEPLOYMENT_MAX_VERSIONS = 2;
/** Smallest share a version may get (schema: `minimum: 0.01`). */
export const WORKER_DEPLOYMENT_MIN_PERCENTAGE = 0.01;
/** Shares a gradual deployment usually starts with; any value from 0.01 to 99.99 works. */
export const WORKER_ROLLOUT_STEPS = [1, 5, 10, 25, 50] as const;
/** Annotation limit (`workers/message`, 1000 bytes). */
export const WORKER_DEPLOYMENT_MESSAGE_MAX = 1000;

export const WORKER_ANALYTICS_RANGES = ['24h', '7d', '30d'] as const;
export type WorkerAnalyticsRange = (typeof WORKER_ANALYTICS_RANGES)[number];

/** Cloudflare version ids are UUIDs. */
const VersionId = z.string().trim().toLowerCase()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, { message: 'Pick a version' });

/** Hundredths of a percent, so 33.33 + 66.67 adds up to exactly 100. */
const hundredths = (value: number) => Math.round(value * 100);

/** Sum of the shares in hundredths of a percent; a valid split totals 10 000. */
export function splitTotal(versions: ReadonlyArray<{ percentage: number }>): number {
  return versions.reduce((sum, version) => sum + hundredths(version.percentage), 0) / 100;
}

export const WorkerSplitEntrySchema = z.object({
  versionId: VersionId,
  percentage: z.number().min(WORKER_DEPLOYMENT_MIN_PERCENTAGE).max(100)
    .refine((value) => Math.abs(value * 100 - hundredths(value)) < 1e-6, { message: 'Use at most two decimals' }),
}).strict();

/**
 * A new deployment: one version at 100%, or two versions whose shares add up to 100. `intent` only words the audit
 * entry (a promotion or a rollback is an ordinary deployment to Cloudflare).
 */
export const CreateWorkerDeploymentSchema = z.object({
  versions: z.array(WorkerSplitEntrySchema).min(1, { message: 'Pick a version' }).max(WORKER_DEPLOYMENT_MAX_VERSIONS, { message: 'A deployment splits traffic between at most two versions' }),
  message: z.string().trim().max(WORKER_DEPLOYMENT_MESSAGE_MAX).optional(),
  intent: z.enum(['gradual', 'promote', 'rollback']).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.versions.length === 2 && value.versions[0]!.versionId === value.versions[1]!.versionId) {
    ctx.addIssue({ code: 'custom', path: ['versions', 1, 'versionId'], message: 'Pick two different versions', ...keyed('duplicate') });
  }
  if (value.versions.length && hundredths(splitTotal(value.versions)) !== 10_000) {
    ctx.addIssue({ code: 'custom', path: ['versions'], message: 'The shares must add up to 100%', ...keyed('splitTotal') });
  }
});
export type CreateWorkerDeploymentInput = z.input<typeof CreateWorkerDeploymentSchema>;

export const WorkerAnalyticsQuerySchema = z.object({ range: z.enum(WORKER_ANALYTICS_RANGES).default('24h') });

// ---------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------

/** A binding of a version with secret material removed (names and types stay visible). */
export interface WorkerVersionBinding {
  name: string;
  type: string;
  redacted?: true;
  [key: string]: unknown;
}

export interface WorkerVersionDetail {
  id: string;
  number: number | null;
  createdOn: string | null;
  authorEmail: string | null;
  source: string | null;
  message: string | null;
  tag: string | null;
  triggeredBy: string | null;
  compatibilityDate: string | null;
  compatibilityFlags: string[];
  usageModel: string | null;
  handlers: string[];
  /** Hash of the version's script content: equal hashes mean equal code. */
  etag: string | null;
  bindings: WorkerVersionBinding[];
}

export interface WorkerDeploymentView {
  id: string;
  createdOn: string | null;
  source: string | null;
  strategy: string | null;
  authorEmail: string | null;
  message: string | null;
  triggeredBy: string | null;
  versions: Array<{ versionId: string; percentage: number }>;
}

export interface WorkerAnalyticsTotals {
  requests: number;
  errors: number;
  subrequests: number;
  /** errors / requests, 0 when there were no requests. */
  errorRate: number;
  /** Milliseconds; null without requests. Across several buckets: the request-weighted mean of their quantiles. */
  cpuP50Ms: number | null;
  cpuP99Ms: number | null;
}

export interface WorkerAnalyticsPoint {
  /** Bucket start (epoch ms). */
  ts: number;
  requests: number;
  errors: number;
  subrequests: number;
  cpuP50Ms: number | null;
  cpuP99Ms: number | null;
}

export interface WorkerVersionAnalytics {
  versionId: string;
  totals: WorkerAnalyticsTotals;
  series: Array<{ ts: number; requests: number; errors: number }>;
}

export interface WorkerAnalytics {
  scriptName: string;
  range: WorkerAnalyticsRange;
  granularity: 'hour' | 'day';
  since: string;
  until: string;
  totals: WorkerAnalyticsTotals;
  series: WorkerAnalyticsPoint[];
  /** Per version, busiest first; empty when Cloudflare did not break the traffic down by version. */
  versions: WorkerVersionAnalytics[];
}
