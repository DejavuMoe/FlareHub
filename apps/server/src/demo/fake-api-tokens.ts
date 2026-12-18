import { ACCOUNTS, type DemoAccount } from './data';
import { fail, notFound, ok, page, resolveBearersWith, route, type FakeRequest } from './router';
import { clone, daysAgo, daysAhead, hex, hoursAgo, minutesAgo, newId, nowIso } from './util';

// ---------------------------------------------------------------------------------------
// API tokens: account-owned (`/accounts/{account_id}/tokens`) and user-owned (`/user/tokens`), with the permission
// group catalogues and rolling. Lists and details never carry a value: it comes back once, from a create or a roll.
//
// The demo credential's own token is in the list it belongs to (Northwind's account token, Aurora's user token),
// so FlareHub can tell which token it uses; its value is the credential secret, and rolling it changes that.
// Values issued here authenticate like real tokens until they are disabled, rolled, deleted or expire.
//
// Who may manage tokens, as on Cloudflare: a Global API Key may; an API token needs "Account API Tokens Read/Write"
// (account tokens) or "API Tokens Read/Write" (user tokens); an account-owned token has no user, so it cannot reach
// `/user/tokens` at all. Error codes other than 9109 are the fake's own.
// ---------------------------------------------------------------------------------------

type Owner = 'account' | 'user';
type Resources = Record<string, string | Record<string, string>>;

interface Group {
  id: string;
  name: string;
  scope: 'account' | 'zone' | 'user' | 'r2';
  category: string;
  selectable?: boolean;
}

interface Policy {
  id: string;
  effect: 'allow' | 'deny';
  permission_groups: Array<{ id: string; name: string; meta: { label: string; scopes: string } }>;
  resources: Resources;
}

interface Token {
  id: string;
  name: string;
  status: 'active' | 'disabled';
  issued_on: string;
  modified_on: string;
  last_used_on: string | null;
  not_before: string | null;
  expires_on: string | null;
  policies: Policy[];
  condition: { request_ip?: { in?: string[]; not_in?: string[] } } | null;
  /** Unset for the demo credential's token, whose value is the credential secret. */
  value: string | null;
  token_prefix?: string;
  token_suffix?: string;
}

const SCOPE_KEYS: Record<Group['scope'], string> = {
  account: 'com.cloudflare.api.account',
  zone: 'com.cloudflare.api.account.zone',
  user: 'com.cloudflare.api.user',
  r2: 'com.cloudflare.edge.r2.bucket',
};

const g = (name: string, scope: Group['scope'], category: string, id = hex(`permission-group:${name}`), selectable = true): Group =>
  ({ id, name, scope, category, selectable });

/** A slice of Cloudflare's catalogue: the names and categories are Cloudflare's, most ids too. */
const GROUPS: Group[] = [
  g('Zone Read', 'zone', 'dns_and_zones', 'c8fed203ed3043cba015a93ad1616f1f'),
  g('Zone Write', 'zone', 'dns_and_zones', 'e6d2666161e84845a636613608cee8d5'),
  g('DNS Read', 'zone', 'dns_and_zones', '82e64a83756745bbbb1c9c2701bf816b'),
  g('DNS Write', 'zone', 'dns_and_zones', '4755a26eedb94da69e1066d98aa820be'),
  g('Zone Settings Read', 'zone', 'dns_and_zones', '517b21aee92c4d89936c976ba6e4be55'),
  g('Zone Settings Write', 'zone', 'dns_and_zones', '3030687196b94b638145a3953da2b699'),
  g('Cache Purge', 'zone', 'cache_and_performance', 'e17beae8b8cb423a99b1730f21238bed'),
  g('SSL and Certificates Write', 'zone', 'app_security', 'c03055bc037c4ea9afb9a9f104b7b721'),
  g('Firewall Services Write', 'zone', 'app_security', '43137f8d07884d3198dc0ee77ca6e79b'),
  g('Page Rules Write', 'zone', 'rules_and_configuration', 'ed07f6c337da4195b4e72a1fb2c6bcae'),
  g('Analytics Read', 'zone', 'analytics_and_logs', '9c88f9c5bce24ce7af9a958ba9c504db'),
  g('Workers Routes Write', 'zone', 'developer_platform', '28f4b596e7d643029c524985477ae49a'),
  g('Account Settings Read', 'account', 'account_and_billing', 'c1fde68c7bcc44588cbb6ddbc16d6480'),
  g('Account Settings Write', 'account', 'account_and_billing', '1af1fa2adc104452b74a9a3364202f20'),
  g('Billing Read', 'account', 'account_and_billing', '7cf72faf220841aabcfdfab81c43c4f6'),
  g('Billing Write', 'account', 'account_and_billing', undefined, false),
  g('Account API Tokens Read', 'account', 'account_and_billing'),
  g('Account API Tokens Write', 'account', 'account_and_billing'),
  g('Account Analytics Read', 'account', 'analytics_and_logs', 'b89a480218d04ceb98b4fe57ca29dc1f'),
  g('Account Rulesets Write', 'account', 'app_security'),
  g('Workers Scripts Read', 'account', 'developer_platform', '1a71c399035b4950a1bd1466bbe4f420'),
  g('Workers Scripts Write', 'account', 'developer_platform', 'e086da7e2179491d91ee5f35b3ca210a'),
  g('Workers KV Storage Write', 'account', 'developer_platform', 'f7f0eda5697f475c90846e879bab8666'),
  g('Workers R2 Storage Write', 'account', 'developer_platform', 'bf7481a1826f439697cb59a20b22293e'),
  g('D1 Write', 'account', 'developer_platform', '09b2857d1c31407795e75e3fed8617a1'),
  g('Cloudflare Tunnel Write', 'account', 'cloudflare_one_and_zero_trust', 'c07321b023e944ff818fec44d8203567'),
  g('Workers R2 Storage Bucket Item Write', 'r2', 'developer_platform', '2efd5506f9c8494dacb1fa10a3e7d5b6'),
  g('User Details Read', 'user', 'other', '8acbe5bb0d54464ab867149d7f7cf8ac'),
  g('Memberships Read', 'user', 'other', '3518d0f75557482e952c6762d3e64903'),
  g('API Tokens Read', 'user', 'other', '0cc3a61731504c89b99ec1be78b77aa0'),
  g('API Tokens Write', 'user', 'other', '686d18d5ac6c441c867cbf6771e58a0a'),
];
const GROUP_BY_NAME = new Map(GROUPS.map((group) => [group.name, group]));

/** Which groups each list offers: account-owned tokens cannot hold user permissions. */
const offered = (owner: Owner) => GROUPS.filter((group) => owner === 'user' || group.scope !== 'user');

const userId = (account: DemoAccount) => hex(`user:${account.key}`);
const accountKey = (account: DemoAccount) => `${SCOPE_KEYS.account}.${account.id}`;
const zoneKey = (zoneId: string) => `${SCOPE_KEYS.zone}.${zoneId}`;
const ALL_ZONES = `${SCOPE_KEYS.zone}.*`;
/** Every R2 bucket of the account the resource sits under: `{ <account>: { <ALL_BUCKETS>: '*' } }`. */
const ALL_BUCKETS = `${SCOPE_KEYS.r2}.*`;

function policy(seed: string, names: string[], resources: Resources, effect: Policy['effect'] = 'allow'): Policy {
  return {
    id: hex(`policy:${seed}`),
    effect,
    permission_groups: names.map((name) => {
      const group = GROUP_BY_NAME.get(name);
      if (!group) throw new Error(`Unknown permission group ${name}`);
      return { id: group.id, name: group.name, meta: { label: group.name.toLowerCase().replace(/\W+/g, '_'), scopes: SCOPE_KEYS[group.scope] } };
    }),
    resources,
  };
}

function valueFor(owner: Owner, seed: string) {
  const value = `${owner === 'account' ? 'cfat' : 'cfut'}_${hex(`api-token-value:${seed}`, 40)}`;
  return { value, token_prefix: owner === 'account' ? 'cfat' : 'cfut', token_suffix: value.slice(-4) };
}

function token(account: DemoAccount, owner: Owner, name: string, policies: Policy[], age: number, extra: Partial<Token> = {}): Token {
  const seed = `${account.key}:${owner}:${name}`;
  return {
    id: hex(`api-token:${seed}`), name, status: 'active', issued_on: daysAgo(age), modified_on: daysAgo(Math.max(0, age - 3)),
    last_used_on: hoursAgo(5), not_before: null, expires_on: null, policies, condition: null, ...valueFor(owner, seed), ...extra,
  };
}

/** The demo credential's own token: its id is what the verify endpoints report, its value the credential secret. */
function credentialToken(account: DemoAccount, owner: Owner, name: string, policies: Policy[]): Token {
  return {
    ...token(account, owner, name, policies, 300, { last_used_on: minutesAgo(2), expires_on: account.credential.expiresOn }),
    id: account.credential.tokenId, value: null, token_prefix: undefined, token_suffix: undefined,
  };
}

const FLAREHUB_ACCOUNT = ['Account Settings Read', 'Account API Tokens Write', 'Account Analytics Read', 'Account Rulesets Write', 'Workers Scripts Write',
  'Workers KV Storage Write', 'Workers R2 Storage Write', 'D1 Write', 'Cloudflare Tunnel Write'];
const FLAREHUB_ZONE = ['Zone Write', 'DNS Write', 'Zone Settings Write', 'Cache Purge', 'SSL and Certificates Write', 'Firewall Services Write',
  'Page Rules Write', 'Analytics Read', 'Workers Routes Write'];

function seedAccountTokens(account: DemoAccount): Token[] {
  const acc = accountKey(account);
  const zone = (name: string) => zoneKey(account.zones.find((z) => z.name === name)!.id);
  if (account.key === 'northwind') {
    return [
      credentialToken(account, 'account', 'FlareHub — Northwind Trading', [
        policy('nw-flarehub-account', FLAREHUB_ACCOUNT, { [acc]: '*' }),
        policy('nw-flarehub-zones', FLAREHUB_ZONE, { [acc]: { [ALL_ZONES]: '*' } }),
      ]),
      token(account, 'account', 'Storefront DNS editor', [
        policy('nw-dns', ['DNS Write', 'Zone Read'], { [zone('northwind.example')]: '*', [zone('northwind-shop.example')]: '*' }),
      ], 120, { last_used_on: daysAgo(2) }),
      token(account, 'account', 'Grafana analytics (read-only)', [
        policy('nw-analytics-zones', ['Analytics Read'], { [acc]: { [ALL_ZONES]: '*' } }),
        policy('nw-analytics-account', ['Account Analytics Read'], { [acc]: '*' }),
      ], 60, { last_used_on: hoursAgo(1), expires_on: daysAhead(45) }),
      token(account, 'account', 'Legacy deploy bot', [policy('nw-legacy', ['Workers Scripts Write'], { [acc]: '*' })], 400,
        { status: 'disabled', last_used_on: daysAgo(200) }),
      token(account, 'account', 'CI deploy (office network only)', [
        policy('nw-ci-account', ['Workers Scripts Write'], { [acc]: '*' }),
        policy('nw-ci-zones', ['Workers Routes Write'], { [zone('northwind.example')]: '*' }),
      ], 30, { condition: { request_ip: { in: ['203.0.113.0/24', '2001:db8:4e57::/48'], not_in: ['203.0.113.66/32'] } } }),
    ];
  }
  if (account.key === 'aurora') {
    return [
      token(account, 'account', 'Press sites DNS', [
        policy('au-dns', ['DNS Write'], { [zone('aurora-studio.example')]: '*', [zone('aurora-press.example')]: '*' }),
      ], 200, { last_used_on: daysAgo(6) }),
      token(account, 'account', 'Analytics dashboard', [policy('au-analytics', ['Analytics Read'], { [acc]: { [ALL_ZONES]: '*' } })], 75,
        { expires_on: daysAhead(14) }),
      token(account, 'account', 'Old asset uploader', [policy('au-uploader', ['Workers R2 Storage Write'], { [acc]: '*' })], 500,
        { status: 'disabled', last_used_on: daysAgo(320) }),
      token(account, 'account', 'Render farm cache purge', [policy('au-purge', ['Cache Purge'], { [zone('aurora-studio.example')]: '*' })], 45,
        { condition: { request_ip: { in: ['198.51.100.0/24'] } } }),
    ];
  }
  // Kite Labs keeps the empty state.
  return [];
}

function seedUserTokens(account: DemoAccount): Token[] {
  const acc = accountKey(account);
  const user = `${SCOPE_KEYS.user}.${userId(account)}`;
  if (account.key === 'aurora') {
    return [
      credentialToken(account, 'user', 'FlareHub — Aurora Studio', [
        policy('au-flarehub-user', ['User Details Read', 'Memberships Read', 'API Tokens Write'], { [user]: '*' }),
        policy('au-flarehub-account', FLAREHUB_ACCOUNT, { [acc]: '*' }),
        policy('au-flarehub-zones', FLAREHUB_ZONE, { [ALL_ZONES]: '*' }),
      ]),
      token(account, 'user', 'Terraform (laptop)', [policy('au-terraform', ['Zone Read', 'DNS Write'], { [ALL_ZONES]: '*' })], 20,
        { expires_on: daysAhead(90), condition: { request_ip: { in: ['192.0.2.0/24'] } } }),
    ];
  }
  if (account.key === 'kite') {
    return [
      token(account, 'user', 'Wrangler (ops laptop)', [
        policy('kite-wrangler', ['Workers Scripts Write', 'Account Settings Read'], { [`${SCOPE_KEYS.account}.*`]: '*' }),
        policy('kite-wrangler-user', ['User Details Read', 'Memberships Read'], { [user]: '*' }),
      ], 150, { last_used_on: daysAgo(12) }),
    ];
  }
  return [];
}

const accountStore = new Map<string, Token[]>();
const userStore = new Map<string, Token[]>();

function tokensOf(account: DemoAccount, owner: Owner): Token[] {
  const store = owner === 'account' ? accountStore : userStore;
  let tokens = store.get(account.id);
  if (!tokens) {
    tokens = owner === 'account' ? seedAccountTokens(account) : seedUserTokens(account);
    store.set(account.id, tokens);
  }
  return tokens;
}

const expired = (item: Token) => item.expires_on !== null && Date.parse(item.expires_on) <= Date.now();
const usable = (item: Token) => item.status === 'active' && !expired(item) && (!item.not_before || Date.parse(item.not_before) <= Date.now());

/** A token as Cloudflare lists it: no value, and `expired` once past its expiry. */
function listed({ value: _value, ...rest }: Token) {
  return clone({ ...rest, status: expired(rest as Token) ? 'expired' : rest.status, condition: rest.condition ?? undefined });
}

// Values issued here authenticate like real tokens.
resolveBearersWith((bearer) => {
  for (const account of ACCOUNTS) {
    for (const owner of ['account', 'user'] as const) {
      const found = tokensOf(account, owner).find((item) => item.value === bearer);
      if (!found || !usable(found)) continue;
      found.last_used_on = nowIso();
      return { account, token: { id: found.id, owner, status: 'active', not_before: found.not_before, expires_on: found.expires_on } };
    }
  }
  return null;
});

/** The token a request authenticated with, when it is one of these lists (not a Global API Key). */
function callerToken(req: FakeRequest): { owner: Owner; token: Token | undefined } | null {
  if (req.token) return { owner: req.token.owner, token: tokensOf(req.account, req.token.owner).find((item) => item.id === req.token!.id) };
  const { authType, tokenId } = req.account.credential;
  if (authType === 'global_key') return null;
  const owner: Owner = authType === 'account_token' ? 'account' : 'user';
  return { owner, token: tokensOf(req.account, owner).find((item) => item.id === tokenId) };
}

/** Refuses callers whose token may not read (or write) this list, the way Cloudflare does. */
function authorize(req: FakeRequest, owner: Owner, write: boolean): void {
  const caller = callerToken(req);
  if (!caller) return; // Global API Key: every permission of its user.
  if (owner === 'user' && caller.owner === 'account') fail(403, 9109, 'Valid user-level authentication not found');
  const prefix = owner === 'account' ? 'Account API Tokens' : 'API Tokens';
  const needed = write ? [`${prefix} Write`] : [`${prefix} Read`, `${prefix} Write`];
  const granted = caller.token?.policies.some((item) => item.effect === 'allow' && item.permission_groups.some((group) => needed.includes(group.name)));
  if (!granted) fail(403, 9109, 'Unauthorized to access requested resource');
}

function find(account: DemoAccount, owner: Owner, id: string): Token {
  return tokensOf(account, owner).find((item) => item.id === id) ?? notFound('Token');
}

const isTime = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const CIDR = /^(?:\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}|[0-9a-f:]+\/\d{1,3})$/i;

/** Which resources a policy names: the account, zones, R2 buckets, the user, or something this caller may not name. */
function resourceKinds(account: DemoAccount, owner: Owner, resources: Resources): Set<Group['scope']> {
  const kinds = new Set<Group['scope']>();
  const zoneOfAccount = (key: string) => key === ALL_ZONES || account.zones.some((zone) => zoneKey(zone.id) === key);
  for (const [key, value] of Object.entries(resources)) {
    if (key === accountKey(account) || (owner === 'user' && key === `${SCOPE_KEYS.account}.*`)) {
      const inner = value && typeof value === 'object' ? Object.keys(value) : [];
      if (value === '*') kinds.add('account');
      else if (inner.length && inner.every(zoneOfAccount)) kinds.add('zone');
      else if (inner.length && inner.every((item) => item === ALL_BUCKETS)) kinds.add('r2');
      else fail(400, 1004, `Invalid resources for ${key}`);
    } else if (key.startsWith(`${SCOPE_KEYS.r2}.${account.id}_`)) {
      kinds.add('r2');
    } else if (key.startsWith(`${SCOPE_KEYS.zone}.`) && (owner === 'user' ? key === ALL_ZONES || zoneOfAccount(key) : key !== ALL_ZONES && zoneOfAccount(key))) {
      kinds.add('zone');
    } else if (owner === 'user' && key === `${SCOPE_KEYS.user}.${userId(account)}`) {
      kinds.add('user');
    } else {
      fail(400, 1004, `Resource ${key} is not available to this token`);
    }
  }
  return kinds;
}

/** Checks a create / update body the way Cloudflare does; returns the fields to store. */
function validated(account: DemoAccount, owner: Owner, body: unknown, current?: Token): Partial<Token> {
  const input = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 120) fail(400, 1001, 'name is required (1-120 characters)');
  if (!Array.isArray(input.policies) || !input.policies.length) fail(400, 1002, 'policies must list at least one policy');
  const catalogue = new Map(offered(owner).map((group) => [group.id, group]));
  const policies: Policy[] = input.policies.map((raw: unknown, index: number) => {
    const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const effect = item.effect === 'deny' ? 'deny' : item.effect === 'allow' ? 'allow' : fail(400, 1002, `policies[${index}].effect must be allow or deny`);
    if (!Array.isArray(item.permission_groups) || !item.permission_groups.length) fail(400, 1002, `policies[${index}] needs permission groups`);
    if (!item.resources || typeof item.resources !== 'object' || !Object.keys(item.resources).length) fail(400, 1004, `policies[${index}] needs resources`);
    const kinds = resourceKinds(account, owner, item.resources as Resources);
    const groups = item.permission_groups.map((entry: unknown) => {
      const id = entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined;
      const group = typeof id === 'string' ? catalogue.get(id) : undefined;
      if (!group) fail(400, 1003, `Unknown permission group ${String(id)}`);
      if (!group.selectable) fail(403, 1003, `Permission group ${group.name} cannot be granted by this user`);
      if (!kinds.has(group.scope)) fail(400, 1005, `Permission group ${group.name} does not apply to the resources of policies[${index}]`);
      return { id: group.id, name: group.name, meta: { label: group.name.toLowerCase().replace(/\W+/g, '_'), scopes: SCOPE_KEYS[group.scope] } };
    });
    const kept = current?.policies.find((existing) => existing.id === item.id);
    return { id: kept?.id ?? newId('api-token-policy'), effect, permission_groups: groups, resources: clone(item.resources as Resources) };
  });
  for (const key of ['not_before', 'expires_on'] as const) {
    if (input[key] !== undefined && input[key] !== null && !isTime(input[key])) fail(400, 1007, `${key} must be an RFC 3339 time`);
  }
  const notBefore = (input.not_before as string | null | undefined) ?? null;
  const expiresOn = (input.expires_on as string | null | undefined) ?? null;
  if (notBefore && expiresOn && Date.parse(expiresOn) <= Date.parse(notBefore)) fail(400, 1007, 'expires_on must be after not_before');
  let condition: Token['condition'] = null;
  const requestIp = (input.condition as { request_ip?: Record<string, unknown> } | undefined)?.request_ip;
  if (requestIp) {
    const lists: { in?: string[]; not_in?: string[] } = {};
    for (const key of ['in', 'not_in'] as const) {
      const list = requestIp[key];
      if (list === undefined) continue;
      if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string' && CIDR.test(entry))) fail(400, 1006, `condition.request_ip.${key} must list CIDR ranges`);
      if (list.length) lists[key] = [...list];
    }
    if (lists.in || lists.not_in) condition = { request_ip: lists };
  }
  return { name: input.name.trim(), policies, not_before: notBefore, expires_on: expiresOn, condition };
}

function register(owner: Owner, base: string): void {
  route('GET', `${base}/permission_groups`, (req) => {
    authorize(req, owner, false);
    const name = req.query.get('name')?.toLowerCase();
    const scope = req.query.get('scope');
    const groups = offered(owner)
      .filter((group) => !name || group.name.toLowerCase().includes(name))
      .filter((group) => !scope || SCOPE_KEYS[group.scope] === scope)
      .map((group) => ({ id: group.id, name: group.name, category: group.category, is_selectable: group.selectable !== false, scopes: [SCOPE_KEYS[group.scope]] }));
    return ok(groups, { result_info: { page: 1, per_page: groups.length, count: groups.length, total_count: groups.length } });
  });
  route('GET', base, (req) => {
    authorize(req, owner, false);
    const direction = req.query.get('direction') === 'asc' ? 1 : -1;
    const tokens = tokensOf(req.account, owner)
      .filter((item) => req.query.get('include_expired') === 'true' || !expired(item))
      .sort((a, b) => direction * a.issued_on.localeCompare(b.issued_on));
    return page(tokens.map(listed), req.query, 20);
  });
  route('POST', base, (req) => {
    authorize(req, owner, true);
    const fields = validated(req.account, owner, req.body);
    const id = newId(`api-token-${owner}`);
    const created: Token = {
      ...token(req.account, owner, fields.name!, fields.policies!, 0), ...valueFor(owner, `runtime:${id}`),
      id, issued_on: nowIso(), modified_on: nowIso(), last_used_on: null, ...fields,
    };
    tokensOf(req.account, owner).push(created);
    return { ...listed(created), value: created.value };
  });
  route('GET', `${base}/:tokenId`, (req) => {
    authorize(req, owner, false);
    return listed(find(req.account, owner, req.params.tokenId!));
  });
  route('PUT', `${base}/:tokenId`, (req) => {
    authorize(req, owner, true);
    const current = find(req.account, owner, req.params.tokenId!);
    const fields = validated(req.account, owner, req.body, current);
    const status = req.body?.status;
    if (status !== undefined && status !== 'active' && status !== 'disabled') fail(400, 1008, 'status must be active or disabled');
    Object.assign(current, fields, status ? { status } : {}, { modified_on: nowIso() });
    return listed(current);
  });
  route('DELETE', `${base}/:tokenId`, (req) => {
    authorize(req, owner, true);
    const list = tokensOf(req.account, owner);
    const current = find(req.account, owner, req.params.tokenId!);
    list.splice(list.indexOf(current), 1);
    return { id: current.id };
  });
  route('PUT', `${base}/:tokenId/value`, (req) => {
    authorize(req, owner, true);
    const current = find(req.account, owner, req.params.tokenId!);
    const rolled = valueFor(owner, `roll:${newId('api-token-roll')}`);
    current.modified_on = nowIso();
    current.token_prefix = rolled.token_prefix;
    current.token_suffix = rolled.token_suffix;
    // The old value stops working at once: for the demo credential's own token that is the credential secret.
    if (current.value === null) req.account.credential.secret = rolled.value;
    else current.value = rolled.value;
    return rolled.value;
  });
}

export function registerApiTokenRoutes(): void {
  register('account', '/accounts/:accountId/tokens');
  register('user', '/user/tokens');
}

const R2_OBJECT_WRITE = new Set(['Workers R2 Storage Write', 'Workers R2 Storage Bucket Item Write']);

/** Whether a policy's resources reach one bucket of the account: the whole account, all its buckets, or that bucket. */
function reachesBucket(account: DemoAccount, resources: Resources, bucket: string, jurisdiction: string): boolean {
  return Object.entries(resources).some(([key, value]) => {
    if (key === accountKey(account) || key === `${SCOPE_KEYS.account}.*`) return value === '*' || (typeof value === 'object' && ALL_BUCKETS in value);
    return key === `${SCOPE_KEYS.r2}.${account.id}_${jurisdiction}_${bucket}`;
  });
}

/**
 * A token issued here, as R2's S3 endpoint sees it: the Access Key ID is the token id and the secret the SHA-256 of
 * its value. Null when there is no such token or it is not usable (disabled, expired); `writes` tells whether its
 * policies let it write objects in a bucket.
 */
export function r2TokenByAccessKey(accessKeyId: string): { account: DemoAccount; value: string; writes: (bucket: string, jurisdiction: string) => boolean } | null {
  for (const account of ACCOUNTS) {
    for (const owner of ['account', 'user'] as const) {
      const found = tokensOf(account, owner).find((item) => item.id === accessKeyId && item.value);
      if (!found?.value) continue;
      if (!usable(found)) return null;
      found.last_used_on = nowIso();
      return {
        account, value: found.value,
        writes: (bucket, jurisdiction) => found.policies.some((item) => item.effect === 'allow'
          && item.permission_groups.some((group) => R2_OBJECT_WRITE.has(group.name)) && reachesBucket(account, item.resources, bucket, jurisdiction)),
      };
    }
  }
  return null;
}
