/**
 * Network API client: Cloudflare Tunnels (account level) and Email Routing (zone level, destination
 * addresses at account level). Server routes: apps/server/src/routes/network.ts.
 */
import type {
  ComputeWorker, CreateVirtualNetworkInput, EmailCatchAllInput, EmailRouting, EmailRoutingAddress, EmailRoutingCatchAll, EmailRoutingDns,
  EmailRoutingRule, EmailRoutingRuleInput, EmailRoutingSettings, EmailSettingsUpdateInput, IngressAddInput, IngressUpdateInput, Tunnel,
  TunnelConfig, TunnelConnector, TunnelDnsRouteOutcome, TunnelHostnameDnsView, TunnelIngressRule, TunnelRoute, TunnelRouteCreateInput,
  TunnelRouteUpdateInput, UpdateVirtualNetworkInput, VirtualNetwork,
} from '@flarehub/shared';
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

export type {
  EmailRouting, Tunnel, TunnelConfig, TunnelConnection, TunnelConnector, TunnelRoute, VirtualNetwork,
  EmailRoutingAction as EmailAction, EmailRoutingAddress as EmailAddress, EmailRoutingDns as EmailDns,
  EmailRoutingDnsRecord as EmailDnsRecord, EmailRoutingDnsState as EmailDnsState, EmailRoutingMatcher as EmailMatcher,
  EmailRoutingRule as EmailRule, EmailRoutingRuleAction as EmailRuleAction, EmailRoutingRuleInput as EmailRuleInput,
  EmailRoutingSettings as EmailSettings, EmailRoutingCatchAll as CatchAllRule, TunnelDnsRouteOutcome as DnsRouteOutcome,
  TunnelHostnameDns as HostnameDns, TunnelHostnameDnsStatus as HostnameDnsStatus, TunnelHostnameRuleInput as HostnameRuleInput,
  TunnelIngressRule as IngressRule, TunnelOriginAccess as OriginAccess, TunnelOriginRequest as OriginRequest,
} from '@flarehub/shared';

/** A Worker script a "send to Worker" email action can name. */
export type WorkerScriptRef = Pick<ComputeWorker, 'id' | 'handlers'>;
/** What the catch-all form sends: one destination, exactly as `EmailCatchAllInput` takes it. */
export type CatchAllAction = { type: 'drop' } | { type: 'forward'; value: [string] } | { type: 'worker'; value: [string] };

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
    api<TunnelHostnameDnsView>(tun(accountId, tunnelId, '/hostname-dns'), { signal }),
  addHostname: (accountId: string, tunnelId: string, body: IngressAddInput) =>
    api<{ config: TunnelConfig; dns: TunnelDnsRouteOutcome | null }>(tun(accountId, tunnelId, '/ingress'), { method: 'POST', body }),
  updateHostname: (accountId: string, tunnelId: string, index: number, body: IngressUpdateInput) =>
    api<{ config: TunnelConfig; dns: TunnelDnsRouteOutcome[] }>(tun(accountId, tunnelId, `/ingress/${index}`), { method: 'PUT', body }),
  deleteHostname: (accountId: string, tunnelId: string, index: number, params: { version?: number; dnsZoneId?: string }) =>
    api<{ config: TunnelConfig; removed: TunnelIngressRule | null; dns: TunnelDnsRouteOutcome | null }>(
      tun(accountId, tunnelId, `/ingress/${index}`) + qs(params), { method: 'DELETE' }),
  moveHostname: (accountId: string, tunnelId: string, index: number, to: number, version?: number) =>
    api<{ config: TunnelConfig }>(tun(accountId, tunnelId, `/ingress/${index}/move`), { method: 'POST', body: { to, version } }),
  setCatchAll: (accountId: string, tunnelId: string, service: string, version?: number) =>
    api<{ config: TunnelConfig }>(tun(accountId, tunnelId, '/ingress/catch-all'), { method: 'PUT', body: { service, version } }),

  // Private networks
  routes: (accountId: string, tunnelId: string, signal?: AbortSignal) =>
    api<{ routes: TunnelRoute[] }>(tun(accountId, tunnelId, '/routes'), { signal }),
  createRoute: (accountId: string, tunnelId: string, body: TunnelRouteCreateInput) =>
    api<{ route: TunnelRoute }>(tun(accountId, tunnelId, '/routes'), { method: 'POST', body }),
  updateRoute: (accountId: string, tunnelId: string, routeId: string, body: TunnelRouteUpdateInput) =>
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
  emailDns: (zoneId: string, signal?: AbortSignal) => api<EmailRoutingDns>(mail(zoneId, '/dns'), { signal }),
  enableEmail: (zoneId: string) => api<{ settings: EmailRoutingSettings }>(mail(zoneId, '/enable'), { method: 'POST' }),
  disableEmail: (zoneId: string) => api<{ settings: EmailRoutingSettings }>(mail(zoneId, '/disable'), { method: 'POST' }),
  repairEmailDns: (zoneId: string) => api<{ settings: EmailRoutingSettings }>(mail(zoneId, '/dns'), { method: 'POST' }),
  unlockEmailDns: (zoneId: string) => api<{ settings: EmailRoutingSettings }>(mail(zoneId, '/dns/unlock'), { method: 'POST' }),
  updateEmailSettings: (zoneId: string, body: EmailSettingsUpdateInput) =>
    api<{ settings: EmailRoutingSettings }>(mail(zoneId, '/settings'), { method: 'PATCH', body }),
  catchAll: (zoneId: string, signal?: AbortSignal) => api<{ rule: EmailRoutingCatchAll }>(mail(zoneId, '/catch-all'), { signal }),
  updateCatchAll: (zoneId: string, body: EmailCatchAllInput) =>
    api<{ rule: EmailRoutingCatchAll }>(mail(zoneId, '/catch-all'), { method: 'PUT', body }),
  createEmailRule: (zoneId: string, input: EmailRoutingRuleInput) =>
    api<{ rule: EmailRoutingRule }>(mail(zoneId, '/rules'), { method: 'POST', body: input }),
  updateEmailRule: (zoneId: string, ruleId: string, input: EmailRoutingRuleInput) =>
    api<{ rule: EmailRoutingRule }>(endpoint(mail(zoneId, '/rules'), ruleId), { method: 'PUT', body: input }),
  toggleEmailRule: (zoneId: string, ruleId: string, enabled: boolean) =>
    api<{ rule: EmailRoutingRule }>(endpoint(mail(zoneId, '/rules'), ruleId), { method: 'PATCH', body: { enabled } }),
  deleteEmailRule: (zoneId: string, ruleId: string) =>
    api<{ id: string; deleted: true }>(endpoint(mail(zoneId, '/rules'), ruleId), { method: 'DELETE' }),

  // Destination addresses (account)
  emailAddresses: (accountId: string, signal?: AbortSignal) =>
    api<{ addresses: EmailRoutingAddress[] }>(acct(accountId, '/email-routing/addresses'), { signal }),
  createEmailAddress: (accountId: string, email: string) =>
    api<{ address: EmailRoutingAddress }>(acct(accountId, '/email-routing/addresses'), { method: 'POST', body: { email } }),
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
