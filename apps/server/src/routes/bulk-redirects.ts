import { Hono } from 'hono';
import { ApiError } from '../lib/errors';
import { CreateBulkRedirectSchema, ReorderBulkRedirectsSchema, UpdateBulkRedirectSchema } from '@flarehub/shared';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import { accountFromRequest, auditedWrite, type AccountContext } from '../services/dev-platform';
import {
  assertCanCreate, assertRedirectList, createBulkRedirect, deleteBulkRedirect, listBulkRedirects, reorderBulkRedirects, updateBulkRedirect, type BulkRedirectRule,
} from '../services/bulk-redirects';
import { actorFrom } from '../services/zone-context';

const WRITE = 'rulesets:write';

const label = (rule: BulkRedirectRule) => (rule.description ? `'${rule.description}'` : `on list '${rule.list ?? '?'}'`);

/** The rule as it stands, for the audit summary (404 when it is gone). */
async function current(ctx: AccountContext, id: string): Promise<BulkRedirectRule> {
  const rule = (await listBulkRedirects(ctx)).rules.find((candidate) => candidate.id === id);
  if (!rule) throw new ApiError(404, 'Bulk redirect rule not found');
  return rule;
}

/** Bulk redirect rules of an account, mounted at `/api/accounts/:accountId/rules/redirects`. */
export const bulkRedirectRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await listBulkRedirects(ctx));
  })

  .post('/', jsonBody(CreateBulkRedirectSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const input = c.req.valid('json');
    await assertCanCreate(ctx, input);
    const rule = await auditedWrite({
      actor: actorFrom(c), action: 'bulk_redirect.create', targetScope: `account:${ctx.cfAccountId}`,
      summary: `Bulk redirects: add rule on list '${input.list}'${input.enabled ? '' : ' (disabled)'}`, secret: ctx.auth.secret,
    }, () => createBulkRedirect(ctx, input));
    return c.json({ rule }, 201);
  })

  .put('/order', jsonBody(ReorderBulkRedirectsSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const { ids } = c.req.valid('json');
    const rules = await auditedWrite({
      actor: actorFrom(c), action: 'bulk_redirect.reorder', targetScope: `account:${ctx.cfAccountId}`,
      summary: `Bulk redirects: reorder ${ids.length} rules`, secret: ctx.auth.secret,
    }, () => reorderBulkRedirects(ctx, ids));
    return c.json({ rules });
  })

  .patch('/:ruleId', jsonBody(UpdateBulkRedirectSchema), async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const patch = c.req.valid('json');
    const changes = [
      patch.enabled !== undefined && (patch.enabled ? 'enabled' : 'disabled'),
      patch.list !== undefined && `list → '${patch.list}'`,
      patch.description !== undefined && 'description changed',
    ].filter(Boolean).join(', ');
    const rule = await current(ctx, c.req.param('ruleId'));
    if (patch.list !== undefined && patch.list !== rule.list) await assertRedirectList(ctx, patch.list);
    const { after } = await auditedWrite({
      actor: actorFrom(c), action: 'bulk_redirect.update', targetScope: `account:${ctx.cfAccountId}`,
      summary: `Bulk redirect rule ${label(rule)}: ${changes}`, secret: ctx.auth.secret,
    }, () => updateBulkRedirect(ctx, c.req.param('ruleId'), patch));
    return c.json({ rule: after });
  })

  .delete('/:ruleId', async (c) => {
    const ctx = await accountFromRequest(c, WRITE);
    const rule = await current(ctx, c.req.param('ruleId'));
    await auditedWrite({
      actor: actorFrom(c), action: 'bulk_redirect.delete', targetScope: `account:${ctx.cfAccountId}`,
      summary: `Bulk redirect rule ${label(rule)}: deleted`, secret: ctx.auth.secret,
    }, () => deleteBulkRedirect(ctx, rule.id));
    return c.json({ deleted: true, id: rule.id });
  });
