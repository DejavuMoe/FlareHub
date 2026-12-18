import { integer, sqliteTable, text, uniqueIndex, index } from 'drizzle-orm/sqlite-core';

// 1. Identity & RBAC
export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  displayName: text('display_name').notNull(),
  passwordHash: text('password_hash').notNull(),
  totpSecretEnc: text('totp_secret_enc'),
  totpEnabled: integer('totp_enabled', { mode: 'boolean' }).notNull().default(false),
  status: text('status').notNull().default('active'), // active | disabled
  isOwner: integer('is_owner', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const userPasskeys = sqliteTable('user_passkeys', {
  id: text('id').primaryKey(),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  credentialId: text('credential_id').notNull().unique(),
  publicKey: text('public_key').notNull(), // base64url encoded Uint8Array
  counter: integer('counter').notNull().default(0),
  transportsJson: text('transports_json'),
  name: text('name').notNull(),
  createdAt: integer('created_at').notNull(),
});

/**
 * Single sign-on identities linked to a user. A later sign-in finds the user by (provider, issuer, subject), never by
 * email again, so an email address that moves to another person at the provider cannot take over this account.
 */
export const userSsoIdentities = sqliteTable(
  'user_sso_identities',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(), // oidc | access
    issuer: text('issuer').notNull(),
    subject: text('subject').notNull(),
    email: text('email').notNull(),
    createdAt: integer('created_at').notNull(),
    lastLoginAt: integer('last_login_at'),
  },
  (t) => [
    uniqueIndex('idx_sso_identity_subject').on(t.provider, t.issuer, t.subject),
    uniqueIndex('idx_sso_identity_user').on(t.userId, t.provider, t.issuer),
  ]
);

export const roles = sqliteTable('roles', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  description: text('description').notNull().default(''),
  isBuiltin: integer('is_builtin', { mode: 'boolean' }).notNull().default(false),
  capabilitiesJson: text('capabilities_json').notNull(), // JSON string[]
  createdAt: integer('created_at').notNull(),
});

export const userRoleBindings = sqliteTable(
  'user_role_bindings',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: text('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'cascade' }),
    scopeType: text('scope_type').notNull(), // global | account | zone
    scopeId: text('scope_id'), // null for global; cf_account_id or cf_zone_id
    createdAt: integer('created_at').notNull(),
    /** Provider whose sign-ins keep this global binding in step (`*_SYNC_ROLES`, migration 15); null when granted by hand. */
    managedBy: text('managed_by'), // oidc | access
  },
  (t) => [index('idx_bindings_user').on(t.userId)]
);

export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: integer('expires_at').notNull(),
    ip: text('ip'),
    userAgent: text('user_agent'),
    createdAt: integer('created_at').notNull(),
    /** ID token of an OIDC sign-in, encrypted (`sessionIdTokenAad`): the hint for signing out of the provider (migration 15). */
    oidcIdTokenEnc: text('oidc_id_token_enc'),
  },
  (t) => [index('idx_sessions_user').on(t.userId)]
);

/** Personal access tokens: `Authorization: Bearer fhpat_…` for the CLI and scripts (migration 10). */
export const personalAccessTokens = sqliteTable(
  'personal_access_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    tokenPrefix: text('token_prefix').notNull(),
    expiresAt: integer('expires_at'),
    lastUsedAt: integer('last_used_at'),
    revokedAt: integer('revoked_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_pat_user').on(t.userId)]
);

// 2. Cloudflare Credentials & Asset Cache
export const cfCredentials = sqliteTable('cf_credentials', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  authType: text('auth_type').notNull(), // user_token | account_token | global_key
  encryptedSecret: text('encrypted_secret').notNull(),
  accountIdHint: text('account_id_hint'),
  emailHint: text('email_hint'),
  expiresAt: integer('expires_at'),
  status: text('status').notNull().default('active'), // active | invalid | expired
  lastVerifiedAt: integer('last_verified_at'),
  lastError: text('last_error'),
  createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  /** `<expiresAt>:<days>` of the last expiry reminder sent, so each stage is announced once per expiry date. */
  expiryReminded: text('expiry_reminded'),
  /** Cloudflare user id behind a User API Token or Global API Key; null when unknown or not applicable. */
  cfUserId: text('cf_user_id'),
});

export const cfAccounts = sqliteTable(
  'cf_accounts',
  {
    id: text('id').primaryKey(),
    credentialId: text('credential_id')
      .notNull()
      .references(() => cfCredentials.id, { onDelete: 'cascade' }),
    cfAccountId: text('cf_account_id').notNull(),
    name: text('name').notNull(),
    syncedAt: integer('synced_at').notNull(),
  },
  (t) => [uniqueIndex('uidx_cred_account').on(t.credentialId, t.cfAccountId)]
);

export const cfZones = sqliteTable(
  'cf_zones',
  {
    id: text('id').primaryKey(),
    credentialId: text('credential_id')
      .notNull()
      .references(() => cfCredentials.id, { onDelete: 'cascade' }),
    cfAccountId: text('cf_account_id').notNull(),
    cfZoneId: text('cf_zone_id').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull(),
    planId: text('plan_id').notNull().default('free'),
    planName: text('plan_name').notNull().default('Free Website'),
    nameServersJson: text('name_servers_json').notNull().default('[]'),
    paused: integer('paused', { mode: 'boolean' }).notNull().default(false),
    syncedAt: integer('synced_at').notNull(),
  },
  (t) => [
    uniqueIndex('uidx_cred_zone').on(t.credentialId, t.cfZoneId),
    index('idx_zones_name').on(t.name),
  ]
);

export const cfDnsRecordsCache = sqliteTable(
  'cf_dns_records_cache',
  {
    id: text('id').primaryKey(),
    cfZoneId: text('cf_zone_id').notNull(),
    cfRecordId: text('cf_record_id').notNull(),
    type: text('type').notNull(),
    name: text('name').notNull(),
    content: text('content').notNull(),
    proxied: integer('proxied', { mode: 'boolean' }).notNull().default(false),
    ttl: integer('ttl').notNull().default(1),
    priority: integer('priority'),
    comment: text('comment'),
    rawJson: text('raw_json').notNull(),
    syncedAt: integer('synced_at').notNull(),
    /** rowid of this record's row in `cf_assets_fts`, so it can be deleted without scanning the index. */
    ftsRowid: integer('fts_rowid'),
  },
  (t) => [
    uniqueIndex('uidx_zone_dns_rec').on(t.cfZoneId, t.cfRecordId),
    index('idx_dns_content').on(t.content),
  ]
);

// 3. Audit Logs & Snapshots (M7 base in M0)
export const auditLogs = sqliteTable(
  'audit_logs',
  {
    id: text('id').primaryKey(),
    actorUserId: text('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    actorMcpTokenId: text('actor_mcp_token_id'),
    actorAccessTokenId: text('actor_access_token_id'),
    action: text('action').notNull(),
    targetScope: text('target_scope').notNull(),
    summary: text('summary').notNull(),
    status: text('status').notNull(), // ok | error | denied
    cfStatusCode: integer('cf_status_code'),
    durationMs: integer('duration_ms'),
    ip: text('ip'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_audit_created').on(t.createdAt)]
);

// 4. Background jobs
/**
 * D1 SQL exports and imports (migration 13). Running rows are picked up again after a restart; `currentBookmark` is
 * what polling resumes with. `signedUrlEnc` is the finished export's download link (encrypted, server-only).
 */
/** Binds a finished export's encrypted download link (`signed_url_enc`) to its job. */
export const d1SignedUrlAad = (id: string) => `d1_transfers:${id}:signed_url`;

/** Additional authenticated data of a session's encrypted OIDC ID token. */
export const sessionIdTokenAad = (id: string) => `sessions:${id}:oidc_id_token`;

export const d1Transfers = sqliteTable(
  'd1_transfers',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(), // export | import
    cfAccountId: text('cf_account_id').notNull(),
    credentialId: text('credential_id').references(() => cfCredentials.id, { onDelete: 'set null' }),
    databaseId: text('database_id').notNull(),
    databaseName: text('database_name').notNull(),
    status: text('status').notNull(), // running | complete | error
    phase: text('phase').notNull(), // uploading | importing | exporting | done
    messagesJson: text('messages_json').notNull().default('[]'),
    error: text('error'),
    filename: text('filename'),
    bytes: integer('bytes'),
    atBookmark: text('at_bookmark'),
    currentBookmark: text('current_bookmark'),
    dumpOptionsJson: text('dump_options_json'),
    resultJson: text('result_json'),
    signedUrlEnc: text('signed_url_enc'),
    actorUserId: text('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
    actorIp: text('actor_ip'),
    actorAccessTokenId: text('actor_access_token_id'),
    auditSummary: text('audit_summary').notNull(),
    startedAt: integer('started_at').notNull(),
    finishedAt: integer('finished_at'),
  },
  (t) => [
    index('idx_d1_transfers_database').on(t.cfAccountId, t.databaseId, t.startedAt),
    index('idx_d1_transfers_status').on(t.status, t.finishedAt),
  ]
);

/**
 * The dedicated R2 token of an account reached through a Global API Key, created on request so files can go up in
 * parts (a Global API Key has no S3 credentials). One per credential and account. `encryptedValue` is the token's
 * value, encrypted with an AAD bound to the row, its account and the token id (see `r2UploadTokenAad`); S3 signs
 * with the token id and the SHA-256 of that value. `rejectedAt` / `rejection`: Cloudflare stopped accepting it.
 */
export const r2UploadTokenAad = (id: string, cfAccountId: string, tokenId: string) => `r2_upload_tokens:${id}:${cfAccountId}:${tokenId}`;

export const r2UploadTokens = sqliteTable(
  'r2_upload_tokens',
  {
    id: text('id').primaryKey(),
    credentialId: text('credential_id').notNull().references(() => cfCredentials.id, { onDelete: 'cascade' }),
    cfAccountId: text('cf_account_id').notNull(),
    tokenId: text('token_id').notNull(),
    tokenName: text('token_name').notNull(),
    encryptedValue: text('encrypted_value').notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: integer('created_at').notNull(),
    rejectedAt: integer('rejected_at'),
    rejection: text('rejection'),
  },
  (t) => [uniqueIndex('idx_r2_upload_tokens_account').on(t.credentialId, t.cfAccountId)]
);
