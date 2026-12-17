import { z } from 'zod';
import { FORMATS, formatted, keyed } from './validation';

/**
 * Cloudflare Queues of an account (`/accounts/{account_id}/queues`): the queues, who produces into them, who consumes
 * them (a Worker, or an HTTP pull client), their backlog, and the messages waiting in them.
 */

export const QUEUE_JURISDICTIONS = ['eu', 'us', 'fedramp'] as const;
export type QueueJurisdiction = (typeof QUEUE_JURISDICTIONS)[number];

export const QUEUE_CONSUMER_TYPES = ['worker', 'http_pull'] as const;
export type QueueConsumerType = (typeof QUEUE_CONSUMER_TYPES)[number];

export const QUEUE_MESSAGE_TYPES = ['text', 'json'] as const;
export type QueueMessageType = (typeof QUEUE_MESSAGE_TYPES)[number];

/** Cloudflare's documented limits; the API schema itself states only the queue settings' ranges. */
export const QUEUE_LIMITS = {
  /** Seconds before a new message is delivered (queue default and per message). */
  deliveryDelay: { min: 0, max: 86_400 },
  /** Seconds an unconsumed message is kept; at most 1 day on the Workers Free plan. */
  retention: { min: 60, max: 1_209_600 },
  batchSize: { min: 1, max: 100 },
  maxRetries: { min: 0, max: 100 },
  /** Seconds before a retried message is offered again. */
  retryDelay: { min: 0, max: 43_200 },
  maxWaitTimeMs: { min: 0, max: 60_000 },
  maxConcurrency: { min: 1, max: 250 },
  visibilityTimeoutMs: { min: 1_000, max: 43_200_000 },
  /** Bytes of one message body. */
  messageBytes: 128 * 1024,
} as const;

/** What Cloudflare applies when a setting is left out. */
export const QUEUE_DEFAULTS = {
  deliveryDelay: 0,
  retention: 345_600,
  batchSize: 10,
  maxRetries: 3,
  retryDelay: 0,
  maxWaitTimeMs: 5_000,
  visibilityTimeoutMs: 30_000,
} as const;

const int = (limits: { min: number; max: number }) => z.number().int().min(limits.min).max(limits.max);

export const QueueNameSchema = z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(63).pipe(formatted('queueName'));

export const CreateQueueSchema = z.object({
  name: QueueNameSchema,
  deliveryDelay: int(QUEUE_LIMITS.deliveryDelay).optional(),
  messageRetentionPeriod: int(QUEUE_LIMITS.retention).optional(),
  jurisdiction: z.enum(QUEUE_JURISDICTIONS).optional(),
}).strict();
export type CreateQueueInput = z.input<typeof CreateQueueSchema>;

/** Delivery settings; fields left out keep their value. */
export const UpdateQueueSettingsSchema = z.object({
  deliveryDelay: int(QUEUE_LIMITS.deliveryDelay).optional(),
  messageRetentionPeriod: int(QUEUE_LIMITS.retention).optional(),
  deliveryPaused: z.boolean().optional(),
}).strict().refine((value) => Object.values(value).some((field) => field !== undefined), { message: 'Nothing to update', ...keyed('nothingToUpdate') });
export type UpdateQueueSettingsInput = z.input<typeof UpdateQueueSettingsSchema>;

/**
 * A consumer: a Worker the queue invokes with batches, or an HTTP pull client that pulls and acknowledges messages
 * itself. Fields that belong to the other kind are ignored. A queue has at most one consumer.
 */
export const QueueConsumerSchema = z.object({
  type: z.enum(QUEUE_CONSUMER_TYPES),
  /** The Worker, for a Worker consumer. */
  scriptName: z.string().trim().max(63).optional(),
  /** Queue that receives messages which ran out of retries; empty for none. */
  deadLetterQueue: z.string().trim().max(63).optional(),
  batchSize: int(QUEUE_LIMITS.batchSize).optional(),
  maxRetries: int(QUEUE_LIMITS.maxRetries).optional(),
  retryDelay: int(QUEUE_LIMITS.retryDelay).optional(),
  /** Worker consumers: how long to wait for a batch to fill. */
  maxWaitTimeMs: int(QUEUE_LIMITS.maxWaitTimeMs).optional(),
  /** Worker consumers: concurrent invocations; null lets Cloudflare scale up to its maximum. */
  maxConcurrency: int(QUEUE_LIMITS.maxConcurrency).nullable().optional(),
  /** HTTP pull consumers: how long a pulled message stays leased. */
  visibilityTimeoutMs: int(QUEUE_LIMITS.visibilityTimeoutMs).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.type === 'worker') {
    if (!value.scriptName) ctx.addIssue({ code: 'custom', path: ['scriptName'], message: 'Choose a Worker', ...keyed('required') });
    else if (!FORMATS.workerName.test(value.scriptName)) ctx.addIssue({ code: 'custom', path: ['scriptName'], message: 'Not a Worker name', params: { format: 'workerName' } });
  }
  if (value.deadLetterQueue && !FORMATS.queueName.test(value.deadLetterQueue)) {
    ctx.addIssue({ code: 'custom', path: ['deadLetterQueue'], message: 'Not a queue name', params: { format: 'queueName' } });
  }
});
export type QueueConsumerInput = z.input<typeof QueueConsumerSchema>;

/** A test message: text as is, or JSON that must parse. */
export const PushQueueMessageSchema = z.object({
  contentType: z.enum(QUEUE_MESSAGE_TYPES),
  body: z.string().max(QUEUE_LIMITS.messageBytes),
  delaySeconds: int(QUEUE_LIMITS.deliveryDelay).optional(),
}).strict().superRefine((value, ctx) => {
  if (new TextEncoder().encode(value.body).byteLength > QUEUE_LIMITS.messageBytes) {
    ctx.addIssue({ code: 'custom', path: ['body'], message: 'A message is at most 128 KB', ...keyed('tooBig') });
  } else if (value.contentType === 'json') {
    try {
      JSON.parse(value.body);
    } catch {
      ctx.addIssue({ code: 'custom', path: ['body'], message: 'Not valid JSON', ...keyed('json') });
    }
  } else if (!value.body) {
    ctx.addIssue({ code: 'custom', path: ['body'], message: 'Enter a message', ...keyed('required') });
  }
});
export type PushQueueMessageInput = z.input<typeof PushQueueMessageSchema>;

/** Look at messages without leasing them. */
export const PeekQueueMessagesSchema = z.object({ batchSize: int(QUEUE_LIMITS.batchSize).default(10) }).strict();

/** Lease messages, as an HTTP pull consumer does: other consumers do not see them until the lease ends. */
export const PullQueueMessagesSchema = z.object({
  batchSize: int(QUEUE_LIMITS.batchSize).default(10),
  visibilityTimeoutMs: int(QUEUE_LIMITS.visibilityTimeoutMs).default(QUEUE_DEFAULTS.visibilityTimeoutMs),
}).strict();

const LeaseId = z.string().min(1).max(4096);

/** Settles pulled messages: acknowledged ones are deleted, retried ones are offered again. */
export const AckQueueMessagesSchema = z.object({
  acks: z.array(LeaseId).max(100).default([]),
  retries: z.array(z.object({ leaseId: LeaseId, delaySeconds: int(QUEUE_LIMITS.retryDelay).optional() }).strict()).max(100).default([]),
}).strict().refine((value) => value.acks.length + value.retries.length > 0, { message: 'Nothing to acknowledge', ...keyed('nothingToUpdate') });
export type AckQueueMessagesInput = z.input<typeof AckQueueMessagesSchema>;

/** Deletes peeked messages by their refs. */
export const RemoveQueueMessagesSchema = z.object({ refs: z.array(z.string().min(1).max(4096)).min(1).max(100) }).strict();

/** Deleting every message cannot be undone: the request has to say so. */
export const PurgeQueueSchema = z.object({ deleteMessagesPermanently: z.literal(true) }).strict();

export interface QueueSettings {
  /** Seconds. */
  deliveryDelay: number;
  deliveryPaused: boolean;
  /** Seconds. */
  messageRetentionPeriod: number;
}

export type QueueProducer = { type: 'worker'; name: string } | { type: 'r2_bucket'; name: string };

export interface QueueConsumer {
  id: string;
  type: QueueConsumerType;
  /** The Worker, for a Worker consumer. */
  scriptName: string | null;
  deadLetterQueue: string | null;
  createdOn: string | null;
  batchSize: number | null;
  maxRetries: number | null;
  retryDelay: number | null;
  maxWaitTimeMs: number | null;
  /** Null: Cloudflare scales automatically. */
  maxConcurrency: number | null;
  visibilityTimeoutMs: number | null;
}

/** Best-effort backlog figures; Cloudflare says they may be approximate. */
export interface QueueMetrics {
  backlogCount: number;
  backlogBytes: number;
  /** Null when there is no backlog or Cloudflare does not know. */
  oldestMessageAt: string | null;
}

export interface Queue {
  id: string;
  name: string;
  createdOn: string | null;
  modifiedOn: string | null;
  jurisdiction: QueueJurisdiction | null;
  settings: QueueSettings;
  producers: QueueProducer[];
  consumers: QueueConsumer[];
  /** Null when the metrics could not be read. */
  metrics: QueueMetrics | null;
}

export interface QueueMessage {
  id: string;
  body: string;
  /** From the message metadata (`CF-Content-Type`): text, json, bytes or v8. */
  contentType: string | null;
  attempts: number;
  timestamp: string | null;
  /** Peeked messages: the handle to delete it with. */
  ref?: string;
  /** Pulled messages: the lease to acknowledge or retry it with. */
  leaseId?: string;
}

/** Messages leased by a pull (`POST …/messages/pull`): acknowledge or retry them before the lease runs out. */
export interface QueuePulledMessages {
  messages: QueueMessage[];
  visibilityTimeoutMs: number;
  backlogCount: number | null;
}

export interface QueuePurgeStatus {
  startedAt: string | null;
  completed: boolean | null;
}
