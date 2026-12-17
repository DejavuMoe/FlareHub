import { catalogFor, type DemoAccount, type DemoZone } from './data';
import { dnsRecordsOf, fakeDkimKey, type FakeDnsRecord } from './fake-dns';
import { fail, page, route, type FakeRequest } from './router';
import { hex, isoAgo, ms, newId, newUuid, nowIso, uuid } from './util';

/**
 * Fake Cloudflare handlers for Cloudflare Tunnel (tunnels, connectors, remotely managed
 * ingress, connector token, private network routes, virtual networks) and Email Routing
 * (zone status and required DNS records, rules, catch-all, destination addresses). Tunnel
 * hostnames and Email Routing records live in the DNS fake, so both views stay consistent.
 */

// =======================================================================================
// Tunnels
// =======================================================================================

interface Connection {
  id: string;
  colo_name: string;
  client_id: string;
  client_version: string;
  origin_ip: string;
  opened_at: string;
  is_pending_reconnect: boolean;
}

interface Connector {
  id: string;
  version: string;
  arch: string;
  run_at: string;
  config_version: number;
  features: string[];
  conns: Connection[];
}

interface Tunnel {
  id: string;
  name: string;
  createdAt: string;
  deletedAt: string | null;
  /** Set once a connector ever registered (separates `down` from `inactive`). */
  connectedOnce: boolean;
  connsActiveAt: string | null;
  connsInactiveAt: string | null;
  connectors: Connector[];
  config: Record<string, unknown>;
  configVersion: number;
  configUpdatedAt: string;
}

interface PrivateRoute {
  id: string;
  network: string;
  comment: string;
  tunnelId: string;
  virtualNetworkId: string;
  createdAt: string;
}

interface VirtualNetwork {
  id: string;
  name: string;
  comment: string;
  isDefault: boolean;
  createdAt: string;
}

interface NetworkState {
  tunnels: Map<string, Tunnel>;
  routes: PrivateRoute[];
  virtualNetworks: VirtualNetwork[];
}

const FEATURES = ['allow_remote_config', 'serialized_headers', 'support_datagram_v3_2', 'support_quic_eof', 'management_logs'];

function connector(seed: string, version: string, originIp: string, colos: string[], runHoursAgo: number, configVersion: number, pending = 0): Connector {
  const id = uuid(`tunnel-connector:${seed}`);
  return {
    id,
    version,
    arch: 'linux_amd64',
    run_at: isoAgo(ms.hours(runHoursAgo)),
    config_version: configVersion,
    features: FEATURES,
    conns: colos.map((colo, i) => ({
      id: uuid(`tunnel-conn:${seed}:${i}`),
      colo_name: colo,
      client_id: id,
      client_version: version,
      origin_ip: originIp,
      opened_at: isoAgo(ms.hours(runHoursAgo) - ms.minutes(1 + i * 2)),
      is_pending_reconnect: i < pending,
    })),
  };
}

/** Origin request options that make the seeded ingress rules look lived-in. */
const ORIGIN_REQUESTS: Record<string, Record<string, unknown>> = {
  'grafana.northwind.example': { httpHostHeader: 'grafana.office.internal', connectTimeout: 10 },
  'git.northwind.example': { noTLSVerify: true, originServerName: 'git.office.internal', http2Origin: true },
  'labels.northwind-shop.example': { connectTimeout: 5, keepAliveConnections: 4, disableChunkedEncoding: true },
};

function seedNetwork(account: DemoAccount): NetworkState {
  const catalog = catalogFor(account);
  const state: NetworkState = { tunnels: new Map(), routes: [], virtualNetworks: [] };
  if (!catalog.tunnels.length) return state;

  const vnet = (name: string, comment: string, isDefault: boolean, daysAgo: number): VirtualNetwork => ({
    id: uuid(`vnet:${account.key}:${name}`),
    name,
    comment,
    isDefault,
    createdAt: isoAgo(ms.days(daysAgo)),
  });
  state.virtualNetworks.push(vnet('default', 'Default virtual network', true, 400));
  if (account.key === 'northwind') {
    state.virtualNetworks.push(
      vnet('warehouse', 'Overlapping 192.168.40.0/22 range of the warehouse site', false, 150),
      // No route uses it: the one network that can be deleted.
      vnet('staging-lab', 'Lab network for the staging cluster, not wired up yet', false, 40),
    );
  }
  const defaultVnet = state.virtualNetworks[0]!.id;

  catalog.tunnels.forEach((entry, index) => {
    const createdDaysAgo = 380 - index * 120;
    const configVersion = entry.hostnames.length ? 4 + entry.hostnames.length * 3 : 1;
    let connectors: Connector[] = [];
    if (entry.state === 'healthy') {
      connectors = [connector(`${entry.name}:a`, '2026.11.0', '203.0.113.80', ['fra03', 'fra08', 'ams01', 'ams04'], 190, configVersion)];
      // The studio runs two replicas for availability.
      if (account.key === 'aurora') connectors.push(connector(`${entry.name}:b`, '2026.11.0', '198.51.100.63', ['cph01', 'cph02', 'ham01', 'ham02'], 71, configVersion));
    } else if (entry.state === 'degraded') {
      connectors = [connector(`${entry.name}:a`, '2025.8.1', '203.0.113.94', ['waw01', 'prg02'], 9, configVersion - 1, 1)];
    }
    const ingress: Array<Record<string, unknown>> = entry.hostnames.map((h) => ({
      hostname: h.hostname,
      ...(h.path ? { path: h.path } : {}),
      service: h.service,
      originRequest: ORIGIN_REQUESTS[h.hostname] ?? {},
    }));
    ingress.push({ service: 'http_status:404' });
    state.tunnels.set(entry.id, {
      id: entry.id,
      name: entry.name,
      createdAt: isoAgo(ms.days(Math.max(20, createdDaysAgo))),
      deletedAt: null,
      connectedOnce: entry.state !== 'inactive',
      connsActiveAt: connectors.length ? connectors[0]!.run_at : null,
      connsInactiveAt: null,
      connectors,
      config: { ingress, 'warp-routing': { enabled: entry.state === 'healthy' } },
      configVersion,
      configUpdatedAt: isoAgo(ms.days(3 + index * 16)),
    });
  });

  const byName = (name: string) => [...state.tunnels.values()].find((t) => t.name === name)?.id;
  const routeSeeds: Array<[tunnel: string, network: string, comment: string, vnet?: string]> =
    account.key === 'northwind'
      ? [
          ['nw-office-gateway', '10.20.0.0/16', 'Office LAN'],
          ['nw-office-gateway', '10.21.8.0/24', 'Build agents'],
          ['nw-office-gateway', '2001:db8:20::/48', 'Office IPv6'],
          ['nw-warehouse-edge', '192.168.40.0/22', 'Warehouse scanners and label printers', 'warehouse'],
        ]
      : [['aurora-studio-nas', '192.168.1.0/24', 'Studio LAN']];
  for (const [tunnelName, network, comment, vnetName] of routeSeeds) {
    const tunnelId = byName(tunnelName);
    if (!tunnelId) continue;
    state.routes.push({
      id: uuid(`teamnet-route:${account.key}:${network}`),
      network,
      comment,
      tunnelId,
      virtualNetworkId: state.virtualNetworks.find((v) => v.name === vnetName)?.id ?? defaultVnet,
      createdAt: isoAgo(ms.days(90)),
    });
  }
  return state;
}

const networkStates = new Map<string, NetworkState>();

function networkOf(account: DemoAccount): NetworkState {
  let state = networkStates.get(account.id);
  if (!state) {
    state = seedNetwork(account);
    networkStates.set(account.id, state);
  }
  return state;
}

function tunnelStatus(t: Tunnel): string {
  const conns = t.connectors.flatMap((c) => c.conns);
  if (!conns.length) return t.connectedOnce ? 'down' : 'inactive';
  // cloudflared holds four edge connections; fewer, or reconnecting ones, mean degraded.
  return conns.length >= 4 && conns.every((c) => !c.is_pending_reconnect) ? 'healthy' : 'degraded';
}

function tunnelObject(account: DemoAccount, t: Tunnel): Record<string, unknown> {
  return {
    id: t.id,
    account_tag: account.id,
    name: t.name,
    created_at: t.createdAt,
    deleted_at: t.deletedAt,
    status: tunnelStatus(t),
    tun_type: 'cfd_tunnel',
    remote_config: true,
    config_src: 'cloudflare',
    conns_active_at: t.connsActiveAt,
    conns_inactive_at: t.connsInactiveAt,
    connections: t.connectors.flatMap((c) => c.conns),
    metadata: {},
  };
}

function tunnelOf(req: FakeRequest): Tunnel {
  const tunnel = networkOf(req.account).tunnels.get(req.params.tunnelId ?? '');
  if (!tunnel || tunnel.deletedAt) fail(404, 1003, 'Tunnel not found');
  return tunnel;
}

const configObject = (t: Tunnel) => ({
  tunnel_id: t.id,
  version: t.configVersion,
  config: t.config,
  source: 'cloudflare',
  created_at: t.configUpdatedAt,
});

function routeObject(state: NetworkState, r: PrivateRoute): Record<string, unknown> {
  return {
    id: r.id,
    network: r.network,
    comment: r.comment,
    tunnel_id: r.tunnelId,
    tunnel_name: state.tunnels.get(r.tunnelId)?.name ?? null,
    tun_type: 'cfd_tunnel',
    virtual_network_id: r.virtualNetworkId,
    virtual_network_name: state.virtualNetworks.find((v) => v.id === r.virtualNetworkId)?.name ?? null,
    created_at: r.createdAt,
    deleted_at: null,
  };
}

function registerTunnelRoutes(): void {
  const base = '/accounts/:accountId/cfd_tunnel';

  route('GET', base, (req) => {
    const includeDeleted = req.query.get('is_deleted') !== 'false';
    const name = req.query.get('name');
    const list = [...networkOf(req.account).tunnels.values()]
      .filter((t) => includeDeleted || !t.deletedAt)
      .filter((t) => !name || t.name === name)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return page(list.map((t) => tunnelObject(req.account, t)), req.query, 20);
  });

  route('POST', base, (req) => {
    const state = networkOf(req.account);
    const name = String(req.body?.name ?? '').trim();
    if (!name) fail(400, 1002, 'A tunnel name is required.');
    if ([...state.tunnels.values()].some((t) => !t.deletedAt && t.name === name)) fail(409, 1013, 'You already have a tunnel with this name');
    const now = nowIso();
    const tunnel: Tunnel = {
      id: newUuid(`tunnel:${name}`),
      name,
      createdAt: now,
      deletedAt: null,
      connectedOnce: false,
      connsActiveAt: null,
      connsInactiveAt: null,
      connectors: [],
      config: { ingress: [{ service: 'http_status:404' }], 'warp-routing': { enabled: false } },
      configVersion: 0,
      configUpdatedAt: now,
    };
    state.tunnels.set(tunnel.id, tunnel);
    return tunnelObject(req.account, tunnel);
  });

  route('GET', `${base}/:tunnelId`, (req) => tunnelObject(req.account, tunnelOf(req)));

  route('PATCH', `${base}/:tunnelId`, (req) => {
    const tunnel = tunnelOf(req);
    const name = String(req.body?.name ?? '').trim();
    if (!name) fail(400, 1002, 'A tunnel name is required.');
    if ([...networkOf(req.account).tunnels.values()].some((t) => t !== tunnel && !t.deletedAt && t.name === name)) {
      fail(409, 1013, 'You already have a tunnel with this name');
    }
    tunnel.name = name;
    return tunnelObject(req.account, tunnel);
  });

  route('DELETE', `${base}/:tunnelId`, (req) => {
    const state = networkOf(req.account);
    const tunnel = tunnelOf(req);
    if (tunnel.connectors.some((c) => c.conns.length)) {
      fail(400, 1022, 'Cannot delete tunnel because it has active connections. To see connections run `cloudflared tunnel info <tunnel name>`');
    }
    tunnel.deletedAt = nowIso();
    state.routes = state.routes.filter((r) => r.tunnelId !== tunnel.id);
    return tunnelObject(req.account, tunnel);
  });

  route('GET', `${base}/:tunnelId/token`, (req) => {
    const tunnel = tunnelOf(req);
    // Shaped like a connector token (base64 JSON) but carries no usable secret.
    const secret = Buffer.from(`demo-tunnel-secret-${hex(`tunnel-secret:${tunnel.id}`, 24)}`).toString('base64');
    return Buffer.from(JSON.stringify({ a: req.account.id, t: tunnel.id, s: secret })).toString('base64');
  });

  route('GET', `${base}/:tunnelId/connections`, (req) => tunnelOf(req).connectors);

  route('DELETE', `${base}/:tunnelId/connections`, (req) => {
    const tunnel = tunnelOf(req);
    const clientId = req.query.get('client_id');
    tunnel.connectors = clientId ? tunnel.connectors.filter((c) => c.id !== clientId) : [];
    if (!tunnel.connectors.length) tunnel.connsInactiveAt = nowIso();
    return null;
  });

  route('GET', `${base}/:tunnelId/configurations`, (req) => configObject(tunnelOf(req)));

  route('PUT', `${base}/:tunnelId/configurations`, (req) => {
    const tunnel = tunnelOf(req);
    const config = req.body?.config;
    if (!config || typeof config !== 'object') fail(400, 1056, 'Bad Configuration: a config object is required');
    const ingress = (config as Record<string, unknown>).ingress;
    if (Array.isArray(ingress) && ingress.length) {
      const last = ingress[ingress.length - 1] as Record<string, unknown>;
      if (last?.hostname || last?.path) fail(400, 1056, 'Bad Configuration: The last ingress rule must match all URLs (i.e. it should not have a hostname or path filter)');
      if (ingress.some((rule) => typeof (rule as Record<string, unknown>)?.service !== 'string')) fail(400, 1056, 'Bad Configuration: every ingress rule needs a service');
    }
    tunnel.config = config as Record<string, unknown>;
    tunnel.configVersion += 1;
    tunnel.configUpdatedAt = nowIso();
    return configObject(tunnel);
  });

  // ---- Private network routes and virtual networks ---------------------------------------

  const routes = '/accounts/:accountId/teamnet/routes';

  route('GET', routes, (req) => {
    const state = networkOf(req.account);
    const tunnelId = req.query.get('tunnel_id');
    const vnetId = req.query.get('virtual_network_id');
    const list = state.routes.filter((r) => (!tunnelId || r.tunnelId === tunnelId) && (!vnetId || r.virtualNetworkId === vnetId));
    return page(list.map((r) => routeObject(state, r)), req.query, 20);
  });

  const defaultVnet = (state: NetworkState, account: DemoAccount): VirtualNetwork => {
    let found = state.virtualNetworks.find((v) => v.isDefault);
    if (!found) {
      found = { id: uuid(`vnet:${account.key}:default`), name: 'default', comment: 'Default virtual network', isDefault: true, createdAt: nowIso() };
      state.virtualNetworks.push(found);
    }
    return found;
  };

  const resolveVnet = (state: NetworkState, account: DemoAccount, id: unknown): string => {
    if (id === undefined || id === null || id === '') return defaultVnet(state, account).id;
    if (!state.virtualNetworks.some((v) => v.id === id)) fail(404, 1034, 'Virtual network not found');
    return String(id);
  };

  route('POST', routes, (req) => {
    const state = networkOf(req.account);
    const tunnel = state.tunnels.get(String(req.body?.tunnel_id ?? ''));
    if (!tunnel || tunnel.deletedAt) fail(404, 1003, 'Tunnel not found');
    const network = String(req.body?.network ?? '').trim();
    const virtualNetworkId = resolveVnet(state, req.account, req.body?.virtual_network_id);
    if (state.routes.some((r) => r.network === network && r.virtualNetworkId === virtualNetworkId)) {
      fail(409, 1021, 'You already have a route defined for this exact IP subnet in this virtual network');
    }
    const created: PrivateRoute = {
      id: newUuid(`teamnet-route:${network}`),
      network,
      comment: String(req.body?.comment ?? ''),
      tunnelId: tunnel.id,
      virtualNetworkId,
      createdAt: nowIso(),
    };
    state.routes.push(created);
    return routeObject(state, created);
  });

  const privateRouteOf = (req: FakeRequest): PrivateRoute => {
    const found = networkOf(req.account).routes.find((r) => r.id === req.params.routeId);
    if (!found) fail(404, 1032, 'Route not found');
    return found;
  };

  route('GET', `${routes}/:routeId`, (req) => routeObject(networkOf(req.account), privateRouteOf(req)));

  route('PATCH', `${routes}/:routeId`, (req) => {
    const state = networkOf(req.account);
    const target = privateRouteOf(req);
    const network = typeof req.body?.network === 'string' ? req.body.network.trim() : target.network;
    const virtualNetworkId = req.body?.virtual_network_id !== undefined ? resolveVnet(state, req.account, req.body.virtual_network_id) : target.virtualNetworkId;
    if (state.routes.some((r) => r !== target && r.network === network && r.virtualNetworkId === virtualNetworkId)) {
      fail(409, 1021, 'You already have a route defined for this exact IP subnet in this virtual network');
    }
    target.network = network;
    target.virtualNetworkId = virtualNetworkId;
    if (typeof req.body?.comment === 'string') target.comment = req.body.comment;
    return routeObject(state, target);
  });

  route('DELETE', `${routes}/:routeId`, (req) => {
    const state = networkOf(req.account);
    const target = privateRouteOf(req);
    state.routes.splice(state.routes.indexOf(target), 1);
    return { ...routeObject(state, target), deleted_at: nowIso() };
  });

  const vnets = '/accounts/:accountId/teamnet/virtual_networks';
  const vnetObject = (v: VirtualNetwork) => ({
    id: v.id,
    name: v.name,
    comment: v.comment,
    is_default_network: v.isDefault,
    created_at: v.createdAt,
    deleted_at: null,
  });
  const vnetOf = (req: FakeRequest): VirtualNetwork =>
    networkOf(req.account).virtualNetworks.find((v) => v.id === req.params.vnetId) ?? fail(404, 1034, 'Virtual network not found');
  /** Checks a name / comment the way Cloudflare does; a name must be unique in the account. */
  const vnetFields = (state: NetworkState, body: any, current?: VirtualNetwork) => {
    const name = body?.name;
    if (name !== undefined || !current) {
      if (typeof name !== 'string' || !name.trim() || name.length > 256) fail(400, 1035, 'name is required (at most 256 characters)');
      if (state.virtualNetworks.some((v) => v !== current && v.name === name)) fail(409, 1036, 'A virtual network with this name already exists');
    }
    if (body?.comment !== undefined && (typeof body.comment !== 'string' || body.comment.length > 256)) fail(400, 1037, 'comment must be at most 256 characters');
    if (body?.is_default_network !== undefined && typeof body.is_default_network !== 'boolean') fail(400, 1038, 'is_default_network must be a boolean');
  };
  const makeDefault = (state: NetworkState, target: VirtualNetwork) => {
    for (const v of state.virtualNetworks) v.isDefault = v === target;
  };

  route('GET', vnets, (req) => {
    const name = req.query.get('name');
    const isDefault = req.query.get('is_default_network');
    const list = networkOf(req.account).virtualNetworks
      .filter((v) => (!name || v.name === name) && (isDefault === null || String(v.isDefault) === isDefault));
    return page(list.map(vnetObject), req.query, 20);
  });

  route('POST', vnets, (req) => {
    const state = networkOf(req.account);
    vnetFields(state, req.body);
    const created: VirtualNetwork = {
      id: newUuid('vnet'), name: req.body.name, comment: typeof req.body.comment === 'string' ? req.body.comment : '', isDefault: false, createdAt: nowIso(),
    };
    state.virtualNetworks.push(created);
    // The account's first network is its default.
    if (req.body.is_default_network === true || state.virtualNetworks.length === 1) makeDefault(state, created);
    return vnetObject(created);
  });

  route('GET', `${vnets}/:vnetId`, (req) => vnetObject(vnetOf(req)));

  route('PATCH', `${vnets}/:vnetId`, (req) => {
    const state = networkOf(req.account);
    const target = vnetOf(req);
    vnetFields(state, req.body, target);
    if (req.body?.is_default_network === false && target.isDefault) {
      fail(400, 1039, 'The default virtual network stays the default until another network is made the default');
    }
    if (typeof req.body?.name === 'string') target.name = req.body.name;
    if (typeof req.body?.comment === 'string') target.comment = req.body.comment;
    if (req.body?.is_default_network === true) makeDefault(state, target);
    return vnetObject(target);
  });

  route('DELETE', `${vnets}/:vnetId`, (req) => {
    const state = networkOf(req.account);
    const target = vnetOf(req);
    if (target.isDefault) fail(400, 1040, 'You cannot delete the default virtual network');
    const used = state.routes.filter((r) => r.virtualNetworkId === target.id).length;
    if (used) fail(400, 1041, `Virtual network is in use by ${used} route${used === 1 ? '' : 's'}; delete or move them first`);
    state.virtualNetworks.splice(state.virtualNetworks.indexOf(target), 1);
    return { ...vnetObject(target), deleted_at: nowIso() };
  });
}

// =======================================================================================
// Email Routing
// =======================================================================================

interface EmailRule {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  matchers: Array<Record<string, unknown>>;
  actions: Array<Record<string, unknown>>;
  /** `wrangler` for rules owned by a Worker's configuration. */
  source?: string;
}

interface EmailZoneState {
  enabled: boolean;
  status: string;
  supportSubaddress: boolean;
  created: string;
  modified: string;
  rules: EmailRule[];
  catchAll: { enabled: boolean; name: string; actions: Array<Record<string, unknown>> };
}

interface EmailAddress {
  id: string;
  email: string;
  created: string;
  modified: string;
  /** ISO time of verification; null while the owner has not clicked the link. */
  verified: string | null;
  /** Addresses added at runtime verify themselves at this time (nobody can click the email). */
  verifiesAt?: number;
}

const emailZones = new Map<string, EmailZoneState>();
const emailAddresses = new Map<string, EmailAddress[]>();

const literal = (address: string) => ({ type: 'literal', field: 'to', value: address });
const forward = (...to: string[]) => ({ type: 'forward', value: to });

function seedEmailZone(zone: DemoZone): EmailZoneState {
  const enabled = catalogFor({ key: zone.accountKey } as DemoAccount).emailRoutingZones.includes(zone.name);
  const state: EmailZoneState = {
    enabled,
    status: enabled ? 'ready' : 'unconfigured',
    supportSubaddress: zone.name === 'northwind.example',
    created: isoAgo(ms.days(enabled ? 240 : 30)),
    modified: isoAgo(ms.days(enabled ? 12 : 30)),
    rules: [],
    catchAll: { enabled: false, name: '', actions: [{ type: 'drop' }] },
  };
  const rule = (name: string, to: string, actions: Array<Record<string, unknown>>, extra: Partial<EmailRule> = {}): EmailRule => ({
    id: hex(`email-rule:${zone.name}:${to}`),
    name,
    enabled: true,
    priority: state.rules.length,
    matchers: [literal(to)],
    actions,
    ...extra,
  });
  if (zone.name === 'northwind.example') {
    state.rules.push(rule('Support desk', 'support@northwind.example', [forward('support-team@mailbox.example')]));
    state.rules.push(rule('Billing and invoices', 'billing@northwind.example', [forward('finance@mailbox.example')]));
    state.rules.push(rule('Order notifications (Worker)', 'orders@northwind.example', [{ type: 'worker', value: ['order-webhooks'] }]));
    state.rules.push(rule('Press alias (retired agency)', 'press@northwind.example', [forward('ops-inbox@mailbox.example')], { enabled: false }));
    state.rules.push(rule('Silence the old newsletter address', 'newsletter-replies@northwind.example', [{ type: 'drop' }]));
    state.rules.push(rule('Inbound report parser', 'reports@northwind.example', [{ type: 'worker', value: ['nightly-reports'] }], { source: 'wrangler' }));
    state.catchAll = { enabled: true, name: 'Everything else to the ops inbox', actions: [forward('ops-inbox@mailbox.example')] };
  } else if (zone.name === 'aurora-studio.example') {
    state.rules.push(rule('Hello', 'hello@aurora-studio.example', [forward('studio@mailbox.example')]));
    state.rules.push(rule('Bookings', 'bookings@aurora-studio.example', [forward('studio@mailbox.example')]));
    state.rules.push(rule('Contact form (Worker)', 'forms@aurora-studio.example', [{ type: 'worker', value: ['contact-form'] }]));
  }
  return state;
}

function emailZoneOf(zone: DemoZone): EmailZoneState {
  let state = emailZones.get(zone.id);
  if (!state) {
    state = seedEmailZone(zone);
    emailZones.set(zone.id, state);
  }
  return state;
}

function addressesOf(account: DemoAccount): EmailAddress[] {
  let list = emailAddresses.get(account.id);
  if (!list) {
    const seeds: Array<[email: string, daysAgo: number, verified: boolean]> =
      account.key === 'northwind'
        ? [
            ['ops-inbox@mailbox.example', 238, true],
            ['support-team@mailbox.example', 236, true],
            ['finance@mailbox.example', 190, true],
            ['jordan.private@post.example', 3, false],
          ]
        : account.key === 'aurora'
          ? [
              ['studio@mailbox.example', 300, true],
              ['lena@post.example', 40, true],
            ]
          : [];
    list = seeds.map(([email, daysAgo, verified]) => ({
      id: hex(`email-address:${account.key}:${email}`),
      email,
      created: isoAgo(ms.days(daysAgo)),
      modified: isoAgo(ms.days(daysAgo)),
      verified: verified ? isoAgo(ms.days(daysAgo) - ms.minutes(4)) : null,
    }));
    emailAddresses.set(account.id, list);
  }
  for (const address of list) {
    if (!address.verified && address.verifiesAt !== undefined && Date.now() >= address.verifiesAt) {
      address.verified = address.modified = nowIso();
      delete address.verifiesAt;
    }
  }
  return list;
}

const settingsObject = (zone: DemoZone, state: EmailZoneState) => ({
  id: hex(`email-routing:${zone.id}`),
  tag: hex(`email-routing:${zone.id}`),
  name: zone.name,
  enabled: state.enabled,
  created: state.created,
  modified: state.modified,
  skip_wizard: state.enabled,
  support_subaddress: state.supportSubaddress,
  status: state.status,
});

const ruleObject = (rule: EmailRule) => ({
  id: rule.id,
  tag: rule.id,
  name: rule.name,
  enabled: rule.enabled,
  priority: rule.priority,
  matchers: rule.matchers,
  actions: rule.actions,
  ...(rule.source ? { source: rule.source } : {}),
});

const catchAllObject = (zone: DemoZone, state: EmailZoneState) => ({
  id: hex(`email-catch-all:${zone.id}`),
  tag: hex(`email-catch-all:${zone.id}`),
  name: state.catchAll.name,
  enabled: state.catchAll.enabled,
  matchers: [{ type: 'all' }],
  actions: state.catchAll.actions,
});

/** The records Email Routing needs in a zone (same values the DNS fake seeds). */
function requiredRecords(zone: DemoZone): Array<{ type: string; name: string; content: string; priority?: number; ttl: number }> {
  return [
    { type: 'MX', name: zone.name, content: 'route1.mx.cloudflare.net', priority: 14, ttl: 1 },
    { type: 'MX', name: zone.name, content: 'route2.mx.cloudflare.net', priority: 32, ttl: 1 },
    { type: 'MX', name: zone.name, content: 'route3.mx.cloudflare.net', priority: 86, ttl: 1 },
    { type: 'TXT', name: zone.name, content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"', ttl: 1 },
    { type: 'TXT', name: `cf2024-1._domainkey.${zone.name}`, content: `"${fakeDkimKey(`routing:${zone.name}`)}"`, ttl: 1 },
  ];
}

const sameRecord = (record: FakeDnsRecord, wanted: { type: string; name: string; content: string }) =>
  record.type === wanted.type && record.name === wanted.name && record.content.replace(/^"|"$/g, '') === wanted.content.replace(/^"|"$/g, '');

/** Validates rule input the way the API does and returns the stored shape. */
function ruleInput(req: FakeRequest, state: EmailZoneState, existing?: EmailRule): EmailRule {
  const body = (req.body ?? {}) as Record<string, any>;
  const matchers = Array.isArray(body.matchers) ? (body.matchers as Array<Record<string, unknown>>) : [];
  const actions = Array.isArray(body.actions) ? (body.actions as Array<Record<string, unknown>>) : [];
  if (!matchers.length || !actions.length) fail(400, 2001, 'A rule needs at least one matcher and one action.');
  const verified = new Set(addressesOf(req.account).filter((a) => a.verified).map((a) => a.email));
  for (const action of actions) {
    if (action.type !== 'forward') continue;
    for (const destination of (Array.isArray(action.value) ? action.value : []) as string[]) {
      if (!verified.has(destination)) fail(400, 2020, `Destination address ${destination} is not verified. Add it as a destination address and confirm the verification email first.`);
    }
  }
  for (const matcher of matchers) {
    if (matcher.type !== 'literal') continue;
    const clash = state.rules.find((r) => r !== existing && r.matchers.some((m) => m.type === 'literal' && m.value === matcher.value));
    if (clash) fail(409, 2042, `A rule for ${String(matcher.value)} already exists.`);
  }
  return {
    id: existing?.id ?? newId('email-rule'),
    name: typeof body.name === 'string' ? body.name : (existing?.name ?? ''),
    enabled: typeof body.enabled === 'boolean' ? body.enabled : (existing?.enabled ?? true),
    priority: typeof body.priority === 'number' ? body.priority : (existing?.priority ?? state.rules.length),
    matchers,
    actions,
    ...(existing?.source ? { source: existing.source } : {}),
  };
}

function registerEmailRoutes(): void {
  const base = '/zones/:zoneId/email/routing';

  route('GET', base, (req) => settingsObject(req.zone, emailZoneOf(req.zone)));

  route('PATCH', base, (req) => {
    const state = emailZoneOf(req.zone);
    if (typeof req.body?.support_subaddress === 'boolean') state.supportSubaddress = req.body.support_subaddress;
    state.modified = nowIso();
    return settingsObject(req.zone, state);
  });

  // ---- Required DNS records: status, enable, disable, unlock --------------------------------

  route('GET', `${base}/dns`, (req) => {
    const live = dnsRecordsOf(req.zone);
    const record = requiredRecords(req.zone);
    const errors = record
      .filter((wanted) => !live.some((l) => sameRecord(l, wanted)))
      .map((missing) => ({ code: missing.type === 'MX' ? 'mx.missing' : missing.name.includes('_domainkey') ? 'dkim.missing' : 'spf.missing', missing }));
    return { record, errors };
  });

  route('POST', `${base}/dns`, (req) => {
    const state = emailZoneOf(req.zone);
    const live = dnsRecordsOf(req.zone);
    const now = nowIso();
    for (const wanted of requiredRecords(req.zone)) {
      if (live.some((l) => sameRecord(l, wanted))) continue;
      // An existing SPF record is left alone: the status page reports the mismatch instead.
      if (wanted.type === 'TXT' && wanted.content.includes('v=spf1') && live.some((l) => l.type === 'TXT' && l.name === wanted.name && l.content.includes('v=spf1'))) continue;
      live.push({
        id: newId('dns'),
        name: wanted.name,
        type: wanted.type,
        content: wanted.content,
        proxiable: false,
        proxied: false,
        ttl: wanted.ttl,
        ...(wanted.priority !== undefined ? { priority: wanted.priority } : {}),
        comment: wanted.name.includes('_domainkey') ? 'Email Routing DKIM' : 'Email Routing',
        tags: [],
        settings: {},
        meta: { auto_added: true, managed_by_apps: false, managed_by_argo_tunnel: false, email_routing: true, read_only: true },
        created_on: now,
        modified_on: now,
      });
    }
    state.enabled = true;
    state.status = 'ready';
    state.modified = now;
    return settingsObject(req.zone, state);
  });

  route('DELETE', `${base}/dns`, (req) => {
    const state = emailZoneOf(req.zone);
    const live = dnsRecordsOf(req.zone);
    // The routing MX records go away, and so does everything Email Routing added itself.
    for (const wanted of requiredRecords(req.zone).filter((r) => r.type === 'MX')) {
      const index = live.findIndex((l) => sameRecord(l, wanted));
      if (index >= 0) live.splice(index, 1);
    }
    for (let i = live.length - 1; i >= 0; i--) if (live[i]!.meta.email_routing) live.splice(i, 1);
    state.enabled = false;
    state.status = 'unconfigured';
    state.modified = nowIso();
    return settingsObject(req.zone, state);
  });

  route('PATCH', `${base}/dns`, (req) => {
    const state = emailZoneOf(req.zone);
    for (const record of dnsRecordsOf(req.zone)) if (record.meta.email_routing) record.meta.read_only = false;
    state.status = state.enabled ? 'unlocked' : state.status;
    state.modified = nowIso();
    return settingsObject(req.zone, state);
  });

  // ---- Rules and catch-all --------------------------------------------------------------------

  route('GET', `${base}/rules`, (req) => {
    const rules = [...emailZoneOf(req.zone).rules].sort((a, b) => a.priority - b.priority);
    return page(rules.map(ruleObject), req.query, 20);
  });

  route('POST', `${base}/rules`, (req) => {
    const state = emailZoneOf(req.zone);
    const created = ruleInput(req, state);
    state.rules.push(created);
    return ruleObject(created);
  });

  route('GET', `${base}/rules/catch_all`, (req) => catchAllObject(req.zone, emailZoneOf(req.zone)));

  route('PUT', `${base}/rules/catch_all`, (req) => {
    const state = emailZoneOf(req.zone);
    const actions = Array.isArray(req.body?.actions) ? (req.body.actions as Array<Record<string, unknown>>) : [];
    if (actions.length !== 1) fail(400, 2001, 'The catch-all rule takes exactly one action.');
    const verified = new Set(addressesOf(req.account).filter((a) => a.verified).map((a) => a.email));
    for (const destination of (actions[0]!.type === 'forward' && Array.isArray(actions[0]!.value) ? actions[0]!.value : []) as string[]) {
      if (!verified.has(destination)) fail(400, 2020, `Destination address ${destination} is not verified.`);
    }
    state.catchAll = {
      enabled: req.body?.enabled === true,
      name: typeof req.body?.name === 'string' ? req.body.name : state.catchAll.name,
      actions,
    };
    return catchAllObject(req.zone, state);
  });

  const emailRuleOf = (req: FakeRequest, state: EmailZoneState): EmailRule => {
    const found = state.rules.find((r) => r.id === req.params.ruleId);
    if (!found) fail(404, 2002, 'Rule not found');
    return found;
  };

  route('GET', `${base}/rules/:ruleId`, (req) => ruleObject(emailRuleOf(req, emailZoneOf(req.zone))));

  route('PUT', `${base}/rules/:ruleId`, (req) => {
    const state = emailZoneOf(req.zone);
    const existing = emailRuleOf(req, state);
    const updated = ruleInput(req, state, existing);
    state.rules[state.rules.indexOf(existing)] = updated;
    return ruleObject(updated);
  });

  route('DELETE', `${base}/rules/:ruleId`, (req) => {
    const state = emailZoneOf(req.zone);
    const existing = emailRuleOf(req, state);
    state.rules.splice(state.rules.indexOf(existing), 1);
    return ruleObject(existing);
  });

  // ---- Destination addresses (account level) ---------------------------------------------------

  const addresses = '/accounts/:accountId/email/routing/addresses';
  const addressObject = (a: EmailAddress) => ({ id: a.id, tag: a.id, email: a.email, verified: a.verified, created: a.created, modified: a.modified });

  route('GET', addresses, (req) => page(addressesOf(req.account).map(addressObject), req.query, 20));

  route('POST', addresses, (req) => {
    const list = addressesOf(req.account);
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, 2008, 'Invalid destination address.');
    if (list.some((a) => a.email === email)) fail(409, 2032, 'This destination address already exists.');
    const now = nowIso();
    // Nobody can click a verification link in the demo: the address verifies itself shortly.
    const created: EmailAddress = { id: newId('email-address'), email, created: now, modified: now, verified: null, verifiesAt: Date.now() + 20_000 };
    list.push(created);
    return addressObject(created);
  });

  route('GET', `${addresses}/:addressId`, (req) => {
    const found = addressesOf(req.account).find((a) => a.id === req.params.addressId);
    if (!found) fail(404, 2009, 'Destination address not found');
    return addressObject(found);
  });

  route('DELETE', `${addresses}/:addressId`, (req) => {
    const list = addressesOf(req.account);
    const found = list.find((a) => a.id === req.params.addressId);
    if (!found) fail(404, 2009, 'Destination address not found');
    list.splice(list.indexOf(found), 1);
    return addressObject(found);
  });
}

export function registerNetworkRoutes(): void {
  registerTunnelRoutes();
  registerEmailRoutes();
}
