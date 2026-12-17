import type { R2AccountStorage, R2BucketUsage, R2OperationClass, R2StorageTotals, R2Usage } from '@flarehub/shared';
import { R2_FREE_TIER, r2OperationClass } from '@flarehub/shared';
import { cfFetch, cfGraphql } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { accountPath, type AccountContext } from './dev-platform';

/**
 * R2 usage of an account, month to date: storage per class from `GET /accounts/{account_id}/r2/metrics`, and per
 * bucket the latest storage sample (`r2StorageAdaptiveGroups`) and the operations of the month
 * (`r2OperationsAdaptiveGroups`) from the GraphQL Analytics API. The two sources fail independently (the token may
 * read R2 but not account analytics): each failure is reported next to whatever the other source returned.
 */

type Raw = Record<string, unknown>;
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const obj = (value: unknown): Raw => (value && typeof value === 'object' ? (value as Raw) : {});

function totals(raw: unknown): R2StorageTotals {
  const r = obj(raw);
  return { objects: num(r.objects), payloadBytes: num(r.payloadSize), metadataBytes: num(r.metadataSize) };
}

export function serializeMetrics(raw: unknown): R2AccountStorage {
  const r = obj(raw);
  const byClass = (value: unknown) => ({ published: totals(obj(value).published), uploaded: totals(obj(value).uploaded) });
  return { standard: byClass(r.standard), infrequentAccess: byClass(r.infrequentAccess) };
}

/** How far back the storage dataset is read for each bucket's latest sample. */
const STORAGE_WINDOW_MS = 2 * 86_400_000;

export const R2_USAGE_QUERY = `query R2Usage($accountTag: string!, $since: Time!, $until: Time!, $storageSince: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      operations: r2OperationsAdaptiveGroups(limit: 10000, filter: { datetime_geq: $since, datetime_leq: $until }) {
        sum { requests }
        dimensions { actionType bucketName }
      }
      storage: r2StorageAdaptiveGroups(limit: 10000, filter: { datetime_geq: $storageSince, datetime_leq: $until }, orderBy: [datetime_DESC]) {
        max { objectCount uploadCount payloadSize metadataSize }
        dimensions { bucketName datetime }
      }
    }
  }
}`;

interface UsageData {
  viewer?: { accounts?: Array<{ operations?: unknown[]; storage?: unknown[] }> };
}

function startOfMonth(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

const reason = (err: unknown, ctx: AccountContext) => sanitizeUpstreamMessage(err, [ctx.auth.secret]);

export async function getR2Usage(ctx: AccountContext, now = new Date()): Promise<R2Usage> {
  const since = startOfMonth(now);
  const [metrics, analytics] = await Promise.allSettled([
    cfFetch<unknown>(ctx.auth, accountPath(ctx, '/r2/metrics'), { priority: ctx.priority }),
    cfGraphql<UsageData>(ctx.auth, R2_USAGE_QUERY, {
      accountTag: ctx.cfAccountId,
      since: since.toISOString(),
      until: now.toISOString(),
      storageSince: new Date(now.getTime() - STORAGE_WINDOW_MS).toISOString(),
    }, { priority: ctx.priority }),
  ]);

  const usage: R2Usage = {
    period: { since: since.toISOString(), until: now.toISOString() },
    storage: metrics.status === 'fulfilled' ? serializeMetrics(metrics.value.result) : null,
    storageError: metrics.status === 'rejected' ? reason(metrics.reason, ctx) : null,
    operations: null,
    buckets: [],
    analyticsError: analytics.status === 'rejected' ? reason(analytics.reason, ctx) : null,
    freeTier: R2_FREE_TIER,
  };
  if (analytics.status !== 'fulfilled') return usage;

  const account = analytics.value.viewer?.accounts?.[0] ?? {};
  const buckets = new Map<string, R2BucketUsage>();
  const bucket = (name: string) => {
    let entry = buckets.get(name);
    if (!entry) {
      entry = { bucketName: name, objects: null, payloadBytes: null, metadataBytes: null, uploads: null, classA: 0, classB: 0, free: 0, other: 0 };
      buckets.set(name, entry);
    }
    return entry;
  };

  const byAction = new Map<string, { operationClass: R2OperationClass; requests: number }>();
  const operations = { classA: 0, classB: 0, free: 0, other: 0 };
  for (const row of Array.isArray(account.operations) ? account.operations : []) {
    const dimensions = obj(obj(row).dimensions);
    const requests = num(obj(obj(row).sum).requests);
    const action = typeof dimensions.actionType === 'string' ? dimensions.actionType : 'Unknown';
    const operationClass = r2OperationClass(action);
    operations[operationClass] += requests;
    const current = byAction.get(action) ?? { operationClass, requests: 0 };
    current.requests += requests;
    byAction.set(action, current);
    if (typeof dimensions.bucketName === 'string' && dimensions.bucketName) bucket(dimensions.bucketName)[operationClass] += requests;
  }

  // Rows come newest first: the first one of each bucket is its latest sample.
  const sampled = new Set<string>();
  for (const row of Array.isArray(account.storage) ? account.storage : []) {
    const name = obj(obj(row).dimensions).bucketName;
    if (typeof name !== 'string' || !name || sampled.has(name)) continue;
    sampled.add(name);
    const max = obj(obj(row).max);
    Object.assign(bucket(name), {
      objects: num(max.objectCount), payloadBytes: num(max.payloadSize), metadataBytes: num(max.metadataSize), uploads: num(max.uploadCount),
    });
  }

  usage.operations = {
    ...operations,
    byAction: [...byAction].map(([action, value]) => ({ action, ...value })).sort((a, b) => b.requests - a.requests),
  };
  usage.buckets = [...buckets.values()].sort((a, b) => (b.payloadBytes ?? 0) - (a.payloadBytes ?? 0) || a.bucketName.localeCompare(b.bucketName));
  return usage;
}
