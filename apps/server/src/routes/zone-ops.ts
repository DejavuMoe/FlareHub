import { CacheVariantsSchema, HttpBreakdownQuerySchema, UpdateCachePerformanceSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/logger';
import { requireAuth } from '../auth/session';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import {
  getArchivePolicy,
  getZoneAnalytics,
  runArchivePull,
  setArchivePolicy,
} from '../services/analytics';
import {
  cachePerformanceOverview,
  onOffChanges,
  reserveClearStatus,
  setVariants,
  startReserveClear,
} from '../services/cache-performance';
import { getHttpBreakdown } from '../services/http-breakdown';
import { applyResourceChange } from '../services/snapshots';
import { actorFrom, zoneFromRequest, type Actor, type ZoneContext } from '../services/zone-context';
import { readAllZoneSettings, readResource, type ResourceRef } from '../services/zone-resources';

interface FieldChange {
  field: string;
  ref: ResourceRef;
  next: unknown;
}

/** Applies a list of independent resource changes; one failure does not hide the others. */
async function applyFieldChanges(ctx: ZoneContext, actor: Actor, action: string, changes: FieldChange[]) {
  const results: Array<{
    field: string;
    ok: boolean;
    changed?: boolean;
    snapshotId?: string | null;
    before?: unknown;
    after?: unknown;
    error?: string;
  }> = [];
  for (const ch of changes) {
    try {
      const res = await applyResourceChange(ctx, ch.ref, ch.next, {
        actor,
        action,
        summary: `${ch.field} → ${JSON.stringify(ch.next)}`,
      });
      results.push({ field: ch.field, ok: true, changed: res.changed, snapshotId: res.snapshotId, before: res.before, after: res.after });
    } catch (err) {
      if (!(err instanceof CloudflareApiError)) throw err;
      results.push({ field: ch.field, ok: false, error: sanitizeUpstreamMessage(err, [ctx.auth.secret]) });
    }
  }
  return results;
}

const OnOff = z.enum(['on', 'off']);

// ---------------------------------------------------------------------------------------
// SSL/TLS — `/api/zones/:zoneId/ssl`
// ---------------------------------------------------------------------------------------

const HstsSchema = z.object({
  enabled: z.boolean(),
  max_age: z.number().int().min(0).max(31536000 * 2).default(15552000),
  include_subdomains: z.boolean().default(false),
  preload: z.boolean().default(false),
  nosniff: z.boolean().default(true),
});

const SslPatchSchema = z
  .object({
    ssl: z.enum(['off', 'flexible', 'full', 'strict']).optional(),
    universalSsl: z.boolean().optional(),
    alwaysUseHttps: OnOff.optional(),
    minTlsVersion: z.enum(['1.0', '1.1', '1.2', '1.3']).optional(),
    tls13: z.enum(['on', 'off', 'zrt']).optional(),
    automaticHttpsRewrites: OnOff.optional(),
    hsts: HstsSchema.optional(),
    ech: OnOff.optional(),
    /** Authenticated Origin Pulls with Cloudflare's own client certificate (the zone-wide switch). */
    originPulls: OnOff.optional(),
    totalTls: z.object({ enabled: z.boolean(), certificateAuthority: z.enum(['google', 'lets_encrypt', 'ssl_com']).optional() }).strict().optional(),
    /** Required to turn encryption off (`ssl: "off"`), disable Universal SSL or stop Authenticated Origin Pulls. */
    confirm: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'confirm'), 'Nothing to update');

const SSL_FIELDS: Record<string, string> = {
  ssl: 'ssl',
  alwaysUseHttps: 'always_use_https',
  minTlsVersion: 'min_tls_version',
  tls13: 'tls_1_3',
  automaticHttpsRewrites: 'automatic_https_rewrites',
  ech: 'ech',
  originPulls: 'tls_client_auth',
};

export const sslRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    const settings = await readAllZoneSettings(ctx);
    const universal = (await readResource(ctx, { type: 'ssl_universal' })) as { enabled: boolean };
    let ech = settings.get('ech');
    if (ech === undefined) {
      try {
        ech = await readResource(ctx, { type: 'zone_setting', key: 'ech' });
      } catch {
        ech = null;
      }
    }
    // Total TLS belongs to Advanced Certificate Manager; zones without it answer with an error, which reads as "not available".
    let totalTls: { enabled: boolean; certificateAuthority: string } | null = null;
    try {
      const state = (await readResource(ctx, { type: 'total_tls' })) as { enabled: boolean; certificate_authority: string };
      totalTls = { enabled: state.enabled, certificateAuthority: state.certificate_authority };
    } catch (err) {
      if (!(err instanceof CloudflareApiError)) throw err;
    }
    const header = settings.get('security_header') as { strict_transport_security?: unknown } | undefined;
    return c.json({
      zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan },
      ssl: settings.get('ssl') ?? null,
      universalSsl: universal.enabled,
      alwaysUseHttps: settings.get('always_use_https') ?? null,
      minTlsVersion: settings.get('min_tls_version') ?? null,
      tls13: settings.get('tls_1_3') ?? null,
      automaticHttpsRewrites: settings.get('automatic_https_rewrites') ?? null,
      hsts: header?.strict_transport_security ?? null,
      ech: ech ?? null,
      originPulls: settings.get('tls_client_auth') ?? null,
      totalTls,
    });
  })

  .patch('/', jsonBody(SslPatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'ssl:write');
    const body = c.req.valid('json');
    const risky: string[] = [];
    if (body.ssl === 'off') risky.push('Setting the SSL mode to Off serves the site over plain HTTP only.');
    if (body.universalSsl === false) risky.push('Disabling Universal SSL removes the edge certificate; HTTPS visitors will see errors.');
    if (body.originPulls === 'off') {
      risky.push("Turning Authenticated Origin Pulls off takes the site down if the origin only accepts requests that carry Cloudflare's client certificate.");
    }
    if (risky.length && !body.confirm) {
      throw new ApiError(409, 'This change weakens TLS for the zone and needs confirmation; resend with "confirm": true.', {
        requiresConfirmation: true,
        warnings: risky,
      });
    }
    const changes: FieldChange[] = [];
    for (const [field, settingId] of Object.entries(SSL_FIELDS)) {
      const value = body[field as keyof typeof body];
      if (value !== undefined) changes.push({ field, ref: { type: 'zone_setting', key: settingId }, next: value });
    }
    if (body.universalSsl !== undefined) {
      changes.push({ field: 'universalSsl', ref: { type: 'ssl_universal' }, next: { enabled: body.universalSsl } });
    }
    if (body.totalTls) {
      let authority = body.totalTls.certificateAuthority;
      if (!authority) {
        // Switching on or off keeps the authority that is already set.
        try {
          authority = ((await readResource(ctx, { type: 'total_tls' })) as { certificate_authority: 'google' }).certificate_authority;
        } catch (err) {
          if (!(err instanceof CloudflareApiError)) throw err;
        }
      }
      changes.push({ field: 'totalTls', ref: { type: 'total_tls' }, next: { enabled: body.totalTls.enabled, certificate_authority: authority ?? 'google' } });
    }
    if (body.hsts) {
      changes.push({
        field: 'hsts',
        ref: { type: 'zone_setting', key: 'security_header' },
        next: { strict_transport_security: body.hsts },
      });
    }
    const results = await applyFieldChanges(ctx, actorFrom(c), 'ssl.update', changes);
    return c.json({ results }, results.every((r) => r.ok) ? 200 : 502);
  });

// ---------------------------------------------------------------------------------------
// Cache — `/api/zones/:zoneId/cache`
// ---------------------------------------------------------------------------------------

const PurgeSchema = z
  .object({
    purge_everything: z.literal(true).optional(),
    files: z
      .array(z.union([z.string().url(), z.object({ url: z.string().url(), headers: z.record(z.string(), z.string()).optional() })]))
      .min(1)
      .max(500)
      .optional(),
    tags: z.array(z.string().min(1).max(1024)).min(1).max(100).optional(),
    hosts: z.array(z.string().min(1).max(255)).min(1).max(100).optional(),
    prefixes: z.array(z.string().min(1).max(1024)).min(1).max(100).optional(),
  })
  .refine((v) => Object.values(v).filter((x) => x !== undefined).length === 1, {
    message: 'Specify exactly one of purge_everything, files, tags, hosts or prefixes',
  });

const CacheSettingsPatch = z
  .object({
    developmentMode: OnOff.optional(),
    browserCacheTtl: z.number().int().min(0).max(31536000).optional(),
    tieredCache: OnOff.optional(),
    smartTieredCache: OnOff.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const cacheRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .post('/purge', jsonBody(PurgeSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'cache:purge');
    const body = c.req.valid('json');
    const mode = (Object.keys(body) as Array<keyof typeof body>).find((k) => body[k] !== undefined)!;
    const fileLimit = ctx.plan === 'enterprise' ? 500 : 100;
    if (body.files && body.files.length > fileLimit) {
      throw new ApiError(422, `The ${ctx.plan} plan purges at most ${fileLimit} URLs per request; split the list into batches.`);
    }
    const started = Date.now();
    const actor = actorFrom(c);
    const count = mode === 'purge_everything' ? null : (body[mode] as unknown[]).length;
    const describe = mode === 'purge_everything' ? 'everything' : `${count} ${mode}`;
    try {
      const res = await cfFetch<{ id: string }>(ctx.auth, `/zones/${encodeURIComponent(ctx.zone.cfZoneId)}/purge_cache`, {
        method: 'POST',
        body,
      });
      await recordAudit({
        actorUserId: actor.userId,
        action: 'cache.purge',
        targetScope: `zone:${ctx.zone.cfZoneId}`,
        summary: `Purged ${describe} on ${ctx.zone.name}`,
        status: 'ok',
        durationMs: Date.now() - started,
        ip: actor.ip ?? null,
      });
      return c.json({ purged: mode, count, id: res.result?.id ?? null });
    } catch (err) {
      await recordAudit({
        actorUserId: actor.userId,
        action: 'cache.purge',
        targetScope: `zone:${ctx.zone.cfZoneId}`,
        summary: `Purge ${describe} on ${ctx.zone.name} failed: ${sanitizeUpstreamMessage(err, [ctx.auth.secret])}`,
        status: 'error',
        cfStatusCode: err instanceof CloudflareApiError ? err.status : null,
        durationMs: Date.now() - started,
        ip: actor.ip ?? null,
      });
      throw err;
    }
  })

  .get('/settings', async (c) => {
    const ctx = await zoneFromRequest(c);
    const res = await cfFetch<Array<{ id: string; value: unknown; time_remaining?: number }>>(
      ctx.auth,
      `/zones/${encodeURIComponent(ctx.zone.cfZoneId)}/settings`
    );
    const byId = new Map((res.result ?? []).map((s) => [s.id, s]));
    const tiered = await readResource(ctx, { type: 'tiered_cache' });
    let smart: unknown = null;
    try {
      smart = await readResource(ctx, { type: 'tiered_cache_smart' });
    } catch {
      smart = null;
    }
    return c.json({
      zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan },
      developmentMode: {
        value: byId.get('development_mode')?.value ?? null,
        timeRemaining: byId.get('development_mode')?.time_remaining ?? 0,
      },
      browserCacheTtl: byId.get('browser_cache_ttl')?.value ?? null,
      cacheLevel: byId.get('cache_level')?.value ?? null,
      tieredCache: tiered,
      smartTieredCache: smart,
    });
  })

  .patch('/settings', jsonBody(CacheSettingsPatch), async (c) => {
    const ctx = await zoneFromRequest(c, 'cache:purge');
    const body = c.req.valid('json');
    const changes: FieldChange[] = [];
    if (body.developmentMode !== undefined) {
      changes.push({ field: 'developmentMode', ref: { type: 'zone_setting', key: 'development_mode' }, next: body.developmentMode });
    }
    if (body.browserCacheTtl !== undefined) {
      changes.push({ field: 'browserCacheTtl', ref: { type: 'zone_setting', key: 'browser_cache_ttl' }, next: body.browserCacheTtl });
    }
    if (body.tieredCache !== undefined) changes.push({ field: 'tieredCache', ref: { type: 'tiered_cache' }, next: body.tieredCache });
    if (body.smartTieredCache !== undefined) {
      changes.push({ field: 'smartTieredCache', ref: { type: 'tiered_cache_smart' }, next: body.smartTieredCache });
    }
    const results = await applyFieldChanges(ctx, actorFrom(c), 'cache.settings', changes);
    return c.json({ results }, results.every((r) => r.ok) ? 200 : 502);
  })

  // Cache Reserve, Regional Tiered Cache, Argo Smart Routing and cache variants.
  .get('/performance', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json({ zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan }, ...(await cachePerformanceOverview(ctx)) });
  })

  .patch('/performance', jsonBody(UpdateCachePerformanceSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'cache:purge');
    const changes = onOffChanges(c.req.valid('json'));
    if (changes.some((ch) => ch.field === 'regionalTieredCache') && ctx.plan !== 'enterprise') {
      throw new ApiError(403, 'Regional Tiered Cache needs an Enterprise plan', { needs: 'enterprise' });
    }
    const results = await applyFieldChanges(ctx, actorFrom(c), 'cache.performance', changes);
    return c.json({ results }, results.every((r) => r.ok) ? 200 : 502);
  })

  .put('/variants', jsonBody(CacheVariantsSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'cache:purge');
    const res = await setVariants(ctx, actorFrom(c), c.req.valid('json').value);
    return c.json({ value: res.after, changed: res.changed, snapshotId: res.snapshotId });
  })

  .get('/reserve/clear', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json({ clear: await reserveClearStatus(ctx) });
  })

  .post('/reserve/clear', async (c) => {
    const ctx = await zoneFromRequest(c, 'cache:purge');
    return c.json({ clear: await startReserveClear(ctx, actorFrom(c)) }, 202);
  });

// ---------------------------------------------------------------------------------------
// Analytics — `/api/zones/:zoneId/analytics`
// ---------------------------------------------------------------------------------------

const AnalyticsQuery = z.object({ range: z.enum(['24h', '7d', '30d', 'archive']).default('24h') });
const ArchivePolicySchema = z
  .object({
    enabled: z.boolean().optional(),
    granularity: z.enum(['hour', 'day']).optional(),
    retentionDays: z.number().int().min(7).max(3650).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');

export const analyticsRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', queryParams(AnalyticsQuery), async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await getZoneAnalytics(ctx, c.req.valid('query').range));
  })

  .get('/breakdown', queryParams(HttpBreakdownQuerySchema), async (c) => {
    const ctx = await zoneFromRequest(c);
    const { range, filter } = c.req.valid('query');
    return c.json(await getHttpBreakdown(ctx, range, filter ?? null));
  })

  .get('/archive-policy', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json({ policy: getArchivePolicy(ctx.zone.cfZoneId) });
  })

  .put('/archive-policy', jsonBody(ArchivePolicySchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    const body = c.req.valid('json');
    const policy = setArchivePolicy(ctx.zone.cfZoneId, body);
    const actor = actorFrom(c);
    await recordAudit({
      actorUserId: actor.userId,
      action: 'analytics.archive_policy',
      targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `Analytics archive ${policy.enabled ? 'enabled' : 'disabled'} (${policy.granularity}, ${policy.retentionDays} days) for ${ctx.zone.name}`,
      status: 'ok',
      ip: actor.ip ?? null,
    });
    return c.json({ policy });
  })

  .post('/archive-now', async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    const pulled = await runArchivePull(ctx);
    return c.json({ pulled, policy: getArchivePolicy(ctx.zone.cfZoneId) });
  });
