import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Cloudflare Images against the demo's fake Cloudflare: Northwind (30 images, 3 variants, 1 signing key), Aurora
// (4 images) and Kite (no Images subscription).
const h = await demoHarness('images');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/images`;
const nw = base(northwind.id);

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const created = { images: [] as string[], variants: [] as string[], keys: [] as string[] };

afterAll(async () => {
  for (const id of created.images) await owner.del(`${nw}/images/${id}`);
  for (const id of created.variants) await owner.del(`${nw}/variants/${id}`);
  for (const name of created.keys) await owner.del(`${nw}/keys/${name}`);
  h.cleanup();
});

/** A multipart body as the harness sends it: text, with its boundary and length. */
async function multipart(fields: Record<string, string | File>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const body = await new Response(form).text();
  // Bun does not fill in the Content-Type of a serialized form: read the boundary off the first line.
  const boundary = body.slice(2, body.indexOf('\r\n'));
  return { body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(Buffer.byteLength(body)) } };
}

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="red"/></svg>';

describe('Cloudflare Images', () => {
  test('reads usage, or says the account has no Images subscription', async () => {
    expect((await h.anonymous().get(nw)).status).toBe(401);
    const res = await viewer.get(nw);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: true, stats: { current: 30, allowed: 100_000 } });
    const refused = await owner.get(base(kite.id));
    expect(refused.status).toBe(200);
    expect(refused.body).toEqual({
      available: false, notSubscribed: true, message: '5403: The given account is not valid or is not authorized to access this service',
    });
    // Any other refusal (a token without the Images permission) is still "unavailable", without the subscription hint.
    const restore = h.override('GET', /\/images\/v1\/stats$/, () => h.cfError(403, 10000, 'Authentication error'));
    const denied = await owner.get(base(kite.id));
    restore();
    expect(denied.body).toEqual({ available: false, message: '10000: Authentication error' });
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
  });

  test('lists images a page at a time, newest first, with delivery URLs and no signing keys', async () => {
    const res = await viewer.get(`${nw}/images`);
    expect(res.status).toBe(200);
    expect(res.body.images).toHaveLength(30);
    expect(res.body.cursor).toBeNull();
    expect(h.calls.at(-1)).toMatchObject({ method: 'GET', path: `/accounts/${northwind.id}/images/v2` });
    expect(h.calls.at(-1)!.search).toContain('per_page=50');
    const [first] = res.body.images;
    expect(first.filename).toBe('espresso-machine-front.jpg');
    expect(first.variants.map((v: any) => v.name)).toEqual(['hero', 'public', 'thumbnail']);
    expect(first.variants[0].url).toMatch(/^https:\/\/imagedelivery\.net\/[\w-]{22}\/.+\/hero$/);
    // The continuation token is passed through as is.
    const next = await viewer.get(`${nw}/images?cursor=${Buffer.from('offset:20').toString('base64url')}`);
    expect(next.body.images).toHaveLength(10);
    expect(h.calls.at(-1)!.search).toContain('continuation_token=');
  });

  test('shows one image and streams its preview, cached briefly and never run as a page', async () => {
    const id = (await viewer.get(`${nw}/images`)).body.images[3].id;
    const detail = await viewer.get(`${nw}/images/${id}`);
    expect(detail.body.image).toMatchObject({ id, filename: 'pour-over-kit.jpg', requireSignedURLs: true, meta: { sku: 'NW-1004' } });
    const preview = await viewer.get(`${nw}/images/${id}/preview`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get('content-type')).toBe('image/svg+xml');
    expect(preview.headers.get('cache-control')).toBe('private, max-age=300');
    expect(preview.headers.get('content-security-policy')).toContain('sandbox');
    expect(String(preview.body)).toStartWith('<svg');
    expect((await viewer.get(`${nw}/images/missing-image/preview`)).status).toBe(404);
    expect((await viewer.get(`${nw}/images/missing-image`)).status).toBe(404);
  });

  test('uploads a file through the server, checked before Cloudflare sees it', async () => {
    const before = h.writes('/images/v1').length;
    const file = await multipart({ file: new File([svg], 'red-dot.svg', { type: 'image/svg+xml' }), requireSignedURLs: 'true' });
    expect((await viewer.request('POST', `${nw}/images`, file.body, file.headers)).status).toBe(403);
    const empty = await multipart({ requireSignedURLs: 'true' });
    const missing = await admin.request('POST', `${nw}/images`, empty.body, empty.headers);
    expect(missing.status).toBe(400);
    expect(missing.body.issues[0]).toMatchObject({ path: 'file', params: { key: 'required' } });
    const text = await multipart({ file: new File(['hello'], 'notes.txt', { type: 'text/plain' }) });
    expect((await admin.request('POST', `${nw}/images`, text.body, text.headers)).status).toBe(422);
    const huge = await admin.request('POST', `${nw}/images`, file.body, { ...file.headers, 'content-length': String(11 * 1024 * 1024) });
    expect(huge.status).toBe(422);
    expect(huge.body.issues[0].params.key).toBe('tooBig');
    expect(h.writes('/images/v1')).toHaveLength(before);

    const res = await admin.request('POST', `${nw}/images`, file.body, file.headers);
    expect(res.status).toBe(201);
    expect(res.body.image).toMatchObject({ filename: 'red-dot.svg', requireSignedURLs: true });
    created.images.push(res.body.image.id);
    const stored = await admin.get(`${nw}/images/${res.body.image.id}/preview`);
    expect(stored.body).toBe(svg);
    expect(h.audits('images.image.upload').at(-1)).toMatchObject({ status: 'ok', targetScope: `account:${northwind.id}` });
    expect(h.audits('images.image.upload').at(-1)!.summary).toContain('red-dot.svg');
    expect((await viewer.get(nw)).body.stats.current).toBe(31);
  });

  test('uploads from a URL; Cloudflare failing to fetch it is passed on and audited', async () => {
    const url = `${nw}/images/url`;
    const bad = await admin.post(url, { url: 'ftp://files.example/a.png' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues[0]).toMatchObject({ path: 'url', params: { key: 'webUrl' } });
    const res = await admin.post(url, { url: 'https://cdn.northwind.example/banners/winter-sale.png' });
    expect(res.status).toBe(201);
    expect(res.body.image).toMatchObject({ filename: 'winter-sale.png', requireSignedURLs: false });
    created.images.push(res.body.image.id);
    const refused = await admin.post(url, { url: 'https://gone.invalid/a.png' });
    expect(refused.status).toBe(502);
    expect(refused.body.error).toContain('Failed to fetch');
    expect(h.audits('images.image.upload').at(-1)).toMatchObject({ status: 'error' });
  });

  test('requires signed URLs for an image and deletes it', async () => {
    const id = created.images[1]!;
    expect((await viewer.patch(`${nw}/images/${id}`, { requireSignedURLs: true })).status).toBe(403);
    expect((await admin.patch(`${nw}/images/${id}`, { requireSignedURLs: 'yes' })).status).toBe(400);
    const res = await admin.patch(`${nw}/images/${id}`, { requireSignedURLs: true });
    expect(res.body.image.requireSignedURLs).toBe(true);
    expect(h.writes('/images/v1').at(-1)).toMatchObject({ method: 'PATCH', body: { requireSignedURLs: true } });
    expect(h.audits('images.image.update').at(-1)!.summary).toContain('signed URLs required');
    expect((await viewer.del(`${nw}/images/${id}`)).status).toBe(403);
    expect((await admin.del(`${nw}/images/${id}`)).status).toBe(204);
    created.images.pop();
    expect(h.audits('images.image.delete').at(-1)).toMatchObject({ status: 'ok' });
    expect((await admin.del(`${nw}/images/${id}`)).status).toBe(404);
  });

  test('manages variants', async () => {
    const list = await viewer.get(`${nw}/variants`);
    expect(list.body.variants.map((v: any) => v.id)).toEqual(['hero', 'public', 'thumbnail']);
    expect(list.body.variants[2]).toEqual({ id: 'thumbnail', fit: 'cover', width: 240, height: 240, metadata: 'none', neverRequireSignedURLs: true });
    const before = h.writes('/variants').length;
    const bad = await admin.post(`${nw}/variants`, { id: 'large-card', fit: 'stretch', width: 0, height: 300, metadata: 'none' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['id', 'fit', 'width']));
    expect(h.writes('/variants')).toHaveLength(before);
    expect((await viewer.post(`${nw}/variants`, { id: 'card', fit: 'cover', width: 600, height: 400, metadata: 'none' })).status).toBe(403);

    const res = await admin.post(`${nw}/variants`, { id: 'card', fit: 'cover', width: 600, height: 400, metadata: 'keep' });
    expect(res.status).toBe(201);
    expect(res.body.variant).toEqual({ id: 'card', fit: 'cover', width: 600, height: 400, metadata: 'keep', neverRequireSignedURLs: false });
    created.variants.push('card');
    expect(h.writes('/variants').at(-1)).toMatchObject({ body: { id: 'card', options: { fit: 'cover', width: 600, height: 400, metadata: 'keep' } } });
    const duplicate = await admin.post(`${nw}/variants`, { id: 'card', fit: 'cover', width: 600, height: 400, metadata: 'keep' });
    expect(duplicate.status).toBe(502);
    expect(duplicate.body.error).toContain('already exists');

    const edited = await admin.patch(`${nw}/variants/card`, { fit: 'pad', width: 800, height: 400, metadata: 'none', neverRequireSignedURLs: true });
    expect(edited.body.variant).toMatchObject({ fit: 'pad', width: 800, neverRequireSignedURLs: true });
    expect(h.audits('images.variant.update').at(-1)!.summary).toContain('pad 800×400');
    expect((await admin.patch(`${nw}/variants/nothing`, { fit: 'pad', width: 8, height: 4, metadata: 'none' })).status).toBe(404);
    expect((await admin.del(`${nw}/variants/card`)).status).toBe(204);
    created.variants.pop();
    expect((await viewer.get(`${nw}/variants`)).body.variants).toHaveLength(3);
  });

  test('signing keys: names in lists, the value once on creation and on an audited reveal', async () => {
    const list = await viewer.get(`${nw}/keys`);
    expect(list.body.keys).toEqual([{ name: 'default' }]);
    expect(JSON.stringify(list.body)).not.toContain('value');

    expect((await viewer.post(`${nw}/keys`, { name: 'partners' })).status).toBe(403);
    expect((await admin.post(`${nw}/keys`, { name: 'not ok!' })).status).toBe(400);
    const taken = await admin.post(`${nw}/keys`, { name: 'default' });
    expect(taken.status).toBe(409);
    expect(taken.body.issues[0].params.key).toBe('taken');

    const res = await admin.post(`${nw}/keys`, { name: 'partners' });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body.key).toEqual({ name: 'partners' });
    expect(res.body.value).toMatch(/^[0-9a-f]{32}$/);
    created.keys.push('partners');
    expect(h.audits('images.key.create').at(-1)!.summary).not.toContain(res.body.value);

    expect((await viewer.post(`${nw}/keys/partners/reveal`)).status).toBe(403);
    const shown = await admin.post(`${nw}/keys/partners/reveal`);
    expect(shown.headers.get('cache-control')).toBe('no-store');
    expect(shown.body.value).toBe(res.body.value);
    expect(h.audits('images.key.reveal').at(-1)).toMatchObject({ status: 'ok' });
    expect((await admin.post(`${nw}/keys/nobody/reveal`)).status).toBe(404);

    expect((await viewer.del(`${nw}/keys/partners`)).status).toBe(403);
    expect((await admin.del(`${nw}/keys/partners`)).status).toBe(204);
    created.keys.pop();
    expect(h.audits('images.key.delete').at(-1)!.summary).toContain('stop working');
    expect((await admin.del(`${nw}/keys/partners`)).status).toBe(404);
  });

  test('every call of an account without Images is refused by Cloudflare', async () => {
    const res = await owner.get(`${base(kite.id)}/images`);
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('5403: The given account is not valid or is not authorized to access this service');
  });
});
