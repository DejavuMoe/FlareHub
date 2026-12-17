import {
  CreateImageSigningKeySchema, CreateImageVariantSchema, IMAGES_UPLOAD_MAX_BYTES, ImagesListQuerySchema, UpdateImageSchema, UpdateImageVariantSchema,
  UploadImageFromUrlSchema,
} from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  createSigningKey, createVariant, deleteImage, deleteSigningKey, deleteVariant, getImage, imagesOverview, listImages, listSigningKeys, listVariants,
  openImagePreview, revealSigningKey, setImageSigned, tooBig, updateVariant, uploadImageFile, uploadImageFromUrl,
} from '../services/images';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Cloudflare Images — `/api/accounts/:accountId/images`
//
//   GET                         { available, stats } | { available: false, message }
//   GET    /images?cursor=      { images, cursor }       newest first, one page
//   POST   /images              { image }                multipart: file, requireSignedURLs; at most 10 MiB
//   POST   /images/url          { image }                { url, requireSignedURLs }
//   GET    /images/:id          { image }
//   PATCH  /images/:id          { image }                { requireSignedURLs }
//   DELETE /images/:id
//   GET    /images/:id/preview  the stored image         browser-renderable types only, cached briefly
//   GET    /variants            { variants }
//   POST   /variants            { variant }
//   PATCH  /variants/:id        { variant }
//   DELETE /variants/:id
//   GET    /keys                { keys }                 names only
//   POST   /keys                { key, value }           the value is shown once
//   POST   /keys/:name/reveal   { value }                audited reveal
//   DELETE /keys/:name
//
// Writes need `platform:write` on the account: Images is an account product beside R2, whose writes need the same.
// Revealing a signing key needs `platform:write` too, the capability Worker and Secrets Store secrets are written
// with (`credential:manage` is global-only and governs FlareHub's own Cloudflare credentials), and every reveal is
// audited. A viewer sees images, variants and key names, never a key's value.
// ---------------------------------------------------------------------------------------

const WRITE = 'platform:write' as const;
const NO_STORE = { 'Cache-Control': 'no-store' };
/** Room for the multipart boundaries and the other fields around the file. */
const FORM_OVERHEAD = 64 * 1024;
const imageId = (value: string | undefined) => assertPathSegment('image', value);
const variantId = (value: string | undefined) => assertPathSegment('variant', value);
const keyName = (value: string | undefined) => assertPathSegment('key', value);

export const imagesRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await imagesOverview(await accountFromRequest(c))))

  .get('/images', queryParams(ImagesListQuerySchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listImages(ctx, c.req.valid('query').cursor));
  })

  .post('/images', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    // Refused before the body is read: the browser always sends the length of a form.
    const length = Number(c.req.header('content-length'));
    if (!Number.isFinite(length) || length <= 0) throw new ApiError(400, 'Send the image as multipart/form-data');
    if (length > IMAGES_UPLOAD_MAX_BYTES + FORM_OVERHEAD) throw tooBig();
    let form: FormData;
    try {
      form = await c.req.raw.formData();
    } catch {
      throw new ApiError(400, 'Send the image as multipart/form-data');
    }
    const file = form.get('file');
    if (!(file instanceof File) || !file.size) {
      throw new ApiError(400, 'Choose an image file', { issues: [{ path: 'file', code: 'custom', message: 'Choose an image file', params: { key: 'required' } }] });
    }
    const image = await uploadImageFile(ctx, actorFrom(c), file, form.get('requireSignedURLs') === 'true');
    return c.json({ image }, 201);
  })

  .post('/images/url', jsonBody(UploadImageFromUrlSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ image: await uploadImageFromUrl(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .get('/images/:id', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ image: await getImage(ctx, imageId(c.req.param('id'))) });
  })

  .patch('/images/:id', jsonBody(UpdateImageSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ image: await setImageSigned(ctx, actorFrom(c), imageId(c.req.param('id')), c.req.valid('json').requireSignedURLs) });
  })

  .delete('/images/:id', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteImage(ctx, actorFrom(c), imageId(c.req.param('id')));
    return c.body(null, 204);
  })

  .get('/images/:id/preview', async (c) => {
    const ctx = await accountFromRequest(c);
    const preview = await openImagePreview(ctx, imageId(c.req.param('id')));
    return new Response(preview.body, {
      headers: {
        'Content-Type': preview.contentType,
        ...(preview.size !== null ? { 'Content-Length': String(preview.size) } : {}),
        // Private to this browser, briefly: a list scrolled back and forth does not fetch every image again.
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
        // An SVG opened on its own runs nothing on FlareHub's origin.
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      },
    });
  })

  .get('/variants', async (c) => c.json({ variants: await listVariants(await accountFromRequest(c)) }))

  .post('/variants', jsonBody(CreateImageVariantSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ variant: await createVariant(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .patch('/variants/:id', jsonBody(UpdateImageVariantSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ variant: await updateVariant(ctx, actorFrom(c), variantId(c.req.param('id')), c.req.valid('json')) });
  })

  .delete('/variants/:id', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteVariant(ctx, actorFrom(c), variantId(c.req.param('id')));
    return c.body(null, 204);
  })

  .get('/keys', async (c) => c.json({ keys: await listSigningKeys(await accountFromRequest(c)) }))

  .post('/keys', jsonBody(CreateImageSigningKeySchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await createSigningKey(ctx, actorFrom(c), c.req.valid('json').name), 201, NO_STORE);
  })

  .post('/keys/:name/reveal', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ value: await revealSigningKey(ctx, actorFrom(c), keyName(c.req.param('name'))) }, 200, NO_STORE);
  })

  .delete('/keys/:name', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteSigningKey(ctx, actorFrom(c), keyName(c.req.param('name')));
    return c.body(null, 204);
  });
