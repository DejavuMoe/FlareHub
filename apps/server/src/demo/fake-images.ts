import type { DemoAccount } from './data';
import { fail, notFound, raw, route, type FakeRequest } from './router';
import { clone, hex, isoAgo, ms, newId, nowIso, rand, uuid } from './util';

// ---------------------------------------------------------------------------------------
// Cloudflare Images (`/accounts/{account_id}/images/v1`, `/v2`). Kite Labs has no Images subscription: every call
// is refused with 403. Uploads keep the bytes they were sent, so `/blob` answers with the very file; seeded images
// and images "fetched" from a URL are small generated SVGs (the fake never reaches the internet). Signing key values
// are listed, as Cloudflare lists them. Error codes are the fake's own, except the missing subscription (5403, as
// Cloudflare answers it).
// ---------------------------------------------------------------------------------------

interface StoredImage {
  id: string;
  filename: string;
  uploaded: string;
  requireSignedURLs: boolean;
  meta: Record<string, unknown>;
  creator: string | null;
  body: Uint8Array;
  contentType: string;
}

interface Variant {
  id: string;
  options: { fit: string; width: number; height: number; metadata: string };
  neverRequireSignedURLs: boolean;
}

interface ImagesState {
  hash: string;
  allowed: number;
  images: StoredImage[];
  variants: Map<string, Variant>;
  keys: Array<{ name: string; value: string }>;
}

const states = new Map<string, ImagesState>();
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const FITS = ['scale-down', 'contain', 'cover', 'crop', 'pad'];
const METADATA = ['keep', 'copyright', 'none'];
const NAME = /^[a-zA-Z0-9]+$/;

/** A small SVG "photo": a gradient and a few shapes picked from the seed, with an optional caption. */
export function demoArt(seed: string, label = '', width = 320, height = 240): string {
  const hue = Math.floor(rand(`${seed}:hue`) * 360);
  const hue2 = (hue + 40 + Math.floor(rand(`${seed}:hue2`) * 80)) % 360;
  const circles = [0, 1, 2].map((i) => {
    const cx = Math.round(rand(`${seed}:x${i}`) * width);
    const cy = Math.round(rand(`${seed}:y${i}`) * height);
    const r = Math.round(20 + rand(`${seed}:r${i}`) * height * 0.35);
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="hsl(${(hue + i * 50) % 360} 70% 70%)" fill-opacity="0.45"/>`;
  }).join('');
  const caption = label
    ? `<text x="16" y="${height - 18}" font-family="system-ui,sans-serif" font-size="16" fill="#fff" fill-opacity="0.9">${label.replace(/[<>&"]/g, '')}</text>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
    + `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 60% 45%)"/><stop offset="1" stop-color="hsl(${hue2} 65% 30%)"/></linearGradient></defs>`
    + `<rect width="${width}" height="${height}" fill="url(#g)"/>${circles}${caption}</svg>`;
}

const encoder = new TextEncoder();

const NORTHWIND_PHOTOS = [
  'espresso-machine-front', 'espresso-machine-side', 'ceramic-teapot', 'pour-over-kit', 'burr-grinder', 'milk-frother', 'travel-mug-black',
  'travel-mug-sage', 'cold-brew-jar', 'tea-sampler-box', 'matcha-whisk', 'french-press', 'coffee-scale', 'gooseneck-kettle', 'storefront-winter',
  'storefront-summer', 'warehouse-aisle', 'barista-latte-art', 'beans-ethiopia', 'beans-colombia', 'beans-sumatra', 'gift-card-holiday',
  'loyalty-card', 'team-photo-2026', 'roastery-drum', 'cupping-session', 'delivery-van', 'cafe-interior', 'homepage-hero', 'newsletter-header',
];
const AURORA_PHOTOS = ['portfolio-cover', 'studio-lights', 'client-shoot-01', 'client-shoot-02'];

function seededImage(account: DemoAccount, name: string, index: number, signed: boolean): StoredImage {
  const seed = `${account.id}:image:${name}`;
  const id = `${uuid(seed).slice(0, 34)}00`;
  return {
    id, filename: `${name}.jpg`, uploaded: isoAgo(ms.hours(6 + index * 31)), requireSignedURLs: signed,
    meta: account.key === 'northwind' ? { sku: `NW-${1001 + index}` } : {}, creator: null,
    body: encoder.encode(demoArt(seed, name.replace(/-/g, ' '))), contentType: 'image/svg+xml',
  };
}

const variant = (id: string, fit: string, width: number, height: number, neverRequireSignedURLs = false): Variant =>
  ({ id, options: { fit, width, height, metadata: 'none' }, neverRequireSignedURLs });

function stateOf(account: DemoAccount): ImagesState {
  let state = states.get(account.id);
  if (!state) {
    const hash = Buffer.from(hex(`images-hash:${account.id}`, 32), 'hex').toString('base64url').slice(0, 22);
    state = { hash, allowed: 100_000, images: [], variants: new Map(), keys: [] };
    if (account.key === 'northwind') {
      state.images = NORTHWIND_PHOTOS.map((name, index) => seededImage(account, name, index, [3, 11, 22, 23].includes(index)));
      for (const v of [variant('public', 'scale-down', 1366, 768), variant('thumbnail', 'cover', 240, 240, true), variant('hero', 'cover', 1920, 1080)]) {
        state.variants.set(v.id, v);
      }
      state.keys.push({ name: 'default', value: hex(`images-key:${account.id}:default`, 32) });
    } else if (account.key === 'aurora') {
      state.allowed = 5_000;
      state.images = AURORA_PHOTOS.map((name, index) => seededImage(account, name, index, false));
      for (const v of [variant('public', 'scale-down', 1366, 768), variant('avatar', 'cover', 128, 128, true)]) state.variants.set(v.id, v);
      state.keys.push({ name: 'default', value: hex(`images-key:${account.id}:default`, 32) });
    }
    states.set(account.id, state);
  }
  return state;
}

/** Images is a subscription: Kite Labs has none. Status, code and message as Cloudflare answers an account without it. */
function entitled(req: FakeRequest): ImagesState {
  if (req.account.key === 'kite') fail(403, 5403, 'The given account is not valid or is not authorized to access this service');
  return stateOf(req.account);
}

function apiImage(state: ImagesState, image: StoredImage) {
  return {
    id: image.id, filename: image.filename, uploaded: image.uploaded, requireSignedURLs: image.requireSignedURLs, meta: clone(image.meta),
    creator: image.creator, variants: [...state.variants.keys()].map((name) => `https://imagedelivery.net/${state.hash}/${image.id}/${name}`),
  };
}

function findImage(state: ImagesState, id: string): StoredImage {
  return state.images.find((image) => image.id === id) ?? fail(404, 5404, 'Image not found');
}

function variantOptions(input: Record<string, unknown>): Variant['options'] {
  const options = (input.options && typeof input.options === 'object' ? input.options : {}) as Record<string, unknown>;
  if (!FITS.includes(String(options.fit))) fail(400, 5420, 'options.fit must be scale-down, contain, cover, crop or pad');
  if (!METADATA.includes(String(options.metadata))) fail(400, 5421, 'options.metadata must be keep, copyright or none');
  for (const key of ['width', 'height'] as const) {
    if (typeof options[key] !== 'number' || options[key] < 1 || !Number.isInteger(options[key])) fail(400, 5422, `options.${key} must be a positive integer`);
  }
  return { fit: String(options.fit), width: options.width as number, height: options.height as number, metadata: String(options.metadata) };
}

const keyList = (state: ImagesState) => ({ keys: state.keys.map((key) => ({ ...key })) });

export function registerImagesRoutes(): void {
  route('GET', '/accounts/:accountId/images/v1/stats', (req) => {
    const state = entitled(req);
    return { count: { current: state.images.length, allowed: state.allowed } };
  });

  route('GET', '/accounts/:accountId/images/v2', (req) => {
    const state = entitled(req);
    const perPage = req.query.has('per_page') ? Number(req.query.get('per_page')) : 1000;
    if (!Number.isInteger(perPage) || perPage < 10 || perPage > 10_000) fail(400, 5410, 'per_page must be between 10 and 10000');
    const token = req.query.get('continuation_token');
    let offset = 0;
    if (token) {
      offset = Number.parseInt(Buffer.from(token, 'base64url').toString('utf8').replace(/^offset:/, ''), 10);
      if (!Number.isInteger(offset) || offset < 0) fail(400, 5411, 'Invalid continuation_token');
    }
    const direction = req.query.get('sort_order') === 'asc' ? 1 : -1;
    const sorted = [...state.images].sort((a, b) => direction * a.uploaded.localeCompare(b.uploaded));
    const slice = sorted.slice(offset, offset + perPage);
    const next = offset + perPage < sorted.length ? Buffer.from(`offset:${offset + perPage}`).toString('base64url') : null;
    return { images: slice.map((image) => apiImage(state, image)), continuation_token: next };
  });

  route('POST', '/accounts/:accountId/images/v1', async (req) => {
    const state = entitled(req);
    if (!req.contentType.startsWith('multipart/form-data')) fail(415, 5415, 'Images are uploaded as multipart/form-data');
    const form = await req.formData();
    const file = form.get('file');
    const url = form.get('url');
    if ((file === null) === (url === null)) fail(400, 5400, 'Provide either a file or a url');
    if (state.images.length >= state.allowed) fail(403, 5402, 'Image storage quota exceeded for this account');
    const signed = form.get('requireSignedURLs') === 'true';
    const id = `${uuid(newId('images'))}`.slice(0, 34) + '00';
    let image: StoredImage;
    if (file instanceof File) {
      if (file.size > MAX_UPLOAD_BYTES) fail(413, 5559, 'Image file too large: the maximum is 10 MB');
      if (!file.size) fail(400, 5401, 'The image file is empty');
      image = {
        id, filename: file.name || 'upload', uploaded: nowIso(), requireSignedURLs: signed, meta: {}, creator: null,
        body: new Uint8Array(await file.arrayBuffer()), contentType: file.type || 'application/octet-stream',
      };
    } else {
      let source: URL;
      try {
        source = new URL(String(url));
      } catch {
        return fail(400, 5450, 'url is not a valid URL');
      }
      if (!['http:', 'https:'].includes(source.protocol)) fail(400, 5450, 'url must use http or https');
      if (source.hostname.endsWith('.invalid')) fail(415, 5455, `ERROR 5455: Failed to fetch the image from ${source.hostname}`);
      const filename = decodeURIComponent(source.pathname.split('/').filter(Boolean).at(-1) ?? '') || source.hostname;
      image = {
        id, filename, uploaded: nowIso(), requireSignedURLs: signed, meta: {}, creator: null,
        body: encoder.encode(demoArt(`url:${source}`, filename)), contentType: 'image/svg+xml',
      };
    }
    state.images.push(image);
    return apiImage(state, image);
  });

  route('GET', '/accounts/:accountId/images/v1/:imageId', (req) => {
    const state = entitled(req);
    return apiImage(state, findImage(state, req.params.imageId!));
  });
  route('PATCH', '/accounts/:accountId/images/v1/:imageId', (req) => {
    const state = entitled(req);
    const image = findImage(state, req.params.imageId!);
    const input = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    if (input.requireSignedURLs !== undefined && typeof input.requireSignedURLs !== 'boolean') fail(400, 5430, 'requireSignedURLs must be a boolean');
    if (input.metadata !== undefined && (typeof input.metadata !== 'object' || input.metadata === null)) fail(400, 5431, 'metadata must be an object');
    if (typeof input.requireSignedURLs === 'boolean') image.requireSignedURLs = input.requireSignedURLs;
    if (input.metadata) image.meta = clone(input.metadata as Record<string, unknown>);
    if (typeof input.creator === 'string') image.creator = input.creator;
    return apiImage(state, image);
  });
  route('DELETE', '/accounts/:accountId/images/v1/:imageId', (req) => {
    const state = entitled(req);
    const image = findImage(state, req.params.imageId!);
    state.images.splice(state.images.indexOf(image), 1);
    return {};
  });
  route('GET', '/accounts/:accountId/images/v1/:imageId/blob', (req) => {
    const state = entitled(req);
    const image = findImage(state, req.params.imageId!);
    return raw(image.body.slice() as unknown as BodyInit, image.contentType, { 'Content-Length': String(image.body.byteLength) });
  });

  route('GET', '/accounts/:accountId/images/v1/variants', (req) => {
    const state = entitled(req);
    return { variants: Object.fromEntries([...state.variants].map(([id, v]) => [id, clone(v)])) };
  });
  route('POST', '/accounts/:accountId/images/v1/variants', (req) => {
    const state = entitled(req);
    const input = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const id = String(input.id ?? '');
    if (!NAME.test(id) || id.length > 99) fail(400, 5423, 'id must be 1-99 letters or digits');
    if (state.variants.has(id)) fail(409, 5424, `Variant ${id} already exists`);
    if (state.variants.size >= 100) fail(403, 5425, 'An account can have at most 100 variants');
    const created: Variant = { id, options: variantOptions(input), neverRequireSignedURLs: input.neverRequireSignedURLs === true };
    state.variants.set(id, created);
    return { variant: clone(created) };
  });
  route('GET', '/accounts/:accountId/images/v1/variants/:variantId', (req) => {
    const state = entitled(req);
    return { variant: clone(state.variants.get(req.params.variantId!) ?? notFound('Variant')) };
  });
  route('PATCH', '/accounts/:accountId/images/v1/variants/:variantId', (req) => {
    const state = entitled(req);
    const current = state.variants.get(req.params.variantId!) ?? notFound('Variant');
    const input = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    current.options = variantOptions(input);
    if (typeof input.neverRequireSignedURLs === 'boolean') current.neverRequireSignedURLs = input.neverRequireSignedURLs;
    return { variant: clone(current) };
  });
  route('DELETE', '/accounts/:accountId/images/v1/variants/:variantId', (req) => {
    const state = entitled(req);
    if (!state.variants.delete(req.params.variantId!)) notFound('Variant');
    return {};
  });

  route('GET', '/accounts/:accountId/images/v1/keys', (req) => keyList(entitled(req)));
  route('PUT', '/accounts/:accountId/images/v1/keys/:name', (req) => {
    const state = entitled(req);
    const name = req.params.name!;
    if (!NAME.test(name) || name.length > 20) fail(400, 5440, 'Key names are 1-20 letters or digits');
    const value = hex(`images-key:${newId('images-key')}`, 32);
    const existing = state.keys.find((key) => key.name === name);
    if (existing) existing.value = value;
    else state.keys.push({ name, value });
    return keyList(state);
  });
  route('DELETE', '/accounts/:accountId/images/v1/keys/:name', (req) => {
    const state = entitled(req);
    const index = state.keys.findIndex((key) => key.name === req.params.name);
    if (index < 0) notFound('Signing key');
    state.keys.splice(index, 1);
    // As Cloudflare does: removing the last key makes a new default one.
    if (!state.keys.length) state.keys.push({ name: 'default', value: hex(`images-key:${newId('images-key')}`, 32) });
    return keyList(state);
  });
}
