import type { Database } from 'bun:sqlite';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { users } from './schema';

const runStatuses = ['clean', 'drifted', 'error'] as const;

export const driftMonitors = sqliteTable('drift_monitors', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  blueprintId: text('blueprint_id').notNull(),
  cfZoneId: text('cf_zone_id').notNull(),
  intervalMinutes: integer('interval_minutes').notNull().default(60),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  alertOnDrift: integer('alert_on_drift', { mode: 'boolean' }).notNull().default(true),
  lastCheckedAt: integer('last_checked_at'),
  lastStatus: text('last_status', { enum: [...runStatuses, 'never'] }).notNull().default('never'),
  lastDriftCount: integer('last_drift_count').notNull().default(0),
  createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const driftRuns = sqliteTable('drift_runs', {
  id: text('id').primaryKey(),
  monitorId: text('monitor_id').notNull().references(() => driftMonitors.id, { onDelete: 'cascade' }),
  cfZoneId: text('cf_zone_id').notNull(),
  status: text('status', { enum: runStatuses }).notNull(),
  driftCount: integer('drift_count').notNull(),
  diffJson: text('diff_json').notNull(),
  errorMessage: text('error_message'),
  notified: integer('notified', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
});

export function initDriftTables(sqlite: Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS drift_monitors (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      blueprint_id TEXT NOT NULL,
      cf_zone_id TEXT NOT NULL,
      interval_minutes INTEGER NOT NULL DEFAULT 60 CHECK (interval_minutes > 0),
      enabled INTEGER NOT NULL DEFAULT 1,
      alert_on_drift INTEGER NOT NULL DEFAULT 1,
      last_checked_at INTEGER,
      last_status TEXT NOT NULL DEFAULT 'never' CHECK (last_status IN ('never', 'clean', 'drifted', 'error')),
      last_drift_count INTEGER NOT NULL DEFAULT 0,
      created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_drift_monitors_zone ON drift_monitors(cf_zone_id);

    CREATE TABLE IF NOT EXISTS drift_runs (
      id TEXT PRIMARY KEY,
      monitor_id TEXT NOT NULL REFERENCES drift_monitors(id) ON DELETE CASCADE,
      cf_zone_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('clean', 'drifted', 'error')),
      drift_count INTEGER NOT NULL,
      diff_json TEXT NOT NULL,
      error_message TEXT,
      notified INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_drift_runs_monitor ON drift_runs(monitor_id, created_at);
  `);
}
