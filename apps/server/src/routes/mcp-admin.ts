import { and, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  BindImUserSchema, CreateChannelSchema, EditChannelSchema, type ApprovalView, type ImBindingView, type InAppNotificationView,
  type NotificationChannelView,
} from '@flarehub/shared';
import { z } from 'zod';
import { recordAudit } from '../audit/logger';
import { resolveScopeFilter } from '../auth/scope';
import { requireAuth, requireCapability, requireSession } from '../auth/session';
import { db } from '../db';
import { approvalRequests, imUserBindings, inAppNotifications, notificationChannels } from '../db/mcp-tables';
import { users } from '../db/schema';
import { clientIp, jsonBody, queryParams, type AppEnv } from '../lib/http';
import { canSeeApproval, decideApproval, expireApprovals, serializeApproval } from '../mcp/guardrails';
import { createMcpToken, createMcpTokenSchema, listMcpTokens, McpError, revokeMcpToken } from '../mcp/tokens';
import { startTelegramPolling } from '../notifications/callbacks';
import { channelConfigIssues, encryptChannelConfig, sendNotification } from '../notifications/dispatcher';

const pagination = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
const createChannel = CreateChannelSchema;
const editChannel = EditChannelSchema;
const bindImUser = BindImUserSchema;
const invalidConfig = 'Invalid channel configuration';

function listApprovals(principal: Parameters<typeof canSeeApproval>[0], limit: number, offset: number) {
  expireApprovals();
  const scope = resolveScopeFilter(principal, 'approval:decide');
  return db.select().from(approvalRequests)
    .where(scope.all ? undefined : or(eq(approvalRequests.requesterUserId, principal.userId),
      inArray(approvalRequests.cfAccountId, scope.accountIds), inArray(approvalRequests.cfZoneId, scope.zoneIds)))
    .orderBy(desc(approvalRequests.createdAt)).limit(limit).offset(offset).all().map(serializeApproval);
}

function channelInfo({ configEnc: _config, eventsJson, ...row }: typeof notificationChannels.$inferSelect): NotificationChannelView {
  return { ...row, events: JSON.parse(eventsJson) as string[] };
}

const channels = new Hono<AppEnv>()
  .use(requireAuth, requireCapability('system:admin'))
  .get('/', (c) => c.json({ channels: db.select().from(notificationChannels).orderBy(desc(notificationChannels.createdAt)).all().map(channelInfo) }))
  .post('/', jsonBody(createChannel), (c) => {
    const { config, type, events, ...input } = c.req.valid('json');
    const issues = channelConfigIssues(type, config);
    if (issues) return c.json({ error: invalidConfig, issues }, 400);
    const id = crypto.randomUUID();
    const configEnc = encryptChannelConfig(id, type, config);
    if (!configEnc) return c.json({ error: invalidConfig }, 400);
    const saved = db.insert(notificationChannels).values({ ...input, id, type, configEnc,
      eventsJson: JSON.stringify(events), createdAt: Date.now() }).returning().get();
    startTelegramPolling();
    return c.json(channelInfo(saved), 201);
  })
  .patch('/:id', jsonBody(editChannel), (c) => {
    const row = db.select().from(notificationChannels).where(eq(notificationChannels.id, c.req.param('id'))).get();
    if (!row) return c.json({ error: 'Channel not found' }, 404);
    const { config, events, ...input } = c.req.valid('json');
    const issues = config ? channelConfigIssues(row.type, config) : null;
    if (issues) return c.json({ error: invalidConfig, issues }, 400);
    const configEnc = config ? encryptChannelConfig(row.id, row.type, config) : row.configEnc;
    if (!configEnc) return c.json({ error: invalidConfig }, 400);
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
  .get('/', (c) => c.json({ bindings: db.select().from(imUserBindings).orderBy(desc(imUserBindings.createdAt)).all() satisfies ImBindingView[] }))
  .post('/', jsonBody(bindImUser), (c) => {
    const input = c.req.valid('json');
    const user = db.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).get();
    if (!user) return c.json({ error: 'User not found' }, 404);
    const binding = db.insert(imUserBindings).values({ ...input, id: crypto.randomUUID(), createdAt: Date.now() })
      .onConflictDoNothing({ target: [imUserBindings.platform, imUserBindings.externalUserId] }).returning().get();
    return binding ? c.json(binding satisfies ImBindingView, 201) : c.json({ error: 'IM user is already bound' }, 409);
  })
  .delete('/:id', (c) => db.delete(imUserBindings).where(eq(imUserBindings.id, c.req.param('id'))).returning({ id: imUserBindings.id }).get()
    ? c.body(null, 204) : c.json({ error: 'IM binding not found' }, 404));

export const mcpAdminRoutes = new Hono<AppEnv>()
  .onError((err) => {
    if (err instanceof McpError) return Response.json({ error: err.message }, { status: err.status });
    throw err;
  })
  .get('/mcp/tokens', requireAuth, (c) => c.json({ tokens: listMcpTokens(c.get('principal').userId) }))
  // Minting or revoking MCP tokens needs a browser session: a personal access token cannot hand out more tokens.
  // Both are audited like personal access tokens: an MCP token lets an agent act with the owner's permissions.
  .post('/mcp/tokens', requireAuth, requireSession, requireCapability('mcp:token_manage'), jsonBody(createMcpTokenSchema), async (c) => {
    const principal = c.get('principal');
    const created = createMcpToken(principal, c.req.valid('json'));
    const scopes = created.grants.map((grant) => (grant.scopeType === 'global' ? 'global' : `${grant.scopeType}:${grant.scopeId}`)).join(', ');
    await recordAudit({
      actorUserId: principal.userId, action: 'mcp.token.create', targetScope: 'global',
      summary: `MCP token "${created.name}" (${created.tokenPrefix}…) created by ${principal.email}: risk ${created.maxRiskLevel}, ${
        created.grants.reduce((sum, grant) => sum + grant.capabilities.length, 0)} capabilities in ${scopes}${
        created.allowRawOpenapi ? ', raw OpenAPI allowed' : ''}, ${
        created.expiresAt === null ? 'no expiry' : `expires ${new Date(created.expiresAt).toISOString().slice(0, 10)}`}`,
      status: 'ok', ip: clientIp(c),
    });
    c.header('Cache-Control', 'no-store');
    return c.json(created, 201);
  })
  .delete('/mcp/tokens/:id', requireAuth, requireSession, async (c) => {
    const principal = c.get('principal');
    const revoked = revokeMcpToken(principal.userId, c.req.param('id'));
    if (!revoked) return c.json({ error: 'Token not found' }, 404);
    await recordAudit({
      actorUserId: principal.userId, action: 'mcp.token.revoke', targetScope: 'global',
      summary: `MCP token "${revoked.name}" (${revoked.tokenPrefix}…) revoked by ${principal.email}`, status: 'ok', ip: clientIp(c),
    });
    return c.body(null, 204);
  })
  .get('/approvals', requireAuth, queryParams(pagination), (c) => {
    const { limit, offset } = c.req.valid('query');
    return c.json({ approvals: listApprovals(c.get('principal'), limit, offset) satisfies ApprovalView[] });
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
      .orderBy(desc(inAppNotifications.createdAt)).limit(limit).offset(offset).all() satisfies InAppNotificationView[] });
  })
  .post('/notifications/inbox/:id/read', requireAuth, (c) => {
    const filter = and(eq(inAppNotifications.id, c.req.param('id')), eq(inAppNotifications.userId, c.get('principal').userId));
    db.update(inAppNotifications).set({ readAt: Date.now() }).where(and(filter, isNull(inAppNotifications.readAt))).run();
    return db.select({ id: inAppNotifications.id }).from(inAppNotifications).where(filter).get()
      ? c.body(null, 204) : c.json({ error: 'Notification not found' }, 404);
  });
