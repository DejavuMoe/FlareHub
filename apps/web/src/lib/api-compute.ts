/**
 * Workers & Pages (compute) API client — `/api/accounts/:accountId/{workers,pages}` and
 * `/api/zones/:zoneId/workers/routes`. Secret values are write-only: the server never returns them.
 */
import { api, queryClient } from './api';

export interface PageInfo {
  page: number | null;
  perPage: number | null;
  totalPages: number | null;
  count: number | null;
  totalCount: number | null;
}

/** A Worker binding with secret material removed (names and types stay visible). */
export interface SafeBinding {
  name: string;
  type: string;
  redacted?: true;
  [key: string]: unknown;
}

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

export type UsageModel = 'standard' | 'bundled' | 'unbound';
export type PagesEnv = 'production' | 'preview';

export interface ComputeWorker {
  id: string;
  etag: string | null;
  createdOn: string | null;
  modifiedOn: string | null;
  usageModel: string | null;
  handlers: string[];
  compatibilityDate: string | null;
  compatibilityFlags: string[];
  logpush: boolean | null;
  placementMode: string | null;
  hasAssets: boolean | null;
  hasModules?: boolean | null;
  lastDeployedFrom?: string | null;
  tags?: string[];
  routes?: Array<{ id: string; pattern: string }>;
}

export interface WorkerSettingsDetail {
  scriptName: string;
  bindings: SafeBinding[];
  vars: Array<{ name: string; type: string; value: unknown }>;
  secrets: Array<{ name: string; type: string }>;
  compatibilityDate: string | null;
  compatibilityFlags: string[];
  usageModel: string | null;
  logpush: boolean | null;
  placement: unknown;
  tailConsumers: unknown;
  observability: unknown;
  limits: unknown;
}

export interface WorkerSettingsPatch {
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  usageModel?: UsageModel;
  logpush?: boolean;
  observability?: { enabled: boolean; headSamplingRate?: number };
  tailConsumers?: string[];
}

export interface WorkerDeployment {
  id: string;
  createdOn: string | null;
  source: string | null;
  strategy: string | null;
  authorEmail: string | null;
  message: string | null;
  triggeredBy: string | null;
  versions: Array<{ versionId: string; percentage: number }>;
}

export interface WorkerVersion {
  id: string;
  number: number | null;
  createdOn: string | null;
  authorEmail: string | null;
  source: string | null;
  message: string | null;
  tag: string | null;
}

export interface ScriptModule {
  name: string;
  contentType: string;
  size: number;
  content: string | null;
}

export interface WorkerContent {
  scriptName: string;
  limitBytes: number;
  format: 'modules' | 'service-worker' | null;
  mainModule: string | null;
  modules: ScriptModule[];
  truncated: boolean;
  editable: boolean;
}

export interface WorkerSchedule {
  cron: string;
  createdOn: string | null;
  modifiedOn: string | null;
}

export interface WorkerDomain {
  id: string;
  hostname: string;
  service: string | null;
  zoneId: string | null;
  zoneName: string | null;
  enabled: boolean | null;
  previewsEnabled: boolean | null;
  certId: string | null;
}

export interface ZoneWorkerRoute {
  id: string;
  pattern: string;
  script: string | null;
}

export interface PagesStage {
  name: string | null;
  status: string | null;
  startedOn?: string | null;
  endedOn: string | null;
}

export interface PagesDeploymentItem {
  id: string;
  shortId: string | null;
  environment: string | null;
  url: string | null;
  createdOn: string | null;
  modifiedOn: string | null;
  aliases: string[];
  isSkipped: boolean | null;
  skipReason?: string | null;
  usesFunctions?: boolean | null;
  latestStage: PagesStage | null;
  stages?: PagesStage[];
  trigger: { type: string | null; branch: string | null; commitHash: string | null; commitMessage: string | null; commitDirty?: boolean | null };
}

export interface PagesEnvVarItem {
  name: string;
  type: string;
  value?: string;
  redacted?: true;
}

export interface PagesSource {
  type: string | null;
  owner: string | null;
  repoName: string | null;
  productionBranch: string | null;
  productionDeploymentsEnabled?: boolean | null;
  previewDeploymentSetting?: string | null;
  prCommentsEnabled?: boolean | null;
}

export interface PagesProjectItem {
  id: string;
  name: string;
  subdomain: string | null;
  domains: string[];
  productionBranch: string | null;
  createdOn: string | null;
  source: PagesSource | null;
  latestDeployment: PagesDeploymentItem | null;
  envVars: { production: PagesEnvVarItem[]; preview: PagesEnvVarItem[] };
}

export interface PagesDeploymentConfig {
  envVars: PagesEnvVarItem[];
  compatibilityDate: string | null;
  compatibilityFlags: string[];
  alwaysUseLatestCompatibilityDate: boolean | null;
  buildImageMajorVersion: number | null;
  failOpen: boolean | null;
  placementMode: string | null;
  bindings: Array<{ name: string; type: string }>;
}

export interface PagesProjectDetail extends PagesProjectItem {
  framework: string | null;
  usesFunctions: boolean | null;
  productionScriptName: string | null;
  previewScriptName: string | null;
  canonicalDeployment: PagesDeploymentItem | null;
  buildConfig: { buildCommand: string | null; destinationDir: string | null; rootDir: string | null; buildCaching: boolean | null; webAnalyticsTag: string | null };
  deploymentConfigs: { production: PagesDeploymentConfig; preview: PagesDeploymentConfig };
}

export interface PagesProjectPatch {
  productionBranch?: string;
  buildConfig?: { buildCommand?: string; destinationDir?: string; rootDir?: string; buildCaching?: boolean };
  deploymentConfigs?: Partial<Record<PagesEnv, { compatibilityDate?: string; compatibilityFlags?: string[] }>>;
}

export interface PagesDomain {
  id: string;
  name: string;
  status: string | null;
  createdOn: string | null;
  certificateAuthority: string | null;
  zoneTag: string | null;
  validation: { method: string | null; status: string | null; txtName: string | null; txtValue: string | null; errorMessage: string | null };
  verification: { status: string | null; errorMessage: string | null };
}

export interface PagesLogs {
  deploymentId: string;
  lines: Array<{ ts: string | null; line: string }>;
  total: number;
  truncated: boolean;
  includesContainerLogs: boolean | null;
}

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
  createWorker: (accountId: string, input: { name: string; compatibilityDate?: string; enableWorkersDev: boolean }) =>
    api<{ script: { id: string }; workersDev: boolean | null; workersDevError: string | null }>(account(accountId, '/workers'), { method: 'POST', body: input }),
  deleteWorker: (accountId: string, name: string) => api<{ deleted: true }>(worker(accountId, name), { method: 'DELETE' }),

  // Workers — settings, variables, secrets
  settings: (accountId: string, name: string, signal?: AbortSignal) =>
    api<WorkerSettingsDetail>(worker(accountId, name, '/settings'), { signal }),
  updateSettings: (accountId: string, name: string, patch: WorkerSettingsPatch) =>
    api<WorkerSettingsDetail>(worker(accountId, name, '/settings'), { method: 'PATCH', body: patch }),
  putVar: (accountId: string, name: string, varName: string, input: { type: 'plain_text' | 'json'; value: string }) =>
    api<{ name: string }>(worker(accountId, name, `/vars/${enc(varName)}`), { method: 'PUT', body: input }),
  deleteVar: (accountId: string, name: string, varName: string) =>
    api<{ deleted: true }>(worker(accountId, name, `/vars/${enc(varName)}`), { method: 'DELETE' }),
  putSecret: (accountId: string, name: string, input: { name: string; value: string }) =>
    api<{ name: string }>(worker(accountId, name, '/secrets'), { method: 'PUT', body: input }),
  deleteSecret: (accountId: string, name: string, secretName: string) =>
    api<{ deleted: true }>(worker(accountId, name, `/secrets/${enc(secretName)}`), { method: 'DELETE' }),

  // Workers — deployments, versions, code
  workerDeployments: (accountId: string, name: string, signal?: AbortSignal) =>
    api<{ deployments: WorkerDeployment[]; resultInfo: PageInfo | null }>(worker(accountId, name, '/deployments'), { signal }),
  versions: (accountId: string, name: string, page: number, signal?: AbortSignal) =>
    api<{ versions: WorkerVersion[]; page: number; hasMore: boolean }>(
      worker(accountId, name, '/versions') + qs({ page, perPage: WORKER_VERSIONS_PAGE_SIZE }), { signal }),
  deployVersion: (accountId: string, name: string, input: { versionId: string; message?: string }) =>
    api<{ deployment: WorkerDeployment }>(worker(accountId, name, '/deployments'), { method: 'POST', body: input }),
  content: (accountId: string, name: string, signal?: AbortSignal) =>
    api<WorkerContent>(worker(accountId, name, '/content'), { signal }),
  putContent: (accountId: string, name: string, input: { format: 'modules' | 'service-worker'; mainModule: string; modules: Array<{ name: string; contentType: string; content: string }> }) =>
    api<{ modifiedOn: string | null }>(worker(accountId, name, '/content'), { method: 'PUT', body: input }),

  // Workers — triggers
  schedules: (accountId: string, name: string, signal?: AbortSignal) =>
    api<{ schedules: WorkerSchedule[] }>(worker(accountId, name, '/schedules'), { signal }),
  putSchedules: (accountId: string, name: string, crons: string[]) =>
    api<{ schedules: WorkerSchedule[] }>(worker(accountId, name, '/schedules'), { method: 'PUT', body: { crons } }),
  subdomain: (accountId: string, name: string, signal?: AbortSignal) =>
    api<{ enabled: boolean; previewsEnabled: boolean }>(worker(accountId, name, '/subdomain'), { signal }),
  setSubdomain: (accountId: string, name: string, input: { enabled: boolean; previewsEnabled?: boolean }) =>
    api<{ enabled: boolean; previewsEnabled: boolean }>(worker(accountId, name, '/subdomain'), { method: 'POST', body: input }),
  workerDomains: (accountId: string, name: string, signal?: AbortSignal) =>
    api<{ domains: WorkerDomain[] }>(worker(accountId, name, '/domains'), { signal }),
  attachDomain: (accountId: string, name: string, input: { hostname: string; zoneId: string }) =>
    api<{ domain: WorkerDomain }>(worker(accountId, name, '/domains'), { method: 'POST', body: input }),
  detachDomain: (accountId: string, name: string, domainId: string) =>
    api<{ deleted: true }>(worker(accountId, name, `/domains/${enc(domainId)}`), { method: 'DELETE' }),
  zoneRoutes: (zoneId: string, signal?: AbortSignal) =>
    api<{ routes: ZoneWorkerRoute[] }>(`/zones/${enc(zoneId)}/workers/routes`, { signal }),
  createRoute: (zoneId: string, input: { pattern: string; script: string | null }) =>
    api<{ route: ZoneWorkerRoute }>(`/zones/${enc(zoneId)}/workers/routes`, { method: 'POST', body: input }),
  updateRoute: (zoneId: string, routeId: string, input: { pattern: string; script: string | null }) =>
    api<{ route: ZoneWorkerRoute }>(`/zones/${enc(zoneId)}/workers/routes/${enc(routeId)}`, { method: 'PUT', body: input }),
  deleteRoute: (zoneId: string, routeId: string) =>
    api<{ deleted: true }>(`/zones/${enc(zoneId)}/workers/routes/${enc(routeId)}`, { method: 'DELETE' }),

  // Pages
  projects: (accountId: string, page: number, signal?: AbortSignal) =>
    api<{ projects: PagesProjectItem[]; resultInfo: PageInfo | null }>(account(accountId, '/pages') + qs({ page, perPage: PAGES_PAGE_SIZE }), { signal }),
  project: (accountId: string, name: string, signal?: AbortSignal) =>
    api<{ project: PagesProjectDetail }>(project(accountId, name), { signal }),
  createProject: (accountId: string, input: { name: string; productionBranch: string }) =>
    api<{ project: PagesProjectDetail }>(account(accountId, '/pages'), { method: 'POST', body: input }),
  updateProject: (accountId: string, name: string, patch: PagesProjectPatch) =>
    api<{ project: PagesProjectDetail }>(project(accountId, name), { method: 'PATCH', body: patch }),
  deleteProject: (accountId: string, name: string) => api<{ deleted: true }>(project(accountId, name), { method: 'DELETE' }),
  putEnvVar: (accountId: string, name: string, env: PagesEnv, varName: string, input: { type: 'plain_text' | 'secret_text'; value: string }) =>
    api<{ project: PagesProjectDetail }>(project(accountId, name, `/env/${env}/${enc(varName)}`), { method: 'PUT', body: input }),
  deleteEnvVar: (accountId: string, name: string, env: PagesEnv, varName: string) =>
    api<{ project: PagesProjectDetail }>(project(accountId, name, `/env/${env}/${enc(varName)}`), { method: 'DELETE' }),
  purgeBuildCache: (accountId: string, name: string) =>
    api<{ purged: true }>(project(accountId, name, '/purge-build-cache'), { method: 'POST' }),
  projectDeployments: (accountId: string, name: string, params: { page: number; env?: PagesEnv }, signal?: AbortSignal) =>
    api<{ deployments: PagesDeploymentItem[]; resultInfo: PageInfo | null }>(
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
    api<{ domains: PagesDomain[]; resultInfo: PageInfo | null }>(project(accountId, name, '/domains') + qs({ page, perPage: PAGES_DOMAINS_PAGE_SIZE }), { signal }),
  addDomain: (accountId: string, name: string, domain: string) =>
    api<{ domain: PagesDomain }>(project(accountId, name, '/domains'), { method: 'POST', body: { name: domain } }),
  retryDomain: (accountId: string, name: string, domain: string) =>
    api<{ domain: PagesDomain }>(project(accountId, name, `/domains/${enc(domain)}`), { method: 'PATCH' }),
  deleteDomain: (accountId: string, name: string, domain: string) =>
    api<{ deleted: true }>(project(accountId, name, `/domains/${enc(domain)}`), { method: 'DELETE' }),
};
