import type {
  IssueKey, LbAccountOverview, LbHealthEvent, LbHealthEvents, LbHeader, LbMonitor, LbMonitorInput, LbNotifyLevel, LbOrigin, LbOriginHealth, LbPool,
  LbPoolHealth, LbPoolInput, LbPreviewResult, LbPreviewStart, LoadBalancer, LoadBalancerInput, LoadBalancingOverview, ProductUnavailable,
} from '@flarehub/shared';
import {
  LB_CHECK_REGIONS, LB_MONITOR_TYPES, LB_ORIGIN_STEERING, LB_REGIONS, LB_SAMESITE, LB_SECURE, LB_SESSION_AFFINITIES, LB_STEERING_POLICIES,
  LB_ZERO_DOWNTIME_FAILOVER, LbMonitorSchema, LbPoolSchema, LoadBalancerSchema,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch, cfFetchAll, type CfAuth } from '../cloudflare/client';
import type { RequestPriority } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { auditedWrite, type AccountContext } from './dev-platform';
import type { Actor, ZoneContext } from './zone-context';

/**
 * Load Balancing. Load balancers live on a zone (`/zones/{zone_id}/load_balancers`); the pools they send traffic
 * to and the monitors that check those pools belong to the account (`/accounts/{account_id}/load_balancers/...`)
 * and may serve load balancers on any of its zones. Health comes from `/pools/{pool_id}/health` (per data center,
 * folded here into one verdict per pool and per origin) and the history from Cloudflare's health events.
 *
 * Edits are PATCHes that send only what FlareHub's forms cover, so the settings it shows but does not edit
 * (country and PoP pools, rules, pool sets, location strategy, load shedding …) stay as they are.
 *
 * Load Balancing is a paid add-on: Cloudflare refuses an account without it with a 403, answered here as
 * `available: false` with Cloudflare's reason.
 */

type Raw = Record<string, unknown>;
type Parsed<T extends { parse: (value: unknown) => unknown }> = ReturnType<T['parse']>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const raws = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter((item): item is Raw => Boolean(item) && typeof item === 'object') : []);
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
const obj = (value: unknown): Raw | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null);
const oneOf = <T extends string>(values: readonly T[], value: unknown, fallback: T): T =>
  (values as readonly unknown[]).includes(value) ? (value as T) : fallback;

/** Cloudflare refuses Load Balancing calls of an account without the add-on (or a token without its permission). */
export const notEntitled = (err: unknown) => err instanceof CloudflareApiError && (err.status === 403 || err.status === 402);

function unavailable(secret: string, err: unknown): ProductUnavailable {
  if (notEntitled(err)) return { available: false, message: sanitizeUpstreamMessage(err, [secret]) };
  throw err;
}

/** A 400 shaped like a schema issue, so the form shows it at the field. */
function fieldProblem(path: string, key: IssueKey, message: string) {
  return new ApiError(400, message, { issues: [{ path, code: 'custom', message, params: { key } }] });
}

/** Runs `fn` over `items` with at most `limit` calls in flight. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function headersOf(value: unknown): LbHeader[] {
  const record = obj(value);
  if (!record) return [];
  return Object.entries(record).flatMap(([name, values]) => (Array.isArray(values) ? strings(values) : typeof values === 'string' ? [values] : [])
    .map((v) => ({ name, value: v })));
}

/** Rows to Cloudflare's header map (several rows of one name are several values). */
export function headerMap(headers: readonly LbHeader[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const { name, value } of headers) (out[name] ??= []).push(value);
  return out;
}

// =======================================================================================
// Serializers
// =======================================================================================

export function serializeMonitor(raw: unknown): LbMonitor | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  return {
    id,
    type: oneOf(LB_MONITOR_TYPES, r.type, 'http'),
    description: str(r.description) ?? '',
    method: str(r.method) ?? '',
    path: str(r.path) ?? '',
    port: num(r.port) || null,
    expectedCodes: str(r.expected_codes) ?? '',
    expectedBody: str(r.expected_body) ?? '',
    interval: num(r.interval) ?? 60,
    timeout: num(r.timeout) ?? 5,
    retries: num(r.retries) ?? 2,
    consecutiveUp: num(r.consecutive_up) ?? 1,
    consecutiveDown: num(r.consecutive_down) ?? 1,
    followRedirects: r.follow_redirects === true,
    allowInsecure: r.allow_insecure === true,
    probeZone: str(r.probe_zone) ?? '',
    headers: headersOf(r.header),
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
  };
}

function notifyLevel(filter: unknown): LbNotifyLevel {
  const f = obj(filter);
  if (f?.disable === true) return 'none';
  if (f?.healthy === false) return 'unhealthy';
  return 'all';
}

const notifyFilter = (level: LbNotifyLevel) => (level === 'none' ? { disable: true } : level === 'unhealthy' ? { healthy: false } : null);

function serializeOrigin(raw: Raw): LbOrigin {
  const host = strings(obj(raw.header)?.Host)[0] ?? '';
  return {
    name: str(raw.name) ?? str(raw.address) ?? '',
    address: str(raw.address) ?? '',
    weight: num(raw.weight) ?? 1,
    enabled: raw.enabled !== false,
    port: num(raw.port) ?? 0,
    hostHeader: host,
    ...(typeof raw.flatten_cname === 'boolean' ? { flattenCname: raw.flatten_cname } : {}),
    ...(str(raw.virtual_network_id) ? { virtualNetworkId: str(raw.virtual_network_id)! } : {}),
    disabledAt: str(raw.disabled_at),
  };
}

export function serializePool(raw: unknown, health: LbPoolHealth | null = null): LbPool | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  const filter = obj(r.notification_filter);
  const regions = Array.isArray(r.check_regions) ? strings(r.check_regions).filter((region) => (LB_CHECK_REGIONS as readonly string[]).includes(region)) : null;
  return {
    id,
    name: str(r.name) ?? id,
    description: str(r.description) ?? '',
    enabled: r.enabled !== false,
    origins: raws(r.origins).map(serializeOrigin),
    monitorId: str(r.monitor),
    minimumOrigins: num(r.minimum_origins) ?? 1,
    originSteering: oneOf(LB_ORIGIN_STEERING, obj(r.origin_steering)?.policy, 'random'),
    checkRegions: regions?.length ? (regions as LbPool['checkRegions']) : null,
    notificationEmail: str(r.notification_email) ?? '',
    notifyPool: notifyLevel(filter?.pool),
    notifyOrigin: notifyLevel(filter?.origin),
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
    health,
  };
}

/** `{ "<address>": { healthy, failure_reason, response_code, rtt } }`, one entry per origin. */
function originEntries(value: unknown): Array<{ address: string; data: Raw }> {
  return raws(value).flatMap((entry) => Object.entries(entry)
    .filter((pair): pair is [string, Raw] => Boolean(obj(pair[1])))
    .map(([address, data]) => ({ address, data })));
}

/** Data center → verdict on the pool and its origins, folded into one verdict per pool and per origin. */
export function serializeHealth(raw: unknown): LbPoolHealth {
  const r = obj(raw);
  let popHealth = obj(r?.pop_health) ?? {};
  // A single, unkeyed verdict (the shape the schema describes) counts as one data center.
  if (typeof popHealth.healthy === 'boolean') popHealth = { Cloudflare: popHealth };
  const pops: LbPoolHealth['pops'] = [];
  const origins = new Map<string, LbOriginHealth>();
  for (const [name, value] of Object.entries(popHealth)) {
    const pop = obj(value);
    if (!pop) continue;
    pops.push({ name, healthy: pop.healthy === true });
    for (const { address, data } of originEntries(pop.origins)) {
      const current = origins.get(address) ?? { address, state: 'unknown', failureReason: null, responseCode: null, rtt: null, healthyPops: 0, pops: 0 };
      const healthy = data.healthy === true;
      current.pops += 1;
      if (healthy) current.healthyPops += 1;
      // The first failure seen explains the origin; a healthy origin shows its first round trip.
      if (!healthy && current.state !== 'unhealthy') {
        current.failureReason = str(data.failure_reason);
        current.responseCode = num(data.response_code);
        current.rtt = str(data.rtt);
      } else if (healthy && current.state === 'unknown') {
        current.responseCode = num(data.response_code);
        current.rtt = str(data.rtt);
      }
      current.state = current.healthyPops === current.pops ? 'healthy' : 'unhealthy';
      origins.set(address, current);
    }
  }
  const list = [...origins.values()];
  const healthyPops = pops.filter((pop) => pop.healthy).length;
  const state = !pops.length ? 'unknown'
    : healthyPops === 0 ? 'unhealthy'
      : healthyPops < pops.length || list.some((origin) => origin.state === 'unhealthy') ? 'degraded' : 'healthy';
  return { state, origins: list, pops };
}

function poolMap(value: unknown): Record<string, string[]> {
  const record = obj(value);
  if (!record) return {};
  return Object.fromEntries(Object.entries(record).map(([key, ids]) => [key, strings(ids)] as const).filter(([, ids]) => ids.length > 0));
}

export function serializeLoadBalancer(raw: unknown): LoadBalancer | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  const attributes = obj(r.session_affinity_attributes) ?? {};
  const location = obj(r.location_strategy);
  const random = obj(r.random_steering);
  const regionPools = poolMap(r.region_pools);
  return {
    id,
    name: str(r.name) ?? id,
    description: str(r.description) ?? '',
    enabled: r.enabled !== false,
    proxied: r.proxied === true,
    ttl: num(r.ttl),
    steeringPolicy: r.steering_policy === '' || r.steering_policy === undefined ? 'default' : oneOf(LB_STEERING_POLICIES, r.steering_policy, 'default'),
    defaultPools: strings(r.default_pools),
    fallbackPool: str(r.fallback_pool),
    sessionAffinity: oneOf(LB_SESSION_AFFINITIES, r.session_affinity || 'none', 'none'),
    sessionAffinityTtl: num(r.session_affinity_ttl),
    sessionAffinityAttributes: {
      samesite: oneOf(LB_SAMESITE, attributes.samesite, 'Auto'),
      secure: oneOf(LB_SECURE, attributes.secure, 'Auto'),
      zeroDowntimeFailover: oneOf(LB_ZERO_DOWNTIME_FAILOVER, attributes.zero_downtime_failover, 'none'),
      drainDuration: num(attributes.drain_duration) || null,
      headers: strings(attributes.headers),
      requireAllHeaders: attributes.require_all_headers === true,
    },
    failoverAcrossPools: obj(r.adaptive_routing)?.failover_across_pools === true,
    regionPools: Object.fromEntries(Object.entries(regionPools).filter(([region]) => (LB_REGIONS as readonly string[]).includes(region))),
    countryPools: poolMap(r.country_pools),
    popPools: poolMap(r.pop_pools),
    locationStrategy: location ? { preferEcs: str(location.prefer_ecs) ?? 'proximity', mode: str(location.mode) ?? 'pop' } : null,
    randomSteering: random ? {
      defaultWeight: num(random.default_weight),
      poolWeights: Object.fromEntries(Object.entries(obj(random.pool_weights) ?? {}).filter((pair): pair is [string, number] => typeof pair[1] === 'number')),
    } : null,
    rules: raws(r.rules).map((rule) => ({
      name: str(rule.name) ?? '', condition: str(rule.condition) ?? '', disabled: rule.disabled === true, priority: num(rule.priority), terminates: rule.terminates === true,
    })),
    poolSets: raws(r.pool_sets).length,
    networks: strings(r.networks),
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
  };
}

/** Every pool ID a load balancer can send traffic to. */
export function poolsOf(lb: LoadBalancer): string[] {
  return [...new Set([
    ...lb.defaultPools, ...(lb.fallbackPool ? [lb.fallbackPool] : []),
    ...Object.values(lb.regionPools).flat(), ...Object.values(lb.countryPools).flat(), ...Object.values(lb.popPools).flat(),
  ])];
}

function serializeEvent(raw: Raw, index: number): LbHealthEvent | null {
  const timestamp = str(raw.timestamp);
  if (!timestamp) return null;
  const pool = obj(raw.pool);
  return {
    id: String(num(raw.id) ?? str(raw.id) ?? `${timestamp}-${index}`),
    timestamp,
    poolId: str(pool?.id),
    poolName: str(pool?.name),
    poolHealthy: typeof pool?.healthy === 'boolean' && pool.changed !== false ? pool.healthy : null,
    origins: raws(raw.origins).map((origin) => ({
      name: str(origin.name) ?? str(origin.address) ?? '',
      address: str(origin.address) ?? str(origin.ip) ?? '',
      healthy: origin.healthy !== false,
      changed: origin.changed === true,
      failureReason: origin.healthy === false ? str(origin.failure_reason) : null,
    })),
  };
}

// =======================================================================================
// Reading
// =======================================================================================

interface Caller {
  auth: CfAuth;
  priority: RequestPriority;
  cfAccountId: string;
}

const callerOfZone = (ctx: ZoneContext): Caller => ({ auth: ctx.auth, priority: ctx.priority, cfAccountId: ctx.zone.cfAccountId });
const callerOfAccount = (ctx: AccountContext): Caller => ({ auth: ctx.auth, priority: ctx.priority, cfAccountId: ctx.cfAccountId });
const lbRoot = (caller: Caller, suffix = '') => `/accounts/${encodeURIComponent(caller.cfAccountId)}/load_balancers${suffix}`;
const zoneLbPath = (ctx: ZoneContext, suffix = '') => `/zones/${encodeURIComponent(ctx.zone.cfZoneId)}/load_balancers${suffix}`;
const poolPath = (caller: Caller, id: string, suffix = '') => lbRoot(caller, `/pools/${encodeURIComponent(id)}${suffix}`);
const monitorPath = (caller: Caller, id: string, suffix = '') => lbRoot(caller, `/monitors/${encodeURIComponent(id)}${suffix}`);
const zoneScope = (ctx: ZoneContext) => `zone:${ctx.zone.cfZoneId}`;
const accountScope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
/** Health is read for this many pools at most per page view; the rest show no health. */
const HEALTH_READS = 40;

async function readHealth(caller: Caller, pool: LbPool): Promise<LbPoolHealth | null> {
  if (!pool.enabled) return null;
  try {
    const res = await cfFetch<unknown>(caller.auth, poolPath(caller, pool.id, '/health'), { priority: caller.priority });
    return serializeHealth(res.result);
  } catch (err) {
    // A pool Cloudflare has not checked yet, or one it will not report on, simply shows no health.
    if (err instanceof CloudflareApiError) return null;
    throw err;
  }
}

async function listPoolsRaw(caller: Caller): Promise<LbPool[]> {
  const items = await cfFetchAll<unknown>(caller.auth, lbRoot(caller, '/pools'), { priority: caller.priority, perPage: 50, maxPages: 20 });
  return items.map((item) => serializePool(item)).filter((pool): pool is LbPool => pool !== null);
}

async function withHealth(caller: Caller, pools: LbPool[]): Promise<LbPool[]> {
  const health = await mapLimit(pools.slice(0, HEALTH_READS), 6, (pool) => readHealth(caller, pool));
  return pools.map((pool, index) => ({ ...pool, health: health[index] ?? null }));
}

async function listLoadBalancers(ctx: ZoneContext): Promise<LoadBalancer[]> {
  const items = await cfFetchAll<unknown>(ctx.auth, zoneLbPath(ctx), { priority: ctx.priority, perPage: 50, maxPages: 20 });
  return items.map(serializeLoadBalancer).filter((lb): lb is LoadBalancer => lb !== null).sort((a, b) => a.name.localeCompare(b.name));
}

/** The zone's load balancers and the pools they use, each with its health. */
export async function zoneOverview(ctx: ZoneContext): Promise<LoadBalancingOverview> {
  const caller = callerOfZone(ctx);
  let loadBalancers: LoadBalancer[];
  let pools: LbPool[];
  try {
    [loadBalancers, pools] = await Promise.all([listLoadBalancers(ctx), listPoolsRaw(caller)]);
  } catch (err) {
    return unavailable(ctx.auth.secret, err);
  }
  const used = new Set(loadBalancers.flatMap(poolsOf));
  return { available: true, accountId: ctx.zone.cfAccountId, loadBalancers, pools: await withHealth(caller, pools.filter((pool) => used.has(pool.id))) };
}

/** The account's pools, each with its health, and its monitors. */
export async function accountOverview(ctx: AccountContext): Promise<LbAccountOverview> {
  const caller = callerOfAccount(ctx);
  try {
    const [pools, monitors] = await Promise.all([
      listPoolsRaw(caller),
      cfFetchAll<unknown>(ctx.auth, lbRoot(caller, '/monitors'), { priority: ctx.priority, perPage: 50, maxPages: 20 }),
    ]);
    return {
      available: true,
      pools: (await withHealth(caller, pools)).sort((a, b) => a.name.localeCompare(b.name)),
      monitors: monitors.map(serializeMonitor).filter((monitor): monitor is LbMonitor => monitor !== null),
    };
  } catch (err) {
    return unavailable(ctx.auth.secret, err);
  }
}

const EVENT_DAYS = 7;

/**
 * Recent health changes of the pools the zone's load balancers use. Cloudflare keeps these under the user
 * (`/user/load_balancing_analytics/events`), which an account-owned API token cannot read: that is answered as
 * `available: false` too.
 */
export async function zoneHealthEvents(ctx: ZoneContext): Promise<LbHealthEvents> {
  let loadBalancers: LoadBalancer[];
  try {
    loadBalancers = await listLoadBalancers(ctx);
  } catch (err) {
    return unavailable(ctx.auth.secret, err);
  }
  const used = new Set(loadBalancers.flatMap(poolsOf));
  if (!used.size) return { available: true, events: [] };
  try {
    const res = await cfFetch<unknown[]>(ctx.auth, '/user/load_balancing_analytics/events', {
      priority: ctx.priority, query: { since: new Date(Date.now() - EVENT_DAYS * 86_400_000).toISOString(), per_page: 100, page: 1 },
    });
    const events = raws(res.result).map(serializeEvent).filter((event): event is LbHealthEvent => event !== null && (!event.poolId || used.has(event.poolId)));
    return { available: true, events: events.sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 50) };
  } catch (err) {
    if (err instanceof CloudflareApiError && (err.status === 401 || err.status === 403 || err.status === 402)) {
      return { available: false, message: sanitizeUpstreamMessage(err, [ctx.auth.secret]) };
    }
    throw err;
  }
}

/** One pool's health, read fresh. */
export async function poolHealth(ctx: AccountContext, poolId: string): Promise<LbPoolHealth> {
  const caller = callerOfAccount(ctx);
  try {
    const res = await cfFetch<unknown>(ctx.auth, poolPath(caller, poolId, '/health'), { priority: ctx.priority });
    return serializeHealth(res.result);
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Pool not found');
    throw err;
  }
}

async function readPool(caller: Caller, id: string): Promise<LbPool> {
  try {
    const pool = serializePool((await cfFetch<unknown>(caller.auth, poolPath(caller, id), { priority: caller.priority })).result);
    if (pool) return pool;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Pool not found');
    throw err;
  }
  throw new ApiError(404, 'Pool not found');
}

async function readMonitor(caller: Caller, id: string): Promise<LbMonitor> {
  try {
    const monitor = serializeMonitor((await cfFetch<unknown>(caller.auth, monitorPath(caller, id), { priority: caller.priority })).result);
    if (monitor) return monitor;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Monitor not found');
    throw err;
  }
  throw new ApiError(404, 'Monitor not found');
}

async function readLoadBalancer(ctx: ZoneContext, id: string): Promise<LoadBalancer> {
  try {
    const lb = serializeLoadBalancer((await cfFetch<unknown>(ctx.auth, zoneLbPath(ctx, `/${encodeURIComponent(id)}`), { priority: ctx.priority })).result);
    if (lb) return lb;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Load balancer not found');
    throw err;
  }
  throw new ApiError(404, 'Load balancer not found');
}

// =======================================================================================
// Load balancers (zone)
// =======================================================================================

function lbBody(input: Parsed<typeof LoadBalancerSchema>) {
  const attributes = input.sessionAffinityAttributes;
  return {
    name: input.name,
    description: input.description,
    enabled: input.enabled,
    proxied: input.proxied,
    ...(input.proxied || input.ttl === null ? {} : { ttl: input.ttl }),
    steering_policy: input.steeringPolicy === 'default' ? '' : input.steeringPolicy,
    default_pools: input.defaultPools,
    fallback_pool: input.fallbackPool,
    region_pools: input.regionPools,
    session_affinity: input.sessionAffinity,
    ...(input.sessionAffinityTtl === null ? {} : { session_affinity_ttl: input.sessionAffinityTtl }),
    session_affinity_attributes: {
      samesite: attributes.samesite,
      secure: attributes.secure,
      zero_downtime_failover: attributes.zeroDowntimeFailover,
      ...(attributes.drainDuration ? { drain_duration: attributes.drainDuration } : {}),
      headers: attributes.headers,
      require_all_headers: attributes.requireAllHeaders,
    },
    adaptive_routing: { failover_across_pools: input.failoverAcrossPools },
  };
}

function assertInZone(ctx: ZoneContext, name: string) {
  const zone = ctx.zone.name.toLowerCase();
  if (name !== zone && !name.endsWith(`.${zone}`)) throw fieldProblem('name', 'notInZone', `The hostname must be ${zone} or one of its subdomains`);
}

export async function createLoadBalancer(ctx: ZoneContext, actor: Actor, input: LoadBalancerInput): Promise<LoadBalancer> {
  const parsed = LoadBalancerSchema.parse(input);
  assertInZone(ctx, parsed.name);
  return auditedWrite(
    {
      actor, action: 'load_balancing.lb.create', targetScope: zoneScope(ctx), secret: ctx.auth.secret,
      summary: `Created load balancer ${parsed.name} (${parsed.defaultPools.length} pool${parsed.defaultPools.length === 1 ? '' : 's'}, steering ${parsed.steeringPolicy}, ${parsed.proxied ? 'proxied' : 'DNS only'})`,
    },
    async () => {
      const lb = serializeLoadBalancer((await cfFetch<unknown>(ctx.auth, zoneLbPath(ctx), { priority: ctx.priority, method: 'POST', body: lbBody(parsed) })).result);
      if (!lb) throw new ApiError(502, 'Cloudflare did not return the new load balancer');
      return lb;
    }
  );
}

export async function updateLoadBalancer(ctx: ZoneContext, actor: Actor, id: string, input: LoadBalancerInput): Promise<LoadBalancer> {
  const current = await readLoadBalancer(ctx, id);
  const parsed = LoadBalancerSchema.parse(input);
  assertInZone(ctx, parsed.name);
  const changes = [
    parsed.name !== current.name && `hostname ${parsed.name}`,
    parsed.defaultPools.join(',') !== current.defaultPools.join(',') && `pools ${parsed.defaultPools.length}`,
    parsed.fallbackPool !== current.fallbackPool && 'fallback pool',
    parsed.steeringPolicy !== current.steeringPolicy && `steering ${parsed.steeringPolicy}`,
    parsed.proxied !== current.proxied && (parsed.proxied ? 'proxied' : 'DNS only'),
    parsed.sessionAffinity !== current.sessionAffinity && `session affinity ${parsed.sessionAffinity}`,
    parsed.enabled !== current.enabled && (parsed.enabled ? 'enabled' : 'disabled'),
  ].filter(Boolean).join('; ') || 'settings';
  return auditedWrite(
    { actor, action: 'load_balancing.lb.update', targetScope: zoneScope(ctx), secret: ctx.auth.secret, summary: `Load balancer ${current.name}: ${changes}` },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, zoneLbPath(ctx, `/${encodeURIComponent(id)}`), { priority: ctx.priority, method: 'PATCH', body: lbBody(parsed) });
      return serializeLoadBalancer(res.result) ?? readLoadBalancer(ctx, id);
    }
  );
}

export async function setLoadBalancerEnabled(ctx: ZoneContext, actor: Actor, id: string, enabled: boolean): Promise<LoadBalancer> {
  const current = await readLoadBalancer(ctx, id);
  return auditedWrite(
    { actor, action: 'load_balancing.lb.update', targetScope: zoneScope(ctx), secret: ctx.auth.secret, summary: `${enabled ? 'Enabled' : 'Disabled'} load balancer ${current.name}` },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, zoneLbPath(ctx, `/${encodeURIComponent(id)}`), { priority: ctx.priority, method: 'PATCH', body: { enabled } });
      return serializeLoadBalancer(res.result) ?? { ...current, enabled };
    }
  );
}

export async function deleteLoadBalancer(ctx: ZoneContext, actor: Actor, id: string): Promise<void> {
  const current = await readLoadBalancer(ctx, id);
  await auditedWrite(
    { actor, action: 'load_balancing.lb.delete', targetScope: zoneScope(ctx), secret: ctx.auth.secret, summary: `Deleted load balancer ${current.name}` },
    () => cfFetch(ctx.auth, zoneLbPath(ctx, `/${encodeURIComponent(id)}`), { priority: ctx.priority, method: 'DELETE' })
  );
}

// =======================================================================================
// Pools (account)
// =======================================================================================

function poolBody(input: Parsed<typeof LbPoolSchema>) {
  return {
    name: input.name,
    description: input.description,
    enabled: input.enabled,
    minimum_origins: input.minimumOrigins,
    monitor: input.monitorId,
    origin_steering: { policy: input.originSteering },
    check_regions: input.checkRegions,
    notification_email: input.notificationEmail,
    notification_filter: { pool: notifyFilter(input.notifyPool), origin: notifyFilter(input.notifyOrigin) },
    origins: input.origins.map((origin) => ({
      name: origin.name,
      address: origin.address,
      weight: origin.weight,
      enabled: origin.enabled,
      port: origin.port,
      header: origin.hostHeader ? { Host: [origin.hostHeader] } : {},
      ...(origin.flattenCname !== undefined ? { flatten_cname: origin.flattenCname } : {}),
      ...(origin.virtualNetworkId ? { virtual_network_id: origin.virtualNetworkId } : {}),
    })),
  };
}

const originSummary = (input: Parsed<typeof LbPoolSchema>) =>
  input.origins.map((origin) => `${origin.name} ${origin.address}${origin.enabled ? '' : ' (off)'}`).join(', ');

export async function createPool(ctx: AccountContext, actor: Actor, input: LbPoolInput): Promise<LbPool> {
  const parsed = LbPoolSchema.parse(input);
  return auditedWrite(
    { actor, action: 'load_balancing.pool.create', targetScope: accountScope(ctx), secret: ctx.auth.secret, summary: `Created pool ${parsed.name}: ${originSummary(parsed)}` },
    async () => {
      const pool = serializePool((await cfFetch<unknown>(ctx.auth, lbRoot(callerOfAccount(ctx), '/pools'), { priority: ctx.priority, method: 'POST', body: poolBody(parsed) })).result);
      if (!pool) throw new ApiError(502, 'Cloudflare did not return the new pool');
      return pool;
    }
  );
}

export async function updatePool(ctx: AccountContext, actor: Actor, id: string, input: LbPoolInput): Promise<LbPool> {
  const caller = callerOfAccount(ctx);
  const current = await readPool(caller, id);
  const parsed = LbPoolSchema.parse(input);
  const changes = [
    parsed.name !== current.name && `name ${parsed.name}`,
    JSON.stringify(parsed.origins.map((o) => [o.name, o.address, o.weight, o.enabled, o.hostHeader]))
      !== JSON.stringify(current.origins.map((o) => [o.name, o.address, o.weight, o.enabled, o.hostHeader])) && `origins ${originSummary(parsed)}`,
    parsed.monitorId !== current.monitorId && (parsed.monitorId ? 'monitor changed' : 'monitor removed'),
    parsed.minimumOrigins !== current.minimumOrigins && `minimum origins ${parsed.minimumOrigins}`,
    parsed.enabled !== current.enabled && (parsed.enabled ? 'enabled' : 'disabled'),
  ].filter(Boolean).join('; ') || 'settings';
  return auditedWrite(
    { actor, action: 'load_balancing.pool.update', targetScope: accountScope(ctx), secret: ctx.auth.secret, summary: `Pool ${current.name}: ${changes}` },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, poolPath(caller, id), { priority: ctx.priority, method: 'PATCH', body: poolBody(parsed) });
      return serializePool(res.result) ?? readPool(caller, id);
    }
  );
}

export async function setPoolEnabled(ctx: AccountContext, actor: Actor, id: string, enabled: boolean): Promise<LbPool> {
  const caller = callerOfAccount(ctx);
  const current = await readPool(caller, id);
  return auditedWrite(
    { actor, action: 'load_balancing.pool.update', targetScope: accountScope(ctx), secret: ctx.auth.secret, summary: `${enabled ? 'Enabled' : 'Disabled'} pool ${current.name}` },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, poolPath(caller, id), { priority: ctx.priority, method: 'PATCH', body: { enabled } });
      return serializePool(res.result) ?? { ...current, enabled };
    }
  );
}

/** Cloudflare refuses to delete a pool a load balancer still uses; its message names the load balancer. */
export async function deletePool(ctx: AccountContext, actor: Actor, id: string): Promise<void> {
  const caller = callerOfAccount(ctx);
  const current = await readPool(caller, id);
  await auditedWrite(
    { actor, action: 'load_balancing.pool.delete', targetScope: accountScope(ctx), secret: ctx.auth.secret, summary: `Deleted pool ${current.name}` },
    () => cfFetch(ctx.auth, poolPath(caller, id), { priority: ctx.priority, method: 'DELETE' })
  );
}

// =======================================================================================
// Monitors (account)
// =======================================================================================

function monitorBody(input: Parsed<typeof LbMonitorSchema>) {
  const web = input.type === 'http' || input.type === 'https';
  return {
    type: input.type,
    description: input.description,
    ...(input.method ? { method: input.method } : {}),
    ...(input.port ? { port: input.port } : {}),
    interval: input.interval,
    timeout: input.timeout,
    retries: input.retries,
    consecutive_up: input.consecutiveUp,
    consecutive_down: input.consecutiveDown,
    ...(web ? {
      path: input.path,
      expected_codes: input.expectedCodes,
      expected_body: input.expectedBody,
      follow_redirects: input.followRedirects,
      allow_insecure: input.allowInsecure,
      probe_zone: input.probeZone,
      header: headerMap(input.headers),
    } : {}),
  };
}

const monitorLabel = (monitor: { type: string; path?: string; description?: string }) =>
  `${monitor.type.toUpperCase()}${monitor.type.startsWith('http') && monitor.path ? ` ${monitor.path}` : ''}${monitor.description ? ` (${monitor.description})` : ''}`;

export async function createMonitor(ctx: AccountContext, actor: Actor, input: LbMonitorInput): Promise<LbMonitor> {
  const parsed = LbMonitorSchema.parse(input);
  return auditedWrite(
    { actor, action: 'load_balancing.monitor.create', targetScope: accountScope(ctx), secret: ctx.auth.secret, summary: `Created monitor ${monitorLabel(parsed)} every ${parsed.interval}s` },
    async () => {
      const monitor = serializeMonitor((await cfFetch<unknown>(ctx.auth, lbRoot(callerOfAccount(ctx), '/monitors'), { priority: ctx.priority, method: 'POST', body: monitorBody(parsed) })).result);
      if (!monitor) throw new ApiError(502, 'Cloudflare did not return the new monitor');
      return monitor;
    }
  );
}

export async function updateMonitor(ctx: AccountContext, actor: Actor, id: string, input: LbMonitorInput): Promise<LbMonitor> {
  const caller = callerOfAccount(ctx);
  const current = await readMonitor(caller, id);
  const parsed = LbMonitorSchema.parse(input);
  return auditedWrite(
    { actor, action: 'load_balancing.monitor.update', targetScope: accountScope(ctx), secret: ctx.auth.secret, summary: `Monitor ${monitorLabel(current)}: now ${monitorLabel(parsed)} every ${parsed.interval}s` },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, monitorPath(caller, id), { priority: ctx.priority, method: 'PATCH', body: monitorBody(parsed) });
      return serializeMonitor(res.result) ?? readMonitor(caller, id);
    }
  );
}

/** Cloudflare refuses to delete a monitor a pool still uses. */
export async function deleteMonitor(ctx: AccountContext, actor: Actor, id: string): Promise<void> {
  const caller = callerOfAccount(ctx);
  const current = await readMonitor(caller, id);
  await auditedWrite(
    { actor, action: 'load_balancing.monitor.delete', targetScope: accountScope(ctx), secret: ctx.auth.secret, summary: `Deleted monitor ${monitorLabel(current)}` },
    () => cfFetch(ctx.auth, monitorPath(caller, id), { priority: ctx.priority, method: 'DELETE' })
  );
}

/**
 * Tries monitor settings against the pools that use the monitor, without saving them. Nothing is kept, so there is
 * no audit row; the route still asks for the write capability, as Cloudflare sends real probes to the origins.
 */
export async function previewMonitor(ctx: AccountContext, id: string, input: LbMonitorInput): Promise<LbPreviewStart> {
  const parsed = LbMonitorSchema.parse(input);
  const caller = callerOfAccount(ctx);
  try {
    const res = await cfFetch<unknown>(ctx.auth, monitorPath(caller, id, '/preview'), { priority: ctx.priority, method: 'POST', body: monitorBody(parsed) });
    const result = obj(res.result);
    const previewId = str(result?.preview_id);
    if (!previewId) throw new ApiError(502, 'Cloudflare did not start the preview');
    const pools = Object.fromEntries(Object.entries(obj(result?.pools) ?? {}).filter((pair): pair is [string, string] => typeof pair[1] === 'string'));
    return { previewId, pools };
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Monitor not found');
    throw err;
  }
}

export async function previewResult(ctx: AccountContext, previewId: string): Promise<LbPreviewResult> {
  const caller = callerOfAccount(ctx);
  let result: Raw | null;
  try {
    result = obj((await cfFetch<unknown>(ctx.auth, lbRoot(caller, `/preview/${encodeURIComponent(previewId)}`), { priority: ctx.priority })).result);
  } catch (err) {
    // Until the probes report, Cloudflare has nothing to show for the preview.
    if (err instanceof CloudflareApiError && err.status === 404) return { done: false, pools: [] };
    throw err;
  }
  const pools = Object.entries(result ?? {}).flatMap(([id, value]) => {
    const pool = obj(value);
    if (!pool) return [];
    const health = serializeHealth({ pop_health: { Preview: pool } });
    return [{ id, name: null, healthy: pool.healthy === true, origins: health.origins }];
  });
  return { done: pools.length > 0, pools };
}
