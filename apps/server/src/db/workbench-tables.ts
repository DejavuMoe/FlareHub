import type { Database } from 'bun:sqlite';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { BULK_ITEM_STATUSES, BULK_JOB_STATUSES } from '@flarehub/shared';
import { BUNDLED_SCHEMA_SHA, initOpenApiCategories, loadBundledIndex, replaceOpenApiIndex } from '../services/openapi-index';

// ---------------------------------------------------------------------------------------
// Drizzle table definitions (SPEC §6 groups 3–5)
// ---------------------------------------------------------------------------------------

/** M7 pre-write snapshots: the state of one Cloudflare resource before Flarehub changed it. */
export const configSnapshots = sqliteTable(
  'config_snapshots',
  {
    id: text('id').primaryKey(),
    cfZoneId: text('cf_zone_id').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceKey: text('resource_key'),
    summary: text('summary').notNull(),
    snapshotJson: text('snapshot_json').notNull(),
    triggerAuditId: text('trigger_audit_id'),
    createdBy: text('created_by'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_snapshots_zone').on(t.cfZoneId, t.createdAt)]
);

/** M4 configuration templates (built-in + user-defined). */
export const blueprints = sqliteTable('blueprints', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  tweaksJson: text('tweaks_json').notNull(),
  isBuiltin: integer('is_builtin', { mode: 'boolean' }).notNull().default(false),
  createdBy: text('created_by'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** Cross-account batch jobs (blueprint apply, DNS bulk replace). */
export const bulkJobs = sqliteTable('bulk_jobs', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(), // blueprint_apply | dns_bulk_replace
  blueprintId: text('blueprint_id'),
  status: text('status', { enum: BULK_JOB_STATUSES }).notNull(),
  totalItems: integer('total_items').notNull().default(0),
  okItems: integer('ok_items').notNull().default(0),
  failedItems: integer('failed_items').notNull().default(0),
  skippedItems: integer('skipped_items').notNull().default(0),
  paramsJson: text('params_json').notNull().default('{}'),
  createdBy: text('created_by'),
  createdAt: integer('created_at').notNull(),
  startedAt: integer('started_at'),
  finishedAt: integer('finished_at'),
});

export const bulkJobItems = sqliteTable(
  'bulk_job_items',
  {
    id: text('id').primaryKey(),
    jobId: text('job_id')
      .notNull()
      .references(() => bulkJobs.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    cfZoneId: text('cf_zone_id').notNull(),
    zoneName: text('zone_name').notNull().default(''),
    target: text('target').notNull(),
    status: text('status', { enum: BULK_ITEM_STATUSES }).notNull(),
    beforeJson: text('before_json'),
    afterJson: text('after_json'),
    error: text('error'),
    snapshotId: text('snapshot_id'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('idx_bulk_items_job').on(t.jobId, t.seq)]
);

/** Optional long-term GraphQL analytics archival per zone (off by default). */
export const analyticsArchivePolicies = sqliteTable('analytics_archive_policies', {
  cfZoneId: text('cf_zone_id').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  granularity: text('granularity').notNull().default('day'), // hour | day
  retentionDays: integer('retention_days').notNull().default(365),
  lastPulledAt: integer('last_pulled_at'),
  lastError: text('last_error'),
  updatedAt: integer('updated_at').notNull(),
});

export const analyticsHttpSeries = sqliteTable(
  'analytics_http_series',
  {
    cfZoneId: text('cf_zone_id').notNull(),
    bucketTs: integer('bucket_ts').notNull(),
    granularity: text('granularity').notNull(),
    requests: integer('requests').notNull().default(0),
    cachedRequests: integer('cached_requests').notNull().default(0),
    bytes: integer('bytes').notNull().default(0),
    cachedBytes: integer('cached_bytes').notNull().default(0),
    threats: integer('threats').notNull().default(0),
    statusJson: text('status_json').notNull().default('{}'),
  },
  (t) => [primaryKey({ columns: [t.cfZoneId, t.granularity, t.bucketTs] })]
);

export const analyticsDnsSeries = sqliteTable(
  'analytics_dns_series',
  {
    cfZoneId: text('cf_zone_id').notNull(),
    bucketTs: integer('bucket_ts').notNull(),
    queryCount: integer('query_count').notNull().default(0),
    rcodeJson: text('rcode_json').notNull().default('{}'),
    qtypeJson: text('qtype_json').notNull().default('{}'),
  },
  (t) => [primaryKey({ columns: [t.cfZoneId, t.bucketTs] })]
);

/** M5 OpenAPI index metadata (single row, id = 'current'). */
export const openapiMeta = sqliteTable('openapi_meta', {
  id: text('id').primaryKey(),
  source: text('source').notNull(), // seed | github
  schemaCommitSha: text('schema_commit_sha'),
  syncedAt: integer('synced_at').notNull(),
  operationCount: integer('operation_count').notNull(),
});

export const openapiOperations = sqliteTable(
  'openapi_operations',
  {
    operationId: text('operation_id').primaryKey(),
    method: text('method').notNull(),
    path: text('path').notNull(),
    tag: text('tag').notNull(),
    summary: text('summary').notNull(),
    description: text('description').notNull().default(''),
    riskLevel: text('risk_level').notNull(), // L0 | L1 | L2
    specJson: text('spec_json').notNull(),
    category: text('category').notNull().default('account_admin'),
  },
  (t) => [index('idx_openapi_tag').on(t.tag), index('idx_openapi_category').on(t.category)]
);

// ---------------------------------------------------------------------------------------
// DDL + seeds
// ---------------------------------------------------------------------------------------

export interface BlueprintItem {
  /** A Power Tweak id (e.g. `enable_js`) or a raw zone setting as `setting:<setting_id>`. */
  target: string;
  value: unknown;
}

export function initWorkbenchTables(sqlite: Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS config_snapshots (
      id TEXT PRIMARY KEY,
      cf_zone_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_key TEXT,
      summary TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      trigger_audit_id TEXT,
      created_by TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_zone ON config_snapshots(cf_zone_id, created_at);

    CREATE TABLE IF NOT EXISTS blueprints (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      tweaks_json TEXT NOT NULL,
      is_builtin INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bulk_jobs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      blueprint_id TEXT,
      status TEXT NOT NULL,
      total_items INTEGER NOT NULL DEFAULT 0,
      ok_items INTEGER NOT NULL DEFAULT 0,
      failed_items INTEGER NOT NULL DEFAULT 0,
      skipped_items INTEGER NOT NULL DEFAULT 0,
      params_json TEXT NOT NULL DEFAULT '{}',
      created_by TEXT,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS bulk_job_items (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES bulk_jobs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      cf_zone_id TEXT NOT NULL,
      zone_name TEXT NOT NULL DEFAULT '',
      target TEXT NOT NULL,
      status TEXT NOT NULL,
      before_json TEXT,
      after_json TEXT,
      error TEXT,
      snapshot_id TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bulk_items_job ON bulk_job_items(job_id, seq);

    CREATE TABLE IF NOT EXISTS analytics_archive_policies (
      cf_zone_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      granularity TEXT NOT NULL DEFAULT 'day',
      retention_days INTEGER NOT NULL DEFAULT 365,
      last_pulled_at INTEGER,
      last_error TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS analytics_http_series (
      cf_zone_id TEXT NOT NULL,
      bucket_ts INTEGER NOT NULL,
      granularity TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0,
      cached_requests INTEGER NOT NULL DEFAULT 0,
      bytes INTEGER NOT NULL DEFAULT 0,
      cached_bytes INTEGER NOT NULL DEFAULT 0,
      threats INTEGER NOT NULL DEFAULT 0,
      status_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (cf_zone_id, granularity, bucket_ts)
    );

    CREATE TABLE IF NOT EXISTS analytics_dns_series (
      cf_zone_id TEXT NOT NULL,
      bucket_ts INTEGER NOT NULL,
      query_count INTEGER NOT NULL DEFAULT 0,
      rcode_json TEXT NOT NULL DEFAULT '{}',
      qtype_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (cf_zone_id, bucket_ts)
    );

    CREATE TABLE IF NOT EXISTS analytics_security_series (
      cf_zone_id TEXT NOT NULL,
      bucket_ts INTEGER NOT NULL,
      block INTEGER NOT NULL DEFAULT 0,
      challenge INTEGER NOT NULL DEFAULT 0,
      other INTEGER NOT NULL DEFAULT 0,
      basis TEXT NOT NULL DEFAULT 'groups',
      PRIMARY KEY (cf_zone_id, bucket_ts)
    );

    CREATE TABLE IF NOT EXISTS openapi_meta (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      schema_commit_sha TEXT,
      synced_at INTEGER NOT NULL,
      operation_count INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS openapi_operations (
      operation_id TEXT PRIMARY KEY,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      tag TEXT NOT NULL,
      summary TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      risk_level TEXT NOT NULL,
      spec_json TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'account_admin'
    );
    CREATE INDEX IF NOT EXISTS idx_openapi_tag ON openapi_operations(tag);

    -- FTS5 index over the OpenAPI catalogue (M5 explorer + MCP cf_api_search)
    CREATE VIRTUAL TABLE IF NOT EXISTS openapi_operations_fts USING fts5(
      operation_id,
      method,
      path,
      tag,
      summary,
      description
    );
  `);

  retireBuiltinBlueprints(sqlite);
  initOpenApiCategories(sqlite);
  sqlite.run('CREATE INDEX IF NOT EXISTS idx_openapi_category ON openapi_operations(category)');
}

/**
 * Blueprints are user-managed. Installations before v0.4 seeded two read-only "built-in" blueprints; they are kept
 * (as ordinary, editable blueprints) only when a drift monitor or bulk job still references them, otherwise removed.
 */
export function retireBuiltinBlueprints(sqlite: Database): void {
  const hasMonitors = Boolean(
    sqlite.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'drift_monitors'`).get()
  );
  const referenced = `id IN (SELECT blueprint_id FROM bulk_jobs WHERE blueprint_id IS NOT NULL)` +
    (hasMonitors ? ` OR id IN (SELECT blueprint_id FROM drift_monitors)` : '');
  sqlite.run(`UPDATE blueprints SET is_builtin = 0, updated_at = ? WHERE is_builtin = 1 AND (${referenced})`, [Date.now()]);
  sqlite.run(`DELETE FROM blueprints WHERE is_builtin = 1`);
}

/**
 * Loads the OpenAPI index bundled with the release, so the explorer and MCP raw calls cover the whole API offline.
 * A bundled index from an older release is replaced by this one; an index the user synced from GitHub is kept.
 */
export function seedOpenApiIfEmpty(sqlite: Database): void {
  const count = sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM openapi_operations').get()?.n ?? 0;
  const meta = sqlite.query<{ source: string; sha: string | null }, []>(
    "SELECT source, schema_commit_sha AS sha FROM openapi_meta WHERE id = 'current'"
  ).get();
  if (count > 0 && (meta?.source !== 'seed' || meta.sha === BUNDLED_SCHEMA_SHA)) return;
  const file = loadBundledIndex();
  replaceOpenApiIndex(sqlite, file.operations, { source: 'seed', schemaCommitSha: file.schemaCommitSha ?? null });
}
