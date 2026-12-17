import type { SpectrumApp, SpectrumAppInput, SpectrumEdgeIps, SpectrumOrigin, SpectrumOverview, SpectrumProtocolPreset } from '@flarehub/shared';
import {
  SPECTRUM_EDGE_CONNECTIVITY, SPECTRUM_PROXY_PROTOCOLS, SPECTRUM_TLS_MODES, SPECTRUM_TRAFFIC_TYPES, SPECTRUM_TRANSPORTS, SpectrumAppSchema,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { auditedWrite } from './dev-platform';
import type { Actor, ZoneContext } from './zone-context';

/**
 * Spectrum applications (`/zones/{zone_id}/spectrum/apps`). The form speaks in parts (transport, edge ports, origin
 * addresses or hostname, origin ports) that are put together into Cloudflare's `protocol` (`tcp/22`) and origin
 * fields (`origin_direct: ["tcp://192.0.2.10:22"]`, or `origin_dns` + `origin_port`) here. A zone Cloudflare does not
 * entitle to Spectrum is answered with `available: false` and Cloudflare's reason.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
function oneOf<T extends string>(values: readonly T[], value: unknown, fallback: T): T {
  return (values as readonly unknown[]).includes(value) ? (value as T) : fallback;
}

const notEntitled = (err: unknown) => err instanceof CloudflareApiError && (err.status === 403 || err.status === 402);

/** `tcp://192.0.2.10:22`, `udp://[2001:db8::1]:27015-27020`. */
const ORIGIN_URI = /^(?:tcp|udp):\/\/(\[[^\]]+\]|[^:/]+):(\d+(?:-\d+)?)$/i;

function parseOrigin(r: Raw): SpectrumOrigin {
  if (r.traffic_type === 'worker' || str(r.origin_worker_id)) return { kind: 'worker', name: str(r.origin_worker_name) };
  const direct = strings(r.origin_direct);
  if (direct.length) {
    const parsed = direct.map((uri) => ORIGIN_URI.exec(uri.trim()));
    return {
      kind: 'direct',
      addresses: parsed.map((match, index) => (match ? match[1]!.replace(/^\[|\]$/g, '') : direct[index]!)),
      ports: parsed[0]?.[2] ?? null,
    };
  }
  const dns = r.origin_dns && typeof r.origin_dns === 'object' ? (r.origin_dns as Raw) : null;
  if (dns && str(dns.name)) {
    const port = r.origin_port;
    return { kind: 'dns', name: str(dns.name)!, dnsType: typeof dns.type === 'string' ? dns.type : '', ports: typeof port === 'number' || typeof port === 'string' ? String(port) : null };
  }
  return { kind: 'unknown' };
}

function parseEdgeIps(value: unknown): SpectrumEdgeIps {
  const edge = value && typeof value === 'object' ? (value as Raw) : {};
  if (edge.type === 'static') return { type: 'static', ips: strings(edge.ips) };
  return { type: 'dynamic', connectivity: oneOf(SPECTRUM_EDGE_CONNECTIVITY, edge.connectivity, 'all') };
}

export function serializeApp(raw: unknown): SpectrumApp | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = str(r.id);
  const protocol = str(r.protocol);
  if (!id || !protocol) return null;
  const [transport, ports] = protocol.split('/');
  const dns = r.dns && typeof r.dns === 'object' ? (r.dns as Raw) : {};
  return {
    id,
    protocol,
    transport: oneOf([...SPECTRUM_TRANSPORTS, ''] as const, transport?.toLowerCase(), '') || null,
    edgePorts: ports ?? '',
    dnsName: str(dns.name) ?? '',
    dnsType: dns.type === 'ADDRESS' ? 'ADDRESS' : 'CNAME',
    trafficType: r.traffic_type === 'worker' ? 'worker' : oneOf(SPECTRUM_TRAFFIC_TYPES, r.traffic_type, 'direct'),
    origin: parseOrigin(r),
    edgeIps: parseEdgeIps(r.edge_ips),
    tls: oneOf(SPECTRUM_TLS_MODES, r.tls, 'off'),
    proxyProtocol: oneOf(SPECTRUM_PROXY_PROTOCOLS, r.proxy_protocol, 'off'),
    ipFirewall: r.ip_firewall === true,
    argoSmartRouting: r.argo_smart_routing === true,
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
  };
}

function serializePreset(raw: unknown): SpectrumProtocolPreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const name = str(r.name);
  const transport = String(r.transport ?? '').toLowerCase();
  if (!name || (transport !== 'tcp' && transport !== 'udp')) return null;
  const ports = Array.isArray(r.ports) ? r.ports.filter((port): port is number => Number.isInteger(port) && port >= 1 && port <= 65535) : [];
  return { name, description: str(r.description) ?? name, transport, ports };
}

const appsPath = (ctx: ZoneContext, suffix = '') => `/zones/${ctx.zone.cfZoneId}/spectrum/apps${suffix}`;
const appPath = (ctx: ZoneContext, appId: string) => appsPath(ctx, `/${encodeURIComponent(appId)}`);
const audit = (ctx: ZoneContext, actor: Actor, action: string, summary: string) =>
  ({ actor, action: `spectrum.app.${action}`, targetScope: `zone:${ctx.zone.cfZoneId}`, summary, secret: ctx.auth.secret });

export async function getSpectrumOverview(ctx: ZoneContext): Promise<SpectrumOverview> {
  let items: unknown[];
  try {
    items = await cfFetchAll<unknown>(ctx.auth, appsPath(ctx), { priority: ctx.priority, perPage: 100, maxPages: 10, query: { order: 'dns', direction: 'asc' } });
  } catch (err) {
    if (notEntitled(err)) return { available: false, message: sanitizeUpstreamMessage(err, [ctx.auth.secret]) };
    throw err;
  }
  const presets = await cfFetch<unknown[]>(ctx.auth, `/zones/${ctx.zone.cfZoneId}/spectrum/protocols`, { priority: ctx.priority })
    .then((res) => (Array.isArray(res.result) ? res.result : []).map(serializePreset).filter((preset): preset is SpectrumProtocolPreset => preset !== null))
    .catch(() => []);
  return { available: true, apps: items.map(serializeApp).filter((app): app is SpectrumApp => app !== null), presets };
}

async function readApp(ctx: ZoneContext, appId: string): Promise<Raw> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, appPath(ctx, appId), { priority: ctx.priority });
    if (res.result && typeof res.result === 'object') return res.result as Raw;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Spectrum application not found');
    throw err;
  }
  throw new ApiError(404, 'Spectrum application not found');
}

type AppInput = ReturnType<typeof SpectrumAppSchema.parse>;

const hostPart = (address: string) => (address.includes(':') ? `[${address}]` : address);

/** Cloudflare's body for an app; `keep` holds the fields of the current app FlareHub does not edit. */
function appBody(app: AppInput, keep: Raw = {}) {
  const originPort = /^\d+$/.test(app.originPorts) ? Number(app.originPorts) : app.originPorts;
  const staticEdge = keep.edge_ips && typeof keep.edge_ips === 'object' && (keep.edge_ips as Raw).type === 'static';
  return {
    ...(Array.isArray(keep.edge_alpn_protocols) ? { edge_alpn_protocols: keep.edge_alpn_protocols } : {}),
    ...(typeof keep.virtual_network_id === 'string' ? { virtual_network_id: keep.virtual_network_id } : {}),
    protocol: `${app.transport}/${app.edgePorts}`,
    // Static (BYOIP) edge addresses go with an ADDRESS record; both stay as they are.
    dns: { type: staticEdge ? 'ADDRESS' : 'CNAME', name: app.dnsName },
    edge_ips: staticEdge ? keep.edge_ips : { type: 'dynamic', connectivity: app.edgeConnectivity },
    traffic_type: app.trafficType,
    tls: app.tls,
    proxy_protocol: app.proxyProtocol,
    ip_firewall: app.ipFirewall,
    argo_smart_routing: app.argoSmartRouting,
    ...(app.originKind === 'direct'
      ? { origin_direct: app.originAddresses.map((address) => `${app.transport}://${hostPart(address)}:${app.originPorts}`) }
      : { origin_dns: { name: app.originName, type: app.originDnsType }, origin_port: originPort }),
  };
}

const describe = (app: AppInput) => `${app.dnsName} ${app.transport}/${app.edgePorts} → ${app.originKind === 'direct'
  ? app.originAddresses.join(', ') : app.originName}:${app.originPorts}`;

export async function createSpectrumApp(ctx: ZoneContext, actor: Actor, input: SpectrumAppInput): Promise<SpectrumApp> {
  const app = SpectrumAppSchema.parse(input);
  return auditedWrite(audit(ctx, actor, 'create', `Created Spectrum application ${describe(app)}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, appsPath(ctx), { priority: ctx.priority, method: 'POST', body: appBody(app) });
    const created = serializeApp(res.result);
    if (!created) throw new ApiError(502, 'Cloudflare did not return the new application');
    return created;
  });
}

export async function updateSpectrumApp(ctx: ZoneContext, actor: Actor, appId: string, input: SpectrumAppInput): Promise<SpectrumApp> {
  const app = SpectrumAppSchema.parse(input);
  const raw = await readApp(ctx, appId);
  const current = serializeApp(raw);
  return auditedWrite(audit(ctx, actor, 'update', `Updated Spectrum application ${current?.dnsName ?? appId}: ${describe(app)}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, appPath(ctx, appId), { priority: ctx.priority, method: 'PUT', body: appBody(app, raw) });
    const updated = serializeApp(res.result);
    if (!updated) throw new ApiError(502, 'Cloudflare did not return the application');
    return updated;
  });
}

export async function deleteSpectrumApp(ctx: ZoneContext, actor: Actor, appId: string): Promise<void> {
  const current = serializeApp(await readApp(ctx, appId));
  await auditedWrite(audit(ctx, actor, 'delete', `Deleted Spectrum application ${current ? `${current.dnsName} ${current.protocol}` : appId}`), () =>
    cfFetch(ctx.auth, appPath(ctx, appId), { priority: ctx.priority, method: 'DELETE' }));
}
