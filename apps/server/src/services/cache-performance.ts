import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { auditedWrite } from './dev-platform';
import { applyResourceChange } from './snapshots';
import type { Actor, ZoneContext } from './zone-context';
import { readResource, variantsState, zonePath, type ResourceRef } from './zone-resources';

/**
 * Cache Reserve, Regional Tiered Cache, Argo Smart Routing and cache variants. Each is a separate product: the
 * overview reads them one by one so a zone without one still shows the others, and says why one is missing.
 */

type Unavailable = { available: false; reason: 'plan'; needs: 'enterprise' } | { available: false; reason: 'entitlement'; message: string };

export type Feature<T> = ({ available: true; editable: boolean } & T) | Unavailable;

export interface ReserveClear {
  state: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface CachePerformanceOverview {
  cacheReserve: Feature<{ value: string; clear: ReserveClear | null }>;
  regionalTieredCache: Feature<{ value: string }>;
  argoSmartRouting: Feature<{ value: string }>;
  variants: Feature<{ value: Record<string, string[]> | null }>;
}

const ENTERPRISE_ONLY: Unavailable = { available: false, reason: 'plan', needs: 'enterprise' };

/** Reads one feature, turning Cloudflare's refusal (not subscribed, not entitled) into `available: false`. */
async function feature<T>(ctx: ZoneContext, read: () => Promise<{ editable: boolean } & T>): Promise<Feature<T>> {
  try {
    return { available: true, ...(await read()) };
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
      return { available: false, reason: 'entitlement', message: sanitizeUpstreamMessage(err, [ctx.auth.secret]) };
    }
    throw err;
  }
}

async function onOff(ctx: ZoneContext, path: string): Promise<{ value: string; editable: boolean }> {
  const res = await cfFetch<{ value?: string; editable?: boolean }>(ctx.auth, zonePath(ctx, path), { priority: ctx.priority });
  return { value: res.result?.value ?? 'off', editable: res.result?.editable !== false };
}

/** The latest Cache Reserve clear, or null when none has run. */
export async function reserveClearStatus(ctx: ZoneContext): Promise<ReserveClear | null> {
  try {
    const res = await cfFetch<{ state?: string; start_ts?: string; end_ts?: string }>(
      ctx.auth,
      zonePath(ctx, '/cache/cache_reserve_clear'),
      { priority: ctx.priority }
    );
    if (!res.result?.state) return null;
    return { state: res.result.state, startedAt: res.result.start_ts ?? null, endedAt: res.result.end_ts ?? null };
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status >= 400 && err.status < 500 && err.status !== 429) return null;
    throw err;
  }
}

export async function cachePerformanceOverview(ctx: ZoneContext): Promise<CachePerformanceOverview> {
  const enterprise = ctx.plan === 'enterprise';
  const [cacheReserve, regionalTieredCache, argoSmartRouting, variants] = await Promise.all([
    feature(ctx, async () => {
      const state = await onOff(ctx, '/cache/cache_reserve');
      return { ...state, clear: await reserveClearStatus(ctx) };
    }),
    enterprise ? feature(ctx, () => onOff(ctx, '/cache/regional_tiered_cache')) : ENTERPRISE_ONLY,
    feature(ctx, () => onOff(ctx, '/argo/smart_routing')),
    enterprise
      ? feature(ctx, async () => ({ value: (await readResource(ctx, { type: 'cache_variants' })) as Record<string, string[]> | null, editable: true }))
      : ENTERPRISE_ONLY,
  ]);
  return {
    cacheReserve,
    regionalTieredCache: regionalTieredCache as Feature<{ value: string }>,
    argoSmartRouting,
    variants: variants as Feature<{ value: Record<string, string[]> | null }>,
  };
}

const LABELS = {
  cacheReserve: 'Cache Reserve',
  regionalTieredCache: 'Regional Tiered Cache',
  argoSmartRouting: 'Argo Smart Routing',
} as const;

const REFS: Record<keyof typeof LABELS, ResourceRef> = {
  cacheReserve: { type: 'cache_reserve' },
  regionalTieredCache: { type: 'regional_tiered_cache' },
  argoSmartRouting: { type: 'argo_smart_routing' },
};

export function onOffChanges(body: Partial<Record<keyof typeof LABELS, 'on' | 'off'>>) {
  return (Object.keys(LABELS) as Array<keyof typeof LABELS>)
    .filter((field) => body[field] !== undefined)
    .map((field) => ({ field, ref: REFS[field], next: body[field]!, label: LABELS[field] }));
}

/** Replaces every variant (or removes them all with null), with a snapshot to roll back to. */
export async function setVariants(ctx: ZoneContext, actor: Actor, value: Record<string, string[]> | null) {
  if (ctx.plan !== 'enterprise') throw new ApiError(403, 'Cache variants need an Enterprise plan', { needs: 'enterprise' });
  const next = variantsState(value);
  const count = next ? Object.keys(next).length : 0;
  return applyResourceChange(ctx, { type: 'cache_variants' }, next, {
    actor,
    action: 'cache.variants',
    summary: next ? `Set cache variants for ${count} extension${count === 1 ? '' : 's'}` : 'Removed all cache variants',
  });
}

/**
 * Starts removing everything Cache Reserve holds. Cloudflare only allows it while Cache Reserve is off, and only one
 * clear at a time, so both are checked first and refused with a reason the page can show.
 */
export async function startReserveClear(ctx: ZoneContext, actor: Actor): Promise<ReserveClear> {
  const value = await readResource(ctx, { type: 'cache_reserve' });
  if (value === 'on') throw new ApiError(409, 'Turn Cache Reserve off before clearing it', { code: 'reserve_on' });
  const current = await reserveClearStatus(ctx);
  if (current && current.state.toLowerCase().startsWith('in')) {
    throw new ApiError(409, 'A Cache Reserve clear is already running', { code: 'clear_running' });
  }
  return auditedWrite(
    { actor, action: 'cache.reserve_clear', targetScope: `zone:${ctx.zone.cfZoneId}`, summary: `Started clearing Cache Reserve on ${ctx.zone.name}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<{ state?: string; start_ts?: string; end_ts?: string }>(
        ctx.auth,
        zonePath(ctx, '/cache/cache_reserve_clear'),
        { priority: ctx.priority, method: 'POST', body: {} }
      );
      return {
        state: res.result?.state ?? 'In-progress',
        startedAt: res.result?.start_ts ?? new Date().toISOString(),
        endedAt: res.result?.end_ts ?? null,
      };
    }
  );
}
