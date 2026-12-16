import type { DemoZone } from './data';
import { onZoneDeleted } from './fake-core';
import { fail, notFound, route } from './router';
import { daysAgo, hex, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// Page Rules: a few legacy rules on some zones, listed, turned on or off and deleted. Creating new ones is not
// modelled (FlareHub converts them to modern rules instead).
// ---------------------------------------------------------------------------------------

interface PageRule {
  id: string;
  targets: Array<{ target: 'url'; constraint: { operator: 'matches'; value: string } }>;
  actions: Array<{ id: string; value?: unknown }>;
  priority: number;
  status: 'active' | 'disabled';
  created_on: string;
  modified_on: string;
}

type Seed = [pattern: string, actions: PageRule['actions'], status: PageRule['status'], ageDays: number];

const SEEDS: Record<string, Seed[]> = {
  'northwind.example': [
    ['northwind.example/blog/*', [{ id: 'forwarding_url', value: { url: 'https://blog.northwind.example/$1', status_code: 301 } }], 'active', 1400],
    ['*northwind.example/static/*', [
      { id: 'cache_level', value: 'cache_everything' },
      { id: 'edge_cache_ttl', value: 2_592_000 },
      { id: 'browser_cache_ttl', value: 86_400 },
      { id: 'cache_deception_armor', value: 'on' },
    ], 'active', 1100],
    ['northwind.example/account/*', [
      { id: 'cache_level', value: 'bypass' },
      { id: 'security_level', value: 'high' },
      { id: 'browser_check', value: 'on' },
      { id: 'waf', value: 'on' },
    ], 'active', 900],
    ['legacy.northwind.example/*', [
      { id: 'host_header_override', value: 'legacy-origin.northwind.example' },
      { id: 'resolve_override', value: 'legacy-origin.northwind.example' },
      { id: 'true_client_ip_header', value: 'on' },
      { id: 'cache_key_fields', value: { query_string: { exclude: '*' } } },
    ], 'active', 700],
    ['http://*northwind.example/*', [{ id: 'always_use_https' }], 'disabled', 1600],
  ],
  'northwind-labs.example': [
    ['www.northwind-labs.example/*', [{ id: 'forwarding_url', value: { url: 'https://northwind-labs.example/$1', status_code: 301 } }], 'active', 300],
  ],
  'aurora-studio.example': [
    ['aurora-studio.example/assets/*', [
      { id: 'cache_level', value: 'cache_everything' },
      { id: 'cache_ttl_by_status', value: { '200-299': 604_800, '404': 'no-cache' } },
      { id: 'ip_geolocation', value: 'on' },
      { id: 'rocket_loader', value: 'off' },
    ], 'active', 500],
  ],
};

const state = new Map<string, PageRule[]>();

onZoneDeleted((zone) => state.delete(zone.id));

function rulesOf(zone: DemoZone): PageRule[] {
  let entry = state.get(zone.id);
  if (!entry) {
    const seeds = SEEDS[zone.name] ?? [];
    entry = seeds.map(([pattern, actions, status, age], index) => ({
      id: hex(`pagerule:${zone.id}:${pattern}`),
      targets: [{ target: 'url', constraint: { operator: 'matches', value: pattern } }],
      actions,
      priority: seeds.length - index,
      status,
      created_on: daysAgo(age),
      modified_on: daysAgo(Math.max(1, age - 200)),
    }));
    state.set(zone.id, entry);
  }
  return entry;
}

function find(zone: DemoZone, id: string): PageRule {
  const rule = rulesOf(zone).find((item) => item.id === id);
  if (!rule) notFound('Page Rule');
  return rule;
}

export function registerPageRuleRoutes(): void {
  route('GET', '/zones/:zoneId/pagerules', (req) => [...rulesOf(req.zone)].sort((a, b) => b.priority - a.priority));

  route('GET', '/zones/:zoneId/pagerules/:ruleId', (req) => find(req.zone, req.params.ruleId!));

  route('PATCH', '/zones/:zoneId/pagerules/:ruleId', (req) => {
    const rule = find(req.zone, req.params.ruleId!);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.status !== undefined && body.status !== 'active' && body.status !== 'disabled') fail(400, 1004, 'status must be active or disabled.');
    if (body.status) rule.status = body.status as PageRule['status'];
    rule.modified_on = nowIso();
    return rule;
  });

  route('DELETE', '/zones/:zoneId/pagerules/:ruleId', (req) => {
    const rule = find(req.zone, req.params.ruleId!);
    state.set(req.zone.id, rulesOf(req.zone).filter((item) => item !== rule));
    return { id: rule.id };
  });
}
