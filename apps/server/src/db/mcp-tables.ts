import type { Database } from 'bun:sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { cfCredentials, users } from './schema';

export const riskLevels = ['L0', 'L1', 'L2'] as const;
export const channelTypes = ['webhook', 'telegram', 'slack', 'discord', 'feishu'] as const;
export const imPlatforms = ['telegram', 'feishu'] as const;
const approvalStatuses = ['pending', 'approved', 'rejected', 'expired', 'executed', 'failed'] as const;

export const mcpTokens = sqliteTable('mcp_tokens', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  tokenPrefix: text('token_prefix').notNull(),
  maxRiskLevel: text('max_risk_level', { enum: riskLevels }).notNull(),
  scopeJson: text('scope_json').notNull(),
  allowRawOpenapi: integer('allow_raw_openapi', { mode: 'boolean' }).notNull().default(false),
  expiresAt: integer('expires_at'),
  lastUsedAt: integer('last_used_at'),
  revokedAt: integer('revoked_at'),
  createdAt: integer('created_at').notNull(),
});

export const approvalRequests = sqliteTable('approval_requests', {
  id: text('id').primaryKey(),
  mcpTokenId: text('mcp_token_id').references(() => mcpTokens.id, { onDelete: 'set null' }),
  requesterUserId: text('requester_user_id').references(() => users.id, { onDelete: 'set null' }),
  cfCredentialId: text('cf_credential_id').references(() => cfCredentials.id, { onDelete: 'set null' }),
  cfAccountId: text('cf_account_id').notNull(),
  cfZoneId: text('cf_zone_id'),
  actionType: text('action_type').notNull(),
  riskLevel: text('risk_level', { enum: riskLevels }).notNull(),
  reason: text('reason').notNull(),
  requestPayloadJson: text('request_payload_json').notNull(),
  dryRunDiffJson: text('dry_run_diff_json').notNull(),
  status: text('status', { enum: approvalStatuses }).notNull().default('pending'),
  decidedBy: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
  decidedVia: text('decided_via'),
  decidedAt: integer('decided_at'),
  executionResultJson: text('execution_result_json'),
  expiresAt: integer('expires_at').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const notificationChannels = sqliteTable('notification_channels', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  type: text('type', { enum: channelTypes }).notNull(),
  configEnc: text('config_enc').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  eventsJson: text('events_json').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const imUserBindings = sqliteTable('im_user_bindings', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  platform: text('platform', { enum: imPlatforms }).notNull(),
  externalUserId: text('external_user_id').notNull(),
  displayLabel: text('display_label'),
  createdAt: integer('created_at').notNull(),
});

export const inAppNotifications = sqliteTable('in_app_notifications', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  type: text('type').notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  link: text('link'),
  readAt: integer('read_at'),
  createdAt: integer('created_at').notNull(),
});

export function initMcpTables(sqlite: Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS mcp_tokens (
      id TEXT PRIMARY KEY, name TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE, token_prefix TEXT NOT NULL,
      max_risk_level TEXT NOT NULL CHECK (max_risk_level IN ('L0', 'L1', 'L2')),
      scope_json TEXT NOT NULL, allow_raw_openapi INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER, last_used_at INTEGER, revoked_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_tokens_user ON mcp_tokens(user_id);

    CREATE TABLE IF NOT EXISTS approval_requests (
      id TEXT PRIMARY KEY,
      mcp_token_id TEXT REFERENCES mcp_tokens(id) ON DELETE SET NULL,
      requester_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      cf_credential_id TEXT REFERENCES cf_credentials(id) ON DELETE SET NULL,
      cf_account_id TEXT NOT NULL, cf_zone_id TEXT,
      action_type TEXT NOT NULL, risk_level TEXT NOT NULL CHECK (risk_level IN ('L0', 'L1', 'L2')),
      reason TEXT NOT NULL, request_payload_json TEXT NOT NULL, dry_run_diff_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'executed', 'failed')),
      decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      decided_via TEXT, decided_at INTEGER, execution_result_json TEXT,
      expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_approvals_expiry ON approval_requests(status, expires_at);

    CREATE TABLE IF NOT EXISTS notification_channels (
      id TEXT PRIMARY KEY, name TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('webhook', 'telegram', 'slack', 'discord', 'feishu')),
      config_enc TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      events_json TEXT NOT NULL, created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS im_user_bindings (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      platform TEXT NOT NULL CHECK (platform IN ('telegram', 'feishu')),
      external_user_id TEXT NOT NULL, display_label TEXT, created_at INTEGER NOT NULL,
      UNIQUE(platform, external_user_id)
    );

    CREATE TABLE IF NOT EXISTS in_app_notifications (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      link TEXT, read_at INTEGER, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON in_app_notifications(user_id, created_at);
  `);
}
