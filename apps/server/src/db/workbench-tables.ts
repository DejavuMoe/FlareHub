import type { Database } from 'bun:sqlite';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import seed from '../data/openapi-seed.json';
import { initOpenApiCategories, replaceOpenApiIndex, type OpenApiSeedFile } from '../services/openapi-index';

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
  status: text('status').notNull(), // queued | running | completed | completed_with_errors | failed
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
    status: text('status').notNull(), // pending | ok | unchanged | skipped | failed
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

export const BUILTIN_BLUEPRINTS: Array<{ id: string; name: string; description: string; items: BlueprintItem[] }> = [
  {
    id: 'bp_free_speed_debloat',
    name: 'Free Plan Speed & De-bloat',
    description:
      'Turns off the residual bot-detection JS injection (enable_js), enables HTTP/3, 0-RTT, Early Hints, ECH, Brotli and Tiered Cache, and removes HTML rewrites (Rocket Loader, Email Obfuscation, Mirage) that break hydration or CSP.',
    items: [
      { target: 'enable_js', value: false },
      { target: 'http3', value: 'on' },
      { target: 'early_hints', value: 'on' },
      { target: 'ech', value: 'on' },
      { target: '0rtt', value: 'on' },
      { target: 'brotli', value: 'on' },
      { target: 'tiered_cache', value: 'on' },
      { target: 'rocket_loader', value: 'off' },
      { target: 'email_obfuscation', value: 'off' },
      { target: 'mirage', value: 'off' },
    ],
  },
  {
    id: 'bp_strict_security_baseline',
    name: 'Strict Security Baseline',
    description:
      'Full (strict) TLS to the origin, HTTPS everywhere, TLS 1.2 minimum with TLS 1.3 enabled, automatic HTTPS rewrites and leaked-credential detection.',
    items: [
      { target: 'setting:ssl', value: 'strict' },
      { target: 'setting:always_use_https', value: 'on' },
      { target: 'setting:min_tls_version', value: '1.2' },
      { target: 'setting:tls_1_3', value: 'on' },
      { target: 'setting:automatic_https_rewrites', value: 'on' },
      { target: 'leaked_credential_check', value: true },
    ],
  },
];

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

  seedBuiltinBlueprints(sqlite);
  initOpenApiCategories(sqlite);
  sqlite.run('CREATE INDEX IF NOT EXISTS idx_openapi_category ON openapi_operations(category)');
  seedOpenApiIfEmpty(sqlite);
}

function seedBuiltinBlueprints(sqlite: Database): void {
  const now = Date.now();
  const upsert = sqlite.prepare(`
    INSERT INTO blueprints (id, name, description, tweaks_json, is_builtin, created_by, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, NULL, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      tweaks_json = excluded.tweaks_json,
      updated_at = excluded.updated_at
  `);
  for (const bp of BUILTIN_BLUEPRINTS) {
    upsert.run(bp.id, bp.name, bp.description, JSON.stringify(bp.items), now, now);
  }
}

/** Loads the bundled OpenAPI snapshot so the explorer works offline on first start. */
function seedOpenApiIfEmpty(sqlite: Database): void {
  const row = sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM openapi_operations').get();
  if ((row?.n ?? 0) > 0) return;
  const file = seed as unknown as OpenApiSeedFile;
  replaceOpenApiIndex(sqlite, file.operations, { source: 'seed', schemaCommitSha: file.schemaCommitSha ?? null });
}
