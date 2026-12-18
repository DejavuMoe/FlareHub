import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { is } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { initCoreTables } from '../db/core-tables';
import * as driftTables from '../db/drift-tables';
import * as mcpTables from '../db/mcp-tables';
import { MIGRATIONS, runMigrations, schemaVersion, type Migration } from '../db/migrate';
import * as ruleTemplateTables from '../db/rule-template-tables';
import * as coreSchema from '../db/schema';
import * as workbenchTables from '../db/workbench-tables';

const latest = MIGRATIONS.at(-1)!.version;

const columns = (db: Database, table: string) =>
  db.query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${table}')`).all().map((row) => row.name);

const indexes = (db: Database, table: string) =>
  db.query<{ name: string }, []>(`SELECT name FROM pragma_index_list('${table}')`).all().map((row) => row.name);

describe('database migrations', () => {
  test('versions are consecutive from 1', () => {
    expect(MIGRATIONS.map((migration) => migration.version)).toEqual(MIGRATIONS.map((_, index) => index + 1));
  });

  test('a new database reaches the latest version and a second run changes nothing', () => {
    const db = new Database(':memory:');
    expect(runMigrations(db)).toBe(latest);
    expect(schemaVersion(db)).toBe(latest);
    expect(indexes(db, 'audit_logs')).toContain('idx_audit_actor_created');
    expect(indexes(db, 'd1_transfers')).toEqual(expect.arrayContaining(['idx_d1_transfers_database', 'idx_d1_transfers_status']));
    expect(indexes(db, 'r2_upload_tokens')).toContain('idx_r2_upload_tokens_account');
    expect(columns(db, 'user_role_bindings')).toContain('managed_by');
    expect(columns(db, 'sessions')).toContain('oidc_id_token_enc');
    runMigrations(db);
    expect(schemaVersion(db)).toBe(latest);
  });

  test('a database from before migrations existed is upgraded in place and keeps its rows', () => {
    const db = new Database(':memory:');
    // v0.3.3 created its tables on startup and never set user_version.
    initCoreTables(db);
    db.run(
      `INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at)
       VALUES ('u1', 'owner@example.com', 'Owner', 'hash', 1, 1)`
    );
    db.run(
      `INSERT INTO audit_logs (id, actor_user_id, action, target_scope, summary, status, created_at)
       VALUES ('a1', 'u1', 'dns.update', 'zone:z1', 'changed a record', 'success', 1)`
    );
    expect(schemaVersion(db)).toBe(0);

    runMigrations(db);

    expect(schemaVersion(db)).toBe(latest);
    expect(db.query('SELECT email FROM users').all()).toEqual([{ email: 'owner@example.com' }]);
    expect(db.query('SELECT action FROM audit_logs').all()).toEqual([{ action: 'dns.update' }]);
    expect(indexes(db, 'audit_logs')).toContain('idx_audit_scope_created');
  });

  test('existing DNS cache rows are paired with their search rows, and stray search rows go', () => {
    const db = new Database(':memory:');
    runMigrations(db, MIGRATIONS.filter((migration) => migration.version <= 3));
    const cache = `INSERT INTO cf_dns_records_cache (id, cf_zone_id, cf_record_id, type, name, content, raw_json, synced_at) VALUES (?, 'zone-1', ?, 'A', ?, '192.0.2.1', '{}', 1)`;
    db.run(cache, ['r1', 'rec-1', 'www.alpha.com']);
    db.run(cache, ['r2', 'rec-2', 'api.alpha.com']);
    const fts = `INSERT INTO cf_assets_fts (asset_type, asset_id, cf_account_id, cf_zone_id, title, subtitle, content) VALUES (?, ?, 'acc', 'zone-1', ?, '', ?)`;
    db.run(fts, ['dns', 'rec-1', 'www.alpha.com', 'www.alpha.com A 192.0.2.1']);
    db.run(fts, ['dns', 'rec-2', 'api.alpha.com', 'old duplicate']);
    db.run(fts, ['dns', 'rec-2', 'api.alpha.com', 'api.alpha.com A 192.0.2.1']);
    db.run(fts, ['dns', 'rec-gone', 'gone.alpha.com', 'gone.alpha.com A 192.0.2.9']);
    db.run(fts, ['zone', 'z1', 'alpha.com', 'alpha.com']);

    runMigrations(db);

    const paired = db.query<{ cf_record_id: string; title: string }, []>(
      `SELECT c.cf_record_id, f.title FROM cf_dns_records_cache c JOIN cf_assets_fts f ON f.rowid = c.fts_rowid ORDER BY c.cf_record_id`
    ).all();
    expect(paired).toEqual([{ cf_record_id: 'rec-1', title: 'www.alpha.com' }, { cf_record_id: 'rec-2', title: 'api.alpha.com' }]);
    const left = db.query<{ asset_type: string; asset_id: string; content: string }, []>(
      `SELECT asset_type, asset_id, content FROM cf_assets_fts ORDER BY asset_type, asset_id`
    ).all();
    // The newer of the two rec-2 rows stays; the zone row is not a DNS row and is left alone.
    expect(left).toEqual([
      { asset_type: 'dns', asset_id: 'rec-1', content: 'www.alpha.com A 192.0.2.1' },
      { asset_type: 'dns', asset_id: 'rec-2', content: 'api.alpha.com A 192.0.2.1' },
      { asset_type: 'zone', asset_id: 'z1', content: 'alpha.com' },
    ]);
  });

  test('a failing migration rolls back and leaves the version where it was', () => {
    const db = new Database(':memory:');
    const broken: Migration[] = [
      { version: 1, name: 'ok', up: (sqlite) => sqlite.run('CREATE TABLE kept (id TEXT)') },
      {
        version: 2,
        name: 'broken',
        up: (sqlite) => {
          sqlite.run('CREATE TABLE half_done (id TEXT)');
          sqlite.run('ALTER TABLE missing ADD COLUMN x TEXT');
        },
      },
    ];
    expect(() => runMigrations(db, broken)).toThrow(/migration 2 \(broken\) failed/);
    expect(schemaVersion(db)).toBe(1);
    expect(columns(db, 'kept')).toEqual(['id']);
    expect(columns(db, 'half_done')).toEqual([]);
  });

  test('a database written by a newer release is refused', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    db.run(`PRAGMA user_version = ${latest + 1}`);
    expect(() => runMigrations(db)).toThrow(/newer than this release supports/);
  });

  test('every typed table matches the migrated schema column for column', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const modules = [coreSchema, workbenchTables, mcpTables, driftTables, ruleTemplateTables];
    const tables = modules.flatMap((module) => Object.values(module)).filter((value) => is(value, SQLiteTable));
    expect(tables.length).toBeGreaterThan(10);
    for (const table of tables) {
      const { name, columns: typed } = getTableConfig(table as SQLiteTable);
      expect({ table: name, columns: typed.map((column) => column.name).sort() }).toEqual({
        table: name,
        columns: columns(db, name).sort(),
      });
    }
  });
});
