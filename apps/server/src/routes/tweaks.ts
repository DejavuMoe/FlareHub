import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { and, asc, desc, eq, inArray, notInArray } from 'drizzle-orm';
import { z } from 'zod';
import { ZONE_SETTINGS, findZoneSetting } from '@flarehub/shared';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { db } from '../db';
import { driftMonitors } from '../db/drift-tables';
import { blueprints, bulkJobs, type BlueprintItem } from '../db/workbench-tables';
import { users } from '../db/schema';
import { recordAudit } from '../audit/logger';
import { hasCapability, type AuthPrincipal } from '../auth/rbac';
import { resolveScopeFilter } from '../auth/scope';
import { requireAuth, requireCapability } from '../auth/session';
import { ApiError } from '../lib/errors';
import { clientIp, jsonBody, queryParams, type AppEnv } from '../lib/http';
import {
  POWER_TWEAKS,
  applyTarget,
  auditTweaks,
  createBulkJob,
  dryRunBlueprintOnZone,
  getBulkJob,
  resolveTarget,
  runBlueprintJob,
  trackBulkJob,
  validateBlueprintItems,
  type ZoneDryRun,
} from '../services/power-tweaks';
import { actorFrom, resolveZoneFor, zoneFromRequest, type ZoneContext } from '../services/zone-context';
import { capabilityForResource, readResources, refId } from '../services/zone-resources';
import { log } from '../lib/log';

// ---------------------------------------------------------------------------------------
// `/api/zones/:zoneId/tweaks`
// ---------------------------------------------------------------------------------------

const ApplyTweakSchema = z.object({
  value: z.union([z.string(), z.boolean()]).optional(),
  /** Apply even when the Plan Matrix says the plan lacks the feature. */
  force: z.boolean().optional(),
});

export const zoneTweakRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    const tweaks = await auditTweaks(ctx);
    return c.json({
      zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan },
      tweaks,
      summary: {
        total: tweaks.length,
        compliant: tweaks.filter((t) => t.compliant === true).length,
        actionable: tweaks.filter((t) => t.compliant === false && (t.availability === 'available' || t.availability === 'api_only')).length,
      },
    });
  })

  .post('/:tweakId/apply', jsonBody(ApplyTweakSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    const tweakId = c.req.param('tweakId');
    const def = POWER_TWEAKS.find((t) => t.id === tweakId);
    if (!def) throw new ApiError(404, `Unknown tweak '${tweakId}'`, { available: POWER_TWEAKS.map((t) => t.id) });
    const body = c.req.valid('json');
    const value = body.value ?? def.recommended;
    const res = await applyTarget(ctx, def, value, actorFrom(c), { force: body.force });
    return c.json({
      tweak: def.id,
      api: def.api,
      ...res,
      purgeHint: res.purgeRecommended
        ? 'Cached HTML may still contain the previous markup/script. Purge the cache (POST /api/zones/:zoneId/cache/purge with {"purge_everything": true}) to take effect immediately.'
        : null,
    });
  });

// ---------------------------------------------------------------------------------------
// `/api/zones/:zoneId/settings` — every zone setting, like the dashboard's settings pages
// ---------------------------------------------------------------------------------------

const ZoneSettingPatchSchema = z.object({
  value: z.union([z.string(), z.boolean(), z.number(), z.record(z.string(), z.unknown())]),
  /** Apply even when the catalogue says the zone's plan lacks the setting. */
  force: z.boolean().optional(),
});

export const zoneSettingRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    const refs = ZONE_SETTINGS.map((setting) => ({ type: 'zone_setting' as const, key: setting.id }));
    const states = await readResources(ctx, refs);
    return c.json({
      plan: ctx.plan,
      settings: ZONE_SETTINGS.map((setting) => {
        const state = states.get(refId({ type: 'zone_setting', key: setting.id }));
        return state?.ok
          ? { id: setting.id, value: state.state, available: true as const }
          : { id: setting.id, value: null, available: false as const, error: sanitizeUpstreamMessage(state?.error ?? 'unavailable', [ctx.auth.secret]) };
      }),
    });
  })

  .patch('/:settingId', jsonBody(ZoneSettingPatchSchema), async (c) => {
    const settingId = c.req.param('settingId');
    const setting = findZoneSetting(settingId);
    if (!setting) throw new ApiError(404, `Unknown zone setting '${settingId}'`);
    const ctx = await zoneFromRequest(c, setting.category === 'ssl' ? 'ssl:write' : 'tweaks:write');
    const def = resolveTarget(`setting:${setting.id}`)!;
    const body = c.req.valid('json');
    const res = await applyTarget(ctx, def, body.value, actorFrom(c), { force: body.force, action: 'zone_setting.update' });
    return c.json(res);
  });

// ---------------------------------------------------------------------------------------
// `/api/blueprints`
// ---------------------------------------------------------------------------------------

const ItemSchema = z.object({
  target: z.string().trim().min(1).max(100),
  value: z.union([z.string(), z.boolean(), z.number(), z.record(z.string(), z.unknown())]),
});
const CreateBlueprintSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().max(500).optional(),
  items: z.array(ItemSchema).min(1).max(50),
});
const ZonesSchema = z.object({ zoneIds: z.array(z.string().min(1)).min(1).max(500) });
const ApplyQuery = z.object({ wait: z.enum(['true', 'false']).optional() });

type BlueprintRow = typeof blueprints.$inferSelect;

function serializeBlueprint(row: BlueprintRow) {
  const items = JSON.parse(row.tweaksJson) as BlueprintItem[];
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    items: items.map((i) => {
      const def = resolveTarget(i.target);
      return { ...i, title: def?.title ?? i.target, api: def?.api ?? null };
    }),
  };
}

/** Blueprints are shared across the installation; only their creator or a system admin may change them. */
function assertCanModify(row: BlueprintRow, principal: AuthPrincipal): void {
  if (row.createdBy !== principal.userId && !hasCapability(principal, 'system:admin')) {
    throw new ApiError(403, 'Only the creator or a system admin can change this blueprint');
  }
}

function loadBlueprint(id: string | undefined): { row: BlueprintRow; items: BlueprintItem[] } {
  const row = id ? db.select().from(blueprints).where(eq(blueprints.id, id)).get() : undefined;
  if (!row) throw new ApiError(404, 'Blueprint not found');
  return { row, items: JSON.parse(row.tweaksJson) as BlueprintItem[] };
}

export const blueprintRoutes = new Hono<AppEnv>()
  .use(requireAuth, requireCapability('asset:read'))

  .get('/', (c) => {
    const rows = db.select().from(blueprints).orderBy(asc(blueprints.name)).all();
    return c.json({ blueprints: rows.map(serializeBlueprint) });
  })

  /** Power Tweaks a blueprint can target; raw zone settings come from the shared catalogue (`ZONE_SETTINGS`). */
  .get('/targets', (c) => c.json({
    tweaks: POWER_TWEAKS.map((tweak) => ({
      id: tweak.id,
      title: tweak.title,
      description: tweak.description,
      category: tweak.category,
      api: tweak.api,
      values: tweak.values,
      recommended: tweak.recommended,
      plans: tweak.plans,
    })),
  }))

  .get('/:id', (c) => c.json({ blueprint: serializeBlueprint(loadBlueprint(c.req.param('id')).row) }))

  .post('/', requireCapability('tweaks:write'), jsonBody(CreateBlueprintSchema), async (c) => {
    const principal = c.get('principal');
    const body = c.req.valid('json');
    validateBlueprintItems(body.items);
    const now = Date.now();
    const id = `bp_${randomUUID()}`;
    db.insert(blueprints)
      .values({
        id,
        name: body.name,
        description: body.description ?? '',
        tweaksJson: JSON.stringify(body.items),
        createdBy: principal.userId,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    await recordAudit({
      actorUserId: principal.userId,
      action: 'blueprint.create',
      targetScope: 'global',
      summary: `Blueprint '${body.name}' created with ${body.items.length} item(s)`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ blueprint: serializeBlueprint(loadBlueprint(id).row) }, 201);
  })

  .put('/:id', requireCapability('tweaks:write'), jsonBody(CreateBlueprintSchema), async (c) => {
    const principal = c.get('principal');
    const { row } = loadBlueprint(c.req.param('id'));
    assertCanModify(row, principal);
    const body = c.req.valid('json');
    validateBlueprintItems(body.items);
    db.update(blueprints)
      .set({
        name: body.name,
        description: body.description ?? '',
        tweaksJson: JSON.stringify(body.items),
        updatedAt: Date.now(),
      })
      .where(eq(blueprints.id, row.id))
      .run();
    await recordAudit({
      actorUserId: principal.userId,
      action: 'blueprint.update',
      targetScope: 'global',
      summary: `Blueprint '${row.name}' updated${row.name === body.name ? '' : ` and renamed to '${body.name}'`} (${body.items.length} item(s))`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ blueprint: serializeBlueprint(loadBlueprint(row.id).row) });
  })

  .delete('/:id', requireCapability('tweaks:write'), async (c) => {
    const principal = c.get('principal');
    const { row } = loadBlueprint(c.req.param('id'));
    assertCanModify(row, principal);
    const monitors = db.select({ id: driftMonitors.id }).from(driftMonitors).where(eq(driftMonitors.blueprintId, row.id)).all();
    if (monitors.length) {
      throw new ApiError(409, `Blueprint is used by ${monitors.length} drift monitor(s); delete or reassign them first`);
    }
    db.delete(blueprints).where(eq(blueprints.id, row.id)).run();
    await recordAudit({
      actorUserId: principal.userId,
      action: 'blueprint.delete',
      targetScope: 'global',
      summary: `Blueprint '${row.name}' deleted`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ ok: true });
  })

  .post('/:id/dry-run', jsonBody(ZonesSchema), async (c) => {
    const principal = c.get('principal');
    const { row, items } = loadBlueprint(c.req.param('id'));
    const zones: Array<ZoneDryRun | { cfZoneId: string; error: string }> = [];
    for (const zoneId of [...new Set(c.req.valid('json').zoneIds)]) {
      try {
        const ctx = await resolveZoneFor(principal, zoneId, 'asset:read');
        // Bulk rollout is authorised per target zone, not by a capability held elsewhere.
        if (!hasCapability(principal, 'bulk:execute', { cfAccountId: ctx.zone.cfAccountId, cfZoneId: ctx.zone.cfZoneId })) {
          throw new ApiError(403, "Forbidden: missing capability 'bulk:execute' on this zone");
        }
        zones.push(await dryRunBlueprintOnZone(ctx, items));
      } catch (err) {
        zones.push({ cfZoneId: zoneId, error: err instanceof Error ? err.message : String(err) });
      }
    }
    const ok = zones.filter((z): z is ZoneDryRun => 'items' in z);
    return c.json({
      dryRun: true,
      blueprint: { id: row.id, name: row.name },
      zones,
      summary: {
        zones: zones.length,
        accounts: new Set(ok.map((z) => z.cfAccountId)).size,
        changes: ok.reduce((n, z) => n + z.changes, 0),
        errors: zones.length - ok.length,
      },
    });
  })

  .post('/:id/apply', requireCapability('bulk:execute'), queryParams(ApplyQuery), jsonBody(ZonesSchema), async (c) => {
    const principal = c.get('principal');
    const { row, items } = loadBlueprint(c.req.param('id'));
    const zoneIds = [...new Set(c.req.valid('json').zoneIds)];
    const defs = items.map((i) => ({ item: i, def: resolveTarget(i.target) }));
    const unknown = defs.filter((d) => !d.def).map((d) => d.item.target);
    if (unknown.length) throw new ApiError(422, `Blueprint has unknown targets: ${unknown.join(', ')}`);

    // RBAC: bulk:execute plus the write capability of every target, checked on every zone.
    const contexts = new Map<string, ZoneContext>();
    const denied: string[] = [];
    for (const zoneId of zoneIds) {
      const ctx = await resolveZoneFor(principal, zoneId, 'asset:read', 'background');
      if (!hasCapability(principal, 'bulk:execute', { cfAccountId: ctx.zone.cfAccountId, cfZoneId: ctx.zone.cfZoneId })) {
        denied.push(`${ctx.zone.name}: bulk:execute`);
      }
      for (const { def } of defs) {
        const cap = def!.category === 'setting' ? capabilityForResource(def!.resource.type, def!.resource.key) : 'tweaks:write';
        if (!hasCapability(principal, cap, { cfAccountId: ctx.zone.cfAccountId, cfZoneId: ctx.zone.cfZoneId })) {
          denied.push(`${ctx.zone.name}: ${cap} (${def!.id})`);
        }
      }
      contexts.set(zoneId, ctx);
    }
    if (denied.length) throw new ApiError(403, `Forbidden: missing capabilities — ${[...new Set(denied)].slice(0, 20).join('; ')}`);

    const actor = actorFrom(c);
    const jobId = createBulkJob({
      kind: 'blueprint_apply',
      blueprintId: row.id,
      params: { zoneIds, blueprint: row.name },
      createdBy: actor.userId,
      items: zoneIds.flatMap((zoneId) =>
        items.map((i) => ({
          cfZoneId: zoneId,
          zoneName: contexts.get(zoneId)!.zone.name,
          target: i.target,
          afterJson: JSON.stringify(i.value),
        }))
      ),
    });
    await recordAudit({
      actorUserId: actor.userId,
      action: 'blueprint.apply',
      targetScope: 'global',
      summary: `Blueprint '${row.name}' queued on ${zoneIds.length} zone(s) as job ${jobId}`,
      status: 'ok',
      ip: actor.ip ?? null,
    });
    const run = trackBulkJob(jobId, runBlueprintJob(jobId, contexts, items, actor));
    if (c.req.valid('query').wait === 'true') {
      await run;
      return c.json(serializeJob(jobId), 200);
    }
    run.catch((err) => log.error(`bulk job ${jobId} crashed:`, err));
    return c.json({ jobId, status: 'queued' }, 202);
  });

// ---------------------------------------------------------------------------------------
// `/api/bulk-jobs`
// ---------------------------------------------------------------------------------------

function serializeJob(jobId: string) {
  const found = getBulkJob(jobId);
  if (!found) throw new ApiError(404, 'Bulk job not found');
  const { job, items } = found;
  return {
    job: {
      id: job.id,
      kind: job.kind,
      blueprintId: job.blueprintId,
      status: job.status,
      totalItems: job.totalItems,
      okItems: job.okItems,
      failedItems: job.failedItems,
      skippedItems: job.skippedItems,
      params: JSON.parse(job.paramsJson),
      createdBy: job.createdBy,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    },
    items: items.map((i) => ({
      id: i.id,
      cfZoneId: i.cfZoneId,
      zoneName: i.zoneName,
      target: i.target,
      status: i.status,
      before: i.beforeJson ? JSON.parse(i.beforeJson) : null,
      after: i.afterJson ? JSON.parse(i.afterJson) : null,
      error: i.error,
      snapshotId: i.snapshotId,
      updatedAt: i.updatedAt,
    })),
  };
}

/** Whether the user sees every bulk job (an admin, or a global reader), not only the ones they started. */
const seesAllJobs = (principal: AuthPrincipal) => hasCapability(principal, 'system:admin') || resolveScopeFilter(principal, 'asset:read').all;

const JobListQuery = z.object({
  status: z.enum(['active', 'finished']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const bulkJobRoutes = new Hono<AppEnv>().use(requireAuth)
  // Recent jobs, newest first, without their items: the global job view.
  .get('/', queryParams(JobListQuery), (c) => {
    const principal = c.get('principal');
    const { status, limit } = c.req.valid('query');
    const conditions = [
      ...(seesAllJobs(principal) ? [] : [eq(bulkJobs.createdBy, principal.userId)]),
      ...(status === 'active' ? [inArray(bulkJobs.status, ['queued', 'running'])] : status === 'finished' ? [notInArray(bulkJobs.status, ['queued', 'running'])] : []),
    ];
    const rows = db.select({ job: bulkJobs, email: users.email, name: users.displayName }).from(bulkJobs)
      .leftJoin(users, eq(users.id, bulkJobs.createdBy))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(bulkJobs.createdAt)).limit(limit).all();
    return c.json({
      jobs: rows.map(({ job, email, name }) => ({
        id: job.id,
        kind: job.kind,
        blueprintId: job.blueprintId,
        status: job.status,
        totalItems: job.totalItems,
        okItems: job.okItems,
        failedItems: job.failedItems,
        skippedItems: job.skippedItems,
        params: JSON.parse(job.paramsJson),
        createdBy: job.createdBy,
        createdByName: name ?? email ?? null,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
      })),
    });
  })
  .get('/:id', (c) => {
    const principal = c.get('principal');
    const data = serializeJob(c.req.param('id'));
    if (!seesAllJobs(principal) && data.job.createdBy !== principal.userId) throw new ApiError(404, 'Bulk job not found');
    return c.json(data);
  });
