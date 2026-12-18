import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  ApplyRulePackSchema, BulkRulePackSchema, ImportRulePackSchema, RULE_PACK_ID_PATTERN, RULE_PACK_MAX_BYTES, RemoveRulePackRulesSchema, type RulePackDryRun,
  type RulePackItem,
} from '@flarehub/shared';
import { recordAudit } from '../audit/logger';
import { hasCapability, type AuthPrincipal } from '../auth/rbac';
import { requireAuth, requireCapability } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { log } from '../lib/log';
import { createBulkJob, trackBulkJob } from '../services/power-tweaks';
import {
  applyPack, deletePack, getPack, importPack, itemCapability, jobTarget, listPacks, previewPack, removePackRules, requirePack,
  runRulePackJob, unknownItems,
} from '../services/rule-packs';
import { actorFrom, resolveZoneFor, zoneFromRequest, type ZoneContext } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Rule packs
//
//   GET    /api/rule-packs                          built-in and imported packs              asset:read
//   GET    /api/rule-packs/:id                      one pack with its items (also the export) asset:read
//   POST   /api/rule-packs          { pack, replace } import a pack file                     system:admin
//   DELETE /api/rule-packs/:id                      delete an imported pack                  system:admin
//   POST   /api/rule-packs/:id/dry-run { zoneIds, items }  preview on many zones             bulk:execute per zone
//   POST   /api/rule-packs/:id/apply   { zoneIds, items }  roll out as a bulk job            bulk:execute + item capabilities per zone
//   GET    /api/zones/:zoneId/rule-packs/:id/preview       current vs. target per item       asset:read
//   POST   /api/zones/:zoneId/rule-packs/:id/apply  { items }                                each item's write capability
//   DELETE /api/zones/:zoneId/rule-packs/:id/rules  { items? }  remove the pack's rules     rulesets:write
//
// RBAC: applying a pack is no more than the writes it is made of, so it needs exactly the capability each selected
// item's write needs elsewhere in FlareHub: `rulesets:write` for rules, `tweaks:write` for Power Tweaks, and for zone
// settings what the settings page asks (`ssl:write` for SSL/TLS settings, `cache:purge` for cache settings,
// `tweaks:write` otherwise). All of them are checked on the zone before anything is written. Importing and deleting
// packs needs `system:admin`: an imported pack is installation-wide content written by someone outside the
// organisation, and every operator can then apply it to the zones they manage, so letting it in is the same kind of
// trust decision as adding a user or a credential. Packs are never fetched from a URL by the server (no SSRF): the
// browser loads a file or a URL and sends the text through the same validation.
// ---------------------------------------------------------------------------------------

function missingCapabilities(principal: AuthPrincipal, ctx: ZoneContext, items: RulePackItem[]): string[] {
  const scope = { cfAccountId: ctx.zone.cfAccountId, cfZoneId: ctx.zone.cfZoneId };
  return [...new Set(items.map(itemCapability).filter((cap) => !hasCapability(principal, cap, scope)))];
}

function selected(detail: ReturnType<typeof requirePack>, itemIds: string[]): RulePackItem[] {
  const unknown = unknownItems(detail.pack, itemIds);
  if (unknown.length) throw new ApiError(400, `The pack has no item ${unknown.map((id) => `'${id}'`).join(', ')}`, { unknown });
  const wanted = new Set(itemIds);
  return detail.pack.items.filter((item) => wanted.has(item.id));
}

/** A pack file is at most 256 KB; the request around it is refused before it is parsed when it is far larger. */
const importLimit = bodyLimit({
  maxSize: RULE_PACK_MAX_BYTES * 2,
  onError: (c) => c.json({ error: `The pack is larger than ${RULE_PACK_MAX_BYTES / 1024} KB` }, 413),
});

export const rulePackRoutes = new Hono<AppEnv>()
  .use(requireAuth, requireCapability('asset:read'))

  .get('/', (c) => c.json({ packs: listPacks() }))

  .get('/:id', (c) => c.json({ pack: requirePack(c.req.param('id')) }))

  .post('/', requireCapability('system:admin'), importLimit, jsonBody(ImportRulePackSchema), async (c) => {
    const { pack, replace } = c.req.valid('json');
    const result = await importPack(pack, replace, actorFrom(c));
    return c.json(result, result.replaced ? 200 : 201);
  })

  .delete('/:id', requireCapability('system:admin'), async (c) => {
    await deletePack(c.req.param('id'), actorFrom(c));
    return c.body(null, 204);
  })

  .post('/:id/dry-run', jsonBody(BulkRulePackSchema), async (c) => {
    const principal = c.get('principal');
    const detail = requirePack(c.req.param('id'));
    const { zoneIds, items } = c.req.valid('json');
    selected(detail, items);
    const wanted = new Set(items);
    const zones: RulePackDryRun['zones'] = [];
    for (const zoneId of zoneIds) {
      try {
        const ctx = await resolveZoneFor(principal, zoneId, 'asset:read');
        if (!hasCapability(principal, 'bulk:execute', { cfAccountId: ctx.zone.cfAccountId, cfZoneId: ctx.zone.cfZoneId })) {
          throw new ApiError(403, "Forbidden: missing capability 'bulk:execute' on this zone");
        }
        const preview = await previewPack(ctx, detail, items);
        const chosen = preview.items.filter((item) => wanted.has(item.id));
        zones.push({
          cfZoneId: ctx.zone.cfZoneId,
          zoneName: ctx.zone.name,
          plan: ctx.plan,
          changes: chosen.filter((item) => item.status === 'change').length,
          unchanged: chosen.filter((item) => item.status === 'unchanged').length,
          blocked: chosen.filter((item) => item.status === 'blocked' || item.status === 'error').length,
          items: chosen.map(({ id, title, status, reason, blockedBy }) => ({ id, title, status, reason, blockedBy })),
        });
      } catch (err) {
        zones.push({ cfZoneId: zoneId, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return c.json({ dryRun: true, pack: { id: detail.id, name: detail.name, version: detail.version }, zones } satisfies RulePackDryRun);
  })

  .post('/:id/apply', requireCapability('bulk:execute'), jsonBody(BulkRulePackSchema), async (c) => {
    const principal = c.get('principal');
    const detail = requirePack(c.req.param('id'));
    const { zoneIds, items } = c.req.valid('json');
    const chosen = selected(detail, items);
    // Every zone must allow the bulk run and every selected item's write before the job starts.
    const contexts = new Map<string, ZoneContext>();
    const denied: string[] = [];
    for (const zoneId of zoneIds) {
      const ctx = await resolveZoneFor(principal, zoneId, 'asset:read', 'background');
      if (!hasCapability(principal, 'bulk:execute', { cfAccountId: ctx.zone.cfAccountId, cfZoneId: ctx.zone.cfZoneId })) {
        denied.push(`${ctx.zone.name}: bulk:execute`);
      }
      for (const cap of missingCapabilities(principal, ctx, chosen)) denied.push(`${ctx.zone.name}: ${cap}`);
      contexts.set(zoneId, ctx);
    }
    if (denied.length) throw new ApiError(403, `Forbidden: missing capabilities — ${denied.slice(0, 20).join('; ')}`);

    const actor = actorFrom(c);
    const jobId = createBulkJob({
      kind: 'rule_pack_apply',
      params: { packId: detail.id, pack: detail.name, version: detail.version, zoneIds, items },
      createdBy: actor.userId,
      items: zoneIds.flatMap((zoneId) => chosen.map((item) => ({
        cfZoneId: zoneId,
        zoneName: contexts.get(zoneId)!.zone.name,
        target: jobTarget(detail.id, item.id),
        afterJson: JSON.stringify(item.kind === 'rule' ? { phase: item.phase, title: item.title } : item.value),
      }))),
    });
    await recordAudit({
      actorUserId: actor.userId,
      action: 'rule_pack.bulk_apply',
      targetScope: 'global',
      summary: `Rule pack '${detail.name}' ${detail.version} (${items.length} item(s)) queued on ${zoneIds.length} zone(s) as job ${jobId}`,
      status: 'ok',
      ip: actor.ip ?? null,
    });
    const run = trackBulkJob(jobId, runRulePackJob(jobId, contexts, detail, items, actor));
    run.catch((err) => log.error(`bulk job ${jobId} crashed:`, err));
    return c.json({ jobId, status: 'queued' }, 202);
  });

export const zoneRulePackRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/:id/preview', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await previewPack(ctx, requirePack(c.req.param('id'))));
  })

  .post('/:id/apply', jsonBody(ApplyRulePackSchema), async (c) => {
    const ctx = await zoneFromRequest(c);
    const detail = requirePack(c.req.param('id'));
    const { items } = c.req.valid('json');
    const missing = missingCapabilities(c.get('principal'), ctx, selected(detail, items));
    if (missing.length) throw new ApiError(403, `Forbidden: missing capability ${missing.map((cap) => `'${cap}'`).join(', ')} on this zone`, { missing });
    return c.json(await applyPack(ctx, detail, items, actorFrom(c)));
  })

  .delete('/:id/rules', jsonBody(RemoveRulePackRulesSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const id = c.req.param('id');
    if (!RULE_PACK_ID_PATTERN.test(id)) throw new ApiError(400, 'Invalid rule pack id');
    // A deleted pack's rules can still be removed: they are found by their ref.
    const detail = getPack(id);
    const { items } = c.req.valid('json');
    if (detail && items) selected(detail, items);
    return c.json(await removePackRules(ctx, id, items, actorFrom(c)));
  });
