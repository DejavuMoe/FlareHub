import { Hono } from 'hono';
import { fieldIssues, type LockdownList, type LockdownResult, type UaRuleList, type UaRuleResult } from '@flarehub/shared';
import { requireAuth } from '../auth/session';
import { cfFetch, cfFetchAll } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { jsonBody, type AppEnv } from '../lib/http';
import { auditedWrite, seg } from '../services/dev-platform';
import {
  LOCKDOWN_LIMITS, LOCKDOWNS_PATH, UA_RULE_LIMITS, UA_RULES_PATH, UaRuleInputSchema, lockdownBody, lockdownInputSchema, serializeLockdown,
  serializeUaRule, uaRuleBody, type LockdownView, type UaRuleView,
} from '../services/firewall-tools';
import { actorFrom, zoneFromRequest } from '../services/zone-context';
import { zonePath } from '../services/zone-resources';

// ---------------------------------------------------------------------------------------
// User Agent Blocking and Zone Lockdown — `/api/zones/:zoneId/firewall`
//
//   GET    /ua-rules              rules, the plan's limit
//   POST   /ua-rules              { mode, userAgent, description, paused }
//   PUT    /ua-rules/:id          the whole rule (pausing is a PUT with `paused`)
//   DELETE /ua-rules/:id
//   …the same under /lockdowns with { description, urls, addresses, priority, paused }
//
// Reading needs the zone; writing needs `rulesets:write`. Every write is audited.
// ---------------------------------------------------------------------------------------

const present = <T>(value: T | null): value is T => value !== null;

/** A write Cloudflare accepted without returning the rule cannot be shown: say so instead of answering `null`. */
function returned<T>(rule: T | null): T {
  if (rule === null) throw new ApiError(502, 'Cloudflare did not return the rule');
  return rule;
}

export const firewallToolRoutes = new Hono<AppEnv>()
  .use(requireAuth)

  .get('/ua-rules', async (c) => {
    const ctx = await zoneFromRequest(c);
    const raw = await cfFetchAll(ctx.auth, zonePath(ctx, UA_RULES_PATH), { priority: ctx.priority });
    const rules: UaRuleView[] = raw.map(serializeUaRule).filter(present);
    return c.json({ zone: { name: ctx.zone.name, plan: ctx.plan }, limit: UA_RULE_LIMITS[ctx.plan], rules } satisfies UaRuleList);
  })

  .post('/ua-rules', jsonBody(UaRuleInputSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const input = c.req.valid('json');
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: 'firewall.ua_rule.create',
      targetScope: 'zone:' + ctx.zone.cfZoneId,
      summary: `Create ${input.mode} user agent rule for "${input.userAgent.slice(0, 120)}"${input.paused ? ' (paused)' : ''}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, UA_RULES_PATH), { method: 'POST', body: uaRuleBody(input), priority: ctx.priority }));
    return c.json({ rule: returned(serializeUaRule(result)) } satisfies UaRuleResult, 201);
  })

  .put('/ua-rules/:ruleId', jsonBody(UaRuleInputSchema), async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const ruleId = c.req.param('ruleId');
    const input = c.req.valid('json');
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: 'firewall.ua_rule.update',
      targetScope: 'zone:' + ctx.zone.cfZoneId,
      summary: `Update user agent rule ${ruleId}: ${input.mode} "${input.userAgent.slice(0, 120)}"${input.paused ? ', paused' : ', active'}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, UA_RULES_PATH + '/' + seg('ruleId', ruleId)), {
      method: 'PUT', body: uaRuleBody(input, ruleId), priority: ctx.priority,
    }));
    return c.json({ rule: returned(serializeUaRule(result)) } satisfies UaRuleResult);
  })

  .delete('/ua-rules/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const ruleId = c.req.param('ruleId');
    await auditedWrite({
      actor: actorFrom(c),
      action: 'firewall.ua_rule.delete',
      targetScope: 'zone:' + ctx.zone.cfZoneId,
      summary: `Delete user agent rule ${ruleId}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, UA_RULES_PATH + '/' + seg('ruleId', ruleId)), { method: 'DELETE', priority: ctx.priority }));
    return c.json({ deleted: true, id: ruleId });
  })

  .get('/lockdowns', async (c) => {
    const ctx = await zoneFromRequest(c);
    const raw = await cfFetchAll(ctx.auth, zonePath(ctx, LOCKDOWNS_PATH), { priority: ctx.priority });
    const rules: LockdownView[] = raw.map(serializeLockdown).filter(present);
    return c.json({ zone: { name: ctx.zone.name, plan: ctx.plan }, limit: LOCKDOWN_LIMITS[ctx.plan], rules } satisfies LockdownList);
  })

  .post('/lockdowns', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    // "Cloudflare Zone Lockdown is available on paid plans."
    if (LOCKDOWN_LIMITS[ctx.plan] === 0) throw new ApiError(400, 'Zone Lockdown needs a paid plan. Use a custom rule to allow only some IP addresses.');
    const input = await parseLockdown(c.req.raw, ctx.zone.name);
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: 'firewall.lockdown.create',
      targetScope: 'zone:' + ctx.zone.cfZoneId,
      summary: `Create Zone Lockdown rule for ${input.urls.join(', ').slice(0, 200)} allowing ${input.addresses.length} address(es)${input.paused ? ' (paused)' : ''}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, LOCKDOWNS_PATH), { method: 'POST', body: lockdownBody(input), priority: ctx.priority }));
    return c.json({ rule: returned(serializeLockdown(result)) } satisfies LockdownResult, 201);
  })

  .put('/lockdowns/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const ruleId = c.req.param('ruleId');
    const input = await parseLockdown(c.req.raw, ctx.zone.name);
    const { result } = await auditedWrite({
      actor: actorFrom(c),
      action: 'firewall.lockdown.update',
      targetScope: 'zone:' + ctx.zone.cfZoneId,
      summary: `Update Zone Lockdown rule ${ruleId}: ${input.urls.join(', ').slice(0, 200)} allowing ${input.addresses.length} address(es)${input.paused ? ', paused' : ', active'}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, LOCKDOWNS_PATH + '/' + seg('ruleId', ruleId)), { method: 'PUT', body: lockdownBody(input), priority: ctx.priority }));
    return c.json({ rule: returned(serializeLockdown(result)) } satisfies LockdownResult);
  })

  .delete('/lockdowns/:ruleId', async (c) => {
    const ctx = await zoneFromRequest(c, 'rulesets:write');
    const ruleId = c.req.param('ruleId');
    await auditedWrite({
      actor: actorFrom(c),
      action: 'firewall.lockdown.delete',
      targetScope: 'zone:' + ctx.zone.cfZoneId,
      summary: `Delete Zone Lockdown rule ${ruleId}`,
      secret: ctx.auth.secret,
    }, () => cfFetch(ctx.auth, zonePath(ctx, LOCKDOWNS_PATH + '/' + seg('ruleId', ruleId)), { method: 'DELETE', priority: ctx.priority }));
    return c.json({ deleted: true, id: ruleId });
  });

/** URLs are checked against the zone's name, which is only known once the zone is resolved. */
async function parseLockdown(request: Request, zoneName: string) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ApiError(400, 'Invalid request', { issues: [{ path: '', code: 'custom', message: 'Body is not JSON', params: { key: 'json' } }] });
  }
  const parsed = lockdownInputSchema(zoneName).safeParse(body);
  if (!parsed.success) {
    throw new ApiError(400, 'Invalid request', { issues: fieldIssues(parsed.error.issues) });
  }
  return parsed.data;
}
