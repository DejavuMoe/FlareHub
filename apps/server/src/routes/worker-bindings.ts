import { DO_OBJECTS_MAX_LIMIT, DO_OBJECTS_MIN_LIMIT, DO_OBJECTS_PAGE_SIZE, WorkerBindingInputSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import { bindingResources, deleteWorkerBinding, listDurableObjectNamespaces, listDurableObjects, upsertWorkerBinding } from '../services/worker-bindings';
import { actorFrom } from '../services/zone-context';
import { COMPUTE_WRITE_CAPABILITY } from './compute';

// ---------------------------------------------------------------------------------------
// Worker bindings and Durable Objects — mounted at `/api/accounts/:accountId`
//
//   GET    /workers-binding-resources                 every resource a binding can point at (pickers)
//   PUT    /workers/:scriptName/bindings              add (no previousName) or change one binding → Worker settings
//   DELETE /workers/:scriptName/bindings/:name        remove one binding → Worker settings
//   GET    /durable-objects/namespaces?page=          { namespaces, page, hasMore, totalCount }
//   GET    /durable-objects/namespaces/:id/objects?cursor=&limit=   { objects, cursor }
//
// Bindings are part of a Worker's settings, so changing them needs `platform:write` on the account, like every other
// Workers write. Each change creates and deploys a new Worker version. A secret binding's value is write-only: it is
// forwarded once, never returned (responses are `no-store`) and never audited. Durable Objects are read-only here.
// ---------------------------------------------------------------------------------------

const NO_STORE = { 'Cache-Control': 'no-store' };
const PageQuery = z.object({ page: z.coerce.number().int().min(1).max(10_000).default(1) });
const ObjectsQuery = z.object({
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().min(DO_OBJECTS_MIN_LIMIT).max(DO_OBJECTS_MAX_LIMIT).default(DO_OBJECTS_PAGE_SIZE),
});

export const workerBindingRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/workers-binding-resources', async (c) => c.json(await bindingResources(await accountFromRequest(c))))

  .put('/workers/:scriptName/bindings', jsonBody(WorkerBindingInputSchema), async (c) => {
    const name = assertPathSegment('scriptName', c.req.param('scriptName'));
    const ctx = await accountFromRequest(c, COMPUTE_WRITE_CAPABILITY);
    return c.json(await upsertWorkerBinding(ctx, actorFrom(c), name, c.req.valid('json')), 200, NO_STORE);
  })

  .delete('/workers/:scriptName/bindings/:bindingName', async (c) => {
    const name = assertPathSegment('scriptName', c.req.param('scriptName'));
    const binding = assertPathSegment('bindingName', c.req.param('bindingName'));
    const ctx = await accountFromRequest(c, COMPUTE_WRITE_CAPABILITY);
    return c.json(await deleteWorkerBinding(ctx, actorFrom(c), name, binding), 200, NO_STORE);
  })

  .get('/durable-objects/namespaces', queryParams(PageQuery), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listDurableObjectNamespaces(ctx, c.req.valid('query').page));
  })

  .get('/durable-objects/namespaces/:namespaceId/objects', queryParams(ObjectsQuery), async (c) => {
    const ctx = await accountFromRequest(c);
    const { cursor, limit } = c.req.valid('query');
    return c.json(await listDurableObjects(ctx, assertPathSegment('namespaceId', c.req.param('namespaceId')), cursor, limit));
  });
