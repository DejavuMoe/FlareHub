import { AbortR2MultipartSchema, CompleteR2MultipartSchema, CreateR2MultipartSchema, EnableR2SippySchema, R2_MULTIPART_MAX_PARTS, R2MultipartKey } from '@flarehub/shared';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  abortMultipartUpload, completeMultipartUpload, createMultipartUpload, listIncompleteUploads, multipartSupport, uploadPart, type BucketTarget,
} from '../services/r2-multipart';
import { disableSippy, enableSippy, getSippy } from '../services/r2-sippy';
import { createUploadToken, removeUploadToken } from '../services/r2-upload-token';
import { getR2Usage } from '../services/r2-usage';
import { R2_JURISDICTIONS } from '../services/storage';
import { actorFrom } from '../services/zone-context';
import { STORAGE_WRITE_CAPABILITY } from './storage';

// ---------------------------------------------------------------------------------------
// R2 usage, Sippy and multipart uploads — `/api/accounts/:accountId/r2-ops`
//
//   GET    /usage                                              month-to-date storage and operations, per bucket
//   GET    /multipart                                          { available, reason, via, uploadToken } can it upload in parts
//   POST   /upload-token                                       Global API Key only: create the dedicated R2 upload token
//   DELETE /upload-token                                       remove it (and delete it at Cloudflare)
//   GET    /buckets/:bucket/sippy                              Sippy status, never with credentials
//   PUT    /buckets/:bucket/sippy                              enable (source + destination credentials, write-only)
//   DELETE /buckets/:bucket/sippy                              disable
//   GET    /buckets/:bucket/uploads                            incomplete multipart uploads
//   POST   /buckets/:bucket/uploads                            { key, size, contentType?, storageClass? } → { upload }
//   PUT    /buckets/:bucket/uploads/:uploadId/parts/:n?key=    raw part body, streamed to R2 → { part }
//   POST   /buckets/:bucket/uploads/:uploadId/complete         { key, parts: [{ partNumber, etag }] }
//   DELETE /buckets/:bucket/uploads/:uploadId?key=             abort (idempotent)
//
// Every bucket route takes `?jurisdiction=`. Reads need asset:read. Writes need `platform:write`, the capability
// every other R2 write (objects, bucket settings) already uses: uploading in parts writes objects, and Sippy decides
// where a bucket's objects come from. Sippy source credentials go to Cloudflare once and are never returned.
//
// The upload token routes need `credential:manage`: creating or deleting an API token with the account's Global API
// Key is credential administration (see ./api-tokens). Uploading with the token keeps needing `platform:write` only.
// ---------------------------------------------------------------------------------------

const WRITE = STORAGE_WRITE_CAPABILITY;
const MANAGE = 'credential:manage' as const;
const NO_STORE = { 'Cache-Control': 'no-store' };
const Jurisdiction = z.enum(R2_JURISDICTIONS).optional();
const UploadId = z.string().min(1).max(1024).regex(/^[\x21-\x7e]+$/, 'Invalid upload id');
const PartQuery = z.object({ key: R2MultipartKey, jurisdiction: Jurisdiction });
const AbortQuery = AbortR2MultipartSchema.extend({ jurisdiction: Jurisdiction });
const ListQuery = z.object({ prefix: z.string().max(1024).optional(), jurisdiction: Jurisdiction });

function target(c: Context<AppEnv>): BucketTarget {
  const parsed = Jurisdiction.safeParse(c.req.query('jurisdiction') || undefined);
  if (!parsed.success) throw new ApiError(400, 'Invalid jurisdiction');
  return { bucket: assertPathSegment('bucket', c.req.param('bucket')), jurisdiction: parsed.data };
}

function uploadId(c: Context<AppEnv>): string {
  const parsed = UploadId.safeParse(c.req.param('uploadId'));
  if (!parsed.success) throw new ApiError(400, "Invalid path parameter 'uploadId'");
  return parsed.data;
}

export const r2OpsRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/usage', async (c) => c.json(await getR2Usage(await accountFromRequest(c))))

  .get('/multipart', async (c) => c.json(multipartSupport(await accountFromRequest(c))))
  .post('/upload-token', async (c) => {
    const ctx = await accountFromRequest(c, MANAGE);
    return c.json({ uploadToken: await createUploadToken(ctx, actorFrom(c)) }, 201, NO_STORE);
  })
  .delete('/upload-token', async (c) => {
    const ctx = await accountFromRequest(c, MANAGE);
    return c.json(await removeUploadToken(ctx, actorFrom(c)));
  })

  // ---------------------------------------------------------------- Sippy
  .get('/buckets/:bucket/sippy', async (c) => {
    const ctx = await accountFromRequest(c);
    const { bucket, jurisdiction } = target(c);
    return c.json({ sippy: await getSippy(ctx, bucket, jurisdiction) });
  })
  .put('/buckets/:bucket/sippy', jsonBody(EnableR2SippySchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const { bucket, jurisdiction } = target(c);
    return c.json({ sippy: await enableSippy(ctx, actorFrom(c), bucket, jurisdiction, c.req.valid('json')) }, 200, NO_STORE);
  })
  .delete('/buckets/:bucket/sippy', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const { bucket, jurisdiction } = target(c);
    return c.json({ sippy: await disableSippy(ctx, actorFrom(c), bucket, jurisdiction) });
  })

  // ---------------------------------------------------------------- Multipart uploads
  .get('/buckets/:bucket/uploads', queryParams(ListQuery), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listIncompleteUploads(ctx, target(c), c.req.valid('query').prefix));
  })
  .post('/buckets/:bucket/uploads', jsonBody(CreateR2MultipartSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ upload: await createMultipartUpload(ctx, actorFrom(c), target(c), c.req.valid('json')) }, 201);
  })
  .put('/buckets/:bucket/uploads/:uploadId/parts/:partNumber', queryParams(PartQuery), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const partNumber = Number(c.req.param('partNumber'));
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > R2_MULTIPART_MAX_PARTS) {
      throw new ApiError(400, `Part numbers run from 1 to ${R2_MULTIPART_MAX_PARTS}`);
    }
    const length = Number(c.req.header('content-length'));
    const part = await uploadPart(ctx, target(c), c.req.valid('query').key, uploadId(c), partNumber, c.req.raw.body, length);
    return c.json({ part });
  })
  .post('/buckets/:bucket/uploads/:uploadId/complete', jsonBody(CompleteR2MultipartSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ completed: await completeMultipartUpload(ctx, actorFrom(c), target(c), uploadId(c), c.req.valid('json')) });
  })
  .delete('/buckets/:bucket/uploads/:uploadId', queryParams(AbortQuery), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await abortMultipartUpload(ctx, actorFrom(c), target(c), uploadId(c), c.req.valid('query').key));
  });
