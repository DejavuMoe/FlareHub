import { z } from 'zod';
import { CidrText } from './validation';

// ---------------------------------------------------------------------------------------
// Cloudflare Tunnels (`/api/accounts/:accountId/tunnels`, `/virtual-networks`) and Email Routing
// (`/api/zones/:zoneId/email-routing`, destination addresses at `/api/accounts/:accountId/email-routing/addresses`).
// ---------------------------------------------------------------------------------------

/** No control characters (names end up in audit summaries and Cloudflare paths). */
const PRINTABLE_RE = /^[^\u0000-\u001f\u007f]*$/;

// ---- Tunnel requests ----------------------------------------------------------------------------

const seconds = z.number().int().min(0).max(86_400);
const OriginRequestInputSchema = z
  .object({
    noTLSVerify: z.boolean().optional(),
    httpHostHeader: z.string().trim().min(1).max(255).optional(),
    originServerName: z.string().trim().min(1).max(255).optional(),
    caPool: z.string().trim().min(1).max(1024).optional(),
    connectTimeout: seconds.optional(),
    tlsTimeout: seconds.optional(),
    tcpKeepAlive: seconds.optional(),
    keepAliveTimeout: seconds.optional(),
    keepAliveConnections: z.number().int().min(0).max(100_000).optional(),
    noHappyEyeballs: z.boolean().optional(),
    disableChunkedEncoding: z.boolean().optional(),
    http2Origin: z.boolean().optional(),
    matchSNItoHost: z.boolean().optional(),
    proxyType: z.string().trim().max(32).optional(),
    access: z
      .object({
        required: z.boolean().optional(),
        teamName: z.string().trim().min(1).max(255),
        audTag: z.array(z.string().trim().min(1).max(255)).min(1).max(50),
      })
      .passthrough()
      .optional(),
  })
  // Options FlareHub has no form field for (bastionMode, proxyAddress …) are carried through.
  .passthrough();

/** A public hostname: one ingress rule with a hostname. */
export const IngressRuleInputSchema = z
  .object({
    hostname: z.string().trim().toLowerCase().min(1).max(253),
    path: z.string().trim().max(1024).optional(),
    service: z.string().trim().min(1).max(2048),
    originRequest: OriginRequestInputSchema.optional(),
  })
  .passthrough();
export type TunnelHostnameRuleInput = z.input<typeof IngressRuleInputSchema>;

const VersionSchema = z.number().int().min(0).optional();
const DnsTargetSchema = z.object({ zoneId: z.string().trim().min(1).max(64) });

export const IngressAddSchema = z.object({
  version: VersionSchema,
  /** Position among the hostname rules (0 = first); default: last before the catch-all. */
  position: z.number().int().min(0).max(10_000).optional(),
  rule: IngressRuleInputSchema,
  /** Create / update the proxied CNAME `<hostname> → <tunnel>.cfargotunnel.com` in this zone. */
  dns: DnsTargetSchema.optional(),
});
export type IngressAddInput = z.input<typeof IngressAddSchema>;

export const IngressUpdateSchema = z.object({
  version: VersionSchema,
  rule: IngressRuleInputSchema,
  dns: DnsTargetSchema.optional(),
  /** When the hostname changes: remove the old hostname's tunnel CNAME from this zone. */
  previousDns: DnsTargetSchema.optional(),
});
export type IngressUpdateInput = z.input<typeof IngressUpdateSchema>;

export const IngressMoveSchema = z.object({ version: VersionSchema, to: z.number().int().min(0).max(10_000) });
export const CatchAllServiceSchema = z.object({ version: VersionSchema, service: z.string().trim().min(1).max(2048) });

const RouteCommentSchema = z.string().trim().max(100).regex(PRINTABLE_RE, 'Comment must not contain control characters');

export const TunnelRouteCreateSchema = z.object({
  network: CidrText,
  comment: RouteCommentSchema.optional(),
  virtualNetworkId: z.string().trim().uuid().optional(),
});
export type TunnelRouteCreateInput = z.input<typeof TunnelRouteCreateSchema>;

export const TunnelRouteUpdateSchema = z
  .object({ network: CidrText.optional(), comment: RouteCommentSchema.optional(), virtualNetworkId: z.string().trim().uuid().optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Nothing to update');
export type TunnelRouteUpdateInput = z.input<typeof TunnelRouteUpdateSchema>;

// ---- Tunnel answers -----------------------------------------------------------------------------

/** One edge connection of a connector. */
export interface TunnelConnection {
  id: string;
  coloName: string | null;
  clientId: string | null;
  clientVersion: string | null;
  originIp: string | null;
  openedAt: string | null;
  isPendingReconnect: boolean | null;
}

/** A tunnel: an explicit whitelist of Cloudflare's fields (no tunnel secret, token or credentials file). */
export interface Tunnel {
  id: string;
  name: string;
  status: string | null;
  tunType: string | null;
  remoteConfig: boolean | null;
  /** `cloudflare` (remotely managed) or `local` (config file on the origin). */
  configSrc: string | null;
  createdAt: string | null;
  deletedAt: string | null;
  connsActiveAt: string | null;
  connsInactiveAt: string | null;
  /** Distinct connectors (cloudflared replicas) behind the listed connections. */
  connectorCount: number;
  connections: TunnelConnection[];
}

/** One cloudflared replica (connector) and its edge connections. */
export interface TunnelConnector {
  id: string;
  version: string | null;
  arch: string | null;
  runAt: string | null;
  configVersion: number | null;
  features: string[];
  connections: TunnelConnection[];
}

export interface TunnelOriginAccess {
  required?: boolean;
  teamName: string;
  audTag: string[];
  [key: string]: unknown;
}

export interface TunnelOriginRequest {
  noTLSVerify?: boolean;
  httpHostHeader?: string;
  originServerName?: string;
  caPool?: string;
  connectTimeout?: number;
  tlsTimeout?: number;
  tcpKeepAlive?: number;
  keepAliveTimeout?: number;
  keepAliveConnections?: number;
  noHappyEyeballs?: boolean;
  disableChunkedEncoding?: boolean;
  http2Origin?: boolean;
  matchSNItoHost?: boolean;
  proxyType?: string;
  access?: TunnelOriginAccess;
  [key: string]: unknown;
}

export interface TunnelIngressRule {
  hostname?: string;
  path?: string;
  service: string;
  originRequest?: TunnelOriginRequest;
  [key: string]: unknown;
}

/** A tunnel's configuration as read back: URL credentials masked, secret-looking keys withheld. */
export interface TunnelConfig {
  tunnelId: string;
  version: number | null;
  source: string | null;
  createdAt: string | null;
  config: { ingress?: TunnelIngressRule[]; originRequest?: TunnelOriginRequest; [key: string]: unknown };
}

/** What happened to a public hostname's DNS record when its rule was written. */
export interface TunnelDnsRouteOutcome {
  hostname: string;
  zoneId: string;
  zoneName: string;
  status: 'created' | 'updated' | 'unchanged' | 'deleted' | 'skipped' | 'conflict' | 'error';
  recordId?: string | null;
  previousContent?: string | null;
  message?: string;
}

export type TunnelHostnameDnsStatus = 'routed' | 'unproxied' | 'elsewhere' | 'missing' | 'no_zone';

/** Live DNS state of one public hostname. */
export interface TunnelHostnameDns {
  hostname: string;
  zoneId: string | null;
  zoneName: string | null;
  status: TunnelHostnameDnsStatus;
  content: string | null;
}

export interface TunnelHostnameDnsView {
  /** `<tunnel-id>.cfargotunnel.com`. */
  target: string;
  routes: TunnelHostnameDns[];
}

export interface TunnelRoute {
  id: string;
  network: string;
  comment: string | null;
  tunnelId: string | null;
  tunnelName: string | null;
  tunType: string | null;
  virtualNetworkId: string | null;
  virtualNetworkName: string | null;
  createdAt: string | null;
  deletedAt: string | null;
}

export interface VirtualNetwork {
  id: string;
  name: string;
  comment: string | null;
  isDefault: boolean;
  createdAt: string | null;
  /** Private network routes in it; Cloudflare refuses to delete a network while any are left. */
  routeCount: number;
}

// ---- Email Routing requests ---------------------------------------------------------------------

const EmailMatcherSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('all') }),
  z.object({ type: z.literal('literal'), field: z.literal('to'), value: z.string().trim().email().max(320) }),
]);

const EmailActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('forward'), value: z.array(z.string().trim().email().max(320)).min(1).max(25) }),
  z.object({ type: z.literal('worker'), value: z.array(z.string().trim().min(1).max(255)).length(1) }),
  z.object({ type: z.literal('drop') }),
]);

export const EmailRuleInputSchema = z.object({
  name: z.string().trim().max(256).optional(),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(0).max(1_000_000).optional(),
  matchers: z.array(EmailMatcherSchema).min(1).max(20),
  actions: z.array(EmailActionSchema).min(1).max(20),
});
export type EmailRoutingRuleInput = z.input<typeof EmailRuleInputSchema>;
export type EmailRoutingMatcher = z.input<typeof EmailMatcherSchema>;
export type EmailRoutingAction = z.input<typeof EmailActionSchema>;

export const EmailRuleToggleSchema = z.object({ enabled: z.boolean() });

export const EmailSettingsUpdateSchema = z
  .object({ supportSubaddress: z.boolean().optional() })
  .refine((v) => v.supportSubaddress !== undefined, 'Nothing to update');
export type EmailSettingsUpdateInput = z.input<typeof EmailSettingsUpdateSchema>;

const DestinationEmail = z.string().trim().email().max(90);

export const CatchAllInputSchema = z.object({
  enabled: z.boolean(),
  name: z.string().trim().max(256).optional(),
  action: z.discriminatedUnion('type', [
    z.object({ type: z.literal('drop') }),
    z.object({ type: z.literal('forward'), value: z.array(DestinationEmail).length(1) }),
    z.object({ type: z.literal('worker'), value: z.array(z.string().trim().min(1).max(90)).length(1) }),
  ]),
});
export type EmailCatchAllInput = z.input<typeof CatchAllInputSchema>;

export const EmailAddressCreateSchema = z.object({ email: DestinationEmail });

// ---- Email Routing answers ----------------------------------------------------------------------

export interface EmailRoutingSettings {
  id: string | null;
  name: string | null;
  enabled: boolean | null;
  status: string | null;
  skipWizard: boolean | null;
  supportSubaddress: boolean | null;
  created: string | null;
  modified: string | null;
}

export interface EmailRoutingRuleAction {
  type: string | null;
  value: string[];
}

export interface EmailRoutingRule {
  id: string;
  name: string | null;
  enabled: boolean | null;
  priority: number | null;
  /** `api` (dashboard / API) or `wrangler` (owned by a Worker's wrangler config). */
  source: string | null;
  matchers: Array<{ type: string | null; field: string | null; value: string | null }>;
  actions: EmailRoutingRuleAction[];
}

export interface EmailRouting {
  settings: EmailRoutingSettings;
  rules: EmailRoutingRule[];
}

export type EmailRoutingDnsState = 'ok' | 'mismatch' | 'missing';

/** A record Email Routing needs, compared with the zone's live records. */
export interface EmailRoutingDnsRecord {
  type: string;
  name: string;
  content: string;
  priority: number | null;
  ttl: number | null;
  state: EmailRoutingDnsState;
  current: Array<{ id: string; content: string; priority: number | null }>;
}

export interface EmailRoutingDns {
  records: EmailRoutingDnsRecord[];
  /** MX records at those names that Email Routing does not use. */
  extra: Array<{ id: string; type: string; name: string; content: string; priority: number | null }>;
  errors: Array<{ code: string | null; message: string | null }>;
}

export interface EmailRoutingCatchAll {
  id: string | null;
  name: string | null;
  enabled: boolean | null;
  source: string | null;
  actions: EmailRoutingRuleAction[];
}

export interface EmailRoutingAddress {
  id: string;
  email: string;
  verified: string | null;
  created: string | null;
  modified: string | null;
}
