import { Hono } from 'hono';
import { z } from 'zod';
import { recordAudit } from '../audit/logger';
import { requireAuth } from '../auth/session';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import {
  accountFromRequest,
  assertReadOnlySql,
  auditedWrite,
  deleteKvValue,
  getWorkerSettings,
  KV_WRITE_LIMIT_BYTES,
  listD1Databases,
  listD1Tables,
  listKvKeys,
  listKvNamespaces,
  listPagesDeployments,
  listPagesProjects,
  listR2Buckets,
  listR2CustomDomains,
  listWorkerRoutes,
  listWorkers,
  queryD1ReadOnly,
  readKvValue,
  writeKvValue,
} from '../services/dev-platform';
import { actorFrom, zoneFromRequest } from '../services/zone-context';

/** Capability required to write KV values (raw data writes into account storage). */
export const KV_WRITE_CAPABILITY = 'openapi:execute_write' as const;

const PageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(25),
});

const KvKeysQuerySchema = z.object({
  prefix: z.string().max(512).optional(),
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().min(10).max(1000).default(100),
});

const KvPutSchema = z.object({
  value: z
    .string()
    .refine((v) => Buffer.byteLength(v, 'utf8') <= KV_WRITE_LIMIT_BYTES, `Value must be at most ${KV_WRITE_LIMIT_BYTES} bytes`),
  /** Seconds until expiry; Cloudflare requires at least 60. */
  expirationTtl: z.number().int().min(60).max(10 * 365 * 86400).optional(),
  metadata: z
    .record(z.unknown())
    .refine((m) => JSON.stringify(m).length <= 1024, 'Metadata must serialize to at most 1024 bytes')
    .optional(),
});

const D1QuerySchema = z.object({
  sql: z.string().min(1).max(10_000),
  params: z.array(z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()])).max(100).optional(),
});

const R2QuerySchema = z.object({
  cursor: z.string().max(2048).optional(),
  nameContains: z.string().max(64).optional(),
  perPage: z.coerce.number().int().min(1).max(1000).default(100),
});

/** Account-level Developer Platform routes, mounted at `/api/accounts/:accountId`. */
export const devPlatformAccountRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  // ---------------------------------------------------------------- Workers
  .get('/workers', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listWorkers(ctx));
  })
  .get('/workers/:scriptName/settings', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getWorkerSettings(ctx, c.req.param('scriptName')));
  })

  // ---------------------------------------------------------------- Pages
  .get('/pages', queryParams(PageQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    const { page, perPage } = c.req.valid('query');
    return c.json(await listPagesProjects(ctx, page, perPage));
  })
  .get('/pages/:projectName/deployments', queryParams(PageQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    const { page, perPage } = c.req.valid('query');
    return c.json(await listPagesDeployments(ctx, c.req.param('projectName'), page, perPage));
  })

  // ---------------------------------------------------------------- KV
  .get('/kv', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listKvNamespaces(ctx));
  })
  .get('/kv/:namespaceId/keys', queryParams(KvKeysQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listKvKeys(ctx, c.req.param('namespaceId'), c.req.valid('query')));
  })
  .get('/kv/:namespaceId/values/:key', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await readKvValue(ctx, c.req.param('namespaceId'), c.req.param('key')));
  })
  .put('/kv/:namespaceId/values/:key', jsonBody(KvPutSchema), async (c) => {
    const ctx = await accountFromRequest(c, KV_WRITE_CAPABILITY);
    const namespaceId = c.req.param('namespaceId');
    const key = c.req.param('key');
    const body = c.req.valid('json');
    const result = await auditedWrite(
      {
        actor: actorFrom(c),
        action: 'kv.put',
        targetScope: `account:${ctx.cfAccountId}`,
        summary: `KV ${namespaceId}: put '${key.slice(0, 200)}' (${Buffer.byteLength(body.value, 'utf8')} bytes${
          body.expirationTtl ? `, ttl ${body.expirationTtl}s` : ''
        })`,
        secret: ctx.auth.secret,
      },
      () => writeKvValue(ctx, namespaceId, key, body)
    );
    return c.json(result);
  })
  .delete('/kv/:namespaceId/values/:key', async (c) => {
    const ctx = await accountFromRequest(c, KV_WRITE_CAPABILITY);
    const namespaceId = c.req.param('namespaceId');
    const key = c.req.param('key');
    const result = await auditedWrite(
      {
        actor: actorFrom(c),
        action: 'kv.delete',
        targetScope: `account:${ctx.cfAccountId}`,
        summary: `KV ${namespaceId}: delete '${key.slice(0, 200)}'`,
        secret: ctx.auth.secret,
      },
      () => deleteKvValue(ctx, namespaceId, key)
    );
    return c.json(result);
  })

  // ---------------------------------------------------------------- D1
  .get('/d1', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listD1Databases(ctx));
  })
  .get('/d1/:databaseId/tables', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listD1Tables(ctx, c.req.param('databaseId')));
  })
  .post('/d1/:databaseId/query', jsonBody(D1QuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    const databaseId = c.req.param('databaseId');
    const { sql, params } = c.req.valid('json');
    const actor = actorFrom(c);
    const summary = `D1 ${databaseId}: ${sql.replace(/\s+/g, ' ').trim().slice(0, 500)}`;
    // Rejected statements answer 400, are audited as denied and never reach Cloudflare.
    try {
      assertReadOnlySql(sql);
    } catch (err) {
      await recordAudit({
        actorUserId: actor.userId,
        action: 'd1.query',
        targetScope: `account:${ctx.cfAccountId}`,
        summary: `${summary} — rejected: ${err instanceof Error ? err.message : String(err)}`,
        status: 'denied',
        ip: actor.ip ?? null,
      });
      throw err;
    }
    const result = await auditedWrite(
      { actor, action: 'd1.query', targetScope: `account:${ctx.cfAccountId}`, summary, secret: ctx.auth.secret },
      () => queryD1ReadOnly(ctx, databaseId, sql, params ?? [])
    );
    return c.json(result);
  })

  // ---------------------------------------------------------------- R2
  .get('/r2', queryParams(R2QuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listR2Buckets(ctx, c.req.valid('query')));
  })
  .get('/r2/:bucketName/domains', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listR2CustomDomains(ctx, c.req.param('bucketName')));
  });

/** Zone-level Workers routes, mounted at `/api/zones/:zoneId/workers`. */
export const zoneWorkerRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get('/routes', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await listWorkerRoutes(ctx.auth, ctx.zone.cfZoneId));
  });
