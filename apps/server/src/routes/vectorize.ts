import { CreateVectorizeIndexSchema, CreateVectorizeMetadataIndexSchema, VectorizeLookupSchema, type VectorizeIndexDetail } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, assertPathSegment } from '../services/dev-platform';
import {
  createIndex, createMetadataIndex, deleteIndex, deleteMetadataIndex, getIndex, getVectors, indexName, listMetadataIndexes, listVectorIds, vectorizeOverview,
} from '../services/vectorize';
import { actorFrom } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Vectorize — `/api/accounts/:accountId/vectorize`
//
//   GET                                       { available, indexes } | { available: false, message }
//   POST   /indexes                           { index }
//   GET    /indexes/:name                     { index, metadataIndexes }
//   DELETE /indexes/:name                     irreversible: every vector goes with it
//   POST   /indexes/:name/metadata            { metadataIndex, mutationId }
//   DELETE /indexes/:name/metadata/:property  { mutationId }
//   GET    /indexes/:name/vectors?cursor=     { ids, totalCount, nextCursor }
//   POST   /indexes/:name/lookup              { vectors }        { ids }: a read, sent as POST like Cloudflare's
//
// Vectorize is a Developer Platform binding, so writes need `platform:write` on the account. Looking vectors up reads
// stored data, as reading a KV value does, and needs only read access.
// ---------------------------------------------------------------------------------------

const WRITE = 'platform:write' as const;

export const vectorizeRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => c.json(await vectorizeOverview(await accountFromRequest(c))))

  .post('/indexes', jsonBody(CreateVectorizeIndexSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json({ index: await createIndex(ctx, actorFrom(c), c.req.valid('json')) }, 201);
  })

  .get('/indexes/:name', async (c) => {
    const ctx = await accountFromRequest(c);
    const name = indexName(c.req.param('name'));
    const [index, metadataIndexes] = await Promise.all([getIndex(ctx, name), listMetadataIndexes(ctx, name)]);
    return c.json({ index, metadataIndexes } satisfies VectorizeIndexDetail);
  })

  .delete('/indexes/:name', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    await deleteIndex(ctx, actorFrom(c), indexName(c.req.param('name')));
    return c.body(null, 204);
  })

  .post('/indexes/:name/metadata', jsonBody(CreateVectorizeMetadataIndexSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    return c.json(await createMetadataIndex(ctx, actorFrom(c), indexName(c.req.param('name')), c.req.valid('json')), 201);
  })

  .delete('/indexes/:name/metadata/:property', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const property = assertPathSegment('property', c.req.param('property'));
    return c.json(await deleteMetadataIndex(ctx, actorFrom(c), indexName(c.req.param('name')), property));
  })

  .get('/indexes/:name/vectors', async (c) => {
    const ctx = await accountFromRequest(c);
    const cursor = c.req.query('cursor') || undefined;
    return c.json(await listVectorIds(ctx, indexName(c.req.param('name')), cursor ? assertPathSegment('cursor', cursor) : undefined));
  })

  .post('/indexes/:name/lookup', jsonBody(VectorizeLookupSchema), async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ vectors: await getVectors(ctx, indexName(c.req.param('name')), c.req.valid('json').ids) });
  });
