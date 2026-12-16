import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Isolated environment (see dev-network.test.ts for why config/db are re-pointed explicitly).
const dataDir = mkdtempSync(join(tmpdir(), 'flarehub-retention-'));
process.env.FLAREHUB_DATA_DIR = dataDir;
delete process.env.FLAREHUB_DB_PATH;

const { config } = await import('../config');
config.dataDir = dataDir;
config.dbPath = join(dataDir, 'flarehub.db');

const dbModule = await import('../db');
dbModule.openDatabase(config.dbPath);
dbModule.initDatabase();
const { runRetention, SNAPSHOTS_KEPT_PER_ZONE } = await import('../services/retention');

afterAll(() => {
  try {
    dbModule.sqlite.close();
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Windows can keep the WAL files locked for a moment; the temp directory is disposable.
  }
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 16);
const ago = (days: number) => NOW - days * DAY;
const policy = { auditDays: 365, snapshotDays: 180, driftRunDays: 90, approvalDays: 180, notificationDays: 90, bulkJobDays: 180 };
const forever = { auditDays: 0, snapshotDays: 0, driftRunDays: 0, approvalDays: 0, notificationDays: 0, bulkJobDays: 0 };
const db = () => dbModule.sqlite;
const ids = (table: string) => db().query<{ id: string }, []>(`SELECT id FROM ${table} ORDER BY id`).all().map((row) => row.id);

function audit(id: string, createdAt: number) {
  db().run(`INSERT INTO audit_logs (id, action, target_scope, summary, status, created_at) VALUES (?, 'x', 'global', 's', 'ok', ?)`, [id, createdAt]);
}
function snapshot(id: string, zone: string, createdAt: number) {
  db().run(`INSERT INTO config_snapshots (id, cf_zone_id, resource_type, summary, snapshot_json, created_at) VALUES (?, ?, 'setting', 's', '{}', ?)`, [id, zone, createdAt]);
}
function driftRun(id: string, monitor: string, createdAt: number) {
  db().run(`INSERT INTO drift_runs (id, monitor_id, cf_zone_id, status, drift_count, diff_json, created_at) VALUES (?, ?, 'z', 'clean', 0, '[]', ?)`, [id, monitor, createdAt]);
}
function approval(id: string, status: string, createdAt: number) {
  db().run(
    `INSERT INTO approval_requests (id, cf_account_id, action_type, risk_level, reason, request_payload_json, dry_run_diff_json, status, expires_at, created_at)
     VALUES (?, 'acc', 'dns.write', 'L1', 'r', '{}', '[]', ?, ?, ?)`,
    [id, status, createdAt + DAY, createdAt]
  );
}
function bulkJob(id: string, status: string, finishedAt: number | null) {
  db().run(`INSERT INTO bulk_jobs (id, kind, status, total_items, created_at, finished_at) VALUES (?, 'blueprint_apply', ?, 1, ?, ?)`, [id, status, ago(400), finishedAt]);
  db().run(`INSERT INTO bulk_job_items (id, job_id, seq, cf_zone_id, target, status, updated_at) VALUES (?, ?, 0, 'z', 'http3', 'ok', ?)`, ['item-' + id, id, ago(400)]);
}

beforeEach(() => {
  for (const table of ['audit_logs', 'config_snapshots', 'drift_runs', 'drift_monitors', 'approval_requests', 'in_app_notifications', 'bulk_jobs', 'users']) {
    db().run(`DELETE FROM ${table}`);
  }
});

describe('data retention', () => {
  test('removes history older than each period and keeps the rest', () => {
    audit('a-old', ago(366));
    audit('a-new', ago(364));
    approval('p-old-decided', 'executed', ago(200));
    approval('p-old-pending', 'pending', ago(200));
    approval('p-new', 'rejected', ago(10));
    bulkJob('j-old', 'completed', ago(181));
    bulkJob('j-new', 'completed', ago(179));
    bulkJob('j-open', 'running', null);
    db().run(`INSERT INTO users (id, email, display_name, password_hash, created_at, updated_at) VALUES ('u1', 'u1@example.com', 'U', 'x', ?, ?)`, [NOW, NOW]);
    db().run(`INSERT INTO in_app_notifications (id, user_id, type, title, body, created_at) VALUES ('n-old', 'u1', 't', 't', 'b', ?), ('n-new', 'u1', 't', 't', 'b', ?)`, [ago(91), ago(89)]);

    const report = runRetention(NOW, policy);

    expect(report).toEqual({ auditLogs: 1, snapshots: 0, driftRuns: 0, approvals: 1, notifications: 1, bulkJobs: 1 });
    expect(ids('audit_logs')).toEqual(['a-new']);
    expect(ids('approval_requests')).toEqual(['p-new', 'p-old-pending']);
    expect(ids('in_app_notifications')).toEqual(['n-new']);
    expect(ids('bulk_jobs')).toEqual(['j-new', 'j-open']);
    // Items leave with their job.
    expect(ids('bulk_job_items')).toEqual(['item-j-new', 'item-j-open']);
  });

  test('keeps the newest snapshots of a zone however old they are', () => {
    // A quiet zone: everything is past the period, the newest ones must survive as rollback points.
    for (let i = 0; i < SNAPSHOTS_KEPT_PER_ZONE + 5; i++) snapshot(`quiet-${String(i).padStart(2, '0')}`, 'zone-quiet', ago(300 + i));
    // A busy zone: plenty of recent snapshots, so the old ones go.
    for (let i = 0; i < SNAPSHOTS_KEPT_PER_ZONE; i++) snapshot(`busy-new-${String(i).padStart(2, '0')}`, 'zone-busy', ago(i));
    snapshot('busy-old-1', 'zone-busy', ago(181));
    snapshot('busy-old-2', 'zone-busy', ago(400));

    const report = runRetention(NOW, policy);

    expect(report.snapshots).toBe(7);
    const left = ids('config_snapshots');
    expect(left.filter((id) => id.startsWith('quiet-'))).toHaveLength(SNAPSHOTS_KEPT_PER_ZONE);
    expect(left).toContain('quiet-00');
    expect(left).not.toContain(`quiet-${SNAPSHOTS_KEPT_PER_ZONE}`);
    expect(left.filter((id) => id.startsWith('busy-old'))).toEqual([]);
  });

  test('keeps the latest run of every drift monitor', () => {
    for (const id of ['m-idle', 'm-live']) {
      db().run(`INSERT INTO drift_monitors (id, name, blueprint_id, cf_zone_id, created_at, updated_at) VALUES (?, ?, 'bp', 'z', ?, ?)`, [id, id, NOW, NOW]);
    }
    driftRun('idle-1', 'm-idle', ago(300));
    driftRun('idle-2', 'm-idle', ago(200));
    driftRun('live-1', 'm-live', ago(100));
    driftRun('live-2', 'm-live', ago(1));

    expect(runRetention(NOW, policy).driftRuns).toBe(2);
    expect(ids('drift_runs')).toEqual(['idle-2', 'live-2']);
  });

  test('a period of 0 days keeps that history forever', () => {
    audit('a-ancient', ago(5000));
    snapshot('s-ancient', 'zone', ago(5000));
    bulkJob('j-ancient', 'completed', ago(5000));
    const report = runRetention(NOW, forever);
    expect(Object.values(report).every((count) => count === 0)).toBe(true);
    expect(ids('audit_logs')).toEqual(['a-ancient']);
    expect(ids('bulk_jobs')).toEqual(['j-ancient']);
  });
});
