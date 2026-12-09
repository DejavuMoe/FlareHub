import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { closeSync, openSync } from 'node:fs';
import { BUILTIN_ROLES } from '@flarehub/shared';
import { config } from '../config';
import * as schema from './schema';
import { initWorkbenchTables } from './workbench-tables';
import { initMcpTables } from './mcp-tables';
import { initDriftTables } from './drift-tables';
import { initRuleTemplateTables } from './rule-template-tables';

function openSqlite(path: string): Database {
  // SQLite uses the database file's permissions for its WAL and shared memory files.
  if (path && path !== ':memory:') closeSync(openSync(path, 'a', 0o600));
  const handle = new Database(path, { create: true });
  // Configure SQLite3 + WAL + Foreign Keys + Busy Timeout
  handle.run('PRAGMA journal_mode = WAL;');
  handle.run('PRAGMA synchronous = NORMAL;');
  handle.run('PRAGMA foreign_keys = ON;');
  handle.run('PRAGMA busy_timeout = 5000;');
  return handle;
}

// `let` exports are ES live bindings: every importer sees the handle opened last.
export let sqlite: Database = openSqlite(config.dbPath);
export let db = drizzle({ client: sqlite, schema });

/**
 * (Re)opens the database at `path` (default: config.dbPath), closing the previous handle.
 * Used by test suites that share one module registry but need an isolated database file.
 */
export function openDatabase(path: string = config.dbPath): void {
  try {
    sqlite.close();
  } catch {
    // already closed
  }
  sqlite = openSqlite(path);
  db = drizzle({ client: sqlite, schema });
}

/**
 * Bootstrap SQLite tables, FTS5 virtual tables, and built-in RBAC roles.
 * Idempotent: safe to run on every server startup.
 */
export function initDatabase(): void {
  // Resilience: if the shared handle was closed (e.g. by another test suite's teardown), reopen it.
  try {
    sqlite.query('SELECT 1').get();
  } catch {
    openDatabase();
  }
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      totp_secret_enc TEXT,
      totp_enabled INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      is_owner INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_passkeys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      credential_id TEXT NOT NULL UNIQUE,
      public_key TEXT NOT NULL,
      counter INTEGER NOT NULL DEFAULT 0,
      transports_json TEXT,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS roles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      is_builtin INTEGER NOT NULL DEFAULT 0,
      capabilities_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_role_bindings (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      scope_type TEXT NOT NULL,
      scope_id TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bindings_user ON user_role_bindings(user_id);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      ip TEXT,
      user_agent TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS cf_credentials (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      auth_type TEXT NOT NULL,
      encrypted_secret TEXT NOT NULL,
      account_id_hint TEXT,
      email_hint TEXT,
      expires_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      last_verified_at INTEGER,
      last_error TEXT,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cf_accounts (
      id TEXT PRIMARY KEY,
      credential_id TEXT NOT NULL REFERENCES cf_credentials(id) ON DELETE CASCADE,
      cf_account_id TEXT NOT NULL,
      name TEXT NOT NULL,
      synced_at INTEGER NOT NULL,
      UNIQUE(credential_id, cf_account_id)
    );

    CREATE TABLE IF NOT EXISTS cf_zones (
      id TEXT PRIMARY KEY,
      credential_id TEXT NOT NULL REFERENCES cf_credentials(id) ON DELETE CASCADE,
      cf_account_id TEXT NOT NULL,
      cf_zone_id TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL,
      plan_id TEXT NOT NULL DEFAULT 'free',
      plan_name TEXT NOT NULL DEFAULT 'Free Website',
      name_servers_json TEXT NOT NULL DEFAULT '[]',
      paused INTEGER NOT NULL DEFAULT 0,
      synced_at INTEGER NOT NULL,
      UNIQUE(credential_id, cf_zone_id)
    );
    CREATE INDEX IF NOT EXISTS idx_zones_name ON cf_zones(name);

    CREATE TABLE IF NOT EXISTS cf_dns_records_cache (
      id TEXT PRIMARY KEY,
      cf_zone_id TEXT NOT NULL,
      cf_record_id TEXT NOT NULL,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      content TEXT NOT NULL,
      proxied INTEGER NOT NULL DEFAULT 0,
      ttl INTEGER NOT NULL DEFAULT 1,
      priority INTEGER,
      comment TEXT,
      raw_json TEXT NOT NULL,
      synced_at INTEGER NOT NULL,
      UNIQUE(cf_zone_id, cf_record_id)
    );
    CREATE INDEX IF NOT EXISTS idx_dns_content ON cf_dns_records_cache(content);

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      actor_mcp_token_id TEXT,
      action TEXT NOT NULL,
      target_scope TEXT NOT NULL,
      summary TEXT NOT NULL,
      status TEXT NOT NULL,
      cf_status_code INTEGER,
      duration_ms INTEGER,
      ip TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);

    -- FTS5 index for instant Cmd+K cross-account search across zones & DNS records
    CREATE VIRTUAL TABLE IF NOT EXISTS cf_assets_fts USING fts5(
      asset_type,
      asset_id,
      cf_account_id,
      cf_zone_id,
      title,
      subtitle,
      content
    );
  `);

  initMcpTables(sqlite);
  // Seed built-in roles idempotently
  const now = Date.now();
  const upsertRole = sqlite.prepare(`
    INSERT INTO roles (id, name, description, is_builtin, capabilities_json, created_at)
    VALUES (?, ?, ?, 1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      description = excluded.description,
      capabilities_json = excluded.capabilities_json
  `);

  for (const role of BUILTIN_ROLES) {
    upsertRole.run(role.id, role.name, role.description, JSON.stringify(role.capabilities), now);
  }

  // M3/M4/M5/M7 workbench tables: snapshots, blueprints, bulk jobs, analytics archive, OpenAPI index.
  initWorkbenchTables(sqlite);
  initDriftTables(sqlite);
  initRuleTemplateTables(sqlite);
}
