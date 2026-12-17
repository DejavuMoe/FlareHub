import type { DemoPlan, DemoZone } from './data';
import { hex, rand } from './util';

/**
 * Security events of the fake GraphQL API (`firewallEventsAdaptive`, `firewallEventsAdaptiveGroups` and their
 * `settings`). Every hour of every zone holds a fixed set of sampled events derived from the zone and the
 * timestamp; each stands for `sampleInterval` events, so grouped counts equal the sum over the single events.
 * The query text FlareHub builds is read for real: aliases, filters (as variables), dimensions, order and
 * limit, and the zone's limits are enforced the way Cloudflare does (too old, too wide, no grouped dataset on
 * Free).
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

interface Limits { enabled: boolean; maxDuration: number; maxPageSize: number; notOlderThan: number; availableFields: string[] }

function limitsOf(plan: DemoPlan): { events: Limits; groups: Limits } {
  const notOlderThan = 31 * 86_400;
  const maxDuration = plan === 'enterprise' ? 31 * 86_400 : 30 * 86_400;
  return {
    events: { enabled: true, maxDuration, maxPageSize: plan === 'free' ? 100 : 10_000, notOlderThan, availableFields: [] },
    groups: { enabled: plan !== 'free', maxDuration, maxPageSize: 10_000, notOlderThan, availableFields: [] },
  };
}

/** Events per hour at an average hour. */
const HOURLY_EVENTS: Record<DemoPlan, number> = { enterprise: 420, business: 140, pro: 45, free: 9 };

interface Pattern {
  weight: number;
  source: string;
  action: string;
  description?: string;
  ruleset?: string;
  paths: string[];
  query?: string;
  methods?: string[];
  countries: string[];
  agents: string[];
  hosts: Array<'' | 'www.' | 'api.' | 'shop.'>;
  status: number;
  /** Plans the pattern shows up on. */
  plans?: DemoPlan[];
}

const BROWSER = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
];
const TOOLS = ['python-requests/2.32.3', 'curl/8.7.1', 'Go-http-client/1.1', 'Mozilla/5.0 zgrab/0.x', 'Nuclei - Open-source project (github.com/projectdiscovery/nuclei)'];
const MANAGED = 'efb7b8c949ac4650a09736fc376e9aee';
const DDOS = '4d21379b4f9f4bb088e0729962c8b3cf';

const PATTERNS: Pattern[] = [
  { weight: 0.3, source: 'firewallCustom', action: 'block', description: 'Block scanners probing for secrets and legacy admin panels',
    paths: ['/.env', '/wp-login.php', '/.git/config', '/phpmyadmin/', '/xmlrpc.php', '/admin/config.php'], countries: ['US', 'NL', 'DE', 'SG', 'RU', 'CN'],
    agents: TOOLS, hosts: ['', 'www.'], status: 403 },
  { weight: 0.16, source: 'firewallCustom', action: 'managed_challenge', description: 'Challenge logins from outside our markets',
    paths: ['/login', '/account/login'], countries: ['BR', 'IN', 'VN', 'ID', 'NG', 'TR'], agents: BROWSER, hosts: ['www.', ''], status: 403 },
  { weight: 0.12, source: 'firewallManaged', action: 'block', description: 'SQLi - Comment', ruleset: MANAGED, paths: ['/search', '/products', '/api/v1/items'],
    query: "?q=1'%20OR%201=1--", countries: ['CN', 'RU', 'US', 'UA'], agents: TOOLS, hosts: ['www.', 'api.', 'shop.'], status: 403, plans: ['pro', 'business', 'enterprise'] },
  { weight: 0.06, source: 'firewallManaged', action: 'log', description: 'XSS - JavaScript Events', ruleset: MANAGED, paths: ['/search', '/comments'],
    query: '?q=%3Cimg%20onerror%3Dalert(1)%3E', countries: ['US', 'FR', 'GB'], agents: BROWSER, hosts: ['www.'], status: 200, plans: ['pro', 'business', 'enterprise'] },
  { weight: 0.1, source: 'rateLimit', action: 'block', description: 'Rate limit login attempts', paths: ['/api/login'], methods: ['POST'],
    countries: ['US', 'DE', 'VN', 'BR'], agents: TOOLS, hosts: ['api.', ''], status: 429 },
  { weight: 0.12, source: 'botFight', action: 'managed_challenge', paths: ['/', '/pricing', '/blog/'], countries: ['US', 'CN', 'SG', 'IE'],
    agents: ['Mozilla/5.0 (compatible; AhrefsBot/7.0)', 'Scrapy/2.11 (+https://scrapy.org)', ...TOOLS.slice(0, 2)], hosts: ['www.', ''], status: 403, plans: ['free', 'pro', 'business'] },
  { weight: 0.12, source: 'botManagement', action: 'block', description: 'Bot score below 10', paths: ['/', '/checkout', '/api/v1/cart'],
    countries: ['US', 'CN', 'SG', 'IE'], agents: ['HeadlessChrome/131.0.0.0', ...TOOLS.slice(0, 2)], hosts: ['www.', 'shop.'], status: 403, plans: ['enterprise'] },
  { weight: 0.05, source: 'securityLevel', action: 'managed_challenge', paths: ['/', '/contact'], countries: ['RU', 'CN', 'KP', 'IR'], agents: BROWSER, hosts: ['www.'], status: 403 },
  { weight: 0.03, source: 'ip', action: 'block', paths: ['/', '/feed.xml'], countries: ['NL', 'US'], agents: TOOLS, hosts: [''], status: 403 },
];

const INCIDENT: Pattern = {
  weight: 1, source: 'l7ddos', action: 'block', description: 'HTTP requests with unusual HTTP headers or URI path (signature #31)', ruleset: DDOS,
  paths: ['/', '/?rand=', '/api/v1/items'], countries: ['US', 'BR', 'VN', 'IN', 'ID', 'CN', 'RU', 'DE'], agents: [BROWSER[0]!, 'Mozilla/5.0'], hosts: ['www.', ''], status: 403,
};

const NETWORKS: Array<[string, string, number]> = [
  ['14061', 'DIGITALOCEAN-ASN', 167], ['16509', 'AMAZON-02', 3], ['4134', 'CHINANET-BACKBONE', 58], ['24940', 'HETZNER-AS', 88],
  ['45090', 'TENCENT-NET-AP', 43], ['396982', 'GOOGLE-CLOUD-PLATFORM', 34], ['8075', 'MICROSOFT-CORP-MSN-AS-BLOCK', 20], ['20473', 'AS-CHOOPA', 45],
  ['9009', 'M247', 185], ['7552', 'VIETTEL-AS-AP', 113],
];
const COLOS = ['SJC', 'FRA', 'SIN', 'NRT', 'AMS', 'IAD', 'GRU', 'BOM'];

type Row = Record<string, string | number>;

const pick = <T,>(items: readonly T[], seed: string) => items[Math.floor(rand(seed) * items.length)]!;

/** About three days ago at 19:00 UTC, the same hour the HTTP traffic model shows its incident. */
function incidentAt(now: number) {
  return Math.floor((now - 3 * DAY) / DAY) * DAY + 19 * HOUR;
}

function eventsInHour(zone: DemoZone, hourStart: number, _now: number): number {
  if (zone.accountKey === 'kite' || zone.status !== 'active' || zone.paused) return 0;
  const date = new Date(hourStart);
  const diurnal = 1 + 0.5 * Math.cos(((date.getUTCHours() - 14) / 24) * 2 * Math.PI);
  const noise = 0.6 + rand(`sev-noise:${zone.id}:${hourStart}`) * 0.8;
  return Math.round(HOURLY_EVENTS[zone.plan] * diurnal * noise * (0.8 + rand(`sev-scale:${zone.id}`) * 0.4));
}

const cache = new Map<string, Row[]>();

function hourRows(zone: DemoZone, hourStart: number, now: number): Row[] {
  const key = `${zone.id}:${hourStart}:${incidentAt(now)}`;
  const cached = cache.get(key);
  if (cached) return cached;
  const rows: Row[] = [];
  const add = (pattern: Pattern, count: number, seed: string) => {
    if (count <= 0) return;
    const network = pick(NETWORKS, `${seed}:net`);
    const host = pick(pattern.hosts, `${seed}:host`) + zone.name;
    const path = pick(pattern.paths, `${seed}:path`);
    const ipTail = Math.floor(rand(`${seed}:ip`) * 6);
    const action = pattern.action;
    rows.push({
      datetime: new Date(hourStart + Math.floor(rand(`${seed}:at`) * 3600) * 1000).toISOString().replace('.000Z', 'Z'),
      rayName: hex(`${seed}:ray`, 16),
      action,
      source: pattern.source,
      ruleId: pattern.description ? hex(`rule:${pattern.source}:${pattern.description}`, 32) : '',
      rulesetId: pattern.ruleset ?? (pattern.description && pattern.source === 'firewallCustom' ? hex(`ruleset:${zone.id}:custom`, 32) : ''),
      description: pattern.description ?? '',
      sampleInterval: count,
      clientIP: `${network[2]}.${(Number(network[0]) % 200) + 10}.${(ipTail * 37) % 250}.${(ipTail * 53 + 7) % 250}`,
      clientAsn: network[0],
      clientASNDescription: network[1],
      clientCountryName: pick(pattern.countries, `${seed}:country`),
      clientRequestHTTPMethodName: pick(pattern.methods ?? ['GET', 'GET', 'GET', 'POST'], `${seed}:method`),
      clientRequestHTTPProtocol: pick(['HTTP/1.1', 'HTTP/2', 'HTTP/2', 'HTTP/3'], `${seed}:proto`),
      clientRequestHTTPHost: host,
      clientRequestPath: path === '/?rand=' ? '/' : path,
      clientRequestQuery: path === '/?rand=' ? `?rand=${hex(`${seed}:q`, 6)}` : pattern.query ?? '',
      clientRefererHost: action === 'managed_challenge' && rand(`${seed}:ref`) < 0.4 ? 'www.google.com' : '',
      userAgent: pick(pattern.agents, `${seed}:ua`),
      edgeColoName: pick(COLOS, `${seed}:colo`),
      edgeResponseStatus: pattern.status,
      originResponseStatus: action === 'log' ? 200 : 0,
    });
  };

  const total = eventsInHour(zone, hourStart, now);
  if (total > 0) {
    const patterns = PATTERNS.filter((pattern) => !pattern.plans || pattern.plans.includes(zone.plan));
    const weightSum = patterns.reduce((sum, pattern) => sum + pattern.weight, 0);
    // A handful of sampled rows per hour, each standing for its share of the hour's events.
    const samples = Math.min(8, Math.max(1, Math.round(Math.log2(total + 1))));
    let left = total;
    for (let index = 0; index < samples; index++) {
      const seed = `sev:${zone.id}:${hourStart}:${index}`;
      let roll = rand(`${seed}:pattern`) * weightSum;
      const pattern = patterns.find((candidate) => (roll -= candidate.weight) < 0) ?? patterns[0]!;
      const count = index === samples - 1 ? left : Math.min(left, Math.max(1, Math.round(total / samples * (0.6 + rand(`${seed}:share`) * 0.8))));
      left -= count;
      add(pattern, count, seed);
    }
  }
  const distance = Math.abs(hourStart - incidentAt(now)) / HOUR;
  if (distance <= 2 && zone.accountKey !== 'kite' && zone.status === 'active' && !zone.paused) {
    const burst = Math.round(HOURLY_EVENTS[zone.plan] * (3 - distance) * 6);
    for (let index = 0; index < 4; index++) add(INCIDENT, Math.round(burst / 4), `sev:${zone.id}:${hourStart}:ddos:${index}`);
  }
  cache.set(key, rows);
  return rows;
}

function rowsBetween(zone: DemoZone, since: number, until: number, now: number): Row[] {
  const rows: Row[] = [];
  for (let hour = Math.floor(since / HOUR) * HOUR; hour <= until; hour += HOUR) {
    for (const row of hourRows(zone, hour, now)) {
      const at = Date.parse(String(row.datetime));
      if (at >= since && at <= until && at <= now) rows.push(row);
    }
  }
  return rows;
}

class GraphqlError extends Error {}

const truncate = (iso: string, unit: number) => new Date(Math.floor(Date.parse(iso) / unit) * unit).toISOString().replace('.000Z', 'Z');

function value(row: Row, field: string): string | number {
  if (field === 'datetimeMinute') return truncate(String(row.datetime), MINUTE);
  if (field === 'datetimeHour') return truncate(String(row.datetime), HOUR);
  if (!(field in row)) throw new GraphqlError(`unknown field "${field}"`);
  return row[field]!;
}

/** One node of the query: `alias: dataset(limit: N, filter: { … }, orderBy: [x]) { selection }`. */
const NODE = /^\s*(\w+): (firewallEventsAdaptive(?:Groups)?)\(limit: (\d+), filter: \{ (.*?) \}(?:, orderBy: \[(\w+)\])?\) \{ (.*) \}\s*$/;

function answerNode(zone: DemoZone, line: string, variables: Record<string, unknown>, now: number): [string, unknown] | null {
  const match = NODE.exec(line);
  if (!match) return null;
  const [, alias, dataset, limitText, filterText, orderBy, selectionText] = match as unknown as [string, string, string, string, string, string | undefined, string];
  const limits = limitsOf(zone.plan)[dataset === 'firewallEventsAdaptiveGroups' ? 'groups' : 'events'];
  if (!limits.enabled) throw new GraphqlError(`zone '${zone.id}' does not have access to the path ${dataset}`);
  const limit = Number(limitText);
  if (limit > limits.maxPageSize) throw new GraphqlError(`limit must be less or equal to ${limits.maxPageSize}`);

  const conditions = [...filterText.matchAll(/(\w+): \$(\w+)/g)].map(([, field, name]) => [field!, variables[name!]] as const);
  const bound = (name: string) => conditions.find(([field]) => field === name)?.[1];
  const since = Date.parse(String(bound('datetime_geq')));
  const until = Date.parse(String(bound('datetime_leq')));
  if (!Number.isFinite(since) || !Number.isFinite(until)) throw new GraphqlError('datetime_geq and datetime_leq are required');
  if (now - since > limits.notOlderThan * 1000) throw new GraphqlError(`cannot request data older than ${limits.notOlderThan}s`);
  if (until - since > limits.maxDuration * 1000) throw new GraphqlError(`number of seconds between datetime_geq and datetime_leq must be <= ${limits.maxDuration}`);
  const equals = conditions.filter(([field]) => !field.startsWith('datetime_'));
  const rows = rowsBetween(zone, since, until, now).filter((row) => equals.every(([field, expected]) => String(value(row, field)) === String(expected)));

  if (dataset === 'firewallEventsAdaptive') {
    const fields = selectionText.split(/\s+/).filter(Boolean);
    const sorted = [...rows].sort((a, b) => String(b.datetime).localeCompare(String(a.datetime)));
    if (orderBy && orderBy !== 'datetime_DESC') sorted.reverse();
    return [alias, sorted.slice(0, limit).map((row) => Object.fromEntries(fields.map((field) => [field, value(row, field)])))];
  }

  const dimensions = /dimensions \{ (.*?) \}/.exec(selectionText)?.[1]?.split(/\s+/).filter(Boolean) ?? [];
  const groups = new Map<string, { count: number; dimensions: Record<string, string | number> }>();
  for (const row of rows) {
    const dims = Object.fromEntries(dimensions.map((field) => [field, value(row, field)]));
    const key = JSON.stringify(dims);
    const group = groups.get(key) ?? { count: 0, dimensions: dims };
    group.count += Number(row.sampleInterval);
    groups.set(key, group);
  }
  let list = [...groups.values()];
  if (orderBy === 'count_DESC') list.sort((a, b) => b.count - a.count || JSON.stringify(a.dimensions).localeCompare(JSON.stringify(b.dimensions)));
  else if (orderBy) {
    const field = orderBy.replace(/_(ASC|DESC)$/, '');
    list.sort((a, b) => String(a.dimensions[field]).localeCompare(String(b.dimensions[field])));
    if (orderBy.endsWith('_DESC')) list.reverse();
  }
  list = list.slice(0, limit);
  return [alias, list.map((group) => (dimensions.length ? group : { count: group.count }))];
}

/** Answers a security events query, or returns null when the query is not one. */
export function answerSecurityEvents(zone: DemoZone, query: string, variables: Record<string, unknown>, now = Date.now()) {
  if (!query.includes('firewallEventsAdaptive')) return null;
  if (zone.flaky) return { data: null, errors: [{ message: 'Internal server error (simulated upstream failure in demo mode)' }] };
  try {
    if (query.includes('settings {')) {
      const limits = limitsOf(zone.plan);
      return { data: { viewer: { zones: [{ settings: { firewallEventsAdaptive: limits.events, firewallEventsAdaptiveGroups: limits.groups } }] } }, errors: null };
    }
    const zoneData: Record<string, unknown> = {};
    for (const line of query.split('\n')) {
      const answer = answerNode(zone, line, variables, now);
      if (answer) zoneData[answer[0]] = answer[1];
    }
    if (!Object.keys(zoneData).length) throw new GraphqlError('Demo mode could not read this security events query');
    return { data: { viewer: { zones: [zoneData] } }, errors: null };
  } catch (error) {
    if (error instanceof GraphqlError) return { data: null, errors: [{ message: error.message }] };
    throw error;
  }
}
