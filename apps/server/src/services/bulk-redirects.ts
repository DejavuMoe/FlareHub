import { randomUUID } from 'node:crypto';
import {
  BULK_REDIRECT_KEY, BULK_REDIRECT_PHASE, BULK_REDIRECT_RULE_LIMITS, bulkRedirectExpression,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, type AccountContext } from './dev-platform';
import { accountPlan, listLists, type RuleList } from './rule-lists';
import { writableRule } from './zone-resources';
import type { PlanId } from './zone-context';

// ---------------------------------------------------------------------------------------
// Bulk Redirects: /accounts/{account_id}/rulesets/phases/http_request_redirect/entrypoint
//
// The entry point holds every rule; a change sends the whole rule list back (Cloudflare creates the entry point on
// the first write). Each rule keeps its `ref`, so its id survives the rewrite.
// ---------------------------------------------------------------------------------------

type RawRule = Record<string, unknown>;

export interface BulkRedirectRule {
  id: string;
  description: string;
  enabled: boolean;
  /** The redirect list the rule looks up, if it names one. */
  list: string | null;
  expression: string;
  /** The expression is not the plain `http.request.full_uri in $list` (written elsewhere, kept as it is). */
  customExpression: boolean;
  last_updated: string | null;
}

export interface BulkRedirectsOverview {
  rulesetId: string | null;
  plan: PlanId;
  limit: number;
  rules: BulkRedirectRule[];
}

export interface BulkRedirectInput {
  description: string;
  list: string;
  enabled: boolean;
}

const entrypointPath = (ctx: AccountContext) => accountPath(ctx, `/rulesets/phases/${BULK_REDIRECT_PHASE}/entrypoint`);

function listOf(rule: RawRule): string | null {
  const params = rule.action_parameters as { from_list?: { name?: unknown } } | undefined;
  return typeof params?.from_list?.name === 'string' ? params.from_list.name : null;
}

function view(rule: RawRule): BulkRedirectRule {
  const list = listOf(rule);
  const expression = typeof rule.expression === 'string' ? rule.expression : '';
  return {
    id: String(rule.id ?? ''),
    description: typeof rule.description === 'string' ? rule.description : '',
    enabled: rule.enabled !== false,
    list,
    expression,
    customExpression: !list || expression.trim() !== bulkRedirectExpression(list),
    last_updated: typeof rule.last_updated === 'string' ? rule.last_updated : null,
  };
}

async function readEntrypoint(ctx: AccountContext): Promise<{ id: string | null; rules: RawRule[] }> {
  try {
    const { result } = await cfFetch<{ id?: string; rules?: RawRule[] }>(ctx.auth, entrypointPath(ctx), { priority: ctx.priority });
    return { id: result?.id ?? null, rules: Array.isArray(result?.rules) ? result.rules : [] };
  } catch (err) {
    // No entry point until the first rule is written.
    if (err instanceof CloudflareApiError && err.status === 404) return { id: null, rules: [] };
    throw err;
  }
}

/** A rule as PUT takes it; `ref` (defaulting to the id) keeps the rule's id across the rewrite. */
function writable(rule: RawRule): RawRule {
  const out = writableRule(rule);
  if (out.ref === undefined && typeof rule.id === 'string') out.ref = rule.id;
  return out;
}

async function writeRules(ctx: AccountContext, rules: RawRule[]): Promise<BulkRedirectRule[]> {
  const { result } = await cfFetch<{ rules?: RawRule[] }>(ctx.auth, entrypointPath(ctx), {
    method: 'PUT', body: { rules: rules.map(writable) }, priority: ctx.priority,
  });
  return (Array.isArray(result?.rules) ? result.rules : []).map(view);
}

export async function listBulkRedirects(ctx: AccountContext): Promise<BulkRedirectsOverview> {
  const plan = accountPlan(ctx.cfAccountId);
  const entrypoint = await readEntrypoint(ctx);
  return { rulesetId: entrypoint.id, plan, limit: BULK_REDIRECT_RULE_LIMITS[plan], rules: entrypoint.rules.map(view) };
}

/** The redirect list named `name`, or a 400 at the `list` field saying why it cannot be used. */
export async function assertRedirectList(ctx: AccountContext, name: string): Promise<RuleList> {
  const list = (await listLists(ctx)).find((candidate) => candidate.name === name);
  if (!list || list.kind !== 'redirect') {
    throw new ApiError(400, list ? `List '${name}' is not a redirect list` : `There is no list named '${name}'`, {
      issues: [{ path: 'list', code: 'custom', message: list ? 'Not a redirect list' : 'No such list', params: { key: list ? 'notRedirectList' : 'noSuchList' } }],
    });
  }
  return list;
}

function ruleFor(input: BulkRedirectInput, ref: string): RawRule {
  return {
    ref,
    description: input.description,
    enabled: input.enabled,
    expression: bulkRedirectExpression(input.list),
    action: 'redirect',
    action_parameters: { from_list: { name: input.list, key: BULK_REDIRECT_KEY } },
  };
}

function find(rules: RawRule[], id: string): number {
  const index = rules.findIndex((rule) => rule.id === id);
  if (index < 0) throw new ApiError(404, 'Bulk redirect rule not found');
  return index;
}

/** Refuses, before anything is written, a rule Cloudflare would refuse: an unknown or non-redirect list, or one rule too many. */
export async function assertCanCreate(ctx: AccountContext, input: BulkRedirectInput): Promise<void> {
  await assertRedirectList(ctx, input.list);
  const { rules } = await readEntrypoint(ctx);
  const limit = BULK_REDIRECT_RULE_LIMITS[accountPlan(ctx.cfAccountId)];
  if (rules.length >= limit) {
    throw new ApiError(422, `This account may hold ${limit} bulk redirect rules on its plan`, { code: 'quota_exceeded', limit });
  }
}

export async function createBulkRedirect(ctx: AccountContext, input: BulkRedirectInput): Promise<BulkRedirectRule> {
  const { rules } = await readEntrypoint(ctx);
  const ref = 'flarehub_' + randomUUID().replace(/-/g, '');
  const written = await writeRules(ctx, [...rules, ruleFor(input, ref)]);
  return written.at(-1)!;
}

/** Changes a rule's description, list (checked with `assertRedirectList`) or state; an expression written elsewhere stays unless the list changes. */
export async function updateBulkRedirect(
  ctx: AccountContext, id: string, patch: Partial<BulkRedirectInput>,
): Promise<{ before: BulkRedirectRule; after: BulkRedirectRule }> {
  const { rules } = await readEntrypoint(ctx);
  const index = find(rules, id);
  const current = rules[index]!;
  const before = view(current);
  const next: RawRule = { ...current };
  if (patch.description !== undefined) next.description = patch.description;
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.list !== undefined && patch.list !== before.list) {
    next.expression = bulkRedirectExpression(patch.list);
    next.action_parameters = { ...(current.action_parameters as RawRule | undefined), from_list: { name: patch.list, key: BULK_REDIRECT_KEY } };
  }
  const written = await writeRules(ctx, rules.map((rule, i) => (i === index ? next : rule)));
  return { before, after: written[index]! };
}

export async function deleteBulkRedirect(ctx: AccountContext, id: string): Promise<BulkRedirectRule> {
  const { rules } = await readEntrypoint(ctx);
  const index = find(rules, id);
  await writeRules(ctx, rules.filter((_, i) => i !== index));
  return view(rules[index]!);
}

/** Puts the rules in the order of `ids`, which must name every rule once. */
export async function reorderBulkRedirects(ctx: AccountContext, ids: string[]): Promise<BulkRedirectRule[]> {
  const { rules } = await readEntrypoint(ctx);
  const byId = new Map(rules.map((rule) => [String(rule.id), rule]));
  if (ids.length !== rules.length || new Set(ids).size !== ids.length || ids.some((id) => !byId.has(id))) {
    throw new ApiError(409, 'The rules changed since they were loaded; reload and try again', { code: 'stale_order' });
  }
  return writeRules(ctx, ids.map((id) => byId.get(id)!));
}
