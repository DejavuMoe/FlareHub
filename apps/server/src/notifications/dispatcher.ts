import { createHmac } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { hasCapability, loadPrincipal } from '../auth/rbac';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { config } from '../config';
import { decryptSecret, encryptSecret } from '../crypto/vault';
import { db } from '../db';
import { inAppNotifications, notificationChannels, type approvalRequests } from '../db/mcp-tables';
import { users } from '../db/schema';
import { assertPublicDestination } from './egress';
import { deliver } from './outbox';

export const approvalEvent = 'approval.pending';
export const driftEvent = 'drift.detected';
/** A stored Cloudflare credential needs attention: it expires soon, or Cloudflare stopped accepting it. */
export const credentialEvent = 'credential.attention';
const httpsUrl = z.string().url().max(2048).refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
}, 'Use an HTTPS webhook URL');
const secret = z.string().min(1).max(256);
const webhook = z.object({ webhookUrl: httpsUrl }).strict();
const telegram = z.object({
  botToken: z.string().regex(/^\d+:[A-Za-z0-9_-]{10,128}$/),
  chatId: z.string().regex(/^-?\d{1,16}$/),
  secret: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/).optional(),
  longPolling: z.boolean().default(false),
}).strict();
const feishuApp = z.object({
  appId: secret, appSecret: secret, chatId: secret, secret, encryptKey: secret.optional(),
}).strict();

export const channelConfigSchemas = {
  webhook: webhook.extend({ secret: secret.optional(), payload: z.record(z.string(), z.unknown()).optional() }),
  slack: webhook,
  discord: webhook,
  telegram,
  feishu: z.union([feishuApp, webhook.extend({ secret: secret.optional() })]),
};

export type Channel = typeof notificationChannels.$inferSelect;
type ChannelType = Channel['type'];
type Approval = typeof approvalRequests.$inferSelect;
export type TelegramConfig = z.output<typeof telegram>;
export type FeishuConfig = z.output<typeof feishuApp>;

export function encryptChannelConfig<T extends ChannelType>(id: string, type: T, value: unknown) {
  const parsed = channelConfigSchemas[type].safeParse(value);
  return parsed.success ? encryptSecret(JSON.stringify(parsed.data), `notif_ch:${id}`) : null;
}

export function readChannelConfig<T extends ChannelType>(channel: Channel & { type: T }): z.output<(typeof channelConfigSchemas)[T]>;
export function readChannelConfig(channel: Channel) {
  return channelConfigSchemas[channel.type].parse(JSON.parse(decryptSecret(channel.configEnc, `notif_ch:${channel.id}`)));
}

export function activeChannels(type?: ChannelType) {
  return db.select().from(notificationChannels).where(and(eq(notificationChannels.enabled, true),
    type ? eq(notificationChannels.type, type) : undefined)).all();
}

async function post(url: string, payload: unknown, headers: Record<string, string> = {}, signal = AbortSignal.timeout(6000)) {
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    redirect: 'error', body: JSON.stringify(payload), signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Notification provider returned HTTP ${response.status}`);
  }
  return response;
}

export async function telegramCall<T>(settings: TelegramConfig, method: 'sendMessage' | 'getUpdates' | 'answerCallbackQuery',
  payload: unknown, signal?: AbortSignal): Promise<T> {
  const response = await post(`https://api.telegram.org/bot${settings.botToken}/${method}`, payload, {}, signal);
  const envelope = await response.json() as { ok: boolean; result: T };
  if (!envelope.ok) throw new Error('Telegram rejected the request');
  return envelope.result;
}

/** POST to a URL an administrator typed in: only public destinations (see egress.ts). */
async function postToChannelUrl(url: string, payload: unknown, headers?: Record<string, string>) {
  await assertPublicDestination(url);
  return post(url, payload, headers);
}

async function sendWebhook(url: string, payload: unknown, headers?: Record<string, string>) {
  const response = await postToChannelUrl(url, payload, headers);
  await response.body?.cancel();
}

export type Notification = {
  event: typeof approvalEvent | typeof driftEvent | typeof credentialEvent | 'notification.test';
  title: string;
  body: string;
  approvalId?: string;
  link?: string;
};

function approvalButtons(approvalId: string | undefined) {
  if (!approvalId) return [];
  return [
    { label: 'Approve', value: `approve:${approvalId}` },
    { label: 'Reject', value: `reject:${approvalId}` },
  ];
}

async function sendFeishu(settings: FeishuConfig, notification: Notification, text: string) {
  const auth = await post('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    app_id: settings.appId, app_secret: settings.appSecret,
  });
  const token = await auth.json() as { code?: number; tenant_access_token?: string };
  if (token.code !== 0 || !token.tenant_access_token) throw new Error('Feishu app authentication failed');
  const content = {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: notification.title } },
    body: { elements: [
      { tag: 'div', text: { tag: 'plain_text', content: text } },
      ...approvalButtons(notification.approvalId).map(({ label, value }) => ({
        tag: 'button', text: { tag: 'plain_text', content: label },
        behaviors: [{ type: 'callback', value: { decision: value } }],
      })),
    ] },
  };
  const response = await post('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id', {
    receive_id: settings.chatId, msg_type: 'interactive', content: JSON.stringify(content),
  }, { Authorization: `Bearer ${token.tenant_access_token}` });
  const result = await response.json() as { code?: number };
  if (result.code !== 0) throw new Error('Feishu rejected the card');
}

export async function sendNotification(channel: Channel, notification: Notification) {
  const text = [notification.title, notification.body, notification.link].filter(Boolean).join('\n');
  switch (channel.type) {
    case 'telegram': {
      const settings = readChannelConfig({ ...channel, type: 'telegram' });
      const buttons = approvalButtons(notification.approvalId);
      await telegramCall(settings, 'sendMessage', {
        chat_id: settings.chatId, text: text.slice(0, 4000),
        reply_markup: buttons.length && (settings.secret || settings.longPolling) ? {
          inline_keyboard: [buttons.map(({ label, value }) => ({ text: label, callback_data: value }))],
        } : undefined,
      });
      break;
    }
    case 'feishu': {
      const settings = readChannelConfig({ ...channel, type: 'feishu' });
      if ('appId' in settings) {
        await sendFeishu(settings, notification, text);
      } else {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signature = settings.secret ? {
          timestamp, sign: createHmac('sha256', `${timestamp}\n${settings.secret}`).digest('base64'),
        } : {};
        const response = await postToChannelUrl(settings.webhookUrl, { msg_type: 'text', content: { text }, ...signature });
        const result = await response.json() as { code?: number; StatusCode?: number };
        if ((result.code ?? result.StatusCode) !== 0) throw new Error('Feishu rejected the message');
      }
      break;
    }
    case 'slack':
      await sendWebhook(readChannelConfig({ ...channel, type: 'slack' }).webhookUrl, {
        text: text.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!),
      });
      break;
    case 'discord':
      await sendWebhook(readChannelConfig({ ...channel, type: 'discord' }).webhookUrl,
        { content: text.slice(0, 2000), allowed_mentions: { parse: [] } });
      break;
    case 'webhook': {
      const settings = readChannelConfig({ ...channel, type: 'webhook' });
      const payload = { ...settings.payload, ...notification };
      const headers = settings.secret ? {
        'X-Flarehub-Signature': `sha256=${createHmac('sha256', settings.secret).update(JSON.stringify(payload)).digest('hex')}`,
      } : undefined;
      await sendWebhook(settings.webhookUrl, payload, headers);
    }
  }
}

export async function dispatchApproval(approval: Approval, tokenName: string) {
  const target = { cfAccountId: approval.cfAccountId, cfZoneId: approval.cfZoneId ?? undefined };
  const title = `${approval.riskLevel} approval requested`;
  const diff = JSON.parse(approval.dryRunDiffJson) as { method: string; path: string };
  const body = [
    `${sanitizeUpstreamMessage(tokenName)} requested ${diff.method} ${sanitizeUpstreamMessage(diff.path)}`,
    `Account ${target.cfAccountId}${target.cfZoneId ? ` · Zone ${target.cfZoneId}` : ''}`,
    approval.reason, approval.dryRunDiffJson.slice(0, 1100),
  ].join('\n');
  const link = `/approvals/${approval.id}`;
  const candidates = db.select({ id: users.id }).from(users).where(eq(users.status, 'active')).all();
  const approvers = await Promise.all(candidates.map(({ id }) => loadPrincipal(id)));
  for (const approver of approvers) {
    if (approver && hasCapability(approver, 'approval:decide', target)) {
      db.insert(inAppNotifications).values({ id: crypto.randomUUID(), userId: approver.userId,
        type: approvalEvent, title, body, link, createdAt: Date.now() }).run();
    }
  }
  const notification = { event: approvalEvent, title, body, approvalId: approval.id, link: new URL(link, config.origin).href } as const;
  await Promise.all(activeChannels().map((channel) => deliver(channel, notification)));
}
