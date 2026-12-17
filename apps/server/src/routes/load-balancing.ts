import { HealthCheckSchema, HealthCheckSuspendSchema, LbEnabledSchema, LbMonitorSchema, LbPoolSchema, LoadBalancerSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  createHealthCheck, deleteHealthCheck, deletePreview, getPreview, listHealthChecks, setSuspended, startPreview, updateHealthCheck,
} from '../services/health-checks';
import {
  accountOverview, createLoadBalancer, createMonitor, createPool, deleteLoadBalancer, deleteMonitor, deletePool, poolHealth, previewMonitor, previewResult,
  setLoadBalancerEnabled, setPoolEnabled, updateLoadBalancer, updateMonitor, updatePool, zoneHealthEvents, zoneOverview,
} from '../services/load-balancing';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Load Balancing and Health Checks
//
// Zone — `/api/zones/:zoneId/load-balancing`
//   GET                              { available, accountId, loadBalancers, pools }   pools = those the LBs use, with health
//   GET    /events                   { available, events }                           health changes of those pools, 7 days
//   POST   /load-balancers           { loadBalancer }
//   PUT    /load-balancers/:id       { loadBalancer }        the form's fields; the rest stays as it is
//   PATCH  /load-balancers/:id       { loadBalancer }        { enabled }
//   DELETE /load-balancers/:id
//
// Account — `/api/accounts/:accountId/load-balancing`
//   GET                              { available, pools (with health), monitors }
//   POST   /pools                    { pool }
//   PUT    /pools/:id                { pool }
//   PATCH  /pools/:id                { pool }                { enabled }
//   DELETE /pools/:id                                        Cloudflare refuses while a load balancer uses it
//   GET    /pools/:id/health         { health }
//   POST   /monitors                 { monitor }
//   PUT    /monitors/:id             { monitor }
//   DELETE /monitors/:id                                     Cloudflare refuses while a pool uses it
//   POST   /monitors/:id/preview     { previewId, pools }    the form's settings, tried without saving
//   GET    /previews/:previewId      { done, pools }
//
// Zone — `/api/zones/:zoneId/health-checks`
//   GET                              { available, checks }
//   POST   /                         { check }
//   PUT    /:id                      { check }
//   PATCH  /:id                      { check }               { suspended }
//   DELETE /:id
//   POST   /preview                  { check }               a one-off run of the form's settings
//   GET    /preview/:id              { check }
//   DELETE /preview/:id
//
// A load balancer is a DNS hostname of the zone: creating one publishes the name (replacing a record of that name)
// and it decides which addresses the name answers with, so zone writes need `dns:write`, as DNS records do.
// Standalone health checks watch the same origins those records point at and change nothing about traffic;
// they need `dns:write` too, so one capability covers the whole Traffic tab for an operator who runs the zone's
// DNS. `zone:manage` would add zone lifecycle rights (deleting the zone, changing its plan) for this.
//
// Pools and monitors belong to the account and serve load balancers on all its zones, so they need
// `platform:write` on the account, like the account's other shared infrastructure (Workers, Tunnels, Queues); a
// zone-scoped binding never grants them. A zone reader still sees the pools its load balancers use, with their
// health, through the zone overview. Previews make Cloudflare send real probes, so they need the write
// capability as well, but keep nothing and are not audited.
// ---------------------------------------------------------------------------------------

const ZONE_WRITE = 'dns:write' as const;
const ACCOUNT_WRITE = 'platform:write' as const;
const id = (value: string | undefined) => assertPathSegment('id', value);

export const zoneLoadBalancingRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await zoneOverview(await zoneFromRequest(c))))

  .get('/events', async (c) => c.json(await zoneHealthEvents(await zoneFromRequest(c))))

  .post('/load-balancers', jsonBody(LoadBalancerSchema), async (c) => {
    const ctx = await zoneFromRequest(c, ZONE_WRITE);
    return c.json({ loadBalancer: await createLoadBalancer(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .put('/load-balancers/:id', jsonBody(LoadBalancerSchema), async (c) => {
    const ctx = await zoneFromRequest(c, ZONE_WRITE);
    return c.json({ loadBalancer: await updateLoadBalancer(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json')) });
  })

  .patch('/load-balancers/:id', jsonBody(LbEnabledSchema), async (c) => {
    const ctx = await zoneFromRequest(c, ZONE_WRITE);
    return c.json({ loadBalancer: await setLoadBalancerEnabled(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json').enabled) });
  })

  .delete('/load-balancers/:id', async (c) => {
    const ctx = await zoneFromRequest(c, ZONE_WRITE);
    await deleteLoadBalancer(ctx, actorFrom(c), id(c.req.param('id')));
    return c.body(null, 204);
  });

export const accountLoadBalancingRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await accountOverview(await accountFromRequest(c))))

  .post('/pools', jsonBody(LbPoolSchema), async (c) => {
    const ctx = await accountFromRequest(c, ACCOUNT_WRITE);
    return c.json({ pool: await createPool(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .put('/pools/:id', jsonBody(LbPoolSchema), async (c) => {
    const ctx = await accountFromRequest(c, ACCOUNT_WRITE);
    return c.json({ pool: await updatePool(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json')) });
  })

  .patch('/pools/:id', jsonBody(LbEnabledSchema), async (c) => {
    const ctx = await accountFromRequest(c, ACCOUNT_WRITE);
    return c.json({ pool: await setPoolEnabled(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json').enabled) });
  })

  .delete('/pools/:id', async (c) => {
    const ctx = await accountFromRequest(c, ACCOUNT_WRITE);
    await deletePool(ctx, actorFrom(c), id(c.req.param('id')));
    return c.body(null, 204);
  })

  .get('/pools/:id/health', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ health: await poolHealth(ctx, id(c.req.param('id'))) });
  })

  .post('/monitors', jsonBody(LbMonitorSchema), async (c) => {
    const ctx = await accountFromRequest(c, ACCOUNT_WRITE);
    return c.json({ monitor: await createMonitor(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .put('/monitors/:id', jsonBody(LbMonitorSchema), async (c) => {
    const ctx = await accountFromRequest(c, ACCOUNT_WRITE);
    return c.json({ monitor: await updateMonitor(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json')) });
  })

  .delete('/monitors/:id', async (c) => {
    const ctx = await accountFromRequest(c, ACCOUNT_WRITE);
    await deleteMonitor(ctx, actorFrom(c), id(c.req.param('id')));
    return c.body(null, 204);
  })

  .post('/monitors/:id/preview', jsonBody(LbMonitorSchema), async (c) => {
    const ctx = await accountFromRequest(c, ACCOUNT_WRITE);
    return c.json(await previewMonitor(ctx, id(c.req.param('id')), c.req.valid('json')));
  })

  .get('/previews/:previewId', async (c) => {
    const ctx = await accountFromRequest(c, ACCOUNT_WRITE);
    return c.json(await previewResult(ctx, assertPathSegment('previewId', c.req.param('previewId'))));
  });

export const healthCheckRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await listHealthChecks(await zoneFromRequest(c))))

  .post('/', jsonBody(HealthCheckSchema), async (c) => {
    const ctx = await zoneFromRequest(c, ZONE_WRITE);
    return c.json({ check: await createHealthCheck(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .post('/preview', jsonBody(HealthCheckSchema), async (c) => {
    const ctx = await zoneFromRequest(c, ZONE_WRITE);
    return c.json({ check: await startPreview(ctx, c.req.valid('json')) }, 201);
  })

  .get('/preview/:id', async (c) => {
    const ctx = await zoneFromRequest(c, ZONE_WRITE);
    return c.json({ check: await getPreview(ctx, id(c.req.param('id'))) });
  })

  .delete('/preview/:id', async (c) => {
    const ctx = await zoneFromRequest(c, ZONE_WRITE);
    await deletePreview(ctx, id(c.req.param('id')));
    return c.body(null, 204);
  })

  .put('/:id', jsonBody(HealthCheckSchema), async (c) => {
    const ctx = await zoneFromRequest(c, ZONE_WRITE);
    return c.json({ check: await updateHealthCheck(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json')) });
  })

  .patch('/:id', jsonBody(HealthCheckSuspendSchema), async (c) => {
    const ctx = await zoneFromRequest(c, ZONE_WRITE);
    return c.json({ check: await setSuspended(ctx, actorFrom(c), id(c.req.param('id')), c.req.valid('json').suspended) });
  })

  .delete('/:id', async (c) => {
    const ctx = await zoneFromRequest(c, ZONE_WRITE);
    await deleteHealthCheck(ctx, actorFrom(c), id(c.req.param('id')));
    return c.body(null, 204);
  });
