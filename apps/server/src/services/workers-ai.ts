import type { AiAuthor, AiCatalog, AiFinetune, AiModel, AiModelPrice, AiModelQuery, AiModelSchema, AiTask } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { productRefusal } from './ai-common';
import { accountPath, type AccountContext } from './dev-platform';

/**
 * The Workers AI model catalogue of an account (`/accounts/{account_id}/ai/...`): models with their task, author,
 * capabilities and prices, the tasks and authors to filter by, the account's fine-tunes, and each model's input and
 * output JSON schema. Read-only: nothing here runs a model.
 *
 * Cloudflare's schema leaves the shape of models, tasks and authors open (`object`), so every field is read
 * defensively: models carry `name`, `description`, `task { id, name, description }`, `tags`, `created_at` and a
 * `properties` list of `{ property_id, value }` (context window, price, function calling, LoRA, beta, deprecation,
 * info and terms links).
 */

type Raw = Record<string, unknown>;
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {});
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const truthy = (value: unknown) => value === true || value === 'true' || value === 1;

const aiPath = (ctx: AccountContext, suffix: string) => accountPath(ctx, `/ai${suffix}`);
const PER_PAGE = 100;
const MAX_PAGES = 10;

function prices(value: unknown): AiModelPrice[] {
  return list(value).map(obj).flatMap((p) => {
    const price = typeof p.price === 'number' ? p.price : Number(p.price);
    const unit = str(p.unit);
    return unit && Number.isFinite(price) ? [{ unit, price, currency: str(p.currency) ?? 'USD' }] : [];
  });
}

export function serializeModel(raw: unknown, now = Date.now()): AiModel | null {
  const r = obj(raw);
  const name = str(r.name);
  if (!name) return null;
  const properties = list(r.properties).map(obj).filter((p) => str(p.property_id));
  const prop = (id: string) => properties.find((p) => p.property_id === id)?.value;
  const task = obj(r.task);
  const contextWindow = Number(prop('context_window') ?? prop('max_total_tokens'));
  const deprecationDate = str(prop('planned_deprecation_date'));
  const parts = name.split('/');
  return {
    id: str(r.id) ?? name,
    name,
    author: parts.length >= 3 ? parts[1]! : null,
    description: str(r.description) ?? '',
    task: str(task.name) ? { id: str(task.id), name: str(task.name)!, description: str(task.description) } : null,
    createdAt: str(r.created_at),
    tags: list(r.tags).filter((tag): tag is string => typeof tag === 'string'),
    contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : null,
    functionCalling: truthy(prop('function_calling')),
    lora: truthy(prop('lora')),
    beta: truthy(prop('beta')),
    deprecationDate,
    deprecated: deprecationDate !== null && Date.parse(deprecationDate) <= now,
    pricing: prices(prop('price')),
    infoUrl: str(prop('info')),
    termsUrl: str(prop('terms')),
    properties: properties.map((p) => ({ id: String(p.property_id), value: typeof p.value === 'string' ? p.value : JSON.stringify(p.value) })),
  };
}

function serializeTask(raw: unknown): AiTask | null {
  const r = obj(raw);
  const name = str(r.name);
  return name ? { id: str(r.id), name, description: str(r.description) } : null;
}

function serializeAuthor(raw: unknown): AiAuthor | null {
  const r = obj(raw);
  const name = str(r.name);
  return name ? { name, description: str(r.description) } : null;
}

function serializeFinetune(raw: unknown): AiFinetune | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  return { id, name: str(r.name) ?? id, model: str(r.model) ?? '', description: str(r.description), createdAt: str(r.created_at), modifiedAt: str(r.modified_at) };
}

const present = <T>(value: T | null): value is T => value !== null;

/** Every model matching the filters, across pages. */
export async function searchModels(ctx: AccountContext, query: AiModelQuery = {}): Promise<AiModel[]> {
  const models: AiModel[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await cfFetch<unknown[]>(ctx.auth, aiPath(ctx, '/models/search'), {
      priority: ctx.priority,
      query: {
        page, per_page: PER_PAGE, search: query.search || undefined, task: query.task || undefined, author: query.author || undefined,
        include_deprecated: query.includeDeprecated || undefined, hide_experimental: query.hideExperimental || undefined,
      },
    });
    const batch = list(res.result);
    models.push(...batch.map((model) => serializeModel(model)).filter(present));
    const info = obj(res.result_info);
    if (batch.length < PER_PAGE || (typeof info.total_pages === 'number' && page >= info.total_pages)) break;
  }
  return models.sort((a, b) => (a.task?.name ?? '').localeCompare(b.task?.name ?? '') || a.name.localeCompare(b.name));
}

/**
 * The catalogue page in one call: models (with deprecated ones when asked), tasks, authors and the account's
 * fine-tunes. A refusal of the model search (Workers AI not enabled, no permission) is reported, not raised; the
 * other lists are optional extras and fall back to empty.
 */
export async function catalog(ctx: AccountContext, input: AiModelQuery = {}): Promise<AiCatalog> {
  let models: AiModel[];
  try {
    models = await searchModels(ctx, input);
  } catch (err) {
    const refusal = productRefusal(err);
    if (refusal) return { ...refusal, models: [], tasks: [], authors: [], finetunes: [] };
    throw err;
  }
  const optional = async <T>(path: string, read: (raw: unknown) => T | null): Promise<T[]> => {
    try {
      const res = await cfFetch<unknown>(ctx.auth, aiPath(ctx, path), { priority: ctx.priority });
      // The fine-tune list is documented as one object; accept both shapes.
      const items = Array.isArray(res.result) ? res.result : res.result && typeof res.result === 'object' ? [res.result] : [];
      return items.map(read).filter(present);
    } catch (err) {
      if (err instanceof CloudflareApiError && err.status >= 400 && err.status < 500) return [];
      throw err;
    }
  };
  const [tasks, authors, finetunes] = await Promise.all([
    optional('/tasks/search', serializeTask),
    optional('/authors/search', serializeAuthor),
    optional('/finetunes', serializeFinetune),
  ]);
  return {
    available: true,
    models,
    tasks: tasks.sort((a, b) => a.name.localeCompare(b.name)),
    authors: authors.sort((a, b) => a.name.localeCompare(b.name)),
    finetunes,
  };
}

/** A model's input and output JSON schemas. */
export async function modelSchema(ctx: AccountContext, model: string): Promise<AiModelSchema> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, aiPath(ctx, '/models/schema'), { priority: ctx.priority, query: { model } });
    const r = obj(res.result);
    return { input: r.input ?? null, output: r.output ?? null };
  } catch (err) {
    if (err instanceof CloudflareApiError && (err.status === 400 || err.status === 404)) throw new ApiError(404, `No schema for model ${model}: ${err.message}`);
    throw err;
  }
}
