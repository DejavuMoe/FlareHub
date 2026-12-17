import { z } from 'zod';
import type { ProductUnavailable } from './hyperdrive';
import { FORMATS, keyed } from './validation';

/**
 * Spectrum applications (`/zones/{zone_id}/spectrum/apps`): Cloudflare's proxy for TCP and UDP services (SSH, game
 * servers, mail …). An app listens on a port or a range of ports at the edge under a DNS name of the zone and
 * forwards to IP addresses, or to a hostname (which may be a load balancer), at the origin.
 */

export const SPECTRUM_TRANSPORTS = ['tcp', 'udp'] as const;
export type SpectrumTransport = (typeof SPECTRUM_TRANSPORTS)[number];

/** `direct` passes bytes through; `http`/`https` run the HTTP features of the zone in front of the origin. */
export const SPECTRUM_TRAFFIC_TYPES = ['direct', 'http', 'https'] as const;
export type SpectrumTrafficType = (typeof SPECTRUM_TRAFFIC_TYPES)[number];

export const SPECTRUM_TLS_MODES = ['off', 'flexible', 'full', 'strict'] as const;
export type SpectrumTls = (typeof SPECTRUM_TLS_MODES)[number];

/** `v1`/`v2` for TCP, `simple` for UDP. */
export const SPECTRUM_PROXY_PROTOCOLS = ['off', 'v1', 'v2', 'simple'] as const;
export type SpectrumProxyProtocol = (typeof SPECTRUM_PROXY_PROTOCOLS)[number];

export const SPECTRUM_EDGE_CONNECTIVITY = ['all', 'ipv4', 'ipv6'] as const;
export type SpectrumEdgeConnectivity = (typeof SPECTRUM_EDGE_CONNECTIVITY)[number];

export const SPECTRUM_ORIGIN_KINDS = ['direct', 'dns'] as const;
export type SpectrumOriginKind = (typeof SPECTRUM_ORIGIN_KINDS)[number];

/** Origin DNS record types: `''` resolves both A and AAAA. */
export const SPECTRUM_ORIGIN_DNS_TYPES = ['', 'A', 'AAAA'] as const;

/** A port (`22`) or an inclusive range (`25565-25575`). */
export function parsePortRange(value: string): { from: number; to: number } | null {
  const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(value.trim());
  if (!match) return null;
  const from = Number(match[1]);
  const to = match[2] === undefined ? from : Number(match[2]);
  if (from < 1 || to > 65535 || (match[2] !== undefined && to <= from)) return null;
  return { from, to };
}

const portCount = (value: string) => {
  const range = parsePortRange(value);
  return range ? range.to - range.from + 1 : 0;
};

const Ports = z.string().trim().max(11)
  .refine((value) => parsePortRange(value) !== null, { message: 'Enter a port such as 22 or a range such as 25565-25575', ...keyed('portRange') });

const IP = z.union([z.ipv4(), z.ipv6()]);
const Hostname = z.string().trim().toLowerCase().max(253)
  .refine((value) => FORMATS.hostname.test(value), { message: 'Enter a hostname such as ssh.example.com', ...keyed('hostname') });

const Unique = <T extends z.ZodType<string>>(item: T) => z.array(item).transform((items) => [...new Set(items)]);

export const SpectrumAppSchema = z.object({
  /** The name visitors connect to; Cloudflare adds the DNS record. */
  dnsName: Hostname,
  transport: z.enum(SPECTRUM_TRANSPORTS),
  edgePorts: Ports,
  trafficType: z.enum(SPECTRUM_TRAFFIC_TYPES).default('direct'),
  originKind: z.enum(SPECTRUM_ORIGIN_KINDS),
  /** `originKind: 'direct'`: one or more addresses, balanced between. */
  originAddresses: Unique(IP).default([]),
  /** `originKind: 'dns'`: a hostname, or a load balancer's hostname. */
  originName: z.string().trim().toLowerCase().max(253).default(''),
  originDnsType: z.enum(SPECTRUM_ORIGIN_DNS_TYPES).default(''),
  /** The same width as `edgePorts` when that is a range. */
  originPorts: Ports,
  edgeConnectivity: z.enum(SPECTRUM_EDGE_CONNECTIVITY).default('all'),
  tls: z.enum(SPECTRUM_TLS_MODES).default('off'),
  proxyProtocol: z.enum(SPECTRUM_PROXY_PROTOCOLS).default('off'),
  ipFirewall: z.boolean().default(false),
  argoSmartRouting: z.boolean().default(false),
}).strict().superRefine((app, ctx) => {
  const issue = (path: string, message: string, key: Parameters<typeof keyed>[0]) => ctx.addIssue({ code: 'custom', path: [path], message, ...keyed(key) });
  if (app.originKind === 'direct' && !app.originAddresses.length) issue('originAddresses', 'Add at least one origin address', 'required');
  if (app.originKind === 'dns' && !FORMATS.hostname.test(app.originName)) issue('originName', 'Enter the origin hostname', 'hostname');
  const edge = portCount(app.edgePorts);
  const origin = portCount(app.originPorts);
  // One origin port takes the whole edge range; an origin range maps port by port, so it needs the same width.
  if (edge && origin > 1 && origin !== edge) issue('originPorts', 'An origin range must be as wide as the edge range', 'rangeSize');
  if (app.transport === 'udp') {
    if (app.trafficType !== 'direct') issue('trafficType', 'HTTP traffic runs over TCP', 'wrongTransport');
    if (app.tls !== 'off') issue('tls', 'TLS termination is for TCP', 'wrongTransport');
    if (app.ipFirewall) issue('ipFirewall', 'The IP firewall is for TCP', 'wrongTransport');
    if (app.proxyProtocol === 'v1' || app.proxyProtocol === 'v2') issue('proxyProtocol', 'PROXY protocol v1 and v2 are for TCP; UDP uses simple', 'wrongTransport');
  } else if (app.proxyProtocol === 'simple') {
    issue('proxyProtocol', 'Simple proxy protocol is for UDP', 'wrongTransport');
  }
});
export type SpectrumAppInput = z.input<typeof SpectrumAppSchema>;

// ---------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------

export type SpectrumOrigin =
  | { kind: 'direct'; addresses: string[]; ports: string | null }
  | { kind: 'dns'; name: string; dnsType: string; ports: string | null }
  | { kind: 'worker'; name: string | null }
  | { kind: 'unknown' };

export type SpectrumEdgeIps =
  | { type: 'dynamic'; connectivity: SpectrumEdgeConnectivity }
  | { type: 'static'; ips: string[] };

export interface SpectrumApp {
  id: string;
  /** As Cloudflare names it: `tcp/22`, `udp/27015-27020`. */
  protocol: string;
  transport: SpectrumTransport | null;
  edgePorts: string;
  dnsName: string;
  dnsType: 'CNAME' | 'ADDRESS';
  trafficType: SpectrumTrafficType | 'worker';
  origin: SpectrumOrigin;
  edgeIps: SpectrumEdgeIps;
  tls: SpectrumTls;
  proxyProtocol: SpectrumProxyProtocol;
  ipFirewall: boolean;
  argoSmartRouting: boolean;
  createdOn: string | null;
  modifiedOn: string | null;
}

/** A well-known protocol the zone's plan offers, as a starting point for a new app. */
export interface SpectrumProtocolPreset {
  name: string;
  description: string;
  transport: SpectrumTransport;
  ports: number[];
}

export type SpectrumOverview = { available: true; apps: SpectrumApp[]; presets: SpectrumProtocolPreset[] } | ProductUnavailable;
