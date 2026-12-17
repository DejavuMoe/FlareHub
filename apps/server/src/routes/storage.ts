import { Hono, type Context } from 'hono';
import {
  D1BookmarkQuerySchema, D1CreateSchema, D1ExecuteSchema, D1QuerySchema, D1RestoreSchema, D1UpdateSchema, fieldIssues, KvBulkDeleteSchema,
  KvNamespaceCreateSchema, KvNamespaceRenameSchema, KvPutSchema, R2BucketCreateSchema, R2BucketUpdateSchema, R2CorsSchema, R2DeleteObjectsSchema,
  R2DomainAddSchema, R2DomainUpdateSchema, R2JurisdictionSchema, R2LifecycleSchema, R2LockSchema, R2ManagedDomainSchema, R2NotificationDeleteSchema,
  R2NotificationRuleSchema, R2UploadSchema,
} from '@flarehub/shared';
import { z } from 'zod';
import { recordAudit } from '../audit/logger';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, auditedWrite, type AccountContext } from '../services/dev-platform';
import {
  addR2CustomDomain,
  addR2NotificationRule,
  assertReadOnlySql,
  attachmentHeaders,
  browseD1Rows,
  bulkDeleteKvKeys,
  countD1Rows,
  createD1Database,
  createKvNamespace,
  createR2Bucket,
  D1_BROWSE_MAX_LIMIT,
  deleteD1Database,
  deleteKvNamespace,
  deleteKvValue,
  deleteR2Bucket,
  deleteR2NotificationRules,
  deleteR2Object,
  deleteR2Objects,
  describeD1Table,
  executeD1,
  getD1Bookmark,
  getD1Database,
  getR2Bucket,
  getR2Cors,
  getR2Lifecycle,
  getR2Lock,
  getR2ManagedDomain,
  getR2Notifications,
  listD1Databases,
  listD1Tables,
  listKvKeys,
  listKvNamespaces,
  listQueues,
  listR2Buckets,
  listR2CustomDomains,
  listR2Objects,
  openKvValue,
  openR2Object,
  putR2Object,
  queryD1ReadOnly,
  R2_UPLOAD_LIMIT_BYTES,
  readKvValue,
  removeR2CustomDomain,
  renameKvNamespace,
  restoreD1,
  setR2Cors,
  setR2Lifecycle,
  setR2Lock,
  setR2ManagedDomain,
  updateD1Database,
  updateR2BucketStorageClass,
  updateR2CustomDomain,
  writeKvValue,
  type R2Jurisdiction,
} from '../services/storage';
import { actorFrom } from '../services/zone-context';

/** Capability required for every KV / D1 / R2 write (raw data writes into account storage). */
export const KV_WRITE_CAPABILITY = 'platform:write' as const;
export const STORAGE_WRITE_CAPABILITY = 'platform:write' as const;

const clip = (value: string, max = 200) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** Runs a storage write with one audit entry scoped to the account. */
function audited<T>(c: Context<AppEnv>, ctx: AccountContext, action: string, summary: string, fn: () => Promise<T>) {
  return auditedWrite(
    { actor: actorFrom(c), action, targetScope: `account:${ctx.cfAccountId}`, summary, secret: ctx.auth.secret },
    fn
  );
}

// ---------------------------------------------------------------- KV schemas

const KvKeysQuerySchema = z.object({
  prefix: z.string().max(512).optional(),
  cursor: z.string().max(2048).optional(),
  limit: z.coerce.number().int().min(10).max(1000).default(100),
});

// ---------------------------------------------------------------- D1 schemas

const D1RowsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(D1_BROWSE_MAX_LIMIT).default(50),
  offset: z.coerce.number().int().min(0).max(100_000_000).default(0),
  orderBy: z.string().min(1).max(512).optional(),
  direction: z.enum(['asc', 'desc']).default('asc'),
});

// ---------------------------------------------------------------- R2 schemas

const Jurisdiction = R2JurisdictionSchema;
const JurisdictionQuerySchema = z.object({ jurisdiction: Jurisdiction });

const R2QuerySchema = z.object({
  cursor: z.string().max(2048).optional(),
  nameContains: z.string().max(64).optional(),
  perPage: z.coerce.number().int().min(1).max(1000).default(100),
  jurisdiction: Jurisdiction,
});

const R2ObjectsQuerySchema = z.object({
  prefix: z.string().max(1024).optional(),
  delimiter: z.string().max(1).optional(),
  cursor: z.string().max(4096).optional(),
  perPage: z.coerce.number().int().min(1).max(1000).default(100),
  jurisdiction: Jurisdiction,
});

function jurisdictionOf(c: Context<AppEnv>): R2Jurisdiction | undefined {
  const raw = c.req.query('jurisdiction');
  if (!raw) return undefined;
  const parsed = Jurisdiction.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, 'Invalid jurisdiction');
  return parsed.data;
}

const bucketLabel = (name: string, jurisdiction: R2Jurisdiction | undefined) =>
  jurisdiction && jurisdiction !== 'default' ? `${name} (${jurisdiction})` : name;

/** Streams a download body to the browser as an attachment. */
function download(body: ReadableStream<Uint8Array> | null, filename: string, size: number | null): Response {
  return new Response(body, { status: 200, headers: attachmentHeaders(filename, size) });
}

/** Account-level KV, D1 and R2 routes, mounted at `/api/accounts/:accountId`. */
export const storageAccountRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  // ---------------------------------------------------------------- KV namespaces
  .get('/kv', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listKvNamespaces(ctx));
  })
  .post('/kv', jsonBody(KvNamespaceCreateSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const body = c.req.valid('json');
    const result = await audited(c, ctx, 'kv.namespace.create', `KV: create namespace '${clip(body.title)}'${body.jurisdiction ? ` (${body.jurisdiction})` : ''}`, () =>
      createKvNamespace(ctx, body)
    );
    return c.json(result, 201);
  })
  .put('/kv/:namespaceId', jsonBody(KvNamespaceRenameSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const namespaceId = c.req.param('namespaceId');
    const { title } = c.req.valid('json');
    const result = await audited(c, ctx, 'kv.namespace.rename', `KV ${namespaceId}: rename to '${clip(title)}'`, () =>
      renameKvNamespace(ctx, namespaceId, title)
    );
    return c.json(result);
  })
  .delete('/kv/:namespaceId', async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const namespaceId = c.req.param('namespaceId');
    const result = await audited(c, ctx, 'kv.namespace.delete', `KV ${namespaceId}: delete namespace`, () =>
      deleteKvNamespace(ctx, namespaceId)
    );
    return c.json(result);
  })

  // ---------------------------------------------------------------- KV keys and values
  .get('/kv/:namespaceId/keys', queryParams(KvKeysQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listKvKeys(ctx, c.req.param('namespaceId'), c.req.valid('query')));
  })
  .post('/kv/:namespaceId/bulk-delete', jsonBody(KvBulkDeleteSchema), async (c) => {
    const ctx = await accountFromRequest(c, KV_WRITE_CAPABILITY);
    const namespaceId = c.req.param('namespaceId');
    const { keys } = c.req.valid('json');
    const sample = keys.slice(0, 5).map((k) => `'${clip(k, 80)}'`).join(', ');
    const result = await audited(
      c,
      ctx,
      'kv.bulk_delete',
      `KV ${namespaceId}: delete ${keys.length} key(s): ${sample}${keys.length > 5 ? ', …' : ''}`,
      () => bulkDeleteKvKeys(ctx, namespaceId, keys)
    );
    return c.json(result);
  })
  .get('/kv/:namespaceId/values/:key', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await readKvValue(ctx, c.req.param('namespaceId'), c.req.param('key')));
  })
  .get('/kv/:namespaceId/raw/:key', async (c) => {
    const ctx = await accountFromRequest(c);
    const key = c.req.param('key');
    const { body, size } = await openKvValue(ctx, c.req.param('namespaceId'), key);
    return download(body, key, size);
  })
  .put('/kv/:namespaceId/values/:key', jsonBody(KvPutSchema), async (c) => {
    const ctx = await accountFromRequest(c, KV_WRITE_CAPABILITY);
    const namespaceId = c.req.param('namespaceId');
    const key = c.req.param('key');
    const body = c.req.valid('json');
    const expiry = body.expirationTtl
      ? `, ttl ${body.expirationTtl}s`
      : body.expiration
        ? `, expires ${new Date(body.expiration * 1000).toISOString()}`
        : '';
    const result = await audited(
      c,
      ctx,
      'kv.put',
      `KV ${namespaceId}: put '${clip(key)}' (${Buffer.byteLength(body.value, 'utf8')} bytes${expiry})`,
      () => writeKvValue(ctx, namespaceId, key, body)
    );
    return c.json(result);
  })
  .delete('/kv/:namespaceId/values/:key', async (c) => {
    const ctx = await accountFromRequest(c, KV_WRITE_CAPABILITY);
    const namespaceId = c.req.param('namespaceId');
    const key = c.req.param('key');
    const result = await audited(c, ctx, 'kv.delete', `KV ${namespaceId}: delete '${clip(key)}'`, () =>
      deleteKvValue(ctx, namespaceId, key)
    );
    return c.json(result);
  })

  // ---------------------------------------------------------------- D1 databases
  .get('/d1', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listD1Databases(ctx));
  })
  .post('/d1', jsonBody(D1CreateSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const body = c.req.valid('json');
    const where = body.jurisdiction ? ` (jurisdiction ${body.jurisdiction})` : body.primaryLocationHint ? ` (${body.primaryLocationHint})` : '';
    const result = await audited(c, ctx, 'd1.create', `D1: create database '${body.name}'${where}`, () => createD1Database(ctx, body));
    return c.json(result, 201);
  })
  .get('/d1/:databaseId', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getD1Database(ctx, c.req.param('databaseId')));
  })
  .patch('/d1/:databaseId', jsonBody(D1UpdateSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const databaseId = c.req.param('databaseId');
    const body = c.req.valid('json');
    const result = await audited(c, ctx, 'd1.update', `D1 ${databaseId}: read replication ${body.readReplicationMode}`, () =>
      updateD1Database(ctx, databaseId, body)
    );
    return c.json(result);
  })
  .delete('/d1/:databaseId', async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const databaseId = c.req.param('databaseId');
    const result = await audited(c, ctx, 'd1.delete', `D1 ${databaseId}: delete database`, () => deleteD1Database(ctx, databaseId));
    return c.json(result);
  })

  // ---------------------------------------------------------------- D1 tables
  .get('/d1/:databaseId/tables', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listD1Tables(ctx, c.req.param('databaseId')));
  })
  .get('/d1/:databaseId/row-counts', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await countD1Rows(ctx, c.req.param('databaseId')));
  })
  .get('/d1/:databaseId/tables/:table/schema', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await describeD1Table(ctx, c.req.param('databaseId'), c.req.param('table')));
  })
  .get('/d1/:databaseId/tables/:table/rows', queryParams(D1RowsQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await browseD1Rows(ctx, c.req.param('databaseId'), c.req.param('table'), c.req.valid('query')));
  })

  // ---------------------------------------------------------------- D1 SQL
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
  /**
   * Write-capable SQL console. Needs `platform:write` and an explicit `allowWrite: true` sent by the
   * UI after the user confirmed write mode; the statement text is audited.
   */
  .post('/d1/:databaseId/execute', async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const databaseId = c.req.param('databaseId');
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!raw || typeof raw !== 'object' || raw.allowWrite !== true) {
      const actor = actorFrom(c);
      const statement = typeof raw?.sql === 'string' ? clip(raw.sql.replace(/\s+/g, ' ').trim(), 500) : '(no SQL)';
      await recordAudit({
        actorUserId: actor.userId,
        action: 'd1.execute',
        targetScope: `account:${ctx.cfAccountId}`,
        summary: `D1 ${databaseId} (write): ${statement} — rejected: write mode not confirmed`,
        status: 'denied',
        ip: actor.ip ?? null,
      });
      throw new ApiError(400, 'Write mode must be confirmed explicitly (allowWrite: true)', { code: 'write_not_confirmed' });
    }
    const parsed = D1ExecuteSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: 'Invalid request', issues: fieldIssues(parsed.error.issues) }, 400);
    }
    const { sql, params } = parsed.data;
    const result = await audited(
      c,
      ctx,
      'd1.execute',
      `D1 ${databaseId} (write): ${clip(sql.replace(/\s+/g, ' ').trim(), 2000)}`,
      () => executeD1(ctx, databaseId, sql, params ?? [])
    );
    return c.json(result);
  })

  // ---------------------------------------------------------------- D1 Time Travel
  .get('/d1/:databaseId/bookmark', queryParams(D1BookmarkQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    const { timestamp } = c.req.valid('query');
    return c.json(await getD1Bookmark(ctx, c.req.param('databaseId'), timestamp ? new Date(timestamp).toISOString() : undefined));
  })
  .post('/d1/:databaseId/restore', jsonBody(D1RestoreSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const databaseId = c.req.param('databaseId');
    const body = c.req.valid('json');
    const target = body.bookmark ? { bookmark: body.bookmark } : { timestamp: new Date(body.timestamp!).toISOString() };
    const result = await audited(
      c,
      ctx,
      'd1.restore',
      `D1 ${databaseId}: Time Travel restore to ${target.bookmark ? `bookmark ${clip(target.bookmark, 120)}` : target.timestamp}`,
      () => restoreD1(ctx, databaseId, target)
    );
    return c.json(result);
  })

  // ---------------------------------------------------------------- R2 buckets
  .get('/r2', queryParams(R2QuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listR2Buckets(ctx, c.req.valid('query')));
  })
  .post('/r2', jsonBody(R2BucketCreateSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const body = c.req.valid('json');
    const details = [body.locationHint, body.storageClass].filter(Boolean).join(', ');
    const result = await audited(
      c,
      ctx,
      'r2.bucket.create',
      `R2: create bucket '${bucketLabel(body.name, body.jurisdiction)}'${details ? ` (${details})` : ''}`,
      () => createR2Bucket(ctx, body)
    );
    return c.json(result, 201);
  })
  .get('/r2-queues', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listQueues(ctx));
  })
  .get('/r2/:bucketName', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getR2Bucket(ctx, c.req.param('bucketName'), jurisdictionOf(c)));
  })
  .patch('/r2/:bucketName', jsonBody(R2BucketUpdateSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const { storageClass } = c.req.valid('json');
    const result = await audited(
      c,
      ctx,
      'r2.bucket.update',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: default storage class ${storageClass}`,
      () => updateR2BucketStorageClass(ctx, bucketName, jurisdiction, storageClass)
    );
    return c.json(result);
  })
  .delete('/r2/:bucketName', async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const result = await audited(c, ctx, 'r2.bucket.delete', `R2: delete bucket '${bucketLabel(bucketName, jurisdiction)}'`, () =>
      deleteR2Bucket(ctx, bucketName, jurisdiction)
    );
    return c.json(result);
  })

  // ---------------------------------------------------------------- R2 objects
  .get('/r2/:bucketName/objects', queryParams(R2ObjectsQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listR2Objects(ctx, c.req.param('bucketName'), c.req.valid('query')));
  })
  .post('/r2/:bucketName/delete-objects', jsonBody(R2DeleteObjectsSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const { keys } = c.req.valid('json');
    const sample = keys.slice(0, 5).map((k) => `'${clip(k, 80)}'`).join(', ');
    const result = await audited(
      c,
      ctx,
      'r2.objects.delete',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: delete ${keys.length} object(s): ${sample}${keys.length > 5 ? ', …' : ''}`,
      () => deleteR2Objects(ctx, bucketName, jurisdiction, keys)
    );
    return c.json(result);
  })
  .get('/r2/:bucketName/raw/:objectKey', async (c) => {
    const ctx = await accountFromRequest(c);
    const key = c.req.param('objectKey');
    const { body, size } = await openR2Object(ctx, c.req.param('bucketName'), jurisdictionOf(c), key);
    return download(body, key, size);
  })
  .put('/r2/:bucketName/objects/:objectKey', jsonBody(R2UploadSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const key = c.req.param('objectKey');
    const body = c.req.valid('json');
    const bytes = new Uint8Array(Buffer.from(body.contentBase64, 'base64'));
    if (bytes.byteLength > R2_UPLOAD_LIMIT_BYTES) throw new ApiError(422, 'File is larger than the upload limit');
    const result = await audited(
      c,
      ctx,
      'r2.object.put',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: upload '${clip(key)}' (${bytes.byteLength} bytes)`,
      () => putR2Object(ctx, bucketName, jurisdiction, key, { bytes, contentType: body.contentType, storageClass: body.storageClass })
    );
    return c.json(result);
  })
  .delete('/r2/:bucketName/objects/:objectKey', async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const key = c.req.param('objectKey');
    const result = await audited(c, ctx, 'r2.object.delete', `R2 ${bucketLabel(bucketName, jurisdiction)}: delete '${clip(key)}'`, () =>
      deleteR2Object(ctx, bucketName, jurisdiction, key)
    );
    return c.json(result);
  })

  // ---------------------------------------------------------------- R2 public access
  .get('/r2/:bucketName/managed-domain', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getR2ManagedDomain(ctx, c.req.param('bucketName'), jurisdictionOf(c)));
  })
  .put('/r2/:bucketName/managed-domain', jsonBody(R2ManagedDomainSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const { enabled } = c.req.valid('json');
    const result = await audited(
      c,
      ctx,
      'r2.managed_domain.update',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: r2.dev public access ${enabled ? 'enabled' : 'disabled'}`,
      () => setR2ManagedDomain(ctx, bucketName, jurisdiction, enabled)
    );
    return c.json(result);
  })
  .get('/r2/:bucketName/domains', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listR2CustomDomains(ctx, c.req.param('bucketName'), jurisdictionOf(c)));
  })
  .post('/r2/:bucketName/domains', jsonBody(R2DomainAddSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const body = c.req.valid('json');
    const result = await audited(
      c,
      ctx,
      'r2.domain.add',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: connect custom domain ${body.domain} (zone ${body.zoneId}${body.minTls ? `, min TLS ${body.minTls}` : ''})`,
      () => addR2CustomDomain(ctx, bucketName, jurisdiction, body)
    );
    return c.json(result, 201);
  })
  .put('/r2/:bucketName/domains/:domain', jsonBody(R2DomainUpdateSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const domain = c.req.param('domain');
    const body = c.req.valid('json');
    const changes = [
      body.enabled === undefined ? null : body.enabled ? 'enabled' : 'disabled',
      body.minTls ? `min TLS ${body.minTls}` : null,
    ].filter(Boolean);
    const result = await audited(
      c,
      ctx,
      'r2.domain.update',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: custom domain ${clip(domain)} ${changes.join(', ')}`,
      () => updateR2CustomDomain(ctx, bucketName, jurisdiction, domain, body)
    );
    return c.json(result);
  })
  .delete('/r2/:bucketName/domains/:domain', async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const domain = c.req.param('domain');
    const result = await audited(
      c,
      ctx,
      'r2.domain.remove',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: disconnect custom domain ${clip(domain)}`,
      () => removeR2CustomDomain(ctx, bucketName, jurisdiction, domain)
    );
    return c.json(result);
  })

  // ---------------------------------------------------------------- R2 CORS / lifecycle / lock
  .get('/r2/:bucketName/cors', queryParams(JurisdictionQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getR2Cors(ctx, c.req.param('bucketName'), c.req.valid('query').jurisdiction));
  })
  .put('/r2/:bucketName/cors', jsonBody(R2CorsSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const { rules } = c.req.valid('json');
    const result = await audited(
      c,
      ctx,
      'r2.cors.update',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: ${rules.length ? `set CORS policy (${rules.length} rule(s))` : 'remove CORS policy'}`,
      () => setR2Cors(ctx, bucketName, jurisdiction, rules)
    );
    return c.json(result);
  })
  .get('/r2/:bucketName/lifecycle', queryParams(JurisdictionQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getR2Lifecycle(ctx, c.req.param('bucketName'), c.req.valid('query').jurisdiction));
  })
  .put('/r2/:bucketName/lifecycle', jsonBody(R2LifecycleSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const { rules } = c.req.valid('json');
    const result = await audited(
      c,
      ctx,
      'r2.lifecycle.update',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: set ${rules.length} lifecycle rule(s)`,
      () => setR2Lifecycle(ctx, bucketName, jurisdiction, rules)
    );
    return c.json(result);
  })
  .get('/r2/:bucketName/lock', queryParams(JurisdictionQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getR2Lock(ctx, c.req.param('bucketName'), c.req.valid('query').jurisdiction));
  })
  .put('/r2/:bucketName/lock', jsonBody(R2LockSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const { rules } = c.req.valid('json');
    const result = await audited(
      c,
      ctx,
      'r2.lock.update',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: set ${rules.length} bucket lock rule(s)`,
      () => setR2Lock(ctx, bucketName, jurisdiction, rules)
    );
    return c.json(result);
  })

  // ---------------------------------------------------------------- R2 event notifications
  .get('/r2/:bucketName/notifications', queryParams(JurisdictionQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await getR2Notifications(ctx, c.req.param('bucketName'), c.req.valid('query').jurisdiction));
  })
  .put('/r2/:bucketName/notifications/:queueId', jsonBody(R2NotificationRuleSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const queueId = c.req.param('queueId');
    const body = c.req.valid('json');
    const result = await audited(
      c,
      ctx,
      'r2.notification.add',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: notify queue ${queueId} on ${body.actions.join(', ')}`,
      () => addR2NotificationRule(ctx, bucketName, jurisdiction, queueId, body)
    );
    return c.json(result);
  })
  .post('/r2/:bucketName/notifications/:queueId/delete', jsonBody(R2NotificationDeleteSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const bucketName = c.req.param('bucketName');
    const jurisdiction = jurisdictionOf(c);
    const queueId = c.req.param('queueId');
    const { ruleIds } = c.req.valid('json');
    const result = await audited(
      c,
      ctx,
      'r2.notification.delete',
      `R2 ${bucketLabel(bucketName, jurisdiction)}: remove ${ruleIds?.length ? `${ruleIds.length} rule(s)` : 'all rules'} for queue ${queueId}`,
      () => deleteR2NotificationRules(ctx, bucketName, jurisdiction, queueId, ruleIds)
    );
    return c.json(result);
  });
