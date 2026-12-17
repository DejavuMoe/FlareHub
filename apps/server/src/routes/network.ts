import { CreateVirtualNetworkSchema, UpdateVirtualNetworkSchema } from '@flarehub/shared';
import { Hono, type Context } from 'hono';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment, auditedWrite, type AccountContext } from '../services/dev-platform';
import {
  CatchAllInputSchema,
  CatchAllServiceSchema,
  cleanupTunnelConnections,
  ConnectionsCleanupQuerySchema,
  createEmailAddress,
  createEmailRule,
  createTunnel,
  createTunnelRoute,
  createVirtualNetwork,
  deleteEmailAddress,
  deleteEmailRule,
  deleteTunnel,
  deleteTunnelRoute,
  deleteVirtualNetwork,
  describeCatchAll,
  describeEmailRule,
  disableEmailRouting,
  EmailAddressCreateSchema,
  EmailRuleInputSchema,
  EmailRuleToggleSchema,
  EmailSettingsUpdateSchema,
  enableEmailRouting,
  getCatchAll,
  getEmailRouting,
  getEmailRoutingDns,
  getOwnTunnelRoute,
  getTunnel,
  getTunnelConfig,
  getTunnelToken,
  hostnameDnsStatus,
  IngressAddSchema,
  IngressDeleteQuerySchema,
  IngressMoveSchema,
  IngressUpdateSchema,
  listEmailAddresses,
  listTunnelConnectors,
  listTunnelRoutes,
  listTunnels,
  listVirtualNetworks,
  mutateIngress,
  renameTunnel,
  resolveTunnelDnsZone,
  routeHostnameToTunnel,
  setEmailRuleEnabled,
  TunnelConfigInputSchema,
  TunnelCreateSchema,
  TunnelDeleteQuerySchema,
  TunnelListQuerySchema,
  TunnelRenameSchema,
  TunnelRouteCreateSchema,
  TunnelRouteUpdateSchema,
  unlockEmailRoutingDns,
  unrouteHostnameFromTunnel,
  updateCatchAll,
  updateEmailRoutingSettings,
  updateEmailRule,
  updateTunnelConfig,
  updateTunnelRoute,
  updateVirtualNetwork,
  virtualNetworkRoutes,
  type DnsRouteOutcome,
} from '../services/network';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';

/** Capability required to change tunnels (create, ingress, routes, virtual networks, connector token). */
export const TUNNEL_WRITE_CAPABILITY = 'dns:write' as const;
/** Capability required to manage Email Routing (zone mail routing, DNS-adjacent). */
export const EMAIL_ROUTING_WRITE_CAPABILITY = 'dns:write' as const;

function tunnelParam(c: Context<AppEnv>): string {
  return assertPathSegment('tunnelId', c.req.param('tunnelId'));
}

function vnetParam(c: Context<AppEnv>): string {
  return assertPathSegment('vnetId', c.req.param('vnetId'));
}

function indexParam(c: Context<AppEnv>): number {
  const raw = c.req.param('index') ?? '';
  if (!/^\d{1,5}$/.test(raw)) throw new ApiError(400, "Invalid path parameter 'index'");
  return Number(raw);
}

function accountAudit(c: Context<AppEnv>, ctx: AccountContext, action: string, summary: string) {
  return { actor: actorFrom(c), action, targetScope: `account:${ctx.cfAccountId}`, summary, secret: ctx.auth.secret };
}

function zoneAudit(c: Context<AppEnv>, ctx: ZoneContext, action: string, summary: string) {
  return { actor: actorFrom(c), action, targetScope: `zone:${ctx.zone.cfZoneId}`, summary, secret: ctx.auth.secret };
}

/** Tunnel name for audit summaries / DNS comments (best effort; the id is enough otherwise). */
async function tunnelLabel(ctx: AccountContext, tunnelId: string): Promise<{ id: string; name: string | null }> {
  try {
    return { id: tunnelId, name: (await getTunnel(ctx, tunnelId)).name || null };
  } catch {
    return { id: tunnelId, name: null };
  }
}

/** Account-level Network routes, mounted at `/api/accounts/:accountId`. */
export const networkAccountRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  // ---------------------------------------------------------------- Tunnels
  .get('/tunnels', queryParams(TunnelListQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listTunnels(ctx, { includeDeleted: c.req.valid('query').deleted === 'true' }));
  })
  .post('/tunnels', jsonBody(TunnelCreateSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const { name } = c.req.valid('json');
    const tunnel = await auditedWrite(accountAudit(c, ctx, 'tunnel.create', `Create remotely managed tunnel "${name}"`), () =>
      createTunnel(ctx, name)
    );
    return c.json({ tunnel }, 201);
  })
  .get('/tunnels/:tunnelId', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ tunnel: await getTunnel(ctx, tunnelParam(c)) });
  })
  .patch('/tunnels/:tunnelId', jsonBody(TunnelRenameSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const tunnelId = tunnelParam(c);
    const { name } = c.req.valid('json');
    const tunnel = await auditedWrite(accountAudit(c, ctx, 'tunnel.rename', `Rename tunnel ${tunnelId} to "${name}"`), () =>
      renameTunnel(ctx, tunnelId, name)
    );
    return c.json({ tunnel });
  })
  .delete('/tunnels/:tunnelId', queryParams(TunnelDeleteQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const tunnelId = tunnelParam(c);
    const cleanup = c.req.valid('query').cleanup === 'true';
    const result = await auditedWrite(
      accountAudit(c, ctx, 'tunnel.delete', `Delete tunnel ${tunnelId}${cleanup ? ' (after cleaning up connections)' : ''}`),
      () => deleteTunnel(ctx, tunnelId, { cleanup })
    );
    return c.json(result);
  })

  // Connector token: a secret. Audited as an access event; the value is never logged.
  .post('/tunnels/:tunnelId/token', async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const tunnelId = tunnelParam(c);
    const token = await auditedWrite(accountAudit(c, ctx, 'tunnel.token.reveal', `Reveal connector token of tunnel ${tunnelId}`), () =>
      getTunnelToken(ctx, tunnelId)
    );
    c.header('Cache-Control', 'no-store');
    return c.json({ token });
  })

  .get('/tunnels/:tunnelId/connectors', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listTunnelConnectors(ctx, tunnelParam(c)));
  })
  .delete('/tunnels/:tunnelId/connections', queryParams(ConnectionsCleanupQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const tunnelId = tunnelParam(c);
    const { clientId } = c.req.valid('query');
    const result = await auditedWrite(
      accountAudit(c, ctx, 'tunnel.connections.cleanup', `Clean up ${clientId ? `connector ${clientId}` : 'all connections'} of tunnel ${tunnelId}`),
      () => cleanupTunnelConnections(ctx, tunnelId, clientId)
    );
    return c.json(result);
  })

  // ---------------------------------------------------------------- Tunnel configuration
  .get('/tunnels/:tunnelId/config', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getTunnelConfig(ctx, tunnelParam(c)));
  })
  .put('/tunnels/:tunnelId/config', jsonBody(TunnelConfigInputSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    return c.json(await updateTunnelConfig(ctx, c.req.param('tunnelId'), c.req.valid('json'), actorFrom(c)));
  })

  // ---------------------------------------------------------------- Public hostnames
  .get('/tunnels/:tunnelId/hostname-dns', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await hostnameDnsStatus(c.get('principal'), ctx, tunnelParam(c)));
  })
  .post('/tunnels/:tunnelId/ingress', jsonBody(IngressAddSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const tunnelId = tunnelParam(c);
    const body = c.req.valid('json');
    const actor = actorFrom(c);
    // Resolve (and authorize) the DNS zone before touching the tunnel.
    const zone = body.dns ? await resolveTunnelDnsZone(c.get('principal'), ctx, body.dns.zoneId, body.rule.hostname) : null;
    const result = await mutateIngress(ctx, tunnelId, actor, { kind: 'add', rule: body.rule, position: body.position }, body.version);
    const dns = zone ? await routeHostnameToTunnel(zone, await tunnelLabel(ctx, tunnelId), body.rule.hostname, actor) : null;
    return c.json({ config: result.config, dns }, 201);
  })
  .put('/tunnels/:tunnelId/ingress/catch-all', jsonBody(CatchAllServiceSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const body = c.req.valid('json');
    const result = await mutateIngress(ctx, tunnelParam(c), actorFrom(c), { kind: 'catch-all', service: body.service }, body.version);
    return c.json({ config: result.config });
  })
  .put('/tunnels/:tunnelId/ingress/:index', jsonBody(IngressUpdateSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const tunnelId = tunnelParam(c);
    const index = indexParam(c);
    const body = c.req.valid('json');
    const actor = actorFrom(c);
    const principal = c.get('principal');
    const zone = body.dns ? await resolveTunnelDnsZone(principal, ctx, body.dns.zoneId, body.rule.hostname) : null;
    const previousZone = body.previousDns ? await resolveTunnelDnsZone(principal, ctx, body.previousDns.zoneId) : null;
    const result = await mutateIngress(ctx, tunnelId, actor, { kind: 'update', index, rule: body.rule }, body.version);
    const label = zone || previousZone ? await tunnelLabel(ctx, tunnelId) : null;
    const dns: DnsRouteOutcome[] = [];
    const oldHost = typeof result.previous?.hostname === 'string' ? result.previous.hostname.toLowerCase() : '';
    const newHost = body.rule.hostname.toLowerCase();
    if (previousZone && oldHost && oldHost !== newHost && !result.hostnames.includes(oldHost)) {
      dns.push(await unrouteHostnameFromTunnel(previousZone, label!, oldHost, actor));
    }
    if (zone) dns.push(await routeHostnameToTunnel(zone, label!, newHost, actor));
    return c.json({ config: result.config, dns });
  })
  .delete('/tunnels/:tunnelId/ingress/:index', queryParams(IngressDeleteQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const tunnelId = tunnelParam(c);
    const index = indexParam(c);
    const query = c.req.valid('query');
    const actor = actorFrom(c);
    const zone = query.dnsZoneId ? await resolveTunnelDnsZone(c.get('principal'), ctx, query.dnsZoneId) : null;
    const result = await mutateIngress(ctx, tunnelId, actor, { kind: 'delete', index }, query.version);
    const host = typeof result.previous?.hostname === 'string' ? result.previous.hostname.toLowerCase() : '';
    let dns: DnsRouteOutcome | null = null;
    if (zone && host && !result.hostnames.includes(host)) {
      dns = await unrouteHostnameFromTunnel(zone, await tunnelLabel(ctx, tunnelId), host, actor);
    }
    return c.json({ config: result.config, removed: result.previous, dns });
  })
  .post('/tunnels/:tunnelId/ingress/:index/move', jsonBody(IngressMoveSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const body = c.req.valid('json');
    const result = await mutateIngress(ctx, tunnelParam(c), actorFrom(c), { kind: 'move', index: indexParam(c), to: body.to }, body.version);
    return c.json({ config: result.config });
  })

  // ---------------------------------------------------------------- Private networks
  .get('/tunnels/:tunnelId/routes', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listTunnelRoutes(ctx, tunnelParam(c)));
  })
  .post('/tunnels/:tunnelId/routes', jsonBody(TunnelRouteCreateSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const tunnelId = tunnelParam(c);
    const body = c.req.valid('json');
    const route = await auditedWrite(
      accountAudit(c, ctx, 'tunnel.route.create', `Route private network ${body.network} through tunnel ${tunnelId}`),
      () => createTunnelRoute(ctx, tunnelId, body)
    );
    return c.json({ route }, 201);
  })
  .patch('/tunnels/:tunnelId/routes/:routeId', jsonBody(TunnelRouteUpdateSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const tunnelId = tunnelParam(c);
    const routeId = assertPathSegment('routeId', c.req.param('routeId'));
    const body = c.req.valid('json');
    const current = await getOwnTunnelRoute(ctx, tunnelId, routeId);
    const route = await auditedWrite(
      accountAudit(c, ctx, 'tunnel.route.update', `Update private network route ${current.network} (${routeId}) of tunnel ${tunnelId}`),
      () => updateTunnelRoute(ctx, routeId, body)
    );
    return c.json({ route });
  })
  .delete('/tunnels/:tunnelId/routes/:routeId', async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    const tunnelId = tunnelParam(c);
    const routeId = assertPathSegment('routeId', c.req.param('routeId'));
    const current = await getOwnTunnelRoute(ctx, tunnelId, routeId);
    const result = await auditedWrite(
      accountAudit(c, ctx, 'tunnel.route.delete', `Delete private network route ${current.network} (${routeId}) of tunnel ${tunnelId}`),
      () => deleteTunnelRoute(ctx, routeId)
    );
    return c.json(result);
  })
  .get('/virtual-networks', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listVirtualNetworks(ctx));
  })
  // Virtual networks hold the private routes above, so they are written with the tunnel capability too.
  .post('/virtual-networks', jsonBody(CreateVirtualNetworkSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    return c.json({ virtualNetwork: await createVirtualNetwork(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })
  .get('/virtual-networks/:vnetId/routes', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await virtualNetworkRoutes(ctx, vnetParam(c)));
  })
  .patch('/virtual-networks/:vnetId', jsonBody(UpdateVirtualNetworkSchema), async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    return c.json({ virtualNetwork: await updateVirtualNetwork(ctx, actorFrom(c), vnetParam(c), c.req.valid('json')) });
  })
  .delete('/virtual-networks/:vnetId', async (c) => {
    const ctx = await accountFromRequest(c, TUNNEL_WRITE_CAPABILITY);
    return c.json(await deleteVirtualNetwork(ctx, actorFrom(c), vnetParam(c)));
  })

  // ---------------------------------------------------------------- Email Routing addresses
  .get('/email-routing/addresses', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listEmailAddresses(ctx));
  })
  .post('/email-routing/addresses', jsonBody(EmailAddressCreateSchema), async (c) => {
    const ctx = await accountFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const { email } = c.req.valid('json');
    const address = await auditedWrite(accountAudit(c, ctx, 'email_routing.address.create', `Add destination address ${email}`), () =>
      createEmailAddress(ctx, email)
    );
    return c.json({ address }, 201);
  })
  .delete('/email-routing/addresses/:addressId', async (c) => {
    const ctx = await accountFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const addressId = assertPathSegment('addressId', c.req.param('addressId'));
    const result = await auditedWrite(
      accountAudit(c, ctx, 'email_routing.address.delete', `Delete destination address ${addressId}`),
      () => deleteEmailAddress(ctx, addressId)
    );
    return c.json(result);
  });

/** Zone-level Email Routing routes, mounted at `/api/zones/:zoneId/email-routing`. */
export const zoneEmailRoutingRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await getEmailRouting(ctx.auth, ctx.zone.cfZoneId));
  })

  // ---------------------------------------------------------------- Status & DNS
  .get('/dns', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await getEmailRoutingDns(ctx));
  })
  .post('/enable', async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const settings = await auditedWrite(zoneAudit(c, ctx, 'email_routing.enable', `Enable Email Routing on ${ctx.zone.name} (add & lock DNS records)`), () =>
      enableEmailRouting(ctx)
    );
    return c.json({ settings });
  })
  .post('/disable', async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const settings = await auditedWrite(zoneAudit(c, ctx, 'email_routing.disable', `Disable Email Routing on ${ctx.zone.name} (remove its MX records)`), () =>
      disableEmailRouting(ctx)
    );
    return c.json({ settings });
  })
  /** Adds the missing records again (same upstream call as enabling). */
  .post('/dns', async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const settings = await auditedWrite(zoneAudit(c, ctx, 'email_routing.dns.repair', `Add / repair Email Routing DNS records on ${ctx.zone.name}`), () =>
      enableEmailRouting(ctx)
    );
    return c.json({ settings });
  })
  .post('/dns/unlock', async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const settings = await auditedWrite(zoneAudit(c, ctx, 'email_routing.dns.unlock', `Unlock Email Routing MX records on ${ctx.zone.name}`), () =>
      unlockEmailRoutingDns(ctx)
    );
    return c.json({ settings });
  })
  .patch('/settings', jsonBody(EmailSettingsUpdateSchema), async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const body = c.req.valid('json');
    const settings = await auditedWrite(
      zoneAudit(c, ctx, 'email_routing.settings.update', `Set Email Routing subaddressing ${body.supportSubaddress ? 'on' : 'off'} on ${ctx.zone.name}`),
      () => updateEmailRoutingSettings(ctx, body)
    );
    return c.json({ settings });
  })

  // ---------------------------------------------------------------- Catch-all
  .get('/catch-all', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json({ rule: await getCatchAll(ctx) });
  })
  .put('/catch-all', jsonBody(CatchAllInputSchema), async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const body = c.req.valid('json');
    const rule = await auditedWrite(zoneAudit(c, ctx, 'email_routing.catch_all.update', `Update ${describeCatchAll(body)} on ${ctx.zone.name}`), () =>
      updateCatchAll(ctx, body)
    );
    return c.json({ rule });
  })

  // ---------------------------------------------------------------- Rules
  .post('/rules', jsonBody(EmailRuleInputSchema), async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const body = c.req.valid('json');
    const rule = await auditedWrite(zoneAudit(c, ctx, 'email_routing.rule.create', `Create email rule on ${ctx.zone.name}: ${describeEmailRule(body)}`), () =>
      createEmailRule(ctx.auth, ctx.zone.cfZoneId, body)
    );
    return c.json({ rule }, 201);
  })

  .put('/rules/:ruleId', jsonBody(EmailRuleInputSchema), async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const ruleId = assertPathSegment('ruleId', c.req.param('ruleId'));
    const body = c.req.valid('json');
    const rule = await auditedWrite(
      zoneAudit(c, ctx, 'email_routing.rule.update', `Update email rule ${ruleId} on ${ctx.zone.name}: ${describeEmailRule(body)}`),
      () => updateEmailRule(ctx.auth, ctx.zone.cfZoneId, ruleId, body)
    );
    return c.json({ rule });
  })

  .patch('/rules/:ruleId', jsonBody(EmailRuleToggleSchema), async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const ruleId = assertPathSegment('ruleId', c.req.param('ruleId'));
    const { enabled } = c.req.valid('json');
    const rule = await auditedWrite(
      zoneAudit(c, ctx, 'email_routing.rule.toggle', `${enabled ? 'Enable' : 'Disable'} email rule ${ruleId} on ${ctx.zone.name}`),
      () => setEmailRuleEnabled(ctx.auth, ctx.zone.cfZoneId, ruleId, enabled)
    );
    return c.json({ rule });
  })

  .delete('/rules/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, EMAIL_ROUTING_WRITE_CAPABILITY);
    const ruleId = assertPathSegment('ruleId', c.req.param('ruleId'));
    const result = await auditedWrite(zoneAudit(c, ctx, 'email_routing.rule.delete', `Delete email rule ${ruleId} on ${ctx.zone.name}`), () =>
      deleteEmailRule(ctx.auth, ctx.zone.cfZoneId, ruleId)
    );
    return c.json(result);
  });
