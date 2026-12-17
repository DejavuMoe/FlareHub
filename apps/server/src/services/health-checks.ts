import type { HealthCheck, HealthCheckInput, HealthCheckOverview } from '@flarehub/shared';
import { HEALTH_CHECK_METHODS, HEALTH_CHECK_REGIONS, HEALTH_CHECK_STATUSES, HEALTH_CHECK_TYPES, HealthCheckSchema } from '@flarehub/shared';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { auditedWrite } from './dev-platform';
import { headerMap, notEntitled } from './load-balancing';
import type { Actor, ZoneContext } from './zone-context';

/**
 * Standalone Health Checks of a zone (`/zones/{zone_id}/healthchecks`). Cloudflare probes the origin from the chosen
 * regions and reports its status; nothing about traffic changes. A zone whose plan lacks Health Checks is refused
 * with a 403, answered here as `available: false`. A preview (`/healthchecks/preview`) runs a check once without
 * saving it, so a form can be tried before it is saved.
 */

type Raw = Record<string, unknown>;
type Parsed = ReturnType<typeof HealthCheckSchema.parse>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value: unknown): Raw | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null);
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
const oneOf = <T extends string>(values: readonly T[], value: unknown, fallback: T): T =>
  (values as readonly unknown[]).includes(value) ? (value as T) : fallback;

export function serializeHealthCheck(raw: unknown): HealthCheck | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  const http = obj(r.http_config);
  const tcp = obj(r.tcp_config);
  const type = oneOf(HEALTH_CHECK_TYPES, typeof r.type === 'string' ? r.type.toUpperCase() : r.type, 'HTTP');
  const regions = Array.isArray(r.check_regions) ? strings(r.check_regions).filter((region) => (HEALTH_CHECK_REGIONS as readonly string[]).includes(region)) : [];
  const header = obj(http?.header) ?? {};
  return {
    id,
    name: str(r.name) ?? id,
    description: str(r.description) ?? '',
    address: str(r.address) ?? '',
    type,
    status: r.suspended === true ? 'suspended' : oneOf(HEALTH_CHECK_STATUSES, r.status, 'unknown'),
    failureReason: str(r.failure_reason),
    suspended: r.suspended === true,
    checkRegions: regions.length ? (regions as HealthCheck['checkRegions']) : null,
    interval: num(r.interval) ?? 60,
    timeout: num(r.timeout) ?? 5,
    retries: num(r.retries) ?? 2,
    consecutiveFails: num(r.consecutive_fails) ?? 1,
    consecutiveSuccesses: num(r.consecutive_successes) ?? 1,
    port: num(type === 'TCP' ? tcp?.port : http?.port) ?? 0,
    method: oneOf(HEALTH_CHECK_METHODS, http?.method, 'GET'),
    path: str(http?.path) ?? '/',
    expectedCodes: strings(http?.expected_codes),
    expectedBody: str(http?.expected_body) ?? '',
    followRedirects: http?.follow_redirects === true,
    allowInsecure: http?.allow_insecure === true,
    headers: Object.entries(header).flatMap(([name, values]) => strings(values).map((value) => ({ name, value }))),
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
  };
}

const checksPath = (ctx: ZoneContext, suffix = '') => `/zones/${encodeURIComponent(ctx.zone.cfZoneId)}/healthchecks${suffix}`;
const checkPath = (ctx: ZoneContext, id: string) => checksPath(ctx, `/${encodeURIComponent(id)}`);
const previewPath = (ctx: ZoneContext, id: string) => checksPath(ctx, `/preview/${encodeURIComponent(id)}`);
const scope = (ctx: ZoneContext) => `zone:${ctx.zone.cfZoneId}`;

function body(input: Parsed) {
  const tcp = input.type === 'TCP';
  return {
    name: input.name,
    description: input.description,
    address: input.address,
    type: input.type,
    check_regions: input.checkRegions,
    interval: input.interval,
    timeout: input.timeout,
    retries: input.retries,
    consecutive_fails: input.consecutiveFails,
    consecutive_successes: input.consecutiveSuccesses,
    suspended: input.suspended,
    http_config: tcp ? null : {
      method: input.method,
      path: input.path,
      port: input.port || (input.type === 'HTTPS' ? 443 : 80),
      expected_codes: input.expectedCodes,
      expected_body: input.expectedBody,
      follow_redirects: input.followRedirects,
      allow_insecure: input.allowInsecure,
      header: input.headers.length ? headerMap(input.headers) : null,
    },
    tcp_config: tcp ? { method: 'connection_established', port: input.port || 80 } : null,
  };
}

const label = (check: { name: string; type: string; address: string }) => `${check.name} (${check.type} ${check.address})`;

export async function listHealthChecks(ctx: ZoneContext): Promise<HealthCheckOverview> {
  try {
    const items = await cfFetchAll<unknown>(ctx.auth, checksPath(ctx), { priority: ctx.priority, perPage: 50, maxPages: 20 });
    const checks = items.map(serializeHealthCheck).filter((check): check is HealthCheck => check !== null).sort((a, b) => a.name.localeCompare(b.name));
    return { available: true, checks };
  } catch (err) {
    if (notEntitled(err)) return { available: false, message: sanitizeUpstreamMessage(err, [ctx.auth.secret]) };
    throw err;
  }
}

async function readCheck(ctx: ZoneContext, id: string): Promise<HealthCheck> {
  try {
    const check = serializeHealthCheck((await cfFetch<unknown>(ctx.auth, checkPath(ctx, id), { priority: ctx.priority })).result);
    if (check) return check;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Health check not found');
    throw err;
  }
  throw new ApiError(404, 'Health check not found');
}

export async function createHealthCheck(ctx: ZoneContext, actor: Actor, input: HealthCheckInput): Promise<HealthCheck> {
  const parsed = HealthCheckSchema.parse(input);
  return auditedWrite(
    { actor, action: 'health_check.create', targetScope: scope(ctx), secret: ctx.auth.secret, summary: `Created health check ${label(parsed)} every ${parsed.interval}s` },
    async () => {
      const check = serializeHealthCheck((await cfFetch<unknown>(ctx.auth, checksPath(ctx), { priority: ctx.priority, method: 'POST', body: body(parsed) })).result);
      if (!check) throw new ApiError(502, 'Cloudflare did not return the new health check');
      return check;
    }
  );
}

/** PUT replaces the check with the form's values. */
export async function updateHealthCheck(ctx: ZoneContext, actor: Actor, id: string, input: HealthCheckInput): Promise<HealthCheck> {
  const current = await readCheck(ctx, id);
  const parsed = HealthCheckSchema.parse(input);
  const changes = [
    parsed.name !== current.name && `name ${parsed.name}`,
    parsed.address !== current.address && `address ${parsed.address}`,
    parsed.type !== current.type && `type ${parsed.type}`,
    parsed.interval !== current.interval && `interval ${parsed.interval}s`,
    (parsed.checkRegions ?? []).join(',') !== (current.checkRegions ?? []).join(',') && `regions ${parsed.checkRegions?.join(', ') ?? 'default'}`,
    parsed.suspended !== current.suspended && (parsed.suspended ? 'paused' : 'resumed'),
  ].filter(Boolean).join('; ') || 'settings';
  return auditedWrite(
    { actor, action: 'health_check.update', targetScope: scope(ctx), secret: ctx.auth.secret, summary: `Health check ${label(current)}: ${changes}` },
    async () => serializeHealthCheck((await cfFetch<unknown>(ctx.auth, checkPath(ctx, id), { priority: ctx.priority, method: 'PUT', body: body(parsed) })).result)
      ?? readCheck(ctx, id)
  );
}

/** Pause or resume. Cloudflare's PATCH still wants the name and address. */
export async function setSuspended(ctx: ZoneContext, actor: Actor, id: string, suspended: boolean): Promise<HealthCheck> {
  const current = await readCheck(ctx, id);
  return auditedWrite(
    { actor, action: 'health_check.update', targetScope: scope(ctx), secret: ctx.auth.secret, summary: `${suspended ? 'Paused' : 'Resumed'} health check ${label(current)}` },
    async () => serializeHealthCheck((await cfFetch<unknown>(ctx.auth, checkPath(ctx, id), {
      priority: ctx.priority, method: 'PATCH', body: { name: current.name, address: current.address, suspended },
    })).result) ?? { ...current, suspended, status: suspended ? 'suspended' : 'unknown' }
  );
}

export async function deleteHealthCheck(ctx: ZoneContext, actor: Actor, id: string): Promise<void> {
  const current = await readCheck(ctx, id);
  await auditedWrite(
    { actor, action: 'health_check.delete', targetScope: scope(ctx), secret: ctx.auth.secret, summary: `Deleted health check ${label(current)}` },
    () => cfFetch(ctx.auth, checkPath(ctx, id), { priority: ctx.priority, method: 'DELETE' })
  );
}

/**
 * Starts a one-off run of the form's settings. Nothing is kept, so there is no audit row; the route still asks for
 * the write capability, as Cloudflare sends real probes to the address. The caller reads the result with
 * `getPreview` and removes the preview with `deletePreview`.
 */
export async function startPreview(ctx: ZoneContext, input: HealthCheckInput): Promise<HealthCheck> {
  const parsed = HealthCheckSchema.parse(input);
  const check = serializeHealthCheck((await cfFetch<unknown>(ctx.auth, checksPath(ctx, '/preview'), { priority: ctx.priority, method: 'POST', body: body(parsed) })).result);
  if (!check) throw new ApiError(502, 'Cloudflare did not start the preview');
  return check;
}

export async function getPreview(ctx: ZoneContext, id: string): Promise<HealthCheck> {
  try {
    const check = serializeHealthCheck((await cfFetch<unknown>(ctx.auth, previewPath(ctx, id), { priority: ctx.priority })).result);
    if (check) return check;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Preview not found');
    throw err;
  }
  throw new ApiError(404, 'Preview not found');
}

export async function deletePreview(ctx: ZoneContext, id: string): Promise<void> {
  try {
    await cfFetch(ctx.auth, previewPath(ctx, id), { priority: ctx.priority, method: 'DELETE' });
  } catch (err) {
    // Already gone: Cloudflare removes previews on its own after a while.
    if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
  }
}
