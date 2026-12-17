import {
  BulkJobListQuerySchema, type BulkJobDetail, type BulkJobSummary, type DriftMonitorView, type DriftRunView, type SnapshotView,
  type ZoneView,
} from '@flarehub/shared';
import { int, str } from '../args';
import { seg } from '../client';
import { type Command, resolveZone } from '../context';
import { usageError } from '../errors';
import { formatTime, json, keyValues, statusColor, table, truncate } from '../format';

// ---- Bulk jobs ---------------------------------------------------------------------------------

const progress = (job: BulkJobSummary | BulkJobDetail['job']) =>
  `${job.okItems + job.failedItems + job.skippedItems}/${job.totalItems}${job.failedItems ? ` (${job.failedItems} failed)` : ''}`;

const jobsLs: Command = {
  name: 'jobs ls',
  summary: 'List bulk jobs (blueprint applies, bulk DNS replace, …), newest first',
  flags: {
    status: { type: 'string', value: 'active|finished', description: 'Only running/queued, or only finished jobs' },
    limit: { type: 'string', value: '<n>', description: 'At most this many, 1-200 (default 50)' },
  },
  arity: [0, 0],
  async run(ctx) {
    const query = BulkJobListQuerySchema.safeParse({ status: str(ctx.flags, 'status'), limit: int(ctx.flags, 'limit', { min: 1, max: 200 }) });
    if (!query.success) throw usageError('--status must be active or finished');
    const { jobs } = await ctx.client().get<{ jobs: BulkJobSummary[] }>('/bulk-jobs', query.data);
    if (ctx.json) return ctx.out(json(jobs));
    if (!jobs.length) return ctx.out('No bulk jobs.\n');
    ctx.out(table(['ID', 'KIND', 'STATUS', 'PROGRESS', 'STARTED BY', 'CREATED'], jobs.map((j) => [
      j.id, j.kind, statusColor(ctx.s, j.status), progress(j), j.createdByName ?? '-', formatTime(j.createdAt),
    ]), ctx.s));
  },
};

const jobsShow: Command = {
  name: 'jobs show',
  args: '<id>',
  summary: 'Show a bulk job and the outcome per zone',
  arity: [1, 1],
  async run(ctx, [id]) {
    const detail = await ctx.client().get<BulkJobDetail>(`/bulk-jobs/${seg(id!)}`);
    if (ctx.json) return ctx.out(json(detail));
    const { job, items } = detail;
    ctx.out(keyValues([
      ['Job', job.id], ['Kind', job.kind], ['Status', statusColor(ctx.s, job.status)], ['Progress', progress(job)],
      ['Created', formatTime(job.createdAt)], ['Started', formatTime(job.startedAt)], ['Finished', formatTime(job.finishedAt)],
    ], ctx.s));
    if (items.length) {
      ctx.out('\n' + table(['ZONE', 'TARGET', 'STATUS', 'ERROR'], items.map((i) => [
        i.zoneName, i.target, statusColor(ctx.s, i.status), i.error ? truncate(i.error, 80) : '',
      ]), ctx.s));
    }
  },
};

// ---- Snapshots ---------------------------------------------------------------------------------

const snapshotsLs: Command = {
  name: 'snapshots ls',
  args: '<zone>',
  summary: 'List the configuration snapshots FlareHub took before changing a zone',
  flags: { limit: { type: 'string', value: '<n>', description: 'At most this many, 1-500 (default 100)' } },
  arity: [1, 1],
  async run(ctx, [ref]) {
    const zone = await resolveZone(ctx, ref!);
    const limit = int(ctx.flags, 'limit', { min: 1, max: 500 });
    const { snapshots } = await ctx.client().get<{ snapshots: SnapshotView[] }>(`/zones/${seg(zone.cfZoneId)}/snapshots`, { limit });
    if (ctx.json) return ctx.out(json(snapshots));
    if (!snapshots.length) return ctx.out(`No snapshots for ${zone.name}.\n`);
    ctx.out(table(['TIME', 'RESOURCE', 'SUMMARY', 'ID'], snapshots.map((snap) => [
      formatTime(snap.createdAt), snap.resourceKey ? `${snap.resourceType}:${snap.resourceKey}` : snap.resourceType, truncate(snap.summary, 70), snap.id,
    ]), ctx.s));
  },
};

const snapshotsShow: Command = {
  name: 'snapshots show',
  args: '<id>',
  summary: 'Show one snapshot with the state it saved',
  arity: [1, 1],
  async run(ctx, [id]) {
    const { snapshot } = await ctx.client().get<{ snapshot: SnapshotView }>(`/snapshots/${seg(id!)}`);
    if (ctx.json) return ctx.out(json(snapshot));
    ctx.out(keyValues([
      ['Snapshot', snapshot.id], ['Zone', snapshot.cfZoneId], ['Resource', snapshot.resourceType], ['Key', snapshot.resourceKey],
      ['Summary', snapshot.summary], ['Taken', formatTime(snapshot.createdAt)], ['Audit entry', snapshot.triggerAuditId],
    ], ctx.s));
    ctx.out('\n' + json(snapshot.state ?? null));
  },
};

// ---- Drift monitors ----------------------------------------------------------------------------

const driftLs: Command = {
  name: 'drift ls',
  summary: 'List drift monitors and their last result',
  arity: [0, 0],
  async run(ctx) {
    const client = ctx.client();
    const [{ monitors }, { zones }] = await Promise.all([
      client.get<{ monitors: DriftMonitorView[] }>('/drift/monitors'),
      client.get<{ zones: ZoneView[] }>('/assets/zones'),
    ]);
    if (ctx.json) return ctx.out(json(monitors));
    if (!monitors.length) return ctx.out('No drift monitors.\n');
    const zoneName = new Map(zones.map((z) => [z.cfZoneId, z.name]));
    ctx.out(table(['NAME', 'ZONE', 'LAST', 'DRIFT', 'CHECKED', 'EVERY', 'ID'], monitors.map((m) => [
      m.name, zoneName.get(m.cfZoneId) ?? m.cfZoneId, statusColor(ctx.s, m.enabled ? m.lastStatus : 'paused'), String(m.lastDriftCount),
      formatTime(m.lastCheckedAt), `${m.intervalMinutes}m`, m.id,
    ]), ctx.s));
  },
};

const driftRuns: Command = {
  name: 'drift runs',
  args: '<monitor-id>',
  summary: 'Show the check history of a drift monitor',
  flags: { limit: { type: 'string', value: '<n>', description: 'At most this many, 1-100 (default 50)' } },
  arity: [1, 1],
  async run(ctx, [id]) {
    const limit = int(ctx.flags, 'limit', { min: 1, max: 100 });
    const { runs } = await ctx.client().get<{ runs: DriftRunView[] }>(`/drift/monitors/${seg(id!)}/runs`, { limit });
    if (ctx.json) return ctx.out(json(runs));
    if (!runs.length) return ctx.out('No checks yet.\n');
    ctx.out(table(['TIME', 'STATUS', 'DRIFT', 'DETAIL'], runs.map((run) => [
      formatTime(run.createdAt), statusColor(ctx.s, run.status), String(run.driftCount),
      truncate(run.errorMessage ?? run.diff.map((d) => d.target).join(', '), 80),
    ]), ctx.s));
  },
};

export const jobCommands = [jobsLs, jobsShow];
export const snapshotCommands = [snapshotsLs, snapshotsShow];
export const driftCommands = [driftLs, driftRuns];
