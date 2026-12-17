import { z } from 'zod';
import { CapabilitySchema, ScopeTypeSchema, type Capability, type ScopeType } from './rbac';
import { FORMATS, formatted, keyed } from './validation';

/** MCP tokens and the notification channels approvals are sent to. */

export const RISK_LEVELS = ['L0', 'L1', 'L2'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

/** Capabilities an MCP token can carry; anything else stays with signed-in users. */
export const MCP_TOKEN_CAPABILITIES = [
  'asset:read', 'openapi:read', 'dns:write', 'cache:purge', 'ssl:write',
  'rulesets:write', 'tweaks:write', 'openapi:execute_write',
] as const satisfies readonly Capability[];

const scopeId = z.string().min(1).pipe(formatted('resourceId'));

export const McpTokenScopeSchema = z.discriminatedUnion('scopeType', [
  z.object({ scopeType: ScopeTypeSchema.extract(['global']), scopeId: z.null().optional() }),
  z.object({ scopeType: ScopeTypeSchema.extract(['account']), scopeId }),
  z.object({ scopeType: ScopeTypeSchema.extract(['zone']), scopeId }),
]);

export const CreateMcpTokenSchema = z.object({
  name: z.string().trim().min(1).max(100),
  maxRiskLevel: z.enum(RISK_LEVELS).default('L0'),
  scopes: z.array(McpTokenScopeSchema).min(1).max(100).optional(),
  capabilities: z.array(CapabilitySchema).min(1).max(MCP_TOKEN_CAPABILITIES.length).optional(),
  allowRawOpenapi: z.boolean().default(false),
  autoApproveL1: z.boolean().default(false),
  expiresAt: z.string().datetime().nullable().optional(),
}).strict();

export type CreateMcpTokenInput = z.input<typeof CreateMcpTokenSchema>;

export const APPROVAL_EVENT = 'approval.pending';
export const DRIFT_EVENT = 'drift.detected';
/** A stored Cloudflare credential needs attention: it expires soon, or Cloudflare stopped accepting it. */
export const CREDENTIAL_EVENT = 'credential.attention';
/** A domain registered with Cloudflare Registrar expires soon. */
export const REGISTRAR_EVENT = 'registrar.expiring';
export const NOTIFICATION_EVENTS = [APPROVAL_EVENT, DRIFT_EVENT, CREDENTIAL_EVENT, REGISTRAR_EVENT] as const;
export type NotificationEvent = (typeof NOTIFICATION_EVENTS)[number];

export const CHANNEL_TYPES = ['webhook', 'telegram', 'slack', 'discord', 'feishu'] as const;
export type ChannelType = (typeof CHANNEL_TYPES)[number];
export const IM_PLATFORMS = ['telegram', 'feishu'] as const;
export type ImPlatform = (typeof IM_PLATFORMS)[number];

const httpsUrl = z.string().trim().min(1).max(2048).refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password;
}, { message: 'Use an HTTPS webhook URL', ...keyed('httpsUrl') });
const secret = z.string().trim().min(1).max(256);
const webhook = z.object({ webhookUrl: httpsUrl }).strict();

export const TelegramConfigSchema = z.object({
  botToken: z.string().trim().min(1).pipe(formatted('telegramBotToken')),
  chatId: z.string().trim().min(1).pipe(formatted('telegramChatId')),
  secret: formatted('telegramSecret').optional(),
  longPolling: z.boolean().default(false),
}).strict();
export const FeishuAppConfigSchema = z.object({
  appId: secret, appSecret: secret, chatId: secret, secret, encryptKey: secret.optional(),
}).strict();
export const FeishuWebhookConfigSchema = webhook.extend({ secret: secret.optional() });

/** How a channel's settings are checked when it is created or its settings are replaced. */
export const CHANNEL_CONFIG_SCHEMAS = {
  webhook: webhook.extend({ secret: secret.optional(), payload: z.record(z.string(), z.unknown()).optional() }),
  slack: webhook,
  discord: webhook,
  telegram: TelegramConfigSchema,
  feishu: z.union([FeishuAppConfigSchema, FeishuWebhookConfigSchema]),
};

/**
 * The schema for one channel's settings. Feishu takes either an app or a webhook; the settings say which (an app
 * has an `appId`), so a mistake is reported on its field instead of as "matches neither".
 */
export function channelConfigSchema(type: ChannelType, config: unknown) {
  if (type !== 'feishu') return CHANNEL_CONFIG_SCHEMAS[type];
  return config && typeof config === 'object' && 'appId' in config ? FeishuAppConfigSchema : FeishuWebhookConfigSchema;
}

const channelFields = z.object({
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(),
  events: z.array(z.enum(NOTIFICATION_EVENTS)).max(NOTIFICATION_EVENTS.length),
  config: z.record(z.string(), z.unknown()),
});

export const CreateChannelSchema = channelFields.extend({
  type: z.enum(CHANNEL_TYPES),
  enabled: channelFields.shape.enabled.default(true),
  events: channelFields.shape.events.default([APPROVAL_EVENT]),
}).strict();

export const EditChannelSchema = channelFields.partial().strict();

export type ChannelInput = z.input<typeof CreateChannelSchema>;
export type ChannelPatch = z.input<typeof EditChannelSchema>;

export const BindImUserSchema = z.object({
  userId: z.string().min(1).max(100),
  platform: z.enum(IM_PLATFORMS),
  externalUserId: z.string().trim().min(1).max(128),
  displayLabel: z.string().trim().max(100).nullable().optional(),
}).strict().refine(({ platform, externalUserId }) => platform !== 'telegram' || FORMATS.telegramUserId.test(externalUserId),
  { path: ['externalUserId'], message: 'Telegram user ID must be numeric', params: { format: 'telegramUserId' } });

export type BindImUserInput = z.input<typeof BindImUserSchema>;

// ---- Answers (`/api/mcp/tokens`, `/api/approvals`, `/api/notifications`) ----------------------

export interface McpGrant {
  scopeType: ScopeType;
  scopeId: string | null;
  capabilities: Capability[];
}

/** An MCP token; its secret is shown once, on creation (`CreatedMcpToken`). */
export interface McpTokenView {
  id: string;
  name: string;
  userId: string;
  tokenPrefix: string;
  maxRiskLevel: RiskLevel;
  allowRawOpenapi: boolean;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
  createdAt: number;
  grants: McpGrant[];
  autoApproveL1: boolean;
}

export interface CreatedMcpToken extends McpTokenView {
  token: string;
}

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired', 'executed', 'failed'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export interface ApprovalView {
  id: string;
  mcpTokenId: string | null;
  requesterUserId: string | null;
  cfCredentialId: string | null;
  cfAccountId: string;
  cfZoneId: string | null;
  actionType: string;
  riskLevel: RiskLevel;
  reason: string;
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedVia: string | null;
  decidedAt: number | null;
  expiresAt: number;
  createdAt: number;
  dryRunDiff: unknown;
  executionResult: unknown;
}

/** A notification channel; its settings (webhook URLs, bot tokens) stay on the server. */
export interface NotificationChannelView {
  id: string;
  name: string;
  type: ChannelType;
  enabled: boolean;
  events: string[];
  createdAt: number;
}

export interface ImBindingView {
  id: string;
  userId: string;
  platform: ImPlatform;
  externalUserId: string;
  displayLabel: string | null;
  createdAt: number;
}

export interface InAppNotificationView {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  link: string | null;
  readAt: number | null;
  createdAt: number;
}
