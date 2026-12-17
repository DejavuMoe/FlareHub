import {
  AI_GATEWAY_BODY_PARTS, AiGatewayLogQuerySchema, AiModelQuerySchema, AiModelSchemaQuerySchema, CreateAiGatewaySchema, CreateWorkflowInstanceSchema,
  UpdateAiGatewaySchema, WorkflowInstanceActionSchema, WorkflowInstanceQuerySchema, type AiGatewayBodyPart,
} from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import {
  createGateway, deleteGateway, gatewayUrl, getGateway, getLog, listGateways, listLogs, logBody, updateGateway,
} from '../services/ai-gateway';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import { catalog, modelSchema } from '../services/workers-ai';
import { changeInstance, createInstance, deleteWorkflow, getInstance, getWorkflow, listInstances, listVersions, listWorkflows } from '../services/workflows';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Developer AI products of an account — mounted at `/api/accounts/:accountId`
//
// Workflows                                     /workflows
//   GET                                          { available, workflows }      refusal → available: false
//   GET    /:name                                { workflow }
//   DELETE /:name                                                               typed confirm in the UI
//   GET    /:name/versions                       { versions }
//   GET    /:name/instances?status&cursor        { instances, cursor, totalCount }
//   POST   /:name/instances                      { instance }                  { instanceId?, params? (JSON text), locationHint? }
//   GET    /:name/instances/:id                  { instance }                  params, output, error, steps
//   PATCH  /:name/instances/:id/status           { status, timestamp }         pause | resume | terminate | restart
//
// Workers AI catalogue (read-only)              /workers-ai
//   GET    ?search&task&author&includeDeprecated { available, models, tasks, authors, finetunes }
//   GET    /schema?model                         { input, output }
//
// AI Gateway                                    /ai-gateway
//   GET                                          { available, gateways }
//   POST   /gateways                             { gateway }
//   GET    /gateways/:id                         { gateway }
//   PUT    /gateways/:id                         { gateway }
//   DELETE /gateways/:id
//   GET    /gateways/:id/url/:provider           { url }
//   GET    /gateways/:id/logs?page&provider&model&success&cached&since&until&search   { logs, page, perPage, totalCount }
//   GET    /gateways/:id/logs/:logId             { log }                       metadata only, no body previews
//   POST   /gateways/:id/logs/:logId/:part       { part, body, truncated }     request | response body, audited
//
// All three are Developer Platform products beside Workers, Pages, KV, D1 and R2, so changes need `platform:write`
// on the account, the same as deploying a Worker. Reading needs `asset:read` on the account. A log's stored bodies
// (prompts and completions, possibly personal data) are read with `platform:write` too, POST and `no-store` because
// each read is recorded in the audit log (who, which log, which part; never the content).
// ---------------------------------------------------------------------------------------

const WRITE = 'platform:write' as const;
const NO_STORE = { 'Cache-Control': 'no-store' };
const param = (name: string, value: string | undefined) => assertPathSegment(name, value);

const workflowRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await listWorkflows(await accountFromRequest(c))))

  .get('/:name', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ workflow: await getWorkflow(ctx, param('name', c.req.param('name'))) });
  })

  .delete('/:name', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteWorkflow(ctx, actorFrom(c), param('name', c.req.param('name')));
    return c.body(null, 204);
  })

  .get('/:name/versions', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ versions: await listVersions(ctx, param('name', c.req.param('name'))) });
  })

  .get('/:name/instances', queryParams(WorkflowInstanceQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listInstances(ctx, param('name', c.req.param('name')), c.req.valid('query')));
  })

  .post('/:name/instances', jsonBody(CreateWorkflowInstanceSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ instance: await createInstance(ctx, actorFrom(c), param('name', c.req.param('name')), c.req.valid('json')) }, 201);
  })

  .get('/:name/instances/:id', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ instance: await getInstance(ctx, param('name', c.req.param('name')), param('id', c.req.param('id'))) });
  })

  .patch('/:name/instances/:id/status', jsonBody(WorkflowInstanceActionSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await changeInstance(ctx, actorFrom(c), param('name', c.req.param('name')), param('id', c.req.param('id')), c.req.valid('json')));
  });

const workersAiRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', queryParams(AiModelQuerySchema), async (c) => c.json(await catalog(await accountFromRequest(c), c.req.valid('query'))))

  .get('/schema', queryParams(AiModelSchemaQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await modelSchema(ctx, c.req.valid('query').model));
  });

const aiGatewayRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await listGateways(await accountFromRequest(c))))

  .post('/gateways', jsonBody(CreateAiGatewaySchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ gateway: await createGateway(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .get('/gateways/:id', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ gateway: await getGateway(ctx, param('id', c.req.param('id'))) });
  })

  .put('/gateways/:id', jsonBody(UpdateAiGatewaySchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ gateway: await updateGateway(ctx, actorFrom(c), param('id', c.req.param('id')), c.req.valid('json')) });
  })

  .delete('/gateways/:id', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteGateway(ctx, actorFrom(c), param('id', c.req.param('id')));
    return c.body(null, 204);
  })

  .get('/gateways/:id/url/:provider', async (c) => {
    const ctx = await accountFromRequest(c);
    const provider = param('provider', c.req.param('provider'));
    if (!/^[a-z0-9-]{1,64}$/.test(provider)) throw new ApiError(400, 'Invalid provider');
    return c.json({ url: await gatewayUrl(ctx, param('id', c.req.param('id')), provider) });
  })

  .get('/gateways/:id/logs', queryParams(AiGatewayLogQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listLogs(ctx, param('id', c.req.param('id')), c.req.valid('query')));
  })

  .get('/gateways/:id/logs/:logId', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ log: await getLog(ctx, param('id', c.req.param('id')), param('logId', c.req.param('logId'))) });
  })

  .post('/gateways/:id/logs/:logId/:part', async (c) => {
    const part = c.req.param('part');
    if (!(AI_GATEWAY_BODY_PARTS as readonly string[]).includes(part)) throw new ApiError(404, 'Not found');
    const ctx = await accountFromRequest(c, WRITE);
    const body = await logBody(ctx, actorFrom(c), param('id', c.req.param('id')), param('logId', c.req.param('logId')), part as AiGatewayBodyPart);
    return c.json(body, 200, NO_STORE);
  });

export const aiProductRoutes = new Hono<AppEnv>()
  .route('/workflows', workflowRoutes)
  .route('/workers-ai', workersAiRoutes)
  .route('/ai-gateway', aiGatewayRoutes);
