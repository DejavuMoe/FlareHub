import type {
  CreateVectorizeIndexInput, CreateVectorizeMetadataIndexInput, VectorizeIndex, VectorizeMetadataIndex, VectorizeOverview, VectorizeVector, VectorizeVectorIds,
} from '@flarehub/shared';
import {
  CreateVectorizeIndexSchema, CreateVectorizeMetadataIndexSchema, VECTORIZE_INDEX_NAME, VECTORIZE_METADATA_TYPES, VECTORIZE_METRICS, VECTORIZE_PRESETS,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, assertPathSegment, auditedWrite, type AccountContext } from './dev-platform';
import { mapLimited, unavailable } from './dev-products';
import type { Actor } from './zone-context';

/**
 * Vectorize v2 indexes (`/accounts/{account_id}/vectorize/v2/indexes`): the indexes with their vector counts, their
 * metadata indexes, and a lookup of stored vectors by ID. FlareHub does not embed or insert anything; that is the
 * application's job.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const int = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value: unknown): Raw | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null);
const oneOf = <T extends string>(values: readonly T[], value: unknown): T | null => ((values as readonly unknown[]).includes(value) ? (value as T) : null);

export function serializeIndex(raw: unknown, info: Raw | null = null): VectorizeIndex | null {
  const r = obj(raw);
  const name = r && str(r.name);
  if (!r || !name) return null;
  const config = obj(r.config) ?? {};
  return {
    name,
    description: str(r.description),
    dimensions: int(config.dimensions) ?? int(info?.dimensions),
    metric: oneOf(VECTORIZE_METRICS, config.metric),
    preset: oneOf(VECTORIZE_PRESETS, config.preset),
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
    vectorCount: info ? int(info.vectorCount) : null,
    processedUpTo: info ? str(info.processedUpToDatetime) : null,
  };
}

/** A path's index name, checked against Cloudflare's rule before it is sent anywhere. */
export function indexName(value: string | undefined): string {
  const name = assertPathSegment('index', value);
  if (!VECTORIZE_INDEX_NAME.test(name)) throw new ApiError(400, 'Invalid Vectorize index name');
  return name;
}

const indexesPath = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/vectorize/v2/indexes${suffix}`);
const indexPath = (ctx: AccountContext, name: string, suffix = '') => indexesPath(ctx, `/${encodeURIComponent(name)}${suffix}`);
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
/** Vector counts are read for this many indexes of a list; the rest show theirs when opened. */
const INFO_FOR = 50;

async function readInfo(ctx: AccountContext, name: string): Promise<Raw | null> {
  try {
    return obj((await cfFetch<unknown>(ctx.auth, indexPath(ctx, name, '/info'), { priority: ctx.priority })).result);
  } catch {
    return null;
  }
}

function notFound(err: unknown): never {
  if (err instanceof CloudflareApiError && (err.status === 404 || err.status === 410)) throw new ApiError(404, 'Vectorize index not found');
  throw err;
}

export async function listIndexes(ctx: AccountContext): Promise<VectorizeIndex[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, indexesPath(ctx), { priority: ctx.priority });
  const raw = (Array.isArray(res.result) ? res.result : []).filter((item) => str(obj(item)?.name));
  const infos = await mapLimited(raw, 5, (item, index) => (index < INFO_FOR ? readInfo(ctx, String(obj(item)!.name)) : Promise.resolve(null)));
  return raw.map((item, index) => serializeIndex(item, infos[index] ?? null)).filter((item): item is VectorizeIndex => item !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The account's indexes, or why it cannot use Vectorize. */
export async function vectorizeOverview(ctx: AccountContext): Promise<VectorizeOverview> {
  try {
    return { available: true, indexes: await listIndexes(ctx) };
  } catch (err) {
    return unavailable(ctx, err);
  }
}

export async function getIndex(ctx: AccountContext, name: string): Promise<VectorizeIndex> {
  try {
    const [res, info] = await Promise.all([cfFetch<unknown>(ctx.auth, indexPath(ctx, name), { priority: ctx.priority }), readInfo(ctx, name)]);
    const index = serializeIndex(res.result, info);
    if (index) return index;
  } catch (err) {
    notFound(err);
  }
  throw new ApiError(404, 'Vectorize index not found');
}

export async function listMetadataIndexes(ctx: AccountContext, name: string): Promise<VectorizeMetadataIndex[]> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, indexPath(ctx, name, '/metadata_index/list'), { priority: ctx.priority });
    const list = obj(res.result)?.metadataIndexes;
    return (Array.isArray(list) ? list : []).flatMap((item) => {
      const propertyName = str(obj(item)?.propertyName);
      const indexType = oneOf(VECTORIZE_METADATA_TYPES, obj(item)?.indexType);
      return propertyName && indexType ? [{ propertyName, indexType }] : [];
    }).sort((a, b) => a.propertyName.localeCompare(b.propertyName));
  } catch (err) {
    return notFound(err);
  }
}

export async function createIndex(ctx: AccountContext, actor: Actor, input: CreateVectorizeIndexInput): Promise<VectorizeIndex> {
  const parsed = CreateVectorizeIndexSchema.parse(input);
  const config = parsed.source === 'preset' ? { preset: parsed.preset } : { dimensions: parsed.dimensions, metric: parsed.metric };
  const shape = parsed.source === 'preset' ? `preset ${parsed.preset}` : `${parsed.dimensions} dimensions, ${parsed.metric}`;
  return auditedWrite(
    { actor, action: 'vectorize.index.create', targetScope: scope(ctx), summary: `Created Vectorize index ${parsed.name} (${shape})`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, indexesPath(ctx), {
        priority: ctx.priority, method: 'POST', body: { name: parsed.name, config, ...(parsed.description ? { description: parsed.description } : {}) },
      });
      const index = serializeIndex(res.result, { vectorCount: 0 });
      if (!index) throw new ApiError(502, 'Cloudflare did not return the new index');
      return index;
    }
  );
}

/** Irreversible: the index and every vector in it are gone. */
export async function deleteIndex(ctx: AccountContext, actor: Actor, name: string): Promise<void> {
  const current = await getIndex(ctx, name);
  const count = current.vectorCount === null ? 'unknown number of' : String(current.vectorCount);
  await auditedWrite(
    { actor, action: 'vectorize.index.delete', targetScope: scope(ctx), summary: `Deleted Vectorize index ${name} with ${count} vectors`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, indexPath(ctx, name), { priority: ctx.priority, method: 'DELETE' }).catch(notFound)
  );
}

/** Applied asynchronously by Cloudflare: the answer carries the mutation that will apply it. */
export async function createMetadataIndex(ctx: AccountContext, actor: Actor, name: string, input: CreateVectorizeMetadataIndexInput) {
  const parsed = CreateVectorizeMetadataIndexSchema.parse(input);
  return auditedWrite(
    { actor, action: 'vectorize.metadata.create', targetScope: scope(ctx), summary: `Vectorize index ${name}: indexed metadata property ${parsed.propertyName} (${parsed.indexType})`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, indexPath(ctx, name, '/metadata_index/create'), { priority: ctx.priority, method: 'POST', body: parsed }).catch(notFound);
      return { metadataIndex: parsed, mutationId: str(obj(res.result)?.mutationId) };
    }
  );
}

export async function deleteMetadataIndex(ctx: AccountContext, actor: Actor, name: string, propertyName: string) {
  return auditedWrite(
    { actor, action: 'vectorize.metadata.delete', targetScope: scope(ctx), summary: `Vectorize index ${name}: removed the metadata index on ${propertyName}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, indexPath(ctx, name, '/metadata_index/delete'), { priority: ctx.priority, method: 'POST', body: { propertyName } }).catch(notFound);
      return { mutationId: str(obj(res.result)?.mutationId) };
    }
  );
}

/** Stored vectors with their metadata; IDs that do not exist are simply missing from the answer. */
export async function getVectors(ctx: AccountContext, name: string, ids: string[]): Promise<VectorizeVector[]> {
  const res = await cfFetch<unknown>(ctx.auth, indexPath(ctx, name, '/get_by_ids'), { priority: ctx.priority, method: 'POST', body: { ids } }).catch(notFound);
  return (Array.isArray(res.result) ? res.result : []).flatMap((item) => {
    const r = obj(item);
    const id = r && str(r.id);
    if (!r || !id) return [];
    return [{
      id, namespace: str(r.namespace), metadata: obj(r.metadata),
      values: Array.isArray(r.values) ? r.values.filter((value): value is number => typeof value === 'number') : [],
    }];
  });
}

/** A page of vector IDs, to pick from before looking vectors up. */
export async function listVectorIds(ctx: AccountContext, name: string, cursor?: string): Promise<VectorizeVectorIds> {
  const res = await cfFetch<unknown>(ctx.auth, indexPath(ctx, name, '/list'), { priority: ctx.priority, query: { count: 50, cursor } }).catch(notFound);
  const r = obj(res.result) ?? {};
  const vectors = Array.isArray(r.vectors) ? r.vectors : [];
  return {
    ids: vectors.map((vector) => str(obj(vector)?.id)).filter((id): id is string => id !== null),
    totalCount: int(r.totalCount),
    nextCursor: r.isTruncated === true ? str(r.nextCursor) : null,
  };
}
