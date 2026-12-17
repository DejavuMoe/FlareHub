import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { initWorkbenchTables, seedOpenApiIfEmpty } from '../db/workbench-tables';
import { BUNDLED_SCHEMA_SHA, loadBundledIndex, replaceOpenApiIndex } from '../services/openapi-index';

const meta = (db: Database) => db.query<{ source: string; sha: string | null; count: number }, []>(
  "SELECT source, schema_commit_sha AS sha, operation_count AS count FROM openapi_meta WHERE id = 'current'").get();
const fresh = () => {
  const db = new Database(':memory:');
  initWorkbenchTables(db);
  return db;
};
const tiny = [{ operationId: 'zones-get', method: 'GET' as const, path: '/zones', tag: 'Zone', summary: 'List Zones' }];

describe('bundled OpenAPI index', () => {
  test('covers the whole API, not a curated subset', () => {
    const index = loadBundledIndex();
    expect(index.schemaCommitSha).toBe(BUNDLED_SCHEMA_SHA);
    expect(index.operations.length).toBeGreaterThan(3000);
    const keys = new Set(index.operations.map((op) => `${op.method} ${op.path}`));
    for (const key of ['GET /zones', 'POST /zones/{zone_id}/purge_cache', 'GET /accounts/{account_id}/workers/scripts', 'POST /graphql', 'PATCH /zones/{zone_id}/settings/ech']) {
      expect(keys.has(key)).toBe(true);
    }
    // The retired batch settings endpoint never ships.
    expect(keys.has('PATCH /zones/{zone_id}/settings')).toBe(false);
  });

  test('a new database gets the bundled index', () => {
    const db = fresh();
    seedOpenApiIfEmpty(db);
    expect(meta(db)).toMatchObject({ source: 'seed', sha: BUNDLED_SCHEMA_SHA });
    expect(meta(db)!.count).toBeGreaterThan(3000);
    db.close();
  });

  test('the bundled index of an older release is replaced on upgrade', () => {
    const db = fresh();
    replaceOpenApiIndex(db, tiny, { source: 'seed', schemaCommitSha: null });
    seedOpenApiIfEmpty(db);
    expect(meta(db)).toMatchObject({ source: 'seed', sha: BUNDLED_SCHEMA_SHA });
    expect(meta(db)!.count).toBeGreaterThan(3000);
    db.close();
  });

  test('an index the user synced from GitHub is kept, and the current one is not reloaded', () => {
    const db = fresh();
    replaceOpenApiIndex(db, tiny, { source: 'github', schemaCommitSha: 'a'.repeat(40) });
    seedOpenApiIfEmpty(db);
    expect(meta(db)).toMatchObject({ source: 'github', count: 1 });

    const current = fresh();
    seedOpenApiIfEmpty(current);
    current.run("UPDATE openapi_meta SET operation_count = 7 WHERE id = 'current'");
    seedOpenApiIfEmpty(current);
    expect(meta(current)!.count).toBe(7);
    db.close();
    current.close();
  });
});
