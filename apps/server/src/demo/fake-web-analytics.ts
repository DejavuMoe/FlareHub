import type { DemoAccount } from './data';
import { fail, notFound, ok, route } from './router';
import { daysAgo, hex, newId, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Web Analytics (RUM): sites of an account (`/rum/site_info`) and the rules of a site's ruleset (`/rum/v2`). A site
// on a zone has the beacon injected (`auto_install`) and a ruleset; a site on any other host only has its snippet.
// One site per zone and per host. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface Rule {
  id: string;
  host: string;
  paths: string[];
  inclusive: boolean;
  is_paused: boolean;
  priority: number;
  created: string;
}

interface Site {
  site_tag: string;
  site_token: string;
  host: string | null;
  zone_tag: string | null;
  zone_name: string | null;
  auto_install: boolean;
  enabled: boolean;
  lite: boolean;
  created: string;
  ruleset_id: string | null;
  rules: Rule[];
}

const store = new Map<string, Site[]>();

function rule(host: string, paths: string[], inclusive: boolean, priority: number, age: number, paused = false): Rule {
  return { id: newId('rum-rule', 32), host, paths, inclusive, is_paused: paused, priority, created: daysAgo(age) };
}

function site(account: DemoAccount, target: { zone?: string; host?: string }, age: number, extra: Partial<Site> = {}): Site {
  const zone = target.zone ? account.zones.find((item) => item.name === target.zone) : undefined;
  const tag = hex(`rum:${account.id}:${target.zone ?? target.host}`, 32);
  return {
    site_tag: tag,
    site_token: hex(`rum-token:${tag}`, 32),
    host: target.host ?? null,
    zone_tag: zone?.id ?? null,
    zone_name: zone?.name ?? null,
    auto_install: Boolean(zone),
    enabled: true,
    lite: false,
    created: daysAgo(age),
    ruleset_id: zone ? newId('rum-ruleset', 32) : null,
    rules: [],
    ...extra,
  };
}

function sitesOf(account: DemoAccount): Site[] {
  let sites = store.get(account.id);
  if (!sites) {
    sites = [];
    if (account.key === 'northwind') {
      const apex = site(account, { zone: 'northwind.example' }, 210);
      apex.rules = [rule('northwind.example', ['*'], true, 1, 210), rule('northwind.example', ['/admin*', '/checkout/*'], false, 2, 90)];
      const docs = site(account, { zone: 'northwind-docs.example' }, 120, { lite: true });
      docs.rules = [rule('northwind-docs.example', ['*'], true, 1, 120)];
      sites.push(apex, docs, site(account, { host: 'status.northwind.io' }, 45));
    } else if (account.key === 'aurora') {
      const press = site(account, { zone: 'aurora-press.example' }, 60, { enabled: false });
      press.rules = [rule('aurora-press.example', ['*'], true, 1, 60)];
      sites.push(press);
    }
    store.set(account.id, sites);
  }
  return sites;
}

function snippet(token: string): string {
  return `<!-- Cloudflare Web Analytics --><script defer src='https://static.cloudflareinsights.com/beacon.min.js' data-cf-beacon='{"token": "${token}"}'></script><!-- End Cloudflare Web Analytics -->`;
}

function result(s: Site) {
  return {
    site_tag: s.site_tag,
    site_token: s.site_token,
    host: s.host ?? undefined,
    zone_tag: s.zone_tag ?? undefined,
    auto_install: s.auto_install,
    lite: s.lite,
    created: s.created,
    snippet: snippet(s.site_token),
    ruleset: s.ruleset_id ? { id: s.ruleset_id, enabled: s.enabled, zone_name: s.zone_name ?? '', zone_tag: s.zone_tag ?? '' } : undefined,
    rules: s.rules,
  };
}

function findSite(account: DemoAccount, tag: string): Site {
  const found = sitesOf(account).find((item) => item.site_tag === tag);
  if (!found) notFound('Site');
  return found!;
}

function siteByRuleset(account: DemoAccount, rulesetId: string): Site {
  const found = sitesOf(account).find((item) => item.ruleset_id === rulesetId);
  if (!found) notFound('Ruleset');
  return found!;
}

function ruleFields(body: Record<string, any> | undefined) {
  if (typeof body?.host !== 'string' || !body.host) fail(400, 1001, 'host is required');
  const paths = Array.isArray(body!.paths) ? body!.paths.filter((path: unknown) => typeof path === 'string' && path) : [];
  if (!paths.length) fail(400, 1002, 'paths must list at least one path');
  return { host: body!.host as string, paths: paths as string[], inclusive: body!.inclusive !== false, is_paused: body!.is_paused === true };
}

export function registerWebAnalyticsRoutes(): void {
  route('GET', '/accounts/:accountId/rum/site_info/list', (req) => {
    const sites = sitesOf(req.account).slice().sort((a, b) => a.created.localeCompare(b.created));
    return ok(sites.map(result), { result_info: { page: 1, per_page: 100, count: sites.length, total_count: sites.length } });
  });

  route('POST', '/accounts/:accountId/rum/site_info', (req) => {
    const sites = sitesOf(req.account);
    const zoneTag = typeof req.body?.zone_tag === 'string' ? req.body.zone_tag : null;
    const host = typeof req.body?.host === 'string' ? req.body.host.toLowerCase() : null;
    if (!zoneTag && !host) fail(400, 1001, 'Either zone_tag or host is required');
    if (zoneTag) {
      const zone = req.account.zones.find((item) => item.id === zoneTag);
      if (!zone) fail(400, 1003, 'The zone does not belong to this account');
      if (sites.some((item) => item.zone_tag === zoneTag)) fail(409, 1004, 'This zone already has a Web Analytics site');
      const created = site(req.account, { zone: zone!.name }, 0, { created: nowIso(), auto_install: req.body?.auto_install !== false });
      created.rules = [rule(zone!.name, ['*'], true, 1, 0)];
      sites.push(created);
      return result(created);
    }
    if (sites.some((item) => item.host === host)) fail(409, 1005, 'This host already has a Web Analytics site');
    const created = site(req.account, { host: host! }, 0, { created: nowIso() });
    sites.push(created);
    return result(created);
  });

  route('GET', '/accounts/:accountId/rum/site_info/:siteId', (req) => result(findSite(req.account, req.params.siteId!)));

  route('PUT', '/accounts/:accountId/rum/site_info/:siteId', (req) => {
    const s = findSite(req.account, req.params.siteId!);
    if (typeof req.body?.auto_install === 'boolean') {
      if (req.body.auto_install && !s.zone_tag) fail(400, 1006, 'auto_install needs a zone_tag');
      s.auto_install = req.body.auto_install;
    }
    if (req.body?.enabled !== undefined) {
      if (!s.auto_install) fail(400, 1007, 'enabled can be set only when auto_install is true');
      s.enabled = req.body.enabled === true;
    }
    if (typeof req.body?.lite === 'boolean') s.lite = req.body.lite;
    return result(s);
  });

  route('DELETE', '/accounts/:accountId/rum/site_info/:siteId', (req) => {
    const sites = sitesOf(req.account);
    const s = findSite(req.account, req.params.siteId!);
    sites.splice(sites.indexOf(s), 1);
    return { site_tag: s.site_tag };
  });

  route('GET', '/accounts/:accountId/rum/v2/:rulesetId/rules', (req) => {
    const s = siteByRuleset(req.account, req.params.rulesetId!);
    return { ruleset: result(s).ruleset, rules: s.rules };
  });

  route('POST', '/accounts/:accountId/rum/v2/:rulesetId/rule', (req) => {
    const s = siteByRuleset(req.account, req.params.rulesetId!);
    const created: Rule = { id: newId('rum-rule', 32), ...ruleFields(req.body), priority: s.rules.length + 1, created: nowIso() };
    s.rules.push(created);
    return created;
  });

  route('PUT', '/accounts/:accountId/rum/v2/:rulesetId/rule/:ruleId', (req) => {
    const s = siteByRuleset(req.account, req.params.rulesetId!);
    const existing = s.rules.find((item) => item.id === req.params.ruleId);
    if (!existing) notFound('Rule');
    Object.assign(existing!, ruleFields(req.body));
    return existing;
  });

  route('DELETE', '/accounts/:accountId/rum/v2/:rulesetId/rule/:ruleId', (req) => {
    const s = siteByRuleset(req.account, req.params.rulesetId!);
    const index = s.rules.findIndex((item) => item.id === req.params.ruleId);
    if (index < 0) notFound('Rule');
    const [removed] = s.rules.splice(index, 1);
    s.rules.forEach((item, i) => { item.priority = i + 1; });
    return { id: removed!.id };
  });
}
