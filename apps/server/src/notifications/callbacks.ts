import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { db } from '../db';
import { imUserBindings } from '../db/mcp-tables';
import { decideApproval } from '../mcp/guardrails';
import { McpError } from '../mcp/tokens';
import { activeChannels, readChannelConfig, telegramCall, type FeishuConfig, type TelegramConfig } from './dispatcher';
import { log } from '../lib/log';

const callbackAction = /^(approve|reject):([0-9a-f-]{36})$/;
const idSchema = z.string().uuid();
const telegramUpdate = z.object({
  callback_query: z.object({
    id: z.string(), from: z.object({ id: z.number().int().positive().safe() }), data: z.string(),
    message: z.object({ chat: z.object({ id: z.number().int().safe() }) }),
  }),
});
const feishuAction = z.object({
  schema: z.literal('2.0'),
  header: z.object({ token: z.string(), app_id: z.string(), event_type: z.literal('card.action.trigger') }),
  event: z.object({ operator: z.object({ open_id: z.string() }), action: z.object({ value: z.object({ decision: z.string() }) }) }),
});
const feishuChallenge = z.object({ type: z.literal('url_verification'), challenge: z.string(), token: z.string() });

function matchesSecret(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function decideFromIm(platform: 'telegram' | 'feishu', externalUserId: string, action: string) {
  const match = callbackAction.exec(action);
  if (!match || !idSchema.safeParse(match[2]).success) throw new McpError(400, 'Invalid approval action');
  const binding = db.select().from(imUserBindings).where(and(eq(imUserBindings.platform, platform),
    eq(imUserBindings.externalUserId, externalUserId))).get();
  if (!binding) throw new McpError(403, 'IM user is not bound');
  return decideApproval(match[2]!, match[1] === 'approve' ? 'approved' : 'rejected', binding.userId, platform, platform === 'feishu');
}

async function handleTelegram(settings: TelegramConfig, update: unknown) {
  const parsed = telegramUpdate.safeParse(update);
  if (!parsed.success) return null;
  const query = parsed.data.callback_query;
  if (String(query.message.chat.id) !== settings.chatId) throw new McpError(403, 'Unexpected Telegram chat');
  let text = 'Decision recorded';
  try {
    const approval = await decideFromIm('telegram', String(query.from.id), query.data);
    text = approval.status === 'failed' ? 'Cloudflare execution failed. Check Flarehub.' : `Approval ${approval.status}`;
    return approval;
  } catch (err) {
    text = err instanceof McpError ? err.message : 'Could not process the decision';
    throw err;
  } finally {
    void telegramCall(settings, 'answerCallbackQuery', { callback_query_id: query.id, text }).catch(() => {});
  }
}

const FEISHU_MAX_SKEW_SECONDS = 5 * 60;

function parseFeishu(settings: FeishuConfig, raw: string, timestamp?: string, nonce?: string, signature?: string): unknown {
  let payload = JSON.parse(raw) as unknown;
  if (!settings.encryptKey) return payload;
  const envelope = z.object({ encrypt: z.string() }).safeParse(payload);
  if (!envelope.success) throw new McpError(401, 'Expected encrypted Feishu callback');
  const key = createHash('sha256').update(settings.encryptKey).digest();
  const encrypted = Buffer.from(envelope.data.encrypt, 'base64');
  if (encrypted.length < 32) throw new McpError(401, 'Invalid Feishu callback');
  const decipher = createDecipheriv('aes-256-cbc', key, encrypted.subarray(0, 16));
  payload = JSON.parse(Buffer.concat([decipher.update(encrypted.subarray(16)), decipher.final()]).toString('utf8'));
  if (feishuChallenge.safeParse(payload).success) return payload;
  const expected = createHash('sha256').update(`${timestamp}${nonce}${settings.encryptKey}${raw}`).digest('hex');
  if (!timestamp || !nonce || !matchesSecret(signature, expected)) throw new McpError(401, 'Invalid Feishu signature');
  // The signature covers the timestamp, so a captured callback cannot be replayed once it is a few minutes old.
  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) <= FEISHU_MAX_SKEW_SECONDS)) throw new McpError(401, 'Stale Feishu callback');
  return payload;
}

export const imWebhookRoutes = new Hono()
  .use('*', bodyLimit({ maxSize: 64 * 1024 }))
  .post('/telegram/:channelId', async (c) => {
    const channel = activeChannels('telegram').find(({ id }) => id === c.req.param('channelId'));
    if (!channel) return c.json({ error: 'Channel not found' }, 404);
    const settings = readChannelConfig({ ...channel, type: 'telegram' });
    if (!settings.secret || settings.longPolling || !matchesSecret(c.req.header('X-Telegram-Bot-Api-Secret-Token'), settings.secret)) {
      return c.json({ error: 'Invalid Telegram webhook credentials' }, 401);
    }
    const update: unknown = await c.req.json().catch(() => null);
    if (!update) return c.json({ error: 'Invalid Telegram update' }, 400);
    try {
      const approval = await handleTelegram(settings, update);
      return c.json({ ok: true, status: approval?.status });
    } catch (err) {
      if (err instanceof McpError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  })
  .post('/feishu/:channelId', async (c) => {
    const channel = activeChannels('feishu').find(({ id }) => id === c.req.param('channelId'));
    if (!channel) return c.json({ error: 'Channel not found' }, 404);
    const settings = readChannelConfig({ ...channel, type: 'feishu' });
    if (!('appId' in settings)) return c.json({ error: 'Interactive Feishu app required' }, 403);
    let payload: unknown;
    try {
      payload = parseFeishu(settings, await c.req.text(), c.req.header('X-Lark-Request-Timestamp'),
        c.req.header('X-Lark-Request-Nonce'), c.req.header('X-Lark-Signature'));
    } catch (err) {
      if (err instanceof McpError) return c.json({ error: err.message }, err.status);
      return c.json({ error: 'Invalid Feishu callback' }, 400);
    }
    const challenge = feishuChallenge.safeParse(payload);
    if (challenge.success) {
      if (!matchesSecret(challenge.data.token, settings.secret)) return c.json({ error: 'Invalid Feishu token' }, 401);
      return c.json({ challenge: challenge.data.challenge });
    }
    const parsed = feishuAction.safeParse(payload);
    if (!parsed.success) return c.json({ error: 'Invalid Feishu card action' }, 400);
    const { header, event } = parsed.data;
    if (header.app_id !== settings.appId || !matchesSecret(header.token, settings.secret)) {
      return c.json({ error: 'Invalid Feishu token' }, 401);
    }
    try {
      const approval = await decideFromIm('feishu', event.operator.open_id, event.action.value.decision);
      return c.json({ toast: { type: 'success', content: approval.status === 'approved' ? 'Approved. Execution started.' : 'Rejected.' } });
    } catch (err) {
      if (err instanceof McpError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });

async function pollTelegram(settings: TelegramConfig, signal: AbortSignal) {
  let offset: number | undefined;
  while (!signal.aborted) {
    try {
      const updates = await telegramCall<Array<{ update_id: number }>>(settings, 'getUpdates', {
        offset, timeout: 25, allowed_updates: ['callback_query'],
      }, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      for (const update of updates) {
        if (signal.aborted) return;
        try {
          await handleTelegram(settings, update);
        } catch (err) {
          if (!(err instanceof McpError)) throw err;
        }
        offset = update.update_id + 1;
      }
    } catch {
      if (!signal.aborted) await delay(3000, undefined, { signal, ref: false }).catch(() => {});
    }
  }
}

const pollers = new Map<string, { configEnc: string; controller: AbortController }>();

/** Reconcile polling on startup and after channel changes. Telegram webhook mode uses no poller. */
export function startTelegramPolling() {
  const channels = activeChannels('telegram');
  for (const [id, poller] of pollers) {
    if (!channels.some((channel) => channel.id === id && channel.configEnc === poller.configEnc)) {
      poller.controller.abort();
      pollers.delete(id);
    }
  }
  for (const channel of channels) {
    if (pollers.has(channel.id)) continue;
    try {
      const settings = readChannelConfig({ ...channel, type: 'telegram' });
      if (!settings.longPolling) continue;
      const controller = new AbortController();
      pollers.set(channel.id, { configEnc: channel.configEnc, controller });
      void pollTelegram(settings, controller.signal);
    } catch {
      log.warn('Telegram polling configuration is unavailable', channel.id);
    }
  }
}
