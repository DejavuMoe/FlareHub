import type {
  CfImage, CreateImageVariantInput, ImageSigningKey, ImagesOverview, ImagesPage, ImageVariant, UpdateImageVariantInput, UploadImageFromUrlInput,
} from '@flarehub/shared';
import {
  CreateImageVariantSchema, IMAGE_VARIANT_FITS, IMAGE_VARIANT_METADATA, IMAGES_PAGE_SIZE, IMAGES_UPLOAD_MAX_BYTES, ImageSigningKeyName,
  UpdateImageVariantSchema, UploadImageFromUrlSchema,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch, cfSend, cfSendOk, readEnvelope } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import { unavailable, type SubscriptionRefusal } from './dev-products';
import type { Actor } from './zone-context';

/**
 * Cloudflare Images (`/accounts/{account_id}/images`). Signing key values never appear in a list: a new key's value
 * is returned once by `createSigningKey`, and otherwise only by `revealSigningKey`, which is audited. Uploads are
 * relayed as multipart requests, capped at Cloudflare's own single-request limit; previews stream the stored image
 * through FlareHub, as delivery URLs of images that require signed URLs do not load without a token.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value: unknown): Raw | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null);
const oneOf = <T extends string>(values: readonly T[], value: unknown, fallback: T): T =>
  (values as readonly unknown[]).includes(value) ? (value as T) : fallback;

const imagesPath = (ctx: AccountContext, suffix: string) => accountPath(ctx, `/images${suffix}`);
const imagePath = (ctx: AccountContext, id: string, suffix = '') => imagesPath(ctx, `/v1/${encodeURIComponent(id)}${suffix}`);
const variantPath = (ctx: AccountContext, id: string) => imagesPath(ctx, `/v1/variants/${encodeURIComponent(id)}`);
const keyPath = (ctx: AccountContext, name: string) => imagesPath(ctx, `/v1/keys/${encodeURIComponent(name)}`);
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const audit = (ctx: AccountContext, actor: Actor, action: string, summary: string) =>
  ({ actor, action, targetScope: scope(ctx), summary, secret: ctx.auth.secret });

/** A delivery URL: the variant's name is its last path segment. */
function variantUrls(raw: unknown): CfImage['variants'] {
  if (!Array.isArray(raw)) return [];
  const out: CfImage['variants'] = [];
  for (const value of raw) {
    if (typeof value !== 'string') continue;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:') continue;
      const name = decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) ?? '');
      if (name) out.push({ name, url: url.toString() });
    } catch {
      // not a URL
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function serializeImage(raw: unknown): CfImage | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  return {
    id,
    filename: str(r.filename),
    uploaded: str(r.uploaded),
    requireSignedURLs: r.requireSignedURLs === true,
    creator: str(r.creator),
    meta: obj(r.meta) ?? {},
    variants: variantUrls(r.variants),
  };
}

export function serializeVariant(raw: unknown): ImageVariant | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  const options = obj(r.options) ?? {};
  return {
    id,
    fit: oneOf(IMAGE_VARIANT_FITS, options.fit, 'scale-down'),
    width: num(options.width) ?? 0,
    height: num(options.height) ?? 0,
    metadata: oneOf(IMAGE_VARIANT_METADATA, options.metadata, 'none'),
    neverRequireSignedURLs: r.neverRequireSignedURLs === true,
  };
}

const notFound = (err: unknown, what: string): never => {
  if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, `${what} not found`);
  throw err;
};

/**
 * An account without an Images subscription. Verified: Cloudflare answers HTTP 403, code 5403, "The given account is
 * not valid or is not authorized to access this service" (on `/images/v1/stats` and on uploads; reported in
 * github.com/cloudflare/mcp issue 364 and in live API sweeps). A token lacking the Images permission gets the
 * authentication codes (10000, 9109) instead. The wording is a fallback in case the code changes; not verified.
 */
export const IMAGES_NOT_SUBSCRIBED: SubscriptionRefusal = { codes: [5403], pattern: /\bnot enabled\b|\bsubscription\b/i };

/** Stored images against the allowance, or why the account cannot use Images. */
export async function imagesOverview(ctx: AccountContext): Promise<ImagesOverview> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, imagesPath(ctx, '/v1/stats'), { priority: ctx.priority });
    const count = obj(obj(res.result)?.count) ?? {};
    return { available: true, stats: { current: num(count.current) ?? 0, allowed: num(count.allowed) ?? 0 } };
  } catch (err) {
    return unavailable(ctx, err, IMAGES_NOT_SUBSCRIBED);
  }
}

/** One page of images, newest first (the v2 list, paged by continuation token). */
export async function listImages(ctx: AccountContext, cursor?: string): Promise<ImagesPage> {
  const res = await cfFetch<unknown>(ctx.auth, imagesPath(ctx, '/v2'), {
    priority: ctx.priority, query: { per_page: IMAGES_PAGE_SIZE, sort_order: 'desc', continuation_token: cursor },
  });
  const result = obj(res.result) ?? {};
  const images = (Array.isArray(result.images) ? result.images : []).map(serializeImage).filter((image): image is CfImage => image !== null);
  return { images, cursor: str(result.continuation_token) };
}

export async function getImage(ctx: AccountContext, id: string): Promise<CfImage> {
  try {
    const image = serializeImage((await cfFetch<unknown>(ctx.auth, imagePath(ctx, id), { priority: ctx.priority })).result);
    if (image) return image;
  } catch (err) {
    notFound(err, 'Image');
  }
  throw new ApiError(404, 'Image not found');
}

async function postUpload(ctx: AccountContext, form: FormData): Promise<CfImage> {
  const res = await cfSend(ctx.auth, imagesPath(ctx, '/v1'), {
    method: 'POST', body: form, headers: { Accept: 'application/json' }, priority: ctx.priority, timeoutMs: 120_000,
  });
  const image = serializeImage((await readEnvelope<unknown>(res, ctx.auth)).result);
  if (!image) throw new ApiError(502, 'Cloudflare did not return the uploaded image');
  return image;
}

const describeSize = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MiB` : `${Math.ceil(bytes / 1024)} KiB`);
const shortName = (name: string) => (name.length > 120 ? `${name.slice(0, 119)}…` : name);

/** A file the browser sent; Cloudflare stores it under a new id. */
export async function uploadImageFile(ctx: AccountContext, actor: Actor, file: File, requireSignedURLs: boolean): Promise<CfImage> {
  if (file.size > IMAGES_UPLOAD_MAX_BYTES) throw tooBig();
  if (!file.type.startsWith('image/')) throw new ApiError(422, 'Only image files can be uploaded to Cloudflare Images');
  const name = file.name || 'upload';
  return auditedWrite(
    audit(ctx, actor, 'images.image.upload', `Uploaded image ${shortName(name)} (${describeSize(file.size)})${requireSignedURLs ? ', signed URLs required' : ''}`),
    () => {
      const form = new FormData();
      form.append('file', file, name);
      form.append('requireSignedURLs', String(requireSignedURLs));
      return postUpload(ctx, form);
    }
  );
}

export const tooBig = () => new ApiError(422, `Images are uploaded up to ${IMAGES_UPLOAD_MAX_BYTES / 1024 / 1024} MiB`, {
  issues: [{ path: 'file', code: 'custom', message: 'The file is over the size limit', params: { key: 'tooBig' } }],
});

/** Cloudflare fetches the image itself. */
export async function uploadImageFromUrl(ctx: AccountContext, actor: Actor, input: UploadImageFromUrlInput): Promise<CfImage> {
  const parsed = UploadImageFromUrlSchema.parse(input);
  return auditedWrite(
    audit(ctx, actor, 'images.image.upload', `Uploaded image from ${shortName(parsed.url)}${parsed.requireSignedURLs ? ', signed URLs required' : ''}`),
    () => {
      const form = new FormData();
      form.append('url', parsed.url);
      form.append('requireSignedURLs', String(parsed.requireSignedURLs));
      return postUpload(ctx, form);
    }
  );
}

export async function setImageSigned(ctx: AccountContext, actor: Actor, id: string, requireSignedURLs: boolean): Promise<CfImage> {
  const current = await getImage(ctx, id);
  return auditedWrite(
    audit(ctx, actor, 'images.image.update', `Image ${current.filename ?? id}: signed URLs ${requireSignedURLs ? 'required' : 'no longer required'}`),
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, imagePath(ctx, id), { priority: ctx.priority, method: 'PATCH', body: { requireSignedURLs } });
      return serializeImage(res.result) ?? { ...current, requireSignedURLs };
    }
  );
}

export async function deleteImage(ctx: AccountContext, actor: Actor, id: string): Promise<void> {
  const current = await getImage(ctx, id);
  await auditedWrite(
    audit(ctx, actor, 'images.image.delete', `Deleted image ${current.filename ?? id} (${id})`),
    () => cfFetch(ctx.auth, imagePath(ctx, id), { priority: ctx.priority, method: 'DELETE' })
  );
}

/** Stored files FlareHub streams as a preview; anything bigger shows a placeholder instead. */
export const IMAGE_PREVIEW_MAX_BYTES = 2 * IMAGES_UPLOAD_MAX_BYTES;
const PREVIEW_TYPES = /^image\/(png|jpeg|gif|webp|avif|svg\+xml)$/;

function capped(body: ReadableStream<Uint8Array>, limit: number): ReadableStream<Uint8Array> {
  let total = 0;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > limit) controller.error(new Error('Preview exceeded the size limit'));
      else controller.enqueue(chunk);
    },
  }));
}

/** The stored image, for a preview in the list; only image types a browser renders, never more than the cap. */
export async function openImagePreview(ctx: AccountContext, id: string): Promise<{ body: ReadableStream<Uint8Array>; contentType: string; size: number | null }> {
  let res: Response;
  try {
    res = await cfSendOk(ctx.auth, imagePath(ctx, id, '/blob'), { priority: 'background', timeoutMs: 60_000 });
  } catch (err) {
    return notFound(err, 'Image');
  }
  const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const length = res.headers.has('content-length') ? Number(res.headers.get('content-length')) : null;
  if (!res.body || !PREVIEW_TYPES.test(contentType) || (length !== null && length > IMAGE_PREVIEW_MAX_BYTES)) {
    await res.body?.cancel().catch(() => undefined);
    throw new ApiError(422, 'This image has no preview');
  }
  return { body: capped(res.body, IMAGE_PREVIEW_MAX_BYTES), contentType, size: length };
}

// ---------------------------------------------------------------- variants

export async function listVariants(ctx: AccountContext): Promise<ImageVariant[]> {
  const res = await cfFetch<unknown>(ctx.auth, imagesPath(ctx, '/v1/variants'), { priority: ctx.priority });
  const variants = obj(obj(res.result)?.variants) ?? {};
  return Object.values(variants).map(serializeVariant).filter((variant): variant is ImageVariant => variant !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
}

type VariantFields = ReturnType<typeof UpdateImageVariantSchema.parse>;
const variantBody = (input: VariantFields) => ({
  options: { fit: input.fit, width: input.width, height: input.height, metadata: input.metadata },
  neverRequireSignedURLs: input.neverRequireSignedURLs,
});
const describeVariant = (input: VariantFields) =>
  `${input.fit} ${input.width}×${input.height}, metadata ${input.metadata}${input.neverRequireSignedURLs ? ', always public' : ''}`;

export async function createVariant(ctx: AccountContext, actor: Actor, input: CreateImageVariantInput): Promise<ImageVariant> {
  const parsed = CreateImageVariantSchema.parse(input);
  return auditedWrite(audit(ctx, actor, 'images.variant.create', `Created image variant ${parsed.id} (${describeVariant(parsed)})`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, imagesPath(ctx, '/v1/variants'), {
      priority: ctx.priority, method: 'POST', body: { id: parsed.id, ...variantBody(parsed) },
    });
    return serializeVariant(obj(res.result)?.variant) ?? parsed;
  });
}

export async function updateVariant(ctx: AccountContext, actor: Actor, id: string, input: UpdateImageVariantInput): Promise<ImageVariant> {
  const parsed = UpdateImageVariantSchema.parse(input);
  return auditedWrite(audit(ctx, actor, 'images.variant.update', `Image variant ${id}: ${describeVariant(parsed)}`), async () => {
    try {
      const res = await cfFetch<unknown>(ctx.auth, variantPath(ctx, id), { priority: ctx.priority, method: 'PATCH', body: variantBody(parsed) });
      return serializeVariant(obj(res.result)?.variant) ?? { id, ...parsed };
    } catch (err) {
      return notFound(err, 'Variant');
    }
  });
}

export async function deleteVariant(ctx: AccountContext, actor: Actor, id: string): Promise<void> {
  await auditedWrite(audit(ctx, actor, 'images.variant.delete', `Deleted image variant ${id}`), async () => {
    try {
      await cfFetch(ctx.auth, variantPath(ctx, id), { priority: ctx.priority, method: 'DELETE' });
    } catch (err) {
      notFound(err, 'Variant');
    }
  });
}

// ---------------------------------------------------------------- signing keys

async function readKeys(ctx: AccountContext): Promise<Array<{ name: string; value: string | null }>> {
  const res = await cfFetch<unknown>(ctx.auth, imagesPath(ctx, '/v1/keys'), { priority: ctx.priority });
  return keysOf(res.result);
}

function keysOf(result: unknown): Array<{ name: string; value: string | null }> {
  const keys = obj(result)?.keys;
  return (Array.isArray(keys) ? keys : []).map((key) => ({ name: str(obj(key)?.name) ?? '', value: str(obj(key)?.value) }))
    .filter((key) => key.name);
}

/** Key names only: values are secrets. */
export async function listSigningKeys(ctx: AccountContext): Promise<ImageSigningKey[]> {
  return (await readKeys(ctx)).map(({ name }) => ({ name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** A new key and its value, shown to the user once. */
export async function createSigningKey(ctx: AccountContext, actor: Actor, name: string): Promise<{ key: ImageSigningKey; value: string }> {
  const parsed = ImageSigningKeyName.parse(name);
  if ((await readKeys(ctx)).some((key) => key.name === parsed)) {
    throw new ApiError(409, `A signing key named ${parsed} already exists`, {
      issues: [{ path: 'name', code: 'custom', message: 'A key with this name already exists', params: { key: 'taken' } }],
    });
  }
  return auditedWrite(audit(ctx, actor, 'images.key.create', `Created image signing key ${parsed}`), async () => {
    const res = await cfFetch<unknown>(ctx.auth, keyPath(ctx, parsed), { priority: ctx.priority, method: 'PUT' });
    const value = keysOf(res.result).find((key) => key.name === parsed)?.value;
    if (!value) throw new ApiError(502, 'Cloudflare did not return the new signing key');
    return { key: { name: parsed }, value };
  });
}

/** The key's value, for a user who needs to sign URLs; every reveal is audited. */
export async function revealSigningKey(ctx: AccountContext, actor: Actor, name: string): Promise<string> {
  return auditedWrite(audit(ctx, actor, 'images.key.reveal', `Revealed image signing key ${name}`), async () => {
    const key = (await readKeys(ctx)).find((entry) => entry.name === name);
    if (!key) throw new ApiError(404, 'Signing key not found');
    if (!key.value) throw new ApiError(502, 'Cloudflare did not return the signing key');
    return key.value;
  });
}

/** URLs signed with the key stop working. Cloudflare makes a new default key when the last one goes. */
export async function deleteSigningKey(ctx: AccountContext, actor: Actor, name: string): Promise<void> {
  if (!(await readKeys(ctx)).some((key) => key.name === name)) throw new ApiError(404, 'Signing key not found');
  await auditedWrite(audit(ctx, actor, 'images.key.delete', `Deleted image signing key ${name}; URLs signed with it stop working`),
    () => cfFetch(ctx.auth, keyPath(ctx, name), { priority: ctx.priority, method: 'DELETE' }));
}
