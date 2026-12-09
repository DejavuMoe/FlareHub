import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment, auditedWrite } from '../services/dev-platform';
import {
  createEmailRule,
  deleteEmailRule,
  describeEmailRule,
  EmailRuleInputSchema,
  getEmailRouting,
  getTunnelConfig,
  listEmailAddresses,
  listTunnels,
  TunnelConfigInputSchema,
  updateEmailRule,
  updateTunnelConfig,
} from '../services/network';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

/** Capability required to change a tunnel's ingress (public hostname routing). */
export const TUNNEL_WRITE_CAPABILITY = 'dns:write' as const;
/** Capability required to manage Email Routing rules (zone mail routing, DNS-adjacent). */
export const EMAIL_ROUTING_WRITE_CAPABILITY = 'dns:write' as const;

/** Account-level Network routes, mounted at `/api/accounts/:accountId`. */
export const networkAccountRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  // ---------------------------------------------------------------- Tunnels
  .get('/tunnels', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listTunnels(ctx));
  })
  .get('/tunnels/:tunnelId/config', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getTunnelConfig(ctx, c.req.param('tunnelId')));
  })
  .put('/tunnels/:tunnelId/config', jsonBody(TunnelConfigInputSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    return c.json(await updateTunnelConfig(ctx, c.req.param('tunnelId'), c.req.valid('json'), actorFrom(c)));
  })

  // ---------------------------------------------------------------- Email Routing addresses
  .get('/email-routing/addresses', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listEmailAddresses(ctx));
  });

/** Zone-level Email Routing routes, mounted at `/api/zones/:zoneId/email-routing`. */
export const zoneEmailRoutingRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await getEmailRouting(ctx.auth, ctx.zone.cfZoneId));
  })

  .post('/rules', jsonBody(EmailRuleInputSchema), async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const body = c.req.valid('json');
    const rule = await auditedWrite(
      {
        actor: actorFrom(c),
        action: 'email_routing.rule.create',
        targetScope: `zone:${ctx.zone.cfZoneId}`,
        summary: `Create email rule on ${ctx.zone.name}: ${describeEmailRule(body)}`,
        secret: ctx.auth.secret,
      },
      () => createEmailRule(ctx.auth, ctx.zone.cfZoneId, body)
    );
    return c.json({ rule }, 201);
  })

  .put('/rules/:ruleId', jsonBody(EmailRuleInputSchema), async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const ruleId = assertPathSegment('ruleId', c.req.param('ruleId'));
    const body = c.req.valid('json');
    const rule = await auditedWrite(
      {
        actor: actorFrom(c),
        action: 'email_routing.rule.update',
        targetScope: `zone:${ctx.zone.cfZoneId}`,
        summary: `Update email rule ${ruleId} on ${ctx.zone.name}: ${describeEmailRule(body)}`,
        secret: ctx.auth.secret,
      },
      () => updateEmailRule(ctx.auth, ctx.zone.cfZoneId, ruleId, body)
    );
    return c.json({ rule });
  })

  .delete('/rules/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const ruleId = assertPathSegment('ruleId', c.req.param('ruleId'));
    const result = await auditedWrite(
      {
        actor: actorFrom(c),
        action: 'email_routing.rule.delete',
        targetScope: `zone:${ctx.zone.cfZoneId}`,
        summary: `Delete email rule ${ruleId} on ${ctx.zone.name}`,
        secret: ctx.auth.secret,
      },
      () => deleteEmailRule(ctx.auth, ctx.zone.cfZoneId, ruleId)
    );
    return c.json(result);
  });
