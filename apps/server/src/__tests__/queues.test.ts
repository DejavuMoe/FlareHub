import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Cloudflare Queues against the demo's fake: Northwind (order-events with a Worker consumer and a dead letter queue,
// order-events-dlq read over HTTP pull, r2-log-events fed by an R2 bucket), Aurora (media-ingest, no consumer) and Kite
// (no queues, Workers Free plan). Writes run on queues the tests create and delete again; seeded queues are only read.
const h = await demoHarness('queues');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/queues`;

const owner = await h.owner('northwind', 'aurora', 'kite');
// Queue changes need platform:write, which the account admin has and an operator (DNS, cache, rules) does not.
const admin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const created: Array<{ account: string; id: string }> = [];

afterAll(async () => {
  for (const queue of created) await owner.del(`${base(queue.account)}/${queue.id}`);
  h.cleanup();
});

async function createQueue(name: string, account = northwind.id, client = admin) {
  const res = await client.post(base(account), { name });
  expect(res.status).toBe(201);
  created.push({ account, id: res.body.queue.id });
  return res.body.queue;
}

const queueByName = async (name: string) => ((await owner.get(base(northwind.id))).body.queues as any[]).find((queue) => queue.name === name);

describe('Queues: list and detail', () => {
  test('lists queues with their backlog, producers and consumers', async () => {
    expect((await h.anonymous().get(base(northwind.id))).status).toBe(401);
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body.queues.map((queue: any) => queue.name)).toEqual(['r2-log-events', 'order-events', 'order-events-dlq']);
    const orders = res.body.queues.find((queue: any) => queue.name === 'order-events');
    expect(orders.metrics).toMatchObject({ backlogCount: 42, backlogBytes: expect.any(Number) });
    expect(Date.now() - Date.parse(orders.metrics.oldestMessageAt)).toBeGreaterThan(30 * 60_000);
    expect(orders.producers).toEqual(expect.arrayContaining([{ type: 'worker', name: 'storefront-api' }, { type: 'worker', name: 'order-webhooks' }]));
    expect(orders.consumers).toEqual([expect.objectContaining({
      type: 'worker', scriptName: 'order-webhooks', deadLetterQueue: 'order-events-dlq', batchSize: 10, maxRetries: 5, retryDelay: 30, maxConcurrency: null,
    })]);
    const logs = res.body.queues.find((queue: any) => queue.name === 'r2-log-events');
    expect(logs.producers).toEqual([{ type: 'r2_bucket', name: 'northwind-logs' }]);
    const dlq = res.body.queues.find((queue: any) => queue.name === 'order-events-dlq');
    expect(dlq.consumers[0]).toMatchObject({ type: 'http_pull', visibilityTimeoutMs: 60_000, scriptName: null });
    expect(dlq.settings).toEqual({ deliveryDelay: 0, deliveryPaused: false, messageRetentionPeriod: 1_209_600 });
    // Message bodies are not part of a list or a detail.
    expect(JSON.stringify(res.body)).not.toContain('NW-10');
    expect(h.calls.filter((call) => call.path.endsWith('/metrics')).length).toBeGreaterThanOrEqual(3);

    const detail = await viewer.get(`${base(northwind.id)}/${orders.id}`);
    expect(detail.body.queue).toMatchObject({ name: 'order-events', metrics: { backlogCount: 42 } });
    expect((await viewer.get(`${base(northwind.id)}/${'0'.repeat(32)}`)).status).toBe(404);
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('other accounts: a queue with no consumer, and none at all', async () => {
    const [ingest] = (await owner.get(base(aurora.id))).body.queues;
    expect(ingest).toMatchObject({ name: 'media-ingest', consumers: [], producers: [], settings: { deliveryDelay: 60 }, metrics: { backlogCount: 3 } });
    expect((await owner.get(base(kite.id))).body.queues).toEqual([]);
  });

  test('a queue whose metrics cannot be read is still listed', async () => {
    const restore = h.override('GET', /\/metrics$/, () => h.cfError(500, 10000, 'metrics unavailable'));
    try {
      const res = await viewer.get(base(northwind.id));
      expect(res.status).toBe(200);
      expect(res.body.queues.every((queue: any) => queue.metrics === null)).toBe(true);
    } finally {
      restore();
    }
  });

  test('R2 event notifications still list the account queues', async () => {
    const res = await viewer.get(`/api/accounts/${northwind.id}/r2-queues`);
    expect(res.body.queues.map((queue: any) => queue.name)).toEqual(['r2-log-events', 'order-events', 'order-events-dlq']);
    expect(Object.keys(res.body.queues[0]).sort()).toEqual(['id', 'name']);
  });
});

describe('Queues: changes', () => {
  test('validates before Cloudflare is called, and needs platform:write', async () => {
    const before = h.writes('/queues').length;
    expect((await viewer.post(base(northwind.id), { name: 'viewer-queue' })).status).toBe(403);
    expect((await operator.post(base(northwind.id), { name: 'operator-queue' })).status).toBe(403);
    const bad = await admin.post(base(northwind.id), { name: '-Bad_Name', deliveryDelay: 90_000, messageRetentionPeriod: 10 });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'deliveryDelay', 'messageRetentionPeriod']));
    expect(bad.body.issues.find((issue: any) => issue.path === 'name')).toMatchObject({ code: 'invalid_format', format: 'queueName' });
    expect((await admin.post(base(northwind.id), { name: 'ok-name', surprise: true })).status).toBe(400);
    expect((await admin.patch(`${base(northwind.id)}/anything`, {})).body.issues[0].params.key).toBe('nothingToUpdate');
    expect(h.writes('/queues')).toHaveLength(before);
  });

  test('creates a queue, pauses and resumes delivery, and changes retention', async () => {
    const res = await admin.post(base(northwind.id), { name: 'test-events', deliveryDelay: 30, messageRetentionPeriod: 86_400 });
    expect(res.status).toBe(201);
    created.push({ account: northwind.id, id: res.body.queue.id });
    expect(res.body.queue).toMatchObject({ name: 'test-events', settings: { deliveryDelay: 30, messageRetentionPeriod: 86_400, deliveryPaused: false }, metrics: { backlogCount: 0 } });
    expect(h.writes('/queues').at(-1)).toMatchObject({ method: 'POST', body: { queue_name: 'test-events', settings: { delivery_delay: 30, message_retention_period: 86_400 } } });
    expect(h.audits('queues.queue.create').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}`, summary: 'Created queue test-events (delivery delay 30s, retention 1d)' });

    const duplicate = await admin.post(base(northwind.id), { name: 'test-events' });
    expect(duplicate.status).toBe(502);
    expect(duplicate.body.error).toContain('already exists');

    const paused = await admin.patch(`${base(northwind.id)}/${res.body.queue.id}`, { deliveryPaused: true });
    expect(paused.body.queue.settings).toEqual({ deliveryDelay: 30, messageRetentionPeriod: 86_400, deliveryPaused: true });
    expect(h.writes('/queues').at(-1)).toMatchObject({ method: 'PATCH', body: { settings: { delivery_paused: true, delivery_delay: 30, message_retention_period: 86_400 } } });
    expect(h.audits('queues.queue.update').at(-1)!.summary).toBe('Queue test-events: delivery paused');
    const resumed = await admin.patch(`${base(northwind.id)}/${res.body.queue.id}`, { deliveryPaused: false, messageRetentionPeriod: 604_800 });
    expect(resumed.body.queue.settings).toMatchObject({ deliveryPaused: false, messageRetentionPeriod: 604_800 });
    expect(h.audits('queues.queue.update').at(-1)!.summary).toBe('Queue test-events: delivery resumed; retention 7d');
  });

  test('Cloudflare refuses retention beyond a day on the Workers Free plan', async () => {
    const refused = await owner.post(base(kite.id), { name: 'kite-jobs', messageRetentionPeriod: 345_600 });
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('Workers Free plan');
    expect(h.audits('queues.queue.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('deletes a queue and audits it with its backlog', async () => {
    const queue = await createQueue('test-doomed');
    await admin.post(`${base(northwind.id)}/${queue.id}/messages`, { contentType: 'text', body: 'bye' });
    expect((await viewer.del(`${base(northwind.id)}/${queue.id}`)).status).toBe(403);
    expect((await admin.del(`${base(northwind.id)}/${queue.id}`)).status).toBe(204);
    expect(h.audits('queues.queue.delete').at(-1)).toMatchObject({ status: 'ok', summary: `Deleted queue test-doomed (${queue.id}), 1 message in it` });
    expect((await admin.del(`${base(northwind.id)}/${queue.id}`)).status).toBe(404);
  });
});

describe('Queues: consumers', () => {
  test('adds, edits and removes a Worker consumer', async () => {
    const queue = await createQueue('test-consumed');
    const url = `${base(northwind.id)}/${queue.id}/consumers`;
    expect((await viewer.post(url, { type: 'worker', scriptName: 'order-webhooks' })).status).toBe(403);
    const before = h.writes('/consumers').length;
    const invalid = await admin.post(url, { type: 'worker', batchSize: 500, maxRetries: -1, deadLetterQueue: 'Not A Queue' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['scriptName', 'batchSize', 'maxRetries', 'deadLetterQueue']));
    const own = await admin.post(url, { type: 'worker', scriptName: 'order-webhooks', deadLetterQueue: 'test-consumed' });
    expect(own.status).toBe(400);
    expect(own.body.issues[0].params.key).toBe('ownDeadLetterQueue');
    expect(h.writes('/consumers')).toHaveLength(before);

    const missing = await admin.post(url, { type: 'worker', scriptName: 'no-such-worker' });
    expect(missing.status).toBe(502);
    expect(missing.body.error).toContain('does not exist');

    const added = await admin.post(url, { type: 'worker', scriptName: 'order-webhooks', batchSize: 25, maxWaitTimeMs: 2000, maxConcurrency: null, deadLetterQueue: 'order-events-dlq' });
    expect(added.status).toBe(201);
    expect(added.body.consumer).toMatchObject({ type: 'worker', scriptName: 'order-webhooks', batchSize: 25, maxWaitTimeMs: 2000, maxConcurrency: null, deadLetterQueue: 'order-events-dlq' });
    expect(h.writes('/consumers').at(-1)).toMatchObject({
      method: 'POST', body: { type: 'worker', script_name: 'order-webhooks', dead_letter_queue: 'order-events-dlq', settings: { batch_size: 25, max_wait_time_ms: 2000, max_concurrency: null } },
    });
    expect(h.audits('queues.consumer.create').at(-1)!.summary).toBe('Queue test-consumed: added Worker order-webhooks, dead letter queue order-events-dlq');

    // A queue has one consumer.
    const second = await admin.post(url, { type: 'http_pull' });
    expect(second.status).toBe(502);
    expect(second.body.error).toContain('only one');

    const consumerId = added.body.consumer.id;
    const edited = await admin.put(`${url}/${consumerId}`, { type: 'worker', scriptName: 'order-webhooks', batchSize: 50, maxRetries: 2, maxConcurrency: 4 });
    expect(edited.status).toBe(200);
    expect(edited.body.consumer).toMatchObject({ batchSize: 50, maxRetries: 2, maxConcurrency: 4, deadLetterQueue: null });
    expect(h.audits('queues.consumer.update').at(-1)!.summary).toBe('Queue test-consumed, Worker order-webhooks: batch size 50; max retries 2; max concurrency 4; dead letter queue none');
    expect((await admin.put(`${url}/${consumerId}`, { type: 'http_pull' })).status).toBe(400);

    expect((await viewer.del(`${url}/${consumerId}`)).status).toBe(403);
    expect((await admin.del(`${url}/${consumerId}`)).status).toBe(204);
    expect(h.audits('queues.consumer.delete').at(-1)!.summary).toBe('Queue test-consumed: removed Worker order-webhooks');
    expect((await admin.get(`${base(northwind.id)}/${queue.id}`)).body.queue.consumers).toEqual([]);
    expect((await admin.del(`${url}/${consumerId}`)).status).toBe(404);
  });
});

describe('Queues: messages', () => {
  test('previewing needs write access, leases nothing and is audited', async () => {
    const orders = await queueByName('order-events');
    const url = `${base(northwind.id)}/${orders.id}/messages/peek`;
    expect((await viewer.post(url, { batchSize: 5 })).status).toBe(403);
    expect((await operator.post(url, { batchSize: 5 })).status).toBe(403);
    const first = await admin.post(url, { batchSize: 5 });
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.body.messages).toHaveLength(5);
    expect(first.body.messages[0]).toMatchObject({ contentType: 'json', attempts: 3, ref: expect.any(String) });
    expect(JSON.parse(first.body.messages[0].body)).toMatchObject({ type: 'order.status', orderId: expect.stringMatching(/^NW-/) });
    expect(first.body.messages[0].leaseId).toBeUndefined();
    // Nothing was leased: the same messages come back and the backlog is unchanged.
    const again = await admin.post(url, { batchSize: 5 });
    expect(again.body.messages.map((m: any) => m.id)).toEqual(first.body.messages.map((m: any) => m.id));
    expect((await queueByName('order-events')).metrics.backlogCount).toBe(42);
    expect(h.audits('queues.message.peek').at(-1)).toMatchObject({ status: 'ok', summary: 'Previewed up to 5 messages of queue order-events' });
    expect((await admin.post(url, { batchSize: 0 })).status).toBe(400);
  });

  test('sends text and JSON test messages, checking JSON first', async () => {
    const queue = await createQueue('test-inbox');
    const url = `${base(northwind.id)}/${queue.id}/messages`;
    const before = h.writes('/messages').length;
    expect((await viewer.post(url, { contentType: 'text', body: 'hi' })).status).toBe(403);
    const bad = await admin.post(url, { contentType: 'json', body: '{"orderId": ' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues[0]).toMatchObject({ path: 'body', params: { key: 'json' } });
    expect((await admin.post(url, { contentType: 'text', body: 'x'.repeat(128 * 1024 + 1) })).status).toBe(400);
    expect(h.writes('/messages')).toHaveLength(before);

    const text = await admin.post(url, { contentType: 'text', body: 'hello from FlareHub' });
    expect(text.status).toBe(201);
    expect(text.body.metrics).toMatchObject({ backlogCount: 1, backlogBytes: 19 });
    const json = await admin.post(url, { contentType: 'json', body: '{"orderId":"NW-1","secretNote":"do not log"}', delaySeconds: 0 });
    expect(json.body.metrics.backlogCount).toBe(2);
    expect(h.writes('/messages').at(-1)).toMatchObject({ method: 'POST', body: { content_type: 'json', body: { orderId: 'NW-1', secretNote: 'do not log' } } });
    const audit = h.audits('queues.message.send').at(-1)!;
    expect(audit.summary).toBe('Sent a json test message (44 bytes) to queue test-inbox');
    expect(audit.summary).not.toContain('do not log');

    const peeked = await admin.post(`${url}/peek`, {});
    expect(peeked.body.messages.map((m: any) => [m.contentType, m.body])).toEqual([['text', 'hello from FlareHub'], ['json', '{"orderId":"NW-1","secretNote":"do not log"}']]);
    // A previewed message can be deleted by its ref.
    const removed = await admin.post(`${url}/remove`, { refs: [peeked.body.messages[0].ref] });
    expect(removed.body).toEqual({ removed: 1, warnings: [] });
    expect(h.audits('queues.message.delete').at(-1)!.summary).toBe('Deleted 1 previewed message from queue test-inbox');
    const gone = await admin.post(`${url}/remove`, { refs: [peeked.body.messages[0].ref] });
    expect(gone.body.removed).toBe(0);
    expect(gone.body.warnings[0]).toContain('not found');
  });

  test('pulls lease messages until they are acknowledged or retried', async () => {
    const queue = await createQueue('test-pulled');
    const url = `${base(northwind.id)}/${queue.id}`;
    for (const body of ['one', 'two', 'three']) await admin.post(`${url}/messages`, { contentType: 'text', body });
    // Pulling needs an HTTP pull consumer; Cloudflare says so.
    const refused = await admin.post(`${url}/messages/pull`, {});
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('HTTP pull consumer');
    expect((await admin.post(`${url}/consumers`, { type: 'http_pull', visibilityTimeoutMs: 60_000 })).status).toBe(201);

    expect((await viewer.post(`${url}/messages/pull`, {})).status).toBe(403);
    const pulled = await admin.post(`${url}/messages/pull`, { batchSize: 2, visibilityTimeoutMs: 5_000 });
    expect(pulled.status).toBe(200);
    expect(pulled.headers.get('cache-control')).toBe('no-store');
    expect(pulled.body).toMatchObject({ visibilityTimeoutMs: 5_000, backlogCount: 3 });
    expect(pulled.body.messages.map((m: any) => [m.body, m.attempts, typeof m.leaseId])).toEqual([['one', 1, 'string'], ['two', 1, 'string']]);
    expect(h.audits('queues.message.pull').at(-1)!.summary).toBe('Pulled up to 2 messages from queue test-pulled, leased for 5s');
    // Leased messages are invisible to a preview and to the next pull.
    expect((await admin.post(`${url}/messages/peek`, {})).body.messages.map((m: any) => m.body)).toEqual(['three']);

    const [one, two] = pulled.body.messages;
    expect((await admin.post(`${url}/messages/ack`, {})).status).toBe(400);
    const settled = await admin.post(`${url}/messages/ack`, { acks: [one.leaseId], retries: [{ leaseId: two.leaseId, delaySeconds: 0 }] });
    expect(settled.body).toEqual({ acked: 1, retried: 1, warnings: [] });
    expect(h.writes('/messages/ack').at(-1)!.body).toEqual({ acks: [{ lease_id: one.leaseId }], retries: [{ lease_id: two.leaseId, delay_seconds: 0 }] });
    expect(h.audits('queues.message.ack').at(-1)!.summary).toBe('Queue test-pulled: acknowledged 1 message, retried 1 message');
    expect((await admin.post(`${url}/messages/peek`, {})).body.messages.map((m: any) => [m.body, m.attempts])).toEqual([['two', 1], ['three', 0]]);
    const stale = await admin.post(`${url}/messages/ack`, { acks: [one.leaseId] });
    expect(stale.body.acked).toBe(0);
    expect(stale.body.warnings).toHaveLength(1);
  });

  test('purging needs an explicit confirmation, empties the queue and is audited', async () => {
    const queue = await createQueue('test-purged');
    const url = `${base(northwind.id)}/${queue.id}`;
    for (const body of ['a', 'b']) await admin.post(`${url}/messages`, { contentType: 'text', body });
    expect((await viewer.post(`${url}/purge`, { deleteMessagesPermanently: true })).status).toBe(403);
    const before = h.writes('/purge').length;
    expect((await admin.post(`${url}/purge`, {})).status).toBe(400);
    expect((await admin.post(`${url}/purge`, { deleteMessagesPermanently: false })).status).toBe(400);
    expect(h.writes('/purge')).toHaveLength(before);
    expect((await viewer.get(`${url}/purge`)).body.status).toEqual({ startedAt: null, completed: null });

    const purged = await admin.post(`${url}/purge`, { deleteMessagesPermanently: true });
    expect(purged.status).toBe(200);
    expect(purged.body.status).toMatchObject({ completed: true, startedAt: expect.any(String) });
    expect(h.writes('/purge').at(-1)).toMatchObject({ method: 'POST', body: { delete_messages_permanently: true } });
    expect(h.audits('queues.queue.purge').at(-1)).toMatchObject({ status: 'ok', summary: 'Purged every message of queue test-purged (2 messages)' });
    expect((await admin.get(url)).body.queue.metrics).toEqual({ backlogCount: 0, backlogBytes: 0, oldestMessageAt: null });
  });

  test('Cloudflare errors pass through and are audited', async () => {
    const queue = await createQueue('test-failing');
    h.override('POST', /\/purge$/, () => h.cfError(403, 10000, 'Authentication error'), { once: true });
    const res = await admin.post(`${base(northwind.id)}/${queue.id}/purge`, { deleteMessagesPermanently: true });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('Authentication error');
    expect(h.audits('queues.queue.purge').at(-1)).toMatchObject({ status: 'error' });
  });
});
