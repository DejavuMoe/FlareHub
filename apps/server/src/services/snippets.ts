import {
  SNIPPET_LIMITS, SNIPPET_MAX_BYTES, SNIPPET_SUBREQUESTS, type SaveSnippetInput, type SnippetRuleInput,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch, cfFetchAll, cfSend, readEnvelope } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { parseMultipart } from './compute';
import { readCapped } from './dev-platform';
import type { ZoneContext } from './zone-context';
import { zonePath } from './zone-resources';

// ---------------------------------------------------------------------------------------
// Snippets: code (multipart ES modules) and the zone's ordered snippet rules.
// ---------------------------------------------------------------------------------------

export interface SnippetSummary {
  name: string;
  created_on: string | null;
  modified_on: string | null;
}

export interface SnippetRule {
  id: string | null;
  snippet_name: string;
  expression: string;
  description: string;
  enabled: boolean;
  last_updated: string | null;
}

export interface SnippetsOverview {
  plan: ZoneContext['plan'];
  /** Snippets this zone may hold (0 on Free). */
  limit: number;
  maxBytes: number;
  subrequests: number;
  snippets: SnippetSummary[];
  /** In execution order. */
  rules: SnippetRule[];
}

export interface SnippetModule {
  name: string;
  content: string;
}

export interface SnippetCode {
  name: string;
  mainModule: string;
  modules: SnippetModule[];
}

const SNIPPETS = '/snippets';
const RULES = '/snippets/snippet_rules';
const snippetPath = (ctx: ZoneContext, name: string, sub = '') => zonePath(ctx, `${SNIPPETS}/${encodeURIComponent(name)}${sub}`);

const text = (value: unknown) => (typeof value === 'string' ? value : null);

function toSummary(raw: unknown): SnippetSummary | null {
  const item = (raw ?? {}) as Record<string, unknown>;
  const name = text(item.snippet_name);
  return name ? { name, created_on: text(item.created_on), modified_on: text(item.modified_on) } : null;
}

function toRule(raw: unknown): SnippetRule | null {
  const item = (raw ?? {}) as Record<string, unknown>;
  const name = text(item.snippet_name);
  const expression = text(item.expression);
  if (!name || !expression) return null;
  return {
    id: text(item.id),
    snippet_name: name,
    expression,
    description: text(item.description) ?? '',
    enabled: item.enabled === true,
    last_updated: text(item.last_updated),
  };
}

export function snippetLimit(ctx: ZoneContext) {
  return SNIPPET_LIMITS[ctx.plan];
}

export async function listSnippets(ctx: ZoneContext): Promise<SnippetSummary[]> {
  const items = await cfFetchAll<unknown>(ctx.auth, zonePath(ctx, SNIPPETS), { priority: ctx.priority, perPage: 50, maxPages: 10 });
  return items.map(toSummary).filter((item): item is SnippetSummary => item !== null);
}

export async function listSnippetRules(ctx: ZoneContext): Promise<SnippetRule[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, zonePath(ctx, RULES), { priority: ctx.priority });
  return (Array.isArray(res.result) ? res.result : []).map(toRule).filter((rule): rule is SnippetRule => rule !== null);
}

export async function snippetsOverview(ctx: ZoneContext): Promise<SnippetsOverview> {
  const base = { plan: ctx.plan, limit: snippetLimit(ctx), maxBytes: SNIPPET_MAX_BYTES, subrequests: SNIPPET_SUBREQUESTS[ctx.plan] };
  // Free zones have no Snippets: nothing to ask Cloudflare.
  if (!base.limit) return { ...base, snippets: [], rules: [] };
  const [snippets, rules] = await Promise.all([listSnippets(ctx), listSnippetRules(ctx)]);
  return { ...base, snippets, rules };
}

/** The module a set exports its handler from: the one with `export default`, else the first. */
export function guessMainModule(modules: SnippetModule[]): string | null {
  return modules.find((module) => /\bexport\s+default\b/.test(module.content))?.name ?? modules[0]?.name ?? null;
}

/** A snippet's code. Cloudflare returns its modules as multipart, one part per file. */
export async function getSnippetCode(ctx: ZoneContext, name: string): Promise<SnippetCode> {
  const res = await cfSend(ctx.auth, snippetPath(ctx, name, '/content'), { method: 'GET', priority: ctx.priority });
  if (res.status === 404) throw new ApiError(404, `Snippet '${name}' not found`);
  if (!res.ok) await readEnvelope(res, ctx.auth);
  const contentType = res.headers.get('content-type') ?? '';
  // Twice the upload limit, so multipart framing never cuts a valid snippet.
  const { bytes, truncated } = await readCapped(res, SNIPPET_MAX_BYTES * 2);
  if (truncated) throw new ApiError(502, 'The snippet content is larger than Snippets allow');
  const decoder = new TextDecoder();
  let modules: SnippetModule[];
  if (/multipart\/form-data/i.test(contentType)) {
    modules = parseMultipart(bytes, contentType).map((part) => ({ name: part.filename ?? part.name, content: decoder.decode(part.data) }));
  } else {
    modules = [{ name: `${name}.js`, content: decoder.decode(bytes) }];
  }
  const entrypoint = res.headers.get('cf-entrypoint');
  const mainModule = (entrypoint && modules.some((module) => module.name === entrypoint) ? entrypoint : null) ?? guessMainModule(modules);
  if (!mainModule) throw new ApiError(502, 'The snippet has no modules');
  return { name, mainModule, modules };
}

/** Creates or replaces a snippet's code (`PUT`, multipart: one `files` part per module and the `metadata`). */
export async function putSnippetCode(ctx: ZoneContext, name: string, input: SaveSnippetInput): Promise<SnippetSummary> {
  const form = new FormData();
  form.set('metadata', new Blob([JSON.stringify({ main_module: input.mainModule })], { type: 'application/json' }));
  for (const module of input.modules) {
    form.append('files', new Blob([module.content], { type: 'application/javascript+module' }), module.name);
  }
  const res = await cfSend(ctx.auth, snippetPath(ctx, name), { method: 'PUT', body: form, priority: ctx.priority });
  const envelope = await readEnvelope<unknown>(res, ctx.auth);
  return toSummary(envelope.result) ?? { name, created_on: null, modified_on: new Date().toISOString() };
}

export async function deleteSnippet(ctx: ZoneContext, name: string): Promise<void> {
  try {
    await cfFetch(ctx.auth, snippetPath(ctx, name), { method: 'DELETE', priority: ctx.priority });
  } catch (err) {
    if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
  }
}

/** Replaces the whole rule list; an empty list is a `DELETE`, which Cloudflare accepts where an empty `PUT` may not be. */
export async function putSnippetRules(ctx: ZoneContext, rules: SnippetRuleInput[]): Promise<SnippetRule[]> {
  if (!rules.length) {
    await cfFetch(ctx.auth, zonePath(ctx, RULES), { method: 'DELETE', priority: ctx.priority });
    return [];
  }
  const body = rules.map((rule) => ({
    snippet_name: rule.snippet_name,
    expression: rule.expression,
    description: rule.description ?? '',
    enabled: rule.enabled ?? true,
  }));
  const res = await cfFetch<unknown[]>(ctx.auth, zonePath(ctx, RULES), { method: 'PUT', body: { rules: body }, priority: ctx.priority });
  return (Array.isArray(res.result) ? res.result : []).map(toRule).filter((rule): rule is SnippetRule => rule !== null);
}

/** What changed between two rule lists, for the audit log: `enable a, disable b, add c, remove d, reorder`. */
export function describeRuleChanges(before: SnippetRule[], after: SnippetRuleInput[]): string {
  const key = (rule: { snippet_name: string; expression: string }) => `${rule.snippet_name}\u0000${rule.expression}`;
  const old = new Map(before.map((rule) => [rule.snippet_name, rule]));
  const changes: string[] = [];
  const names = new Set([...before.map((rule) => rule.snippet_name), ...after.map((rule) => rule.snippet_name)]);
  for (const name of names) {
    const was = old.get(name);
    const now = after.find((rule) => rule.snippet_name === name);
    if (!was && now) changes.push(`add the rule for ${name}`);
    else if (was && !now) changes.push(`remove the rule for ${name}`);
    else if (was && now) {
      if (was.expression !== now.expression.trim() || was.description !== (now.description ?? '').trim()) changes.push(`change the rule for ${name}`);
      if (was.enabled !== (now.enabled ?? true)) changes.push(`${now.enabled ?? true ? 'enable' : 'disable'} ${name}`);
    }
  }
  const order = (list: Array<{ snippet_name: string; expression: string }>, keep: Set<string>) => list.map(key).filter((k) => keep.has(k));
  const shared = new Set(before.map(key).filter((k) => after.some((rule) => key(rule) === k)));
  if (order(before, shared).join('|') !== order(after, shared).join('|')) changes.push('reorder');
  return changes.length ? changes.join(', ') : 'no change';
}
