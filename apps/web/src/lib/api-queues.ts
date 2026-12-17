/**
 * Queues API client (/api/accounts/:accountId/queues): the account's queues with their backlog, consumers, and the
 * message tools. Message bodies come back only from a preview or a pull, never with a list or a detail.
 */
import type {
  CreateQueueInput, PushQueueMessageInput, Queue, QueueConsumer, QueueConsumerInput, QueueMessage, QueueMetrics, QueuePurgeStatus,
  UpdateQueueSettingsInput,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { Queue, QueueConsumer, QueueMessage, QueueMetrics };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/queues';
const queueBase = (accountId: string, queueId: string) => endpoint(base(accountId), queueId);

export const queueKeys = {
  list: (accountId: string) => ['account', accountId, 'queues'] as const,
  /** Under the list's key, so refreshing the list refreshes it too. */
  detail: (accountId: string, queueId: string) => ['account', accountId, 'queues', queueId] as const,
};

export interface PulledMessages {
  messages: QueueMessage[];
  visibilityTimeoutMs: number;
  backlogCount: number | null;
}

export const queuesApi = {
  list: (accountId: string, signal?: AbortSignal) => api<{ queues: Queue[] }>(base(accountId), { signal }),
  get: (accountId: string, queueId: string, signal?: AbortSignal) => api<{ queue: Queue }>(queueBase(accountId, queueId), { signal }),
  create: (accountId: string, input: CreateQueueInput) => api<{ queue: Queue }>(base(accountId), { method: 'POST', body: input }),
  update: (accountId: string, queueId: string, input: UpdateQueueSettingsInput) =>
    api<{ queue: Queue }>(queueBase(accountId, queueId), { method: 'PATCH', body: input }),
  remove: (accountId: string, queueId: string) => api<void>(queueBase(accountId, queueId), { method: 'DELETE' }),
  purge: (accountId: string, queueId: string) =>
    api<{ status: QueuePurgeStatus }>(queueBase(accountId, queueId) + '/purge', { method: 'POST', body: { deleteMessagesPermanently: true } }),

  addConsumer: (accountId: string, queueId: string, input: QueueConsumerInput) =>
    api<{ consumer: QueueConsumer }>(queueBase(accountId, queueId) + '/consumers', { method: 'POST', body: input }),
  updateConsumer: (accountId: string, queueId: string, consumerId: string, input: QueueConsumerInput) =>
    api<{ consumer: QueueConsumer }>(endpoint(queueBase(accountId, queueId) + '/consumers', consumerId), { method: 'PUT', body: input }),
  removeConsumer: (accountId: string, queueId: string, consumerId: string) =>
    api<void>(endpoint(queueBase(accountId, queueId) + '/consumers', consumerId), { method: 'DELETE' }),

  send: (accountId: string, queueId: string, input: PushQueueMessageInput) =>
    api<{ metrics: QueueMetrics | null }>(queueBase(accountId, queueId) + '/messages', { method: 'POST', body: input }),
  peek: (accountId: string, queueId: string, batchSize: number) =>
    api<{ messages: QueueMessage[] }>(queueBase(accountId, queueId) + '/messages/peek', { method: 'POST', body: { batchSize } }),
  removeMessages: (accountId: string, queueId: string, refs: string[]) =>
    api<{ removed: number; warnings: string[] }>(queueBase(accountId, queueId) + '/messages/remove', { method: 'POST', body: { refs } }),
  pull: (accountId: string, queueId: string, batchSize: number, visibilityTimeoutMs: number) =>
    api<PulledMessages>(queueBase(accountId, queueId) + '/messages/pull', { method: 'POST', body: { batchSize, visibilityTimeoutMs } }),
  ack: (accountId: string, queueId: string, input: { acks?: string[]; retries?: Array<{ leaseId: string; delaySeconds?: number }> }) =>
    api<{ acked: number; retried: number; warnings: string[] }>(queueBase(accountId, queueId) + '/messages/ack', { method: 'POST', body: input }),
};
