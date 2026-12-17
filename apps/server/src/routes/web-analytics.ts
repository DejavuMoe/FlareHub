import { CreateRumSiteSchema, RumRuleSchema, UpdateRumSiteSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  createRule, createSite, deleteRule, deleteSite, getSite, updateRule, updateSite, webAnalyticsOverview,
} from '../services/web-analytics';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Web Analytics sites — `/api/accounts/:accountId/web-analytics`
//
//   GET                                    { sites, zones }  zones carry the site measuring each
//   POST   /sites                          { kind: 'zone', zoneTag } | { kind: 'host', host }
//   GET    /sites/:siteTag
//   PATCH  /sites/:siteTag                 { enabled?, lite?, autoInstall? }
//   DELETE /sites/:siteTag
//   POST   /sites/:siteTag/rules           { host, paths, inclusive, isPaused }
//   PUT    /sites/:siteTag/rules/:ruleId
//   DELETE /sites/:siteTag/rules/:ruleId
//
// Writes need `tweaks:write` on the account, like the zone analytics settings (archive, speed tests); every write is
// audited.
// ---------------------------------------------------------------------------------------

const WRITE = 'tweaks:write' as const;
const tag = (value: string | undefined) => assertPathSegment('siteTag', value);

export const webAnalyticsRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await webAnalyticsOverview(await accountFromRequest(c))))

  .post('/sites', jsonBody(CreateRumSiteSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ site: await createSite(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .get('/sites/:siteTag', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ site: await getSite(ctx, tag(c.req.param('siteTag'))) });
  })

  .patch('/sites/:siteTag', jsonBody(UpdateRumSiteSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ site: await updateSite(ctx, actorFrom(c), tag(c.req.param('siteTag')), c.req.valid('json')) });
  })

  .delete('/sites/:siteTag', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteSite(ctx, actorFrom(c), tag(c.req.param('siteTag')));
    return c.body(null, 204);
  })

  .post('/sites/:siteTag/rules', jsonBody(RumRuleSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ rule: await createRule(ctx, actorFrom(c), tag(c.req.param('siteTag')), c.req.valid('json')) }, 201);
  })

  .put('/sites/:siteTag/rules/:ruleId', jsonBody(RumRuleSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const ruleId = assertPathSegment('ruleId', c.req.param('ruleId'));
    return c.json({ rule: await updateRule(ctx, actorFrom(c), tag(c.req.param('siteTag')), ruleId, c.req.valid('json')) });
  })

  .delete('/sites/:siteTag/rules/:ruleId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteRule(ctx, actorFrom(c), tag(c.req.param('siteTag')), assertPathSegment('ruleId', c.req.param('ruleId')));
    return c.body(null, 204);
  });
