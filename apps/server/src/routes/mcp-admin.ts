import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { resolveScopeFilter } from '../auth/scope';
import { requireAuth, requireCapability } from '../auth/session';
import { db } from '../db';
import { approvalRequests, channelTypes, imPlatforms, imUserBindings, inAppNotifications, notificationChannels } from '../db/mcp-tables';
import { users } from '../db/schema';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { canSeeApproval, decideApproval, expireApprovals, serializeApproval } from '../mcp/guardrails';
import { createMcpToken, createMcpTokenSchema, listMcpTokens, McpError, revokeMcpToken } from '../mcp/tokens';
import { startTelegramPolling } from '../notifications/callbacks';
import { approvalEvent, credentialEvent, driftEvent, encryptChannelConfig, sendNotification } from '../notifications/dispatcher';

const pagination = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
const channelFields = z.object({
  name: z.string().trim().min(1).max(100), enabled: z.boolean(), events: z.array(z.enum([approvalEvent, driftEvent, credentialEvent])).max(3),
  config: z.record(z.string(), z.unknown()),
});
const createChannel = channelFields.extend({
  type: z.enum(channelTypes), enabled: channelFields.shape.enabled.default(true), events: channelFields.shape.events.default([approvalEvent]),
}).strict();
const editChannel = channelFields.partial().strict();
const bindImUser = z.object({
  userId: z.string().min(1).max(100), platform: z.enum(imPlatforms), externalUserId: z.string().trim().min(1).max(128),
  displayLabel: z.string().trim().max(100).nullable().optional(),
}).strict().refine(({ platform, externalUserId }) => platform !== 'telegram' || /^\d{1,16}$/.test(externalUserId),
  { path: ['externalUserId'], message: 'Telegram user ID must be numeric' });

function listApprovals(principal: Parameters<typeof canSeeApproval>[0], limit: number, offset: number) {
  expireApprovals();
  const scope = resolveScopeFilter(principal, 'approval:decide');
  return db.select().from(approvalRequests)
    .where(scope.all ? undefined : or(eq(approvalRequests.requesterUserId, principal.userId),
      inArray(approvalRequests.cfAccountId, scope.accountIds), inArray(approvalRequests.cfZoneId, scope.zoneIds)))
    .orderBy(desc(approvalRequests.createdAt)).limit(limit).offset(offset).all().map(serializeApproval);
}

function channelInfo({ configEnc: _config, eventsJson, ...row }: typeof notificationChannels.$inferSelect) {
  return { ...row, events: JSON.parse(eventsJson) as string[] };
}

const channels = new Hono<AppEnv>()
  .use(requireAuth, requireCapability('system:admin'))
  .get('/', (c) => c.json({ channels: db.select().from(notificationChannels).orderBy(desc(notificationChannels.createdAt)).all().map(channelInfo) }))
  .post('/', jsonBody(createChannel), (c) => {
    const { config, type, events, ...input } = c.req.valid('json');
    const id = crypto.randomUUID();
    const configEnc = encryptChannelConfig(id, type, config);
    if (!configEnc) return c.json({ error: 'Invalid channel configuration' }, 400);
    const saved = db.insert(notificationChannels).values({ ...input, id, type, configEnc,
      eventsJson: JSON.stringify(events), createdAt: Date.now() }).returning().get();
    startTelegramPolling();
    return c.json(channelInfo(saved), 201);
  })
  .patch('/:id', jsonBody(editChannel), (c) => {
    const row = db.select().from(notificationChannels).where(eq(notificationChannels.id, c.req.param('id'))).get();
    if (!row) return c.json({ error: 'Channel not found' }, 404);
    const { config, events, ...input } = c.req.valid('json');
    const configEnc = config ? encryptChannelConfig(row.id, row.type, config) : row.configEnc;
    if (!configEnc) return c.json({ error: 'Invalid channel configuration' }, 400);
    const saved = db.update(notificationChannels).set({ ...input, configEnc, eventsJson: events ? JSON.stringify(events) : undefined })
      .where(eq(notificationChannels.id, row.id)).returning().get();
    startTelegramPolling();
    return c.json(channelInfo(saved));
  })
  .delete('/:id', (c) => {
    const removed = db.delete(notificationChannels).where(eq(notificationChannels.id, c.req.param('id')))
      .returning({ id: notificationChannels.id }).get();
    startTelegramPolling();
    return removed ? c.body(null, 204) : c.json({ error: 'Channel not found' }, 404);
  })
  .post('/:id/test', async (c) => {
    const row = db.select().from(notificationChannels).where(eq(notificationChannels.id, c.req.param('id'))).get();
    if (!row) return c.json({ error: 'Channel not found' }, 404);
    try {
      await sendNotification(row, { event: 'notification.test', title: 'Flarehub notification test', body: 'This channel received a test message.' });
    } catch {
      return c.json({ error: 'Test notification failed' }, 502);
    }
    return c.json({ ok: true });
  });

const imBindings = new Hono<AppEnv>()
  .use(requireAuth, requireCapability('system:admin'))
  .get('/', (c) => c.json({ bindings: db.select().from(imUserBindings).orderBy(desc(imUserBindings.createdAt)).all() }))
  .post('/', jsonBody(bindImUser), (c) => {
    const input = c.req.valid('json');
    const user = db.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).get();
    if (!user) return c.json({ error: 'User not found' }, 404);
    const binding = db.insert(imUserBindings).values({ ...input, id: crypto.randomUUID(), createdAt: Date.now() })
      .onConflictDoNothing({ target: [imUserBindings.platform, imUserBindings.externalUserId] }).returning().get();
    return binding ? c.json(binding, 201) : c.json({ error: 'IM user is already bound' }, 409);
  })
  .delete('/:id', (c) => db.delete(imUserBindings).where(eq(imUserBindings.id, c.req.param('id'))).returning({ id: imUserBindings.id }).get()
    ? c.body(null, 204) : c.json({ error: 'IM binding not found' }, 404));

export const mcpAdminRoutes = new Hono<AppEnv>()
  .onError((err) => {
    if (err instanceof McpError) return Response.json({ error: err.message }, { status: err.status });
    throw err;
  })
  .get('/mcp/tokens', requireAuth, (c) => c.json({ tokens: listMcpTokens(c.get('principal').userId) }))
  .post('/mcp/tokens', requireAuth, requireCapability('mcp:token_manage'), jsonBody(createMcpTokenSchema), (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(createMcpToken(c.get('principal'), c.req.valid('json')), 201);
  })
  .delete('/mcp/tokens/:id', requireAuth, (c) => revokeMcpToken(c.get('principal').userId, c.req.param('id'))
    ? c.body(null, 204) : c.json({ error: 'Token not found' }, 404))
  .get('/approvals', requireAuth, queryParams(pagination), (c) => {
    const { limit, offset } = c.req.valid('query');
    return c.json({ approvals: listApprovals(c.get('principal'), limit, offset) });
  })
  .get('/approvals/:id', requireAuth, (c) => {
    expireApprovals();
    const row = db.select().from(approvalRequests).where(eq(approvalRequests.id, c.req.param('id'))).get();
    if (!row || !canSeeApproval(c.get('principal'), row)) return c.json({ error: 'Approval not found' }, 404);
    return c.json(serializeApproval(row));
  })
  .post('/approvals/:id/approve', requireAuth, async (c) =>
    c.json(await decideApproval(c.req.param('id'), 'approved', c.get('principal').userId, 'web')))
  .post('/approvals/:id/reject', requireAuth, async (c) =>
    c.json(await decideApproval(c.req.param('id'), 'rejected', c.get('principal').userId, 'web')))
  .route('/notifications/channels', channels)
  .route('/notifications/im-bindings', imBindings)
  .get('/notifications/inbox', requireAuth, queryParams(pagination), (c) => {
    const { limit, offset } = c.req.valid('query');
    return c.json({ notifications: db.select().from(inAppNotifications).where(eq(inAppNotifications.userId, c.get('principal').userId))
      .orderBy(desc(inAppNotifications.createdAt)).limit(limit).offset(offset).all() });
  })
  .post('/notifications/inbox/:id/read', requireAuth, (c) => {
    const filter = and(eq(inAppNotifications.id, c.req.param('id')), eq(inAppNotifications.userId, c.get('principal').userId));
    db.update(inAppNotifications).set({ readAt: Date.now() }).where(and(filter, isNull(inAppNotifications.readAt))).run();
    return db.select({ id: inAppNotifications.id }).from(inAppNotifications).where(filter).get()
      ? c.body(null, 204) : c.json({ error: 'Notification not found' }, 404);
  });
