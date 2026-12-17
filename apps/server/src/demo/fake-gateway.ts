import { gatewayListReferences, isGatewayListValue, normalizeGatewayId, type GatewayListType } from '@flarehub/shared';
import type { DemoAccount } from './data';
import { fail, notFound, page, route, type FakeRequest } from './router';
import { clone, daysAgo, hex, newUuid, nowIso, uuid } from './util';

// ---------------------------------------------------------------------------------------
// Zero Trust Gateway (`/accounts/{account_id}/gateway/…`): policies (rules), lists, DNS locations, the account
// configuration, and the category / application catalogue. Northwind has a full Zero Trust setup, Aurora an empty
// one; Kite Labs has no Zero Trust organisation, so every Gateway call is refused there. Rule expressions are checked
// for balance, for fields of the rule's filter and for lists that exist; a list a rule uses cannot be deleted, and
// neither can the default location. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

type Raw = Record<string, any>;

interface Rule {
  id: string;
  name: string;
  description: string;
  action: string;
  enabled: boolean;
  filters: string[];
  precedence: number;
  traffic: string;
  identity: string;
  device_posture: string;
  rule_settings: Raw;
  schedule?: Raw;
  expiration?: Raw;
  version: number;
  created_at: string;
  updated_at: string;
}

interface ListItem { value: string; description?: string; created_at: string }
interface List { id: string; name: string; description: string; type: GatewayListType; items: ListItem[]; created_at: string; updated_at: string }

interface Location {
  id: string;
  name: string;
  client_default: boolean;
  ecs_support: boolean;
  dns64_enabled: boolean;
  networks: Array<{ network: string }>;
  doh_subdomain: string;
  ip: string;
  ipv4_destination: string;
  ipv4_destination_backup: string;
  dns_destination_ips_id: string;
  endpoints: Raw;
  created_at: string;
  updated_at: string;
}

interface GatewayState {
  tag: string;
  rules: Rule[];
  lists: List[];
  locations: Location[];
  configuration: { settings: Raw; created_at: string; updated_at: string };
}

const ACTIONS = ['on', 'off', 'allow', 'block', 'scan', 'noscan', 'safesearch', 'ytrestricted', 'isolate', 'noisolate', 'override', 'l4_override', 'egress', 'resolve', 'quarantine', 'redirect', 'forward'];
const FILTER_ACTIONS: Record<string, string[]> = {
  dns: ['allow', 'block', 'safesearch', 'ytrestricted', 'override'],
  l4: ['allow', 'block', 'l4_override'],
  http: ['allow', 'block', 'on', 'off', 'isolate', 'noisolate', 'scan', 'noscan', 'redirect', 'quarantine', 'forward'],
  egress: ['egress'],
  dns_resolver: ['resolve'],
};
/** Fields a traffic expression of each filter may use. */
const FILTER_FIELDS: Record<string, string[]> = { dns: ['dns', 'app'], l4: ['net', 'app'], http: ['http', 'app', 'net'], egress: ['net'], dns_resolver: ['dns'] };
/** Rule settings and the filter:action pairs that may carry them. */
const SETTING_SCOPE: Record<string, string[]> = {
  block_page_enabled: ['dns:block'],
  block_reason: ['dns:block', 'http:block'],
  override_ips: ['dns:override'],
  override_host: ['dns:override'],
  l4override: ['l4:l4_override'],
  redirect: ['http:redirect'],
  block_page: ['http:block'],
};
const LIST_TYPES: GatewayListType[] = ['SERIAL', 'URL', 'DOMAIN', 'EMAIL', 'IP', 'CATEGORY', 'LOCATION', 'DEVICE', 'AAGUID'];

// ---- Catalogue ---------------------------------------------------------------------------

const category = (id: number, name: string, description: string, subcategories: Raw[] = [], extra: Raw = {}) =>
  ({ id, name, description, class: 'free', beta: false, ...extra, ...(subcategories.length ? { subcategories } : {}) });

export const GATEWAY_CATEGORIES = [
  category(1, 'Ads', 'Advertising networks and trackers.', [category(66, 'Advertisements', 'Ad servers and ad networks.')]),
  category(2, 'Adult Themes', 'Sites with adult content.', [category(67, 'Adult Themes', 'Mature themes.'), category(133, 'Pornography', 'Explicit content.')]),
  category(3, 'Business & Economy', 'Companies, finance and the economy.', [
    category(89, 'Economy & Finance', 'Financial news, markets and investing.'), category(190, 'Banking', 'Online banking and payment services.'),
  ]),
  category(6, 'Education', 'Schools, universities and learning.', [category(104, 'Educational Institutions', 'Schools and universities.')]),
  category(7, 'Gambling', 'Betting, casinos and lotteries.', [category(99, 'Gambling', 'Online casinos, sports betting and lotteries.')]),
  category(9, 'Questionable Content', 'Content of doubtful value or intent.', [
    category(128, 'Parked & For Sale Domains', 'Domains without content.'), category(161, 'Hacking', 'Hacking tools and techniques.'),
  ]),
  category(10, 'Shopping & Auctions', 'Online shops and auctions.', [category(113, 'Shopping', 'Retail and e-commerce.')]),
  category(11, 'Society & Lifestyle', 'Social networks, dating and lifestyle.', [category(149, 'Social Networks', 'Social media platforms.'), category(116, 'Dating', 'Dating sites.')]),
  category(12, 'Technology', 'Technology, software and the internet.', [
    category(145, 'Search Engines', 'Web search.'), category(107, 'File Sharing', 'File hosting and transfer.'), category(146, 'Software Updates', 'Operating system and software updates.'),
  ]),
  category(13, 'Entertainment', 'Video, music and games.', [category(157, 'Streaming Video', 'Video streaming services.'), category(115, 'Gaming', 'Online games.', [], { class: 'premium' })]),
  category(21, 'Security Risks', 'Domains that put devices and data at risk.', [
    category(68, 'Anonymizer', 'Proxies and anonymity networks.'), category(80, 'Command and Control & Botnet', 'Malware control servers.'),
    category(83, 'Cryptomining', 'Browser cryptominers.'), category(117, 'Malware', 'Sites that distribute malware.'), category(131, 'Phishing', 'Credential phishing.'),
    category(151, 'Spyware', 'Spyware and stalkerware.'), category(153, 'Spam', 'Spam sources.'), category(169, 'Newly Seen Domains', 'Domains first seen in the last 30 days.'),
    category(175, 'DGA Domains', 'Algorithmically generated domains.'), category(176, 'DNS Tunneling', 'Data exfiltration over DNS.'),
  ]),
  category(32, 'Child Abuse', 'Blocked for every account.', [], { class: 'blocked' }),
];

const appType = (id: number, name: string, description: string) => ({ id, name, description, created_at: '2023-01-01T00:00:00Z' });
const app = (id: number, name: string, application_type_id: number) => ({ id, name, application_type_id, created_at: '2023-01-01T00:00:00Z' });

export const GATEWAY_APP_TYPES = [
  appType(2, 'Collaboration & Online Meeting', 'Video calls and team workspaces.'), appType(4, 'File Sharing', 'Cloud storage and file transfer.'),
  appType(6, 'Social Networking', 'Social media.'), appType(13, 'Instant Messaging', 'Chat applications.'), appType(15, 'Streaming', 'Video and music streaming.'),
  app(505, 'Dropbox', 4), app(506, 'Box', 4), app(507, 'WeTransfer', 4), app(520, 'Zoom', 2), app(521, 'Microsoft Teams', 2),
  app(530, 'Facebook', 6), app(531, 'TikTok', 6), app(540, 'WhatsApp', 13), app(541, 'Telegram', 13), app(550, 'YouTube', 15), app(551, 'Netflix', 15),
];

// ---- Seed --------------------------------------------------------------------------------

const store = new Map<string, GatewayState>();

function makeList(account: DemoAccount, name: string, type: GatewayListType, values: string[], age: number, description = ''): List {
  return {
    id: uuid(`gateway-list:${account.id}:${name}`), name, description, type,
    items: values.map((value) => ({ value, created_at: daysAgo(age) })), created_at: daysAgo(age), updated_at: daysAgo(Math.max(0, age - 10)),
  };
}

function makeRule(account: DemoAccount, filter: string, precedence: number, name: string, action: string, traffic: string, age: number, extra: Partial<Rule> = {}): Rule {
  return {
    id: uuid(`gateway-rule:${account.id}:${name}`), name, description: '', action, enabled: true, filters: [filter], precedence, traffic,
    identity: '', device_posture: '', rule_settings: {}, version: 1, created_at: daysAgo(age), updated_at: daysAgo(Math.max(0, age - 5)), ...extra,
  };
}

function makeLocation(account: DemoAccount, name: string, networks: string[], clientDefault: boolean, ecs: boolean, age: number): Location {
  const seed = `${account.id}:${name}`;
  return {
    id: hex(`gateway-location:${seed}`, 32), name, client_default: clientDefault, ecs_support: ecs, dns64_enabled: false,
    networks: networks.map((network) => ({ network })), doh_subdomain: hex(`gateway-doh:${seed}`, 10), ip: `2a06:98c1:54::${hex(`gateway-v6:${seed}`, 4)}`,
    ipv4_destination: '172.64.36.1', ipv4_destination_backup: '172.64.36.2', dns_destination_ips_id: '0e4a32c6-6fb8-4858-9296-98f51631e8e6',
    endpoints: { doh: { enabled: true, require_token: false, networks: [] }, dot: { enabled: true, networks: [] }, ipv4: { enabled: true }, ipv6: { enabled: true, networks: [] } },
    created_at: daysAgo(age), updated_at: daysAgo(Math.max(0, age - 3)),
  };
}

function defaultSettings(): Raw {
  return {
    activity_log: { enabled: true },
    antivirus: { enabled_download_phase: false, enabled_upload_phase: false, fail_closed: false },
    block_page: { enabled: false, mode: '', name: '', header_text: '', footer_text: '', mailto_address: '', mailto_subject: '', background_color: '', suppress_footer: false },
    body_scanning: { inspection_mode: 'deep' },
    fips: { tls: false },
    protocol_detection: { enabled: false },
    tls_decrypt: { enabled: false },
  };
}

function seed(account: DemoAccount): GatewayState {
  const state: GatewayState = {
    tag: hex(`gateway-tag:${account.id}`, 32), rules: [], lists: [], locations: [],
    configuration: { settings: defaultSettings(), created_at: daysAgo(400), updated_at: daysAgo(30) },
  };
  if (account.key === 'aurora') {
    state.locations.push(makeLocation(account, 'Default location', [], true, false, 60));
    return state;
  }
  if (account.key !== 'northwind') return state;

  const corp = makeList(account, 'Corporate domains', 'DOMAIN', ['northwind.example', 'northwind-shop.example', 'northwind-labs.example', 'corp.northwind.example'], 300, 'Domains the company owns');
  const bastions = makeList(account, 'Bastion hosts', 'IP', ['10.20.0.10/32', '10.20.0.11/32', '2001:db8:20::10'], 200, 'Jump hosts for SSH');
  const blocked = makeList(account, 'Blocked URLs', 'URL', ['paste.example.net/raw', 'files.example.org/share', 'https://uploads.example.com/anon'], 120);
  const executives = makeList(account, 'Executive mailboxes', 'EMAIL', ['ceo@northwind.example', 'cfo@northwind.example', 'coo@northwind.example'], 90, 'Leadership team');
  state.lists.push(corp, bastions, blocked, executives);

  state.rules.push(
    makeRule(account, 'dns', 1000, 'Block security threats', 'block', 'any(dns.security_category[*] in {68 80 83 117 131 151 175 176})', 380, {
      description: 'Malware, phishing, botnets and other known threats', rule_settings: { block_page_enabled: true, block_reason: 'This domain is a known security risk.' },
    }),
    makeRule(account, 'dns', 2000, 'Allow corporate domains', 'allow', `any(dns.domains[*] in $${corp.id})`, 300, { description: 'Never block our own domains' }),
    makeRule(account, 'dns', 3000, 'Block gambling', 'block', 'any(dns.content_category[*] in {99})', 250, { rule_settings: { block_page_enabled: true } }),
    makeRule(account, 'dns', 4000, 'SafeSearch on search engines', 'safesearch', 'any(dns.content_category[*] in {145})', 200),
    makeRule(account, 'dns', 5000, 'Block social networks', 'block', 'any(dns.content_category[*] in {149})', 60, {
      enabled: false, description: 'Trial during the audit week; switched off',
    }),
    makeRule(account, 'l4', 6000, 'Allow SSH to bastions', 'allow', `net.dst.ip in $${bastions.id} and net.dst.port == 22`, 200, {
      identity: 'any(identity.groups.name[*] in {"Engineering" "SRE"})',
    }),
    makeRule(account, 'l4', 7000, 'Block outbound RDP', 'block', 'net.dst.port in {3389} and net.protocol == "tcp"', 150),
    makeRule(account, 'l4', 8000, 'Send the legacy ERP on-premises', 'l4_override', 'net.sni.host == "erp.northwind.example"', 90, {
      rule_settings: { l4override: { ip: '10.20.0.15', port: 8443 } },
    }),
    makeRule(account, 'http', 9000, 'Do not inspect banking', 'off', 'any(http.request.uri.content_category[*] in {190})', 365, {
      description: 'Banks pin their certificates; decrypting breaks them',
    }),
    makeRule(account, 'http', 10000, 'Block blocked URLs for contractors', 'block', `http.request.uri in $${blocked.id}`, 120, {
      identity: 'any(identity.groups.name[*] in {"Contractors"})', rule_settings: { block_reason: 'Blocked by company policy.' },
    }),
    makeRule(account, 'http', 11000, 'Block uploads to file sharing', 'block', 'any(app.ids[*] in {505 506 507}) and http.request.method == "POST"', 80, {
      device_posture: 'not(any(device_posture.checks.passed[*] in {"6f1e0d2a-1b3c-4d5e-8f90-a1b2c3d4e5f6"}))',
    }),
    makeRule(account, 'http', 12000, 'Isolate newly seen domains', 'isolate', 'any(http.request.uri.security_category[*] in {169})', 40, {
      rule_settings: { biso_admin_controls: { version: 'v2', copy: 'remote_only', paste: 'remote_only', download: 'disabled', upload: 'disabled', printing: 'disabled', keyboard: 'enabled' } },
    }),
  );

  state.locations.push(
    makeLocation(account, 'HQ — Seattle', ['203.0.113.0/26', '198.51.100.17'], false, true, 320),
    makeLocation(account, 'Default location', [], true, false, 400),
  );

  Object.assign(state.configuration.settings, {
    tls_decrypt: { enabled: true },
    protocol_detection: { enabled: true },
    browser_isolation: { url_browser_isolation_enabled: true, non_identity_enabled: false },
    block_page: {
      enabled: true, mode: 'customized_block_page', name: 'Northwind IT', header_text: 'This site is blocked', footer_text: 'Questions? Ask the IT service desk.',
      mailto_address: 'it@northwind.example', mailto_subject: 'Blocked site', background_color: '#1f2937', suppress_footer: false,
    },
    antivirus: { enabled_download_phase: true, enabled_upload_phase: false, fail_closed: false },
    extended_email_matching: { enabled: true },
  });
  return state;
}

/** The account's Gateway; refused where the account has no Zero Trust organisation. */
function gatewayOf(req: FakeRequest): GatewayState {
  if (req.account.key === 'kite') {
    fail(403, 9109, 'Zero Trust is not enabled for this account: create a Zero Trust organization before using Gateway');
  }
  let state = store.get(req.account.id);
  if (!state) {
    state = seed(req.account);
    store.set(req.account.id, state);
  }
  return state;
}

// ---- Rules -------------------------------------------------------------------------------

function checkExpression(kind: 'traffic' | 'identity' | 'device_posture', filter: string, expression: string, state: GatewayState) {
  if (!expression) return;
  const stripped = expression.replace(/"(?:[^"\\]|\\.)*"/g, ' 0 ');
  if (stripped.includes('"')) fail(400, 2004, `${kind}: unterminated string`);
  let round = 0;
  let curly = 0;
  for (const char of stripped) {
    if (char === '(') round++;
    if (char === ')') round--;
    if (char === '{') curly++;
    if (char === '}') curly--;
    if (round < 0 || curly < 0) fail(400, 2004, `${kind}: unbalanced brackets`);
  }
  if (round || curly) fail(400, 2004, `${kind}: unbalanced brackets`);
  const allowed = kind === 'traffic' ? FILTER_FIELDS[filter] ?? [] : [kind];
  for (const match of stripped.replace(/\$[0-9a-f-]+/gi, '').matchAll(/(?<![\w.$:/-])([a-z_][a-z0-9_]*)\.[a-z0-9_.]+/g)) {
    if (!allowed.includes(match[1]!)) fail(400, 2004, `${kind}: the field ${match[0]} cannot be used in a ${filter} rule`);
  }
  const lists = new Set(state.lists.map((list) => normalizeGatewayId(list.id)));
  for (const reference of gatewayListReferences(expression)) if (!lists.has(reference)) fail(400, 2005, `${kind}: list ${reference} does not exist`);
}

/** Checks a create / update body; returns the fields to store. */
function validatedRule(body: unknown, state: GatewayState, current?: Rule): Partial<Rule> {
  const input = (body && typeof body === 'object' ? body : {}) as Raw;
  if (typeof input.name !== 'string' || !input.name.trim()) fail(400, 2001, 'name is required');
  if (typeof input.action !== 'string' || !ACTIONS.includes(input.action)) fail(400, 2002, 'action is not valid');
  const filters = input.filters ?? current?.filters ?? ['http'];
  if (!Array.isArray(filters) || filters.length !== 1 || !FILTER_ACTIONS[filters[0]]) fail(400, 2003, 'filters must name exactly one of http, dns, l4, egress, dns_resolver');
  const filter = filters[0] as string;
  if (current && current.filters[0] !== filter) fail(400, 2003, 'the filter of a rule cannot change');
  if (!FILTER_ACTIONS[filter]!.includes(input.action)) fail(400, 2002, `the action ${input.action} is not valid for ${filter} rules`);
  if (input.precedence !== undefined && !Number.isInteger(input.precedence)) fail(400, 2002, 'precedence must be an integer');
  for (const kind of ['traffic', 'identity', 'device_posture'] as const) {
    if (input[kind] !== undefined && typeof input[kind] !== 'string') fail(400, 2004, `${kind} must be a string`);
    checkExpression(kind, filter, input[kind] ?? '', state);
  }
  const settings = (input.rule_settings && typeof input.rule_settings === 'object' ? input.rule_settings : {}) as Raw;
  for (const [key, scopes] of Object.entries(SETTING_SCOPE)) {
    const value = settings[key];
    const set = value !== undefined && value !== null && value !== '' && value !== false && !(Array.isArray(value) && !value.length);
    if (set && !scopes.includes(`${filter}:${input.action}`)) fail(400, 2006, `rule_settings.${key} is not settable for ${filter} rules with the action ${input.action}`);
  }
  if (input.action === 'l4_override' && !settings.l4override?.ip) fail(400, 2006, 'rule_settings.l4override is required for l4_override');
  if (input.action === 'redirect' && !settings.redirect?.target_uri) fail(400, 2006, 'rule_settings.redirect is required for redirect');
  return {
    name: input.name.trim(), description: typeof input.description === 'string' ? input.description : '', action: input.action, enabled: input.enabled === true,
    filters: [filter], traffic: input.traffic ?? '', identity: input.identity ?? '', device_posture: input.device_posture ?? '', rule_settings: clone(settings),
    ...(typeof input.precedence === 'number' ? { precedence: input.precedence } : {}),
    ...(input.schedule ? { schedule: clone(input.schedule) } : {}),
    ...(input.expiration ? { expiration: { ...clone(input.expiration), expired: false } } : {}),
  };
}

const ruleView = (rule: Rule) => clone({ ...rule, rule_settings: { ...rule.rule_settings }, deleted_at: null, sharable: false, read_only: false });

function findRule(state: GatewayState, id: string): Rule {
  return state.rules.find((rule) => rule.id === id) ?? notFound('Rule');
}

/** `filter=field:value` pairs (combined with AND) and `search` over name and description. */
function filteredRules(state: GatewayState, query: URLSearchParams): Rule[] {
  let rules = [...state.rules];
  for (const entry of query.getAll('filter')) {
    const [field, ...rest] = entry.split(':');
    const value = rest.join(':');
    rules = rules.filter((rule) => field === 'filters' ? rule.filters.includes(value)
      : field === 'action' ? rule.action === value
        : field === 'enabled' ? String(rule.enabled) === value
          : field === 'name' ? rule.name.toLowerCase().includes(value.toLowerCase())
            : field === 'expression' ? [rule.traffic, rule.identity, rule.device_posture].some((e) => e.toLowerCase().includes(value.toLowerCase()))
              : true);
  }
  const search = query.get('search')?.toLowerCase();
  if (search) rules = rules.filter((rule) => `${rule.name} ${rule.description}`.toLowerCase().includes(search));
  const by = query.get('order_by') ?? 'precedence';
  const direction = query.get('direction') === 'desc' ? -1 : 1;
  const key = (rule: Rule): string | number => by === 'name' ? rule.name : by === 'created_at' ? rule.created_at : by === 'updated_at' ? rule.updated_at : rule.precedence;
  return rules.sort((a, b) => { const x = key(a); const y = key(b); return direction * (x < y ? -1 : x > y ? 1 : 0); });
}

const PATCHABLE = ['name', 'description', 'precedence', 'enabled'];

function patchRule(rule: Rule, body: Raw) {
  const unknown = Object.keys(body).filter((key) => key !== 'id' && !PATCHABLE.includes(key));
  if (unknown.length) fail(400, 2007, `only name, description, precedence and enabled can be patched (got ${unknown.join(', ')})`);
  if (body.name !== undefined && (typeof body.name !== 'string' || !body.name.trim())) fail(400, 2001, 'name cannot be empty');
  if (body.precedence !== undefined && !Number.isInteger(body.precedence)) fail(400, 2002, 'precedence must be an integer');
  if (body.enabled !== undefined && typeof body.enabled !== 'boolean') fail(400, 2002, 'enabled must be a boolean');
  for (const key of PATCHABLE) if (body[key] !== undefined) (rule as unknown as Raw)[key] = body[key];
  rule.version++;
  rule.updated_at = nowIso();
}

// ---- Lists -------------------------------------------------------------------------------

function checkItems(type: GatewayListType, items: unknown): ListItem[] {
  if (items === undefined) return [];
  if (!Array.isArray(items)) fail(400, 2009, 'items must be an array');
  if (items.length > 1000) fail(400, 2009, 'at most 1000 items per request');
  return items.map((item: Raw) => {
    const value = typeof item?.value === 'string' ? item.value.trim() : '';
    if (!isGatewayListValue(type, value)) fail(400, 2009, `"${value}" is not a valid ${type} list item`);
    return { value, ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}), created_at: nowIso() };
  });
}

const listView = ({ items, ...list }: List) => clone({ ...list, count: items.length });

function findList(state: GatewayState, id: string): List {
  return state.lists.find((list) => list.id === id) ?? notFound('List');
}

// ---- Locations ---------------------------------------------------------------------------

function checkLocation(body: unknown): Raw {
  const input = (body && typeof body === 'object' ? body : {}) as Raw;
  if (typeof input.name !== 'string' || !input.name.trim()) fail(400, 2011, 'name is required');
  const networks = input.networks ?? [];
  if (!Array.isArray(networks)) fail(400, 2012, 'networks must be an array');
  for (const entry of networks) {
    const network = String(entry?.network ?? '');
    const [address, bits] = network.split('/');
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address ?? '');
    if (!ipv4 || ipv4.slice(1).some((part) => Number(part) > 255)) fail(400, 2012, `${network} is not an IPv4 address or network`);
    if (bits !== undefined && (!/^\d+$/.test(bits) || Number(bits) < 24 || Number(bits) > 32)) fail(400, 2012, `${network}: networks are limited to /24 or smaller`);
  }
  return input;
}

function applyLocation(state: GatewayState, location: Location, input: Raw) {
  location.name = input.name.trim();
  location.networks = (input.networks ?? []).map((entry: Raw) => ({ network: String(entry.network) }));
  if (typeof input.ecs_support === 'boolean') location.ecs_support = input.ecs_support;
  if (typeof input.dns64_enabled === 'boolean') location.dns64_enabled = input.dns64_enabled;
  if (input.endpoints && typeof input.endpoints === 'object') location.endpoints = clone(input.endpoints);
  if (input.client_default === true) {
    for (const other of state.locations) other.client_default = false;
    location.client_default = true;
  } else if (input.client_default === false && location.client_default) {
    fail(400, 2013, 'make another location the default first');
  }
  location.updated_at = nowIso();
}

function findLocation(state: GatewayState, id: string): Location {
  return state.locations.find((location) => location.id === id) ?? notFound('Location');
}

// ---- Configuration -----------------------------------------------------------------------

function patchConfiguration(state: GatewayState, body: unknown, replace: boolean) {
  const settings = (body as Raw | undefined)?.settings;
  if (!settings || typeof settings !== 'object') fail(400, 2020, 'settings is required');
  const next: Raw = replace ? clone(settings) : { ...state.configuration.settings, ...clone(settings) };
  const page = settings.block_page;
  if (page?.background_color && !/^#[0-9a-fA-F]{6}$/.test(page.background_color)) fail(400, 2021, 'block_page.background_color must be #rrggbb');
  if (page?.mode === 'redirect_uri' && !page.target_uri) fail(400, 2021, 'block_page.target_uri is required in redirect_uri mode');
  if (next.browser_isolation?.url_browser_isolation_enabled === true && next.tls_decrypt?.enabled !== true) {
    fail(400, 2022, 'clientless browser isolation needs TLS decryption; turn isolation off first');
  }
  state.configuration.settings = next;
  state.configuration.updated_at = nowIso();
}

// ---- Routes ------------------------------------------------------------------------------

export function registerGatewayRoutes(): void {
  route('GET', '/accounts/:accountId/gateway', (req) => {
    const state = gatewayOf(req);
    return { id: req.account.id, gateway_tag: state.tag, provider_name: 'Cloudflare' };
  });

  route('GET', '/accounts/:accountId/gateway/categories', (req) => {
    gatewayOf(req);
    return clone(GATEWAY_CATEGORIES);
  });
  route('GET', '/accounts/:accountId/gateway/app_types', (req) => {
    gatewayOf(req);
    return clone(GATEWAY_APP_TYPES);
  });

  route('GET', '/accounts/:accountId/gateway/rules', (req) => filteredRules(gatewayOf(req), req.query).map(ruleView));
  route('POST', '/accounts/:accountId/gateway/rules', (req) => {
    const state = gatewayOf(req);
    const fields = validatedRule(req.body, state);
    const rule: Rule = {
      ...makeRule(req.account, fields.filters![0]!, 0, fields.name!, fields.action!, '', 0), id: newUuid('gateway-rule'), created_at: nowIso(), updated_at: nowIso(),
      ...fields,
    };
    if (fields.precedence === undefined) rule.precedence = Math.max(0, ...state.rules.map((other) => other.precedence)) + 1000;
    state.rules.push(rule);
    return ruleView(rule);
  });
  route('PATCH', '/accounts/:accountId/gateway/rules', (req) => {
    const state = gatewayOf(req);
    if (!Array.isArray(req.body) || !req.body.length) fail(400, 2007, 'the body must be a non-empty array of rule changes');
    const targets = req.body.map((change: Raw) => findRule(state, String(change?.id)));
    req.body.forEach((change: Raw, index: number) => patchRule(targets[index]!, change));
    return targets.map(ruleView);
  });
  route('GET', '/accounts/:accountId/gateway/rules/:ruleId', (req) => ruleView(findRule(gatewayOf(req), req.params.ruleId!)));
  route('PUT', '/accounts/:accountId/gateway/rules/:ruleId', (req) => {
    const state = gatewayOf(req);
    const rule = findRule(state, req.params.ruleId!);
    const fields = validatedRule(req.body, state, rule);
    delete rule.schedule;
    delete rule.expiration;
    Object.assign(rule, fields, { version: rule.version + 1, updated_at: nowIso() });
    return ruleView(rule);
  });
  route('PATCH', '/accounts/:accountId/gateway/rules/:ruleId', (req) => {
    const rule = findRule(gatewayOf(req), req.params.ruleId!);
    patchRule(rule, (req.body && typeof req.body === 'object' ? req.body : {}) as Raw);
    return ruleView(rule);
  });
  route('DELETE', '/accounts/:accountId/gateway/rules/:ruleId', (req) => {
    const state = gatewayOf(req);
    const rule = findRule(state, req.params.ruleId!);
    state.rules.splice(state.rules.indexOf(rule), 1);
    return {};
  });

  route('GET', '/accounts/:accountId/gateway/lists', (req) => {
    const type = req.query.getAll('filter').find((entry) => entry.startsWith('type:'))?.slice(5) ?? req.query.get('type');
    return gatewayOf(req).lists.filter((list) => !type || list.type === type).map(listView);
  });
  route('POST', '/accounts/:accountId/gateway/lists', (req) => {
    const state = gatewayOf(req);
    const input = (req.body ?? {}) as Raw;
    if (typeof input.name !== 'string' || !input.name.trim()) fail(400, 2008, 'name is required');
    if (!LIST_TYPES.includes(input.type)) fail(400, 2008, 'type is not valid');
    if (state.lists.some((list) => list.name === input.name.trim())) fail(400, 2008, 'a list with this name already exists');
    const list: List = {
      id: newUuid('gateway-list'), name: input.name.trim(), description: typeof input.description === 'string' ? input.description : '', type: input.type,
      items: checkItems(input.type, input.items), created_at: nowIso(), updated_at: nowIso(),
    };
    state.lists.push(list);
    return clone(list);
  });
  route('GET', '/accounts/:accountId/gateway/lists/:listId', (req) => listView(findList(gatewayOf(req), req.params.listId!)));
  route('GET', '/accounts/:accountId/gateway/lists/:listId/items', (req) => page(clone(findList(gatewayOf(req), req.params.listId!).items), req.query, 50));
  route('PUT', '/accounts/:accountId/gateway/lists/:listId', (req) => {
    const list = findList(gatewayOf(req), req.params.listId!);
    const input = (req.body ?? {}) as Raw;
    if (typeof input.name !== 'string' || !input.name.trim()) fail(400, 2008, 'name is required');
    list.name = input.name.trim();
    list.description = typeof input.description === 'string' ? input.description : '';
    list.items = checkItems(list.type, input.items);
    list.updated_at = nowIso();
    return listView(list);
  });
  route('PATCH', '/accounts/:accountId/gateway/lists/:listId', (req) => {
    const list = findList(gatewayOf(req), req.params.listId!);
    const input = (req.body ?? {}) as Raw;
    const append = checkItems(list.type, input.append);
    const remove = new Set(Array.isArray(input.remove) ? input.remove.map(String) : []);
    list.items = list.items.filter((item) => !remove.has(item.value));
    for (const item of append) if (!list.items.some((existing) => existing.value === item.value)) list.items.push(item);
    list.updated_at = nowIso();
    return listView(list);
  });
  route('DELETE', '/accounts/:accountId/gateway/lists/:listId', (req) => {
    const state = gatewayOf(req);
    const list = findList(state, req.params.listId!);
    const id = normalizeGatewayId(list.id);
    const users = state.rules.filter((rule) => [rule.traffic, rule.identity, rule.device_posture].some((e) => gatewayListReferences(e).includes(id)));
    if (users.length) fail(400, 2010, `the list is used by ${users.map((rule) => `"${rule.name}"`).join(', ')}; remove it from those rules first`);
    state.lists.splice(state.lists.indexOf(list), 1);
    return {};
  });

  route('GET', '/accounts/:accountId/gateway/locations', (req) => clone(gatewayOf(req).locations));
  route('POST', '/accounts/:accountId/gateway/locations', (req) => {
    const state = gatewayOf(req);
    const input = checkLocation(req.body);
    const location = { ...makeLocation(req.account, `${input.name}:${newUuid('gateway-location')}`, [], false, false, 0), id: hex(newUuid('gateway-location-id'), 32), created_at: nowIso() };
    applyLocation(state, location, { ...input, client_default: input.client_default === true || !state.locations.length });
    state.locations.push(location);
    return clone(location);
  });
  route('GET', '/accounts/:accountId/gateway/locations/:locationId', (req) => clone(findLocation(gatewayOf(req), req.params.locationId!)));
  route('PUT', '/accounts/:accountId/gateway/locations/:locationId', (req) => {
    const state = gatewayOf(req);
    const location = findLocation(state, req.params.locationId!);
    applyLocation(state, location, checkLocation(req.body));
    return clone(location);
  });
  route('DELETE', '/accounts/:accountId/gateway/locations/:locationId', (req) => {
    const state = gatewayOf(req);
    const location = findLocation(state, req.params.locationId!);
    if (location.client_default) fail(400, 2013, 'the default location cannot be deleted; make another location the default first');
    state.locations.splice(state.locations.indexOf(location), 1);
    return { id: location.id };
  });

  route('GET', '/accounts/:accountId/gateway/configuration', (req) => clone(gatewayOf(req).configuration));
  route('PATCH', '/accounts/:accountId/gateway/configuration', (req) => {
    const state = gatewayOf(req);
    patchConfiguration(state, req.body, false);
    return clone(state.configuration);
  });
  route('PUT', '/accounts/:accountId/gateway/configuration', (req) => {
    const state = gatewayOf(req);
    patchConfiguration(state, req.body, true);
    return clone(state.configuration);
  });
}
