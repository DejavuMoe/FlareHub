/**
 * Worker versions, gradual deployments and analytics (`/api/accounts/:accountId/worker-versions/:scriptName`). The
 * version and deployment lists come from the compute client (`computeApi.versions`, `computeApi.workerDeployments`).
 */
import type {
  CreateWorkerDeploymentInput, WorkerAnalytics, WorkerAnalyticsRange, WorkerDeploymentView, WorkerVersionDetail,
} from '@flarehub/shared';
import { api, endpoint } from './api';
import { computeKeys } from './api-compute';

export type { WorkerAnalytics, WorkerAnalyticsRange, WorkerVersionDetail };

const base = (accountId: string, name: string) => endpoint(endpoint('/accounts', accountId) + '/worker-versions', name);

export const workerVersionKeys = {
  version: (accountId: string, name: string, versionId: string) => computeKeys.worker(accountId, name, 'version', versionId),
  analytics: (accountId: string, name: string, range: WorkerAnalyticsRange) => computeKeys.worker(accountId, name, 'analytics', range),
};

export const workerVersionApi = {
  version: (accountId: string, name: string, versionId: string, signal?: AbortSignal) =>
    api<{ version: WorkerVersionDetail }>(endpoint(base(accountId, name) + '/versions', versionId), { signal }),
  deploy: (accountId: string, name: string, input: CreateWorkerDeploymentInput) =>
    api<{ deployment: WorkerDeploymentView }>(base(accountId, name) + '/deployments', { method: 'POST', body: input }),
  analytics: (accountId: string, name: string, range: WorkerAnalyticsRange, signal?: AbortSignal) =>
    api<WorkerAnalytics>(base(accountId, name) + '/analytics?range=' + range, { signal }),
};
