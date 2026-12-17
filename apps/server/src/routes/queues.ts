import {
  AckQueueMessagesSchema, CreateQueueSchema, PeekQueueMessagesSchema, PullQueueMessagesSchema, PurgeQueueSchema, PushQueueMessageSchema,
  QueueConsumerSchema, RemoveQueueMessagesSchema, UpdateQueueSettingsSchema,
} from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  ackMessages, createConsumer, createQueue, deleteConsumer, deleteQueue, getPurgeStatus, getQueue, listQueues, peekMessages, pullMessages,
  purgeQueue, pushMessage, removeMessages, updateConsumer, updateQueueSettings,
} from '../services/queues';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Queues — `/api/accounts/:accountId/queues`
//
//   GET                                   { queues }          with each queue's backlog
//   POST                                  { queue }           create
//   GET    /:queueId                      { queue }
//   PATCH  /:queueId                      { queue }           delivery delay, retention, pause / resume
//   DELETE /:queueId                                          deletes the queue and its messages
//   GET    /:queueId/purge                { status }          the last purge
//   POST   /:queueId/purge                { status }          { deleteMessagesPermanently: true }
//   POST   /:queueId/consumers            { consumer }
//   PUT    /:queueId/consumers/:id        { consumer }
//   DELETE /:queueId/consumers/:id
//   POST   /:queueId/messages             { metrics }         send a test message
//   POST   /:queueId/messages/peek        { messages }        look without leasing
//   POST   /:queueId/messages/remove      { removed }         delete peeked messages by ref
//   POST   /:queueId/messages/pull        { messages }        lease, as an HTTP pull consumer
//   POST   /:queueId/messages/ack         { acked, retried }  settle pulled messages
//
// Queues are part of the Developer Platform next to the Workers that produce and consume them, so every change needs
// `platform:write` on the account, like Workers. Message bodies are the account's data (orders, emails, events):
// reading them needs `platform:write` too and each read is audited; a viewer sees queues, backlog and consumers only.
// ---------------------------------------------------------------------------------------

const WRITE = 'platform:write' as const;
const NO_STORE = { 'Cache-Control': 'no-store' };
const queueId = (value: string | undefined) => assertPathSegment('queueId', value);
const consumerId = (value: string | undefined) => assertPathSegment('consumerId', value);

export const queueRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json({ queues: await listQueues(await accountFromRequest(c)) }))

  .post('/', jsonBody(CreateQueueSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ queue: await createQueue(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .get('/:queueId', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ queue: await getQueue(ctx, queueId(c.req.param('queueId'))) });
  })

  .patch('/:queueId', jsonBody(UpdateQueueSettingsSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ queue: await updateQueueSettings(ctx, actorFrom(c), queueId(c.req.param('queueId')), c.req.valid('json')) });
  })

  .delete('/:queueId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteQueue(ctx, actorFrom(c), queueId(c.req.param('queueId')));
    return c.body(null, 204);
  })

  .get('/:queueId/purge', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ status: await getPurgeStatus(ctx, queueId(c.req.param('queueId'))) });
  })

  .post('/:queueId/purge', jsonBody(PurgeQueueSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ status: await purgeQueue(ctx, actorFrom(c), queueId(c.req.param('queueId'))) });
  })

  .post('/:queueId/consumers', jsonBody(QueueConsumerSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ consumer: await createConsumer(ctx, actorFrom(c), queueId(c.req.param('queueId')), c.req.valid('json')) }, 201);
  })

  .put('/:queueId/consumers/:consumerId', jsonBody(QueueConsumerSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const consumer = await updateConsumer(ctx, actorFrom(c), queueId(c.req.param('queueId')), consumerId(c.req.param('consumerId')), c.req.valid('json'));
    return c.json({ consumer });
  })

  .delete('/:queueId/consumers/:consumerId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteConsumer(ctx, actorFrom(c), queueId(c.req.param('queueId')), consumerId(c.req.param('consumerId')));
    return c.body(null, 204);
  })

  .post('/:queueId/messages', jsonBody(PushQueueMessageSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await pushMessage(ctx, actorFrom(c), queueId(c.req.param('queueId')), c.req.valid('json')), 201);
  })

  .post('/:queueId/messages/peek', jsonBody(PeekQueueMessagesSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await peekMessages(ctx, actorFrom(c), queueId(c.req.param('queueId')), c.req.valid('json')), 200, NO_STORE);
  })

  .post('/:queueId/messages/remove', jsonBody(RemoveQueueMessagesSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await removeMessages(ctx, actorFrom(c), queueId(c.req.param('queueId')), c.req.valid('json')));
  })

  .post('/:queueId/messages/pull', jsonBody(PullQueueMessagesSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await pullMessages(ctx, actorFrom(c), queueId(c.req.param('queueId')), c.req.valid('json')), 200, NO_STORE);
  })

  .post('/:queueId/messages/ack', jsonBody(AckQueueMessagesSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await ackMessages(ctx, actorFrom(c), queueId(c.req.param('queueId')), c.req.valid('json')));
  });
