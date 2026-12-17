/**
 * API clients of three developer products of an account: Workflows (/api/accounts/:accountId/workflows), the Workers
 * AI model catalogue (/workers-ai) and AI Gateway (/ai-gateway). A refusal by Cloudflare (product off, missing
 * permission) arrives as `available: false`, not as an error.
 */
import type {
  AiCatalog, AiGateway, AiGatewayBodyPart, AiGatewayList, AiGatewayLog, AiGatewayLogBody, AiGatewayLogPage, AiModelSchema,
  CreateAiGatewayInput, CreateWorkflowInstanceInput, UpdateAiGatewayInput, WorkflowInstance, WorkflowInstanceAction, WorkflowInstanceStatus,
  WorkflowInstanceSummary, WorkflowList, WorkflowVersion,
} from '@flarehub/shared';
import { api, endpoint } from './api';

const root = (accountId: string) => endpoint('/accounts', accountId);
const workflowBase = (accountId: string, name: string) => endpoint(root(accountId) + '/workflows', name);
const instanceBase = (accountId: string, name: string, id: string) => endpoint(workflowBase(accountId, name) + '/instances', id);
const gatewayBase = (accountId: string, id: string) => endpoint(root(accountId) + '/ai-gateway/gateways', id);

const query = (values: Record<string, string | number | boolean | undefined | null>) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  const text = search.toString();
  return text ? '?' + text : '';
};

// =======================================================================================
// Workflows
// =======================================================================================

export interface InstancePage {
  instances: WorkflowInstanceSummary[];
  cursor: string | null;
  totalCount: number | null;
}

export const workflowKeys = {
  list: (accountId: string) => ['account', accountId, 'workflows'] as const,
  versions: (accountId: string, name: string) => ['account', accountId, 'workflows', name, 'versions'] as const,
  instances: (accountId: string, name: string, status?: WorkflowInstanceStatus) => ['account', accountId, 'workflows', name, 'instances', status ?? 'all'] as const,
  allInstances: (accountId: string, name: string) => ['account', accountId, 'workflows', name, 'instances'] as const,
  instance: (accountId: string, name: string, id: string) => ['account', accountId, 'workflows', name, 'instance', id] as const,
};

export const workflowsApi = {
  list: (accountId: string, signal?: AbortSignal) => api<WorkflowList>(root(accountId) + '/workflows', { signal }),
  versions: (accountId: string, name: string, signal?: AbortSignal) =>
    api<{ versions: WorkflowVersion[] }>(workflowBase(accountId, name) + '/versions', { signal }),
  instances: (accountId: string, name: string, options: { status?: WorkflowInstanceStatus; cursor?: string | null }, signal?: AbortSignal) =>
    api<InstancePage>(workflowBase(accountId, name) + '/instances' + query({ status: options.status, cursor: options.cursor }), { signal }),
  instance: (accountId: string, name: string, id: string, signal?: AbortSignal) =>
    api<{ instance: WorkflowInstance }>(instanceBase(accountId, name, id), { signal }),
  create: (accountId: string, name: string, input: CreateWorkflowInstanceInput) =>
    api<{ instance: WorkflowInstanceSummary }>(workflowBase(accountId, name) + '/instances', { method: 'POST', body: input }),
  change: (accountId: string, name: string, id: string, action: WorkflowInstanceAction) =>
    api<{ status: WorkflowInstanceStatus; timestamp: string | null }>(instanceBase(accountId, name, id) + '/status', { method: 'PATCH', body: action }),
  remove: (accountId: string, name: string) => api<void>(workflowBase(accountId, name), { method: 'DELETE' }),
};

// =======================================================================================
// Workers AI catalogue
// =======================================================================================

export const workersAiKeys = {
  catalog: (accountId: string, includeDeprecated: boolean) => ['account', accountId, 'workers-ai', includeDeprecated ? 'with-deprecated' : 'current'] as const,
  schema: (accountId: string, model: string) => ['account', accountId, 'workers-ai', 'schema', model] as const,
};

export const workersAiApi = {
  catalog: (accountId: string, includeDeprecated: boolean, signal?: AbortSignal) =>
    api<AiCatalog>(root(accountId) + '/workers-ai' + query({ includeDeprecated: includeDeprecated || undefined }), { signal }),
  schema: (accountId: string, model: string, signal?: AbortSignal) =>
    api<AiModelSchema>(root(accountId) + '/workers-ai/schema' + query({ model }), { signal }),
};

// =======================================================================================
// AI Gateway
// =======================================================================================

export interface LogFilters {
  provider?: string;
  model?: string;
  success?: boolean;
  cached?: boolean;
  since?: string;
  search?: string;
  page: number;
}

export const aiGatewayKeys = {
  list: (accountId: string) => ['account', accountId, 'ai-gateway'] as const,
  logs: (accountId: string, id: string, filters?: LogFilters) => ['account', accountId, 'ai-gateway', id, 'logs', ...(filters ? [filters] : [])] as const,
  log: (accountId: string, id: string, logId: string) => ['account', accountId, 'ai-gateway', id, 'log', logId] as const,
  url: (accountId: string, id: string, provider: string) => ['account', accountId, 'ai-gateway', id, 'url', provider] as const,
};

export const aiGatewayApi = {
  list: (accountId: string, signal?: AbortSignal) => api<AiGatewayList>(root(accountId) + '/ai-gateway', { signal }),
  create: (accountId: string, input: CreateAiGatewayInput) =>
    api<{ gateway: AiGateway }>(root(accountId) + '/ai-gateway/gateways', { method: 'POST', body: input }),
  update: (accountId: string, id: string, input: UpdateAiGatewayInput) =>
    api<{ gateway: AiGateway }>(gatewayBase(accountId, id), { method: 'PUT', body: input }),
  remove: (accountId: string, id: string) => api<void>(gatewayBase(accountId, id), { method: 'DELETE' }),
  url: (accountId: string, id: string, provider: string, signal?: AbortSignal) =>
    api<{ url: string }>(endpoint(gatewayBase(accountId, id) + '/url', provider), { signal }),
  logs: (accountId: string, id: string, filters: LogFilters, signal?: AbortSignal) =>
    api<AiGatewayLogPage>(gatewayBase(accountId, id) + '/logs' + query({ ...filters }), { signal }),
  log: (accountId: string, id: string, logId: string, signal?: AbortSignal) =>
    api<{ log: AiGatewayLog }>(endpoint(gatewayBase(accountId, id) + '/logs', logId), { signal }),
  body: (accountId: string, id: string, logId: string, part: AiGatewayBodyPart) =>
    api<AiGatewayLogBody>(endpoint(gatewayBase(accountId, id) + '/logs', logId) + '/' + part, { method: 'POST' }),
};
