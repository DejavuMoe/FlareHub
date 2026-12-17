import type {
  CreateQueueInput, Queue, QueueConsumer, QueueConsumerInput, QueueJurisdiction, QueueMessage, QueueMetrics, QueueProducer,
  QueuePurgeStatus, UpdateQueueSettingsInput,
} from '@flarehub/shared';
import {
  AckQueueMessagesSchema, CreateQueueSchema, PeekQueueMessagesSchema, PullQueueMessagesSchema, PushQueueMessageSchema, QUEUE_DEFAULTS,
  QUEUE_JURISDICTIONS, QueueConsumerSchema, RemoveQueueMessagesSchema, UpdateQueueSettingsSchema,
} from '@flarehub/shared';
import type { z } from 'zod';
import { CloudflareApiError, cfFetch, cfFetchAll } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Cloudflare Queues (`/accounts/{account_id}/queues`): queues with their producers, consumers and backlog, consumer
 * changes, and the message tools: send a test message, peek (look without leasing), pull and acknowledge as an HTTP
 * pull consumer, delete peeked messages, purge everything. Message bodies are the account's data, so every message
 * read goes through `auditedWrite` like a write does, and the routes need write access for it.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {});
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;

const queuesPath = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/queues${suffix}`);
const queuePath = (ctx: AccountContext, queueId: string, suffix = '') => queuesPath(ctx, `/${encodeURIComponent(queueId)}${suffix}`);

// =======================================================================================
// Serializers
// =======================================================================================

export function serializeConsumer(raw: unknown): QueueConsumer | null {
  const r = obj(raw);
  const id = str(r.consumer_id);
  if (!id) return null;
  const settings = obj(r.settings);
  const type = r.type === 'http_pull' ? 'http_pull' : 'worker';
  return {
    id,
    type,
    scriptName: type === 'worker' ? str(r.script_name) ?? str(r.script) : null,
    deadLetterQueue: str(r.dead_letter_queue),
    createdOn: str(r.created_on),
    batchSize: num(settings.batch_size),
    maxRetries: num(settings.max_retries),
    retryDelay: num(settings.retry_delay),
    maxWaitTimeMs: type === 'worker' ? num(settings.max_wait_time_ms) : null,
    maxConcurrency: type === 'worker' ? num(settings.max_concurrency) : null,
    visibilityTimeoutMs: type === 'http_pull' ? num(settings.visibility_timeout_ms) : null,
  };
}

function serializeProducer(raw: unknown): QueueProducer | null {
  const r = obj(raw);
  if (r.type === 'r2_bucket') return str(r.bucket_name) ? { type: 'r2_bucket', name: str(r.bucket_name)! } : null;
  const script = str(r.script) ?? str(r.name);
  return script ? { type: 'worker', name: script } : null;
}

export function serializeMetrics(raw: unknown): QueueMetrics | null {
  const r = obj(raw);
  const count = num(r.backlog_count);
  if (count === null) return null;
  const oldest = num(r.oldest_message_timestamp_ms);
  return { backlogCount: count, backlogBytes: num(r.backlog_bytes) ?? 0, oldestMessageAt: count > 0 && oldest ? new Date(oldest).toISOString() : null };
}

export function serializeQueue(raw: unknown, metrics: QueueMetrics | null = null): Queue | null {
  const r = obj(raw);
  const id = str(r.queue_id);
  if (!id) return null;
  const settings = obj(r.settings);
  return {
    id,
    name: str(r.queue_name) ?? id,
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
    jurisdiction: (QUEUE_JURISDICTIONS as readonly unknown[]).includes(r.jurisdiction) ? (r.jurisdiction as QueueJurisdiction) : null,
    settings: {
      deliveryDelay: num(settings.delivery_delay) ?? QUEUE_DEFAULTS.deliveryDelay,
      deliveryPaused: settings.delivery_paused === true,
      messageRetentionPeriod: num(settings.message_retention_period) ?? QUEUE_DEFAULTS.retention,
    },
    producers: (Array.isArray(r.producers) ? r.producers : []).map(serializeProducer).filter((p): p is QueueProducer => p !== null),
    consumers: (Array.isArray(r.consumers) ? r.consumers : []).map(serializeConsumer).filter((c): c is QueueConsumer => c !== null),
    metrics,
  };
}

function serializeMessage(raw: unknown): QueueMessage | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  const metadata = obj(r.metadata);
  const timestamp = num(r.timestamp_ms);
  return {
    id,
    body: typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? ''),
    contentType: str(metadata['CF-Content-Type']),
    attempts: num(r.attempts) ?? 0,
    timestamp: timestamp ? new Date(timestamp).toISOString() : null,
    ...(str(r.ref) ? { ref: str(r.ref)! } : {}),
    ...(str(r.lease_id) ? { leaseId: str(r.lease_id)! } : {}),
  };
}

// =======================================================================================
// Reads
// =======================================================================================

/** Runs `fn` over `items`, at most `limit` at a time, keeping the order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** The backlog of one queue, or null when Cloudflare cannot say (the list still shows the queue). */
async function readMetrics(ctx: AccountContext, queueId: string): Promise<QueueMetrics | null> {
  try {
    return serializeMetrics((await cfFetch<unknown>(ctx.auth, queuePath(ctx, queueId, '/metrics'), { priority: ctx.priority })).result);
  } catch {
    return null;
  }
}

async function rawQueues(ctx: AccountContext): Promise<unknown[]> {
  return cfFetchAll<unknown>(ctx.auth, queuesPath(ctx), { priority: ctx.priority, perPage: 100, maxPages: 10 });
}

/** Backlog is read per queue; past this many queues the list leaves it out (a queue's detail still has it). */
export const LIST_METRICS_LIMIT = 50;

/** Every queue of the account with its backlog, oldest first as Cloudflare lists them. */
export async function listQueues(ctx: AccountContext): Promise<Queue[]> {
  const queues = (await rawQueues(ctx)).map((raw) => serializeQueue(raw)).filter((queue): queue is Queue => queue !== null);
  const metrics = await mapLimit(queues.slice(0, LIST_METRICS_LIMIT), 4, (queue) => readMetrics(ctx, queue.id));
  return queues.map((queue, index) => ({ ...queue, metrics: metrics[index] ?? null }));
}

/** Queue ids and names only, for pickers (R2 event notifications). */
export async function listQueueNames(ctx: AccountContext): Promise<Array<{ id: string; name: string }>> {
  return (await rawQueues(ctx)).map((raw) => serializeQueue(raw)).filter((queue): queue is Queue => queue !== null)
    .map(({ id, name }) => ({ id, name }));
}

const notFound = (err: unknown) => err instanceof CloudflareApiError && err.status === 404;

async function readQueue(ctx: AccountContext, queueId: string): Promise<Queue> {
  try {
    const queue = serializeQueue((await cfFetch<unknown>(ctx.auth, queuePath(ctx, queueId), { priority: ctx.priority })).result);
    if (queue) return queue;
  } catch (err) {
    if (notFound(err)) throw new ApiError(404, 'Queue not found');
    throw err;
  }
  throw new ApiError(404, 'Queue not found');
}

export async function getQueue(ctx: AccountContext, queueId: string): Promise<Queue> {
  const queue = await readQueue(ctx, queueId);
  return { ...queue, metrics: await readMetrics(ctx, queueId) };
}

/** The last purge of a queue: when it started and whether it has finished. */
export async function getPurgeStatus(ctx: AccountContext, queueId: string): Promise<QueuePurgeStatus> {
  try {
    const r = obj((await cfFetch<unknown>(ctx.auth, queuePath(ctx, queueId, '/purge'), { priority: ctx.priority })).result);
    const completed = r.completed === true || r.completed === 'true' ? true : r.completed === false || r.completed === 'false' ? false : null;
    return { startedAt: str(r.started_at), completed };
  } catch (err) {
    if (notFound(err)) return { startedAt: null, completed: null };
    throw err;
  }
}

// =======================================================================================
// Queue writes
// =======================================================================================

const duration = (seconds: number) => (seconds % 86_400 === 0 ? `${seconds / 86_400}d` : seconds % 3_600 === 0 ? `${seconds / 3_600}h`
  : seconds % 60 === 0 ? `${seconds / 60}m` : `${seconds}s`);

export async function createQueue(ctx: AccountContext, actor: Actor, input: CreateQueueInput): Promise<Queue> {
  const parsed = CreateQueueSchema.parse(input);
  const settings = {
    ...(parsed.deliveryDelay !== undefined ? { delivery_delay: parsed.deliveryDelay } : {}),
    ...(parsed.messageRetentionPeriod !== undefined ? { message_retention_period: parsed.messageRetentionPeriod } : {}),
  };
  const details = [
    parsed.jurisdiction && `jurisdiction ${parsed.jurisdiction}`,
    parsed.deliveryDelay !== undefined && `delivery delay ${duration(parsed.deliveryDelay)}`,
    parsed.messageRetentionPeriod !== undefined && `retention ${duration(parsed.messageRetentionPeriod)}`,
  ].filter(Boolean).join(', ');
  return auditedWrite(
    { actor, action: 'queues.queue.create', targetScope: scope(ctx), summary: `Created queue ${parsed.name}${details ? ` (${details})` : ''}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, queuesPath(ctx), {
        priority: ctx.priority, method: 'POST',
        body: { queue_name: parsed.name, ...(parsed.jurisdiction ? { jurisdiction: parsed.jurisdiction } : {}), ...(Object.keys(settings).length ? { settings } : {}) },
      });
      const queue = serializeQueue(res.result, { backlogCount: 0, backlogBytes: 0, oldestMessageAt: null });
      if (!queue) throw new ApiError(502, 'Cloudflare did not return the new queue');
      return queue;
    }
  );
}

/** Changes delivery settings with PATCH, so the queue's name, producers and consumers stay as they are. */
export async function updateQueueSettings(ctx: AccountContext, actor: Actor, queueId: string, input: UpdateQueueSettingsInput): Promise<Queue> {
  const current = await readQueue(ctx, queueId);
  const parsed = UpdateQueueSettingsSchema.parse(input);
  const next = {
    delivery_delay: parsed.deliveryDelay ?? current.settings.deliveryDelay,
    message_retention_period: parsed.messageRetentionPeriod ?? current.settings.messageRetentionPeriod,
    delivery_paused: parsed.deliveryPaused ?? current.settings.deliveryPaused,
  };
  const changes = [
    next.delivery_paused !== current.settings.deliveryPaused && (next.delivery_paused ? 'delivery paused' : 'delivery resumed'),
    next.delivery_delay !== current.settings.deliveryDelay && `delivery delay ${duration(next.delivery_delay)}`,
    next.message_retention_period !== current.settings.messageRetentionPeriod && `retention ${duration(next.message_retention_period)}`,
  ].filter(Boolean).join('; ') || 'no visible change';
  return auditedWrite(
    { actor, action: 'queues.queue.update', targetScope: scope(ctx), summary: `Queue ${current.name}: ${changes}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, queuePath(ctx, queueId), { priority: ctx.priority, method: 'PATCH', body: { settings: next } });
      const queue = serializeQueue(res.result) ?? { ...current, settings: { deliveryDelay: next.delivery_delay, messageRetentionPeriod: next.message_retention_period, deliveryPaused: next.delivery_paused } };
      return { ...queue, metrics: await readMetrics(ctx, queueId) };
    }
  );
}

/** Deletes the queue and every message still in it. */
export async function deleteQueue(ctx: AccountContext, actor: Actor, queueId: string): Promise<void> {
  const current = await readQueue(ctx, queueId);
  const metrics = await readMetrics(ctx, queueId);
  const backlog = metrics ? `, ${metrics.backlogCount} message${metrics.backlogCount === 1 ? '' : 's'} in it` : '';
  await auditedWrite(
    { actor, action: 'queues.queue.delete', targetScope: scope(ctx), summary: `Deleted queue ${current.name} (${queueId})${backlog}`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, queuePath(ctx, queueId), { priority: ctx.priority, method: 'DELETE' })
  );
}

/** Starts deleting every message of the queue; Cloudflare finishes it in the background. */
export async function purgeQueue(ctx: AccountContext, actor: Actor, queueId: string): Promise<QueuePurgeStatus> {
  const current = await readQueue(ctx, queueId);
  const metrics = await readMetrics(ctx, queueId);
  const backlog = metrics ? ` (${metrics.backlogCount} message${metrics.backlogCount === 1 ? '' : 's'})` : '';
  await auditedWrite(
    { actor, action: 'queues.queue.purge', targetScope: scope(ctx), summary: `Purged every message of queue ${current.name}${backlog}`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, queuePath(ctx, queueId, '/purge'), { priority: ctx.priority, method: 'POST', body: { delete_messages_permanently: true } })
  );
  return getPurgeStatus(ctx, queueId);
}

// =======================================================================================
// Consumers
// =======================================================================================

function consumerBody(input: z.output<typeof QueueConsumerSchema>) {
  const shared = {
    ...(input.batchSize !== undefined ? { batch_size: input.batchSize } : {}),
    ...(input.maxRetries !== undefined ? { max_retries: input.maxRetries } : {}),
    ...(input.retryDelay !== undefined ? { retry_delay: input.retryDelay } : {}),
  };
  const dlq = input.deadLetterQueue ? { dead_letter_queue: input.deadLetterQueue } : {};
  if (input.type === 'http_pull') {
    return { type: 'http_pull', ...dlq, settings: { ...shared, ...(input.visibilityTimeoutMs !== undefined ? { visibility_timeout_ms: input.visibilityTimeoutMs } : {}) } };
  }
  return {
    type: 'worker', script_name: input.scriptName, ...dlq,
    settings: {
      ...shared,
      ...(input.maxWaitTimeMs !== undefined ? { max_wait_time_ms: input.maxWaitTimeMs } : {}),
      ...(input.maxConcurrency !== undefined ? { max_concurrency: input.maxConcurrency } : {}),
    },
  };
}

const consumerLabel = (input: { type: string; scriptName?: string | null }) => (input.type === 'worker' ? `Worker ${input.scriptName}` : 'HTTP pull consumer');

function checkDeadLetterQueue(queue: Queue, input: z.output<typeof QueueConsumerSchema>) {
  if (input.deadLetterQueue && input.deadLetterQueue === queue.name) {
    throw new ApiError(400, 'A queue cannot be its own dead letter queue', {
      issues: [{ path: 'deadLetterQueue', code: 'custom', message: 'A queue cannot be its own dead letter queue', params: { key: 'ownDeadLetterQueue' } }],
    });
  }
}

export async function createConsumer(ctx: AccountContext, actor: Actor, queueId: string, input: QueueConsumerInput): Promise<QueueConsumer> {
  const queue = await readQueue(ctx, queueId);
  const parsed = QueueConsumerSchema.parse(input);
  checkDeadLetterQueue(queue, parsed);
  return auditedWrite(
    {
      actor, action: 'queues.consumer.create', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Queue ${queue.name}: added ${consumerLabel(parsed)}${parsed.deadLetterQueue ? `, dead letter queue ${parsed.deadLetterQueue}` : ''}`,
    },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, queuePath(ctx, queueId, '/consumers'), { priority: ctx.priority, method: 'POST', body: consumerBody(parsed) });
      const consumer = serializeConsumer(res.result);
      if (!consumer) throw new ApiError(502, 'Cloudflare did not return the new consumer');
      return consumer;
    }
  );
}

function findConsumer(queue: Queue, consumerId: string): QueueConsumer {
  const consumer = queue.consumers.find((candidate) => candidate.id === consumerId);
  if (!consumer) throw new ApiError(404, 'Consumer not found');
  return consumer;
}

/** PUT replaces the consumer; its kind cannot change. */
export async function updateConsumer(ctx: AccountContext, actor: Actor, queueId: string, consumerId: string, input: QueueConsumerInput): Promise<QueueConsumer> {
  const queue = await readQueue(ctx, queueId);
  const current = findConsumer(queue, consumerId);
  const parsed = QueueConsumerSchema.parse(input);
  if (parsed.type !== current.type) throw new ApiError(400, 'A consumer cannot change between a Worker and HTTP pull; remove it and add a new one');
  checkDeadLetterQueue(queue, parsed);
  const changes = [
    parsed.type === 'worker' && parsed.scriptName !== current.scriptName && `Worker ${parsed.scriptName}`,
    parsed.batchSize !== undefined && parsed.batchSize !== current.batchSize && `batch size ${parsed.batchSize}`,
    parsed.maxRetries !== undefined && parsed.maxRetries !== current.maxRetries && `max retries ${parsed.maxRetries}`,
    parsed.retryDelay !== undefined && parsed.retryDelay !== current.retryDelay && `retry delay ${parsed.retryDelay}s`,
    parsed.maxWaitTimeMs !== undefined && parsed.type === 'worker' && parsed.maxWaitTimeMs !== current.maxWaitTimeMs && `max wait ${parsed.maxWaitTimeMs}ms`,
    parsed.maxConcurrency !== undefined && parsed.type === 'worker' && parsed.maxConcurrency !== current.maxConcurrency && `max concurrency ${parsed.maxConcurrency ?? 'automatic'}`,
    parsed.visibilityTimeoutMs !== undefined && parsed.type === 'http_pull' && parsed.visibilityTimeoutMs !== current.visibilityTimeoutMs && `visibility timeout ${parsed.visibilityTimeoutMs}ms`,
    (parsed.deadLetterQueue || null) !== current.deadLetterQueue && `dead letter queue ${parsed.deadLetterQueue || 'none'}`,
  ].filter(Boolean).join('; ') || 'no visible change';
  return auditedWrite(
    { actor, action: 'queues.consumer.update', targetScope: scope(ctx), summary: `Queue ${queue.name}, ${consumerLabel(current)}: ${changes}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, queuePath(ctx, queueId, `/consumers/${encodeURIComponent(consumerId)}`), {
        priority: ctx.priority, method: 'PUT', body: consumerBody(parsed),
      });
      return serializeConsumer(res.result) ?? current;
    }
  );
}

export async function deleteConsumer(ctx: AccountContext, actor: Actor, queueId: string, consumerId: string): Promise<void> {
  const queue = await readQueue(ctx, queueId);
  const current = findConsumer(queue, consumerId);
  await auditedWrite(
    { actor, action: 'queues.consumer.delete', targetScope: scope(ctx), summary: `Queue ${queue.name}: removed ${consumerLabel(current)}`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, queuePath(ctx, queueId, `/consumers/${encodeURIComponent(consumerId)}`), { priority: ctx.priority, method: 'DELETE' })
  );
}

// =======================================================================================
// Messages
// =======================================================================================

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Sends one message; the summary names its type and size, never its content. */
export async function pushMessage(ctx: AccountContext, actor: Actor, queueId: string, input: unknown): Promise<{ metrics: QueueMetrics | null }> {
  const queue = await readQueue(ctx, queueId);
  const parsed = PushQueueMessageSchema.parse(input);
  const bytes = new TextEncoder().encode(parsed.body).byteLength;
  return auditedWrite(
    {
      actor, action: 'queues.message.send', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Sent a ${parsed.contentType} test message (${bytes} bytes) to queue ${queue.name}${parsed.delaySeconds ? `, delayed ${parsed.delaySeconds}s` : ''}`,
    },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, queuePath(ctx, queueId, '/messages'), {
        priority: ctx.priority, method: 'POST',
        body: {
          content_type: parsed.contentType,
          body: parsed.contentType === 'json' ? JSON.parse(parsed.body) : parsed.body,
          ...(parsed.delaySeconds ? { delay_seconds: parsed.delaySeconds } : {}),
        },
      });
      return { metrics: serializeMetrics(obj(obj(res.result).metadata).metrics) ?? (await readMetrics(ctx, queueId)) };
    }
  );
}

const messages = (result: unknown) => (Array.isArray(obj(result).messages) ? (obj(result).messages as unknown[]) : [])
  .map(serializeMessage).filter((message): message is QueueMessage => message !== null);

/** Looks at the next messages without leasing them: consumers keep receiving them as usual. Audited, as bodies are data. */
export async function peekMessages(ctx: AccountContext, actor: Actor, queueId: string, input: unknown): Promise<{ messages: QueueMessage[] }> {
  const queue = await readQueue(ctx, queueId);
  const parsed = PeekQueueMessagesSchema.parse(input);
  return auditedWrite(
    { actor, action: 'queues.message.peek', targetScope: scope(ctx), summary: `Previewed up to ${plural(parsed.batchSize, 'message')} of queue ${queue.name}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, queuePath(ctx, queueId, '/messages/peek'), { priority: ctx.priority, method: 'POST', body: { batch_size: parsed.batchSize } });
      return { messages: messages(res.result) };
    }
  );
}

/** Deletes peeked messages by ref; Cloudflare does not count this as delivery. */
export async function removeMessages(ctx: AccountContext, actor: Actor, queueId: string, input: unknown): Promise<{ removed: number; warnings: string[] }> {
  const queue = await readQueue(ctx, queueId);
  const parsed = RemoveQueueMessagesSchema.parse(input);
  return auditedWrite(
    { actor, action: 'queues.message.delete', targetScope: scope(ctx), summary: `Deleted ${plural(parsed.refs.length, 'previewed message')} from queue ${queue.name}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, queuePath(ctx, queueId, '/messages/purge'), {
        priority: ctx.priority, method: 'POST', body: { refs: parsed.refs.map((ref) => ({ ref })) },
      });
      const result = obj(res.result);
      const warnings = [...Object.values(obj(result.warnings)), ...(Array.isArray(result.errors) ? result.errors.map((e) => obj(e).message) : [])]
        .filter((w): w is string => typeof w === 'string');
      return { removed: Math.max(0, parsed.refs.length - warnings.length), warnings };
    }
  );
}

/**
 * Leases messages as an HTTP pull consumer: until each is acknowledged, retried or its lease runs out, no other
 * consumer receives it, and the pull counts as a delivery attempt.
 */
export async function pullMessages(ctx: AccountContext, actor: Actor, queueId: string, input: unknown): Promise<{ messages: QueueMessage[]; visibilityTimeoutMs: number; backlogCount: number | null }> {
  const queue = await readQueue(ctx, queueId);
  const parsed = PullQueueMessagesSchema.parse(input);
  return auditedWrite(
    {
      actor, action: 'queues.message.pull', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Pulled up to ${plural(parsed.batchSize, 'message')} from queue ${queue.name}, leased for ${Math.round(parsed.visibilityTimeoutMs / 1000)}s`,
    },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, queuePath(ctx, queueId, '/messages/pull'), {
        priority: ctx.priority, method: 'POST', body: { batch_size: parsed.batchSize, visibility_timeout_ms: parsed.visibilityTimeoutMs },
      });
      return { messages: messages(res.result), visibilityTimeoutMs: parsed.visibilityTimeoutMs, backlogCount: num(obj(res.result).message_backlog_count) };
    }
  );
}

/** Settles pulled messages: acknowledged ones are deleted, retried ones are offered again (after a delay). */
export async function ackMessages(ctx: AccountContext, actor: Actor, queueId: string, input: unknown): Promise<{ acked: number; retried: number; warnings: string[] }> {
  const queue = await readQueue(ctx, queueId);
  const parsed = AckQueueMessagesSchema.parse(input);
  const parts = [parsed.acks.length && `acknowledged ${plural(parsed.acks.length, 'message')}`, parsed.retries.length && `retried ${plural(parsed.retries.length, 'message')}`].filter(Boolean);
  return auditedWrite(
    { actor, action: 'queues.message.ack', targetScope: scope(ctx), summary: `Queue ${queue.name}: ${parts.join(', ')}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, queuePath(ctx, queueId, '/messages/ack'), {
        priority: ctx.priority, method: 'POST',
        body: {
          acks: parsed.acks.map((lease_id) => ({ lease_id })),
          retries: parsed.retries.map((retry) => ({ lease_id: retry.leaseId, ...(retry.delaySeconds !== undefined ? { delay_seconds: retry.delaySeconds } : {}) })),
        },
      });
      const result = obj(res.result);
      return {
        acked: num(result.ackCount) ?? 0,
        retried: num(result.retryCount) ?? 0,
        warnings: Object.values(obj(result.warnings)).filter((w): w is string => typeof w === 'string'),
      };
    }
  );
}
