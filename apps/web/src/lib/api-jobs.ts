/** Bulk jobs of every kind (/api/bulk-jobs): the global job view. */
import { api, endpoint, qs, type BulkJob, type BulkJobStatus } from './api';

export type JobFilter = 'all' | 'active' | 'finished';

export interface JobSummary {
  id: string;
  kind: string;
  blueprintId: string | null;
  status: BulkJobStatus;
  totalItems: number;
  okItems: number;
  failedItems: number;
  skippedItems: number;
  params: Record<string, unknown>;
  createdBy?: string | null;
  createdByName: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export const jobKeys = {
  list: (filter: JobFilter) => ['bulk-jobs', 'list', filter] as const,
  detail: (jobId: string) => ['bulk-jobs', jobId] as const,
};

export const jobsApi = {
  list: (filter: JobFilter, signal?: AbortSignal) =>
    api<{ jobs: JobSummary[] }>('/bulk-jobs' + qs({ status: filter === 'all' ? undefined : filter, limit: 100 }), { signal }),
  get: (jobId: string, signal?: AbortSignal) => api<BulkJob>(endpoint('/bulk-jobs', jobId), { signal }),
};
