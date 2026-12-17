/**
 * Network API client: Cloudflare Tunnels (account level) and Email Routing (zone level, destination
 * addresses at account level). Server routes: apps/server/src/routes/network.ts.
 */
import type { CreateVirtualNetworkInput, UpdateVirtualNetworkInput } from '@flarehub/shared';
import { api, endpoint } from './api';

const acct = (accountId: string, suffix = '') => endpoint('/accounts', accountId) + suffix;
const tun = (accountId: string, tunnelId: string, suffix = '') => endpoint(acct(accountId, '/tunnels'), tunnelId) + suffix;
const mail = (zoneId: string, suffix = '') => endpoint('/zones', zoneId) + '/email-routing' + suffix;

function qs(params: Record<string, string | number | boolean | undefined | null>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? '?' + text : '';
}

// ---------------------------------------------------------------------------------------
// Tunnels
// ---------------------------------------------------------------------------------------

export type TunnelStatus = 'healthy' | 'degraded' | 'down' | 'inactive';

export interface TunnelConnection {
  id: string;
  coloName: string | null;
  clientId: string | null;
  clientVersion: string | null;
  originIp: string | null;
  openedAt: string | null;
  isPendingReconnect: boolean | null;
}

export interface Tunnel {
  id: string;
  name: string;
  status: string | null;
  tunType: string | null;
  remoteConfig: boolean | null;
  configSrc: string | null;
  createdAt: string | null;
  deletedAt: string | null;
  connsActiveAt: string | null;
  connsInactiveAt: string | null;
  connectorCount: number;
  connections: TunnelConnection[];
}

export interface TunnelConnector {
  id: string;
  version: string | null;
  arch: string | null;
  runAt: string | null;
  configVersion: number | null;
  features: string[];
  connections: TunnelConnection[];
}

export interface OriginAccess {
  required?: boolean;
  teamName: string;
  audTag: string[];
  [key: string]: unknown;
}

export interface OriginRequest {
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
  access?: OriginAccess;
  [key: string]: unknown;
}

export interface IngressRule {
  hostname?: string;
  path?: string;
  service: string;
  originRequest?: OriginRequest;
  [key: string]: unknown;
}

export interface TunnelConfig {
  tunnelId: string;
  version: number | null;
  source: string | null;
  createdAt: string | null;
  config: { ingress?: IngressRule[]; originRequest?: OriginRequest; [key: string]: unknown };
}

export interface DnsRouteOutcome {
  hostname: string;
  zoneId: string;
  zoneName: string;
  status: 'created' | 'updated' | 'unchanged' | 'deleted' | 'skipped' | 'conflict' | 'error';
  recordId?: string | null;
  previousContent?: string | null;
  message?: string;
}

export type HostnameDnsStatus = 'routed' | 'unproxied' | 'elsewhere' | 'missing' | 'no_zone';
export interface HostnameDns {
  hostname: string;
  zoneId: string | null;
  zoneName: string | null;
  status: HostnameDnsStatus;
  content: string | null;
}

export interface HostnameRuleInput {
  hostname: string;
  path?: string;
  service: string;
  originRequest?: OriginRequest;
  [key: string]: unknown;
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

export interface WorkerScriptRef {
  id: string;
  handlers: string[];
}

// ---------------------------------------------------------------------------------------
// Email Routing
// ---------------------------------------------------------------------------------------

export interface EmailSettings {
  id: string | null;
  name: string | null;
  enabled: boolean | null;
  status: string | null;
  skipWizard: boolean | null;
  supportSubaddress: boolean | null;
  created: string | null;
  modified: string | null;
}

export interface EmailRuleAction {
  type: string | null;
  value: string[];
}

export interface EmailRule {
  id: string;
  name: string | null;
  enabled: boolean | null;
  priority: number | null;
  source: string | null;
  matchers: Array<{ type: string | null; field: string | null; value: string | null }>;
  actions: EmailRuleAction[];
}

export interface EmailRouting {
  settings: EmailSettings;
  rules: EmailRule[];
}

export type EmailMatcher = { type: 'all' } | { type: 'literal'; field: 'to'; value: string };
export type EmailAction = { type: 'forward'; value: string[] } | { type: 'worker'; value: [string] } | { type: 'drop' };

export interface EmailRuleInput {
  name?: string;
  enabled?: boolean;
  priority?: number;
  matchers: EmailMatcher[];
  actions: EmailAction[];
}

export type EmailDnsState = 'ok' | 'mismatch' | 'missing';
export interface EmailDnsRecord {
  type: string;
  name: string;
  content: string;
  priority: number | null;
  ttl: number | null;
  state: EmailDnsState;
  current: Array<{ id: string; content: string; priority: number | null }>;
}
export interface EmailDns {
  records: EmailDnsRecord[];
  extra: Array<{ id: string; type: string; name: string; content: string; priority: number | null }>;
  errors: Array<{ code: string | null; message: string | null }>;
}

export interface CatchAllRule {
  id: string | null;
  name: string | null;
  enabled: boolean | null;
  source: string | null;
  actions: EmailRuleAction[];
}

export type CatchAllAction = { type: 'drop' } | { type: 'forward'; value: [string] } | { type: 'worker'; value: [string] };

export interface EmailAddress {
  id: string;
  email: string;
  verified: string | null;
  created: string | null;
  modified: string | null;
}

// ---------------------------------------------------------------------------------------
// Query keys + client
// ---------------------------------------------------------------------------------------

export const netKeys = {
  account: (accountId: string) => ['network', accountId] as const,
  tunnels: (accountId: string, deleted: boolean) => ['network', accountId, 'tunnels', { deleted }] as const,
  tunnel: (accountId: string, tunnelId: string) => ['network', accountId, 'tunnel', tunnelId] as const,
  config: (accountId: string, tunnelId: string) => ['network', accountId, 'tunnel', tunnelId, 'config'] as const,
  hostnameDns: (accountId: string, tunnelId: string) => ['network', accountId, 'tunnel', tunnelId, 'hostname-dns'] as const,
  connectors: (accountId: string, tunnelId: string) => ['network', accountId, 'tunnel', tunnelId, 'connectors'] as const,
  routes: (accountId: string, tunnelId: string) => ['network', accountId, 'tunnel', tunnelId, 'routes'] as const,
  virtualNetworks: (accountId: string) => ['network', accountId, 'virtual-networks'] as const,
  virtualNetworkRoutes: (accountId: string, vnetId: string) => ['network', accountId, 'virtual-networks', vnetId, 'routes'] as const,
  workers: (accountId: string) => ['network', accountId, 'workers'] as const,
  addresses: (accountId: string) => ['network', accountId, 'email-addresses'] as const,
  email: (zoneId: string) => ['network', 'email', zoneId] as const,
  emailDns: (zoneId: string) => ['network', 'email', zoneId, 'dns'] as const,
  catchAll: (zoneId: string) => ['network', 'email', zoneId, 'catch-all'] as const,
};

export const netApi = {
  // Tunnels
  tunnels: (accountId: string, deleted: boolean, signal?: AbortSignal) =>
    api<{ tunnels: Tunnel[] }>(acct(accountId, '/tunnels') + qs({ deleted: deleted || undefined }), { signal }),
  tunnel: (accountId: string, tunnelId: string, signal?: AbortSignal) =>
    api<{ tunnel: Tunnel }>(tun(accountId, tunnelId), { signal }),
  createTunnel: (accountId: string, name: string) =>
    api<{ tunnel: Tunnel }>(acct(accountId, '/tunnels'), { method: 'POST', body: { name } }),
  renameTunnel: (accountId: string, tunnelId: string, name: string) =>
    api<{ tunnel: Tunnel }>(tun(accountId, tunnelId), { method: 'PATCH', body: { name } }),
  deleteTunnel: (accountId: string, tunnelId: string, cleanup: boolean) =>
    api<{ id: string; deleted: true; cleanedUp: boolean }>(tun(accountId, tunnelId) + qs({ cleanup: cleanup || undefined }), { method: 'DELETE' }),
  /** The connector token. A secret: keep it in component state only, never in the query cache. */
  tunnelToken: (accountId: string, tunnelId: string) =>
    api<{ token: string }>(tun(accountId, tunnelId, '/token'), { method: 'POST' }),
  connectors: (accountId: string, tunnelId: string, signal?: AbortSignal) =>
    api<{ connectors: TunnelConnector[] }>(tun(accountId, tunnelId, '/connectors'), { signal }),
  cleanupConnections: (accountId: string, tunnelId: string, clientId?: string) =>
    api<{ tunnelId: string; clientId: string | null; cleaned: true }>(tun(accountId, tunnelId, '/connections') + qs({ clientId }), { method: 'DELETE' }),

  // Public hostnames
  tunnelConfig: (accountId: string, tunnelId: string, signal?: AbortSignal) =>
    api<TunnelConfig>(tun(accountId, tunnelId, '/config'), { signal }),
  hostnameDns: (accountId: string, tunnelId: string, signal?: AbortSignal) =>
    api<{ target: string; routes: HostnameDns[] }>(tun(accountId, tunnelId, '/hostname-dns'), { signal }),
  addHostname: (accountId: string, tunnelId: string, body: { version?: number; position?: number; rule: HostnameRuleInput; dns?: { zoneId: string } }) =>
    api<{ config: TunnelConfig; dns: DnsRouteOutcome | null }>(tun(accountId, tunnelId, '/ingress'), { method: 'POST', body }),
  updateHostname: (accountId: string, tunnelId: string, index: number,
    body: { version?: number; rule: HostnameRuleInput; dns?: { zoneId: string }; previousDns?: { zoneId: string } }) =>
    api<{ config: TunnelConfig; dns: DnsRouteOutcome[] }>(tun(accountId, tunnelId, `/ingress/${index}`), { method: 'PUT', body }),
  deleteHostname: (accountId: string, tunnelId: string, index: number, params: { version?: number; dnsZoneId?: string }) =>
    api<{ config: TunnelConfig; removed: IngressRule | null; dns: DnsRouteOutcome | null }>(
      tun(accountId, tunnelId, `/ingress/${index}`) + qs(params), { method: 'DELETE' }),
  moveHostname: (accountId: string, tunnelId: string, index: number, to: number, version?: number) =>
    api<{ config: TunnelConfig }>(tun(accountId, tunnelId, `/ingress/${index}/move`), { method: 'POST', body: { to, version } }),
  setCatchAll: (accountId: string, tunnelId: string, service: string, version?: number) =>
    api<{ config: TunnelConfig }>(tun(accountId, tunnelId, '/ingress/catch-all'), { method: 'PUT', body: { service, version } }),

  // Private networks
  routes: (accountId: string, tunnelId: string, signal?: AbortSignal) =>
    api<{ routes: TunnelRoute[] }>(tun(accountId, tunnelId, '/routes'), { signal }),
  createRoute: (accountId: string, tunnelId: string, body: { network: string; comment?: string; virtualNetworkId?: string }) =>
    api<{ route: TunnelRoute }>(tun(accountId, tunnelId, '/routes'), { method: 'POST', body }),
  updateRoute: (accountId: string, tunnelId: string, routeId: string, body: { network?: string; comment?: string; virtualNetworkId?: string }) =>
    api<{ route: TunnelRoute }>(endpoint(tun(accountId, tunnelId, '/routes'), routeId), { method: 'PATCH', body }),
  deleteRoute: (accountId: string, tunnelId: string, routeId: string) =>
    api<{ id: string; deleted: true }>(endpoint(tun(accountId, tunnelId, '/routes'), routeId), { method: 'DELETE' }),
  virtualNetworks: (accountId: string, signal?: AbortSignal) =>
    api<{ virtualNetworks: VirtualNetwork[] }>(acct(accountId, '/virtual-networks'), { signal }),
  createVirtualNetwork: (accountId: string, body: CreateVirtualNetworkInput) =>
    api<{ virtualNetwork: VirtualNetwork }>(acct(accountId, '/virtual-networks'), { method: 'POST', body }),
  updateVirtualNetwork: (accountId: string, vnetId: string, body: UpdateVirtualNetworkInput) =>
    api<{ virtualNetwork: VirtualNetwork }>(endpoint(acct(accountId, '/virtual-networks'), vnetId), { method: 'PATCH', body }),
  /** 409 `vnet_in_use` (with `routes`) while routes still use it, `vnet_default` for the default network. */
  deleteVirtualNetwork: (accountId: string, vnetId: string) =>
    api<{ id: string; deleted: true }>(endpoint(acct(accountId, '/virtual-networks'), vnetId), { method: 'DELETE' }),
  virtualNetworkRoutes: (accountId: string, vnetId: string, signal?: AbortSignal) =>
    api<{ virtualNetwork: VirtualNetwork; routes: TunnelRoute[] }>(endpoint(acct(accountId, '/virtual-networks'), vnetId) + '/routes', { signal }),
  /** Worker scripts of the account (for "send to Worker" email actions). */
  workers: (accountId: string, signal?: AbortSignal) =>
    api<{ scripts: WorkerScriptRef[] }>(acct(accountId, '/workers'), { signal }),

  // Email Routing (zone)
  emailRouting: (zoneId: string, signal?: AbortSignal) => api<EmailRouting>(mail(zoneId), { signal }),
  emailDns: (zoneId: string, signal?: AbortSignal) => api<EmailDns>(mail(zoneId, '/dns'), { signal }),
  enableEmail: (zoneId: string) => api<{ settings: EmailSettings }>(mail(zoneId, '/enable'), { method: 'POST' }),
  disableEmail: (zoneId: string) => api<{ settings: EmailSettings }>(mail(zoneId, '/disable'), { method: 'POST' }),
  repairEmailDns: (zoneId: string) => api<{ settings: EmailSettings }>(mail(zoneId, '/dns'), { method: 'POST' }),
  unlockEmailDns: (zoneId: string) => api<{ settings: EmailSettings }>(mail(zoneId, '/dns/unlock'), { method: 'POST' }),
  updateEmailSettings: (zoneId: string, body: { supportSubaddress: boolean }) =>
    api<{ settings: EmailSettings }>(mail(zoneId, '/settings'), { method: 'PATCH', body }),
  catchAll: (zoneId: string, signal?: AbortSignal) => api<{ rule: CatchAllRule }>(mail(zoneId, '/catch-all'), { signal }),
  updateCatchAll: (zoneId: string, body: { enabled: boolean; action: CatchAllAction }) =>
    api<{ rule: CatchAllRule }>(mail(zoneId, '/catch-all'), { method: 'PUT', body }),
  createEmailRule: (zoneId: string, input: EmailRuleInput) =>
    api<{ rule: EmailRule }>(mail(zoneId, '/rules'), { method: 'POST', body: input }),
  updateEmailRule: (zoneId: string, ruleId: string, input: EmailRuleInput) =>
    api<{ rule: EmailRule }>(endpoint(mail(zoneId, '/rules'), ruleId), { method: 'PUT', body: input }),
  toggleEmailRule: (zoneId: string, ruleId: string, enabled: boolean) =>
    api<{ rule: EmailRule }>(endpoint(mail(zoneId, '/rules'), ruleId), { method: 'PATCH', body: { enabled } }),
  deleteEmailRule: (zoneId: string, ruleId: string) =>
    api<{ id: string; deleted: true }>(endpoint(mail(zoneId, '/rules'), ruleId), { method: 'DELETE' }),

  // Destination addresses (account)
  emailAddresses: (accountId: string, signal?: AbortSignal) =>
    api<{ addresses: EmailAddress[] }>(acct(accountId, '/email-routing/addresses'), { signal }),
  createEmailAddress: (accountId: string, email: string) =>
    api<{ address: EmailAddress }>(acct(accountId, '/email-routing/addresses'), { method: 'POST', body: { email } }),
  deleteEmailAddress: (accountId: string, addressId: string) =>
    api<{ id: string; deleted: true }>(endpoint(acct(accountId, '/email-routing/addresses'), addressId), { method: 'DELETE' }),
};

/** Marker the server puts in place of `user:password@` in tunnel service URLs. */
export const URL_CREDENTIALS_REDACTED = '[REDACTED]';

/** `<tunnel-id>.cfargotunnel.com`, the CNAME target of every public hostname. */
export function tunnelTarget(tunnelId: string) {
  return `${tunnelId.toLowerCase()}.cfargotunnel.com`;
}

/** Tunnel configured by a local config.yml (its ingress cannot be edited through the API). */
export function isLocallyManaged(tunnel: Pick<Tunnel, 'configSrc' | 'remoteConfig'>) {
  return tunnel.configSrc === 'local' || (tunnel.configSrc == null && tunnel.remoteConfig === false);
}
