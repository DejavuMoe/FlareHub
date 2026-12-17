import {
  D1_IMPORT_MAX_BYTES, D1ExportSchema, D1ImportSchema, KV_BULK_MAX_REQUEST_BYTES, KvBulkPreviewSchema, KvBulkWriteSchema, KvPrefixQuerySchema,
} from '@flarehub/shared';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { getD1Transfer, listD1Transfers, openD1Export, startD1Export, startD1Import } from '../services/d1-transfer';
import { accountFromRequest, assertPathSegment, auditedWrite, type AccountContext } from '../services/dev-platform';
import { assertPrefix, describeKvBulkWrite, exportKv, listKvKeyNames, previewKvBulkWrite, writeKvBulk } from '../services/kv-bulk';
import { attachmentHeaders } from '../services/storage';
import { actorFrom } from '../services/zone-context';
import { KV_WRITE_CAPABILITY, STORAGE_WRITE_CAPABILITY } from './storage';

// ---------------------------------------------------------------------------------------
// Storage bulk transfers — mounted at `/api/accounts/:accountId`
//
//   POST /kv/:namespaceId/bulk/preview        { total, existing, fresh, exact }   { keys } before a bulk write
//   PUT  /kv/:namespaceId/bulk                { requested, written, unsuccessfulKeys }   { entries } (Wrangler format)
//   GET  /kv/:namespaceId/key-names?prefix=   { names, capped }   for a bulk delete of everything under a prefix
//   GET  /kv/:namespaceId/export?prefix=      { entries, count, valueBytes, truncated, skipped }
//   GET  /d1/:databaseId/transfers            { transfers }       this server's recent imports / exports
//   POST /d1/:databaseId/export               { transfer }        { noData, noSchema, tables }
//   POST /d1/:databaseId/import               { transfer }        { filename, sql, confirmName }
//   GET  /d1/:databaseId/transfers/:id        { transfer }        poll
//   GET  /d1/:databaseId/transfers/:id/download                   the dump, streamed from Cloudflare
//
// Bulk deletes use the existing `/kv/:namespaceId/bulk-delete` route.
//
// RBAC: KV bulk writes are raw data writes like single puts (`KV_WRITE_CAPABILITY`, `platform:write`). A D1 import
// rewrites a database and an export makes it unavailable while it runs, so both need `STORAGE_WRITE_CAPABILITY`
// (`platform:write`), and so does downloading a dump. Previews, key names and KV exports only read what a viewer can
// already read key by key (`asset:read`); an export is audited all the same, with counts and never values.
// ---------------------------------------------------------------------------------------

const clip = (value: string, max = 120) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
const namespaceId = (c: Context<AppEnv>) => assertPathSegment('namespaceId', c.req.param('namespaceId'));
const databaseId = (c: Context<AppEnv>) => assertPathSegment('databaseId', c.req.param('databaseId'));

function audited<T>(c: Context<AppEnv>, ctx: AccountContext, action: string, summary: string, fn: () => Promise<T>) {
  return auditedWrite({ actor: actorFrom(c), action, targetScope: `account:${ctx.cfAccountId}`, summary, secret: ctx.auth.secret }, fn);
}

const limit = (maxSize: number, message: string) => bodyLimit({
  maxSize,
  onError: () => {
    throw new ApiError(422, message);
  },
});

export const storageTransferRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  // ---------------------------------------------------------------- KV
  .post('/kv/:namespaceId/bulk/preview', limit(8 * 1024 * 1024, 'Too many keys to preview at once'), jsonBody(KvBulkPreviewSchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await previewKvBulkWrite(ctx, namespaceId(c), c.req.valid('json').keys));
  })

  // JSON escaping can make the request larger than the pairs themselves; Cloudflare enforces its own 100 MB limit.
  .put('/kv/:namespaceId/bulk', limit(KV_BULK_MAX_REQUEST_BYTES + 16 * 1024 * 1024, 'The bulk write is larger than 100 MB; split the file'),
    jsonBody(KvBulkWriteSchema), async (c) => {
      const ctx = await accountFromRequest(c, KV_WRITE_CAPABILITY);
      const id = namespaceId(c);
      const body = c.req.valid('json');
      const { bytes, binary, expiring } = describeKvBulkWrite(body.entries);
      const details = [`${bytes} bytes`, binary ? `${binary} base64` : '', expiring ? `${expiring} expiring` : ''].filter(Boolean).join(', ');
      return c.json(await audited(c, ctx, 'kv.bulk_write', `KV ${id}: bulk write ${body.entries.length} key(s) (${details})`,
        () => writeKvBulk(ctx, id, body)));
    })

  .get('/kv/:namespaceId/key-names', queryParams(KvPrefixQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listKvKeyNames(ctx, namespaceId(c), assertPrefix(c.req.valid('query').prefix)));
  })

  .get('/kv/:namespaceId/export', queryParams(KvPrefixQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    const id = namespaceId(c);
    const prefix = assertPrefix(c.req.valid('query').prefix);
    const result = await audited(c, ctx, 'kv.export', `KV ${id}: export ${prefix ? `keys under '${clip(prefix)}'` : 'all keys'}`,
      () => exportKv(ctx, id, prefix));
    return c.json(result, 200, { 'Cache-Control': 'no-store' });
  })

  // ---------------------------------------------------------------- D1
  .get('/d1/:databaseId/transfers', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ transfers: listD1Transfers(ctx, databaseId(c)) });
  })

  .post('/d1/:databaseId/export', jsonBody(D1ExportSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    return c.json({ transfer: await startD1Export(ctx, actorFrom(c), databaseId(c), c.req.valid('json')) }, 202);
  })

  // The SQL travels as a JSON string; escaping can grow it, so the request may be somewhat larger than the file.
  .post('/d1/:databaseId/import', limit(D1_IMPORT_MAX_BYTES * 2, 'The SQL file is larger than 50 MiB'), jsonBody(D1ImportSchema), async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    return c.json({ transfer: await startD1Import(ctx, actorFrom(c), databaseId(c), c.req.valid('json')) }, 202);
  })

  .get('/d1/:databaseId/transfers/:transferId', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ transfer: getD1Transfer(ctx, databaseId(c), assertPathSegment('transferId', c.req.param('transferId'))) });
  })

  .get('/d1/:databaseId/transfers/:transferId/download', async (c) => {
    const ctx = await accountFromRequest(c, STORAGE_WRITE_CAPABILITY);
    const { body, filename, size } = await openD1Export(ctx, databaseId(c), assertPathSegment('transferId', c.req.param('transferId')));
    return new Response(body, { status: 200, headers: attachmentHeaders(filename, size) });
  });
