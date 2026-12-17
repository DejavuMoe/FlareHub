import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  CreateListSchema, DeleteListItemsSchema, LIST_QUOTAS, ListItemsBodySchema, UpdateListSchema, listItemKey, type ListsOverview,
} from '@flarehub/shared';
import { requireAuth } from '../auth/session';
import { jsonBody, queryParams, type AppEnv } from '../lib/http';
import { accountFromRequest, auditedWrite, type AccountContext } from '../services/dev-platform';
import {
  accountPlan, assertCanCreate, createList, deleteList, getList, getOperation, listItems, listLists, parseItems, updateList, writeItems,
} from '../services/rule-lists';
import { actorFrom } from '../services/zone-context';

const ItemsQuery = z.object({
  cursor: z.string().max(2048).optional(),
  search: z.string().trim().max(512).optional(),
  per_page: z.coerce.number().int().min(1).max(500).optional(),
});

const WRITE = 'rulesets:write';

function audited<T>(c: Context<AppEnv>, ctx: AccountContext, action: string, summary: string, fn: () => Promise<T>) {
  return auditedWrite({ actor: actorFrom(c), action, targetScope: `account:${ctx.cfAccountId}`, summary, secret: ctx.auth.secret }, fn);
}

/** First few item values, for audit summaries. */
function sample(keys: string[]): string {
  const shown = keys.slice(0, 5).map((key) => (key.length > 80 ? key.slice(0, 77) + '…' : key)).join(', ');
  return keys.length > 5 ? `${shown} and ${keys.length - 5} more` : shown;
}

/** Account custom lists, mounted at `/api/accounts/:accountId/rules/lists`. */
export const ruleListRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await accountFromRequest(c);
    const plan = accountPlan(ctx.cfAccountId);
    return c.json({ lists: await listLists(ctx), plan, quota: LIST_QUOTAS[plan] } satisfies ListsOverview);
  })

  .post('/', jsonBody(CreateListSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const body = c.req.valid('json');
    await assertCanCreate(ctx, body);
    const list = await audited(c, ctx, 'list.create', `Lists: create ${body.kind} list '${body.name}'`, () => createList(ctx, body));
    return c.json({ list }, 201);
  })

  .get('/operations/:operationId', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ operation: await getOperation(ctx, c.req.param('operationId')) });
  })

  .get('/:listId', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json({ list: await getList(ctx, c.req.param('listId')) });
  })

  .patch('/:listId', jsonBody(UpdateListSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const current = await getList(ctx, c.req.param('listId'));
    const { description } = c.req.valid('json');
    const list = await audited(c, ctx, 'list.update', `List '${current.name}': description changed`, () => updateList(ctx, current.id, description));
    return c.json({ list });
  })

  .delete('/:listId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const list = await getList(ctx, c.req.param('listId'));
    await audited(c, ctx, 'list.delete', `List '${list.name}': deleted (${list.num_items} items)`, () => deleteList(ctx, list));
    return c.json({ deleted: true, id: list.id });
  })

  .get('/:listId/items', queryParams(ItemsQuery), async (c) => {
    const ctx = await accountFromRequest(c);
    const query = c.req.valid('query');
    return c.json(await listItems(ctx, c.req.param('listId'), { cursor: query.cursor, search: query.search, perPage: query.per_page }));
  })

  // Adds items; an item whose value is already in the list replaces it (its comment and options included).
  .post('/:listId/items', jsonBody(ListItemsBodySchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const list = await getList(ctx, c.req.param('listId'));
    const items = parseItems(list.kind, c.req.valid('json'));
    const operation = await audited(c, ctx, 'list.items.add',
      `List '${list.name}': add ${items.length} item(s): ${sample(items.map((item) => listItemKey(item as Parameters<typeof listItemKey>[0])))}`,
      () => writeItems(ctx, list.id, { op: 'add', items }));
    return c.json({ operation });
  })

  // Replaces every item; an empty list empties it.
  .put('/:listId/items', jsonBody(ListItemsBodySchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const list = await getList(ctx, c.req.param('listId'));
    const items = parseItems(list.kind, c.req.valid('json'));
    const operation = await audited(c, ctx, 'list.items.replace', `List '${list.name}': replace ${list.num_items} item(s) with ${items.length}`,
      () => writeItems(ctx, list.id, { op: 'replace', items }));
    return c.json({ operation });
  })

  .delete('/:listId/items', jsonBody(DeleteListItemsSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const list = await getList(ctx, c.req.param('listId'));
    const { ids } = c.req.valid('json');
    const operation = await audited(c, ctx, 'list.items.remove', `List '${list.name}': remove ${ids.length} item(s)`,
      () => writeItems(ctx, list.id, { op: 'remove', ids }));
    return c.json({ operation });
  });
