import { DdosOverridePatchSchema, DdosOverrideSchema, formatted, type DdosOverviewResponse } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import {
  createDdosOverride, deleteDdosOverride, readDdosRules, readHttpDdos, updateDdosOverride,
} from '../services/http-ddos';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// HTTP DDoS Attack Protection overrides — `/api/zones/:zoneId/ddos`
//
//   GET    /http                      the managed ruleset, the overrides and what the plan allows
//   GET    /http/rules                the managed ruleset's rules and tags
//   POST   /http/overrides            add an override (scoped ones first, one for all requests last)
//   PATCH  /http/overrides/:ruleId    change an override; `first: true` moves it to the top
//   DELETE /http/overrides/:ruleId    remove an override: Cloudflare's defaults apply again
// Every write snapshots the phase first (rollback from the Snapshots tab) and is audited.
// ---------------------------------------------------------------------------------------

const Id = formatted('cfId');

function ruleParam(value: string): string {
  const parsed = Id.safeParse(value);
  if (!parsed.success) throw new ApiError(400, 'Invalid rule id');
  return parsed.data.toLowerCase();
}

export const ddosRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/http', async (c) => {
    const ctx = await zoneFromRequest(c);
    const { overview } = await readHttpDdos(ctx);
    return c.json({ zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan }, ...overview } satisfies DdosOverviewResponse);
  })

  .get('/http/rules', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await readDdosRules(ctx));
  })

  .post('/http/overrides', jsonBody(DdosOverrideSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await createDdosOverride(ctx, actorFrom(c), c.req.valid('json')), 201);
  })

  .patch('/http/overrides/:ruleId', jsonBody(DdosOverridePatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await updateDdosOverride(ctx, actorFrom(c), ruleParam(c.req.param('ruleId')), c.req.valid('json')));
  })

  .delete('/http/overrides/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await deleteDdosOverride(ctx, actorFrom(c), ruleParam(c.req.param('ruleId'))));
  });
