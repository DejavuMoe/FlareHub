import type { VerifyContext } from './verify-lib';

/**
 * Network area: Cloudflare Tunnel (tunnels, connectors, ingress, hostname DNS, private
 * routes, virtual networks), Email Routing (zone status, DNS, rules, catch-all, addresses) and Email Sending
 * (sending subdomains and their records, suppressions), and Zero Trust (virtual networks, WARP devices, enrollment).
 * Every write is undone so the fixture stays as seeded.
 */
export async function verifyNetwork(ctx: VerifyContext): Promise<void> {
  const expectedTunnels: Record<string, number> = { 'Northwind Trading': 3, 'Aurora Studio': 1, 'Kite Labs': 0 };

  // ---- Reads: every account, every tunnel ----------------------------------------------------
  for (const account of ctx.accounts) {
    const base = `/api/accounts/${account.cfAccountId}`;
    const tunnels: any[] = (await ctx.get(`${base}/tunnels`))?.tunnels ?? [];
    ctx.check(tunnels.length === expectedTunnels[account.name], `${account.name}: tunnel count`, `got ${tunnels.length}`);
    await ctx.get(`${base}/tunnels?deleted=true`);
    const vnets = (await ctx.get(`${base}/virtual-networks`))?.virtualNetworks ?? [];
    const addresses = (await ctx.get(`${base}/email-routing/addresses`))?.addresses ?? [];
    if (account.name === 'Kite Labs') {
      ctx.check(vnets.length === 0 && addresses.length === 0, 'Kite Labs has no virtual networks or destination addresses', `${vnets.length}/${addresses.length}`);
    } else {
      ctx.check(vnets.length > 0 && addresses.length > 0, `${account.name}: virtual networks and destination addresses`, `${vnets.length}/${addresses.length}`);
    }
    for (const tunnel of tunnels) {
      const one = `${base}/tunnels/${tunnel.id}`;
      await ctx.get(one);
      const connectors = (await ctx.get(`${one}/connectors`))?.connectors ?? [];
      const config = await ctx.get(`${one}/config`);
      const dns = await ctx.get(`${one}/hostname-dns`);
      await ctx.get(`${one}/routes`);
      if (tunnel.status === 'healthy') ctx.check(connectors.length > 0, `${tunnel.name}: a healthy tunnel lists connectors`, `got ${connectors.length}`);
      if (tunnel.status === 'inactive') ctx.check(connectors.length === 0, `${tunnel.name}: an inactive tunnel has no connectors`, `got ${connectors.length}`);
      const hostnames = (config?.ingress ?? config?.config?.ingress ?? []).filter((r: any) => r.hostname).length;
      ctx.check((dns?.routes ?? []).length === hostnames, `${tunnel.name}: one DNS status per published hostname`, `${(dns?.routes ?? []).length} of ${hostnames}`);
    }
    const statuses = tunnels.map((t) => t.status).sort().join(',');
    if (account.name === 'Northwind Trading') ctx.check(statuses === 'degraded,healthy,inactive', 'Northwind tunnels cover healthy, degraded and inactive', statuses);
  }

  // ---- Reads: Email Routing for every zone -----------------------------------------------------
  const enabledZones: string[] = [];
  for (const zone of ctx.zones) {
    const base = `/api/zones/${zone.cfZoneId}/email-routing`;
    const routing = await ctx.get(base);
    await ctx.get(`${base}/dns`);
    await ctx.get(`${base}/catch-all`);
    if (routing?.settings?.enabled) enabledZones.push(zone.name);
  }
  ctx.check(
    enabledZones.sort().join(',') === 'aurora-studio.example,northwind.example',
    'Email Routing is enabled on exactly two zones',
    enabledZones.join(',')
  );

  // ---- Writes: tunnel lifecycle, hostname, private route ------------------------------------------
  const northwind = ctx.account('Northwind Trading');
  const labs = ctx.zone('northwind-labs.example');
  const base = `/api/accounts/${northwind.cfAccountId}`;
  const hostname = 'verify-tunnel.northwind-labs.example';

  const created = await ctx.send('POST', `${base}/tunnels`, { name: 'verify-tunnel' }, { expect: 201 });
  const tunnelId: string | undefined = created?.tunnel?.id;
  ctx.check(tunnelId, 'tunnel create returns an id', JSON.stringify(created).slice(0, 200));
  if (tunnelId) {
    const one = `${base}/tunnels/${tunnelId}`;
    const token = await ctx.send('POST', `${one}/token`);
    ctx.check(typeof token?.token === 'string' && token.token.length > 20, 'connector token is returned');
    await ctx.send('PATCH', one, { name: 'verify-tunnel-renamed' });

    // Representative write: publish a hostname (ingress rule + proxied CNAME in the zone).
    const added = await ctx.send('POST', `${one}/ingress`, {
      rule: { hostname, service: 'http://localhost:8080', originRequest: { connectTimeout: 15 } },
      dns: { zoneId: labs.cfZoneId },
    });
    ctx.check(added?.dns && !added.dns.error, 'hostname add routes DNS', JSON.stringify(added?.dns).slice(0, 200));
    const status = await ctx.get(`${one}/hostname-dns`);
    ctx.check((status?.routes ?? []).length === 1, 'hostname-dns lists the new hostname', JSON.stringify(status).slice(0, 200));
    const records = (await ctx.get(`/api/zones/${labs.cfZoneId}/dns?refresh=true`))?.records ?? [];
    ctx.check(
      records.some((r: any) => r.name === hostname && r.type === 'CNAME' && String(r.content).endsWith('.cfargotunnel.com')),
      'the zone shows the tunnel CNAME',
      hostname
    );

    let version: number | undefined = added?.config?.version;
    const updated = await ctx.send('PUT', `${one}/ingress/0`, { version, rule: { hostname, service: 'http://localhost:9090', path: '/app/*' } });
    version = updated?.config?.version ?? version;
    const catchAll = await ctx.send('PUT', `${one}/ingress/catch-all`, { version, service: 'http_status:503' });
    version = catchAll?.config?.version ?? version;
    await ctx.send('DELETE', `${one}/ingress/0?dnsZoneId=${labs.cfZoneId}${version !== undefined ? `&version=${version}` : ''}`);
    const after = (await ctx.get(`/api/zones/${labs.cfZoneId}/dns?refresh=true`))?.records ?? [];
    ctx.check(!after.some((r: any) => r.name === hostname), 'removing the hostname removes its CNAME', hostname);

    const route = await ctx.send('POST', `${one}/routes`, { network: '10.99.0.0/24', comment: 'verify route' }, { expect: [200, 201] });
    const routeId: string | undefined = route?.route?.id;
    if (routeId) {
      await ctx.send('PATCH', `${one}/routes/${routeId}`, { comment: 'verify route (edited)' });
      await ctx.send('DELETE', `${one}/routes/${routeId}`);
    }
    await ctx.send('DELETE', `${one}/connections`);
    await ctx.send('DELETE', one);
    const remaining = (await ctx.get(`${base}/tunnels`))?.tunnels ?? [];
    ctx.check(!remaining.some((t: any) => t.id === tunnelId), 'a deleted tunnel leaves the list');
  }

  // A tunnel with live connections refuses to be deleted without a cleanup.
  const office = ((await ctx.get(`${base}/tunnels`))?.tunnels ?? []).find((t: any) => t.name === 'nw-office-gateway');
  if (office) {
    const refused = await ctx.request('DELETE', `${base}/tunnels/${office.id}`);
    ctx.check(refused.status >= 400, 'deleting a connected tunnel is refused', `status ${refused.status}`);
  }

  // ---- Writes: Email Routing -------------------------------------------------------------------------
  const apex = ctx.zone('northwind.example');
  const mail = `/api/zones/${apex.cfZoneId}/email-routing`;

  const address = await ctx.send('POST', `${base}/email-routing/addresses`, { email: 'verify@mailbox.example' }, { expect: [200, 201] });
  const rule = await ctx.send(
    'POST',
    `${mail}/rules`,
    {
      name: 'verify rule',
      enabled: true,
      matchers: [{ type: 'literal', field: 'to', value: 'verify@northwind.example' }],
      actions: [{ type: 'forward', value: ['ops-inbox@mailbox.example'] }],
    },
    { expect: [200, 201] }
  );
  const ruleId: string | undefined = rule?.rule?.id;
  if (ruleId) {
    await ctx.send('PATCH', `${mail}/rules/${ruleId}`, { enabled: false });
    await ctx.send('PUT', `${mail}/rules/${ruleId}`, {
      name: 'verify rule (drop)',
      enabled: true,
      matchers: [{ type: 'literal', field: 'to', value: 'verify@northwind.example' }],
      actions: [{ type: 'drop' }],
    });
    await ctx.send('DELETE', `${mail}/rules/${ruleId}`);
  }
  // Forwarding to an address nobody verified is an upstream validation error, not a crash.
  const unverified = await ctx.request('POST', `${mail}/rules`, {
    matchers: [{ type: 'literal', field: 'to', value: 'verify-2@northwind.example' }],
    actions: [{ type: 'forward', value: ['nobody@mailbox.example'] }],
  });
  ctx.check(unverified.status >= 400 && unverified.status < 500 || unverified.status === 502, 'forwarding to an unverified address is rejected', `status ${unverified.status}`);
  if (address?.address?.id) await ctx.send('DELETE', `${base}/email-routing/addresses/${address.address.id}`);

  const catchAll = (await ctx.get(`${mail}/catch-all`))?.rule;
  if (catchAll) {
    await ctx.send('PUT', `${mail}/catch-all`, { enabled: false, action: { type: 'drop' } });
    await ctx.send('PUT', `${mail}/catch-all`, {
      enabled: Boolean(catchAll.enabled),
      ...(catchAll.name ? { name: catchAll.name } : {}),
      action: catchAll.action ?? catchAll.actions?.[0] ?? { type: 'drop' },
    });
  }
  const settings = (await ctx.get(mail))?.settings;
  if (settings) {
    await ctx.send('PATCH', `${mail}/settings`, { supportSubaddress: !settings.supportSubaddress });
    await ctx.send('PATCH', `${mail}/settings`, { supportSubaddress: Boolean(settings.supportSubaddress) });
  }

  // Enable → repair → unlock → disable on a zone that starts without Email Routing.
  const sandbox = `/api/zones/${labs.cfZoneId}/email-routing`;
  const enabled = await ctx.send('POST', `${sandbox}/enable`);
  ctx.check(enabled?.settings?.enabled === true, 'enable turns Email Routing on', JSON.stringify(enabled).slice(0, 200));
  await ctx.get(`${sandbox}/dns`);
  await ctx.send('POST', `${sandbox}/dns`);
  await ctx.send('POST', `${sandbox}/dns/unlock`);
  const disabled = await ctx.send('POST', `${sandbox}/disable`);
  ctx.check(disabled?.settings?.enabled === false, 'disable turns Email Routing off', JSON.stringify(disabled).slice(0, 200));
  await ctx.get(`/api/zones/${labs.cfZoneId}/dns?refresh=true`);

  // ---- Email Sending: subdomains of every zone, suppressions of every account, one round of writes -----
  const sending: string[] = [];
  for (const zone of ctx.zones) {
    const overview = await ctx.get(`/api/zones/${zone.cfZoneId}/email-sending`);
    if (zone.cfAccountId === ctx.account('Kite Labs').cfAccountId) ctx.check(overview?.available === false, `${zone.name}: Email Sending unavailable without the entitlement`, JSON.stringify(overview).slice(0, 160));
    for (const sub of overview?.subdomains ?? []) sending.push(`${sub.name}:${sub.dns?.status}`);
  }
  ctx.check(sending.sort().join(',') === 'mail.northwind.example:ready,orders.northwind-shop.example:misconfigured',
    'Email Sending: one ready subdomain and one missing its DKIM record', sending.join(','));
  for (const account of ctx.accounts) {
    const list = await ctx.get(`/api/accounts/${account.cfAccountId}/email-sending/suppressions`);
    const expected = { 'Northwind Trading': 9, 'Aurora Studio': 2 }[account.name as string];
    if (expected === undefined) ctx.check(list?.available === false, `${account.name}: no suppression list without the entitlement`, JSON.stringify(list).slice(0, 160));
    else ctx.check(list?.suppressions?.length === expected, `${account.name}: suppression list`, `got ${list?.suppressions?.length}`);
  }
  const sendingBase = `/api/zones/${labs.cfZoneId}/email-sending`;
  await ctx.send('POST', `${sendingBase}/subdomains`, { name: 'mail.aurora-studio.example' }, { expect: 400 });
  const preview = await ctx.send('POST', `${sendingBase}/preview`, { name: 'verify.northwind-labs.example' });
  ctx.check(preview?.records?.length === 4 && preview.records.every((r: any) => r.state === 'missing'), 'an Email Sending preview lists four missing records', JSON.stringify(preview).slice(0, 200));
  const subdomain = (await ctx.send('POST', `${sendingBase}/subdomains`, { name: 'verify.northwind-labs.example' }, { expect: 201 }))?.subdomain;
  if (subdomain?.tag) {
    const listed = ((await ctx.get(sendingBase))?.subdomains ?? []).find((s: any) => s.tag === subdomain.tag);
    ctx.check(listed?.dns?.status === 'ready', 'a new sending subdomain publishes its records', JSON.stringify(listed?.dns).slice(0, 200));
    await ctx.send('PATCH', `${sendingBase}/subdomains/${subdomain.tag}`, { previewEnabled: false });
    await ctx.get(`${sendingBase}/subdomains/${subdomain.tag}/complaints`);
    await ctx.send('POST', `${sendingBase}/subdomains/${subdomain.tag}/dns/missing`);
    await ctx.send('DELETE', `${sendingBase}/subdomains/${subdomain.tag}`, undefined, { expect: 204 });
  }
  const suppressions = `/api/accounts/${northwind.cfAccountId}/email-sending/suppressions`;
  const suppressed = (await ctx.send('POST', suppressions, { email: 'verify@mailbox.example', note: 'verify' }, { expect: 201 }))?.suppression;
  ctx.check(suppressed?.reason === 'manual', 'an address is suppressed by hand', JSON.stringify(suppressed).slice(0, 160));
  if (suppressed?.id) {
    await ctx.send('PATCH', `${suppressions}/${suppressed.id}`, { note: 'verify (edited)' });
    await ctx.send('DELETE', `${suppressions}/${suppressed.id}`, undefined, { expect: 204 });
  }

  // ---- Zero Trust: virtual networks ----------------------------------------------------------------
  // Northwind has three networks: the default, one holding the warehouse route and an unused one. A network is
  // created, renamed, made the default and back, and deleted; deleting one still in use is refused with its routes.
  const vnetsUrl = `${base}/virtual-networks`;
  const listed: any[] = (await ctx.get(vnetsUrl))?.virtualNetworks ?? [];
  ctx.check(listed.map((v) => `${v.name}:${v.routeCount}`).join(',') === 'default:3,staging-lab:0,warehouse:1', 'Northwind: three virtual networks with their route counts', listed.map((v) => v.name).join(','));
  const defaultVnet = listed.find((v) => v.isDefault);
  const warehouse = listed.find((v) => v.name === 'warehouse');
  if (warehouse) {
    const refused = await ctx.send('DELETE', `${vnetsUrl}/${warehouse.id}`, undefined, { expect: 409 });
    ctx.check(refused?.code === 'vnet_in_use' && refused.routes?.length === 1, 'a virtual network in use is not deleted, and its routes are named', JSON.stringify(refused).slice(0, 200));
  }
  await ctx.send('POST', vnetsUrl, { name: '' }, { expect: 400 });
  const vnet = (await ctx.send('POST', vnetsUrl, { name: 'verify-vnet', comment: 'verify' }, { expect: 201 }))?.virtualNetwork;
  ctx.check(vnet?.id && vnet.isDefault === false, 'a virtual network is created', JSON.stringify(vnet).slice(0, 160));
  if (vnet?.id) {
    const renamed = (await ctx.send('PATCH', `${vnetsUrl}/${vnet.id}`, { name: 'verify-vnet-renamed' }))?.virtualNetwork;
    ctx.check(renamed?.name === 'verify-vnet-renamed', 'a virtual network is renamed', JSON.stringify(renamed).slice(0, 160));
    const made = (await ctx.send('PATCH', `${vnetsUrl}/${vnet.id}`, { isDefault: true }))?.virtualNetwork;
    ctx.check(made?.isDefault === true, 'a virtual network is made the default', JSON.stringify(made).slice(0, 160));
    if (defaultVnet) await ctx.send('PATCH', `${vnetsUrl}/${defaultVnet.id}`, { isDefault: true });
    await ctx.send('DELETE', `${vnetsUrl}/${vnet.id}`);
  }
  const after: any[] = (await ctx.get(vnetsUrl))?.virtualNetworks ?? [];
  ctx.check(after.length === 3 && after.find((v) => v.isDefault)?.id === defaultVnet?.id, 'the virtual networks are as seeded again', after.map((v) => v.name).join(','));

  // ---- Zero Trust: devices ---------------------------------------------------------------------------
  // Northwind lists 25 devices (one revoked, one not seen for 60 days) and an enrollment policy; Kite Labs has no
  // Zero Trust organization. One device is revoked and unrevoked again.
  for (const account of ctx.accounts) {
    const zt = `/api/accounts/${account.cfAccountId}/zero-trust`;
    const organization = (await ctx.get(zt))?.organization;
    if (account.name === 'Kite Labs') {
      ctx.check(organization?.available === false && organization.reason === 'not_set_up', 'Kite Labs: Zero Trust is not set up', JSON.stringify(organization));
      continue;
    }
    ctx.check(organization?.available === true, `${account.name}: Zero Trust organization`, JSON.stringify(organization));
    await ctx.get(`${zt}/device-profile`);
    const enrollment = (await ctx.get(`${zt}/enrollment`))?.enrollment;
    if (account.name === 'Northwind Trading') ctx.check(enrollment?.policies?.length === 2, 'Northwind: two enrollment policies', JSON.stringify(enrollment).slice(0, 160));
  }
  const zt = `${base}/zero-trust`;
  const devices: any[] = (await ctx.get(`${zt}/devices?perPage=100`))?.devices ?? [];
  ctx.check(devices.length === 25 && devices.filter((d) => d.revoked).length === 1, 'Northwind: 25 devices, one revoked', `${devices.length}`);
  ctx.check(devices.some((d) => Date.now() - Date.parse(d.lastSeenAt) > 59 * 86_400_000), 'Northwind: a device not seen for 60 days', '');
  const target = devices.find((d) => !d.revoked && d.name === 'NW-LT-024');
  if (target) {
    const detail = await ctx.get(`${zt}/devices/${target.id}`);
    ctx.check(detail?.registrations?.length === 1, 'a device detail lists its registration', JSON.stringify(detail).slice(0, 160));
    const revoked = await ctx.send('POST', `${zt}/devices/revoke`, { deviceIds: [target.id] });
    ctx.check(revoked?.revoked?.[0] === target.id, 'a device is revoked', JSON.stringify(revoked).slice(0, 160));
    const unrevoked = await ctx.send('POST', `${zt}/devices/unrevoke`, { deviceIds: [target.id] });
    ctx.check(unrevoked?.unrevoked?.[0] === target.id, 'a device is unrevoked', JSON.stringify(unrevoked).slice(0, 160));
    ctx.check((await ctx.get(`${zt}/devices/${target.id}`))?.device?.revoked === false, 'the device connects again', '');
  }
}
