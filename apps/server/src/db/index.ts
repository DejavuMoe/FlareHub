import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { closeSync, openSync } from 'node:fs';
import { BUILTIN_ROLES } from '@flarehub/shared';
import { config } from '../config';
import * as schema from './schema';
import { runMigrations } from './migrate';
import { seedOpenApiIfEmpty } from './workbench-tables';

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
 * Brings the schema up to date (see ./migrate) and seeds built-in roles and the bundled OpenAPI index.
 * Idempotent: safe to run on every server startup.
 */
export function initDatabase(): void {
  // Resilience: if the shared handle was closed (e.g. by another test suite's teardown), reopen it.
  try {
    sqlite.query('SELECT 1').get();
  } catch {
    openDatabase();
  }
  runMigrations(sqlite);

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

  // Bundled OpenAPI snapshot, so the explorer works offline on first start.
  seedOpenApiIfEmpty(sqlite);
}
