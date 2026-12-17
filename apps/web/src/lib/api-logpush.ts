/**
 * Logpush API client: jobs of a zone (/api/zones/:zoneId/logpush) or an account (/api/accounts/:accountId/logpush),
 * with destination checks and ownership challenges. Destinations always come back redacted.
 */
import type {
  CreateLogpushJobInput, LogpushDestinationCheck, LogpushField, LogpushJob, LogpushJobList, LogpushScope, UpdateLogpushJobInput,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { LogpushJob, LogpushJobList, LogpushField, LogpushDestinationCheck, LogpushScope };

/** A zone or an account, the two places jobs live. */
export interface LogpushOwner {
  scope: LogpushScope;
  id: string;
}

const base = (owner: LogpushOwner) => endpoint(owner.scope === 'zone' ? '/zones' : '/accounts', owner.id) + '/logpush';

export const logpushKeys = {
  jobs: (owner: LogpushOwner) => [owner.scope, owner.id, 'logpush'] as const,
  fields: (owner: LogpushOwner, dataset: string) => [owner.scope, owner.id, 'logpush', 'fields', dataset] as const,
};

export const logpushApi = {
  list: (owner: LogpushOwner, signal?: AbortSignal) => api<LogpushJobList>(base(owner), { signal }),
  fields: (owner: LogpushOwner, dataset: string, signal?: AbortSignal) =>
    api<{ fields: LogpushField[] }>(endpoint(base(owner) + '/datasets', dataset) + '/fields', { signal }),
  checkDestination: (owner: LogpushOwner, destination: string) =>
    api<LogpushDestinationCheck>(base(owner) + '/destination/check', { method: 'POST', body: { destination } }),
  requestOwnership: (owner: LogpushOwner, destination: string) =>
    api<{ filename: string | null; message: string | null; valid: boolean }>(base(owner) + '/ownership', { method: 'POST', body: { destination } }),
  validateOwnership: (owner: LogpushOwner, destination: string, challenge: string) =>
    api<{ valid: boolean }>(base(owner) + '/ownership/validate', { method: 'POST', body: { destination, challenge } }),
  create: (owner: LogpushOwner, input: CreateLogpushJobInput) => api<{ job: LogpushJob }>(base(owner) + '/jobs', { method: 'POST', body: input }),
  update: (owner: LogpushOwner, id: number, input: UpdateLogpushJobInput) =>
    api<{ job: LogpushJob }>(endpoint(base(owner) + '/jobs', String(id)), { method: 'PUT', body: input }),
  remove: (owner: LogpushOwner, id: number) => api<void>(endpoint(base(owner) + '/jobs', String(id)), { method: 'DELETE' }),
};

/** Where the zone's Instant Logs stream is read from (text/event-stream). */
export const instantLogsUrl = (zoneId: string, query: URLSearchParams) => `/api${endpoint('/zones', zoneId)}/logpush/instant-logs/stream?${query}`;
