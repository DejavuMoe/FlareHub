import {
  LIST_QUOTAS, listItemKey, listItemsSchema, type ListItemInput, type ListKind, type FieldIssue, fieldIssues,
} from '@flarehub/shared';
import { sqlite } from '../db';
import { cfFetch, type CfEnvelope } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, seg, type AccountContext } from './dev-platform';
import { normalizePlan, type PlanId } from './zone-context';

// ---------------------------------------------------------------------------------------
// Custom lists: /accounts/{account_id}/rules/lists
//
// Lists and their descriptions are written directly. Item writes are asynchronous at Cloudflare: each returns an
// operation id, the account runs one operation at a time, and the change shows once it completes. Writes here wait
// a few seconds for the operation so the usual edit reads back at once; a slow one is returned still pending and
// the panel polls `/operations/:id`.
// ---------------------------------------------------------------------------------------

export interface RuleList {
  id: string;
  name: string;
  description: string;
  kind: ListKind;
  num_items: number;
  num_referencing_filters: number;
  created_on: string;
  modified_on: string;
}

export interface RuleListItem {
  id: string;
  created_on?: string;
  modified_on?: string;
  comment?: string;
  ip?: string;
  hostname?: { url_hostname: string; exclude_exact_hostname?: boolean };
  asn?: number;
  redirect?: Record<string, unknown>;
}

export interface ListOperation {
  id: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  error?: string;
}

const LISTS = '/rules/lists';
const ITEMS_PAGE = 500;
/** How long a write waits for its operation before handing it to the panel. */
const OPERATION_WAIT_MS = 6_000;
const PLAN_RANK: Record<PlanId, number> = { free: 0, pro: 1, business: 2, enterprise: 3 };

const listPath = (ctx: AccountContext, listId: string) => accountPath(ctx, `${LISTS}/${seg('listId', listId)}`);
const family = (kind: ListKind) => (kind === 'redirect' ? 'redirect' : 'custom');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The account's best zone plan, which sets its list quotas (an account with any paid zone gets the paid quota). */
export function accountPlan(cfAccountId: string): PlanId {
  const rows = sqlite.query<{ plan_id: string }, [string]>('SELECT DISTINCT plan_id FROM cf_zones WHERE cf_account_id = ?').all(cfAccountId);
  return rows.map((row) => normalizePlan(row.plan_id)).reduce<PlanId>((best, plan) => (PLAN_RANK[plan] > PLAN_RANK[best] ? plan : best), 'free');
}

export async function listLists(ctx: AccountContext): Promise<RuleList[]> {
  const { result } = await cfFetch<RuleList[]>(ctx.auth, accountPath(ctx, LISTS), { priority: ctx.priority });
  return Array.isArray(result) ? result : [];
}

export async function getList(ctx: AccountContext, listId: string): Promise<RuleList> {
  const { result } = await cfFetch<RuleList>(ctx.auth, listPath(ctx, listId), { priority: ctx.priority });
  return result;
}

/** Refuses what Cloudflare would refuse anyway, in words that say why: kinds and counts the plan allows, names taken. */
export async function assertCanCreate(ctx: AccountContext, input: { name: string; kind: ListKind }): Promise<void> {
  const plan = accountPlan(ctx.cfAccountId);
  const quota = LIST_QUOTAS[plan];
  if (!quota.kinds.includes(input.kind)) {
    throw new ApiError(422, 'Hostname and ASN lists need an Enterprise plan', { code: 'plan_required', plan });
  }
  const lists = await listLists(ctx);
  if (lists.some((list) => list.name === input.name)) {
    throw new ApiError(400, `A list named '${input.name}' already exists`, {
      issues: [{ path: 'name', code: 'custom', message: 'This name is taken', params: { key: 'taken' } }],
    });
  }
  const limit = quota[family(input.kind)].lists;
  if (lists.filter((list) => family(list.kind) === family(input.kind)).length >= limit) {
    throw new ApiError(422, `This account may hold ${limit} ${input.kind === 'redirect' ? 'redirect' : 'custom'} list(s) on its plan`, {
      code: 'quota_exceeded', limit,
    });
  }
}

export async function createList(ctx: AccountContext, input: { name: string; kind: ListKind; description: string }): Promise<RuleList> {
  const { result } = await cfFetch<RuleList>(ctx.auth, accountPath(ctx, LISTS), { method: 'POST', body: input, priority: ctx.priority });
  return result;
}

export async function updateList(ctx: AccountContext, listId: string, description: string): Promise<RuleList> {
  const { result } = await cfFetch<RuleList>(ctx.auth, listPath(ctx, listId), { method: 'PUT', body: { description }, priority: ctx.priority });
  return result;
}

export async function deleteList(ctx: AccountContext, list: RuleList): Promise<void> {
  if (list.num_referencing_filters > 0) {
    throw new ApiError(409, `List '${list.name}' is used by ${list.num_referencing_filters} rule(s); remove it from them first`, {
      code: 'list_in_use', references: list.num_referencing_filters,
    });
  }
  await cfFetch(ctx.auth, listPath(ctx, list.id), { method: 'DELETE', priority: ctx.priority });
}

/** One page of items, newest Cloudflare order (ascending by value); `search` matches by prefix, substring or exactly by kind. */
export async function listItems(
  ctx: AccountContext, listId: string, query: { cursor?: string; search?: string; perPage?: number }
): Promise<{ items: RuleListItem[]; cursor: string | null }> {
  const envelope: CfEnvelope<RuleListItem[]> = await cfFetch<RuleListItem[]>(ctx.auth, `${listPath(ctx, listId)}/items`, {
    query: { cursor: query.cursor, search: query.search || undefined, per_page: query.perPage ?? ITEMS_PAGE },
    priority: ctx.priority,
  });
  const info = envelope.result_info as { cursors?: { after?: string } } | undefined;
  const items = Array.isArray(envelope.result) ? envelope.result : Object.values((envelope.result ?? {}) as Record<string, RuleListItem>);
  return { items, cursor: info?.cursors?.after || null };
}

/** Items checked against the list's kind; problems carry `items.<n>.<field>` paths. */
export function parseItems(kind: ListKind, body: { items: unknown[] }): ListItemInput[] {
  const parsed = listItemsSchema(kind).safeParse(body);
  if (!parsed.success) throw new ApiError(400, 'Invalid request', { issues: fieldIssues(parsed.error.issues) satisfies FieldIssue[] });
  const keys = new Set<string>();
  const duplicates = parsed.data.items.flatMap((item, index) => {
    const key = listItemKey(item as Parameters<typeof listItemKey>[0]);
    if (keys.has(key)) return [{ path: `items.${index}`, code: 'custom', message: `'${key}' appears more than once`, params: { key: 'duplicate' } }];
    keys.add(key);
    return [];
  });
  if (duplicates.length) throw new ApiError(400, 'Invalid request', { issues: duplicates });
  return parsed.data.items;
}

export async function getOperation(ctx: AccountContext, operationId: string): Promise<ListOperation> {
  const { result } = await cfFetch<ListOperation>(ctx.auth, accountPath(ctx, `${LISTS}/bulk_operations/${seg('operationId', operationId)}`), {
    priority: ctx.priority,
  });
  return result;
}

/** Waits a little for an operation; returns it as it stands when it finishes or the wait runs out. */
async function settle(ctx: AccountContext, operationId: string): Promise<ListOperation> {
  const started = Date.now();
  let delay = 250;
  for (;;) {
    const operation = await getOperation(ctx, operationId);
    if (operation.status === 'completed' || operation.status === 'failed') return operation;
    if (Date.now() - started + delay > OPERATION_WAIT_MS) return operation;
    await sleep(delay);
    delay = Math.min(delay * 2, 1_500);
  }
}

/**
 * Adds items (`add`, replacing those with the same value), replaces the whole list (`replace`) or removes items by
 * id (`remove`), then waits briefly for Cloudflare to apply it.
 */
export async function writeItems(
  ctx: AccountContext,
  listId: string,
  change: { op: 'add' | 'replace'; items: ListItemInput[] } | { op: 'remove'; ids: string[] }
): Promise<ListOperation> {
  const method = change.op === 'add' ? 'POST' : change.op === 'replace' ? 'PUT' : 'DELETE';
  const body = change.op === 'remove' ? { items: change.ids.map((id) => ({ id })) } : change.items;
  const { result } = await cfFetch<{ operation_id?: string }>(ctx.auth, `${listPath(ctx, listId)}/items`, { method, body, priority: ctx.priority });
  if (!result?.operation_id) return { id: '', status: 'completed' };
  const operation = await settle(ctx, result.operation_id);
  if (operation.status === 'failed') throw new ApiError(422, operation.error || 'Cloudflare could not apply the change to the list', { code: 'operation_failed' });
  return operation;
}
