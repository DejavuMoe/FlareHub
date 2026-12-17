import type { DemoAccount } from './data';
import { fail, ok, route } from './router';
import { clone, daysAgo, hoursAgo, newUuid, nowIso, rng, uuid } from './util';

// ---------------------------------------------------------------------------------------
// Vectorize v2 indexes (`/accounts/{account_id}/vectorize/v2/indexes`). Vector values are derived from their ID, so
// they cost nothing until looked up. Metadata index changes answer with a mutation ID, as Cloudflare applies them
// asynchronously (the fake applies them at once). Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface Vector {
  id: string;
  namespace?: string;
  metadata: Record<string, unknown>;
}

interface Index {
  name: string;
  description?: string;
  config: { dimensions: number; metric: string; preset?: string };
  created_on: string;
  modified_on: string;
  metadata: Array<{ propertyName: string; indexType: string }>;
  vectors: Vector[];
  processed: string;
  mutation: string;
}

const store = new Map<string, Index[]>();
const NAME = /^([a-z]+[a-z0-9_-]*[a-z0-9]+)$/;
const METRICS = ['cosine', 'euclidean', 'dot-product'];
const PRESETS: Record<string, { dimensions: number; metric: string }> = {
  '@cf/baai/bge-small-en-v1.5': { dimensions: 384, metric: 'cosine' },
  '@cf/baai/bge-base-en-v1.5': { dimensions: 768, metric: 'cosine' },
  '@cf/baai/bge-large-en-v1.5': { dimensions: 1024, metric: 'cosine' },
  'openai/text-embedding-ada-002': { dimensions: 1536, metric: 'cosine' },
  'cohere/embed-multilingual-v2.0': { dimensions: 768, metric: 'cosine' },
};
const MAX_METADATA_INDEXES = 10;

const DOCS = ['getting-started', 'billing/invoices', 'billing/refunds', 'orders/tracking', 'orders/returns', 'account/password', 'account/two-factor',
  'shipping/international', 'shipping/rates', 'api/authentication', 'api/webhooks', 'api/rate-limits'];

function index(account: DemoAccount, name: string, config: Index['config'], age: number, vectors: Vector[], metadata: Index['metadata'] = [], description?: string): Index {
  return {
    name, config, created_on: daysAgo(age), modified_on: daysAgo(Math.max(0, age - 20)), metadata, vectors,
    processed: hoursAgo(3), mutation: uuid(`vectorize:${account.id}:${name}`), ...(description ? { description } : {}),
  };
}

function indexesOf(account: DemoAccount): Index[] {
  let indexes = store.get(account.id);
  if (!indexes) {
    indexes = [];
    if (account.key === 'northwind') {
      const docs = DOCS.flatMap((slug, i) => ['en', 'de'].map((lang) => ({
        id: `doc-${slug.replace('/', '-')}-${lang}`, namespace: lang,
        metadata: { url: `https://help.northwind.example/${lang}/${slug}`, title: slug.split('/').pop()!.replace(/-/g, ' '), lang, updated: 1_760_000_000 + i * 86_400 },
      })));
      const products = Array.from({ length: 18 }, (_, i) => ({ id: `sku-${String(4100 + i * 7)}`, metadata: { category: ['tea', 'coffee', 'spices'][i % 3]!, price: 4 + (i % 9) * 1.5 } }));
      indexes.push(
        index(account, 'docs-search', { dimensions: 768, metric: 'cosine', preset: '@cf/baai/bge-base-en-v1.5' }, 120, docs,
          [{ propertyName: 'lang', indexType: 'string' }, { propertyName: 'updated', indexType: 'number' }, { propertyName: 'url', indexType: 'string' }],
          'Help center articles in English and German'),
        index(account, 'product-recs', { dimensions: 256, metric: 'dot-product' }, 45, products, [{ propertyName: 'category', indexType: 'string' }], 'Similar products for the storefront'),
      );
    } else if (account.key === 'aurora') {
      indexes.push(index(account, 'image-tags', { dimensions: 512, metric: 'euclidean' }, 20,
        ['hero-01', 'hero-02', 'team-03'].map((id) => ({ id, metadata: { album: 'press-kit' } }))));
    }
    store.set(account.id, indexes);
  }
  return indexes;
}

const listed = ({ metadata: _metadata, vectors: _vectors, processed: _processed, mutation: _mutation, ...rest }: Index) => clone(rest);

function find(account: DemoAccount, name: string): Index {
  const found = indexesOf(account).find((item) => item.name === name);
  if (!found) fail(404, 3000, `vectorize.index.not_found: index ${name} does not exist`);
  return found;
}

/** Deterministic unit-length values for a vector. */
function values(indexName: string, id: string, dimensions: number): number[] {
  const next = rng(`vector:${indexName}:${id}`);
  const raw = Array.from({ length: dimensions }, () => next() * 2 - 1);
  const norm = Math.sqrt(raw.reduce((sum, value) => sum + value * value, 0)) || 1;
  return raw.map((value) => Math.round((value / norm) * 1e6) / 1e6);
}

function mutate(item: Index) {
  item.mutation = newUuid('vectorize-mutation');
  item.processed = nowIso();
  item.modified_on = nowIso();
  return { mutationId: item.mutation };
}

export function registerVectorizeRoutes(): void {
  route('GET', '/accounts/:accountId/vectorize/v2/indexes', (req) => indexesOf(req.account).map(listed));

  route('POST', '/accounts/:accountId/vectorize/v2/indexes', (req) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    if (typeof body.name !== 'string' || !NAME.test(body.name)) fail(400, 3001, 'vectorize.index.invalid_name: names use lowercase letters, digits, - and _');
    if (indexesOf(req.account).some((item) => item.name === body.name)) fail(409, 3002, `vectorize.index.duplicate_name: an index named ${body.name} already exists`);
    const config = body.config && typeof body.config === 'object' ? body.config : {};
    let shape: Index['config'];
    if (config.preset !== undefined) {
      const preset = PRESETS[String(config.preset)];
      if (!preset) fail(400, 3003, 'vectorize.index.invalid_config: unknown preset');
      shape = { ...preset, preset: String(config.preset) };
    } else {
      if (!Number.isInteger(config.dimensions) || config.dimensions < 1 || config.dimensions > 1536) fail(400, 3003, 'vectorize.index.invalid_config: dimensions must be between 1 and 1536');
      if (!METRICS.includes(config.metric)) fail(400, 3003, 'vectorize.index.invalid_config: metric must be cosine, euclidean or dot-product');
      shape = { dimensions: config.dimensions, metric: config.metric };
    }
    const created: Index = {
      name: body.name, config: shape, created_on: nowIso(), modified_on: nowIso(), metadata: [], vectors: [],
      processed: nowIso(), mutation: newUuid('vectorize-mutation'), ...(typeof body.description === 'string' && body.description ? { description: body.description } : {}),
    };
    indexesOf(req.account).push(created);
    return listed(created);
  });

  route('GET', '/accounts/:accountId/vectorize/v2/indexes/:name', (req) => listed(find(req.account, req.params.name!)));

  route('DELETE', '/accounts/:accountId/vectorize/v2/indexes/:name', (req) => {
    const list = indexesOf(req.account);
    list.splice(list.indexOf(find(req.account, req.params.name!)), 1);
    return null;
  });

  route('GET', '/accounts/:accountId/vectorize/v2/indexes/:name/info', (req) => {
    const item = find(req.account, req.params.name!);
    return { dimensions: item.config.dimensions, vectorCount: item.vectors.length, processedUpToDatetime: item.processed, processedUpToMutation: item.mutation };
  });

  route('GET', '/accounts/:accountId/vectorize/v2/indexes/:name/metadata_index/list', (req) => ({ metadataIndexes: clone(find(req.account, req.params.name!).metadata) }));

  route('POST', '/accounts/:accountId/vectorize/v2/indexes/:name/metadata_index/create', (req) => {
    const item = find(req.account, req.params.name!);
    const { propertyName, indexType } = (req.body ?? {}) as { propertyName?: unknown; indexType?: unknown };
    if (typeof propertyName !== 'string' || !propertyName) fail(400, 3010, 'vectorize.metadata_index.invalid: propertyName is required');
    if (!['string', 'number', 'boolean'].includes(String(indexType))) fail(400, 3010, 'vectorize.metadata_index.invalid: indexType must be string, number or boolean');
    if (item.metadata.some((entry) => entry.propertyName === propertyName)) fail(409, 3011, `vectorize.metadata_index.duplicate: ${propertyName} is already indexed`);
    if (item.metadata.length >= MAX_METADATA_INDEXES) fail(400, 3012, `vectorize.metadata_index.limit: an index can have at most ${MAX_METADATA_INDEXES} metadata indexes`);
    item.metadata.push({ propertyName, indexType: String(indexType) });
    return mutate(item);
  });

  route('POST', '/accounts/:accountId/vectorize/v2/indexes/:name/metadata_index/delete', (req) => {
    const item = find(req.account, req.params.name!);
    const propertyName = req.body?.propertyName;
    const at = item.metadata.findIndex((entry) => entry.propertyName === propertyName);
    if (at < 0) fail(404, 3013, `vectorize.metadata_index.not_found: ${String(propertyName)} is not indexed`);
    item.metadata.splice(at, 1);
    return mutate(item);
  });

  route('POST', '/accounts/:accountId/vectorize/v2/indexes/:name/get_by_ids', (req) => {
    const item = find(req.account, req.params.name!);
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) fail(400, 3020, 'vectorize.get_by_ids.invalid: ids must be a list of strings');
    return ok(item.vectors.filter((vector) => ids.includes(vector.id)).map((vector) => ({
      id: vector.id, namespace: vector.namespace ?? null, metadata: clone(vector.metadata), values: values(item.name, vector.id, item.config.dimensions),
    })));
  });

  route('GET', '/accounts/:accountId/vectorize/v2/indexes/:name/list', (req) => {
    const item = find(req.account, req.params.name!);
    const count = Math.min(1000, Math.max(1, Number(req.query.get('count')) || 100));
    const start = Number(req.query.get('cursor')?.replace(/^c/, '')) || 0;
    const slice = item.vectors.slice(start, start + count);
    const more = start + count < item.vectors.length;
    return {
      count: slice.length, totalCount: item.vectors.length, isTruncated: more, nextCursor: more ? `c${start + count}` : null,
      cursorExpirationTimestamp: more ? new Date(Date.now() + 3_600_000).toISOString() : null, vectors: slice.map((vector) => ({ id: vector.id })),
    };
  });
}
