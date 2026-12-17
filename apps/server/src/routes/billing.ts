import { ChangeZonePlanSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { availablePlans, billableUsage, billingOverview, changeZonePlan } from '../services/billing';
import { accountFromRequest } from '../services/dev-platform';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Subscriptions & usage — `/api/accounts/:accountId/billing` (read-only)
//
//   GET          { billingReadable, subscriptions, zones, totals }
//   GET /usage   { usage }      billable usage of the current billing period
//
// A zone's plan — `/api/zones/:zoneId/plan`
//
//   GET          { plans }      plans the zone can move to, the current one marked
//   PUT          { zone, subscription }   { planId, confirm: <zone name> }
//
// Reading needs `asset:read` on the account: what an account pays for is no secret to someone who may see all of
// its zones and resources, and every number shown is read-only. A zone-scoped role does not reach the account page.
// The plans a zone can move to are Cloudflare's public list prices, so they need only `asset:read` on the zone.
// Changing a plan bills the account and, going down, turns off what the lower plan lacks: it needs `zone:manage`,
// the capability that adds, pauses and deletes zones, and the zone name typed back.
// ---------------------------------------------------------------------------------------

export const billingRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/', async (c) => c.json(await billingOverview(await accountFromRequest(c))))
  .get('/usage', async (c) => c.json({ usage: await billableUsage(await accountFromRequest(c)) }));

export const zonePlanRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/', async (c) => c.json({ plans: await availablePlans(await zoneFromRequest(c)) }))
  .put('/', jsonBody(ChangeZonePlanSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'zone:manage');
    return c.json(await changeZonePlan(ctx, actorFrom(c), c.req.valid('json')));
  });
