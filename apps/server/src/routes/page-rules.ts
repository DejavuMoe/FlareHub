import { UpdatePageRuleSchema } from '@flarehub/shared';
import { Hono } from 'hono';
import { requireAuth } from '../auth/session';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { auditedWrite } from '../services/dev-platform';
import { deletePageRule, listPageRules, pageRulesOverview, setPageRuleStatus } from '../services/page-rules';
import { actorFrom, zoneFromRequest, type ZoneContext } from '../services/zone-context';

// ---------------------------------------------------------------------------------------
// Page Rules — `/api/zones/:zoneId/page-rules`
//
//   GET    /         { plan, limit, rules }  in evaluation order
//   PATCH  /:id      { status: 'active' | 'disabled' }  turn a Page Rule on or off (no change: nothing sent)
//   DELETE /:id
//
// Creating and editing stay out: new settings belong in modern rules, which the web drafts from a Page Rule.
// Writes need `rulesets:write`.
// ---------------------------------------------------------------------------------------

const WRITE = 'rulesets:write';
const scope = (ctx: ZoneContext) => 'zone:' + ctx.zone.cfZoneId;

async function findRule(ctx: ZoneContext, id: string) {
  const rule = (await listPageRules(ctx)).find((item) => item.id === id);
  if (!rule) throw new ApiError(404, `Page Rule '${id}' not found`);
  return rule;
}

export const pageRuleRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    return c.json(await pageRulesOverview(ctx));
  })

  .patch('/:id', jsonBody(UpdatePageRuleSchema), async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    const { status } = c.req.valid('json');
    const before = await findRule(ctx, c.req.param('id'));
    if (before.status === status) return c.json({ rule: before, changed: false });
    const rule = await auditedWrite({
      actor: actorFrom(c),
      action: 'page_rule.update',
      targetScope: scope(ctx),
      summary: `${status === 'active' ? 'Enable' : 'Disable'} the Page Rule ${before.pattern} on ${ctx.zone.name}`,
      secret: ctx.auth.secret,
    }, () => setPageRuleStatus(ctx, before, status));
    return c.json({ rule, changed: true });
  })

  .delete('/:id', async (c) => {
    const ctx = await zoneFromRequest(c, WRITE);
    const before = await findRule(ctx, c.req.param('id'));
    await auditedWrite({
      actor: actorFrom(c),
      action: 'page_rule.delete',
      targetScope: scope(ctx),
      summary: `Delete the Page Rule ${before.pattern} on ${ctx.zone.name}`,
      secret: ctx.auth.secret,
    }, () => deletePageRule(ctx, before));
    return c.json({ deleted: true, id: before.id });
  });
