import { config, type RetentionPolicy } from '../config';
import { sqlite } from '../db';
import { log } from '../lib/log';

const DAY = 24 * 60 * 60 * 1000;

/** Rollback points kept per zone however old they are, so a quiet zone can still be rolled back. */
export const SNAPSHOTS_KEPT_PER_ZONE = 20;

export interface RetentionReport {
  auditLogs: number;
  snapshots: number;
  driftRuns: number;
  approvals: number;
  notifications: number;
  bulkJobs: number;
}

/**
 * Deletes history older than the configured retention. A period of 0 days keeps that kind forever.
 *
 * What is never deleted, whatever its age: the newest snapshots of each zone, the latest run of each drift
 * monitor (it is the monitor's current state), approvals still waiting for a decision, and unfinished bulk jobs.
 */
export function runRetention(now = Date.now(), policy: RetentionPolicy = config.retention): RetentionReport {
  const before = (days: number) => now - days * DAY;
  const purge = (days: number, sql: string, ...extra: number[]): number =>
    days > 0 ? sqlite.run(sql, [before(days), ...extra]).changes : 0;

  const report = sqlite.transaction((): RetentionReport => ({
    auditLogs: purge(policy.auditDays, 'DELETE FROM audit_logs WHERE created_at < ?'),
    snapshots: purge(
      policy.snapshotDays,
      `DELETE FROM config_snapshots WHERE created_at < ? AND id NOT IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY cf_zone_id ORDER BY created_at DESC, id DESC) AS position
           FROM config_snapshots
         ) WHERE position <= ?
       )`,
      SNAPSHOTS_KEPT_PER_ZONE
    ),
    driftRuns: purge(
      policy.driftRunDays,
      `DELETE FROM drift_runs WHERE created_at < ? AND id NOT IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY monitor_id ORDER BY created_at DESC, id DESC) AS position
           FROM drift_runs
         ) WHERE position = 1
       )`
    ),
    approvals: purge(policy.approvalDays, `DELETE FROM approval_requests WHERE created_at < ? AND status <> 'pending'`),
    notifications: purge(policy.notificationDays, 'DELETE FROM in_app_notifications WHERE created_at < ?'),
    // Items go with their job (ON DELETE CASCADE).
    bulkJobs: purge(policy.bulkJobDays, `DELETE FROM bulk_jobs WHERE finished_at IS NOT NULL AND finished_at < ?`),
  }))();

  // Cheap by design: SQLite only re-analyzes tables whose statistics have drifted since the last run.
  sqlite.run('PRAGMA optimize;');
  return report;
}

/** Runs retention shortly after start and then once a day. Returns the stop function. */
export function startRetention(): () => void {
  const tick = () => {
    try {
      const report = runRetention();
      const total = Object.values(report).reduce((sum, count) => sum + count, 0);
      if (total) log.info('retention removed', JSON.stringify(report));
    } catch (err) {
      log.error('retention failed:', err);
    }
  };
  // Not at the very start: let the server come up and serve before doing bulk deletes.
  const first = setTimeout(tick, 60_000);
  const daily = setInterval(tick, DAY);
  first.unref?.();
  daily.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(daily);
  };
}
