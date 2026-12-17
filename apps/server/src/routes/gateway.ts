import {
  CreateGatewayListSchema, GatewayLocationSchema, GatewayRuleSchema, GatewaySettingsPatchSchema, PatchGatewayListItemsSchema, ReorderGatewayRulesSchema,
  ToggleGatewayRuleSchema, UpdateGatewayListSchema,
} from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  catalog, createList, createLocation, createRule, deleteList, deleteLocation, deleteRule, gatewayStatus, getList, getSettings, listLists,
  listLocations, listRules, patchListItems, patchSettings, reorderRules, toggleRule, updateList, updateLocation, updateRule,
} from '../services/gateway';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Zero Trust Gateway — `/api/accounts/:accountId/gateway`
//
//   GET                          GatewayStatus          { available: false, reason, message } without Zero Trust
//   GET    /rules                { rules }              every filter, precedence order
//   POST   /rules                { rule }
//   PUT    /rules/:id            { rule }               keeps identity, posture, schedule and other settings
//   PATCH  /rules/:id            { rule }               { enabled }
//   POST   /rules/reorder        { rules }              { filter, ids } — one filter's new order
//   DELETE /rules/:id
//   GET    /catalog              { categories, applications, applicationTypes }
//   GET    /lists                { lists }
//   POST   /lists                { list }
//   GET    /lists/:id            { list, items }
//   PUT    /lists/:id            { list }               name and description
//   PATCH  /lists/:id/items      { list, items }        { append, remove }
//   DELETE /lists/:id
//   GET    /locations            { locations }
//   POST   /locations            { location }
//   PUT    /locations/:id        { location }
//   DELETE /locations/:id
//   GET    /settings             { settings }
//   PATCH  /settings             { settings }
//
// Writes need `zone:manage` on the account, the capability for changes that reach every zone and person at once.
// Gateway sits in front of the whole organisation's traffic: one block rule, a broken list or TLS decryption turned
// off can cut everyone off from the internet or weaken every connection, a wider blast radius than the WAF rules
// `rulesets:write` covers. Operators therefore read Gateway; Admins and Owners change it.
// ---------------------------------------------------------------------------------------

const WRITE = 'zone:manage' as const;
const id = (value: string | undefined) => assertPathSegment('id', value);

export const gatewayRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await gatewayStatus(await accountFromRequest(c))))

  .get('/rules', async (c) => c.json({ rules: await listRules(await accountFromRequest(c)) }))

  .post('/rules', jsonBody(GatewayRuleSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ rule: await createRule(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  // Before `/rules/:id`, which would otherwise take "reorder" for an id.
  .post('/rules/reorder', jsonBody(ReorderGatewayRulesSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ rules: await reorderRules(ctx, actorFrom(c), c.req.valid('json')) });
  })

  .put('/rules/:id', jsonBody(GatewayRuleSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ rule: await updateRule(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json')) });
  })

  .patch('/rules/:id', jsonBody(ToggleGatewayRuleSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ rule: await toggleRule(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json').enabled) });
  })

  .delete('/rules/:id', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteRule(ctx, actorFrom(c), id(c.req.param('id')));
    return c.body(null, 204);
  })

  .get('/catalog', async (c) => c.json(await catalog(await accountFromRequest(c))))

  .get('/lists', async (c) => c.json({ lists: await listLists(await accountFromRequest(c)) }))

  .post('/lists', jsonBody(CreateGatewayListSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ list: await createList(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .get('/lists/:id', async (c) => c.json(await getList(await accountFromRequest(c), id(c.req.param('id')))))

  .put('/lists/:id', jsonBody(UpdateGatewayListSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ list: await updateList(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json')) });
  })

  .patch('/lists/:id/items', jsonBody(PatchGatewayListItemsSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await patchListItems(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json')));
  })

  .delete('/lists/:id', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteList(ctx, actorFrom(c), id(c.req.param('id')));
    return c.body(null, 204);
  })

  .get('/locations', async (c) => c.json({ locations: await listLocations(await accountFromRequest(c)) }))

  .post('/locations', jsonBody(GatewayLocationSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ location: await createLocation(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .put('/locations/:id', jsonBody(GatewayLocationSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ location: await updateLocation(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json')) });
  })

  .delete('/locations/:id', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteLocation(ctx, actorFrom(c), id(c.req.param('id')));
    return c.body(null, 204);
  })

  .get('/settings', async (c) => c.json({ settings: await getSettings(await accountFromRequest(c)) }))

  .patch('/settings', jsonBody(GatewaySettingsPatchSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ settings: await patchSettings(ctx, actorFrom(c), c.req.valid('json')) });
  });
