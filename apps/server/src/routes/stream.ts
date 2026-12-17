import {
  CreateLiveInputSchema, CreateWatermarkSchema, fieldIssues, SetStreamWebhookSchema, STREAM_WATERMARK_MAX_BYTES, StreamCopySchema, StreamDirectUploadSchema,
  StreamVideosQuerySchema, UpdateLiveInputSchema, UpdateStreamVideoSchema,
} from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  copyVideo, createDirectUpload, createLiveInput, createStreamKey, createWatermark, deleteLiveInput, deleteStreamKey, deleteVideo, deleteWatermark,
  deleteWebhook, getLiveInput, getVideo, getWebhook, listLiveInputs, listStreamKeys, listVideos, listWatermarks, revealLiveInputKeys, setWebhook,
  streamOverview, updateLiveInput, updateVideo, watermarkTooBig,
} from '../services/stream';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Cloudflare Stream — `/api/accounts/:accountId/stream`
//
//   GET                           { available, usage } | { available: false, message }
//   GET    /videos?q=&before=     { videos, total, cursor }   newest first, one page
//   POST   /videos/copy           { video }                   { url, name?, requireSignedURLs }
//   POST   /videos/direct-upload  { uid, uploadUrl }          one-time URL the browser uploads to; never cached
//   GET    /videos/:uid           { video }
//   PATCH  /videos/:uid           { video }                   { name?, requireSignedURLs?, allowedOrigins? }
//   DELETE /videos/:uid
//   GET    /live-inputs           { liveInputs }
//   POST   /live-inputs           { liveInput }               never with its keys
//   GET    /live-inputs/:uid      { liveInput }
//   PUT    /live-inputs/:uid      { liveInput }
//   DELETE /live-inputs/:uid
//   POST   /live-inputs/:uid/keys { rtmps, srt, webRtc }      audited reveal
//   GET    /keys                  { keys }
//   POST   /keys                  { key, pem, jwk }           the private key is shown once
//   DELETE /keys/:id
//   GET    /watermarks            { watermarks }
//   POST   /watermarks            { watermark }               JSON with a url, or multipart with a file (2 MiB)
//   DELETE /watermarks/:uid
//   GET    /webhook               { webhook }                 never with its secret
//   PUT    /webhook               { webhook, secret }         the secret is shown once
//   DELETE /webhook
//
// Writes need `platform:write` on the account, like R2 and the other account products. Revealing a live input's
// stream key needs `platform:write` too, the capability Worker and Secrets Store secrets are written with
// (`credential:manage` is global-only and governs FlareHub's own Cloudflare credentials); every reveal is audited.
// Creating a direct upload needs it as well, since its URL lets anyone holding it add a video to the account.
// ---------------------------------------------------------------------------------------

const WRITE = 'platform:write' as const;
const NO_STORE = { 'Cache-Control': 'no-store' };
const FORM_OVERHEAD = 64 * 1024;
const uid = (value: string | undefined) => assertPathSegment('uid', value);

export const streamRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await streamOverview(await accountFromRequest(c))))

  .get('/videos', queryParams(StreamVideosQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listVideos(ctx, c.req.valid('query')));
  })

  .post('/videos/copy', jsonBody(StreamCopySchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ video: await copyVideo(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .post('/videos/direct-upload', jsonBody(StreamDirectUploadSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await createDirectUpload(ctx, actorFrom(c), c.req.valid('json')), 201, NO_STORE);
  })

  .get('/videos/:uid', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ video: await getVideo(ctx, uid(c.req.param('uid'))) });
  })

  .patch('/videos/:uid', jsonBody(UpdateStreamVideoSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ video: await updateVideo(ctx, actorFrom(c), uid(c.req.param('uid')), c.req.valid('json')) });
  })

  .delete('/videos/:uid', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteVideo(ctx, actorFrom(c), uid(c.req.param('uid')));
    return c.body(null, 204);
  })

  .get('/live-inputs', async (c) => c.json({ liveInputs: await listLiveInputs(await accountFromRequest(c)) }))

  .post('/live-inputs', jsonBody(CreateLiveInputSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ liveInput: await createLiveInput(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .get('/live-inputs/:uid', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ liveInput: await getLiveInput(ctx, uid(c.req.param('uid'))) });
  })

  .put('/live-inputs/:uid', jsonBody(UpdateLiveInputSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ liveInput: await updateLiveInput(ctx, actorFrom(c), uid(c.req.param('uid')), c.req.valid('json')) });
  })

  .delete('/live-inputs/:uid', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteLiveInput(ctx, actorFrom(c), uid(c.req.param('uid')));
    return c.body(null, 204);
  })

  .post('/live-inputs/:uid/keys', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await revealLiveInputKeys(ctx, actorFrom(c), uid(c.req.param('uid'))), 200, NO_STORE);
  })

  .get('/keys', async (c) => c.json({ keys: await listStreamKeys(await accountFromRequest(c)) }))

  .post('/keys', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await createStreamKey(ctx, actorFrom(c)), 201, NO_STORE);
  })

  .delete('/keys/:id', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteStreamKey(ctx, actorFrom(c), uid(c.req.param('id')));
    return c.body(null, 204);
  })

  .get('/watermarks', async (c) => c.json({ watermarks: await listWatermarks(await accountFromRequest(c)) }))

  .post('/watermarks', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const multipart = /^multipart\/form-data/i.test(c.req.header('content-type') ?? '');
    let fields: unknown;
    let file: File | undefined;
    if (multipart) {
      const length = Number(c.req.header('content-length'));
      if (!Number.isFinite(length) || length <= 0) throw new ApiError(400, 'Send the watermark as multipart/form-data');
      if (length > STREAM_WATERMARK_MAX_BYTES + FORM_OVERHEAD) throw watermarkTooBig();
      const form = await c.req.raw.formData().catch(() => null);
      const sent = form?.get('file');
      if (!(sent instanceof File) || !sent.size) {
        throw new ApiError(400, 'Choose an image file', { issues: [{ path: 'file', code: 'custom', message: 'Choose an image file', params: { key: 'required' } }] });
      }
      file = sent;
      const text = (key: string) => form?.get(key)?.toString();
      const number = (key: string) => (text(key) === undefined || text(key) === '' ? undefined : Number(text(key)));
      fields = { name: text('name') ?? '', opacity: number('opacity'), padding: number('padding'), scale: number('scale'), position: text('position') || undefined };
    } else {
      fields = await c.req.json().catch(() => null);
    }
    const parsed = CreateWatermarkSchema.safeParse(fields);
    if (!parsed.success) return c.json({ error: 'Invalid request', issues: fieldIssues(parsed.error.issues) }, 400);
    return c.json({ watermark: await createWatermark(ctx, actorFrom(c), parsed.data, file) }, 201);
  })

  .delete('/watermarks/:uid', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteWatermark(ctx, actorFrom(c), uid(c.req.param('uid')));
    return c.body(null, 204);
  })

  .get('/webhook', async (c) => c.json({ webhook: await getWebhook(await accountFromRequest(c)) }))

  .put('/webhook', jsonBody(SetStreamWebhookSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await setWebhook(ctx, actorFrom(c), c.req.valid('json').notificationUrl), 200, NO_STORE);
  })

  .delete('/webhook', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteWebhook(ctx, actorFrom(c));
    return c.body(null, 204);
  });
