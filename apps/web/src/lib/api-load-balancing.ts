/**
 * Load Balancing and Health Checks API client. Load balancers belong to a zone (/api/zones/:zoneId/load-balancing);
 * the pools and monitors they use belong to the account (/api/accounts/:accountId/load-balancing). Standalone health
 * checks belong to a zone (/api/zones/:zoneId/health-checks).
 */
import type {
  HealthCheck, HealthCheckInput, HealthCheckOverview, LbAccountOverview, LbHealthEvent, LbHealthEvents, LbMonitor, LbMonitorInput, LbOrigin,
  LbOriginHealth, LbPool, LbPoolHealth, LbPoolInput, LbPreviewResult, LbPreviewStart, LoadBalancer, LoadBalancerInput, LoadBalancingOverview,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type {
  HealthCheck, HealthCheckOverview, LbAccountOverview, LbHealthEvent, LbHealthEvents, LbMonitor, LbOrigin, LbOriginHealth, LbPool, LbPoolHealth,
  LbPreviewResult, LoadBalancer, LoadBalancingOverview,
};

const zoneBase = (zoneId: string) => endpoint('/zones', zoneId) + '/load-balancing';
const accountBase = (accountId: string) => endpoint('/accounts', accountId) + '/load-balancing';
const checksBase = (zoneId: string) => endpoint('/zones', zoneId) + '/health-checks';

export const lbKeys = {
  zone: (zoneId: string) => ['load-balancing', zoneId] as const,
  events: (zoneId: string) => ['load-balancing', zoneId, 'events'] as const,
  account: (accountId: string) => ['load-balancing-account', accountId] as const,
  checks: (zoneId: string) => ['health-checks', zoneId] as const,
};

export const lbApi = {
  zone: (zoneId: string, signal?: AbortSignal) => api<LoadBalancingOverview>(zoneBase(zoneId), { signal }),
  events: (zoneId: string, signal?: AbortSignal) => api<LbHealthEvents>(zoneBase(zoneId) + '/events', { signal }),
  createLb: (zoneId: string, input: LoadBalancerInput) =>
    api<{ loadBalancer: LoadBalancer }>(zoneBase(zoneId) + '/load-balancers', { method: 'POST', body: input }),
  updateLb: (zoneId: string, id: string, input: LoadBalancerInput) =>
    api<{ loadBalancer: LoadBalancer }>(endpoint(zoneBase(zoneId) + '/load-balancers', id), { method: 'PUT', body: input }),
  setLbEnabled: (zoneId: string, id: string, enabled: boolean) =>
    api<{ loadBalancer: LoadBalancer }>(endpoint(zoneBase(zoneId) + '/load-balancers', id), { method: 'PATCH', body: { enabled } }),
  removeLb: (zoneId: string, id: string) => api<void>(endpoint(zoneBase(zoneId) + '/load-balancers', id), { method: 'DELETE' }),

  account: (accountId: string, signal?: AbortSignal) => api<LbAccountOverview>(accountBase(accountId), { signal }),
  createPool: (accountId: string, input: LbPoolInput) => api<{ pool: LbPool }>(accountBase(accountId) + '/pools', { method: 'POST', body: input }),
  updatePool: (accountId: string, id: string, input: LbPoolInput) =>
    api<{ pool: LbPool }>(endpoint(accountBase(accountId) + '/pools', id), { method: 'PUT', body: input }),
  setPoolEnabled: (accountId: string, id: string, enabled: boolean) =>
    api<{ pool: LbPool }>(endpoint(accountBase(accountId) + '/pools', id), { method: 'PATCH', body: { enabled } }),
  removePool: (accountId: string, id: string) => api<void>(endpoint(accountBase(accountId) + '/pools', id), { method: 'DELETE' }),
  poolHealth: (accountId: string, id: string, signal?: AbortSignal) =>
    api<{ health: LbPoolHealth }>(endpoint(accountBase(accountId) + '/pools', id) + '/health', { signal }),
  createMonitor: (accountId: string, input: LbMonitorInput) =>
    api<{ monitor: LbMonitor }>(accountBase(accountId) + '/monitors', { method: 'POST', body: input }),
  updateMonitor: (accountId: string, id: string, input: LbMonitorInput) =>
    api<{ monitor: LbMonitor }>(endpoint(accountBase(accountId) + '/monitors', id), { method: 'PUT', body: input }),
  removeMonitor: (accountId: string, id: string) => api<void>(endpoint(accountBase(accountId) + '/monitors', id), { method: 'DELETE' }),
  previewMonitor: (accountId: string, id: string, input: LbMonitorInput) =>
    api<LbPreviewStart>(endpoint(accountBase(accountId) + '/monitors', id) + '/preview', { method: 'POST', body: input }),
  previewResult: (accountId: string, previewId: string, signal?: AbortSignal) =>
    api<LbPreviewResult>(endpoint(accountBase(accountId) + '/previews', previewId), { signal }),
};

export const checksApi = {
  list: (zoneId: string, signal?: AbortSignal) => api<HealthCheckOverview>(checksBase(zoneId), { signal }),
  create: (zoneId: string, input: HealthCheckInput) => api<{ check: HealthCheck }>(checksBase(zoneId), { method: 'POST', body: input }),
  update: (zoneId: string, id: string, input: HealthCheckInput) => api<{ check: HealthCheck }>(endpoint(checksBase(zoneId), id), { method: 'PUT', body: input }),
  setSuspended: (zoneId: string, id: string, suspended: boolean) =>
    api<{ check: HealthCheck }>(endpoint(checksBase(zoneId), id), { method: 'PATCH', body: { suspended } }),
  remove: (zoneId: string, id: string) => api<void>(endpoint(checksBase(zoneId), id), { method: 'DELETE' }),
  startPreview: (zoneId: string, input: HealthCheckInput) => api<{ check: HealthCheck }>(checksBase(zoneId) + '/preview', { method: 'POST', body: input }),
  preview: (zoneId: string, id: string) => api<{ check: HealthCheck }>(endpoint(checksBase(zoneId) + '/preview', id)),
  removePreview: (zoneId: string, id: string) => api<void>(endpoint(checksBase(zoneId) + '/preview', id), { method: 'DELETE' }),
};
