import type { Database } from 'bun:sqlite';
import { initCoreTables } from './core-tables';
import { initDriftTables } from './drift-tables';
import { initMcpTables } from './mcp-tables';
import { initRuleTemplateTables } from './rule-template-tables';
import { initWorkbenchTables } from './workbench-tables';

export interface Migration {
  /** Consecutive from 1. Stored in `PRAGMA user_version` once the migration has been applied. */
  version: number;
  name: string;
  up(sqlite: Database): void;
}

/**
 * Schema history, oldest first. Never edit or reorder an entry that has shipped: add a new one.
 *
 * Version 1 is the schema as of v0.3.3. Databases created before migrations existed report version 0 and already
 * hold these tables, which is why every statement in it is `IF NOT EXISTS`. Later entries run exactly once, so they
 * use plain `CREATE` / `ALTER` statements.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'baseline (v0.3.3)',
    up(sqlite) {
      initCoreTables(sqlite);
      initMcpTables(sqlite);
      initWorkbenchTables(sqlite);
      initDriftTables(sqlite);
      initRuleTemplateTables(sqlite);
    },
  },
  {
    version: 2,
    name: 'audit log filter indexes',
    up(sqlite) {
      // The audit page filters by actor, by action prefix and by target scope, always newest first.
      sqlite.exec(`
        CREATE INDEX idx_audit_actor_created ON audit_logs(actor_user_id, created_at);
        CREATE INDEX idx_audit_action_created ON audit_logs(action, created_at);
        CREATE INDEX idx_audit_scope_created ON audit_logs(target_scope, created_at);
      `);
    },
  },
  {
    version: 3,
    name: 'drop cached DNS and search rows of zones that are gone',
    up(sqlite) {
      // Before v0.4, deleting a zone or a credential left its DNS cache and search rows behind.
      sqlite.exec(`
        DELETE FROM cf_dns_records_cache WHERE cf_zone_id NOT IN (SELECT cf_zone_id FROM cf_zones);
        DELETE FROM cf_assets_fts WHERE asset_type = 'dns' AND cf_zone_id NOT IN (SELECT cf_zone_id FROM cf_zones);
        DELETE FROM cf_assets_fts WHERE asset_type = 'zone' AND asset_id NOT IN (SELECT id FROM cf_zones);
        DELETE FROM cf_assets_fts WHERE asset_type = 'account' AND asset_id NOT IN (SELECT id FROM cf_accounts);
      `);
    },
  },
  {
    version: 4,
    name: 'DNS cache rows remember their search row',
    up(sqlite) {
      // One pass over the search index to pair existing rows up; from here on deletes go by rowid.
      sqlite.exec(`
        ALTER TABLE cf_dns_records_cache ADD COLUMN fts_rowid INTEGER;
        CREATE TEMP TABLE fts_dns_map AS
          SELECT rowid AS fts_rowid, cf_zone_id, asset_id FROM cf_assets_fts WHERE asset_type = 'dns';
        CREATE INDEX temp.idx_fts_dns_map ON fts_dns_map(cf_zone_id, asset_id);
        UPDATE cf_dns_records_cache SET fts_rowid = (
          SELECT MAX(m.fts_rowid) FROM fts_dns_map m
          WHERE m.cf_zone_id = cf_dns_records_cache.cf_zone_id AND m.asset_id = cf_dns_records_cache.cf_record_id
        );
        -- Search rows no cached record points at (duplicates, records gone from the cache) would never be cleaned up.
        DELETE FROM cf_assets_fts WHERE rowid IN (
          SELECT fts_rowid FROM fts_dns_map
          WHERE fts_rowid NOT IN (SELECT fts_rowid FROM cf_dns_records_cache WHERE fts_rowid IS NOT NULL)
        );
        DROP TABLE fts_dns_map;
      `);
    },
  },
  {
    version: 5,
    name: 'credentials remember their last expiry reminder',
    up(sqlite) {
      sqlite.exec('ALTER TABLE cf_credentials ADD COLUMN expiry_reminded TEXT;');
    },
  },
  {
    version: 6,
    name: 'failed sign-in counters survive a restart',
    up(sqlite) {
      // key is `email:<address>` or `ip:<address>`; one row per key and 15-minute window.
      sqlite.exec(`
        CREATE TABLE auth_failures (
          key TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          first_at INTEGER NOT NULL
        ) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 7,
    name: 'outbox for notifications a channel did not accept',
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE notification_outbox (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
          notification_json TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 1,
          next_attempt_at INTEGER NOT NULL,
          last_error TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_outbox_due ON notification_outbox(next_attempt_at);
      `);
    },
  },
  {
    version: 8,
    name: 'Cloudflare rate-limit identity and blocks that survive a restart',
    up(sqlite) {
      sqlite.exec(`
        ALTER TABLE cf_credentials ADD COLUMN cf_user_id TEXT;
        CREATE TABLE cf_rate_blocks (
          key TEXT PRIMARY KEY,
          blocked_until INTEGER NOT NULL
        ) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 9,
    name: 'registrar expiry reminders already sent',
    up(sqlite) {
      // One row per domain, threshold (days before expiry) and expiry date: a renewed domain is reminded again.
      sqlite.exec(`
        CREATE TABLE registrar_reminders (
          cf_account_id TEXT NOT NULL,
          domain_name TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          threshold_days INTEGER NOT NULL,
          sent_at INTEGER NOT NULL,
          PRIMARY KEY (cf_account_id, domain_name, expires_at, threshold_days)
        ) WITHOUT ROWID;
      `);
    },
  },
  {
    version: 10,
    name: 'imported rule packs',
    up(sqlite) {
      // One row per imported pack (built-in packs live in the code); `id` is the pack's own id from its file.
      sqlite.exec(`
        CREATE TABLE rule_packs (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          version TEXT NOT NULL,
          pack_json TEXT NOT NULL,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 11,
    name: 'personal access tokens, and the token an audited action used',
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE personal_access_tokens (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          expires_at INTEGER,
          last_used_at INTEGER,
          revoked_at INTEGER,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_pat_user ON personal_access_tokens(user_id);
        ALTER TABLE audit_logs ADD COLUMN actor_access_token_id TEXT;
      `);
    },
  },
  {
    version: 12,
    name: 'single sign-on identities',
    up(sqlite) {
      // One identity per user, provider and issuer; the subject is what a later sign-in is matched by.
      sqlite.exec(`
        CREATE TABLE user_sso_identities (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          provider TEXT NOT NULL,
          issuer TEXT NOT NULL,
          subject TEXT NOT NULL,
          email TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_login_at INTEGER
        );
        CREATE UNIQUE INDEX idx_sso_identity_subject ON user_sso_identities(provider, issuer, subject);
        CREATE UNIQUE INDEX idx_sso_identity_user ON user_sso_identities(user_id, provider, issuer);
      `);
    },
  },
  {
    version: 13,
    name: 'D1 export and import jobs survive a restart',
    up(sqlite) {
      // One row per job. current_bookmark is what polling resumes with; signed_url_enc is the finished export's
      // download link, encrypted like other secrets and never sent to the browser.
      sqlite.exec(`
        CREATE TABLE d1_transfers (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          cf_account_id TEXT NOT NULL,
          credential_id TEXT REFERENCES cf_credentials(id) ON DELETE SET NULL,
          database_id TEXT NOT NULL,
          database_name TEXT NOT NULL,
          status TEXT NOT NULL,
          phase TEXT NOT NULL,
          messages_json TEXT NOT NULL DEFAULT '[]',
          error TEXT,
          filename TEXT,
          bytes INTEGER,
          at_bookmark TEXT,
          current_bookmark TEXT,
          dump_options_json TEXT,
          result_json TEXT,
          signed_url_enc TEXT,
          actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
          actor_ip TEXT,
          actor_access_token_id TEXT,
          audit_summary TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          finished_at INTEGER
        );
        CREATE INDEX idx_d1_transfers_database ON d1_transfers(cf_account_id, database_id, started_at);
        CREATE INDEX idx_d1_transfers_status ON d1_transfers(status, finished_at);
      `);
    },
  },
  {
    version: 14,
    name: 'dedicated R2 upload tokens for accounts connected with a Global API Key',
    up(sqlite) {
      // One row per credential and account. encrypted_value is the token's value, encrypted like other secrets
      // with an AAD bound to the row; it never leaves the server.
      sqlite.exec(`
        CREATE TABLE r2_upload_tokens (
          id TEXT PRIMARY KEY,
          credential_id TEXT NOT NULL REFERENCES cf_credentials(id) ON DELETE CASCADE,
          cf_account_id TEXT NOT NULL,
          token_id TEXT NOT NULL,
          token_name TEXT NOT NULL,
          encrypted_value TEXT NOT NULL,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL,
          rejected_at INTEGER,
          rejection TEXT
        );
        CREATE UNIQUE INDEX idx_r2_upload_tokens_account ON r2_upload_tokens(credential_id, cf_account_id);
      `);
    },
  },
  {
    version: 15,
    name: 'role bindings kept in step by single sign-on, and the OIDC ID token of a session',
    up(sqlite) {
      // managed_by names the provider (oidc | access) whose sign-ins rewrite the binding; NULL is granted by hand.
      // oidc_id_token_enc is the encrypted ID token of an OIDC sign-in, the id_token_hint for signing out of the
      // provider; it goes with the session row.
      sqlite.exec(`
        ALTER TABLE user_role_bindings ADD COLUMN managed_by TEXT;
        ALTER TABLE sessions ADD COLUMN oidc_id_token_enc TEXT;
      `);
    },
  },
];

export function schemaVersion(sqlite: Database): number {
  return sqlite.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0;
}

/**
 * Applies every migration newer than the database's version, each in its own transaction together with the version
 * bump, so a failure leaves the database at the last version that fully applied.
 *
 * Refuses a database written by a newer release: running old code against a newer schema corrupts data quietly.
 */
export function runMigrations(sqlite: Database, migrations: Migration[] = MIGRATIONS): number {
  const latest = migrations.at(-1)?.version ?? 0;
  const current = schemaVersion(sqlite);
  if (current > latest) {
    throw new Error(
      `Database schema version ${current} is newer than this release supports (${latest}). ` +
        'Start the release that last wrote this database, or restore a backup taken before the upgrade.'
    );
  }
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    try {
      sqlite.transaction(() => {
        migration.up(sqlite);
        sqlite.run(`PRAGMA user_version = ${migration.version}`);
      })();
    } catch (error) {
      throw new Error(`Database migration ${migration.version} (${migration.name}) failed: ${(error as Error).message}`, {
        cause: error,
      });
    }
  }
  return latest;
}
