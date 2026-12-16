import { sqlite } from '../db';
import { RateLimitExceededError, type RequestPriority } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { dnsSyncTimes, syncZoneDns } from './dns';
import { findZone, zoneContextFor, type ZoneRow } from './zone-context';
import { log } from '../lib/log';

/**
 * Keeps the local DNS cache covering every zone, not only the zones whose DNS tab was opened.
 * Cross-account search (reverse lookup, bulk replace, ⌘K, MCP `search_assets`) reads this cache,
 * so a zone missing from it is invisible to search.
 */

/** Zones synced at the same time; a large inventory is worked through a few zones at a time. */
const CONCURRENCY = 4;
/** A zone whose last sync failed is retried after this long (a forced refresh retries at once). */
const RETRY_AFTER_MS = 5 * 60 * 1000;
/** Background indexer: how often it runs and how old a zone's cache may get before it refreshes it. */
const INDEXER_INTERVAL_MS = 10 * 60 * 1000;
const INDEXER_MAX_AGE_MS = 60 * 60 * 1000;

const inFlight = new Map<string, Promise<boolean>>();
const failures = new Map<string, { at: number; error: string }>();

let active = 0;
const waiting: Array<() => void> = [];

function acquire(): Promise<void> {
  if (active < CONCURRENCY) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

/** Hands the slot straight to the next waiter, so the limit holds between release and resume. */
function release(): void {
  const next = waiting.shift();
  if (next) next();
  else active--;
}

/**
 * Syncs one zone's DNS records into the local cache. Calls for a zone that is already syncing
 * share that sync. Resolves to false (never rejects) when the sync failed; the reason is kept for
 * {@link dnsIndexCoverage}.
 */
export function syncZoneIndex(zone: ZoneRow, priority: RequestPriority): Promise<boolean> {
  const running = inFlight.get(zone.cfZoneId);
  if (running) return running;
  const sync = (async () => {
    await acquire();
    let secret: string | undefined;
    try {
      // Prefer the copy reached through an active credential when several credentials see the zone.
      const ctx = await zoneContextFor(findZone(zone.cfZoneId) ?? zone, priority);
      secret = ctx.auth.secret;
      await syncZoneDns(ctx);
      failures.delete(zone.cfZoneId);
      return true;
    } catch (err) {
      const error = sanitizeUpstreamMessage(err, [secret]);
      failures.set(zone.cfZoneId, { at: Date.now(), error });
      if (!(err instanceof RateLimitExceededError)) log.warn(`DNS sync failed for ${zone.name}: ${error}`);
      return false;
    } finally {
      release();
      inFlight.delete(zone.cfZoneId);
    }
  })();
  inFlight.set(zone.cfZoneId, sync);
  return sync;
}

export interface RefreshOptions {
  /** Cached zones older than this are refreshed in the background. */
  maxAgeMs: number;
  /** Re-sync every zone now, including zones that failed a moment ago. */
  force?: boolean;
  /** Priority of the syncs a caller waits for; background refreshes always use `background`. */
  priority: RequestPriority;
}

/**
 * Starts the syncs `zones` need and returns the ones worth waiting for: zones with nothing cached
 * yet (whose records search cannot see at all) and, with `force`, every zone. Zones that are only
 * out of date are refreshed in the background, so search answers from the cache meanwhile.
 */
export function refreshDnsIndex(zones: ZoneRow[], opts: RefreshOptions): Promise<boolean>[] {
  const now = Date.now();
  const synced = dnsSyncTimes(zones.map((z) => z.cfZoneId));
  const blocking: Promise<boolean>[] = [];
  for (const zone of zones) {
    const last = synced.get(zone.cfZoneId);
    const running = inFlight.get(zone.cfZoneId);
    if (running) {
      if (opts.force || last === undefined) blocking.push(running);
      continue;
    }
    const failed = failures.get(zone.cfZoneId);
    const backingOff = !opts.force && failed !== undefined && now - failed.at < RETRY_AFTER_MS;
    if (opts.force || (last === undefined && !backingOff)) {
      blocking.push(syncZoneIndex(zone, opts.priority));
    } else if (last !== undefined && now - last > opts.maxAgeMs && !backingOff) {
      void syncZoneIndex(zone, 'background');
    }
  }
  return blocking;
}

/** Waits for `syncs` to settle, or for `ms`, whichever comes first. */
export async function waitForSyncs(syncs: Promise<boolean>[], ms: number): Promise<void> {
  if (!syncs.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(syncs),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
  clearTimeout(timer);
}

export interface DnsIndexCoverage {
  /** Zones the caller can see. */
  zones: number;
  /** Zones whose records are in the cache, so search covers them. */
  indexed: number;
  /** Zones syncing right now (first sync or refresh). */
  syncing: number;
  /** Zones whose last sync failed; their records are missing or out of date. */
  failed: Array<{ cfZoneId: string; zoneName: string; error: string }>;
  /** Oldest cache among the indexed zones (epoch ms). */
  oldestSyncAt: number | null;
}

export function dnsIndexCoverage(zones: ZoneRow[]): DnsIndexCoverage {
  const synced = dnsSyncTimes(zones.map((z) => z.cfZoneId));
  let oldest: number | null = null;
  for (const at of synced.values()) oldest = oldest === null ? at : Math.min(oldest, at);
  const failed: DnsIndexCoverage['failed'] = [];
  for (const zone of zones) {
    const failure = failures.get(zone.cfZoneId);
    const last = synced.get(zone.cfZoneId);
    if (failure && !inFlight.has(zone.cfZoneId) && (last === undefined || failure.at > last)) {
      failed.push({ cfZoneId: zone.cfZoneId, zoneName: zone.name, error: failure.error });
    }
  }
  return {
    zones: zones.length,
    indexed: synced.size,
    syncing: zones.filter((z) => inFlight.has(z.cfZoneId)).length,
    failed,
    oldestSyncAt: oldest,
  };
}

/** Zones reachable through an active credential, one row per Cloudflare zone. */
function indexableZones(): ZoneRow[] {
  const ids = sqlite
    .query<{ cf_zone_id: string }, []>(
      `SELECT DISTINCT z.cf_zone_id FROM cf_zones z JOIN cf_credentials c ON c.id = z.credential_id
        WHERE c.status = 'active'`
    )
    .all();
  return ids.map((r) => findZone(r.cf_zone_id)).filter((z): z is ZoneRow => z !== null);
}

/**
 * Background indexer (server entrypoint only, never in createApp()/tests): shortly after start
 * and then periodically, syncs zones that have no DNS cache yet (new credentials, new zones,
 * zones nobody opened) and refreshes caches older than an hour, at background priority.
 */
export function startDnsIndexer(): () => void {
  const tick = () => {
    try {
      refreshDnsIndex(indexableZones(), { maxAgeMs: INDEXER_MAX_AGE_MS, priority: 'background' });
    } catch (err) {
      log.error('DNS indexer failed:', err);
    }
  };
  const first = setTimeout(tick, 5_000);
  const timer = setInterval(tick, INDEXER_INTERVAL_MS);
  first.unref?.();
  timer.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
