import type { DemoPlan, DemoZone } from './data';
import { fail, notFound, page, route, type FakeRequest } from './router';
import { clone, daysAgo, hex, newId, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Spectrum applications (`/zones/{zone_id}/spectrum/apps`). Northwind's apex has an SSH app with direct origins and a
// Minecraft port range behind an origin hostname. As on Cloudflare, Pro zones may proxy SSH and Minecraft, Business
// adds RDP, and only Enterprise takes any TCP/UDP port and ranges. Aurora Studio is not entitled and free zones lack
// Spectrum: every call is refused with a 403 there. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

type Raw = Record<string, any>;

const store = new Map<string, Raw[]>();

const PROTOCOLS: Array<{ name: string; description: string; transport: string; ports: number[]; plan: DemoPlan }> = [
  { name: 'ssh', description: 'SSH', transport: 'tcp', ports: [22], plan: 'pro' },
  { name: 'minecraft', description: 'Minecraft', transport: 'tcp', ports: [25565], plan: 'pro' },
  { name: 'rdp', description: 'Remote Desktop', transport: 'tcp', ports: [3389], plan: 'business' },
];
const RANK: Record<DemoPlan, number> = { free: 0, pro: 1, business: 2, enterprise: 3 };
const offered = (zone: DemoZone) => PROTOCOLS.filter((protocol) => RANK[zone.plan] >= RANK[protocol.plan]);

function entitled(req: FakeRequest): DemoZone {
  if (req.account.key === 'aurora') fail(403, 11001, 'Spectrum is not enabled for this account. Contact your account team to add it.');
  if (req.zone.plan === 'free') fail(403, 11002, 'Spectrum is not available on the Free plan.');
  return req.zone;
}

function app(zone: DemoZone, key: string, fields: Raw): Raw {
  return {
    id: hex(`spectrum:${zone.id}:${key}`, 32), traffic_type: 'direct', tls: 'off', proxy_protocol: 'off', ip_firewall: false, argo_smart_routing: false,
    edge_ips: { type: 'dynamic', connectivity: 'all' }, created_on: daysAgo(200), modified_on: daysAgo(12), ...fields,
  };
}

function appsOf(zone: DemoZone): Raw[] {
  let apps = store.get(zone.id);
  if (!apps) {
    apps = [];
    if (zone.name === 'northwind.example') {
      apps.push(
        app(zone, 'ssh', {
          protocol: 'tcp/22', dns: { type: 'CNAME', name: 'ssh.northwind.example' }, origin_direct: ['tcp://192.0.2.10:22', 'tcp://192.0.2.11:22'], ip_firewall: true,
        }),
        app(zone, 'minecraft', {
          protocol: 'tcp/25565-25575', dns: { type: 'CNAME', name: 'play.northwind.example' }, origin_dns: { name: 'mc-origin.northwind.example', type: '' },
          origin_port: '25565-25575', argo_smart_routing: true, edge_ips: { type: 'dynamic', connectivity: 'ipv4' }, created_on: daysAgo(90), modified_on: daysAgo(2),
        }),
      );
    }
    store.set(zone.id, apps);
  }
  return apps;
}

const PROTOCOL = /^(tcp|udp)\/(\d{1,5})(?:-(\d{1,5}))?$/;
const ORIGIN = /^(tcp|udp):\/\/(\[[0-9a-f:]+\]|\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})(?:-(\d{1,5}))?$/i;
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

function width(from: string, to: string | undefined): number {
  const low = Number(from);
  const high = to === undefined ? low : Number(to);
  if (low < 1 || high > 65535 || high < low) fail(400, 11010, 'Ports must be between 1 and 65535, ranges low-high');
  return high - low + 1;
}

/** Checks an app body the way Cloudflare does; returns the fields to store. */
function validated(zone: DemoZone, body: unknown, id: string | null): Raw {
  const input = (body && typeof body === 'object' ? body : {}) as Raw;
  const protocol = typeof input.protocol === 'string' ? PROTOCOL.exec(input.protocol) : null;
  if (!protocol) fail(400, 11003, 'protocol must look like tcp/22 or tcp/1000-2000');
  const [, transport, low, high] = protocol;
  const edgeWidth = width(low!, high);
  const name = String(input.dns?.name ?? '').toLowerCase();
  if (!HOSTNAME.test(name) || !(name === zone.name || name.endsWith(`.${zone.name}`))) fail(400, 11004, `dns.name must be a hostname in ${zone.name}`);
  if (input.dns?.type !== 'CNAME' && input.dns?.type !== 'ADDRESS') fail(400, 11005, 'dns.type must be CNAME or ADDRESS');
  if (zone.plan !== 'enterprise') {
    if (transport === 'udp' || high !== undefined) fail(403, 11006, 'UDP applications and port ranges require an Enterprise plan');
    const plain = offered(zone).find((item) => item.transport === transport && item.ports.includes(Number(low)));
    if (!plain) fail(403, 11007, `Port ${low} is not available on the ${zone.plan} plan; ${offered(zone).map((item) => `${item.description} (${item.ports[0]})`).join(', ')} only`);
  }
  const trafficType = input.traffic_type ?? 'direct';
  if (!['direct', 'http', 'https'].includes(trafficType)) fail(400, 11008, 'traffic_type must be direct, http or https');
  if (trafficType !== 'direct' && transport !== 'tcp') fail(400, 11009, 'HTTP applications must use TCP');
  const direct: unknown[] = Array.isArray(input.origin_direct) ? input.origin_direct : [];
  const dns = input.origin_dns && typeof input.origin_dns === 'object' ? input.origin_dns : null;
  if (Boolean(direct.length) === Boolean(dns)) fail(400, 11011, 'Set exactly one of origin_direct and origin_dns');
  for (const uri of direct) {
    const match = typeof uri === 'string' ? ORIGIN.exec(uri) : null;
    if (!match) fail(400, 11012, `Invalid origin ${String(uri)}: expected tcp://192.0.2.1:22`);
    if (match[1]!.toLowerCase() !== transport) fail(400, 11013, 'Origin and edge must use the same transport');
    const originWidth = width(match[3]!, match[4]);
    if (originWidth !== 1 && originWidth !== edgeWidth) fail(400, 11014, 'The origin port range must have as many ports as the edge range');
  }
  if (dns) {
    if (!HOSTNAME.test(String(dns.name ?? ''))) fail(400, 11015, 'origin_dns.name must be a hostname');
    const port = input.origin_port;
    const portMatch = typeof port === 'number' ? [String(port), String(port)] : typeof port === 'string' ? /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(port)?.slice(1) : null;
    if (!portMatch) fail(400, 11016, 'origin_port is required with origin_dns');
    const originWidth = width(portMatch[0]!, portMatch[1]);
    if (originWidth !== 1 && originWidth !== edgeWidth) fail(400, 11014, 'The origin port range must have as many ports as the edge range');
  } else if (input.origin_port !== undefined) fail(400, 11017, 'origin_port is only used with origin_dns');
  if (input.ip_firewall === true && transport !== 'tcp') fail(400, 11018, 'ip_firewall is only available for TCP applications');
  if (input.argo_smart_routing === true && trafficType !== 'direct') fail(400, 11019, 'Argo Smart Routing needs traffic_type direct');
  if (input.tls && input.tls !== 'off' && transport !== 'tcp') fail(400, 11020, 'TLS termination is only available for TCP applications');
  if (input.proxy_protocol === 'simple' && transport !== 'udp') fail(400, 11021, 'Simple proxy protocol is only available for UDP applications');
  if ((input.proxy_protocol === 'v1' || input.proxy_protocol === 'v2') && transport !== 'tcp') fail(400, 11021, 'PROXY protocol v1/v2 is only available for TCP applications');
  const clash = appsOf(zone).find((other) => other.id !== id && other.dns.name === name && String(other.protocol).split('/')[0] === transport
    && overlaps(String(other.protocol).split('/')[1]!, `${low}-${high ?? low}`));
  if (clash) fail(400, 11022, `${name} already listens on ${clash.protocol}`);
  const fields: Raw = { ...input, dns: { ...input.dns, name }, traffic_type: trafficType };
  if (direct.length) {
    delete fields.origin_dns;
    delete fields.origin_port;
  } else delete fields.origin_direct;
  for (const key of ['id', 'created_on', 'modified_on']) delete fields[key];
  return fields;
}

function overlaps(a: string, b: string): boolean {
  const range = (value: string) => value.split('-').map(Number);
  const [a1, a2 = a1] = range(a);
  const [b1, b2 = b1] = range(b);
  return a1! <= b2! && b1! <= a2!;
}

export function registerSpectrumRoutes(): void {
  route('GET', '/zones/:zoneId/spectrum/apps', (req) => {
    const zone = entitled(req);
    const order = req.query.get('order') ?? 'dns';
    const direction = req.query.get('direction') === 'desc' ? -1 : 1;
    const key = (item: Raw) => String(order === 'dns' ? item.dns.name : order === 'app_id' ? item.id : item[order] ?? '');
    const sorted = [...appsOf(zone)].sort((a, b) => direction * key(a).localeCompare(key(b)));
    return page(clone(sorted), req.query, 20);
  });
  route('POST', '/zones/:zoneId/spectrum/apps', (req) => {
    const zone = entitled(req);
    const created = { id: newId('spectrum-app'), ...validated(zone, req.body, null), created_on: nowIso(), modified_on: nowIso() };
    appsOf(zone).push(created);
    return clone(created);
  });
  const find = (req: FakeRequest) => appsOf(entitled(req)).find((item) => item.id === req.params.appId) ?? notFound('Application');
  route('GET', '/zones/:zoneId/spectrum/apps/:appId', (req) => clone(find(req)));
  route('PUT', '/zones/:zoneId/spectrum/apps/:appId', (req) => {
    const current = find(req);
    const fields = validated(req.zone, req.body, current.id);
    for (const key of Object.keys(current)) if (!['id', 'created_on'].includes(key)) delete current[key];
    Object.assign(current, fields, { modified_on: nowIso() });
    return clone(current);
  });
  route('DELETE', '/zones/:zoneId/spectrum/apps/:appId', (req) => {
    const current = find(req);
    const list = appsOf(req.zone);
    list.splice(list.indexOf(current), 1);
    return { id: current.id };
  });
  route('GET', '/zones/:zoneId/spectrum/protocols', (req) => {
    const zone = entitled(req);
    return page(offered(zone).map(({ plan: _plan, ...protocol }) => protocol), req.query, 50);
  });
}
