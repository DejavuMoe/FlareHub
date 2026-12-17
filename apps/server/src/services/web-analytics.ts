import type { CreateRumSiteInput, RumRuleInput, UpdateRumSiteInput } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { sqlite } from '../db';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Web Analytics (RUM) sites (`/accounts/{account_id}/rum/site_info`) and the rules of their rulesets
 * (`/accounts/{account_id}/rum/v2/{ruleset_id}/rules`). A site either has the beacon injected into a proxied zone
 * (`auto_install`) or is any host that pastes the JS snippet itself.
 */

export interface RumRule {
  id: string;
  host: string;
  paths: string[];
  inclusive: boolean;
  isPaused: boolean;
  priority: number | null;
  created: string | null;
}

export interface RumSite {
  siteTag: string;
  /** The zone or host the site measures. */
  name: string;
  host: string | null;
  zoneTag: string | null;
  autoInstall: boolean;
  /** Injection on or off (auto-installed sites only). */
  enabled: boolean;
  /** Skip injecting for EU visitors. */
  lite: boolean;
  created: string | null;
  snippet: string;
  rulesetId: string | null;
  rules: RumRule[];
}

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);

export function serializeRule(raw: unknown): RumRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    host: str(r.host) ?? '',
    paths: Array.isArray(r.paths) ? r.paths.filter((path): path is string => typeof path === 'string') : [],
    inclusive: r.inclusive !== false,
    isPaused: r.is_paused === true,
    priority: typeof r.priority === 'number' ? r.priority : null,
    created: str(r.created),
  };
}

const byPriority = (a: RumRule, b: RumRule) => (a.priority ?? 0) - (b.priority ?? 0);

export function serializeSite(raw: unknown): RumSite | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const siteTag = str(r.site_tag);
  if (!siteTag) return null;
  const ruleset = r.ruleset && typeof r.ruleset === 'object' ? (r.ruleset as Raw) : null;
  const zoneTag = str(r.zone_tag) ?? str(ruleset?.zone_tag);
  const host = str(r.host);
  const autoInstall = r.auto_install === true;
  return {
    siteTag,
    name: str(ruleset?.zone_name) ?? host ?? zoneTag ?? siteTag,
    host,
    zoneTag,
    autoInstall,
    enabled: autoInstall ? ruleset?.enabled !== false : true,
    lite: r.lite === true,
    created: str(r.created),
    snippet: str(r.snippet) ?? '',
    rulesetId: str(ruleset?.id),
    rules: (Array.isArray(r.rules) ? r.rules : []).map(serializeRule).filter((rule): rule is RumRule => rule !== null).sort(byPriority),
  };
}

const sitesPath = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/rum/site_info${suffix}`);

/** The account's zones, with the site that measures each, if any (one site per zone). */
function accountZones(ctx: AccountContext, sites: RumSite[]) {
  const rows = sqlite.query<{ cf_zone_id: string; name: string }, [string]>(
    'SELECT DISTINCT cf_zone_id, name FROM cf_zones WHERE cf_account_id = ? ORDER BY name'
  ).all(ctx.cfAccountId);
  const taken = new Map(sites.filter((site) => site.zoneTag).map((site) => [site.zoneTag!, site.siteTag]));
  return rows.map((row) => ({ tag: row.cf_zone_id, name: row.name, siteTag: taken.get(row.cf_zone_id) ?? null }));
}

export async function listSites(ctx: AccountContext): Promise<RumSite[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, sitesPath(ctx, '/list'), {
    priority: ctx.priority,
    query: { per_page: 100, page: 1, order_by: 'created' },
  });
  const sites = (Array.isArray(res.result) ? res.result : []).map(serializeSite).filter((site): site is RumSite => site !== null);
  // Name sites without a ruleset after their zone when FlareHub knows it.
  const names = new Map(accountZones(ctx, []).map((zone) => [zone.tag, zone.name]));
  return sites.map((site) => (site.zoneTag && site.name === site.zoneTag && names.has(site.zoneTag) ? { ...site, name: names.get(site.zoneTag)! } : site));
}

export async function webAnalyticsOverview(ctx: AccountContext) {
  const sites = await listSites(ctx);
  return { sites, zones: accountZones(ctx, sites) };
}

export async function getSite(ctx: AccountContext, siteTag: string): Promise<RumSite> {
  let raw: unknown;
  try {
    raw = (await cfFetch<unknown>(ctx.auth, sitesPath(ctx, `/${encodeURIComponent(siteTag)}`), { priority: ctx.priority })).result;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Web Analytics site not found');
    throw err;
  }
  const site = serializeSite(raw);
  if (!site) throw new ApiError(404, 'Web Analytics site not found');
  return site;
}

const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;

export async function createSite(ctx: AccountContext, actor: Actor, input: CreateRumSiteInput): Promise<RumSite> {
  let body: Record<string, unknown>;
  let label: string;
  if (input.kind === 'zone') {
    const zone = accountZones(ctx, await listSites(ctx)).find((item) => item.tag === input.zoneTag);
    if (!zone) throw fieldProblem('zoneTag', 'required', 'Choose a zone of this account');
    if (zone.siteTag) throw fieldProblem('zoneTag', 'taken', `${zone.name} already has a Web Analytics site`);
    body = { zone_tag: zone.tag, auto_install: true };
    label = zone.name;
  } else {
    body = { host: input.host, auto_install: false };
    label = input.host;
  }
  return auditedWrite(
    { actor, action: 'web_analytics.site.create', targetScope: scope(ctx), summary: `Added Web Analytics site ${label}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, sitesPath(ctx), { priority: ctx.priority, method: 'POST', body });
      const site = serializeSite(res.result);
      if (!site) throw new ApiError(502, 'Cloudflare did not return the new site');
      return site.name === site.zoneTag ? { ...site, name: label } : site;
    }
  );
}

function fieldProblem(path: string, key: string, message: string) {
  return new ApiError(400, message, { issues: [{ path, code: 'custom', message, params: { key } }] });
}

/** PUT sends the whole site, so the current values fill in what the change leaves out. */
export async function updateSite(ctx: AccountContext, actor: Actor, siteTag: string, input: UpdateRumSiteInput): Promise<RumSite> {
  const site = await getSite(ctx, siteTag);
  const autoInstall = input.autoInstall ?? site.autoInstall;
  if (!autoInstall && (input.enabled !== undefined || input.lite !== undefined)) {
    throw new ApiError(400, 'Turning injection on or off, and skipping EU visitors, apply only to sites with automatic setup');
  }
  if (autoInstall && !site.zoneTag) throw new ApiError(400, 'Only a site on a proxied zone can be set up automatically');
  const body: Record<string, unknown> = { auto_install: autoInstall };
  if (site.zoneTag) body.zone_tag = site.zoneTag;
  if (site.host) body.host = site.host;
  if (autoInstall) {
    body.enabled = input.enabled ?? site.enabled;
    body.lite = input.lite ?? site.lite;
  }
  const changes = [
    input.enabled !== undefined && (input.enabled ? 'injection on' : 'injection off'),
    input.lite !== undefined && (input.lite ? 'skip EU visitors' : 'measure EU visitors'),
    input.autoInstall !== undefined && (input.autoInstall ? 'automatic setup' : 'manual setup'),
  ].filter(Boolean).join(', ');
  return auditedWrite(
    { actor, action: 'web_analytics.site.update', targetScope: scope(ctx), summary: `Web Analytics site ${site.name}: ${changes}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, sitesPath(ctx, `/${encodeURIComponent(siteTag)}`), { priority: ctx.priority, method: 'PUT', body });
      const next = serializeSite(res.result) ?? { ...site, autoInstall, enabled: Boolean(body.enabled ?? true), lite: Boolean(body.lite) };
      return { ...next, name: next.name === next.zoneTag ? site.name : next.name };
    }
  );
}

export async function deleteSite(ctx: AccountContext, actor: Actor, siteTag: string): Promise<void> {
  const site = await getSite(ctx, siteTag);
  await auditedWrite(
    { actor, action: 'web_analytics.site.delete', targetScope: scope(ctx), summary: `Deleted Web Analytics site ${site.name}`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, sitesPath(ctx, `/${encodeURIComponent(siteTag)}`), { priority: ctx.priority, method: 'DELETE' })
  );
}

async function rulesetOf(ctx: AccountContext, siteTag: string) {
  const site = await getSite(ctx, siteTag);
  if (!site.rulesetId) throw new ApiError(400, 'Rules apply only to sites with automatic setup');
  return site;
}

const ruleBody = (input: RumRuleInput) => ({
  host: input.host, paths: input.paths, inclusive: input.inclusive ?? true, is_paused: input.isPaused ?? false,
});
const describeRule = (input: RumRuleInput) => `${input.inclusive === false ? 'exclude' : 'include'} ${input.host}${input.paths.join(',')}`;

export async function createRule(ctx: AccountContext, actor: Actor, siteTag: string, input: RumRuleInput): Promise<RumRule> {
  const site = await rulesetOf(ctx, siteTag);
  return auditedWrite(
    { actor, action: 'web_analytics.rule.create', targetScope: scope(ctx), summary: `Web Analytics ${site.name}: added rule ${describeRule(input)}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, accountPath(ctx, `/rum/v2/${encodeURIComponent(site.rulesetId!)}/rule`), {
        priority: ctx.priority, method: 'POST', body: ruleBody(input),
      });
      return serializeRule(res.result) ?? { id: '', host: input.host, paths: input.paths, inclusive: input.inclusive ?? true, isPaused: input.isPaused ?? false, priority: null, created: null };
    }
  );
}

export async function updateRule(ctx: AccountContext, actor: Actor, siteTag: string, ruleId: string, input: RumRuleInput): Promise<RumRule> {
  const site = await rulesetOf(ctx, siteTag);
  if (!site.rules.some((rule) => rule.id === ruleId)) throw new ApiError(404, 'Rule not found');
  return auditedWrite(
    { actor, action: 'web_analytics.rule.update', targetScope: scope(ctx), summary: `Web Analytics ${site.name}: rule ${describeRule(input)}${input.isPaused ? ' (paused)' : ''}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, accountPath(ctx, `/rum/v2/${encodeURIComponent(site.rulesetId!)}/rule/${encodeURIComponent(ruleId)}`), {
        priority: ctx.priority, method: 'PUT', body: ruleBody(input),
      });
      return serializeRule(res.result) ?? { id: ruleId, host: input.host, paths: input.paths, inclusive: input.inclusive ?? true, isPaused: input.isPaused ?? false, priority: null, created: null };
    }
  );
}

export async function deleteRule(ctx: AccountContext, actor: Actor, siteTag: string, ruleId: string): Promise<void> {
  const site = await rulesetOf(ctx, siteTag);
  const rule = site.rules.find((item) => item.id === ruleId);
  if (!rule) throw new ApiError(404, 'Rule not found');
  await auditedWrite(
    { actor, action: 'web_analytics.rule.delete', targetScope: scope(ctx), summary: `Web Analytics ${site.name}: deleted rule ${describeRule(rule)}`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, accountPath(ctx, `/rum/v2/${encodeURIComponent(site.rulesetId!)}/rule/${encodeURIComponent(ruleId)}`), { priority: ctx.priority, method: 'DELETE' })
  );
}
