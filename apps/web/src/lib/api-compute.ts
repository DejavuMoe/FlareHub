/**
 * Workers & Pages (compute) API client — `/api/accounts/:accountId/{workers,pages}` and
 * `/api/zones/:zoneId/workers/routes`. Secret values are write-only: the server never returns them.
 */
import type {
  CfPageInfo, ComputeWorker, CreatePagesProjectInput, CreateWorkerInput, PagesDeploymentConfig, PagesDeploymentItem, PagesDomain,
  PagesEnvironment, PagesEnvVarInput, PagesEnvVarItem, PagesLogs, PagesProjectDetail, PagesProjectItem, PagesProjectPatchInput, PagesSource,
  PagesStage, SafeBinding, ScriptModule, UsageModel, WorkerContent, WorkerContentInput, WorkerDeploymentView, WorkerDomain, WorkerDomainInput,
  WorkerRouteInput, WorkerSchedule, WorkerSecretInput, WorkerSettingsDetail, WorkerSettingsPatchInput, WorkerSubdomainInput, WorkerVarInput,
  WorkerVersion, WorkerVersionPage, ZoneWorkerRoute,
} from '@flarehub/shared';
import { api, queryClient } from './api';

export type {
  CfPageInfo as PageInfo, ComputeWorker, PagesDeploymentConfig, PagesDeploymentItem, PagesDomain, PagesEnvVarItem, PagesLogs, PagesProjectDetail,
  PagesProjectItem, PagesProjectPatchInput as PagesProjectPatch, PagesSource, PagesStage, SafeBinding, ScriptModule, UsageModel, WorkerContent,
  WorkerDeploymentView as WorkerDeployment, WorkerDomain, WorkerSchedule, WorkerSettingsDetail, WorkerSettingsPatchInput as WorkerSettingsPatch,
  WorkerVersion, ZoneWorkerRoute,
};

const enc = encodeURIComponent;
const account = (accountId: string, suffix: string) => `/accounts/${enc(accountId)}${suffix}`;
const worker = (accountId: string, name: string, suffix = '') => account(accountId, `/workers/${enc(name)}${suffix}`);
const project = (accountId: string, name: string, suffix = '') => account(accountId, `/pages/${enc(name)}${suffix}`);

function qs(params: Record<string, string | number | boolean | undefined | null>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? '?' + text : '';
}

// ---------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------

export type PagesEnv = PagesEnvironment;

/** Cloudflare's Pages project list allows at most 10 projects per page. */
export const PAGES_PAGE_SIZE = 10;
export const PAGES_DEPLOYMENTS_PAGE_SIZE = 10;
export const PAGES_DOMAINS_PAGE_SIZE = 25;
export const WORKER_VERSIONS_PAGE_SIZE = 10;

// ---------------------------------------------------------------------------------------
// Query keys
// ---------------------------------------------------------------------------------------

export const computeKeys = {
  workers: (accountId: string) => ['compute', accountId, 'workers'] as const,
  workersSubdomain: (accountId: string) => ['compute', accountId, 'workers-subdomain'] as const,
  worker: (accountId: string, name: string, ...rest: unknown[]) => ['compute', accountId, 'worker', name, ...rest] as const,
  zoneRoutes: (zoneId: string) => ['compute', 'zone', zoneId, 'routes'] as const,
  pages: (accountId: string, ...rest: unknown[]) => ['compute', accountId, 'pages', ...rest] as const,
  project: (accountId: string, name: string, ...rest: unknown[]) => ['compute', accountId, 'project', name, ...rest] as const,
};

export function invalidateWorker(accountId: string, name: string, ...rest: unknown[]) {
  return queryClient.invalidateQueries({ queryKey: computeKeys.worker(accountId, name, ...rest) });
}
export function invalidateProject(accountId: string, name: string, ...rest: unknown[]) {
  return queryClient.invalidateQueries({ queryKey: computeKeys.project(accountId, name, ...rest) });
}

// ---------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------

export const computeApi = {
  // Workers — scripts
  workers: (accountId: string, signal?: AbortSignal) =>
    api<{ scripts: ComputeWorker[] }>(account(accountId, '/workers'), { signal }),
  workersSubdomain: (accountId: string, signal?: AbortSignal) =>
    api<{ subdomain: string | null }>(account(accountId, '/workers-subdomain'), { signal }),
  createWorker: (accountId: string, input: CreateWorkerInput) =>
    api<{ script: { id: string }; workersDev: boolean | null; workersDevError: string | null }>(account(accountId, '/workers'), { method: 'POST', body: input }),
  deleteWorker: (accountId: string, name: string) => api<{ deleted: true }>(worker(accountId, name), { method: 'DELETE' }),

  // Workers — settings, variables, secrets
  settings: (accountId: string, name: string, signal?: AbortSignal) =>
    api<WorkerSettingsDetail>(worker(accountId, name, '/settings'), { signal }),
  updateSettings: (accountId: string, name: string, patch: WorkerSettingsPatchInput) =>
    api<WorkerSettingsDetail>(worker(accountId, name, '/settings'), { method: 'PATCH', body: patch }),
  putVar: (accountId: string, name: string, varName: string, input: WorkerVarInput) =>
    api<{ name: string }>(worker(accountId, name, `/vars/${enc(varName)}`), { method: 'PUT', body: input }),
  deleteVar: (accountId: string, name: string, varName: string) =>
    api<{ deleted: true }>(worker(accountId, name, `/vars/${enc(varName)}`), { method: 'DELETE' }),
  putSecret: (accountId: string, name: string, input: WorkerSecretInput) =>
    api<{ name: string }>(worker(accountId, name, '/secrets'), { method: 'PUT', body: input }),
  deleteSecret: (accountId: string, name: string, secretName: string) =>
    api<{ deleted: true }>(worker(accountId, name, `/secrets/${enc(secretName)}`), { method: 'DELETE' }),

  // Workers — deployments, versions, code
  workerDeployments: (accountId: string, name: string, signal?: AbortSignal) =>
    api<{ deployments: WorkerDeploymentView[]; resultInfo: CfPageInfo | null }>(worker(accountId, name, '/deployments'), { signal }),
  versions: (accountId: string, name: string, page: number, signal?: AbortSignal) =>
    api<WorkerVersionPage>(
      worker(accountId, name, '/versions') + qs({ page, perPage: WORKER_VERSIONS_PAGE_SIZE }), { signal }),
  content: (accountId: string, name: string, signal?: AbortSignal) =>
    api<WorkerContent>(worker(accountId, name, '/content'), { signal }),
  putContent: (accountId: string, name: string, input: WorkerContentInput) =>
    api<{ modifiedOn: string | null }>(worker(accountId, name, '/content'), { method: 'PUT', body: input }),

  // Workers — triggers
  schedules: (accountId: string, name: string, signal?: AbortSignal) =>
    api<{ schedules: WorkerSchedule[] }>(worker(accountId, name, '/schedules'), { signal }),
  putSchedules: (accountId: string, name: string, crons: string[]) =>
    api<{ schedules: WorkerSchedule[] }>(worker(accountId, name, '/schedules'), { method: 'PUT', body: { crons } }),
  subdomain: (accountId: string, name: string, signal?: AbortSignal) =>
    api<{ enabled: boolean; previewsEnabled: boolean }>(worker(accountId, name, '/subdomain'), { signal }),
  setSubdomain: (accountId: string, name: string, input: WorkerSubdomainInput) =>
    api<{ enabled: boolean; previewsEnabled: boolean }>(worker(accountId, name, '/subdomain'), { method: 'POST', body: input }),
  workerDomains: (accountId: string, name: string, signal?: AbortSignal) =>
    api<{ domains: WorkerDomain[] }>(worker(accountId, name, '/domains'), { signal }),
  attachDomain: (accountId: string, name: string, input: WorkerDomainInput) =>
    api<{ domain: WorkerDomain }>(worker(accountId, name, '/domains'), { method: 'POST', body: input }),
  detachDomain: (accountId: string, name: string, domainId: string) =>
    api<{ deleted: true }>(worker(accountId, name, `/domains/${enc(domainId)}`), { method: 'DELETE' }),
  zoneRoutes: (zoneId: string, signal?: AbortSignal) =>
    api<{ routes: ZoneWorkerRoute[] }>(`/zones/${enc(zoneId)}/workers/routes`, { signal }),
  createRoute: (zoneId: string, input: WorkerRouteInput) =>
    api<{ route: ZoneWorkerRoute }>(`/zones/${enc(zoneId)}/workers/routes`, { method: 'POST', body: input }),
  updateRoute: (zoneId: string, routeId: string, input: WorkerRouteInput) =>
    api<{ route: ZoneWorkerRoute }>(`/zones/${enc(zoneId)}/workers/routes/${enc(routeId)}`, { method: 'PUT', body: input }),
  deleteRoute: (zoneId: string, routeId: string) =>
    api<{ deleted: true }>(`/zones/${enc(zoneId)}/workers/routes/${enc(routeId)}`, { method: 'DELETE' }),

  // Pages
  projects: (accountId: string, page: number, signal?: AbortSignal) =>
    api<{ projects: PagesProjectItem[]; resultInfo: CfPageInfo | null }>(account(accountId, '/pages') + qs({ page, perPage: PAGES_PAGE_SIZE }), { signal }),
  project: (accountId: string, name: string, signal?: AbortSignal) =>
    api<{ project: PagesProjectDetail }>(project(accountId, name), { signal }),
  createProject: (accountId: string, input: CreatePagesProjectInput) =>
    api<{ project: PagesProjectDetail }>(account(accountId, '/pages'), { method: 'POST', body: input }),
  updateProject: (accountId: string, name: string, patch: PagesProjectPatchInput) =>
    api<{ project: PagesProjectDetail }>(project(accountId, name), { method: 'PATCH', body: patch }),
  deleteProject: (accountId: string, name: string) => api<{ deleted: true }>(project(accountId, name), { method: 'DELETE' }),
  putEnvVar: (accountId: string, name: string, env: PagesEnv, varName: string, input: PagesEnvVarInput) =>
    api<{ project: PagesProjectDetail }>(project(accountId, name, `/env/${env}/${enc(varName)}`), { method: 'PUT', body: input }),
  deleteEnvVar: (accountId: string, name: string, env: PagesEnv, varName: string) =>
    api<{ project: PagesProjectDetail }>(project(accountId, name, `/env/${env}/${enc(varName)}`), { method: 'DELETE' }),
  purgeBuildCache: (accountId: string, name: string) =>
    api<{ purged: true }>(project(accountId, name, '/purge-build-cache'), { method: 'POST' }),
  projectDeployments: (accountId: string, name: string, params: { page: number; env?: PagesEnv }, signal?: AbortSignal) =>
    api<{ deployments: PagesDeploymentItem[]; resultInfo: CfPageInfo | null }>(
      project(accountId, name, '/deployments') + qs({ ...params, perPage: PAGES_DEPLOYMENTS_PAGE_SIZE }), { signal }),
  retryDeployment: (accountId: string, name: string, id: string) =>
    api<{ deployment: PagesDeploymentItem }>(project(accountId, name, `/deployments/${enc(id)}/retry`), { method: 'POST' }),
  rollbackDeployment: (accountId: string, name: string, id: string) =>
    api<{ deployment: PagesDeploymentItem }>(project(accountId, name, `/deployments/${enc(id)}/rollback`), { method: 'POST' }),
  deleteDeployment: (accountId: string, name: string, id: string, force: boolean) =>
    api<{ deleted: true }>(project(accountId, name, `/deployments/${enc(id)}`) + qs({ force: force || undefined }), { method: 'DELETE' }),
  deploymentLogs: (accountId: string, name: string, id: string, signal?: AbortSignal) =>
    api<PagesLogs>(project(accountId, name, `/deployments/${enc(id)}/logs`), { signal }),
  projectDomains: (accountId: string, name: string, page: number, signal?: AbortSignal) =>
    api<{ domains: PagesDomain[]; resultInfo: CfPageInfo | null }>(project(accountId, name, '/domains') + qs({ page, perPage: PAGES_DOMAINS_PAGE_SIZE }), { signal }),
  addDomain: (accountId: string, name: string, domain: string) =>
    api<{ domain: PagesDomain }>(project(accountId, name, '/domains'), { method: 'POST', body: { name: domain } }),
  retryDomain: (accountId: string, name: string, domain: string) =>
    api<{ domain: PagesDomain }>(project(accountId, name, `/domains/${enc(domain)}`), { method: 'PATCH' }),
  deleteDomain: (accountId: string, name: string, domain: string) =>
    api<{ deleted: true }>(project(accountId, name, `/domains/${enc(domain)}`), { method: 'DELETE' }),
};
