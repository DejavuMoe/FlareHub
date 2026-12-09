import { and, eq, sql } from 'drizzle-orm';
import type { Capability } from '@flarehub/shared';
import { hasCapability, loadPrincipal, type AuthPrincipal } from '../auth/rbac';
import type { RequestPriority } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { db } from '../db';
import { driftMonitors, driftRuns } from '../db/drift-tables';
import { inAppNotifications } from '../db/mcp-tables';
import { users } from '../db/schema';
import { blueprints, type BlueprintItem } from '../db/workbench-tables';
import { ApiError } from '../lib/errors';
import { activeChannels, driftEvent, sendNotification } from '../notifications/dispatcher';
import { applyTarget, dryRunBlueprintOnZone, resolveTarget, validateBlueprintItems } from './power-tweaks';
import { findZone, zoneContextFor, type ZoneContext } from './zone-context';
import { capabilityForResource, jsonEqual, refId } from './zone-resources';

type Monitor = typeof driftMonitors.$inferSelect;
type Run = typeof driftRuns.$inferSelect;
type DriftDiff = { target: string; expected: unknown; actual: unknown };

const activeZones = new Set<string>();

export function assertDriftIdle(zoneId: string): void {
  if (activeZones.has(zoneId)) throw new ApiError(409, 'A drift operation is already running for this zone');
}

export function authorizeDriftZone(principal: AuthPrincipal, zoneId: string, capability: Capability = 'asset:read') {
  const zone = findZone(zoneId);
  const scope = zone ?? { cfZoneId: zoneId };
  if (!hasCapability(principal, 'asset:read', scope)) throw new ApiError(404, 'Zone not found or not accessible');
  if (!hasCapability(principal, capability, scope)) throw new ApiError(403, `Forbidden: missing capability '${capability}' for this zone`);
  return zone;
}

export function getDriftMonitor(id: string, principal?: AuthPrincipal, capability?: Capability): Monitor {
  const monitor = db.select().from(driftMonitors).where(eq(driftMonitors.id, id)).get();
  if (!monitor) throw new ApiError(404, 'Drift monitor not found');
  if (principal) authorizeDriftZone(principal, monitor.cfZoneId, capability);
  return monitor;
}

export function loadDriftBlueprint(id: string): BlueprintItem[] {
  const row = db.select({ tweaksJson: blueprints.tweaksJson }).from(blueprints).where(eq(blueprints.id, id)).get();
  if (!row) throw new ApiError(404, 'Blueprint not found');
  const items = JSON.parse(row.tweaksJson) as BlueprintItem[];
  validateBlueprintItems(items);
  const expected = new Map<string, BlueprintItem>();
  for (const item of items) {
    const def = resolveTarget(item.target)!;
    const resource = refId(def.resource);
    const previous = expected.get(resource);
    if (previous && !jsonEqual(previous.value, item.value)) {
      throw new ApiError(422, `Blueprint has conflicting values for ${resource}`);
    }
    if (!previous || def.category === 'setting') expected.set(resource, item);
  }
  return [...expected.values()];
}

export function serializeDriftRun({ diffJson, ...run }: Run) {
  return { ...run, diff: JSON.parse(diffJson) as DriftDiff[] };
}

async function dispatchDriftAlert(zone: ZoneContext['zone'], diff: DriftDiff[], runId: string): Promise<boolean> {
  const title = `Configuration drift detected on ${zone.name}`;
  const body = diff.map(({ target, actual, expected }) =>
    `${target}: ${JSON.stringify(actual)} (expected ${JSON.stringify(expected)})`
  ).join('\n');
  const candidates = db.select({ id: users.id }).from(users).where(eq(users.status, 'active')).all();
  const principals = await Promise.all(candidates.map(({ id }) => loadPrincipal(id)));
  const recipients = principals.flatMap((principal) => principal && hasCapability(principal, 'asset:read', zone) ? [principal.userId] : []);
  db.transaction((tx) => {
    for (const userId of recipients) {
      tx.insert(inAppNotifications).values({ id: crypto.randomUUID(), userId, type: driftEvent, title, body, createdAt: Date.now() }).run();
    }
  });
  const delivered = await Promise.all(activeChannels().map(async (channel) => {
    try {
      if (!(JSON.parse(channel.eventsJson) as string[]).includes(driftEvent)) return false;
      await sendNotification(channel, { event: driftEvent, title, body });
      return true;
    } catch {
      console.warn('[flarehub] drift notification delivery failed', channel.id, runId);
      return false;
    }
  }));
  return recipients.length > 0 || delivered.some(Boolean);
}

async function readDrift(ctx: ZoneContext, items: BlueprintItem[]) {
  const diff: DriftDiff[] = [];
  const errors: { target: string; error: string }[] = [];
  const preview = await dryRunBlueprintOnZone(ctx, items);
  for (const item of preview.items) {
    if (item.action === 'error' || (item.action === 'change' && item.before == null)) {
      errors.push({ target: item.target, error: item.reason ?? 'Cloudflare did not return a value' });
    } else if (item.action === 'change') {
      diff.push({ target: item.target, actual: item.before, expected: item.after });
    }
  }
  return { diff, errors };
}

async function saveRun(monitor: Monitor, priority: RequestPriority, ctx?: ZoneContext, items?: BlueprintItem[]) {
  let diff: DriftDiff[] = [];
  let errors: string[] = [];
  let zone = ctx?.zone;
  try {
    zone ??= findZone(monitor.cfZoneId) ?? undefined;
    if (!zone) throw new ApiError(404, 'Zone not found');
    ctx ??= await zoneContextFor(zone, priority);
    const result = await readDrift(ctx, items ?? loadDriftBlueprint(monitor.blueprintId));
    diff = result.diff;
    errors = result.errors.map(({ target, error }) => `${target}: ${error}`);
  } catch (error) {
    errors.push(sanitizeUpstreamMessage(error, ctx ? [ctx.auth.secret] : []));
  }

  const createdAt = Date.now();
  const status = diff.length ? 'drifted' : errors.length ? 'error' : 'clean';
  const run = db.transaction((tx) => {
    const row = tx.insert(driftRuns).values({
      id: crypto.randomUUID(), monitorId: monitor.id, cfZoneId: monitor.cfZoneId, status,
      driftCount: diff.length, diffJson: JSON.stringify(diff), errorMessage: errors.join('\n') || null, createdAt,
    }).returning().get();
    tx.update(driftMonitors).set({ lastCheckedAt: createdAt, lastStatus: status, lastDriftCount: diff.length, updatedAt: createdAt })
      .where(eq(driftMonitors.id, monitor.id)).run();
    return row;
  });

  if (zone && diff.length && monitor.alertOnDrift) {
    const notified = await dispatchDriftAlert(zone, diff, run.id).catch(() => {
      console.warn('[flarehub] drift alert could not be dispatched', run.id);
      return false;
    });
    if (notified) {
      db.update(driftRuns).set({ notified: true }).where(eq(driftRuns.id, run.id)).run();
      run.notified = true;
    }
  }
  return serializeDriftRun(run);
}

async function withDriftZone<T>(monitor: Monitor, work: () => Promise<T>): Promise<T> {
  assertDriftIdle(monitor.cfZoneId);
  activeZones.add(monitor.cfZoneId);
  try {
    return await work();
  } finally {
    activeZones.delete(monitor.cfZoneId);
  }
}

export async function runDriftCheck(monitorId: string, principal?: AuthPrincipal) {
  const monitor = getDriftMonitor(monitorId, principal);
  return withDriftZone(monitor, () => saveRun(monitor, principal ? 'interactive' : 'background'));
}

export async function reconcileDriftMonitor(monitorId: string, principal: AuthPrincipal, ip?: string | null) {
  const monitor = getDriftMonitor(monitorId, principal, 'tweaks:write');
  return withDriftZone(monitor, async () => {
    const zone = findZone(monitor.cfZoneId);
    if (!zone) throw new ApiError(404, 'Zone not found');
    const items = loadDriftBlueprint(monitor.blueprintId);
    for (const item of items) {
      const def = resolveTarget(item.target)!;
      const capability = def.category === 'setting' ? capabilityForResource(def.resource.type, def.resource.key) : 'tweaks:write';
      if (!hasCapability(principal, capability, zone)) {
        throw new ApiError(403, `Forbidden: missing capability '${capability}' for ${item.target}`);
      }
    }
    const ctx = await zoneContextFor(zone);
    const { diff, errors } = await readDrift(ctx, items);
    const applied: Awaited<ReturnType<typeof applyTarget>>[] = [];
    for (const { target, expected } of diff) {
      try {
        const result = await applyTarget(ctx, resolveTarget(target)!, expected,
          { userId: principal.userId, ip }, { action: 'drift.reconcile' });
        applied.push(result);
      } catch (error) {
        errors.push({ target, error: sanitizeUpstreamMessage(error, [ctx.auth.secret]) });
      }
    }
    return { applied, errors, run: await saveRun(monitor, ctx.priority, ctx, items) };
  });
}

/** Opt-in worker; each live read uses the existing Cloudflare background rate limit. */
export function startDriftScheduler(): () => void {
  let running = false;
  let stopped = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const due = db.select().from(driftMonitors).where(and(eq(driftMonitors.enabled, true), sql`
        coalesce(${driftMonitors.lastCheckedAt}, 0) + ${driftMonitors.intervalMinutes} * 60000 <= ${Date.now()}
      `)).all();
      for (const monitor of due) {
        if (stopped) break;
        const current = db.select().from(driftMonitors).where(eq(driftMonitors.id, monitor.id)).get();
        if (!current?.enabled || activeZones.has(current.cfZoneId)) continue;
        if ((current.lastCheckedAt ?? 0) + current.intervalMinutes * 60_000 <= Date.now()) await runDriftCheck(current.id);
      }
    } catch (error) {
      console.error('[flarehub] scheduled drift check failed:', sanitizeUpstreamMessage(error));
    } finally {
      running = false;
    }
  }, 60_000);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
