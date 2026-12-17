import type { SecurityTxtSaveResult, SecurityTxtView, ZoneHoldResult, ZoneHoldView } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { auditedWrite } from '../services/dev-platform';
import {
  HOLD_PATH, HoldEnableSchema, HoldUpdateSchema, MAX_RELEASE_DAYS, SECURITY_TXT_PATH, SecurityTxtSchema, releaseUntil, securityTxtBody,
  serializeHold, serializeSecurityTxt, type HoldView,
} from '../services/zone-protection';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';
import { zonePath } from '../services/zone-resources';

// ---------------------------------------------------------------------------------------
// Zone Hold — `/api/zones/:zoneId/hold`
//
//   GET                     { available, hold: { state, includeSubdomains, releasedUntil } }
//   POST                    { includeSubdomains }  turn the hold on (or back on after a release)
//   PATCH                   { includeSubdomains }  while the hold exists
//   DELETE [?until=<time>]  release until a time (at most 30 days ahead), or remove
//
// security.txt — `/api/zones/:zoneId/security-txt`
//
//   GET                     { securityTxt | null, url }
//   PUT                     the whole file
//   DELETE
//
// Holds need `zone:manage`; security.txt, a zone setting, needs `tweaks:write`. Every write is audited.
// ---------------------------------------------------------------------------------------

async function currentHold(ctx: ZoneContext): Promise<HoldView> {
  const { result } = await cfFetch(ctx.auth, zonePath(ctx, HOLD_PATH), { priority: ctx.priority });
  return serializeHold(result);
}

const scope = (ctx: ZoneContext) => 'zone:' + ctx.zone.cfZoneId;
const subdomains = (on: boolean) => (on ? ', subdomains and custom hostnames included' : '');

export const zoneHoldRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    const hold = await currentHold(ctx);
    return c.json({ zone: { name: ctx.zone.name, plan: ctx.plan }, available: ctx.plan === 'enterprise', hold } satisfies ZoneHoldView);
  })

  .post('/', jsonBody(HoldEnableSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'zone:manage');
    const { includeSubdomains } = c.req.valid('json');
    const before = await currentHold(ctx);
    if (before.state === 'off' && ctx.plan !== 'enterprise') {
      throw new ApiError(400, 'Zone holds are available on Enterprise plans');
    }
    // A released hold comes back with `hold_after` set to now; a removed one is created again.
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: 'zone.hold.enable',
      targetScope: scope(ctx),
      summary: (before.state === 'released' ? `Resume the zone hold on ${ctx.zone.name} (released until ${before.releasedUntil})` : `Enable a zone hold on ${ctx.zone.name}`)
        + subdomains(includeSubdomains),
      secret: ctx.auth.secret,
    }, () => before.state === 'off'
      ? cfFetch(ctx.auth, zonePath(ctx, HOLD_PATH), { method: 'POST', query: { include_subdomains: includeSubdomains }, priority: ctx.priority })
      : cfFetch(ctx.auth, zonePath(ctx, HOLD_PATH), { method: 'PATCH', body: { hold_after: '', include_subdomains: includeSubdomains }, priority: ctx.priority }));
    return c.json({ hold: serializeHold(result) } satisfies ZoneHoldResult);
  })

  .patch('/', jsonBody(HoldUpdateSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'zone:manage');
    const { includeSubdomains } = c.req.valid('json');
    const before = await currentHold(ctx);
    if (before.state === 'off') throw new ApiError(409, 'The zone has no hold to change; turn it on with the subdomain choice instead');
    // `hold_after` defaults to now on PATCH, which would end a release: send the current one back.
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: 'zone.hold.update',
      targetScope: scope(ctx),
      summary: `${includeSubdomains ? 'Extend' : 'Narrow'} the zone hold on ${ctx.zone.name} ${includeSubdomains ? 'to' : 'to exclude'} subdomains and custom hostnames`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, HOLD_PATH), {
      method: 'PATCH', body: { hold_after: before.releasedUntil ?? '', include_subdomains: includeSubdomains }, priority: ctx.priority,
    }));
    return c.json({ hold: serializeHold(result) } satisfies ZoneHoldResult);
  })

  .delete('/', async (c) => {
    const ctx = await zoneFromRequest(c, 'zone:manage');
    const requested = c.req.query('until');
    const until = releaseUntil(requested);
    if (requested !== undefined && !until) throw new ApiError(400, `Release the hold until a time within the next ${MAX_RELEASE_DAYS} days`);
    const before = await currentHold(ctx);
    if (until && before.state === 'off') throw new ApiError(409, 'The zone has no hold to release');
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: until ? 'zone.hold.release' : 'zone.hold.disable',
      targetScope: scope(ctx),
      summary: until ? `Release the zone hold on ${ctx.zone.name} until ${until}` : `Remove the zone hold on ${ctx.zone.name}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, HOLD_PATH), { method: 'DELETE', query: { hold_after: until }, priority: ctx.priority }));
    return c.json({ hold: serializeHold(result) } satisfies ZoneHoldResult);
  });

export const securityTxtRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    // Whether a zone without a file answers 404 or an empty file is not documented: both read as "none".
    const result = await cfFetch(ctx.auth, zonePath(ctx, SECURITY_TXT_PATH), { priority: ctx.priority }).then(
      (response) => response.result,
      (error: unknown) => {
        if (error instanceof CloudflareApiError && error.status === 404) return null;
        throw error;
      },
    );
    return c.json({ zone: { name: ctx.zone.name }, url: `https://${ctx.zone.name}/.well-known/security.txt`, securityTxt: serializeSecurityTxt(result) } satisfies SecurityTxtView);
  })

  .put('/', jsonBody(SecurityTxtSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    const body = securityTxtBody(c.req.valid('json'));
    await auditedWrite({
      actor: actorFrom(c),
      action: 'security_txt.update',
      targetScope: scope(ctx),
      summary: `Update security.txt on ${ctx.zone.name} (${body.enabled ? 'served' : 'not served'}): ${body.contact.join(', ').slice(0, 200)}; expires ${body.expires}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, SECURITY_TXT_PATH), { method: 'PUT', body, priority: ctx.priority }));
    // The update returns no file; what was sent is what Cloudflare now has.
    return c.json({ securityTxt: serializeSecurityTxt(body) } satisfies SecurityTxtSaveResult);
  })

  .delete('/', async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    await auditedWrite({
      actor: actorFrom(c),
      action: 'security_txt.delete',
      targetScope: scope(ctx),
      summary: `Delete security.txt on ${ctx.zone.name}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, SECURITY_TXT_PATH), { method: 'DELETE', priority: ctx.priority }));
    return c.json({ deleted: true });
  });
