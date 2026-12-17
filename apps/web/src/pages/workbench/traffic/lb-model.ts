import type {
  HealthCheck, HealthCheckInput, LbHeader, LbHealthState, LbMonitor, LbMonitorInput, LbPool, LbPoolInput, LoadBalancer, LoadBalancerInput,
} from '@flarehub/shared';

/** Pure helpers of the Traffic tab's Load Balancing and Health Checks sections (no React). */

/** One verdict for a load balancer from the pools it can send traffic to (unknown pools are left out). */
export function lbHealth(lb: LoadBalancer, pools: readonly LbPool[]): LbHealthState {
  const ids = new Set([...lb.defaultPools, ...(lb.fallbackPool ? [lb.fallbackPool] : [])]);
  const states = pools.filter((pool) => ids.has(pool.id) && pool.enabled && pool.health).map((pool) => pool.health!.state).filter((state) => state !== 'unknown');
  if (!states.length) return 'unknown';
  if (states.every((state) => state === 'healthy')) return 'healthy';
  if (states.every((state) => state === 'unhealthy')) return 'unhealthy';
  return 'degraded';
}

/** "Name: value" lines to headers; blank lines are skipped, a line without a colon is a name with an empty value. */
export function parseHeaders(text: string): LbHeader[] {
  return text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const at = line.indexOf(':');
    return at < 0 ? { name: line, value: '' } : { name: line.slice(0, at).trim(), value: line.slice(at + 1).trim() };
  });
}

export const headersText = (headers: readonly LbHeader[]) => headers.map((header) => `${header.name}: ${header.value}`).join('\n');

/** A number field's text as the schema reads it: empty is "not set". */
export function numberOrUndefined(text: string): number | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : Number.NaN;
}

export const numberOrNull = (text: string) => numberOrUndefined(text) ?? null;

/** Comma or line separated values, trimmed, without blanks or repeats. */
export function splitList(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean))];
}

/** The form values of an existing load balancer, so a change resends everything else as it was. */
export function lbInput(lb: LoadBalancer): LoadBalancerInput {
  return {
    name: lb.name,
    description: lb.description,
    enabled: lb.enabled,
    proxied: lb.proxied,
    ttl: lb.proxied ? null : lb.ttl,
    steeringPolicy: lb.steeringPolicy,
    defaultPools: lb.defaultPools,
    fallbackPool: lb.fallbackPool ?? lb.defaultPools[0] ?? '',
    sessionAffinity: lb.sessionAffinity,
    sessionAffinityTtl: lb.sessionAffinityTtl,
    sessionAffinityAttributes: lb.sessionAffinityAttributes,
    failoverAcrossPools: lb.failoverAcrossPools,
    regionPools: lb.regionPools,
  };
}

export function poolInput(pool: LbPool): LbPoolInput {
  return {
    name: pool.name,
    description: pool.description,
    enabled: pool.enabled,
    origins: pool.origins.map(({ disabledAt: _disabled, ...origin }) => origin),
    monitorId: pool.monitorId,
    minimumOrigins: pool.minimumOrigins,
    originSteering: pool.originSteering,
    checkRegions: pool.checkRegions,
    notificationEmail: pool.notificationEmail,
    notifyPool: pool.notifyPool,
    notifyOrigin: pool.notifyOrigin,
  };
}

export function monitorInput(monitor: LbMonitor): LbMonitorInput {
  const { id: _id, createdOn: _created, modifiedOn: _modified, ...rest } = monitor;
  return { ...rest, path: rest.path || '/', expectedCodes: rest.expectedCodes || '200' };
}

export function checkInput(check: HealthCheck): HealthCheckInput {
  const { id: _id, createdOn: _created, modifiedOn: _modified, status: _status, failureReason: _reason, ...rest } = check;
  return rest;
}

/** What a load balancer keeps that FlareHub's form does not edit, for a note in the form and the detail. */
export function keptSettings(lb: LoadBalancer): Array<'countryPools' | 'popPools' | 'rules' | 'poolSets' | 'locationStrategy' | 'randomSteering'> {
  return [
    Object.keys(lb.countryPools).length > 0 && 'countryPools' as const,
    Object.keys(lb.popPools).length > 0 && 'popPools' as const,
    lb.rules.length > 0 && 'rules' as const,
    lb.poolSets > 0 && 'poolSets' as const,
    lb.locationStrategy !== null && 'locationStrategy' as const,
    lb.randomSteering !== null && Object.keys(lb.randomSteering.poolWeights).length > 0 && 'randomSteering' as const,
  ].filter((item): item is Exclude<typeof item, false> => item !== false);
}

/** The pools a load balancer sends traffic to, in failover order, the fallback last (once). */
export function lbPoolOrder(lb: LoadBalancer): Array<{ id: string; fallback: boolean }> {
  const order = lb.defaultPools.map((id) => ({ id, fallback: id === lb.fallbackPool }));
  if (lb.fallbackPool && !lb.defaultPools.includes(lb.fallbackPool)) order.push({ id: lb.fallbackPool, fallback: true });
  return order;
}

/** Load balancers of the zone that use a pool anywhere (Cloudflare refuses to delete a pool any of them names). */
export const lbsUsingPool = (lbs: readonly LoadBalancer[], poolId: string) => lbs.filter((lb) =>
  lb.defaultPools.includes(poolId) || lb.fallbackPool === poolId
  || [lb.regionPools, lb.countryPools, lb.popPools].some((map) => Object.values(map).some((ids) => ids?.includes(poolId))));

/** Moves the item at `index` by `delta` places (a failover order edited with up / down buttons). */
export function move<T>(items: readonly T[], index: number, delta: number): T[] {
  const target = index + delta;
  if (target < 0 || target >= items.length) return [...items];
  const next = [...items];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}
