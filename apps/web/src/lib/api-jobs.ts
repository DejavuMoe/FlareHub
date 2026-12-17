/** Bulk jobs of every kind (/api/bulk-jobs): the global job view. */
import type { BulkJobSummary } from '@flarehub/shared';
import { api, endpoint, qs, type BulkJob } from './api';

export type { BulkJobSummary as JobSummary } from '@flarehub/shared';

export type JobFilter = 'all' | 'active' | 'finished';

export const jobKeys = {
  list: (filter: JobFilter) => ['bulk-jobs', 'list', filter] as const,
  detail: (jobId: string) => ['bulk-jobs', jobId] as const,
};

export const jobsApi = {
  list: (filter: JobFilter, signal?: AbortSignal) =>
    api<{ jobs: BulkJobSummary[] }>('/bulk-jobs' + qs({ status: filter === 'all' ? undefined : filter, limit: 100 }), { signal }),
  get: (jobId: string, signal?: AbortSignal) => api<BulkJob>(endpoint('/bulk-jobs', jobId), { signal }),
};
