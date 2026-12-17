import { z } from 'zod';
import type { ProductUnavailable } from './hyperdrive';
import { formatted, keyed, pattern } from './validation';

/**
 * Worker bindings, the account's workers.dev subdomain and Durable Objects.
 *
 * Bindings are changed with `PATCH /accounts/{account_id}/workers/scripts/{script_name}/settings` (multipart `settings`
 * holding the full `bindings` array). FlareHub sends the binding being added or changed in full and every other one as
 * `{ type: 'inherit', name }`, so secrets and resources it does not touch keep their values without them ever passing
 * through FlareHub. Every such change creates a new Worker version and deploys it to all traffic.
 */

/** Binding types the editor can add and change. Any other type is listed read-only and kept as it is. */
export const EDITABLE_BINDING_TYPES = [
  'kv_namespace', 'd1', 'r2_bucket', 'queue', 'durable_object_namespace', 'service', 'hyperdrive', 'vectorize', 'ai',
  'analytics_engine', 'secrets_store_secret', 'plain_text', 'json', 'secret_text', 'browser', 'version_metadata',
] as const;
export type EditableBindingType = (typeof EDITABLE_BINDING_TYPES)[number];

/** Binding types that are plain variables or secrets (the "Variables and secrets" panel lists them). */
export const VARIABLE_BINDING_TYPES: readonly string[] = ['plain_text', 'json', 'secret_text'];

/** At most one binding of these types makes sense on a Worker (Cloudflare accepts several, but they are identical). */
export const SINGLETON_BINDING_TYPES: readonly EditableBindingType[] = ['ai', 'browser', 'version_metadata'];

/** R2 jurisdictions a binding may name (schema: `workers_binding_kind_r2_bucket.jurisdiction`); none = the default one. */
export const WORKER_R2_JURISDICTIONS = ['eu', 'fedramp', 'fedramp-high', 'us'] as const;
export type WorkerR2Jurisdiction = (typeof WORKER_R2_JURISDICTIONS)[number];

/** The binding name the Worker reads it by (`env.NAME`): a JavaScript identifier. */
export const BindingNameSchema = z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(128).regex(...pattern('varName'));
const id = z.string().trim().min(1, { message: 'Required', ...keyed('required') }).max(64);
const text = z.string().trim().min(1, { message: 'Required', ...keyed('required') }).max(255);
const Identifier = z.string().trim().min(1, { message: 'Required', ...keyed('required') }).max(128).regex(...pattern('varName'));
const WorkerName = z.string().trim().min(1, { message: 'Required', ...keyed('required') }).max(63).regex(...pattern('workerName'));
const optional = <T extends z.ZodType>(schema: T) => z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

const common = {
  name: BindingNameSchema,
  /** Name of the binding being edited; leave out to add a new binding. */
  previousName: BindingNameSchema.optional(),
};

const variants = [
  z.object({ ...common, type: z.literal('kv_namespace'), namespaceId: id }).strict(),
  z.object({ ...common, type: z.literal('d1'), databaseId: id }).strict(),
  z.object({ ...common, type: z.literal('r2_bucket'), bucketName: z.string().trim().min(3).max(63).regex(...pattern('r2Bucket')), jurisdiction: optional(z.enum(WORKER_R2_JURISDICTIONS)) }).strict(),
  z.object({ ...common, type: z.literal('queue'), queueName: z.string().trim().min(1, { message: 'Required', ...keyed('required') }).max(63).pipe(formatted('queueName')) }).strict(),
  z.object({ ...common, type: z.literal('durable_object_namespace'), className: Identifier, scriptName: optional(WorkerName) }).strict(),
  z.object({ ...common, type: z.literal('service'), service: WorkerName, entrypoint: optional(Identifier) }).strict(),
  z.object({ ...common, type: z.literal('hyperdrive'), id }).strict(),
  z.object({ ...common, type: z.literal('vectorize'), indexName: text }).strict(),
  z.object({ ...common, type: z.literal('ai') }).strict(),
  z.object({ ...common, type: z.literal('analytics_engine'), dataset: z.string().trim().min(1, { message: 'Required', ...keyed('required') }).max(255).regex(/^[A-Za-z0-9_]+$/, 'Use letters, digits and "_"') }).strict(),
  z.object({ ...common, type: z.literal('secrets_store_secret'), storeId: id, secretName: text }).strict(),
  z.object({ ...common, type: z.literal('plain_text'), text: z.string().max(65_536) }).strict(),
  /** JSON text; parsed by the server. */
  z.object({ ...common, type: z.literal('json'), json: z.string().max(65_536) }).strict(),
  /** Write-only. Empty while editing an existing secret keeps its value. */
  z.object({ ...common, type: z.literal('secret_text'), text: z.string().max(65_536).optional() }).strict(),
  z.object({ ...common, type: z.literal('browser') }).strict(),
  z.object({ ...common, type: z.literal('version_metadata') }).strict(),
] as const;

export const WorkerBindingInputSchema = z.discriminatedUnion('type', variants).superRefine((value, ctx) => {
  if (value.type === 'json') {
    try {
      JSON.parse(value.json);
    } catch {
      ctx.addIssue({ code: 'custom', path: ['json'], message: 'Expected JSON', ...keyed('json') });
    }
  }
  if (value.type === 'secret_text' && !value.previousName && !value.text) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: 'Enter the secret value', ...keyed('required') });
  }
});
export type WorkerBindingInput = z.input<typeof WorkerBindingInputSchema>;
export type WorkerBindingParsed = z.output<typeof WorkerBindingInputSchema>;

/** The account's `<subdomain>.workers.dev`: one DNS label (the same rule as a queue name). */
export const WorkersSubdomainSchema = z.object({
  subdomain: z.string().trim().toLowerCase().min(1, { message: 'Enter a subdomain', ...keyed('required') }).max(63).pipe(formatted('queueName')),
}).strict();
export type WorkersSubdomainInput = z.input<typeof WorkersSubdomainSchema>;

// ---------------------------------------------------------------------------------------
// Resources a binding can point at (pickers)
// ---------------------------------------------------------------------------------------

export type BindingResourceSection<T> = { available: true; items: T[] } | ProductUnavailable;

export interface BindingResources {
  kv: BindingResourceSection<{ id: string; title: string }>;
  d1: BindingResourceSection<{ id: string; name: string }>;
  r2: BindingResourceSection<{ name: string }>;
  queues: BindingResourceSection<{ id: string; name: string }>;
  hyperdrive: BindingResourceSection<{ id: string; name: string }>;
  vectorize: BindingResourceSection<{ name: string }>;
  secrets: BindingResourceSection<{ storeId: string; storeName: string; name: string }>;
  workers: BindingResourceSection<{ name: string }>;
  durableObjects: BindingResourceSection<DurableObjectNamespace>;
}

// ---------------------------------------------------------------------------------------
// Durable Objects (read-only)
// ---------------------------------------------------------------------------------------

/** `GET …/workers/durable_objects/namespaces`: `per_page` 1–1000. */
export const DO_NAMESPACES_PAGE_SIZE = 100;
/** `GET …/namespaces/{id}/objects`: `limit` 10–10000 (default 1000). */
export const DO_OBJECTS_PAGE_SIZE = 100;
export const DO_OBJECTS_MIN_LIMIT = 10;
export const DO_OBJECTS_MAX_LIMIT = 10_000;

export interface DurableObjectNamespace {
  id: string;
  name: string;
  className: string | null;
  scriptName: string | null;
  /** SQLite-backed storage (true) or the key-value storage backend (false); null when Cloudflare does not say. */
  useSqlite: boolean | null;
}

export interface DurableObjectNamespacePage {
  namespaces: DurableObjectNamespace[];
  page: number;
  hasMore: boolean;
  totalCount: number | null;
}

export interface DurableObjectItem {
  id: string;
  hasStoredData: boolean | null;
}

export interface DurableObjectPage {
  objects: DurableObjectItem[];
  /** Pass back to read the next page; null at the end. */
  cursor: string | null;
}
