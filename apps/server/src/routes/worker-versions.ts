import { CreateWorkerDeploymentSchema, WorkerAnalyticsQuerySchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import { createDeployment, getVersion, getWorkerAnalytics } from '../services/worker-versions';
import { actorFrom } from '../services/zone-context';
import { COMPUTE_WRITE_CAPABILITY } from './compute';

// ---------------------------------------------------------------------------------------
// Worker versions, gradual deployments and analytics — `/api/accounts/:accountId/worker-versions/:scriptName`
//
//   GET    /versions/:versionId   { version }      bindings (secrets as name + type), compatibility, handlers
//   POST   /deployments           { deployment }   { versions: [{ versionId, percentage }], message?, intent? }
//   GET    /analytics?range=      WorkerAnalytics  24h | 7d | 30d, per version when traffic is split
//
// A deployment changes what serves a Worker's traffic exactly like uploading code does, so it needs the same
// `platform:write` as every other Workers write. Reading versions and analytics needs only read access.
// ---------------------------------------------------------------------------------------

const scriptName = (value: string | undefined) => assertPathSegment('scriptName', value);

export const workerVersionRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/versions/:versionId', async (c) => {
    const ctx = await accountFromRequest(c);
    const version = await getVersion(ctx, scriptName(c.req.param('scriptName')), assertPathSegment('versionId', c.req.param('versionId')));
    return c.json({ version });
  })

  .post('/deployments', jsonBody(CreateWorkerDeploymentSchema), async (c) => {
    const ctx = await accountFromRequest(c, COMPUTE_WRITE_CAPABILITY);
    return c.json(await createDeployment(ctx, actorFrom(c), scriptName(c.req.param('scriptName')), c.req.valid('json')), 201);
  })

  .get('/analytics', queryParams(WorkerAnalyticsQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getWorkerAnalytics(ctx, scriptName(c.req.param('scriptName')), c.req.valid('query').range));
  });
