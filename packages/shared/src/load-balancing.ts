import { z } from 'zod';
import type { ProductUnavailable } from './hyperdrive';
import { FORMATS, keyed, pattern } from './validation';

/**
 * Load Balancing. Load balancers are zone resources (`/zones/{zone_id}/load_balancers`): a hostname of the zone
 * that answers with the origins of its pools. Pools and their monitors belong to the account
 * (`/accounts/{account_id}/load_balancers/pools`, `.../monitors`) and can serve load balancers on any of its zones.
 * Load Balancing is a paid add-on: an account without it is answered with `available: false`.
 */

/** Regions health checks of a pool can run from (CHINA and ALL_REGIONS are Enterprise only). */
export const LB_CHECK_REGIONS = ['WNAM', 'ENAM', 'WEU', 'EEU', 'NSAM', 'SSAM', 'OC', 'ME', 'NAF', 'SAF', 'SAS', 'SEAS', 'NEAS', 'CHINA', 'ALL_REGIONS'] as const;
export type LbCheckRegion = (typeof LB_CHECK_REGIONS)[number];

/** Regions a load balancer can steer by (`region_pools`). */
export const LB_REGIONS = ['WNAM', 'ENAM', 'WEU', 'EEU', 'NSAM', 'SSAM', 'OC', 'ME', 'NAF', 'SAF', 'SAS', 'SEAS', 'NEAS'] as const;
export type LbRegion = (typeof LB_REGIONS)[number];

/** `default` is Cloudflare's empty policy: the default pools, or region / country pools when the load balancer has them. */
export const LB_STEERING_POLICIES = ['default', 'off', 'geo', 'random', 'dynamic_latency', 'proximity', 'least_outstanding_requests', 'least_connections'] as const;
export type LbSteeringPolicy = (typeof LB_STEERING_POLICIES)[number];

export const LB_SESSION_AFFINITIES = ['none', 'cookie', 'ip_cookie', 'header'] as const;
export type LbSessionAffinity = (typeof LB_SESSION_AFFINITIES)[number];

export const LB_SAMESITE = ['Auto', 'Lax', 'None', 'Strict'] as const;
export const LB_SECURE = ['Auto', 'Always', 'Never'] as const;
export const LB_ZERO_DOWNTIME_FAILOVER = ['none', 'temporary', 'sticky'] as const;
export const LB_PREFER_ECS = ['always', 'never', 'proximity', 'geo'] as const;
export const LB_LOCATION_MODES = ['pop', 'resolver_ip'] as const;

export const LB_ORIGIN_STEERING = ['random', 'hash', 'least_outstanding_requests', 'least_connections'] as const;
export type LbOriginSteering = (typeof LB_ORIGIN_STEERING)[number];

export const LB_MONITOR_TYPES = ['http', 'https', 'tcp', 'udp_icmp', 'icmp_ping', 'smtp'] as const;
export type LbMonitorType = (typeof LB_MONITOR_TYPES)[number];

/** Which health notifications a pool sends for itself or its origins (Cloudflare's `notification_filter`). */
export const LB_NOTIFY_LEVELS = ['all', 'unhealthy', 'none'] as const;
export type LbNotifyLevel = (typeof LB_NOTIFY_LEVELS)[number];

/** Cloudflare's health check interval bounds, in seconds (the lowest one a plan allows may be higher). */
export const LB_MONITOR_INTERVAL = { min: 5, max: 3600 } as const;

const IP = z.union([z.ipv4(), z.ipv6()]);
const isHostOrIp = (value: string) => FORMATS.hostname.test(value) || IP.safeParse(value).success;

/** An origin, health check target or Host header: a hostname or an IP address. */
export const HostOrIp = z.string().trim().toLowerCase().min(1, { message: 'Enter an address', ...keyed('required') }).max(253)
  .refine(isHostOrIp, { message: 'Enter a hostname or an IP address', ...keyed('widgetDomain') });

/** Pool, origin and health check names: letters, digits, "-" and "_". */
const LbName = z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(100).regex(...pattern('lbName'));

const Id = z.string().trim().min(1).regex(/^[A-Za-z0-9_-]{1,64}$/, 'Expected a Cloudflare ID');
const Description = z.string().trim().max(1024).default('');

/** An HTTP header a health check sends; several values of one name are several rows. */
export const LbHeaderSchema = z.object({
  name: z.string().trim().min(1, { message: 'Enter a header name', ...keyed('required') }).max(100).regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, 'Not a valid header name'),
  value: z.string().trim().max(1024),
}).strict();
export type LbHeader = z.infer<typeof LbHeaderSchema>;

// =======================================================================================
// Monitors (account)
// =======================================================================================

/** Shared by the monitors of load balancer pools; HTTP options are ignored for the other types. */
export const LbMonitorSchema = z.object({
  type: z.enum(LB_MONITOR_TYPES).default('http'),
  description: Description,
  /** GET / HEAD for HTTP(S), `connection_established` for TCP; empty for Cloudflare's default. */
  method: z.string().trim().max(32).default(''),
  path: z.string().trim().max(2048).default('/'),
  /** 0 or empty: the protocol's default port. Required for TCP, UDP and SMTP. */
  port: z.number().int().min(0).max(65535).nullable().default(null),
  /** A code or range such as `200` or `2xx`; HTTP(S) only. */
  expectedCodes: z.string().trim().max(32).default('200'),
  expectedBody: z.string().max(1024).default(''),
  interval: z.number().int().min(LB_MONITOR_INTERVAL.min).max(LB_MONITOR_INTERVAL.max).default(60),
  timeout: z.number().int().min(1).max(10).default(5),
  retries: z.number().int().min(0).max(5).default(2),
  consecutiveUp: z.number().int().min(1).max(10).default(1),
  consecutiveDown: z.number().int().min(1).max(10).default(1),
  followRedirects: z.boolean().default(false),
  allowInsecure: z.boolean().default(false),
  /** A zone the probes pretend to visit (its Host and SNI). */
  probeZone: z.string().trim().max(253).default(''),
  headers: z.array(LbHeaderSchema).max(20).default([]),
}).strict().superRefine((value, ctx) => {
  const web = value.type === 'http' || value.type === 'https';
  if (web && !/^\/\S*$/.test(value.path)) ctx.addIssue({ code: 'custom', path: ['path'], message: 'The path starts with /', ...keyed('lbPath') });
  if (web && !/^[1-5](?:\d\d|xx)$/i.test(value.expectedCodes)) {
    ctx.addIssue({ code: 'custom', path: ['expectedCodes'], message: 'Enter a code such as 200 or a range such as 2xx', ...keyed('lbExpectedCodes') });
  }
  if ((value.type === 'tcp' || value.type === 'udp_icmp' || value.type === 'smtp') && !value.port) {
    ctx.addIssue({ code: 'custom', path: ['port'], message: 'This type of check needs a port', ...keyed('required') });
  }
  // Cloudflare refuses a schedule where the retries of one check run into the next one.
  if (value.interval <= value.timeout * (value.retries + 1)) {
    ctx.addIssue({ code: 'custom', path: ['interval'], message: 'The interval must be longer than timeout × (retries + 1)', params: { key: 'lbInterval', least: value.timeout * (value.retries + 1) + 1 } });
  }
});
export type LbMonitorInput = z.input<typeof LbMonitorSchema>;

export interface LbMonitor {
  id: string;
  type: LbMonitorType;
  description: string;
  method: string;
  path: string;
  port: number | null;
  expectedCodes: string;
  expectedBody: string;
  interval: number;
  timeout: number;
  retries: number;
  consecutiveUp: number;
  consecutiveDown: number;
  followRedirects: boolean;
  allowInsecure: boolean;
  probeZone: string;
  headers: LbHeader[];
  createdOn: string | null;
  modifiedOn: string | null;
}

// =======================================================================================
// Pools (account)
// =======================================================================================

export const LbOriginSchema = z.object({
  name: LbName,
  address: HostOrIp,
  /** Share of the pool's traffic relative to the other origins, 0–1 in steps of 0.01. */
  weight: z.number().min(0).max(1).default(1).transform((value) => Math.round(value * 100) / 100),
  enabled: z.boolean().default(true),
  /** 0: the protocol's default port. */
  port: z.number().int().min(0).max(65535).default(0),
  /** The Host header requests to this origin carry, when it is not the load balancer's hostname. */
  hostHeader: z.string().trim().toLowerCase().max(253).default('')
    .refine((value) => !value || isHostOrIp(value), { message: 'Enter a hostname or an IP address', ...keyed('widgetDomain') }),
  /** Kept as Cloudflare has them: FlareHub shows but does not edit these. */
  flattenCname: z.boolean().optional(),
  virtualNetworkId: z.string().trim().max(64).optional(),
}).strict();
export type LbOriginInput = z.input<typeof LbOriginSchema>;

export const LbPoolSchema = z.object({
  name: LbName,
  description: Description,
  enabled: z.boolean().default(true),
  origins: z.array(LbOriginSchema).min(1, { message: 'Add at least one origin' }).max(64),
  /** The monitor that checks the origins; none means the pool is never health checked. */
  monitorId: Id.nullable().default(null),
  minimumOrigins: z.number().int().min(1).max(64).default(1),
  originSteering: z.enum(LB_ORIGIN_STEERING).default('random'),
  /** Null: every Cloudflare data center (Cloudflare's default). */
  checkRegions: z.array(z.enum(LB_CHECK_REGIONS)).min(1).max(LB_CHECK_REGIONS.length).nullable().default(null),
  /** Deprecated by Cloudflare in favour of Notifications, still honoured. */
  notificationEmail: z.string().trim().max(254).default('')
    .refine((value) => !value || value.split(',').every((email) => z.email().safeParse(email.trim()).success), { message: 'Enter email addresses separated by commas', params: { format: 'email' } }),
  notifyPool: z.enum(LB_NOTIFY_LEVELS).default('all'),
  notifyOrigin: z.enum(LB_NOTIFY_LEVELS).default('all'),
}).strict().superRefine((value, ctx) => {
  const seen = new Map<string, number>();
  value.origins.forEach((origin, index) => {
    const key = origin.name.toLowerCase();
    if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['origins', index, 'name'], message: 'Each origin needs its own name', ...keyed('duplicate') });
    seen.set(key, index);
  });
  if (value.minimumOrigins > value.origins.length) {
    ctx.addIssue({ code: 'custom', path: ['minimumOrigins'], message: 'More than the pool has origins', params: { key: 'lbMinimumOrigins', count: value.origins.length } });
  }
});
export type LbPoolInput = z.input<typeof LbPoolSchema>;

/** Turns a pool on or off (the only change made without the whole form). */
export const LbEnabledSchema = z.object({ enabled: z.boolean() }).strict();

export interface LbOrigin {
  name: string;
  address: string;
  weight: number;
  enabled: boolean;
  port: number;
  hostHeader: string;
  flattenCname?: boolean;
  virtualNetworkId?: string;
  disabledAt: string | null;
}

export type LbHealthState = 'healthy' | 'degraded' | 'unhealthy' | 'unknown';

export interface LbOriginHealth {
  address: string;
  /** Healthy from every data center that checks it; unhealthy from at least one; unknown when none reported. */
  state: 'healthy' | 'unhealthy' | 'unknown';
  failureReason: string | null;
  responseCode: number | null;
  rtt: string | null;
  /** Data centers that report it healthy, of `pops`. */
  healthyPops: number;
  pops: number;
}

/** A pool's health as Cloudflare's data centers see it (`/pools/{id}/health`). */
export interface LbPoolHealth {
  state: LbHealthState;
  origins: LbOriginHealth[];
  /** Data centers that check the pool, with their verdict on it. */
  pops: Array<{ name: string; healthy: boolean }>;
}

export interface LbPool {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  origins: LbOrigin[];
  monitorId: string | null;
  minimumOrigins: number;
  originSteering: LbOriginSteering;
  checkRegions: LbCheckRegion[] | null;
  notificationEmail: string;
  notifyPool: LbNotifyLevel;
  notifyOrigin: LbNotifyLevel;
  createdOn: string | null;
  modifiedOn: string | null;
  /** Null when the health could not be read (the pool is new, disabled or Cloudflare refused). */
  health: LbPoolHealth | null;
}

// =======================================================================================
// Load balancers (zone)
// =======================================================================================

const PoolIds = z.array(Id).max(32);

export const LbSessionAttributesSchema = z.object({
  samesite: z.enum(LB_SAMESITE).default('Auto'),
  secure: z.enum(LB_SECURE).default('Auto'),
  zeroDowntimeFailover: z.enum(LB_ZERO_DOWNTIME_FAILOVER).default('none'),
  /** Seconds a draining origin keeps its sessions; 0 or null: not set. */
  drainDuration: z.number().int().min(0).max(3600).nullable().default(null),
  /** For header affinity: the request headers sessions are keyed on. */
  headers: z.array(z.string().trim().min(1).max(100)).max(100).default([]),
  requireAllHeaders: z.boolean().default(false),
}).strict();

export const LoadBalancerSchema = z.object({
  /** The DNS hostname, in the zone. */
  name: z.string().trim().toLowerCase().min(1, { message: 'Enter a hostname', ...keyed('required') }).regex(...pattern('hostname')),
  description: Description,
  enabled: z.boolean().default(true),
  proxied: z.boolean().default(true),
  /** DNS answer TTL in seconds; only used when not proxied. */
  ttl: z.number().int().min(30).max(86400).nullable().default(null),
  steeringPolicy: z.enum(LB_STEERING_POLICIES).default('off'),
  /** Pool IDs in failover order. */
  defaultPools: PoolIds.min(1, { message: 'Add at least one pool' }),
  /** The pool used when every other pool is unhealthy. */
  fallbackPool: Id,
  sessionAffinity: z.enum(LB_SESSION_AFFINITIES).default('none'),
  /** Seconds until a session expires. */
  sessionAffinityTtl: z.number().int().min(30).max(604800).nullable().default(null),
  sessionAffinityAttributes: LbSessionAttributesSchema.default({ samesite: 'Auto', secure: 'Auto', zeroDowntimeFailover: 'none', drainDuration: null, headers: [], requireAllHeaders: false }),
  /** Retry a failed request on a healthy origin of another pool (adaptive routing). */
  failoverAcrossPools: z.boolean().default(false),
  /** Region code → pool IDs in failover order, for geo steering. */
  regionPools: z.partialRecord(z.enum(LB_REGIONS), PoolIds.min(1)).default({}),
}).strict().superRefine((value, ctx) => {
  const seen = new Set<string>();
  value.defaultPools.forEach((id, index) => {
    if (seen.has(id)) ctx.addIssue({ code: 'custom', path: ['defaultPools', index], message: 'This pool is listed twice', ...keyed('duplicate') });
    seen.add(id);
  });
  if (value.sessionAffinity === 'header' && !value.sessionAffinityAttributes.headers.length) {
    ctx.addIssue({ code: 'custom', path: ['sessionAffinityAttributes', 'headers'], message: 'Name at least one header', ...keyed('required') });
  }
});
export type LoadBalancerInput = z.input<typeof LoadBalancerSchema>;

export interface LoadBalancerRule {
  name: string;
  condition: string;
  disabled: boolean;
  priority: number | null;
  terminates: boolean;
}

export interface LoadBalancer {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  proxied: boolean;
  ttl: number | null;
  steeringPolicy: LbSteeringPolicy;
  defaultPools: string[];
  fallbackPool: string | null;
  sessionAffinity: LbSessionAffinity;
  sessionAffinityTtl: number | null;
  sessionAffinityAttributes: z.output<typeof LbSessionAttributesSchema>;
  failoverAcrossPools: boolean;
  regionPools: Partial<Record<LbRegion, string[]>>;
  /** Shown, and kept as they are on every edit: FlareHub does not edit these. */
  countryPools: Record<string, string[]>;
  popPools: Record<string, string[]>;
  locationStrategy: { preferEcs: string; mode: string } | null;
  randomSteering: { defaultWeight: number | null; poolWeights: Record<string, number> } | null;
  rules: LoadBalancerRule[];
  poolSets: number;
  networks: string[];
  createdOn: string | null;
  modifiedOn: string | null;
}

/** The zone's load balancers and the pools they use (with health), or why the account cannot have any. */
export type LoadBalancingOverview = {
  available: true;
  accountId: string;
  loadBalancers: LoadBalancer[];
  /** The pools the zone's load balancers use, with their health. */
  pools: LbPool[];
} | ProductUnavailable;

/** The account's pools (with health) and monitors. */
export type LbAccountOverview = { available: true; pools: LbPool[]; monitors: LbMonitor[] } | ProductUnavailable;

export interface LbHealthEvent {
  id: string;
  timestamp: string;
  poolId: string | null;
  poolName: string | null;
  /** The pool's health after the change; null when the event is about origins only. */
  poolHealthy: boolean | null;
  origins: Array<{ name: string; address: string; healthy: boolean; changed: boolean; failureReason: string | null }>;
}

export type LbHealthEvents = { available: true; events: LbHealthEvent[] } | ProductUnavailable;

/** A monitor preview: the monitor's settings tried against the pools that use it, without saving them. */
export interface LbPreviewStart {
  previewId: string;
  pools: Record<string, string>;
}

export interface LbPreviewResult {
  /** False while Cloudflare is still probing. */
  done: boolean;
  pools: Array<{ id: string; name: string | null; healthy: boolean; origins: LbOriginHealth[] }>;
}
