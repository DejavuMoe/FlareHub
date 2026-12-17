import { z } from 'zod';
import type { ProductUnavailable } from './hyperdrive';
import { HostOrIp, LbHeaderSchema, type LbHeader } from './load-balancing';
import { keyed, pattern } from './validation';

/**
 * Standalone Health Checks of a zone (`/zones/{zone_id}/healthchecks`): Cloudflare probes an origin from a few
 * regions and reports it healthy or not (and notifies through Notifications), without steering any traffic. A
 * zone on a plan without Health Checks is answered with `available: false`.
 */

/** Regions a health check can run from (note: `IN`, not the `SAS` of load balancing). */
export const HEALTH_CHECK_REGIONS = ['WNAM', 'ENAM', 'WEU', 'EEU', 'NSAM', 'SSAM', 'OC', 'ME', 'NAF', 'SAF', 'IN', 'SEAS', 'NEAS', 'ALL_REGIONS'] as const;
export type HealthCheckRegion = (typeof HEALTH_CHECK_REGIONS)[number];

export const HEALTH_CHECK_TYPES = ['HTTP', 'HTTPS', 'TCP'] as const;
export type HealthCheckType = (typeof HEALTH_CHECK_TYPES)[number];

export const HEALTH_CHECK_METHODS = ['GET', 'HEAD'] as const;

export const HEALTH_CHECK_STATUSES = ['unknown', 'healthy', 'unhealthy', 'suspended'] as const;
export type HealthCheckStatus = (typeof HEALTH_CHECK_STATUSES)[number];

export const HealthCheckSchema = z.object({
  name: z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(100).regex(...pattern('lbName')),
  description: z.string().trim().max(1024).default(''),
  /** The origin probed: a hostname or an IP address. */
  address: HostOrIp,
  type: z.enum(HEALTH_CHECK_TYPES).default('HTTP'),
  /** Null: Cloudflare picks a region. */
  checkRegions: z.array(z.enum(HEALTH_CHECK_REGIONS)).min(1).max(HEALTH_CHECK_REGIONS.length).nullable().default(null),
  interval: z.number().int().min(15).max(3600).default(60),
  timeout: z.number().int().min(1).max(10).default(5),
  retries: z.number().int().min(0).max(5).default(2),
  consecutiveFails: z.number().int().min(1).max(10).default(1),
  consecutiveSuccesses: z.number().int().min(1).max(10).default(1),
  /** Paused: no probes are sent. */
  suspended: z.boolean().default(false),
  /** 0: 80 for HTTP and TCP, 443 for HTTPS. */
  port: z.number().int().min(0).max(65535).default(0),
  /** HTTP(S) only from here on. */
  method: z.enum(HEALTH_CHECK_METHODS).default('GET'),
  path: z.string().trim().max(2048).default('/'),
  /** Codes such as `200` or ranges such as `2xx`. */
  expectedCodes: z.array(z.string().trim().regex(/^[1-5](?:\d\d|xx)$/i, 'Enter a code such as 200 or a range such as 2xx')).max(20).default(['200']),
  expectedBody: z.string().max(1024).default(''),
  followRedirects: z.boolean().default(false),
  allowInsecure: z.boolean().default(false),
  headers: z.array(LbHeaderSchema).max(20).default([]),
}).strict().superRefine((value, ctx) => {
  if (value.type === 'TCP') return;
  if (!/^\/\S*$/.test(value.path)) ctx.addIssue({ code: 'custom', path: ['path'], message: 'The path starts with /', ...keyed('lbPath') });
  if (!value.expectedCodes.length) ctx.addIssue({ code: 'custom', path: ['expectedCodes'], message: 'Enter at least one code', ...keyed('lbExpectedCodes') });
});
export type HealthCheckInput = z.input<typeof HealthCheckSchema>;

/** Pause or resume, the one change made without the form. */
export const HealthCheckSuspendSchema = z.object({ suspended: z.boolean() }).strict();

export interface HealthCheck {
  id: string;
  name: string;
  description: string;
  address: string;
  type: HealthCheckType;
  status: HealthCheckStatus;
  /** Why the origin is unhealthy, as Cloudflare reports it. */
  failureReason: string | null;
  suspended: boolean;
  checkRegions: HealthCheckRegion[] | null;
  interval: number;
  timeout: number;
  retries: number;
  consecutiveFails: number;
  consecutiveSuccesses: number;
  port: number;
  method: (typeof HEALTH_CHECK_METHODS)[number];
  path: string;
  expectedCodes: string[];
  expectedBody: string;
  followRedirects: boolean;
  allowInsecure: boolean;
  headers: LbHeader[];
  createdOn: string | null;
  modifiedOn: string | null;
}

export type HealthCheckOverview = { available: true; checks: HealthCheck[] } | ProductUnavailable;
