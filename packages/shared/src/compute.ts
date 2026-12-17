import { z } from 'zod';
import { formatted, pattern } from './validation';

/**
 * Workers and Pages (compute): `/api/accounts/:accountId/{workers,pages}` and `/api/zones/:zoneId/workers/routes`.
 * Secret values (Worker secrets, Pages `secret_text` variables) are write-only: no view below carries one.
 */

// ---- Requests ---------------------------------------------------------------------------------

/** Worker script names (schema: `^[a-z0-9_][a-z0-9-_]*$`); 63 chars so they fit a workers.dev label. */
export const WorkerNameSchema = z.string().trim().min(1).max(63).regex(...pattern('workerName'));
/** Pages project names (schema: `^[a-z0-9][a-z0-9-]*$`). */
export const PagesProjectNameSchema = z.string().trim().min(1).max(63).regex(...pattern('pagesProjectName'));
const CompatibilityDateSchema = formatted('isoDate');
const CompatibilityFlagsSchema = z.array(z.string().trim().min(1).max(100).regex(/^[a-z0-9_]+$/, {
  message: 'Flags use lowercase letters, digits and "_"',
})).max(50);
/** Binding / environment variable names: JavaScript identifiers. */
export const ComputeVarNameSchema = z.string().trim().min(1).max(128).regex(...pattern('varName'));
const VarValueSchema = z.string().max(65_536);
/** Custom domains of Pages projects and Workers. */
const HostnameSchema = z.string().trim().toLowerCase().min(3).max(253).regex(...pattern('hostname'));
/** Five-field cron expression (Cloudflare Cron Triggers syntax). */
export const CronSchema = z.string().trim().min(9).max(100).refine(
  (value) => {
    const fields = value.split(/\s+/);
    return fields.length === 5 && fields.every((field) => /^[0-9A-Za-z*/,\-?#LW]+$/.test(field));
  },
  { message: 'Use five fields: minute hour day-of-month month day-of-week' },
);

export const CreateWorkerSchema = z.object({
  name: WorkerNameSchema,
  compatibilityDate: CompatibilityDateSchema.optional(),
  /** Make the new Worker reachable on the account's workers.dev subdomain. */
  enableWorkersDev: z.boolean().default(true),
});
export type CreateWorkerInput = z.input<typeof CreateWorkerSchema>;

export const WORKER_USAGE_MODELS = ['standard', 'bundled', 'unbound'] as const;
export type UsageModel = (typeof WORKER_USAGE_MODELS)[number];

export const WorkerSettingsPatchSchema = z.object({
  compatibilityDate: CompatibilityDateSchema.optional(),
  compatibilityFlags: CompatibilityFlagsSchema.optional(),
  usageModel: z.enum(WORKER_USAGE_MODELS).optional(),
  logpush: z.boolean().optional(),
  observability: z.object({
    enabled: z.boolean(),
    headSamplingRate: z.number().min(0).max(1).optional(),
  }).optional(),
  tailConsumers: z.array(WorkerNameSchema).max(20).optional(),
}).refine((value) => Object.values(value).some((v) => v !== undefined), { message: 'Nothing to update' });
export type WorkerSettingsPatchInput = z.input<typeof WorkerSettingsPatchSchema>;

export const WorkerVarSchema = z.object({
  type: z.enum(['plain_text', 'json']),
  value: VarValueSchema,
});
export type WorkerVarInput = z.input<typeof WorkerVarSchema>;
export const WorkerSecretSchema = z.object({
  name: ComputeVarNameSchema,
  value: z.string().min(1).max(65_536),
});
export type WorkerSecretInput = z.input<typeof WorkerSecretSchema>;
export const WorkerDeploySchema = z.object({
  versionId: z.string().trim().min(1).max(36),
  message: z.string().trim().max(1000).optional(),
});
export const WorkerContentSchema = z.object({
  format: z.enum(['modules', 'service-worker']),
  mainModule: z.string().min(1).max(255),
  modules: z.array(z.object({
    name: z.string().min(1).max(255).refine((v) => !/[\u0000-\u001f\u007f"\\]/.test(v), { message: 'Invalid module name' }),
    contentType: z.string().min(1).max(100).regex(/^[a-z0-9.+\-/]+$/i, { message: 'Invalid content type' }),
    content: z.string(),
  })).min(1).max(50),
  message: z.string().trim().max(1000).optional(),
}).refine((value) => value.modules.some((m) => m.name === value.mainModule), { message: 'The main module must be one of the modules' });
export type WorkerContentInput = z.input<typeof WorkerContentSchema>;
export const WorkerSchedulesSchema = z.object({ crons: z.array(CronSchema).max(20) });
export const WorkerSubdomainSchema = z.object({ enabled: z.boolean(), previewsEnabled: z.boolean().optional() });
export type WorkerSubdomainInput = z.input<typeof WorkerSubdomainSchema>;
export const WorkerDomainSchema = z.object({ hostname: HostnameSchema, zoneId: z.string().trim().min(1).max(64) });
export type WorkerDomainInput = z.input<typeof WorkerDomainSchema>;
export const WorkerRouteSchema = z.object({
  pattern: z.string().trim().min(1).max(1024).regex(/^\S+$/, { message: 'Route patterns cannot contain spaces' }),
  /** Omit (or null) for a route that disables Workers on the pattern. */
  script: WorkerNameSchema.nullable().optional(),
});
export type WorkerRouteInput = z.input<typeof WorkerRouteSchema>;

export const PagesEnvironmentSchema = z.enum(['production', 'preview']);
export type PagesEnvironment = z.infer<typeof PagesEnvironmentSchema>;
export const CreatePagesProjectSchema = z.object({
  name: PagesProjectNameSchema,
  productionBranch: z.string().trim().min(1).max(255),
});
export type CreatePagesProjectInput = z.input<typeof CreatePagesProjectSchema>;
const PagesRuntimeSchema = z.object({
  compatibilityDate: CompatibilityDateSchema.optional(),
  compatibilityFlags: CompatibilityFlagsSchema.optional(),
});
export const PagesProjectPatchSchema = z.object({
  productionBranch: z.string().trim().min(1).max(255).optional(),
  buildConfig: z.object({
    buildCommand: z.string().max(1000).optional(),
    destinationDir: z.string().max(1000).optional(),
    rootDir: z.string().max(1000).optional(),
    buildCaching: z.boolean().optional(),
  }).optional(),
  deploymentConfigs: z.object({ production: PagesRuntimeSchema.optional(), preview: PagesRuntimeSchema.optional() }).optional(),
}).refine((value) => Object.values(value).some((v) => v !== undefined), { message: 'Nothing to update' });
export type PagesProjectPatchInput = z.input<typeof PagesProjectPatchSchema>;
export const PagesEnvVarSchema = z.object({
  type: z.enum(['plain_text', 'secret_text']),
  value: VarValueSchema,
});
export type PagesEnvVarInput = z.input<typeof PagesEnvVarSchema>;
export const PagesDomainSchema = z.object({ name: HostnameSchema });

// ---- Views ------------------------------------------------------------------------------------

/** Cloudflare's `result_info` of a paged list, camelCased. */
export interface CfPageInfo {
  page: number | null;
  perPage: number | null;
  totalPages: number | null;
  count: number | null;
  totalCount: number | null;
}

/** A Worker / Pages binding with secret values removed (names and types stay visible). */
export interface SafeBinding {
  name: string;
  type: string;
  redacted?: true;
  [k: string]: unknown;
}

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
  hasModules: boolean | null;
  lastDeployedFrom: string | null;
  tags: string[];
  /** Routes attached to the script (no zone id: the UI resolves it from the pattern). */
  routes: Array<{ id: string; pattern: string }>;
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

export interface WorkerVersion {
  id: string;
  number: number | null;
  createdOn: string | null;
  authorEmail: string | null;
  source: string | null;
  message: string | null;
  tag: string | null;
}

export interface WorkerVersionPage {
  scriptName: string;
  versions: WorkerVersion[];
  page: number;
  perPage: number;
  hasMore: boolean;
}

export interface ScriptModule {
  name: string;
  contentType: string;
  size: number;
  /** UTF-8 text, or null for binary modules (Wasm, data blobs). */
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
  /** Only on `stages`; `latestStage` has no start time. */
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
  skipReason: string | null;
  usesFunctions: boolean | null;
  latestStage: PagesStage | null;
  stages: PagesStage[];
  trigger: { type: string | null; branch: string | null; commitHash: string | null; commitMessage: string | null; commitDirty: boolean | null };
}

/** A Pages environment variable; `secret_text` values are withheld (`redacted`). */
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
  productionDeploymentsEnabled: boolean | null;
  previewDeploymentSetting: string | null;
  prCommentsEnabled: boolean | null;
  previewBranchIncludes: string[];
  previewBranchExcludes: string[];
  pathIncludes: string[];
  pathExcludes: string[];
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

/** Full project detail; build analytics tokens and secret values are withheld. */
export interface PagesProjectDetail extends PagesProjectItem {
  framework: string | null;
  usesFunctions: boolean | null;
  productionScriptName: string | null;
  previewScriptName: string | null;
  canonicalDeployment: PagesDeploymentItem | null;
  buildConfig: { buildCommand: string | null; destinationDir: string | null; rootDir: string | null; buildCaching: boolean | null; webAnalyticsTag: string | null };
  deploymentConfigs: { production: PagesDeploymentConfig; preview: PagesDeploymentConfig };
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
