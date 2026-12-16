import type { DemoPlan, DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { fail, notFound, page, route, upstreamFailure } from './router';
import { clone, daysAgo, hex, newId, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// User Agent Blocking (`/firewall/ua_rules`) and Zone Lockdown (`/firewall/lockdowns`).
//
// The limits are Cloudflare's per-plan rule counts. The error codes and messages are the fake's own: Cloudflare
// documents neither, so the server must not depend on them.
// ---------------------------------------------------------------------------------------

const UA_LIMITS: Record<DemoPlan, number> = { free: 10, pro: 50, business: 250, enterprise: 1000 };
const LOCKDOWN_LIMITS: Record<DemoPlan, number> = { free: 0, pro: 3, business: 10, enterprise: 200 };
const UA_MODES = ['block', 'challenge', 'js_challenge', 'managed_challenge'];

type Rule = Record<string, any>;

const UA_SEEDS: Record<string, Array<[mode: string, userAgent: string, description: string, paused: boolean]>> = {
  'northwind.example': [
    ['block', 'Mozilla/5.0 (compatible; ScrapeKit/3.2; +https://scrapekit.example/bot)', 'Price scraper, ticket SEC-1101', false],
    ['managed_challenge', 'python-requests/2.31.0', 'Scripts that skip the public API', false],
    ['js_challenge', 'Go-http-client/1.1', '', false],
    ['block', 'Wget/1.21.4', 'Site mirror in March; paused once the vendor stopped', true],
  ],
  'northwind-shop.example': [
    ['block', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/120.0.0.0 Safari/537.36', 'Headless checkout bots', false],
  ],
  'northwind-labs.example': [['challenge', 'curl/8.4.0', 'Experiment: challenge command-line clients', false]],
  'aurora-studio.example': [['block', 'Mozilla/5.0 (compatible; ImageHarvester/1.0)', 'Image scraper', false]],
};

interface LockdownSeed {
  description: string;
  urls: string[];
  addresses: Array<[target: 'ip' | 'ip_range', value: string]>;
  priority?: number;
  paused?: boolean;
  ageDays: number;
}

const LOCKDOWN_SEEDS: Record<string, LockdownSeed[]> = {
  'northwind.example': [
    { description: 'Admin panel: office network and the FlareHub server only', urls: ['northwind.example/admin/*'], addresses: [['ip_range', '198.51.100.0/24'], ['ip', '203.0.113.7']], priority: 1, ageDays: 300 },
    { description: 'Staging site', urls: ['staging.northwind.example/*'], addresses: [['ip_range', '198.51.100.0/24']], priority: 2, ageDays: 120 },
    { description: 'Metrics for the uptime monitor', urls: ['northwind.example/metrics', 'northwind.example/healthz'], addresses: [['ip', '203.0.113.10'], ['ip', '2001:db8:10::10']], paused: true, ageDays: 40 },
  ],
  'northwind-shop.example': [
    { description: 'Order export for the warehouse', urls: ['northwind-shop.example/api/export/*'], addresses: [['ip', '203.0.113.7']], ageDays: 200 },
  ],
  // Pro allows three rules: this zone has used them all.
  'aurora-press.example': [
    { description: 'WordPress admin', urls: ['aurora-press.example/wp-admin/*', 'aurora-press.example/wp-login.php'], addresses: [['ip', '198.51.100.90']], priority: 1, ageDays: 330 },
    { description: 'XML-RPC', urls: ['aurora-press.example/xmlrpc.php'], addresses: [['ip', '198.51.100.90']], ageDays: 330 },
    { description: 'Preview builds', urls: ['preview.aurora-press.example/*'], addresses: [['ip', '198.51.100.90'], ['ip_range', '198.51.100.0/24']], ageDays: 60 },
  ],
};

const uaStore = new Map<string, Rule[]>();
const lockdownStore = new Map<string, Rule[]>();

function uaRulesOf(zone: DemoZone): Rule[] {
  let rules = uaStore.get(zone.id);
  if (!rules) {
    rules = (UA_SEEDS[zone.name] ?? []).map(([mode, value, description, paused], i) => ({
      id: hex(`ua-rule:${zone.id}:${i}`), paused, description, mode, configuration: { target: 'ua', value },
    }));
    uaStore.set(zone.id, rules);
  }
  return rules;
}

function lockdownsOf(zone: DemoZone): Rule[] {
  let rules = lockdownStore.get(zone.id);
  if (!rules) {
    rules = (LOCKDOWN_SEEDS[zone.name] ?? []).map((seed, i) => ({
      id: hex(`lockdown:${zone.id}:${i}`),
      created_on: daysAgo(seed.ageDays),
      modified_on: daysAgo(Math.max(seed.ageDays - 7, 0)),
      paused: seed.paused ?? false,
      description: seed.description,
      urls: [...seed.urls],
      configurations: seed.addresses.map(([target, value]) => ({ target, value })),
      ...(seed.priority !== undefined ? { priority: seed.priority } : {}),
    }));
    lockdownStore.set(zone.id, rules);
  }
  return rules;
}

function find(rules: Rule[], id: string | undefined, what: string): Rule {
  const rule = rules.find((r) => r.id === id);
  if (!rule) notFound(what);
  return rule;
}

function removeFrom(rules: Rule[], id: string | undefined, what: string) {
  const index = rules.findIndex((r) => r.id === id);
  if (index < 0) notFound(what);
  rules.splice(index, 1);
  return { id };
}

/** `mode` and `configuration` as the UA endpoints take them. */
function uaFields(body: Rule | undefined): { mode: string; value: string } {
  const mode = String(body?.mode ?? '');
  const target = body?.configuration?.target;
  const value = typeof body?.configuration?.value === 'string' ? body.configuration.value : '';
  if (!UA_MODES.includes(mode)) fail(400, 10009, 'firewalluablock.api.validation_error: mode must be block, challenge, js_challenge or managed_challenge');
  if (target !== 'ua' || !value) fail(400, 10009, 'firewalluablock.api.validation_error: configuration must be { target: "ua", value }');
  if (typeof body?.description === 'string' && body.description.length > 1024) fail(400, 10009, 'firewalluablock.api.validation_error: description is too long');
  return { mode, value };
}

function lockdownFields(body: Rule | undefined) {
  const urls = body?.urls;
  const configurations = body?.configurations;
  if (!Array.isArray(urls) || !urls.length || urls.some((url) => typeof url !== 'string' || !url)) fail(400, 10009, 'zonelockdown.api.validation_error: urls are required');
  if (!Array.isArray(configurations) || !configurations.length
    || configurations.some((entry) => !['ip', 'ip_range'].includes(entry?.target) || typeof entry?.value !== 'string' || !entry.value)) {
    fail(400, 10009, 'zonelockdown.api.validation_error: configurations must list ip or ip_range targets');
  }
  if (body?.priority !== undefined && (typeof body.priority !== 'number' || !Number.isInteger(body.priority))) fail(400, 10009, 'zonelockdown.api.validation_error: priority must be an integer');
  return {
    urls: [...urls] as string[],
    configurations: configurations.map((entry: Rule) => ({ target: entry.target, value: entry.value })),
    description: typeof body?.description === 'string' ? body.description : '',
    paused: body?.paused === true,
    priority: typeof body?.priority === 'number' ? body.priority : undefined,
  };
}

export function registerFirewallToolRoutes(): void {
  const uaBase = '/zones/:zoneId/firewall/ua_rules';
  route('GET', uaBase, (req) => {
    if (req.zone.flaky) upstreamFailure();
    return page(clone(uaRulesOf(req.zone)), req.query);
  });
  route('POST', uaBase, (req) => {
    const rules = uaRulesOf(req.zone);
    const { mode, value } = uaFields(req.body);
    if (rules.length >= UA_LIMITS[req.zone.plan]) fail(400, 10009, `firewalluablock.api.limit_exceeded: this zone can have ${UA_LIMITS[req.zone.plan]} user agent rules`);
    if (rules.some((r) => r.configuration.value === value)) fail(400, 10009, 'firewalluablock.api.duplicate_of_existing');
    const rule = { id: newId('ua-rule'), paused: req.body?.paused === true, description: req.body?.description ?? '', mode, configuration: { target: 'ua', value } };
    rules.unshift(rule);
    return clone(rule);
  });
  route('GET', `${uaBase}/:ruleId`, (req) => clone(find(uaRulesOf(req.zone), req.params.ruleId, 'User agent rule')));
  route('PUT', `${uaBase}/:ruleId`, (req) => {
    const rules = uaRulesOf(req.zone);
    const rule = find(rules, req.params.ruleId, 'User agent rule');
    // The PUT body names the rule again.
    if (req.body?.id !== rule.id) fail(400, 10009, 'firewalluablock.api.validation_error: id is required and must match the rule');
    const { mode, value } = uaFields(req.body);
    if (rules.some((r) => r !== rule && r.configuration.value === value)) fail(400, 10009, 'firewalluablock.api.duplicate_of_existing');
    Object.assign(rule, {
      mode,
      configuration: { target: 'ua', value },
      description: typeof req.body?.description === 'string' ? req.body.description : rule.description,
      paused: typeof req.body?.paused === 'boolean' ? req.body.paused : rule.paused,
    });
    return clone(rule);
  });
  route('DELETE', `${uaBase}/:ruleId`, (req) => removeFrom(uaRulesOf(req.zone), req.params.ruleId, 'User agent rule'));

  const lockdownBase = '/zones/:zoneId/firewall/lockdowns';
  route('GET', lockdownBase, (req) => {
    if (req.zone.flaky) upstreamFailure();
    return page(clone(lockdownsOf(req.zone)), req.query);
  });
  route('POST', lockdownBase, (req) => {
    const limit = LOCKDOWN_LIMITS[req.zone.plan];
    if (limit === 0) fail(403, 10009, 'zonelockdown.api.not_entitled: Zone Lockdown is available on paid plans');
    const rules = lockdownsOf(req.zone);
    if (rules.length >= limit) fail(400, 10009, `zonelockdown.api.limit_exceeded: this zone can have ${limit} Zone Lockdown rules`);
    const { priority, ...fields } = lockdownFields(req.body);
    const rule = { id: newId('lockdown'), created_on: nowIso(), modified_on: nowIso(), ...fields, ...(priority !== undefined ? { priority } : {}) };
    rules.unshift(rule);
    return clone(rule);
  });
  route('GET', `${lockdownBase}/:ruleId`, (req) => clone(find(lockdownsOf(req.zone), req.params.ruleId, 'Zone Lockdown rule')));
  route('PUT', `${lockdownBase}/:ruleId`, (req) => {
    const rule = find(lockdownsOf(req.zone), req.params.ruleId, 'Zone Lockdown rule');
    const { priority, ...fields } = lockdownFields(req.body);
    Object.assign(rule, fields, { modified_on: nowIso() });
    if (priority === undefined) delete rule.priority;
    else rule.priority = priority;
    return clone(rule);
  });
  route('DELETE', `${lockdownBase}/:ruleId`, (req) => removeFrom(lockdownsOf(req.zone), req.params.ruleId, 'Zone Lockdown rule'));

  onZoneDeleted((zone) => {
    uaStore.delete(zone.id);
    lockdownStore.delete(zone.id);
  });
}
