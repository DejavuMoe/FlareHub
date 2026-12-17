import type { DemoAccount } from './data';
import { demoWorkerScripts } from './fake-compute';
import { fail, page, route, type FakeRequest } from './router';
import { clone, hex, isoAgo, ms, newId, NOW, nowIso, rng } from './util';

// ---------------------------------------------------------------------------------------
// Cloudflare Queues (`/accounts/{account_id}/queues`): queues, consumers, messages, metrics and purges.
//
// Northwind has `order-events` (the storefront and the carrier webhooks produce, `order-webhooks` consumes, poison
// messages go to `order-events-dlq`), `order-events-dlq` (read by an HTTP pull client) and `r2-log-events` (fed by the
// `northwind-logs` bucket's event notifications, consumed by `nightly-reports`). Aurora has `media-ingest`, with a
// backlog and no consumer yet; Kite has none and is on the Workers Free plan, where retention is capped at a day.
// Producers are read from the Workers' queue bindings and the R2 event notifications, as Cloudflare derives them.
// Peeking leaves messages alone; pulling leases them; acknowledging deletes them; a purge empties the queue.
// Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface Message {
  id: string;
  body: string;
  contentType: 'text' | 'json';
  attempts: number;
  timestampMs: number;
  /** Not delivered before this time (delay). */
  visibleAtMs: number;
  lease: { id: string; untilMs: number } | null;
  ref: string;
}

interface Consumer {
  consumer_id: string;
  type: 'worker' | 'http_pull';
  script_name?: string;
  dead_letter_queue: string;
  created_on: string;
  settings: Record<string, number | null>;
}

export interface FakeQueue {
  queue_id: string;
  queue_name: string;
  created_on: string;
  modified_on: string;
  jurisdiction?: string;
  settings: { delivery_delay: number; delivery_paused: boolean; message_retention_period: number };
  consumers: Consumer[];
  messages: Message[];
  purge: { started_at: string; completed: string } | null;
}

const store = new Map<string, FakeQueue[]>();
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_MESSAGE_BYTES = 128 * 1024;
const FREE_RETENTION = 86_400;
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** Accounts on the Workers Free plan (retention at most a day). */
const workersFree = (account: DemoAccount) => account.key === 'kite';

function message(seed: string, body: unknown, ageMs: number, attempts = 0): Message {
  const contentType = typeof body === 'string' ? 'text' : 'json';
  const timestampMs = NOW - ageMs;
  return {
    id: hex(`queue-message:${seed}`), body: typeof body === 'string' ? body : JSON.stringify(body), contentType, attempts,
    timestampMs, visibleAtMs: timestampMs, lease: null, ref: `ref_${hex(`queue-message-ref:${seed}`, 48)}`,
  };
}

const STATUSES = ['paid', 'packed', 'shipped', 'out_for_delivery', 'delivered'] as const;
const CARRIERS = ['dhl', 'ups', 'fedex', 'royal-mail'] as const;

/** Order status events waiting for `order-webhooks`: a steady stream from the last ~40 minutes. */
function orderEvents(): Message[] {
  const next = rng('queue:order-events');
  return Array.from({ length: 42 }, (_, i) => {
    const orderId = `NW-${10_480 + Math.floor(next() * 400)}`;
    const status = STATUSES[Math.floor(next() * STATUSES.length)]!;
    const body = {
      type: 'order.status', orderId, status, carrier: CARRIERS[Math.floor(next() * CARRIERS.length)],
      tracking: `1Z${hex(`tracking:${i}`, 12).toUpperCase()}`, at: isoAgo(ms.minutes(41 - i)),
    };
    return message(`order-events:${i}`, body, ms.minutes(41 - i) + Math.floor(next() * 50_000), i < 3 ? 3 : i < 8 ? 1 : 0);
  });
}

function seed(account: DemoAccount): FakeQueue[] {
  const queue = (name: string, ageDays: number, extra: Partial<FakeQueue> = {}): FakeQueue => ({
    queue_id: hex(`queue:${account.key}:${name}`), queue_name: name,
    created_on: isoAgo(ms.days(ageDays)), modified_on: isoAgo(ms.days(Math.max(1, ageDays - 9))),
    settings: { delivery_delay: 0, delivery_paused: false, message_retention_period: 345_600 },
    consumers: [], messages: [], purge: null, ...extra,
  });
  const consumer = (queueName: string, fields: Omit<Consumer, 'consumer_id' | 'created_on'>, ageDays: number): Consumer => ({
    consumer_id: hex(`queue-consumer:${account.key}:${queueName}`), created_on: isoAgo(ms.days(ageDays)), ...fields,
  });
  if (account.key === 'northwind') {
    return [
      queue('r2-log-events', 120, {
        consumers: [consumer('r2-log-events', {
          type: 'worker', script_name: 'nightly-reports', dead_letter_queue: '',
          settings: { batch_size: 100, max_retries: 3, max_wait_time_ms: 30_000, retry_delay: 0, max_concurrency: 2 },
        }, 118)],
        messages: [0, 1, 2, 3, 4].map((i) => message(`r2-log-events:${i}`, {
          account: account.id, action: i === 4 ? 'CompleteMultipartUpload' : 'PutObject', bucket: 'northwind-logs',
          object: { key: `http/2026/12/17/${String(9 + i).padStart(2, '0')}00.log.gz`, size: 18_000_000 + i * 731_904, eTag: hex(`r2-log-etag:${i}`) },
          eventTime: isoAgo(ms.minutes(12 - i * 2)), copySource: null,
        }, ms.minutes(12 - i * 2))),
      }),
      queue('order-events', 50, {
        settings: { delivery_delay: 0, delivery_paused: false, message_retention_period: 345_600 },
        consumers: [consumer('order-events', {
          type: 'worker', script_name: 'order-webhooks', dead_letter_queue: 'order-events-dlq',
          settings: { batch_size: 10, max_retries: 5, max_wait_time_ms: 5_000, retry_delay: 30, max_concurrency: null },
        }, 50)],
        messages: orderEvents(),
      }),
      queue('order-events-dlq', 29, {
        settings: { delivery_delay: 0, delivery_paused: false, message_retention_period: 1_209_600 },
        consumers: [consumer('order-events-dlq', {
          type: 'http_pull', dead_letter_queue: '', settings: { batch_size: 10, max_retries: 3, retry_delay: 0, visibility_timeout_ms: 60_000 },
        }, 29)],
        messages: [
          message('dlq:0', { type: 'order.status', orderId: 'NW-10233', status: 'delivered', carrier: 'dhl', error: 'D1_ERROR: no such order' }, ms.hours(30), 6),
          message('dlq:1', { type: 'order.status', orderId: null, status: 'shipped', carrier: 'ups' }, ms.hours(19), 6),
          message('dlq:2', 'carrier=royal-mail status=EXCEPTION ref=RM-55120 (plain-text callback, not JSON)', ms.hours(7), 6),
          message('dlq:3', { type: 'order.refund', orderId: 'NW-10871', amount: '12.50', currency: 'USD' }, ms.minutes(95), 6),
        ],
      }),
    ];
  }
  if (account.key === 'aurora') {
    return [queue('media-ingest', 120, {
      settings: { delivery_delay: 60, delivery_paused: false, message_retention_period: 86_400 },
      messages: [
        message('media-ingest:0', { upload: 'portfolio/2026/harbour-dusk.tif', sizeBytes: 48_211_904, requestedBy: 'lena@aurora-studio.example' }, ms.hours(5)),
        message('media-ingest:1', 'reindex portfolio/2026/', ms.hours(3)),
        message('media-ingest:2', { upload: 'clients/kinfolk/lookbook-v3.pdf', sizeBytes: 9_822_331, requestedBy: 'lena@aurora-studio.example' }, ms.minutes(48)),
      ],
    })];
  }
  return [];
}

/** The account's queues (R2 event notifications address them too). */
export function queuesOf(account: DemoAccount): FakeQueue[] {
  let queues = store.get(account.id);
  if (!queues) {
    queues = seed(account);
    store.set(account.id, queues);
  }
  return queues;
}

/** Other producers than Workers (R2 event notifications), registered by their fake. */
const producerSources: Array<(account: DemoAccount) => Array<{ queueId: string; producer: Record<string, string> }>> = [];
export function addQueueProducerSource(source: (typeof producerSources)[number]): void {
  producerSources.push(source);
}

function producersOf(account: DemoAccount, queue: FakeQueue): Array<Record<string, string>> {
  const workers = demoWorkerScripts(account)
    .filter((script) => script.bindings.some((binding) => binding.type === 'queue' && binding.queue_name === queue.queue_name))
    .map((script) => ({ type: 'worker', script: script.name }));
  const others = producerSources.flatMap((source) => source(account)).filter((entry) => entry.queueId === queue.queue_id).map((entry) => entry.producer);
  return [...workers, ...others];
}

function view(account: DemoAccount, queue: FakeQueue) {
  const { messages: _messages, purge: _purge, consumers, ...rest } = queue;
  const producers = producersOf(account, queue);
  return {
    ...clone(rest),
    consumers: consumers.map((consumer) => ({ ...clone(consumer), queue_name: queue.queue_name })),
    consumers_total_count: consumers.length,
    producers,
    producers_total_count: producers.length,
  };
}

function queueOf(req: FakeRequest): FakeQueue {
  const queue = queuesOf(req.account).find((candidate) => candidate.queue_id === req.params.queueId);
  if (!queue) fail(404, 11000, 'Queue does not exist');
  return queue;
}

/** Releases leases that ran out, so the message is offered again. */
function expireLeases(queue: FakeQueue, now = Date.now()) {
  for (const msg of queue.messages) if (msg.lease && msg.lease.untilMs <= now) msg.lease = null;
}

function metrics(queue: FakeQueue) {
  expireLeases(queue);
  return {
    backlog_count: queue.messages.length,
    backlog_bytes: queue.messages.reduce((sum, msg) => sum + bytes(msg.body), 0),
    oldest_message_timestamp_ms: queue.messages.length ? Math.min(...queue.messages.map((msg) => msg.timestampMs)) : 0,
  };
}

const intIn = (value: unknown, min: number, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;

/** Checks queue settings the way Cloudflare does; returns the merged settings. */
function settingsFrom(account: DemoAccount, input: unknown, current: FakeQueue['settings']): FakeQueue['settings'] {
  const s = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const next = { ...current };
  if (s.delivery_delay !== undefined) {
    if (!intIn(s.delivery_delay, 0, 86_400)) fail(400, 11004, 'delivery_delay must be between 0 and 86400 seconds');
    next.delivery_delay = s.delivery_delay as number;
  }
  if (s.message_retention_period !== undefined) {
    if (!intIn(s.message_retention_period, 60, 1_209_600)) fail(400, 11004, 'message_retention_period must be between 60 and 1209600 seconds');
    if (workersFree(account) && (s.message_retention_period as number) > FREE_RETENTION) {
      fail(403, 11013, 'message_retention_period cannot exceed 86400 seconds on the Workers Free plan');
    }
    next.message_retention_period = s.message_retention_period as number;
  }
  if (s.delivery_paused !== undefined) {
    if (typeof s.delivery_paused !== 'boolean') fail(400, 11004, 'delivery_paused must be a boolean');
    next.delivery_paused = s.delivery_paused;
  }
  return next;
}

function checkName(account: DemoAccount, name: unknown, except?: FakeQueue): string {
  if (typeof name !== 'string' || !NAME.test(name)) fail(400, 11003, 'queue_name must be 1-63 lowercase letters, digits or dashes');
  if (queuesOf(account).some((queue) => queue.queue_name === name && queue !== except)) fail(409, 11009, `A queue named ${name} already exists`);
  return name;
}

const num = (value: unknown, min: number, max: number, field: string) => {
  if (value === undefined) return undefined;
  if (value === null && field === 'max_concurrency') return null;
  if (typeof value !== 'number' || value < min || value > max) fail(400, 11004, `${field} must be between ${min} and ${max}`);
  return value;
};

/** Checks a consumer body; returns the consumer fields to store. */
function consumerFrom(account: DemoAccount, queue: FakeQueue, body: unknown): Omit<Consumer, 'consumer_id' | 'created_on'> {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const settings = (input.settings && typeof input.settings === 'object' ? input.settings : {}) as Record<string, unknown>;
  if (input.type !== 'worker' && input.type !== 'http_pull') fail(400, 11004, 'type must be worker or http_pull');
  const dlq = typeof input.dead_letter_queue === 'string' ? input.dead_letter_queue : '';
  if (dlq) {
    if (dlq === queue.queue_name) fail(400, 11008, 'A queue cannot be its own dead letter queue');
    if (!queuesOf(account).some((candidate) => candidate.queue_name === dlq)) fail(400, 11008, `Dead letter queue ${dlq} does not exist`);
  }
  const shared = {
    batch_size: num(settings.batch_size, 1, 100, 'batch_size') ?? 10,
    max_retries: num(settings.max_retries, 0, 100, 'max_retries') ?? 3,
    retry_delay: num(settings.retry_delay, 0, 43_200, 'retry_delay') ?? 0,
  };
  if (input.type === 'http_pull') {
    return {
      type: 'http_pull', dead_letter_queue: dlq,
      settings: { ...shared, visibility_timeout_ms: num(settings.visibility_timeout_ms, 0, 43_200_000, 'visibility_timeout_ms') ?? 30_000 },
    };
  }
  const script = typeof input.script_name === 'string' ? input.script_name : '';
  if (!demoWorkerScripts(account).some((candidate) => candidate.name === script)) fail(404, 11007, `Worker ${script || '(none)'} does not exist on this account`);
  return {
    type: 'worker', script_name: script, dead_letter_queue: dlq,
    settings: {
      ...shared,
      max_wait_time_ms: num(settings.max_wait_time_ms, 0, 60_000, 'max_wait_time_ms') ?? 5_000,
      max_concurrency: num(settings.max_concurrency, 1, 250, 'max_concurrency') ?? null,
    },
  };
}

/** Messages a consumer may receive now, oldest first. */
function available(queue: FakeQueue, now = Date.now()) {
  expireLeases(queue, now);
  return queue.messages.filter((msg) => !msg.lease && msg.visibleAtMs <= now).sort((a, b) => a.timestampMs - b.timestampMs);
}

const batchSize = (value: unknown, fallback: number) => {
  if (value === undefined) return fallback;
  if (!intIn(value, 1, 100)) fail(400, 11004, 'batch_size must be between 1 and 100');
  return value as number;
};

const metadataOf = (msg: Message) => ({ 'CF-Content-Type': msg.contentType, 'CF-sourceMessageSource': 'api' });

export function registerQueueRoutes(): void {
  const base = '/accounts/:accountId/queues';

  route('GET', base, (req) => {
    const names = req.query.getAll('name');
    const queues = queuesOf(req.account).filter((queue) => !names.length || names.includes(queue.queue_name));
    return page(queues.map((queue) => view(req.account, queue)), req.query, 100);
  });

  route('POST', base, (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = checkName(req.account, body.queue_name);
    if (body.jurisdiction !== undefined && !['eu', 'us', 'fedramp'].includes(String(body.jurisdiction))) fail(400, 11004, 'jurisdiction must be eu, us or fedramp');
    const created: FakeQueue = {
      queue_id: newId(`queue:${req.account.key}`), queue_name: name, created_on: nowIso(), modified_on: nowIso(),
      ...(body.jurisdiction ? { jurisdiction: String(body.jurisdiction) } : {}),
      settings: settingsFrom(req.account, body.settings, { delivery_delay: 0, delivery_paused: false, message_retention_period: workersFree(req.account) ? FREE_RETENTION : 345_600 }),
      consumers: [], messages: [], purge: null,
    };
    queuesOf(req.account).push(created);
    return view(req.account, created);
  });

  route('GET', `${base}/:queueId`, (req) => view(req.account, queueOf(req)));

  route(['PATCH', 'PUT'], `${base}/:queueId`, (req) => {
    const queue = queueOf(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.queue_name !== undefined) queue.queue_name = checkName(req.account, body.queue_name, queue);
    const start = req.method === 'PUT' ? { delivery_delay: 0, delivery_paused: false, message_retention_period: 345_600 } : queue.settings;
    queue.settings = settingsFrom(req.account, body.settings, start);
    queue.modified_on = nowIso();
    return view(req.account, queue);
  });

  route('DELETE', `${base}/:queueId`, (req) => {
    const list = queuesOf(req.account);
    list.splice(list.indexOf(queueOf(req)), 1);
    return {};
  });

  route('GET', `${base}/:queueId/metrics`, (req) => metrics(queueOf(req)));

  route('GET', `${base}/:queueId/purge`, (req) => {
    const queue = queueOf(req);
    return queue.purge ?? { started_at: null, completed: null };
  });

  route('POST', `${base}/:queueId/purge`, (req) => {
    const queue = queueOf(req);
    if (req.body?.delete_messages_permanently !== true) fail(400, 11012, 'Set delete_messages_permanently to true to confirm that every message is deleted');
    queue.messages = [];
    queue.purge = { started_at: nowIso(), completed: 'true' };
    return view(req.account, queue);
  });

  // ---- Consumers -----------------------------------------------------------------------------

  route('GET', `${base}/:queueId/consumers`, (req) => {
    const queue = queueOf(req);
    return queue.consumers.map((consumer) => ({ ...clone(consumer), queue_name: queue.queue_name }));
  });

  route('POST', `${base}/:queueId/consumers`, (req) => {
    const queue = queueOf(req);
    if (queue.consumers.length) fail(409, 11005, 'This queue already has a consumer; a queue can have only one');
    const consumer: Consumer = { consumer_id: newId(`queue-consumer:${req.account.key}`), created_on: nowIso(), ...consumerFrom(req.account, queue, req.body) };
    queue.consumers.push(consumer);
    return { ...clone(consumer), queue_name: queue.queue_name };
  });

  const consumerOf = (req: FakeRequest, queue: FakeQueue) => queue.consumers.find((c) => c.consumer_id === req.params.consumerId)
    ?? fail(404, 11006, 'Consumer does not exist');

  route('GET', `${base}/:queueId/consumers/:consumerId`, (req) => {
    const queue = queueOf(req);
    return { ...clone(consumerOf(req, queue)), queue_name: queue.queue_name };
  });

  route('PUT', `${base}/:queueId/consumers/:consumerId`, (req) => {
    const queue = queueOf(req);
    const current = consumerOf(req, queue);
    const fields = consumerFrom(req.account, queue, req.body);
    if (fields.type !== current.type) fail(400, 11004, 'A consumer cannot change its type');
    delete current.script_name;
    Object.assign(current, fields);
    return { ...clone(current), queue_name: queue.queue_name };
  });

  route('DELETE', `${base}/:queueId/consumers/:consumerId`, (req) => {
    const queue = queueOf(req);
    queue.consumers.splice(queue.consumers.indexOf(consumerOf(req, queue)), 1);
    return {};
  });

  // ---- Messages ------------------------------------------------------------------------------

  route('POST', `${base}/:queueId/messages`, (req) => {
    const queue = queueOf(req);
    const input = (req.body ?? {}) as Record<string, unknown>;
    const contentType = input.content_type === 'json' ? 'json' : input.content_type === 'text' || input.content_type === undefined ? 'text' : fail(400, 11004, 'content_type must be text or json');
    if (contentType === 'text' && typeof input.body !== 'string') fail(400, 11004, 'A text message needs a string body');
    if (input.body === undefined) fail(400, 11004, 'A message needs a body');
    const body = contentType === 'text' ? (input.body as string) : JSON.stringify(input.body);
    if (bytes(body) > MAX_MESSAGE_BYTES) fail(413, 11010, 'Message exceeds the 128 KB limit');
    const delay = input.delay_seconds === undefined ? queue.settings.delivery_delay : Number(num(input.delay_seconds, 0, 86_400, 'delay_seconds'));
    const now = Date.now();
    const id = newId(`queue-message:${queue.queue_id}`);
    queue.messages.push({ id, body, contentType, attempts: 0, timestampMs: now, visibleAtMs: now + delay * 1000, lease: null, ref: `ref_${hex(`ref:${id}`, 48)}` });
    return { metadata: { metrics: metrics(queue) } };
  });

  route('POST', `${base}/:queueId/messages/peek`, (req) => {
    const queue = queueOf(req);
    const batch = available(queue).slice(0, batchSize(req.body?.batch_size, 10));
    return {
      messages: batch.map((msg) => ({ id: msg.id, body: msg.body, attempts: msg.attempts, timestamp_ms: msg.timestampMs, metadata: metadataOf(msg), ref: msg.ref })),
    };
  });

  route('POST', `${base}/:queueId/messages/purge`, (req) => {
    const queue = queueOf(req);
    const refs = Array.isArray(req.body?.refs) ? (req.body.refs as Array<{ ref?: unknown }>).map((entry) => String(entry?.ref ?? '')) : fail(400, 11004, 'refs is required');
    const warnings: Record<string, string> = {};
    for (const ref of refs) {
      const index = queue.messages.findIndex((msg) => msg.ref === ref);
      if (index < 0) warnings[ref] = 'Message not found; it may have been delivered or deleted already';
      else queue.messages.splice(index, 1);
    }
    return { errors: [], warnings };
  });

  route('POST', `${base}/:queueId/messages/pull`, (req) => {
    const queue = queueOf(req);
    const consumer = queue.consumers.find((c) => c.type === 'http_pull');
    if (!consumer) fail(400, 11011, 'This queue has no HTTP pull consumer; add one before pulling messages');
    const now = Date.now();
    const visibility = req.body?.visibility_timeout_ms === undefined ? Number(consumer.settings.visibility_timeout_ms ?? 30_000)
      : Number(num(req.body.visibility_timeout_ms, 0, 43_200_000, 'visibility_timeout_ms'));
    const batch = available(queue, now).slice(0, batchSize(req.body?.batch_size, Number(consumer.settings.batch_size ?? 5)));
    for (const msg of batch) {
      msg.attempts += 1;
      msg.lease = { id: `lease_${newId(`queue-lease:${queue.queue_id}`, 48)}`, untilMs: now + visibility };
    }
    return {
      message_backlog_count: queue.messages.length,
      messages: batch.map((msg) => ({ id: msg.id, body: msg.body, attempts: msg.attempts, timestamp_ms: msg.timestampMs, metadata: metadataOf(msg), lease_id: msg.lease!.id })),
      metadata: { metrics: metrics(queue) },
    };
  });

  route('POST', `${base}/:queueId/messages/ack`, (req) => {
    const queue = queueOf(req);
    expireLeases(queue);
    const warnings: Record<string, string> = {};
    const leased = (leaseId: string) => {
      const msg = queue.messages.find((candidate) => candidate.lease?.id === leaseId);
      if (!msg) warnings[leaseId] = 'Lease not found or expired';
      return msg;
    };
    let ackCount = 0;
    let retryCount = 0;
    for (const entry of (Array.isArray(req.body?.acks) ? req.body.acks : []) as Array<{ lease_id?: string }>) {
      const msg = leased(String(entry?.lease_id ?? ''));
      if (!msg) continue;
      queue.messages.splice(queue.messages.indexOf(msg), 1);
      ackCount++;
    }
    for (const entry of (Array.isArray(req.body?.retries) ? req.body.retries : []) as Array<{ lease_id?: string; delay_seconds?: number }>) {
      const msg = leased(String(entry?.lease_id ?? ''));
      if (!msg) continue;
      msg.lease = null;
      msg.visibleAtMs = Date.now() + Number(entry.delay_seconds ?? 0) * 1000;
      retryCount++;
    }
    return { ackCount, retryCount, warnings };
  });
}
