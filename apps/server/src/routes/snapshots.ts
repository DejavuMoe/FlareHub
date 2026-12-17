import { Hono } from 'hono';
import type { RollbackResult, SnapshotDiff, SnapshotList, SnapshotView, SnapshotWithRollback } from '@flarehub/shared';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { queryParams, type AppEnv } from '../lib/http';
import {
  diffSnapshot,
  getSnapshot,
  listSnapshots,
  rollbackSnapshot,
  serializeSnapshot,
} from '../services/snapshots';
import { actorFrom, resolveZoneFor, zoneFromRequest } from '../services/zone-context';
import { capabilityForResource, type ResourceType } from '../services/zone-resources';

const ListQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) });
const DiffQuery = z.object({ against: z.string().trim().min(1).default('current') });

/** `/api/zones/:zoneId/snapshots` */
export const zoneSnapshotRoutes = new Hono<AppEnv>().use(requireAuth).get('/', queryParams(ListQuery), async (c) => {
  const ctx = await zoneFromRequest(c);
  const rows = listSnapshots(ctx.zone.cfZoneId, c.req.valid('query').limit);
  return c.json({ zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name }, snapshots: rows.map((r) => withRollback(serializeSnapshot(r))) } satisfies SnapshotList);
});

/** Adds the capability a rollback needs, so the UI offers it only to someone the server will let do it. */
function withRollback(snapshot: SnapshotView): SnapshotWithRollback {
  return { ...snapshot, rollbackCapability: capabilityForResource(snapshot.resourceType as ResourceType, snapshot.resourceKey) };
}

async function loadSnapshot(c: { req: { param(name: string): string | undefined } }) {
  const id = c.req.param('id');
  const row = id ? getSnapshot(id) : null;
  if (!row) throw new ApiError(404, 'Snapshot not found');
  return row;
}

/** `/api/snapshots` */
export const snapshotRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/:id', async (c) => {
    const row = await loadSnapshot(c);
    await resolveZoneFor(c.get('principal'), row.cfZoneId, 'asset:read');
    return c.json({ snapshot: withRollback(serializeSnapshot(row, true)) });
  })

  .get('/:id/diff', queryParams(DiffQuery), async (c) => {
    const row = await loadSnapshot(c);
    const ctx = await resolveZoneFor(c.get('principal'), row.cfZoneId, 'asset:read');
    const againstParam = c.req.valid('query').against;
    let against: 'current' | NonNullable<ReturnType<typeof getSnapshot>> = 'current';
    if (againstParam !== 'current') {
      const other = getSnapshot(againstParam);
      if (!other || other.cfZoneId !== row.cfZoneId) throw new ApiError(404, 'Comparison snapshot not found in this zone');
      against = other;
    }
    const diff = await diffSnapshot(ctx, row, against);
    return c.json({ snapshot: serializeSnapshot(row), ...diff } satisfies SnapshotDiff);
  })

  .post('/:id/rollback', async (c) => {
    const row = await loadSnapshot(c);
    const capability = capabilityForResource(row.resourceType as ResourceType, row.resourceKey);
    const ctx = await resolveZoneFor(c.get('principal'), row.cfZoneId, capability);
    const result = await rollbackSnapshot(ctx, row, actorFrom(c));
    return c.json({
      rolledBackTo: row.id,
      changed: result.changed,
      newSnapshotId: result.snapshotId,
      details: result.details,
    } satisfies RollbackResult);
  });
