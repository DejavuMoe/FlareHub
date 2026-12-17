import { z } from 'zod';

/**
 * Three developer products of an account, read and changed through Cloudflare's REST API:
 *   - Workflows (`/accounts/{account_id}/workflows`): durable multi-step programs bound to a Worker, and their instances;
 *   - the Workers AI model catalogue (`/accounts/{account_id}/ai/models/search`, `/ai/models/schema`, `/ai/tasks/search`,
 *     `/ai/authors/search`, `/ai/finetunes`), read-only;
 *   - AI Gateway (`/accounts/{account_id}/ai-gateway/gateways`): proxies in front of AI providers, with caching, rate
 *     limiting and request logs.
 */

/**
 * Issue keys of these forms. The web words each as `fv_<key>`; they are kept here rather than in the shared
 * `IssueKey` list because no other form uses them.
 */
type AiIssueKey = 'json' | 'workflowInstanceId' | 'gatewayId' | 'gatewayAuthRequired' | 'gatewayAuthLocked' | 'rateLimitPair';
const aiKeyed = (key: AiIssueKey) => ({ params: { key } });

/** Why a product cannot be read on an account: the credential lacks the permission, or Cloudflare refuses it. */
export type AiProductUnavailable = { available: false; reason: 'permission' | 'unavailable'; message: string };

// =======================================================================================
// Workflows
// =======================================================================================

export const WORKFLOW_INSTANCE_STATUSES = [
  'queued', 'running', 'paused', 'errored', 'terminated', 'complete', 'waitingForPause', 'waiting', 'rollingBack',
] as const;
export type WorkflowInstanceStatus = (typeof WORKFLOW_INSTANCE_STATUSES)[number];

/** Statuses an instance never leaves on its own. */
export const WORKFLOW_FINAL_STATUSES: readonly WorkflowInstanceStatus[] = ['complete', 'errored', 'terminated'];

export const WORKFLOW_TRIGGER_SOURCES = ['unknown', 'api', 'binding', 'event', 'cron'] as const;
export type WorkflowTriggerSource = (typeof WORKFLOW_TRIGGER_SOURCES)[number];

/** Where Cloudflare should start a new instance (`location_hint`). */
export const WORKFLOW_LOCATION_HINTS = ['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me'] as const;
export type WorkflowLocationHint = (typeof WORKFLOW_LOCATION_HINTS)[number];

/** Workflow names and instance ids share Cloudflare's pattern. */
export const WORKFLOW_ID_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9-_]*$/;
/** Ids Cloudflare keeps for itself (cron-triggered instances). */
const RESERVED_INSTANCE_ID = /^cf_[0-9a-f]{64}$/;
/** Instances listed per page. */
export const WORKFLOW_INSTANCES_PAGE = 25;
/** Largest parameter document a form may send, in characters. */
export const WORKFLOW_PARAMS_MAX = 1_000_000;

const InstanceId = z.string().trim().max(100)
  .refine((value) => WORKFLOW_ID_PATTERN.test(value) && !RESERVED_INSTANCE_ID.test(value), {
    message: 'Use letters, digits, - and _ (not starting with -); ids like cf_<64 hex> are reserved', ...aiKeyed('workflowInstanceId'),
  });

/** JSON text of an instance's parameters; empty for none. Kept as text: Cloudflare takes it JSON-encoded. */
const ParamsText = z.string().max(WORKFLOW_PARAMS_MAX).refine((text) => {
  if (!text.trim()) return true;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}, { message: 'Enter valid JSON', ...aiKeyed('json') });

export const CreateWorkflowInstanceSchema = z.object({
  /** Empty lets Cloudflare pick one. */
  instanceId: z.union([z.literal(''), InstanceId]).optional(),
  params: ParamsText.optional(),
  locationHint: z.enum(WORKFLOW_LOCATION_HINTS).optional(),
}).strict();
export type CreateWorkflowInstanceInput = z.input<typeof CreateWorkflowInstanceSchema>;

export const WORKFLOW_STEP_TYPES = ['do', 'sleep', 'waitForEvent'] as const;

/** `PATCH …/instances/{id}/status`: what to do with a running instance. */
export const WorkflowInstanceActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('pause') }).strict(),
  z.object({ action: z.literal('resume') }).strict(),
  z.object({ action: z.literal('terminate'), rollback: z.boolean().default(false) }).strict(),
  z.object({
    action: z.literal('restart'),
    /** Step to restart from; the whole instance when absent. */
    from: z.object({ name: z.string().min(1).max(256), type: z.enum(WORKFLOW_STEP_TYPES).optional() }).strict().optional(),
  }).strict(),
]);
export type WorkflowInstanceAction = z.input<typeof WorkflowInstanceActionSchema>;
export type WorkflowInstanceActionName = WorkflowInstanceAction['action'];

/** Which actions Cloudflare accepts for an instance in a status (it answers 409 otherwise). */
export function workflowActionsFor(status: WorkflowInstanceStatus): WorkflowInstanceActionName[] {
  switch (status) {
    case 'queued': return ['pause', 'terminate'];
    case 'running':
    case 'waiting': return ['pause', 'terminate', 'restart'];
    case 'paused':
    case 'waitingForPause': return ['resume', 'terminate', 'restart'];
    case 'rollingBack': return [];
    default: return ['restart'];
  }
}

export const WorkflowInstanceQuerySchema = z.object({
  status: z.enum(WORKFLOW_INSTANCE_STATUSES).optional(),
  cursor: z.string().min(1).max(2048).optional(),
  perPage: z.coerce.number().int().min(1).max(100).default(WORKFLOW_INSTANCES_PAGE),
}).strict();
export type WorkflowInstanceQuery = z.output<typeof WorkflowInstanceQuerySchema>;

export interface WorkflowSchedule {
  cron: string;
  nextInstance: string | null;
}

export interface WorkflowSummary {
  name: string;
  id: string;
  scriptName: string;
  className: string;
  createdOn: string | null;
  modifiedOn: string | null;
  triggeredOn: string | null;
  /** The bound Worker was deleted: the workflow cannot start instances. */
  scriptDeleted: boolean;
  jurisdiction: string | null;
  schedules: WorkflowSchedule[];
  /** Instances per status, as Cloudflare counts them. */
  instances: Partial<Record<WorkflowInstanceStatus, number>>;
}

export type WorkflowList = { available: true; workflows: WorkflowSummary[] } | (AiProductUnavailable & { workflows: [] });

export interface WorkflowVersion {
  id: string;
  className: string;
  language: string | null;
  createdOn: string | null;
  modifiedOn: string | null;
  hasDag: boolean;
  concurrencyLimit: number | null;
  stepLimit: number | null;
  successRetentionMs: number | null;
  errorRetentionMs: number | null;
}

export interface WorkflowInstanceSummary {
  id: string;
  status: WorkflowInstanceStatus;
  createdOn: string | null;
  startedOn: string | null;
  endedOn: string | null;
  modifiedOn: string | null;
  versionId: string | null;
  triggerSource: WorkflowTriggerSource;
}

/** One page of instances, newest first; `cursor` continues where the page stopped. */
export interface WorkflowInstancePage {
  instances: WorkflowInstanceSummary[];
  cursor: string | null;
  totalCount: number | null;
}

export interface WorkflowError {
  name: string;
  message: string;
}

export interface WorkflowStepAttempt {
  start: string | null;
  end: string | null;
  success: boolean | null;
  error: WorkflowError | null;
}

export type WorkflowStep =
  | {
    type: 'step' | 'rollback';
    name: string;
    start: string | null;
    end: string | null;
    success: boolean | null;
    /** Cloudflare's preview of the output (truncated); `[REDACTED]` for sensitive steps. */
    output: string | null;
    attempts: WorkflowStepAttempt[];
    retries: { limit: number | null; delay: string | null; backoff: string | null };
    timeout: string | null;
    sensitive: boolean;
  }
  | { type: 'sleep'; name: string; start: string | null; end: string | null; finished: boolean; error: WorkflowError | null }
  | { type: 'waitForEvent'; name: string; start: string | null; end: string | null; finished: boolean; eventType: string | null; output: string | null; error: WorkflowError | null }
  | { type: 'termination'; source: string };

export interface WorkflowInstance {
  id: string;
  status: WorkflowInstanceStatus;
  versionId: string | null;
  triggerSource: WorkflowTriggerSource;
  queued: string | null;
  start: string | null;
  end: string | null;
  success: boolean | null;
  params: unknown;
  output: unknown;
  error: WorkflowError | null;
  rollback: { outcome: string; error: WorkflowError | null } | null;
  schedule: { cron: string; scheduledTime: number | null } | null;
  stepCount: number;
  steps: WorkflowStep[];
}

// =======================================================================================
// Workers AI model catalogue
// =======================================================================================

export const AiModelQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  task: z.string().trim().max(100).optional(),
  author: z.string().trim().max(100).optional(),
  includeDeprecated: z.stringbool().optional(),
  hideExperimental: z.stringbool().optional(),
}).strict();
export type AiModelQuery = z.output<typeof AiModelQuerySchema>;

export const AiModelSchemaQuerySchema = z.object({
  model: z.string().trim().min(1).max(200).regex(/^@[a-z0-9-]+\/[\w.@/-]+$/i, 'Enter a model name such as @cf/meta/llama-3.1-8b-instruct'),
}).strict();

export interface AiModelPrice {
  unit: string;
  price: number;
  currency: string;
}

export interface AiModel {
  id: string;
  /** `@cf/<author>/<model>` or `@hf/<author>/<model>`. */
  name: string;
  author: string | null;
  description: string;
  task: { id: string | null; name: string; description: string | null } | null;
  createdAt: string | null;
  tags: string[];
  contextWindow: number | null;
  functionCalling: boolean;
  lora: boolean;
  beta: boolean;
  /** When Cloudflare retires the model, if it announced it. */
  deprecationDate: string | null;
  deprecated: boolean;
  pricing: AiModelPrice[];
  infoUrl: string | null;
  termsUrl: string | null;
  /** Every property as Cloudflare lists it, for the detail view. */
  properties: Array<{ id: string; value: string }>;
}

export interface AiTask {
  id: string | null;
  name: string;
  description: string | null;
}

export interface AiAuthor {
  name: string;
  description: string | null;
}

export interface AiFinetune {
  id: string;
  name: string;
  model: string;
  description: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
}

export type AiCatalog = { available: true; models: AiModel[]; tasks: AiTask[]; authors: AiAuthor[]; finetunes: AiFinetune[] }
  | (AiProductUnavailable & { models: []; tasks: []; authors: []; finetunes: [] });

export interface AiModelSchema {
  input: unknown;
  output: unknown;
}

// =======================================================================================
// AI Gateway
// =======================================================================================

export const AI_GATEWAY_ID_PATTERN = /^[a-z0-9_]+(?:-[a-z0-9_]+)*$/;
export const AI_GATEWAY_RATE_LIMIT_TECHNIQUES = ['fixed', 'sliding'] as const;
export const AI_GATEWAY_LOG_STRATEGIES = ['STOP_INSERTING', 'DELETE_OLDEST'] as const;
export type AiGatewayLogStrategy = (typeof AI_GATEWAY_LOG_STRATEGIES)[number];
/** Bounds of `log_management`, the number of logs a gateway keeps. */
export const AI_GATEWAY_LOG_LIMIT = { min: 10_000, max: 10_000_000 } as const;
export const AI_GATEWAY_LOGS_PAGE = 25;

/** Providers a gateway proxies, by the path segment of their endpoint. */
export const AI_GATEWAY_PROVIDERS = [
  'workers-ai', 'openai', 'anthropic', 'google-ai-studio', 'google-vertex-ai', 'azure-openai', 'aws-bedrock', 'mistral',
  'groq', 'cohere', 'deepseek', 'grok', 'perplexity-ai', 'openrouter', 'huggingface', 'replicate', 'cerebras', 'compat',
] as const;
export type AiGatewayProvider = (typeof AI_GATEWAY_PROVIDERS)[number];

const GatewayFields = {
  /** Seconds a response is served from the cache; 0 turns caching off. */
  cacheTtl: z.number().int().min(0).max(31_536_000),
  cacheInvalidateOnUpdate: z.boolean(),
  collectLogs: z.boolean(),
  /** Requests allowed per interval; 0 turns rate limiting off. */
  rateLimitingLimit: z.number().int().min(0).max(1_000_000_000),
  /** Seconds per rate-limit window. */
  rateLimitingInterval: z.number().int().min(0).max(86_400),
  rateLimitingTechnique: z.enum(AI_GATEWAY_RATE_LIMIT_TECHNIQUES),
  authentication: z.boolean(),
  /** Logs kept; null lets Cloudflare apply its default. */
  logManagement: z.number().int().min(AI_GATEWAY_LOG_LIMIT.min).max(AI_GATEWAY_LOG_LIMIT.max).nullable(),
  logManagementStrategy: z.enum(AI_GATEWAY_LOG_STRATEGIES).nullable(),
};

type RateLimitPair = { rateLimitingLimit: number; rateLimitingInterval: number };
const rateLimitPaired = (value: RateLimitPair) => (value.rateLimitingLimit > 0) === (value.rateLimitingInterval > 0);
const rateLimitIssue = { message: 'Set both the request limit and its interval, or neither', path: ['rateLimitingInterval'], ...aiKeyed('rateLimitPair') };

export const UpdateAiGatewaySchema = z.object(GatewayFields).strict().refine(rateLimitPaired, rateLimitIssue);
export type UpdateAiGatewayInput = z.input<typeof UpdateAiGatewaySchema>;

export const CreateAiGatewaySchema = z.object({
  id: z.string().trim().min(1, { message: 'Enter an id' }).max(64)
    .refine((value) => AI_GATEWAY_ID_PATTERN.test(value), { message: 'Use lower-case letters, digits, _ and single dashes', ...aiKeyed('gatewayId') }),
  ...GatewayFields,
  /** Cloudflare requires it on every new gateway. */
  authentication: z.boolean().refine((value) => value, { message: 'New gateways must require authentication', ...aiKeyed('gatewayAuthRequired') }),
}).strict().refine(rateLimitPaired, rateLimitIssue);
export type CreateAiGatewayInput = z.input<typeof CreateAiGatewaySchema>;

/** Raised by the server when a change would turn authentication off again. */
export const AI_GATEWAY_AUTH_LOCKED_ISSUE = { path: 'authentication', code: 'custom', message: 'Authentication cannot be turned off once it is on', params: { key: 'gatewayAuthLocked' } };

export interface AiGateway {
  id: string;
  internalId: string | null;
  createdAt: string | null;
  modifiedAt: string | null;
  cacheTtl: number;
  cacheInvalidateOnUpdate: boolean;
  collectLogs: boolean;
  rateLimitingLimit: number;
  rateLimitingInterval: number;
  rateLimitingTechnique: 'fixed' | 'sliding';
  authentication: boolean;
  logManagement: number | null;
  logManagementStrategy: AiGatewayLogStrategy | null;
  isDefault: boolean;
  /** Other features set up in Cloudflare (DLP, guardrails, Logpush …); FlareHub keeps them as they are when saving. */
  extras: string[];
}

export type AiGatewayList = { available: true; gateways: AiGateway[] } | (AiProductUnavailable & { gateways: [] });

export const AiGatewayLogQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  perPage: z.coerce.number().int().min(1).max(50).default(AI_GATEWAY_LOGS_PAGE),
  provider: z.string().trim().min(1).max(64).regex(/^[a-z0-9-]+$/, 'Enter a provider such as openai').optional(),
  model: z.string().trim().min(1).max(200).optional(),
  success: z.stringbool().optional(),
  cached: z.stringbool().optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  search: z.string().trim().min(1).max(200).optional(),
}).strict().refine((value) => !value.since || !value.until || Date.parse(value.since) < Date.parse(value.until), {
  message: 'The start must be before the end', path: ['since'],
});
export type AiGatewayLogQuery = z.output<typeof AiGatewayLogQuerySchema>;

export interface AiGatewayLog {
  id: string;
  createdAt: string;
  provider: string;
  model: string;
  modelType: string | null;
  path: string;
  success: boolean;
  cached: boolean;
  statusCode: number | null;
  durationMs: number;
  tokensIn: number | null;
  tokensOut: number | null;
  cost: number | null;
  /** Whether Cloudflare stored the request and response bodies. */
  payloadStored: boolean;
  requestType: string | null;
  requestContentType: string | null;
  responseContentType: string | null;
  metadata: string | null;
  /** Detail only: body sizes in bytes. */
  requestSize?: number | null;
  responseSize?: number | null;
}

export interface AiGatewayLogPage {
  logs: AiGatewayLog[];
  page: number;
  perPage: number;
  totalCount: number;
}

export const AI_GATEWAY_BODY_PARTS = ['request', 'response'] as const;
export type AiGatewayBodyPart = (typeof AI_GATEWAY_BODY_PARTS)[number];

/** A stored request or response body, read on demand. */
export interface AiGatewayLogBody {
  part: AiGatewayBodyPart;
  body: unknown;
  truncated: boolean;
}
