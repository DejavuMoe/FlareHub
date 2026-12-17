import {
  formatted, WafDeploymentSchema, WafExceptionPatchSchema, WafExceptionSchema, WafToggleSchema, type ManagedOverviewResponse,
} from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import {
  createException, deleteException, readManagedRuleset, readManagedWaf, removeDeployment, saveDeployment,
  setDeploymentEnabled, updateException,
} from '../services/managed-waf';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// WAF managed rules — `/api/zones/:zoneId/waf`
//
//   GET    /managed                              rulesets, deployments, exceptions
//   GET    /managed/rulesets/:rulesetId          a managed ruleset's rules and tags
//   PUT    /managed/deployments/:rulesetId       deploy, or replace a deployment's scope and overrides
//   PATCH  /managed/deployments/:rulesetId       turn a deployment on or off
//   DELETE /managed/deployments/:rulesetId       remove a deployment
//   POST   /managed/exceptions                   add an exception (in front of every deployment)
//   PATCH  /managed/exceptions/:ruleId           change an exception; `first: true` moves it to the top
//   DELETE /managed/exceptions/:ruleId           delete an exception
// Every write snapshots the phase first (rollback from the Snapshots tab) and is audited.
// ---------------------------------------------------------------------------------------

const Id = formatted('cfId');

function idParam(value: string, what: string): string {
  const parsed = Id.safeParse(value);
  if (!parsed.success) throw new ApiError(400, `Invalid ${what} id`);
  return parsed.data.toLowerCase();
}

export const wafRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/managed', async (c) => {
    const ctx = await zoneFromRequest(c);
    const { overview } = await readManagedWaf(ctx);
    return c.json({ zone: { cfZoneId: ctx.zone.cfZoneId, name: ctx.zone.name, plan: ctx.plan }, ...overview } satisfies ManagedOverviewResponse);
  })

  .get('/managed/rulesets/:rulesetId', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await readManagedRuleset(ctx, idParam(c.req.param('rulesetId'), 'ruleset')));
  })

  .put('/managed/deployments/:rulesetId', jsonBody(WafDeploymentSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await saveDeployment(ctx, actorFrom(c), idParam(c.req.param('rulesetId'), 'ruleset'), c.req.valid('json')));
  })

  .patch('/managed/deployments/:rulesetId', jsonBody(WafToggleSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await setDeploymentEnabled(ctx, actorFrom(c), idParam(c.req.param('rulesetId'), 'ruleset'), c.req.valid('json').enabled));
  })

  .delete('/managed/deployments/:rulesetId', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await removeDeployment(ctx, actorFrom(c), idParam(c.req.param('rulesetId'), 'ruleset')));
  })

  .post('/managed/exceptions', jsonBody(WafExceptionSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await createException(ctx, actorFrom(c), c.req.valid('json')), 201);
  })

  .patch('/managed/exceptions/:ruleId', jsonBody(WafExceptionPatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await updateException(ctx, actorFrom(c), idParam(c.req.param('ruleId'), 'rule'), c.req.valid('json')));
  })

  .delete('/managed/exceptions/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await deleteException(ctx, actorFrom(c), idParam(c.req.param('ruleId'), 'rule')));
  });
