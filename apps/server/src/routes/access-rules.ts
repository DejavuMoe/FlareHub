import type { IpAccessRuleList, IpAccessRuleResult } from '@flarehub/shared';
import { Hono } from 'hono';
import { hasCapability } from '../auth/rbac';
import { requireAuth } from '../auth/session';
import { cfFetch, cfFetchAll, CloudflareApiError } from '../cloudflare/client';
import { sqlite } from '../db';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import {
  ACCESS_RULES_PATH, AccessRuleCreateSchema, AccessRulePatchSchema, COUNTRY_BLOCK_MESSAGE, countryBlockRefused, describePatch,
  mergeAccessRules, serializeAccessRule, type AccessRuleCreate, type AccessRulePatch,
} from '../services/access-rules';
import { accountFromRequest, accountPath, auditedWrite, resolveAccountFor, seg, type AccountContext } from '../services/dev-platform';
import { actorFrom, zoneFromRequest, type Actor, type ZoneContext } from '../services/zone-context';
import { zonePath } from '../services/zone-resources';

// ---------------------------------------------------------------------------------------
// IP access rules
//
//   /api/zones/:zoneId/firewall/access-rules         GET (zone + account rules) · POST
//   /api/zones/:zoneId/firewall/access-rules/:id     PATCH (mode, notes) · DELETE
//   /api/accounts/:accountId/firewall/access-rules   the same for rules on every zone of the account
//
// Reading needs the zone (or account); writing needs `rulesets:write` on it. Every write is audited.
// ---------------------------------------------------------------------------------------

/** A write Cloudflare accepted without returning the rule cannot be shown: say so instead of answering `null`. */
function returned<T>(rule: T | null): T {
  if (rule === null) throw new ApiError(502, 'Cloudflare did not return the rule');
  return rule;
}

type Owner = { kind: 'zone'; ctx: ZoneContext } | { kind: 'account'; ctx: AccountContext };

function ownerPath(owner: Owner, sub = '') {
  return owner.kind === 'zone' ? zonePath(owner.ctx, ACCESS_RULES_PATH + sub) : accountPath(owner.ctx, ACCESS_RULES_PATH + sub);
}

function ownerScope(owner: Owner) {
  return owner.kind === 'zone' ? 'zone:' + owner.ctx.zone.cfZoneId : 'account:' + owner.ctx.cfAccountId;
}

function ownerName(owner: Owner) {
  return owner.kind === 'zone' ? owner.ctx.zone.name : 'every zone of ' + owner.ctx.name;
}

async function createRule(owner: Owner, actor: Actor, body: AccessRuleCreate) {
  const { result } = await auditedWrite({
    actor,
    action: 'firewall.access_rule.create',
    targetScope: ownerScope(owner),
    summary: `Create ${body.mode} IP access rule for ${body.configuration.value} on ${ownerName(owner)}`,
    secret: owner.ctx.auth.secret,
  }, () => cfFetch(owner.ctx.auth, ownerPath(owner), { method: 'POST', body, priority: owner.ctx.priority }));
  return returned(serializeAccessRule(result, owner.kind));
}

async function updateRule(owner: Owner, actor: Actor, ruleId: string, patch: AccessRulePatch) {
  const { result } = await auditedWrite({
    actor,
    action: 'firewall.access_rule.update',
    targetScope: ownerScope(owner),
    summary: `Update IP access rule ${ruleId} on ${ownerName(owner)}: ${describePatch(patch)}`,
    secret: owner.ctx.auth.secret,
  }, () => cfFetch(owner.ctx.auth, ownerPath(owner, '/' + seg('ruleId', ruleId)), { method: 'PATCH', body: patch, priority: owner.ctx.priority }));
  return returned(serializeAccessRule(result, owner.kind));
}

async function deleteRule(owner: Owner, actor: Actor, ruleId: string) {
  await auditedWrite({
    actor,
    action: 'firewall.access_rule.delete',
    targetScope: ownerScope(owner),
    summary: `Delete IP access rule ${ruleId} on ${ownerName(owner)}`,
    secret: owner.ctx.auth.secret,
  }, () => cfFetch(owner.ctx.auth, ownerPath(owner, '/' + seg('ruleId', ruleId)), { method: 'DELETE', priority: owner.ctx.priority }));
  return { deleted: true, id: ruleId };
}

export const zoneAccessRuleRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  /**
   * The zone's rules and, when the caller can read the account, the account's rules (which apply to this zone
   * too). `account.canWrite` says whether the caller may add or change account rules.
   */
  .get('/', async (c) => {
    const ctx = await zoneFromRequest(c);
    const principal = c.get('principal');
    const cfAccountId = ctx.zone.cfAccountId;
    const zoneRules = await cfFetchAll(ctx.auth, zonePath(ctx, ACCESS_RULES_PATH), { priority: ctx.priority });
    // The account's name is shown with the zone anyway; its rules and write access depend on the caller.
    const cached = sqlite.query<{ name: string }, [string]>('SELECT name FROM cf_accounts WHERE cf_account_id = ? ORDER BY synced_at DESC LIMIT 1').get(cfAccountId);
    const account = { id: cfAccountId, name: cached?.name ?? null, listed: false, canWrite: false };
    let accountRules: unknown[] = [];
    if (hasCapability(principal, 'asset:read', { cfAccountId })) {
      try {
        const accountCtx = await resolveAccountFor(principal, cfAccountId, 'asset:read', ctx.priority);
        account.name = accountCtx.name;
        account.canWrite = hasCapability(principal, 'rulesets:write', { cfAccountId });
        accountRules = await cfFetchAll(accountCtx.auth, accountPath(accountCtx, ACCESS_RULES_PATH), { priority: ctx.priority });
        account.listed = true;
      } catch (err) {
        // A credential without account access still shows the zone's rules.
        if (!(err instanceof CloudflareApiError || err instanceof ApiError)) throw err;
      }
    }
    return c.json({
      zone: { name: ctx.zone.name, plan: ctx.plan },
      account,
      rules: mergeAccessRules(zoneRules, accountRules),
    } satisfies IpAccessRuleList);
  })

  .post('/', jsonBody(AccessRuleCreateSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const body = c.req.valid('json');
    if (countryBlockRefused(body, ctx.plan)) throw new ApiError(400, COUNTRY_BLOCK_MESSAGE);
    return c.json({ rule: await createRule({ kind: 'zone', ctx }, actorFrom(c), body) } satisfies IpAccessRuleResult, 201);
  })

  .patch('/:ruleId', jsonBody(AccessRulePatchSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json({ rule: await updateRule({ kind: 'zone', ctx }, actorFrom(c), c.req.param('ruleId'), c.req.valid('json')) } satisfies IpAccessRuleResult);
  })

  .delete('/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    return c.json(await deleteRule({ kind: 'zone', ctx }, actorFrom(c), c.req.param('ruleId')));
  });

export const accountAccessRuleRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/', async (c) => {
    const ctx = await accountFromRequest(c);
    const rules = await cfFetchAll(ctx.auth, accountPath(ctx, ACCESS_RULES_PATH), { priority: ctx.priority });
    return c.json({ account: { id: ctx.cfAccountId, name: ctx.name }, rules: mergeAccessRules([], rules) });
  })

  .post('/', jsonBody(AccessRuleCreateSchema), async (c) => {
    const ctx = await accountFromRequest(c, 'rulesets:write');
    return c.json({ rule: await createRule({ kind: 'account', ctx }, actorFrom(c), c.req.valid('json')) } satisfies IpAccessRuleResult, 201);
  })

  .patch('/:ruleId', jsonBody(AccessRulePatchSchema), async (c) => {
    const ctx = await accountFromRequest(c, 'rulesets:write');
    return c.json({ rule: await updateRule({ kind: 'account', ctx }, actorFrom(c), c.req.param('ruleId'), c.req.valid('json')) } satisfies IpAccessRuleResult);
  })

  .delete('/:ruleId', async (c) => {
    const ctx = await accountFromRequest(c, 'rulesets:write');
    return c.json(await deleteRule({ kind: 'account', ctx }, actorFrom(c), c.req.param('ruleId')));
  });
