import { afterAll, describe, expect, test } from 'bun:test';
import { demoHarness } from './harness';

// Vectorize against the demo's fake Cloudflare: Northwind (docs-search with 768 dimensions and three metadata indexes,
// product-recs), Aurora (one small index) and Kite (none).
const h = await demoHarness('vectorize');
const { accountByKey } = await import('../demo/data');
const northwind = accountByKey('northwind');
const aurora = accountByKey('aurora');
const kite = accountByKey('kite');
const base = (accountId: string) => `/api/accounts/${accountId}/vectorize`;

const owner = await h.owner('northwind', 'aurora', 'kite');
const admin = await h.user('admin', { account: northwind.id });
const operator = await h.user('operator', { account: northwind.id });
const viewer = await h.user('viewer', { account: northwind.id });
const created: string[] = [];

afterAll(async () => {
  for (const name of created) await owner.del(`${base(northwind.id)}/indexes/${name}`);
  // The metadata index the tests remove is put back for later test files.
  await owner.post(`${base(northwind.id)}/indexes/docs-search/metadata`, { propertyName: 'url', indexType: 'string' });
  h.cleanup();
});

describe('Vectorize', () => {
  test('lists indexes with their vector counts; Kite has none', async () => {
    expect((await h.anonymous().get(base(northwind.id))).status).toBe(401);
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(res.body.indexes.map((index: any) => index.name)).toEqual(['docs-search', 'product-recs']);
    expect(res.body.indexes[0]).toMatchObject({
      dimensions: 768, metric: 'cosine', preset: '@cf/baai/bge-base-en-v1.5', vectorCount: 24, description: 'Help center articles in English and German',
    });
    expect(res.body.indexes[0].processedUpTo).toBeTruthy();
    expect(res.body.indexes[1]).toMatchObject({ dimensions: 256, metric: 'dot-product', preset: null, vectorCount: 18 });
    expect(h.calls.some((call) => call.path === `/accounts/${northwind.id}/vectorize/v2/indexes/docs-search/info`)).toBe(true);
    expect((await viewer.get(base(aurora.id))).status).toBeGreaterThanOrEqual(403);
    expect((await owner.get(base(kite.id))).body).toEqual({ available: true, indexes: [] });
  });

  test('an account Cloudflare refuses Vectorize to answers "unavailable"', async () => {
    h.override('GET', /\/vectorize\/v2\/indexes$/, () => h.cfError(403, 10000, 'Vectorize requires the Workers Paid plan'), { once: true });
    const res = await viewer.get(base(northwind.id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ available: false, message: expect.stringContaining('Workers Paid') });
  });

  test('an index detail carries its metadata indexes; a malformed name never reaches Cloudflare', async () => {
    const res = await viewer.get(`${base(northwind.id)}/indexes/docs-search`);
    expect(res.status).toBe(200);
    expect(res.body.index.vectorCount).toBe(24);
    expect(res.body.metadataIndexes).toEqual([
      { propertyName: 'lang', indexType: 'string' }, { propertyName: 'updated', indexType: 'number' }, { propertyName: 'url', indexType: 'string' },
    ]);
    expect((await viewer.get(`${base(northwind.id)}/indexes/missing-index`)).status).toBe(404);
    const calls = h.calls.length;
    expect((await viewer.get(`${base(northwind.id)}/indexes/Bad%20Name`)).status).toBe(400);
    expect(h.calls).toHaveLength(calls);
  });

  test('looks vectors up by ID, with their metadata and values', async () => {
    const ids = await viewer.get(`${base(northwind.id)}/indexes/docs-search/vectors`);
    expect(ids.status).toBe(200);
    expect(ids.body).toMatchObject({ totalCount: 24, nextCursor: null });
    expect(ids.body.ids).toContain('doc-billing-refunds-en');
    // Looking up is a read, though Cloudflare's endpoint is a POST: a viewer may do it.
    const res = await viewer.post(`${base(northwind.id)}/indexes/docs-search/lookup`, { ids: ['doc-billing-refunds-en', 'doc-billing-refunds-en', 'no-such-vector'] });
    expect(res.status).toBe(200);
    expect(res.body.vectors).toHaveLength(1);
    expect(res.body.vectors[0]).toMatchObject({ id: 'doc-billing-refunds-en', namespace: 'en', metadata: { lang: 'en', url: 'https://help.northwind.example/en/billing/refunds' } });
    expect(res.body.vectors[0].values).toHaveLength(768);
    expect(h.calls.at(-1)).toMatchObject({ method: 'POST', path: `/accounts/${northwind.id}/vectorize/v2/indexes/docs-search/get_by_ids`, body: { ids: ['doc-billing-refunds-en', 'no-such-vector'] } });
    expect((await viewer.post(`${base(northwind.id)}/indexes/docs-search/lookup`, { ids: [] })).status).toBe(400);
    expect((await viewer.post(`${base(northwind.id)}/indexes/docs-search/lookup`, { ids: Array.from({ length: 21 }, (_, i) => `v${i}`) })).status).toBe(400);
    expect((await viewer.post(`${base(northwind.id)}/indexes/docs-search/lookup`, { ids: ['x'.repeat(65)] })).status).toBe(400);
    expect(h.audits('vectorize.lookup')).toHaveLength(0);
  });

  test('validates a new index before Cloudflare sees it', async () => {
    const before = h.writes('/vectorize').length;
    const url = `${base(northwind.id)}/indexes`;
    expect((await viewer.post(url, { name: 'faq', source: 'custom', dimensions: 384, metric: 'cosine' })).status).toBe(403);
    expect((await operator.post(url, { name: 'faq', source: 'custom', dimensions: 384, metric: 'cosine' })).status).toBe(403);
    const bad = await admin.post(url, { name: 'FAQ index', source: 'custom', dimensions: 4096, metric: 'manhattan' });
    expect(bad.status).toBe(400);
    expect(bad.body.issues.map((issue: any) => issue.path)).toEqual(expect.arrayContaining(['name', 'dimensions', 'metric']));
    const incomplete = await admin.post(url, { name: 'faq', source: 'preset' });
    expect(incomplete.body.issues).toEqual([expect.objectContaining({ path: 'preset', params: { key: 'required' } })]);
    expect((await admin.post(url, { name: 'faq', source: 'custom', dimensions: 384, metric: 'cosine', surprise: true })).status).toBe(400);
    expect(h.writes('/vectorize')).toHaveLength(before);
  });

  test('creates indexes from dimensions or a preset model', async () => {
    const custom = await admin.post(`${base(northwind.id)}/indexes`, { name: 'faq-answers', description: 'FAQ answers', source: 'custom', dimensions: 384, metric: 'euclidean' });
    expect(custom.status).toBe(201);
    expect(custom.body.index).toMatchObject({ name: 'faq-answers', dimensions: 384, metric: 'euclidean', vectorCount: 0, description: 'FAQ answers' });
    created.push('faq-answers');
    expect(h.writes('/vectorize/v2/indexes').at(-1)).toMatchObject({ method: 'POST', body: { name: 'faq-answers', description: 'FAQ answers', config: { dimensions: 384, metric: 'euclidean' } } });
    expect(h.audits('vectorize.index.create').at(-1)).toMatchObject({ status: 'ok', summary: 'Created Vectorize index faq-answers (384 dimensions, euclidean)' });

    const preset = await admin.post(`${base(northwind.id)}/indexes`, { name: 'support-tickets', source: 'preset', preset: '@cf/baai/bge-large-en-v1.5', dimensions: 12 });
    expect(preset.body.index).toMatchObject({ dimensions: 1024, metric: 'cosine', preset: '@cf/baai/bge-large-en-v1.5' });
    created.push('support-tickets');
    expect(h.writes('/vectorize/v2/indexes').at(-1)!.body.config).toEqual({ preset: '@cf/baai/bge-large-en-v1.5' });

    const duplicate = await admin.post(`${base(northwind.id)}/indexes`, { name: 'docs-search', source: 'custom', dimensions: 8, metric: 'cosine' });
    expect(duplicate.status).toBe(502);
    expect(duplicate.body.error).toContain('already exists');
    expect(h.audits('vectorize.index.create').at(-1)).toMatchObject({ status: 'error' });
  });

  test('metadata indexes are added and removed', async () => {
    const url = `${base(northwind.id)}/indexes/docs-search/metadata`;
    expect((await viewer.post(url, { propertyName: 'title', indexType: 'string' })).status).toBe(403);
    expect((await admin.post(url, { propertyName: '', indexType: 'date' })).status).toBe(400);
    const added = await admin.post(url, { propertyName: 'title', indexType: 'string' });
    expect(added.status).toBe(201);
    expect(added.body.mutationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.writes('/metadata_index/create').at(-1)!.body).toEqual({ propertyName: 'title', indexType: 'string' });
    expect((await admin.post(url, { propertyName: 'title', indexType: 'string' })).status).toBe(502);

    expect((await viewer.del(`${url}/title`)).status).toBe(403);
    expect((await admin.del(`${url}/title`)).status).toBe(200);
    expect((await admin.del(`${url}/url`)).status).toBe(200);
    expect(h.writes('/metadata_index/delete').at(-1)!.body).toEqual({ propertyName: 'url' });
    expect(h.audits('vectorize.metadata.delete').at(-1)!.summary).toContain('url');
    expect((await viewer.get(`${base(northwind.id)}/indexes/docs-search`)).body.metadataIndexes.map((m: any) => m.propertyName)).toEqual(['lang', 'updated']);
  });

  test('deletes an index', async () => {
    const name = created.pop()!;
    expect((await viewer.del(`${base(northwind.id)}/indexes/${name}`)).status).toBe(403);
    expect((await admin.del(`${base(northwind.id)}/indexes/${name}`)).status).toBe(204);
    expect(h.audits('vectorize.index.delete').at(-1)!.summary).toBe(`Deleted Vectorize index ${name} with 0 vectors`);
    expect((await admin.del(`${base(northwind.id)}/indexes/${name}`)).status).toBe(404);
  });
});
