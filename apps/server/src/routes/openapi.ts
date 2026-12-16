import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/logger';
import { requireAuth, requireCapability } from '../auth/session';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { clientIp, jsonBody, queryParams, type AppEnv } from '../lib/http';
import { OPENAPI_CATEGORIES } from '../services/openapi-index';
import {
  curlFor,
  executePlan,
  getOpenApiMeta,
  getOperation,
  planExecution,
  searchOperations,
  syncOpenApiFromGithub,
} from '../services/openapi-engine';

const SearchQuery = z.object({
  q: z.string().trim().max(200).optional(),
  tag: z.string().trim().max(100).optional(),
  category: z.enum(OPENAPI_CATEGORIES).optional(),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'get', 'post', 'put', 'patch', 'delete']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

const ScalarRecord = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
const ExecuteSchema = z.object({
  operationId: z.string().trim().min(1).max(300),
  /** Path parameters; `zone_id` / `account_id` can also be passed as zoneId / accountId. */
  params: z
    .object({
      path: ScalarRecord.optional(),
      query: ScalarRecord.optional(),
    })
    .optional(),
  zoneId: z.string().trim().min(1).optional(),
  accountId: z.string().trim().min(1).optional(),
  credentialId: z.string().trim().min(1).optional(),
  body: z.unknown().optional(),
  reason: z.string().max(500).optional(),
});

/** `/api/openapi` — M5 100% API engine. */
export const openapiRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/meta', requireCapability('openapi:read'), (c) => c.json(getOpenApiMeta()))

  .get('/search', requireCapability('openapi:read'), queryParams(SearchQuery), (c) => {
    const q = c.req.valid('query');
    const res = searchOperations(q);
    return c.json({ query: q.q ?? null, tag: q.tag ?? null, method: q.method?.toUpperCase() ?? null, category: q.category ?? null, ...res });
  })

  .get('/operations/:operationId', requireCapability('openapi:read'), (c) => {
    const op = getOperation(c.req.param('operationId'));
    if (!op) throw new ApiError(404, 'Operation not found');
    return c.json({ operation: op });
  })

  .post('/sync', requireCapability('system:admin'), async (c) => {
    const principal = c.get('principal');
    try {
      const result = await syncOpenApiFromGithub();
      await recordAudit({
        actorUserId: principal.userId,
        action: 'openapi.sync',
        targetScope: 'global',
        summary: `OpenAPI index rebuilt: ${result.operationCount} operations${result.schemaCommitSha ? ` @ ${result.schemaCommitSha.slice(0, 12)}` : ''}`,
        status: 'ok',
        durationMs: result.durationMs,
        ip: clientIp(c),
      });
      return c.json({ ...result, meta: getOpenApiMeta() });
    } catch (err) {
      await recordAudit({
        actorUserId: principal.userId,
        action: 'openapi.sync',
        targetScope: 'global',
        summary: `OpenAPI sync failed: ${sanitizeUpstreamMessage(err)}`,
        status: 'error',
        ip: clientIp(c),
      });
      throw err;
    }
  })

  .post('/execute', jsonBody(ExecuteSchema), async (c) => {
    const principal = c.get('principal');
    const body = c.req.valid('json');
    const pathParams: Record<string, string> = {};
    for (const [k, v] of Object.entries(body.params?.path ?? {})) pathParams[k] = String(v);
    if (body.zoneId && !pathParams.zone_id) pathParams.zone_id = body.zoneId;
    if (body.accountId && !pathParams.account_id) pathParams.account_id = body.accountId;
    const input = {
      operationId: body.operationId,
      pathParams,
      query: body.params?.query,
      body: body.body,
      credentialId: body.credentialId,
    };

    let plan;
    try {
      plan = await planExecution(principal, input);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        await recordAudit({
          actorUserId: principal.userId,
          action: 'openapi.execute',
          targetScope: pathParams.zone_id ? `zone:${pathParams.zone_id}` : pathParams.account_id ? `account:${pathParams.account_id}` : 'global',
          summary: `Denied ${body.operationId}: ${err.message}`,
          status: 'denied',
          ip: clientIp(c),
        });
      }
      throw err;
    }

    // The audit id is fixed up front so a pre-write snapshot can reference it.
    const auditId = randomUUID();
    const result = await executePlan(plan, input, { auditId, actorUserId: principal.userId });
    await recordAudit({
      id: auditId,
      actorUserId: principal.userId,
      action: 'openapi.execute',
      targetScope: plan.targetScope,
      summary: `${plan.op.method} ${plan.path} (${plan.op.operationId}, ${plan.op.riskLevel})${body.reason ? ` — ${body.reason}` : ''}${
        result.ok ? '' : `: ${result.errors.map((e) => `${e.code} ${e.message}`).join('; ')}`
      }${result.snapshotId ? ` [snapshot ${result.snapshotId}]` : ''}`.slice(0, 1000),
      status: result.ok ? 'ok' : 'error',
      cfStatusCode: result.status || null,
      durationMs: result.durationMs,
      ip: clientIp(c),
    });
    return c.json({
      operation: { operationId: plan.op.operationId, method: plan.op.method, path: plan.op.path, riskLevel: plan.op.riskLevel },
      request: { method: plan.op.method, path: plan.path, query: input.query ?? null },
      curl: curlFor(plan, input.query, plan.op.method === 'GET' ? undefined : input.body),
      ...result,
    });
  });
