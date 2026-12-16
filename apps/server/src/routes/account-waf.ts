import { CreateAccountRulesetSchema, CreateDeploymentSchema, UpdateAccountRulesetSchema, UpdateDeploymentSchema } from '@flarehub/shared';
import { Hono, type Context } from 'hono';
import { requireAuth } from '../auth/session';
import { jsonBody, type AppEnv } from '../lib/http';
import {
  accountWafOverview, addAccountRule, applyAccountRuleUpdate, assertNotDeployed, assertRulesetRoom, checkZones, createAccountRuleset,
  createDeployment, deleteAccountRule, deleteAccountRuleset, deleteDeployment, describeScope, duplicateRuleBody, findDeployment, findRule,
  getAccountRuleset, newRuleBody, planAccountRuleUpdate, requireEnterprise, ruleLabel, unchangedRule, updateAccountRuleset, updateDeployment,
} from '../services/account-waf';
import { accountFromRequest, auditedWrite, type AccountContext } from '../services/dev-platform';
import type { RuleInput } from '../services/rulesets';
import { actorFrom } from '../services/zone-context';
import { DuplicateSchema, RuleCreateSchema, RulePatchSchema, ruleIdParam } from './rulesets';

// ---------------------------------------------------------------------------------------
// Account WAF (Enterprise) — `/api/accounts/:accountId/rules/waf`
//
//   GET    /                                                 rulesets, deployments, the account's Enterprise zones
//   POST   /rulesets                                         create a custom ruleset
//   PUT    /rulesets/:rulesetId                              rename / re-describe it
//   DELETE /rulesets/:rulesetId                              delete it (refused while deployed)
//   POST   /rulesets/:rulesetId/rules                        add a rule (optional position)
//   PATCH  /rulesets/:rulesetId/rules/:ruleId                update / enable / disable / move a rule
//   POST   /rulesets/:rulesetId/rules/:ruleId/duplicate      copy a rule right below itself (disabled)
//   DELETE /rulesets/:rulesetId/rules/:ruleId                delete a rule
//   POST   /deployments                                      deploy a ruleset to all or some Enterprise zones
//   PATCH  /deployments/:deploymentId                        change its zones, state or description
//   DELETE /deployments/:deploymentId                        remove it
// Every write is audited against the account.
// ---------------------------------------------------------------------------------------

const WRITE = 'rulesets:write';

function audited<T>(c: Context<AppEnv>, ctx: AccountContext, action: string, summary: string, fn: () => Promise<T>) {
  return auditedWrite({ actor: actorFrom(c), action, targetScope: `account:${ctx.cfAccountId}`, summary, secret: ctx.auth.secret }, fn);
}

async function writable(c: Context<AppEnv>) {
  const ctx = await accountFromRequest(c, WRITE);
  requireEnterprise(ctx);
  return ctx;
}

const rulesetOf = (c: Context<AppEnv>, ctx: AccountContext) => getAccountRuleset(ctx, c.req.param('rulesetId') ?? '');

export const accountWafRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await accountFromRequest(c);
    return c.json(await accountWafOverview(ctx));
  })

  // ---- Rulesets ----

  .post('/rulesets', jsonBody(CreateAccountRulesetSchema), async (c) => {
    const ctx = await writable(c);
    const body = c.req.valid('json');
    await assertRulesetRoom(ctx);
    const ruleset = await audited(c, ctx, 'account_waf.ruleset.create', `Account WAF: create custom ruleset '${body.name}'`,
      () => createAccountRuleset(ctx, body));
    return c.json({ ruleset }, 201);
  })

  .put('/rulesets/:rulesetId', jsonBody(UpdateAccountRulesetSchema), async (c) => {
    const ctx = await writable(c);
    const before = await rulesetOf(c, ctx);
    const body = c.req.valid('json');
    if (before.name === body.name && before.description === (body.description ?? '')) return c.json({ ruleset: before, changed: false });
    const renamed = before.name !== body.name ? `rename custom ruleset '${before.name}' to '${body.name}'` : `describe custom ruleset '${before.name}'`;
    const ruleset = await audited(c, ctx, 'account_waf.ruleset.update', `Account WAF: ${renamed}`, () => updateAccountRuleset(ctx, before, body));
    return c.json({ ruleset, changed: true });
  })

  .delete('/rulesets/:rulesetId', async (c) => {
    const ctx = await writable(c);
    const ruleset = await rulesetOf(c, ctx);
    await assertNotDeployed(ctx, ruleset);
    await audited(c, ctx, 'account_waf.ruleset.delete', `Account WAF: delete custom ruleset '${ruleset.name}' (${ruleset.rules.length} rule(s))`,
      () => deleteAccountRuleset(ctx, ruleset));
    return c.json({ deleted: true, id: ruleset.id });
  })

  // ---- Rules of a ruleset ----

  .post('/rulesets/:rulesetId/rules', jsonBody(RuleCreateSchema), async (c) => {
    const ctx = await writable(c);
    const ruleset = await rulesetOf(c, ctx);
    const { rule, position } = c.req.valid('json');
    const body = newRuleBody(ruleset, rule as RuleInput, position);
    const result = await audited(c, ctx, 'account_waf.rule.create', `Account WAF: create rule ${ruleLabel(rule)} in '${ruleset.name}'`,
      () => addAccountRule(ctx, ruleset, body));
    return c.json(result, 201);
  })

  .patch('/rulesets/:rulesetId/rules/:ruleId', jsonBody(RulePatchSchema), async (c) => {
    const ctx = await writable(c);
    const ruleset = await rulesetOf(c, ctx);
    const ruleId = ruleIdParam(c.req.param('ruleId'));
    const { rule, position } = c.req.valid('json');
    const plan = planAccountRuleUpdate(ruleset, ruleId, rule as Partial<RuleInput>, position);
    if (!plan) return c.json(unchangedRule(ruleset, ruleId));
    const where = position && 'index' in position && plan.verb === 'Move' ? ` to position ${position.index}` : '';
    return c.json(await audited(c, ctx, `account_waf.rule.${plan.verb.toLowerCase()}`,
      `Account WAF: ${plan.verb.toLowerCase()} rule ${ruleLabel(plan.rule)} in '${ruleset.name}'${where}`,
      () => applyAccountRuleUpdate(ctx, ruleset, plan)));
  })

  .post('/rulesets/:rulesetId/rules/:ruleId/duplicate', jsonBody(DuplicateSchema), async (c) => {
    const ctx = await writable(c);
    const ruleset = await rulesetOf(c, ctx);
    const ruleId = ruleIdParam(c.req.param('ruleId'));
    const body = duplicateRuleBody(ruleset, ruleId, c.req.valid('json'));
    const { rule: target } = findRule(ruleset, ruleId);
    const result = await audited(c, ctx, 'account_waf.rule.duplicate', `Account WAF: duplicate rule ${ruleLabel(target)} in '${ruleset.name}'`,
      () => addAccountRule(ctx, ruleset, body));
    return c.json(result, 201);
  })

  .delete('/rulesets/:rulesetId/rules/:ruleId', async (c) => {
    const ctx = await writable(c);
    const ruleset = await rulesetOf(c, ctx);
    const ruleId = ruleIdParam(c.req.param('ruleId'));
    const { rule: target } = findRule(ruleset, ruleId);
    return c.json(await audited(c, ctx, 'account_waf.rule.delete', `Account WAF: delete rule ${ruleLabel(target)} from '${ruleset.name}'`,
      () => deleteAccountRule(ctx, ruleset, ruleId)));
  })

  // ---- Deployments ----

  .post('/deployments', jsonBody(CreateDeploymentSchema), async (c) => {
    const ctx = await writable(c);
    const body = c.req.valid('json');
    const ruleset = await getAccountRuleset(ctx, body.rulesetId);
    checkZones(ctx, body.zones);
    const deployment = await audited(c, ctx, 'account_waf.deployment.create',
      `Account WAF: deploy '${ruleset.name}' to ${describeScope(body.zones)}${body.enabled === false ? ' (disabled)' : ''}`,
      () => createDeployment(ctx, body));
    return c.json({ deployment }, 201);
  })

  .patch('/deployments/:deploymentId', jsonBody(UpdateDeploymentSchema), async (c) => {
    const ctx = await writable(c);
    const found = await findDeployment(ctx, ruleIdParam(c.req.param('deploymentId')));
    const body = c.req.valid('json');
    checkZones(ctx, body.zones);
    const name = await rulesetName(ctx, found.deployment.rulesetId);
    const changes = [
      body.zones !== undefined ? `scope ${describeScope(body.zones)}` : null,
      body.enabled !== undefined ? (body.enabled ? 'enabled' : 'disabled') : null,
      body.description !== undefined ? 'description changed' : null,
    ].filter(Boolean).join(', ');
    const deployment = await audited(c, ctx, 'account_waf.deployment.update', `Account WAF: deployment of '${name}': ${changes}`,
      () => updateDeployment(ctx, found, body));
    return c.json({ deployment });
  })

  .delete('/deployments/:deploymentId', async (c) => {
    const ctx = await writable(c);
    const found = await findDeployment(ctx, ruleIdParam(c.req.param('deploymentId')));
    const name = await rulesetName(ctx, found.deployment.rulesetId);
    const scope = found.deployment.scope ? describeScope(found.deployment.scope.zones) : found.deployment.expression;
    await audited(c, ctx, 'account_waf.deployment.delete', `Account WAF: remove the deployment of '${name}' (${scope})`,
      () => deleteDeployment(ctx, found));
    return c.json({ deleted: true, id: found.deployment.id });
  });

/** The deployed ruleset's name for audit summaries; its id when it is gone or not a custom ruleset. */
async function rulesetName(ctx: AccountContext, id: string | null): Promise<string> {
  if (!id) return 'unknown ruleset';
  try {
    return (await getAccountRuleset(ctx, id)).name;
  } catch {
    return id;
  }
}
