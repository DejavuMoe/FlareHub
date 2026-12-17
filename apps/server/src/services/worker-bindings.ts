import {
  EDITABLE_BINDING_TYPES, type BindingResources, type BindingResourceSection, type DurableObjectItem, type DurableObjectNamespace,
  type DurableObjectNamespacePage, type DurableObjectPage, type WorkerBindingParsed, DO_NAMESPACES_PAGE_SIZE,
  DO_OBJECTS_MAX_LIMIT, DO_OBJECTS_MIN_LIMIT,
} from '@flarehub/shared';
import { cfFetch, CloudflareApiError, type CfResultInfo } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { getWorkerSettings, listWorkers, patchBindings, rawWorkerSettings } from './compute';
import { accountPath, auditedWrite, seg, type AccountContext } from './dev-platform';
import { mapLimited, withoutEcho } from './dev-products';
import { listConfigs } from './hyperdrive';
import { listQueueNames } from './queues';
import { listSecrets, secretsStoreOverview } from './secrets-store';
import { listD1Databases, listKvNamespaces, listR2Buckets } from './storage';
import type { Actor } from './zone-context';

/**
 * The bindings editor of a Worker, the resources its pickers offer, and the account's Durable Object namespaces.
 *
 * A binding is changed through `PATCH …/workers/scripts/{script_name}/settings` with the full `bindings` array: the
 * binding being added or changed goes in full, every other one as `{ type: 'inherit', name }` (schema:
 * `workers_binding_kind_inherit`), so secrets and bindings FlareHub cannot read back keep their values. A secret that is
 * renamed without a new value is sent as `inherit` with `old_name`. Each change creates a new version and deploys it to
 * all traffic. Secret values are forwarded once and never returned, logged or audited.
 */

type Raw = Record<string, unknown>;
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {});
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const EDITABLE = new Set<string>(EDITABLE_BINDING_TYPES);

/** How audit summaries name a binding type. */
export const BINDING_TYPE_LABELS: Record<string, string> = {
  kv_namespace: 'KV namespace', d1: 'D1 database', r2_bucket: 'R2 bucket', queue: 'Queue', durable_object_namespace: 'Durable Object',
  service: 'Service', hyperdrive: 'Hyperdrive', vectorize: 'Vectorize index', ai: 'Workers AI', analytics_engine: 'Analytics Engine dataset',
  secrets_store_secret: 'Secrets Store secret', plain_text: 'text variable', json: 'JSON variable', secret_text: 'secret',
  browser: 'Browser Rendering', version_metadata: 'version metadata',
};

/** What a binding points at, for audit summaries (never a value: variables and secrets have no target). */
function targetOf(input: WorkerBindingParsed): string | null {
  switch (input.type) {
    case 'kv_namespace': return input.namespaceId;
    case 'd1': return input.databaseId;
    case 'r2_bucket': return input.jurisdiction ? `${input.bucketName} (${input.jurisdiction})` : input.bucketName;
    case 'queue': return input.queueName;
    case 'durable_object_namespace': return input.scriptName ? `${input.className} in ${input.scriptName}` : input.className;
    case 'service': return input.entrypoint ? `${input.service} (${input.entrypoint})` : input.service;
    case 'hyperdrive': return input.id;
    case 'vectorize': return input.indexName;
    case 'analytics_engine': return input.dataset;
    case 'secrets_store_secret': return input.secretName;
    default: return null;
  }
}

/** The binding as Cloudflare takes it (schema: `workers_binding_kind_*`). */
function toCloudflare(input: WorkerBindingParsed, existing: Raw | undefined): Raw {
  const { name } = input;
  switch (input.type) {
    case 'kv_namespace': return { type: input.type, name, namespace_id: input.namespaceId };
    case 'd1': return { type: input.type, name, database_id: input.databaseId };
    case 'r2_bucket': return { type: input.type, name, bucket_name: input.bucketName, ...(input.jurisdiction ? { jurisdiction: input.jurisdiction } : {}) };
    case 'queue': return { type: input.type, name, queue_name: input.queueName };
    case 'durable_object_namespace': return { type: input.type, name, class_name: input.className, ...(input.scriptName ? { script_name: input.scriptName } : {}) };
    case 'service': {
      // A legacy service environment is kept while the binding still points at the same Worker.
      const environment = existing?.type === 'service' && existing.service === input.service ? str(existing.environment) : null;
      return { type: input.type, name, service: input.service, ...(input.entrypoint ? { entrypoint: input.entrypoint } : {}), ...(environment ? { environment } : {}) };
    }
    case 'hyperdrive': return { type: input.type, name, id: input.id };
    case 'vectorize': return { type: input.type, name, index_name: input.indexName };
    case 'analytics_engine': return { type: input.type, name, dataset: input.dataset };
    case 'secrets_store_secret': return { type: input.type, name, store_id: input.storeId, secret_name: input.secretName };
    case 'plain_text': return { type: input.type, name, text: input.text };
    case 'json': return { type: input.type, name, json: JSON.parse(input.json) as unknown };
    case 'secret_text': return { type: input.type, name, text: input.text ?? '' };
    default: return { type: input.type, name };
  }
}

const currentBindings = (settings: Raw) => (Array.isArray(settings.bindings) ? settings.bindings : []).map(obj).filter((b) => typeof b.name === 'string' && b.name);
const inherit = (binding: Raw) => ({ type: 'inherit', name: binding.name });

/**
 * Adds a binding (no `previousName`) or replaces the binding named `previousName`, possibly under a new name. A secret
 * edited without a value keeps the one it has.
 */
export async function upsertWorkerBinding(ctx: AccountContext, actor: Actor, scriptName: string, input: WorkerBindingParsed) {
  const current = currentBindings(await rawWorkerSettings(ctx, scriptName));
  const editing = input.previousName ?? null;
  const existing = editing ? current.find((b) => b.name === editing) : undefined;
  if (editing && !existing) throw new ApiError(404, `Binding '${editing}' not found on Worker ${scriptName}`);
  if (existing && !EDITABLE.has(String(existing.type))) throw new ApiError(409, `'${editing}' is a ${String(existing.type)} binding, which FlareHub can show but not edit`);
  const clash = current.find((b) => b.name === input.name && b !== existing);
  if (clash) throw new ApiError(409, `A ${String(clash.type)} binding named '${input.name}' already exists on Worker ${scriptName}`);

  let next: Raw;
  if (input.type === 'secret_text' && !input.text) {
    if (existing?.type !== 'secret_text') throw new ApiError(400, 'Enter the secret value');
    next = input.name === existing.name ? inherit(existing) : { type: 'inherit', name: input.name, old_name: existing.name };
  } else {
    next = toCloudflare(input, existing);
  }
  const bindings = current.map((b) => (b === existing ? next : inherit(b)));
  if (!existing) bindings.push(next);

  const label = BINDING_TYPE_LABELS[input.type] ?? input.type;
  const target = targetOf(input);
  const renamed = existing && existing.name !== input.name ? ` (was ${String(existing.name)})` : '';
  const change = `${existing ? 'Updated' : 'Added'} ${label} binding ${input.name}${renamed}${target ? ` → ${target}` : ''}`;
  const summary = `${change} ${existing ? 'on' : 'to'} ${scriptName} (${ctx.name})`;
  const secretValue = input.type === 'secret_text' ? input.text : undefined;
  await auditedWrite(
    { actor, action: existing ? 'workers.binding.update' : 'workers.binding.create', targetScope: scope(ctx), summary, secret: ctx.auth.secret },
    () => withoutEcho([secretValue], () => patchBindings(ctx, scriptName, bindings, change)),
  );
  return getWorkerSettings(ctx, scriptName);
}

/** Removes one binding; every other binding is inherited unchanged. */
export async function deleteWorkerBinding(ctx: AccountContext, actor: Actor, scriptName: string, name: string) {
  const current = currentBindings(await rawWorkerSettings(ctx, scriptName));
  const target = current.find((b) => b.name === name);
  if (!target) throw new ApiError(404, `Binding '${name}' not found on Worker ${scriptName}`);
  if (!EDITABLE.has(String(target.type))) throw new ApiError(409, `'${name}' is a ${String(target.type)} binding, which FlareHub can show but not remove`);
  const label = BINDING_TYPE_LABELS[String(target.type)] ?? String(target.type);
  await auditedWrite(
    { actor, action: 'workers.binding.delete', targetScope: scope(ctx), summary: `Removed ${label} binding ${name} from ${scriptName} (${ctx.name})`, secret: ctx.auth.secret },
    () => patchBindings(ctx, scriptName, current.filter((b) => b !== target).map(inherit), `Removed ${label} binding ${name}`),
  );
  return getWorkerSettings(ctx, scriptName);
}

// =======================================================================================
// Resources for the pickers
// =======================================================================================

async function section<T>(ctx: AccountContext, read: () => Promise<T[]>): Promise<BindingResourceSection<T>> {
  try {
    return { available: true, items: await read() };
  } catch (err) {
    return { available: false, message: sanitizeUpstreamMessage(err, [ctx.auth.secret]) };
  }
}

/** Stores read for the secret picker; an account rarely has more than one. */
const SECRET_STORES_READ = 5;
const byName = <T extends { name: string }>(items: T[]) => items.sort((a, b) => a.name.localeCompare(b.name));

/**
 * Every resource a binding can point at, read side by side. A product the account cannot read (not enabled, missing
 * token permission) comes back unavailable without failing the others: its picker falls back to a text field.
 */
export async function bindingResources(ctx: AccountContext): Promise<BindingResources> {
  const [kv, d1, r2, queues, hyperdrive, vectorize, secrets, workers, durableObjects] = await Promise.all([
    section(ctx, async () => (await listKvNamespaces(ctx)).namespaces.map((ns) => ({ id: ns.id, title: ns.title })).sort((a, b) => a.title.localeCompare(b.title))),
    section(ctx, async () => byName((await listD1Databases(ctx)).databases.map((db) => ({ id: db.uuid, name: db.name })))),
    section(ctx, async () => byName((await listR2Buckets(ctx, { perPage: 1000 })).buckets.map((bucket) => ({ name: bucket.name })).filter((b) => b.name))),
    section(ctx, async () => byName(await listQueueNames(ctx))),
    section(ctx, async () => (await listConfigs(ctx)).map((config) => ({ id: config.id, name: config.name }))),
    section(ctx, async () => {
      const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, '/vectorize/v2/indexes'), { priority: ctx.priority });
      return byName((Array.isArray(res.result) ? res.result : []).map((raw) => ({ name: str(obj(raw).name) ?? '' })).filter((index) => index.name));
    }),
    section(ctx, async () => {
      const overview = await secretsStoreOverview(ctx);
      if (!overview.available) throw new ApiError(403, overview.message);
      const stores = overview.stores.slice(0, SECRET_STORES_READ);
      const lists = await mapLimited(stores, 3, (store) => listSecrets(ctx, store.id));
      return stores.flatMap((store, index) => (lists[index] ?? []).filter((secret) => secret.status !== 'deleted')
        .map((secret) => ({ storeId: store.id, storeName: store.name, name: secret.name })));
    }),
    section(ctx, async () => byName((await listWorkers(ctx)).scripts.map((script) => ({ name: script.id })).filter((w) => w.name))),
    section(ctx, async () => (await listDurableObjectNamespaces(ctx, 1, 1000)).namespaces),
  ]);
  return { kv, d1, r2, queues, hyperdrive, vectorize, secrets, workers, durableObjects };
}

// =======================================================================================
// Durable Objects (read-only)
// =======================================================================================

function serializeNamespace(raw: unknown): DurableObjectNamespace | null {
  const n = obj(raw);
  const id = str(n.id);
  if (!id) return null;
  return {
    id,
    name: str(n.name) ?? id,
    className: str(n.class),
    scriptName: str(n.script),
    useSqlite: typeof n.use_sqlite === 'boolean' ? n.use_sqlite : null,
  };
}

/** One page of the account's namespaces (`GET …/workers/durable_objects/namespaces`, `per_page` 1–1000). */
export async function listDurableObjectNamespaces(ctx: AccountContext, page: number, perPage = DO_NAMESPACES_PAGE_SIZE): Promise<DurableObjectNamespacePage> {
  const size = Math.max(1, Math.min(1000, Math.trunc(perPage)));
  const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, '/workers/durable_objects/namespaces'), {
    priority: ctx.priority,
    query: { page, per_page: size },
  });
  const batch = Array.isArray(res.result) ? res.result : [];
  const info = res.result_info as CfResultInfo | undefined;
  const hasMore = info?.total_pages != null ? page < info.total_pages : batch.length >= size;
  return {
    namespaces: batch.map(serializeNamespace).filter((ns): ns is DurableObjectNamespace => ns !== null),
    page,
    hasMore,
    totalCount: info?.total_count ?? null,
  };
}

/** One cursor page of a namespace's objects (`GET …/namespaces/{id}/objects`, `limit` 10–10000). */
export async function listDurableObjects(ctx: AccountContext, namespaceId: string, cursor: string | undefined, limit: number): Promise<DurableObjectPage> {
  const size = Math.max(DO_OBJECTS_MIN_LIMIT, Math.min(DO_OBJECTS_MAX_LIMIT, Math.trunc(limit)));
  const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, `/workers/durable_objects/namespaces/${seg('namespaceId', namespaceId)}/objects`), {
    priority: ctx.priority,
    query: { limit: size, cursor: cursor || undefined },
  }).catch((err: unknown) => {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Durable Object namespace not found');
    throw err;
  });
  const objects = (Array.isArray(res.result) ? res.result : []).map((raw): DurableObjectItem | null => {
    const o = obj(raw);
    const id = str(o.id);
    return id ? { id, hasStoredData: typeof o.hasStoredData === 'boolean' ? o.hasStoredData : null } : null;
  }).filter((item): item is DurableObjectItem => item !== null);
  const next = str(obj(res.result_info).cursor);
  return { objects, cursor: objects.length ? next : null };
}
