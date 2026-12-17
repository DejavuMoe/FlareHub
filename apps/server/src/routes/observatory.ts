import { SpeedPageQuerySchema, SpeedTestSchema, type SpeedOverview } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { createSchedule, deleteSchedule, deleteTests, listTests, speedOverview, startTest } from '../services/observatory';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Observatory speed tests — `/api/zones/:zoneId/speed`
//
//   GET                         quotas, regions and the tested pages with their latest test
//   GET    /tests?url&region    a page's test history, newest first
//   POST   /tests               { url, region }  start a test (the page must belong to the zone)
//   DELETE /tests?url&region    delete a page's test history
//   POST   /schedule            { url, region }  test the page on a schedule
//   DELETE /schedule?url&region stop the schedule
//
// Writes need `tweaks:write`, like the analytics archive; every write is audited.
// ---------------------------------------------------------------------------------------

export const observatoryRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json({ zone: { name: ctx.zone.name, plan: ctx.plan }, ...(await speedOverview(ctx)) } satisfies SpeedOverview);
  })

  .get('/tests', queryParams(SpeedPageQuerySchema), async (c) => {
    const ctx = await zoneFromRequest(c);
    const { url, region } = c.req.valid('query');
    return c.json({ tests: await listTests(ctx, url, region) });
  })

  .post('/tests', jsonBody(SpeedTestSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    const { url, region } = c.req.valid('json');
    return c.json({ test: await startTest(ctx, actorFrom(c), url, region) }, 201);
  })

  .delete('/tests', queryParams(SpeedPageQuerySchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    const { url, region } = c.req.valid('query');
    return c.json({ deleted: await deleteTests(ctx, actorFrom(c), url, region) });
  })

  .post('/schedule', jsonBody(SpeedTestSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    const { url, region } = c.req.valid('json');
    return c.json(await createSchedule(ctx, actorFrom(c), url, region), 201);
  })

  .delete('/schedule', queryParams(SpeedPageQuerySchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'tweaks:write');
    const { url, region } = c.req.valid('query');
    await deleteSchedule(ctx, actorFrom(c), url, region);
    return c.body(null, 204);
  });
