import { randomUUID } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import type { SnapshotView } from '@flarehub/shared';
import { db } from '../db';
import { configSnapshots } from '../db/workbench-tables';
import { recordAudit } from '../audit/logger';
import { CloudflareApiError } from '../cloudflare/client';
import { RateLimitExceededError } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import {
  DnsBatchError,
  applyDnsBatch,
  getLiveRecordsByIds,
  writableRecord,
  type DnsBatchOps,
  type DnsBatchResult,
  type DnsRecord,
  type DnsRecordResult,
} from './dns';
import type { Actor, ZoneContext } from './zone-context';
import {
  SIMPLE_RESOURCE_TYPES,
  jsonEqual,
  readResource,
  refId,
  writeResource,
  type ResourceRef,
  type ResourceType,
  type SimpleResourceType,
} from './zone-resources';

/** Shape stored in `config_snapshots.snapshot_json`. */
export interface SnapshotPayload {
  ref: { type: ResourceType; key?: string | null };
  /**
   * Pre-write state. For `dns_records`: record id → record (null = the record did not exist
   * before, i.e. it was created by the change and a rollback deletes it).
   */
  state: unknown;
}

export type SnapshotRow = typeof configSnapshots.$inferSelect;

export function serializeSnapshot(row: SnapshotRow, includeState = false): SnapshotView {
  const payload = JSON.parse(row.snapshotJson) as SnapshotPayload;
  return {
    id: row.id,
    cfZoneId: row.cfZoneId,
    resourceType: row.resourceType,
    resourceKey: row.resourceKey,
    summary: row.summary,
    triggerAuditId: row.triggerAuditId,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    ...(includeState ? { state: payload.state } : {}),
  };
}

/**
 * Records the state of a resource *before* Flarehub writes to it (SPEC M7). Must be called
 * before every Cloudflare write; `auditId` links to the audit entry of that write.
 */
export function captureSnapshot(
  zoneId: string,
  resourceType: ResourceType,
  summary: string,
  payload: SnapshotPayload,
  auditId: string | null,
  createdBy: string | null = null
): string {
  const id = randomUUID();
  db.insert(configSnapshots)
    .values({
      id,
      cfZoneId: zoneId,
      resourceType,
      resourceKey: payload.ref.key ?? null,
      summary: summary.slice(0, 500),
      snapshotJson: JSON.stringify(payload),
      triggerAuditId: auditId,
      createdBy,
      createdAt: Date.now(),
    })
    .run();
  return id;
}

export function updateSnapshotState(id: string, payload: SnapshotPayload): void {
  db.update(configSnapshots).set({ snapshotJson: JSON.stringify(payload) }).where(eq(configSnapshots.id, id)).run();
}

function deleteSnapshot(id: string): void {
  db.delete(configSnapshots).where(eq(configSnapshots.id, id)).run();
}

export function getSnapshot(id: string): SnapshotRow | null {
  return db.select().from(configSnapshots).where(eq(configSnapshots.id, id)).get() ?? null;
}

export function listSnapshots(zoneId: string, limit = 100): SnapshotRow[] {
  return db
    .select()
    .from(configSnapshots)
    .where(eq(configSnapshots.cfZoneId, zoneId))
    .orderBy(desc(configSnapshots.createdAt))
    .limit(limit)
    .all();
}

function errorStatus(err: unknown): number | null {
  if (err instanceof CloudflareApiError) return err.status || null;
  if (err instanceof RateLimitExceededError) return 429;
  return null;
}

// ---------------------------------------------------------------------------------------
// Guarded writes: snapshot → write → audit
// ---------------------------------------------------------------------------------------

export interface ChangeOptions {
  actor: Actor;
  action: string;
  summary: string;
  /** Known pre-write state (skips the extra read). */
  before?: unknown;
}

export interface ChangeResult {
  snapshotId: string | null;
  auditId: string;
  before: unknown;
  after: unknown;
  changed: boolean;
}

/**
 * Applies `next` to a single zone resource: reads the live state, captures a pre-write
 * snapshot, writes through the exact endpoint and records an audit entry. A no-op change
 * (live state already equals `next`) is skipped without a snapshot.
 */
export async function applyResourceChange(
  ctx: ZoneContext,
  ref: ResourceRef,
  next: unknown,
  opts: ChangeOptions
): Promise<ChangeResult> {
  const auditId = randomUUID();
  const started = Date.now();
  const before = opts.before !== undefined ? opts.before : await readResource(ctx, ref);
  if (jsonEqual(before, next)) {
    return { snapshotId: null, auditId, before, after: before, changed: false };
  }
  const snapshotId = captureSnapshot(
    ctx.zone.cfZoneId,
    ref.type,
    opts.summary,
    { ref: { type: ref.type, key: ref.key ?? null }, state: before },
    auditId,
    opts.actor.userId
  );
  try {
    const after = await writeResource(ctx, ref, next);
    await recordAudit({
      id: auditId,
      actorUserId: opts.actor.userId,
      actorMcpTokenId: opts.actor.mcpTokenId ?? null,
      action: opts.action,
      targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `${opts.summary} (${ctx.zone.name}; snapshot ${snapshotId})`,
      status: 'ok',
      durationMs: Date.now() - started,
      ip: opts.actor.ip ?? null,
    });
    return { snapshotId, auditId, before, after, changed: true };
  } catch (err) {
    deleteSnapshot(snapshotId);
    await recordAudit({
      id: auditId,
      actorUserId: opts.actor.userId,
      actorMcpTokenId: opts.actor.mcpTokenId ?? null,
      action: opts.action,
      targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `${opts.summary} failed (${ctx.zone.name}): ${sanitizeUpstreamMessage(err, [ctx.auth.secret])}`,
      status: 'error',
      cfStatusCode: errorStatus(err),
      durationMs: Date.now() - started,
      ip: opts.actor.ip ?? null,
    });
    throw err;
  }
}

export interface DnsChangeOptions extends ChangeOptions {
  /** Known pre-write states of the touched records (skips the live read). */
  beforeStates?: Map<string, DnsRecord | null>;
}

/**
 * Applies DNS record changes with a pre-write `dns_records` snapshot (old state of every
 * touched record; records created by the change are recorded as null so a rollback deletes
 * them) and an audit entry.
 */
export async function executeDnsChange(
  ctx: ZoneContext,
  ops: DnsBatchOps,
  opts: DnsChangeOptions
): Promise<{ snapshotId: string; auditId: string; result: DnsBatchResult }> {
  const auditId = randomUUID();
  const started = Date.now();
  const touched = [
    ...(ops.patches ?? []).map((p) => p.id),
    ...(ops.puts ?? []).map((p) => p.id),
    ...(ops.deletes ?? []).map((p) => p.id),
  ];
  const before = opts.beforeStates ?? (touched.length ? await getLiveRecordsByIds(ctx, touched) : new Map());
  const state: Record<string, DnsRecord | null> = {};
  for (const id of touched) state[id] = before.get(id) ?? null;

  const payload: SnapshotPayload = { ref: { type: 'dns_records', key: null }, state };
  const snapshotId = captureSnapshot(ctx.zone.cfZoneId, 'dns_records', opts.summary, payload, auditId, opts.actor.userId);
  try {
    const result = await applyDnsBatch(ctx, ops);
    for (const created of result.posts) state[created.id] = null;
    updateSnapshotState(snapshotId, { ...payload, state });
    await recordAudit({
      id: auditId,
      actorUserId: opts.actor.userId,
      actorMcpTokenId: opts.actor.mcpTokenId ?? null,
      action: opts.action,
      targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `${opts.summary} (${ctx.zone.name}; snapshot ${snapshotId})`,
      status: 'ok',
      durationMs: Date.now() - started,
      ip: opts.actor.ip ?? null,
    });
    return { snapshotId, auditId, result };
  } catch (err) {
    // The snapshot is kept: earlier chunks may already be applied (or the failed call may
    // have landed upstream), so the pre-write state must stay available for a rollback.
    const upstream = err instanceof DnsBatchError ? err.upstream : err;
    const recordResults: DnsRecordResult[] = err instanceof DnsBatchError ? err.recordResults : [];
    if (err instanceof DnsBatchError) {
      for (const created of err.partial.posts) state[created.id] = null;
      updateSnapshotState(snapshotId, { ...payload, state });
    }
    const applied = recordResults.filter((r) => r.status === 'ok').length;
    const reason = sanitizeUpstreamMessage(upstream, [ctx.auth.secret]);
    await recordAudit({
      id: auditId,
      actorUserId: opts.actor.userId,
      actorMcpTokenId: opts.actor.mcpTokenId ?? null,
      action: opts.action,
      targetScope: `zone:${ctx.zone.cfZoneId}`,
      summary: `${opts.summary} ${applied ? `partially applied (${applied}/${recordResults.length})` : 'failed'} (${ctx.zone.name}; snapshot ${snapshotId}): ${reason}`,
      status: 'error',
      cfStatusCode: errorStatus(upstream),
      durationMs: Date.now() - started,
      ip: opts.actor.ip ?? null,
    });
    throw new DnsChangeError(upstream, reason, { snapshotId, auditId, recordResults });
  }
}

/**
 * Runs a write that creates DNS records through an endpoint other than the batch API (accepting
 * scanned records), guarded like `executeDnsChange`: a `dns_records` snapshot in which every created
 * record is null, so a rollback deletes them again, and an audit entry. `run` returns what it created.
 * A failed call created nothing, so its snapshot is dropped.
 */
export async function executeDnsCreation<T extends { created: DnsRecord[] }>(
  ctx: ZoneContext,
  opts: ChangeOptions,
  run: () => Promise<T>
): Promise<{ snapshotId: string; auditId: string; result: T }> {
  const auditId = randomUUID();
  const started = Date.now();
  const payload: SnapshotPayload = { ref: { type: 'dns_records', key: null }, state: {} };
  const snapshotId = captureSnapshot(ctx.zone.cfZoneId, 'dns_records', opts.summary, payload, auditId, opts.actor.userId);
  const entry = {
    id: auditId,
    actorUserId: opts.actor.userId,
    actorMcpTokenId: opts.actor.mcpTokenId ?? null,
    action: opts.action,
    targetScope: `zone:${ctx.zone.cfZoneId}`,
    ip: opts.actor.ip ?? null,
  };
  try {
    const result = await run();
    updateSnapshotState(snapshotId, { ...payload, state: Object.fromEntries(result.created.map((r) => [r.id, null])) });
    await recordAudit({
      ...entry,
      summary: `${opts.summary} (${ctx.zone.name}; snapshot ${snapshotId})`,
      status: 'ok',
      durationMs: Date.now() - started,
    });
    return { snapshotId, auditId, result };
  } catch (err) {
    deleteSnapshot(snapshotId);
    await recordAudit({
      ...entry,
      summary: `${opts.summary} failed (${ctx.zone.name}): ${sanitizeUpstreamMessage(err, [ctx.auth.secret])}`,
      status: 'error',
      cfStatusCode: errorStatus(err),
      durationMs: Date.now() - started,
    });
    throw err;
  }
}

/**
 * A failed (possibly partially applied) DNS change. Carries the kept pre-write snapshot and
 * per-record outcomes; maps to 429 for rate-limit exhaustion and 502 for upstream failures.
 */
export class DnsChangeError extends ApiError {
  readonly upstream: unknown;
  readonly snapshotId: string;
  readonly recordResults: DnsRecordResult[];

  constructor(
    upstream: unknown,
    reason: string,
    info: { snapshotId: string; auditId: string; recordResults: DnsRecordResult[] }
  ) {
    const rateLimited = upstream instanceof RateLimitExceededError;
    const applied = info.recordResults.filter((r) => r.status === 'ok').length;
    const details: Record<string, unknown> = {
      snapshotId: info.snapshotId,
      auditId: info.auditId,
      partiallyApplied: applied > 0,
      applied,
      failed: info.recordResults.filter((r) => r.status === 'failed').length,
      notAttempted: info.recordResults.filter((r) => r.status === 'not_attempted').length,
      recordResults: info.recordResults,
    };
    if (upstream instanceof CloudflareApiError) {
      details.cfStatus = upstream.status;
      details.cfErrors = upstream.errors;
    }
    if (rateLimited) details.retryAfterMs = upstream.retryAfterMs;
    super(
      rateLimited ? 429 : 502,
      upstream instanceof CloudflareApiError ? `Cloudflare API error: ${reason}` : reason,
      details
    );
    this.name = 'DnsChangeError';
    this.upstream = upstream;
    this.snapshotId = info.snapshotId;
    this.recordResults = info.recordResults;
  }

  get rateLimited(): boolean {
    return this.upstream instanceof RateLimitExceededError;
  }
}

// ---------------------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------------------

export interface DiffEntry {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  before: unknown;
  after: unknown;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function keyedById(list: unknown[]): Map<string, unknown> | null {
  const map = new Map<string, unknown>();
  for (const item of list) {
    if (!isPlainObject(item)) return null;
    const key = typeof item.ref === 'string' ? item.ref : typeof item.id === 'string' ? item.id : null;
    if (!key || map.has(key)) return null;
    map.set(key, item);
  }
  return map;
}

/** Structural diff (`before` → `after`); arrays of objects with `id`/`ref` are matched by key. */
export function jsonDiff(before: unknown, after: unknown, path = ''): DiffEntry[] {
  if (jsonEqual(before, after)) return [];
  const here = path || '$';
  if (before === undefined || before === null) {
    if (after === undefined || after === null) return [];
    return [{ path: here, kind: 'added', before: null, after }];
  }
  if (after === undefined || after === null) return [{ path: here, kind: 'removed', before, after: null }];

  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((k) => jsonDiff(before[k], after[k], path ? `${path}.${k}` : k));
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const a = keyedById(before);
    const b = keyedById(after);
    if (a && b) {
      const keys = [...new Set([...a.keys(), ...b.keys()])];
      return keys.flatMap((k) => jsonDiff(a.get(k), b.get(k), `${here}[${k}]`));
    }
    const len = Math.max(before.length, after.length);
    const out: DiffEntry[] = [];
    for (let i = 0; i < len; i++) out.push(...jsonDiff(before[i], after[i], `${here}[${i}]`));
    return out;
  }
  return [{ path: here, kind: 'changed', before, after }];
}

function parsePayload(row: SnapshotRow): SnapshotPayload {
  return JSON.parse(row.snapshotJson) as SnapshotPayload;
}

function isSimpleType(t: string): t is SimpleResourceType {
  return (SIMPLE_RESOURCE_TYPES as readonly string[]).includes(t);
}

/** Current live state of the resource a snapshot describes (same shape as `state`). */
export async function readLiveStateFor(ctx: ZoneContext, row: SnapshotRow): Promise<unknown> {
  const payload = parsePayload(row);
  if (payload.ref.type === 'dns_records') {
    const ids = Object.keys((payload.state ?? {}) as Record<string, unknown>);
    const live = await getLiveRecordsByIds(ctx, ids);
    return Object.fromEntries(ids.map((id) => [id, live.get(id) ?? null]));
  }
  if (!isSimpleType(payload.ref.type)) throw new ApiError(422, `Unsupported snapshot type ${payload.ref.type}`);
  return readResource(ctx, { type: payload.ref.type, key: payload.ref.key ?? undefined });
}

/** Diff of a snapshot against the live state (default) or against another snapshot. */
export async function diffSnapshot(
  ctx: ZoneContext,
  row: SnapshotRow,
  against: 'current' | SnapshotRow
): Promise<{ against: unknown; changes: DiffEntry[] }> {
  const payload = parsePayload(row);
  if (against === 'current') {
    const live = await readLiveStateFor(ctx, row);
    return { against: { type: 'current' }, changes: jsonDiff(payload.state, live) };
  }
  const other = parsePayload(against);
  if (other.ref.type !== payload.ref.type || (other.ref.key ?? null) !== (payload.ref.key ?? null)) {
    throw new ApiError(422, 'Snapshots describe different resources and cannot be compared');
  }
  return {
    against: { type: 'snapshot', id: against.id, createdAt: against.createdAt },
    changes: jsonDiff(payload.state, other.state),
  };
}

// ---------------------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------------------

function sameRecord(a: DnsRecord, b: DnsRecord): boolean {
  return jsonEqual(writableRecord(a), writableRecord(b));
}

/**
 * Re-applies a snapshot's state to Cloudflare. The rollback itself is a guarded write: the
 * state being replaced is snapshotted first and the operation is audited (SPEC M7).
 */
export async function rollbackSnapshot(
  ctx: ZoneContext,
  row: SnapshotRow,
  actor: Actor
): Promise<{ snapshotId: string | null; changed: boolean; details: unknown }> {
  const payload = parsePayload(row);
  const summary = `Rollback to snapshot ${row.id} (${row.resourceType}${row.resourceKey ? `:${row.resourceKey}` : ''})`;

  if (payload.ref.type === 'dns_records') {
    const target = (payload.state ?? {}) as Record<string, DnsRecord | null>;
    const ids = Object.keys(target);
    const live = await getLiveRecordsByIds(ctx, ids);
    const ops: Required<DnsBatchOps> = { posts: [], patches: [], puts: [], deletes: [] };
    for (const id of ids) {
      const want = target[id] ?? null;
      const have = live.get(id) ?? null;
      if (!want && have) ops.deletes.push({ id });
      else if (want && !have) ops.posts.push(writableRecord(want));
      else if (want && have && !sameRecord(want, have)) ops.puts.push({ id, ...writableRecord(want) });
    }
    const total = ops.posts.length + ops.puts.length + ops.deletes.length;
    if (!total) return { snapshotId: null, changed: false, details: { posts: 0, puts: 0, deletes: 0 } };
    const res = await executeDnsChange(ctx, ops, {
      actor,
      action: 'snapshot.rollback',
      summary: `${summary}: ${ops.puts.length} restored, ${ops.posts.length} re-created, ${ops.deletes.length} deleted`,
      beforeStates: live,
    });
    return {
      snapshotId: res.snapshotId,
      changed: true,
      details: {
        restored: res.result.puts.map((r) => r.id),
        recreated: res.result.posts.map((r) => ({ id: r.id, name: r.name, type: r.type })),
        deleted: res.result.deletes.map((d) => d.id),
      },
    };
  }

  if (!isSimpleType(payload.ref.type)) throw new ApiError(422, `Unsupported snapshot type ${payload.ref.type}`);
  const ref: ResourceRef = { type: payload.ref.type, key: payload.ref.key ?? undefined };
  const res = await applyResourceChange(ctx, ref, payload.state, {
    actor,
    action: 'snapshot.rollback',
    summary: `${summary} → ${refId(ref)}`,
  });
  return { snapshotId: res.snapshotId, changed: res.changed, details: { before: res.before, after: res.after } };
}
