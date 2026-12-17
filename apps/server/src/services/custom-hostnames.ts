import type {
  CreateCustomHostnameInput, CustomHostname, CustomHostnameList, CustomHostnameQuota, CustomHostnameSsl, CustomHostnameValidationRecord,
  FallbackOrigin, UpdateCustomHostnameInput,
} from '@flarehub/shared';
import {
  CreateCustomHostnameSchema, CUSTOM_HOSTNAME_TLS_VERSIONS, CUSTOM_HOSTNAMES_PER_PAGE, DCV_METHODS, FallbackOriginSchema, UpdateCustomHostnameSchema,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { auditedWrite, seg } from './dev-platform';
import type { Actor, ZoneContext } from './zone-context';

/**
 * Custom hostnames of a zone (Cloudflare for SaaS) and their fallback origin. A zone that is not enabled for SaaS
 * answers the list with a refusal; that is reported as `available: false` with Cloudflare's reason rather than as an
 * error, so the page can explain it. Deleting a hostname also revokes its certificates; the web defers the request
 * behind an undo toast.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {});
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
const oneOf = <T extends string>(values: readonly T[], value: unknown): T | null => ((values as readonly unknown[]).includes(value) ? value as T : null);

function serializeRecord(raw: unknown): CustomHostnameValidationRecord {
  const r = obj(raw);
  return {
    txtName: str(r.txt_name), txtValue: str(r.txt_value), httpUrl: str(r.http_url), httpBody: str(r.http_body),
    cname: str(r.cname), cnameTarget: str(r.cname_target), emails: strings(r.emails), status: str(r.status),
  };
}

function serializeSsl(raw: unknown): CustomHostnameSsl | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const settings = obj(r.settings);
  const errors = Array.isArray(r.validation_errors) ? r.validation_errors.map((item) => str(obj(item).message)).filter((m): m is string => m !== null) : [];
  return {
    id: str(r.id),
    status: str(r.status) ?? 'initializing',
    method: oneOf(DCV_METHODS, r.method),
    type: str(r.type) ?? 'dv',
    certificateAuthority: str(r.certificate_authority),
    minTlsVersion: oneOf(CUSTOM_HOSTNAME_TLS_VERSIONS, settings.min_tls_version),
    ciphers: strings(settings.ciphers),
    wildcard: r.wildcard === true,
    bundleMethod: str(r.bundle_method),
    issuer: str(r.issuer),
    expiresOn: str(r.expires_on),
    validationRecords: (Array.isArray(r.validation_records) ? r.validation_records : []).map(serializeRecord),
    validationErrors: errors,
  };
}

export function serializeCustomHostname(raw: unknown): CustomHostname | null {
  const r = obj(raw);
  const id = str(r.id);
  const hostname = str(r.hostname);
  if (!id || !hostname) return null;
  const txt = obj(r.ownership_verification);
  const http = obj(r.ownership_verification_http);
  return {
    id,
    hostname,
    status: str(r.status) ?? 'pending',
    verificationErrors: strings(r.verification_errors),
    ownershipVerification: str(txt.name) && str(txt.value) ? { name: txt.name as string, value: txt.value as string } : null,
    ownershipVerificationHttp: str(http.http_url) && str(http.http_body) ? { url: http.http_url as string, body: http.http_body as string } : null,
    ssl: serializeSsl(r.ssl),
    customOriginServer: str(r.custom_origin_server),
    customOriginSni: str(r.custom_origin_sni),
    customMetadata: obj(r.custom_metadata),
    createdAt: str(r.created_at),
  };
}

export function serializeFallbackOrigin(raw: unknown): FallbackOrigin | null {
  const r = obj(raw);
  const origin = str(r.origin);
  if (!origin) return null;
  return { origin, status: str(r.status) ?? 'initializing', errors: strings(r.errors), createdAt: str(r.created_at), updatedAt: str(r.updated_at) };
}

const zoneScope = (ctx: ZoneContext) => `zone:${ctx.zone.cfZoneId}`;
const hostnamesPath = (ctx: ZoneContext, suffix = '') => `/zones/${seg('zoneId', ctx.zone.cfZoneId)}/custom_hostnames${suffix}`;
const hostnamePath = (ctx: ZoneContext, id: string) => hostnamesPath(ctx, `/${seg('hostnameId', id)}`);

/** Refusals that mean the zone cannot use custom hostnames at all (no SaaS entitlement, or no permission for it). */
function unavailable(err: unknown): boolean {
  return err instanceof CloudflareApiError && (err.status === 403 || err.status === 401);
}

async function readQuota(ctx: ZoneContext): Promise<CustomHostnameQuota | null> {
  try {
    const r = obj((await cfFetch<unknown>(ctx.auth, hostnamesPath(ctx, '/quota'), { priority: ctx.priority })).result);
    if (typeof r.allocated !== 'number') return null;
    return { allocated: r.allocated, used: Number(r.used ?? 0), hardCap: typeof r.hard_cap === 'number' ? r.hard_cap : null, exceeded: r.exceeded === true };
  } catch (err) {
    // Not every token can read the quota; the list never depends on it.
    if (err instanceof CloudflareApiError) return null;
    throw err;
  }
}

/** One page of hostnames, newest first as Cloudflare orders them; `q` matches part of the hostname. */
export async function listCustomHostnames(ctx: ZoneContext, opts: { q?: string; page?: number } = {}): Promise<CustomHostnameList> {
  const page = opts.page ?? 1;
  let res: Awaited<ReturnType<typeof cfFetch<unknown[]>>>;
  try {
    res = await cfFetch<unknown[]>(ctx.auth, hostnamesPath(ctx), {
      priority: ctx.priority,
      query: { page, per_page: CUSTOM_HOSTNAMES_PER_PAGE, ...(opts.q ? { 'hostname.contain': opts.q } : {}) },
    });
  } catch (err) {
    if (unavailable(err)) return { available: false, reason: sanitizeUpstreamMessage(err, [ctx.auth.secret]) };
    throw err;
  }
  const hostnames = (Array.isArray(res.result) ? res.result : []).map(serializeCustomHostname).filter((h): h is CustomHostname => h !== null);
  const info = obj(res.result_info);
  const total = typeof info.total_count === 'number' ? info.total_count : hostnames.length;
  return {
    available: true,
    hostnames,
    page,
    perPage: CUSTOM_HOSTNAMES_PER_PAGE,
    total,
    totalPages: typeof info.total_pages === 'number' ? Math.max(1, info.total_pages) : Math.max(1, Math.ceil(total / CUSTOM_HOSTNAMES_PER_PAGE)),
    quota: await readQuota(ctx),
  };
}

async function readHostname(ctx: ZoneContext, id: string): Promise<CustomHostname> {
  try {
    const hostname = serializeCustomHostname((await cfFetch<unknown>(ctx.auth, hostnamePath(ctx, id), { priority: ctx.priority })).result);
    if (hostname) return hostname;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Custom hostname not found');
    throw err;
  }
  throw new ApiError(404, 'Custom hostname not found');
}

export const getCustomHostname = readHostname;

type SslInput = NonNullable<ReturnType<typeof UpdateCustomHostnameSchema.parse>['ssl']>;

/** Cloudflare's `ssl` object; settings left out keep Cloudflare's defaults (or, on an edit, the current values). */
function sslBody(ssl: SslInput, current?: CustomHostnameSsl | null) {
  const minTls = ssl.minTlsVersion ?? current?.minTlsVersion ?? undefined;
  const ciphers = ssl.ciphers ?? (current?.ciphers.length ? current.ciphers : undefined);
  const settings = { ...(minTls ? { min_tls_version: minTls } : {}), ...(ciphers?.length ? { ciphers } : {}) };
  const ca = ssl.certificateAuthority ?? current?.certificateAuthority ?? undefined;
  return {
    method: ssl.method,
    type: ssl.type,
    ...(ca ? { certificate_authority: ca } : {}),
    ...(Object.keys(settings).length ? { settings } : {}),
  };
}

const sslSummary = (ssl: SslInput) => [
  `${ssl.method.toUpperCase()} validation`,
  ssl.certificateAuthority && `CA ${ssl.certificateAuthority}`,
  ssl.minTlsVersion && `min TLS ${ssl.minTlsVersion}`,
  ssl.ciphers?.length && `${ssl.ciphers.length} ciphers`,
].filter(Boolean).join(', ');

export async function createCustomHostname(ctx: ZoneContext, actor: Actor, input: CreateCustomHostnameInput): Promise<CustomHostname> {
  const parsed = CreateCustomHostnameSchema.parse(input);
  const origin = parsed.customOriginServer ? `, origin ${parsed.customOriginServer}` : '';
  return auditedWrite(
    { actor, action: 'custom_hostname.create', targetScope: zoneScope(ctx), secret: ctx.auth.secret,
      summary: `Added custom hostname ${parsed.hostname} (${sslSummary(parsed.ssl)}${origin})` },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, hostnamesPath(ctx), {
        priority: ctx.priority, method: 'POST',
        body: {
          hostname: parsed.hostname,
          ssl: sslBody(parsed.ssl),
          ...(parsed.customOriginServer ? { custom_origin_server: parsed.customOriginServer } : {}),
          ...(parsed.customOriginSni ? { custom_origin_sni: parsed.customOriginSni } : {}),
          ...(parsed.customMetadata && Object.keys(parsed.customMetadata).length ? { custom_metadata: parsed.customMetadata } : {}),
        },
      });
      const created = serializeCustomHostname(res.result);
      if (!created) throw new ApiError(502, 'Cloudflare did not return the new custom hostname');
      return created;
    }
  );
}

export async function updateCustomHostname(ctx: ZoneContext, actor: Actor, id: string, input: UpdateCustomHostnameInput): Promise<CustomHostname> {
  const parsed = UpdateCustomHostnameSchema.parse(input);
  const current = await readHostname(ctx, id);
  const body: Raw = {};
  const changes: string[] = [];
  if (parsed.ssl) {
    body.ssl = sslBody(parsed.ssl, current.ssl);
    changes.push(sslSummary(parsed.ssl));
  }
  // Cloudflare clears a value sent as an empty string.
  if (parsed.customOriginServer !== undefined) {
    body.custom_origin_server = parsed.customOriginServer ?? '';
    changes.push(parsed.customOriginServer ? `origin ${parsed.customOriginServer}` : 'origin back to the fallback');
  }
  if (parsed.customOriginSni !== undefined) {
    body.custom_origin_sni = parsed.customOriginSni ?? '';
    changes.push(parsed.customOriginSni ? `SNI ${parsed.customOriginSni}` : 'SNI cleared');
  }
  if (parsed.customMetadata !== undefined) {
    body.custom_metadata = parsed.customMetadata;
    changes.push(`metadata (${Object.keys(parsed.customMetadata).length} keys)`);
  }
  return auditedWrite(
    { actor, action: 'custom_hostname.update', targetScope: zoneScope(ctx), secret: ctx.auth.secret, summary: `Custom hostname ${current.hostname}: ${changes.join('; ')}` },
    async () => serializeCustomHostname((await cfFetch<unknown>(ctx.auth, hostnamePath(ctx, id), { priority: ctx.priority, method: 'PATCH', body })).result) ?? current
  );
}

/**
 * Asks Cloudflare to check the validation records again: a PATCH that repeats the hostname's current validation
 * method and type, which is how the API says "the customer has added the records now".
 */
export async function revalidateCustomHostname(ctx: ZoneContext, actor: Actor, id: string): Promise<CustomHostname> {
  const current = await readHostname(ctx, id);
  const method = current.ssl?.method ?? 'txt';
  return auditedWrite(
    { actor, action: 'custom_hostname.revalidate', targetScope: zoneScope(ctx), secret: ctx.auth.secret,
      summary: `Asked Cloudflare to validate custom hostname ${current.hostname} again (${method.toUpperCase()})` },
    async () => serializeCustomHostname((await cfFetch<unknown>(ctx.auth, hostnamePath(ctx, id), {
      priority: ctx.priority, method: 'PATCH', body: { ssl: { method, type: current.ssl?.type ?? 'dv' } },
    })).result) ?? current
  );
}

export async function deleteCustomHostname(ctx: ZoneContext, actor: Actor, id: string): Promise<void> {
  const current = await readHostname(ctx, id);
  await auditedWrite(
    { actor, action: 'custom_hostname.delete', targetScope: zoneScope(ctx), secret: ctx.auth.secret,
      summary: `Deleted custom hostname ${current.hostname} (its certificates are revoked)` },
    () => cfFetch(ctx.auth, hostnamePath(ctx, id), { priority: ctx.priority, method: 'DELETE' })
  );
}

// ---------------------------------------------------------------------------------------
// Fallback origin
// ---------------------------------------------------------------------------------------

/** The fallback origin, or null when none is set (Cloudflare answers 404 then). */
export async function getFallbackOrigin(ctx: ZoneContext): Promise<FallbackOrigin | null> {
  try {
    return serializeFallbackOrigin((await cfFetch<unknown>(ctx.auth, hostnamesPath(ctx, '/fallback_origin'), { priority: ctx.priority })).result);
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) return null;
    throw err;
  }
}

export async function setFallbackOrigin(ctx: ZoneContext, actor: Actor, origin: string): Promise<FallbackOrigin> {
  const parsed = FallbackOriginSchema.parse({ origin });
  const current = await getFallbackOrigin(ctx);
  return auditedWrite(
    { actor, action: 'custom_hostname.fallback_origin.set', targetScope: zoneScope(ctx), secret: ctx.auth.secret,
      summary: current ? `Fallback origin for custom hostnames: ${current.origin} → ${parsed.origin}` : `Set the fallback origin for custom hostnames to ${parsed.origin}` },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, hostnamesPath(ctx, '/fallback_origin'), { priority: ctx.priority, method: 'PUT', body: { origin: parsed.origin } });
      return serializeFallbackOrigin(res.result) ?? { origin: parsed.origin, status: 'initializing', errors: [], createdAt: null, updatedAt: null };
    }
  );
}

export async function deleteFallbackOrigin(ctx: ZoneContext, actor: Actor): Promise<void> {
  const current = await getFallbackOrigin(ctx);
  if (!current) throw new ApiError(404, 'No fallback origin is set');
  await auditedWrite(
    { actor, action: 'custom_hostname.fallback_origin.delete', targetScope: zoneScope(ctx), secret: ctx.auth.secret,
      summary: `Removed the fallback origin ${current.origin} for custom hostnames` },
    () => cfFetch(ctx.auth, hostnamesPath(ctx, '/fallback_origin'), { priority: ctx.priority, method: 'DELETE' })
  );
}
