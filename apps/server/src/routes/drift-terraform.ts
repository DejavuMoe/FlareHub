import { desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { DriftMonitorView, DriftRunView } from '@flarehub/shared';
import { hasCapability } from '../auth/rbac';
import { requireAuth, requireCapability } from '../auth/session';
import { db } from '../db';
import { driftMonitors, driftRuns } from '../db/drift-tables';
import { ApiError } from '../lib/errors';
import { clientIp, jsonBody, queryParams, type AppEnv } from '../lib/http';
import {
  assertDriftIdle, authorizeDriftZone, getDriftMonitor, loadDriftBlueprint, reconcileDriftMonitor, runDriftCheck, serializeDriftRun,
} from '../services/drift';
import { exportTerraform, terraformSections } from '../services/terraform-export';
import { listDistinctZones, zoneFromRequest } from '../services/zone-context';

const monitorFields = z.object({
  name: z.string().trim().min(1).max(100),
  blueprintId: z.string().trim().min(1).max(100),
  intervalMinutes: z.number().int().positive().max(525_600),
  enabled: z.boolean(),
  alertOnDrift: z.boolean(),
}).strict();
const createMonitor = monitorFields.extend({
  cfZoneId: z.string().trim().min(1).max(100),
  intervalMinutes: monitorFields.shape.intervalMinutes.default(60),
  enabled: monitorFields.shape.enabled.default(true),
  alertOnDrift: monitorFields.shape.alertOnDrift.default(true),
});
const editMonitor = monitorFields.partial().refine((change) => Object.keys(change).length > 0, 'Specify a field to update');
const historyQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
const terraformQuery = z.object({
  include: z.string().max(120).optional()
    .transform((include) => include === undefined ? [...terraformSections] : include.split(',').map((section) => section.trim()))
    .pipe(z.array(z.enum(terraformSections)).nonempty())
    .transform((sections) => [...new Set(sections)]),
});

const monitorRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/', requireCapability('asset:read'), (c) => {
    const principal = c.get('principal');
    const zones = new Map(listDistinctZones().map((zone) => [zone.cfZoneId, zone]));
    const monitors = db.select().from(driftMonitors).orderBy(desc(driftMonitors.createdAt)).all()
      .filter((monitor) => hasCapability(principal, 'asset:read', zones.get(monitor.cfZoneId) ?? { cfZoneId: monitor.cfZoneId }));
    return c.json({ monitors: monitors satisfies DriftMonitorView[] });
  })
  .post('/', jsonBody(createMonitor), (c) => {
    const input = c.req.valid('json');
    const principal = c.get('principal');
    if (!authorizeDriftZone(principal, input.cfZoneId, 'tweaks:write')) throw new ApiError(404, 'Zone not found');
    loadDriftBlueprint(input.blueprintId);
    const now = Date.now();
    const monitor = db.insert(driftMonitors).values({
      ...input, id: crypto.randomUUID(), createdBy: principal.userId, createdAt: now, updatedAt: now,
    }).returning().get();
    return c.json({ monitor }, 201);
  })
  .patch('/:id', jsonBody(editMonitor), (c) => {
    const current = getDriftMonitor(c.req.param('id'), c.get('principal'), 'tweaks:write');
    assertDriftIdle(current.cfZoneId);
    const input = c.req.valid('json');
    const changedBlueprint = input.blueprintId && input.blueprintId !== current.blueprintId;
    if (input.blueprintId) loadDriftBlueprint(input.blueprintId);
    const monitor = db.update(driftMonitors).set({
      ...input, updatedAt: Date.now(),
      ...(changedBlueprint ? { lastCheckedAt: null, lastStatus: 'never', lastDriftCount: 0 } : {}),
    }).where(eq(driftMonitors.id, current.id)).returning().get();
    return c.json({ monitor });
  })
  .delete('/:id', (c) => {
    const monitor = getDriftMonitor(c.req.param('id'), c.get('principal'), 'tweaks:write');
    assertDriftIdle(monitor.cfZoneId);
    db.delete(driftMonitors).where(eq(driftMonitors.id, monitor.id)).run();
    return c.body(null, 204);
  })
  .post('/:id/check', async (c) => {
    const run = await runDriftCheck(c.req.param('id'), c.get('principal'));
    return c.json({ run });
  })
  .post('/:id/reconcile', async (c) => {
    const result = await reconcileDriftMonitor(c.req.param('id'), c.get('principal'), clientIp(c));
    return c.json(result);
  })
  .get('/:id/runs', queryParams(historyQuery), (c) => {
    const monitor = getDriftMonitor(c.req.param('id'), c.get('principal'));
    const { limit, offset } = c.req.valid('query');
    const runs = db.select().from(driftRuns).where(eq(driftRuns.monitorId, monitor.id))
      .orderBy(desc(driftRuns.createdAt), desc(driftRuns.id)).limit(limit).offset(offset).all().map(serializeDriftRun);
    return c.json({ runs: runs satisfies DriftRunView[] });
  });

export function mountDriftTerraformRoutes(app: Hono<AppEnv>): void {
  app.route('/api/drift/monitors', monitorRoutes);
  app.get('/api/zones/:zoneId/terraform', requireAuth, queryParams(terraformQuery), async (c) => {
    const ctx = await zoneFromRequest(c);
    c.header('Cache-Control', 'no-store');
    return c.json(await exportTerraform(ctx, c.req.valid('query').include));
  });
}
