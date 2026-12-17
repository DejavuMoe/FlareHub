import { EGRESS_IP, type DemoAccount, type DemoZone } from './data';
import { type FakeRequest, fail, ok, onFakeWrite, route } from './router';
import { clone, hex, ms, NOW, pick, rng } from './util';

// ---------------------------------------------------------------------------------------
// Account audit logs, version 2 (`/accounts/{account_id}/logs/audit`). Each account has 30 days of seeded history
// (dashboard sign-ins, member invites, API tokens, DNS and setting changes by people, by a Terraform token, by
// FlareHub's own credential and by Cloudflare itself); every write FlareHub sends to the fake afterwards is logged
// too, with the credential as the actor, the way Cloudflare does. `since` and `before` are required, filters take
// repeated values and `.not` variants, pages follow an opaque cursor. Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

interface Actor {
  type: string;
  context?: string;
  email?: string;
  id: string;
  ip_address?: string;
  token_id?: string;
  token_name?: string;
}

interface Entry {
  id: string;
  account: { id: string; name: string };
  action: { description: string; result: string; time: string; type: string };
  actor: Actor;
  raw: { cf_ray_id: string; method: string; status_code: number; uri: string; user_agent: string };
  resource: { id?: string; product: string; scope: string; type: string };
  zone?: { id: string; name: string };
}

const store = new Map<string, Entry[]>();
const LIVE_LIMIT = 2_000;
const ACTION_TYPES = ['create', 'update', 'delete', 'view'];
const RESULTS = ['success', 'failure'];
const BROWSER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15';

/** The actor Cloudflare records for the credential FlareHub holds for the account. */
function credentialActor(account: DemoAccount): Actor {
  const { credential } = account;
  const userId = hex(`user:${account.key}`);
  if (credential.authType === 'global_key') {
    return { type: 'user', context: 'api_key', email: credential.email ?? undefined, id: userId, ip_address: EGRESS_IP.ipv4 };
  }
  // An account-owned token acts as the account; a user's token as that user (the fake's `/user` email).
  const owner: Actor = credential.authType === 'account_token' ? { type: 'account', id: account.id }
    : { type: 'user', id: userId, email: `api-token@${account.zones[0]?.name ?? 'demo.example'}` };
  return { ...owner, context: 'api_token', ip_address: EGRESS_IP.ipv4, token_id: credential.tokenId, token_name: 'FlareHub' };
}

const PEOPLE: Record<string, Array<{ email: string; ip: string }>> = {
  northwind: [
    { email: 'riley@northwind.example', ip: '198.51.100.31' },
    { email: 'sam.ops@northwind.example', ip: '198.51.100.47' },
    { email: 'priya@northwind.example', ip: '2001:db8:4e::12' },
  ],
  aurora: [
    { email: 'mika@aurora-studio.example', ip: '203.0.113.88' },
    { email: 'jon@aurora-studio.example', ip: '203.0.113.91' },
  ],
  kite: [
    // The Global API Key's own user also signs in to the dashboard: those entries are not FlareHub's.
    { email: 'ops@kitelabs.example', ip: '192.0.2.150' },
    { email: 'lee@kitelabs.example', ip: '192.0.2.151' },
  ],
};

function person(email: string, ip: string): Actor {
  return { type: 'user', context: 'dash', email, id: hex(`person:${email}`), ip_address: ip };
}

function terraform(account: DemoAccount): Actor {
  return {
    type: 'user', context: 'api_token', email: PEOPLE[account.key]![0]!.email, id: hex(`person:${PEOPLE[account.key]![0]!.email}`),
    ip_address: '192.0.2.40', token_id: hex(`token:terraform:${account.key}`), token_name: 'Terraform CI',
  };
}

type Kind = 'dns' | 'setting' | 'purge' | 'ruleset' | 'invite' | 'member' | 'token' | 'roll' | 'login' | 'worker' | 'cert';

interface Shape {
  type: string;
  description: string;
  product: string;
  resourceType: string;
  scope: string;
  method: string;
  uri: string;
  resourceId?: string;
  zone?: DemoZone;
}

const SETTINGS = ['ssl', 'always_use_https', 'min_tls_version', 'security_level', 'browser_cache_ttl', 'http3'];

function shape(kind: Kind, account: DemoAccount, next: () => number, seed: string): Shape {
  const zone = account.zones.length ? pick(next, account.zones) : undefined;
  const zonePath = `/zones/${zone?.id ?? ''}`;
  const accountPath = `/accounts/${account.id}`;
  switch (kind) {
    case 'dns': {
      const type = pick(next, ['create', 'update', 'update', 'delete']);
      const id = hex(`audit-dns:${seed}`);
      const verb = type === 'create' ? 'Create' : type === 'update' ? 'Update' : 'Delete';
      return {
        type, description: `${verb} DNS record`, product: 'dns_records', resourceType: 'dns.record', scope: 'zones', resourceId: id, zone,
        method: type === 'create' ? 'POST' : type === 'update' ? 'PATCH' : 'DELETE', uri: `${zonePath}/dns_records${type === 'create' ? '' : `/${id}`}`,
      };
    }
    case 'setting': {
      const setting = pick(next, SETTINGS);
      return { type: 'update', description: 'Update zone setting', product: 'zone_settings', resourceType: 'zone.setting', scope: 'zones', resourceId: setting, zone, method: 'PATCH', uri: `${zonePath}/settings/${setting}` };
    }
    case 'purge':
      return { type: 'create', description: 'Purge cache', product: 'cache', resourceType: 'zone.cache_purge', scope: 'zones', zone, method: 'POST', uri: `${zonePath}/purge_cache` };
    case 'ruleset': {
      const id = hex(`audit-ruleset:${account.key}:${zone?.name}`);
      return { type: 'update', description: 'Update ruleset', product: 'rulesets', resourceType: 'ruleset', scope: 'zones', resourceId: id, zone, method: 'PUT', uri: `${zonePath}/rulesets/${id}` };
    }
    case 'invite':
      return { type: 'create', description: 'Invite member', product: 'members', resourceType: 'account.member', scope: 'memberships', resourceId: hex(`audit-member:${seed}`), method: 'POST', uri: `${accountPath}/members` };
    case 'member': {
      const id = hex(`audit-member:${seed}`);
      return { type: 'update', description: 'Update member roles', product: 'members', resourceType: 'account.member', scope: 'memberships', resourceId: id, method: 'PUT', uri: `${accountPath}/members/${id}` };
    }
    case 'token':
      return { type: 'create', description: 'Create API token', product: 'api_tokens', resourceType: 'user.api_token', scope: 'user', resourceId: hex(`audit-token:${seed}`), method: 'POST', uri: '/user/tokens' };
    case 'roll': {
      const id = hex(`audit-token:${seed}`);
      return { type: 'update', description: 'Roll API token', product: 'api_tokens', resourceType: 'user.api_token', scope: 'user', resourceId: id, method: 'PUT', uri: `/user/tokens/${id}/value` };
    }
    case 'login':
      return { type: 'create', description: 'Login', product: 'login', resourceType: 'user.session', scope: 'user', method: 'POST', uri: '/login' };
    case 'worker': {
      const name = pick(next, ['storefront-edge', 'image-resizer', 'auth-gateway']);
      return { type: 'update', description: 'Deploy Worker script', product: 'workers', resourceType: 'workers.script', scope: 'accounts', resourceId: name, method: 'PUT', uri: `${accountPath}/workers/scripts/${name}` };
    }
    case 'cert':
      return { type: 'update', description: 'Renew certificate pack', product: 'ssl', resourceType: 'ssl.certificate_pack', scope: 'zones', resourceId: hex(`audit-cert:${zone?.name}`), zone, method: 'PATCH', uri: `${zonePath}/ssl/certificate_packs` };
  }
}

function entry(account: DemoAccount, actor: Actor, s: Shape, time: number, failed: boolean, seed: string): Entry {
  return {
    id: hex(`audit-entry:${seed}`),
    account: { id: account.id, name: account.name },
    action: { description: s.description, result: failed ? 'failure' : 'success', time: new Date(time).toISOString(), type: s.type },
    actor: clone(actor),
    raw: {
      cf_ray_id: hex(`ray:${seed}`, 16), method: s.method, status_code: failed ? (s.product === 'login' ? 401 : 403) : 200, uri: s.uri,
      user_agent: actor.context === 'dash' ? BROWSER : actor.token_name === 'Terraform CI' ? 'Terraform/1.9.5 terraform-provider-cloudflare/4.40.0' : 'FlareHub',
    },
    resource: { ...(s.resourceId ? { id: s.resourceId } : {}), product: s.product, scope: s.scope, type: s.resourceType },
    ...(s.zone ? { zone: { id: s.zone.id, name: s.zone.name } } : {}),
  };
}

const SIZE: Record<string, number> = { northwind: 160, aurora: 80, kite: 48 };

/** 30 days of history, deterministic per account. */
function seeded(account: DemoAccount): Entry[] {
  const next = rng(`audit-log:${account.key}`);
  const people = PEOPLE[account.key] ?? [];
  const flarehub = credentialActor(account);
  const entries: Entry[] = [];
  const count = SIZE[account.key] ?? 40;
  for (let i = 0; i < count; i++) {
    const seed = `${account.key}:${i}`;
    // Spread over 30 days, a little denser towards today.
    const time = NOW - Math.floor(next() ** 1.4 * ms.days(30)) - ms.minutes(1);
    const roll = next();
    let actor: Actor;
    let kind: Kind;
    if (roll < 0.36) {
      actor = flarehub;
      kind = pick(next, ['dns', 'dns', 'dns', 'setting', 'setting', 'purge', 'ruleset'] as const);
    } else if (roll < 0.82 && people.length) {
      const who = pick(next, people);
      actor = person(who.email, who.ip);
      kind = pick(next, ['login', 'login', 'login', 'invite', 'member', 'token', 'roll', 'dns', 'setting'] as const);
    } else if (roll < 0.95 && account.tier !== 'none') {
      actor = terraform(account);
      kind = pick(next, account.tier === 'rich' ? ['worker', 'worker', 'dns', 'ruleset'] as const : ['dns', 'ruleset'] as const);
    } else {
      actor = { type: 'system', id: 'cloudflare' };
      kind = 'cert';
    }
    const s = shape(kind, account, next, seed);
    if (s.scope === 'zones' && !s.zone) continue;
    entries.push(entry(account, actor, s, time, next() < (kind === 'login' ? 0.15 : 0.04), seed));
  }
  return entries;
}

function entriesOf(account: DemoAccount): Entry[] {
  let entries = store.get(account.id);
  if (!entries) {
    entries = seeded(account);
    store.set(account.id, entries);
  }
  return entries;
}

// ---------------------------------------------------------------------------------------
// Live writes: what FlareHub changes through the fake is logged like Cloudflare logs it
// ---------------------------------------------------------------------------------------

const PRODUCTS: Record<string, string> = {
  dns_records: 'DNS record', settings: 'zone setting', rulesets: 'ruleset', purge_cache: 'cache purge', challenges: 'Turnstile widget',
  rules: 'list', pagerules: 'page rule', custom_hostnames: 'custom hostname', workers: 'Worker', tunnels: 'tunnel', members: 'member',
};
const VERBS: Record<string, [string, string]> = { POST: ['create', 'Create'], PUT: ['update', 'Update'], PATCH: ['update', 'Update'], DELETE: ['delete', 'Delete'] };
/** Writes that only read (queries posted as bodies) or that Cloudflare does not log. */
const NOT_LOGGED = /\/(graphql|analytics|tokens\/verify|logs)(\/|$)|\/dns_records\/(export|scan)/;
let liveCount = 0;

function recordWrite(req: FakeRequest, status: number): void {
  const verb = VERBS[req.method];
  if (!verb || NOT_LOGGED.test(req.path)) return;
  const parts = req.path.split('/').filter(Boolean);
  const scoped = parts[0] === 'zones' || parts[0] === 'accounts';
  const rest = scoped ? parts.slice(2) : parts;
  const productKey = rest[0] ?? parts[0] ?? 'unknown';
  const zone = req.params.zoneId ? req.account.zones.find((item) => item.id === req.params.zoneId) : undefined;
  const label = PRODUCTS[productKey] ?? productKey.replace(/[_-]/g, ' ');
  const s: Shape = {
    type: verb[0], description: `${verb[1]} ${label}`, product: productKey, scope: parts[0] === 'zones' ? 'zones' : parts[0] === 'user' ? 'user' : 'accounts',
    resourceType: `${parts[0] === 'zones' ? 'zone' : 'account'}.${productKey}`, resourceId: rest[1] && rest[1] !== 'batch' ? decodeURIComponent(rest[1]) : undefined,
    method: req.method, uri: req.path, zone,
  };
  const failed = status >= 400;
  const live = entry(req.account, credentialActor(req.account), s, Date.now(), failed, `live:${++liveCount}`);
  live.raw.status_code = status;
  const entries = entriesOf(req.account);
  entries.push(live);
  if (entries.length > LIVE_LIMIT) entries.splice(0, entries.length - LIVE_LIMIT);
}

// ---------------------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------------------

type Accessor = (item: Entry) => string | number | undefined;

const FILTERS: Record<string, Accessor> = {
  account_name: (item) => item.account.name,
  action_result: (item) => item.action.result,
  action_type: (item) => item.action.type,
  actor_context: (item) => item.actor.context,
  actor_email: (item) => item.actor.email?.toLowerCase(),
  actor_id: (item) => item.actor.id,
  actor_ip_address: (item) => item.actor.ip_address,
  actor_token_id: (item) => item.actor.token_id,
  actor_token_name: (item) => item.actor.token_name,
  actor_type: (item) => item.actor.type,
  id: (item) => item.id,
  raw_cf_ray_id: (item) => item.raw.cf_ray_id,
  raw_method: (item) => item.raw.method,
  raw_status_code: (item) => item.raw.status_code,
  raw_uri: (item) => item.raw.uri,
  resource_id: (item) => item.resource.id,
  resource_product: (item) => item.resource.product,
  resource_scope: (item) => item.resource.scope,
  resource_type: (item) => item.resource.type,
  zone_id: (item) => item.zone?.id,
  zone_name: (item) => item.zone?.name,
};

/** A date (`2024-10-30`, UTC) or an RFC 3339 timestamp; refuses anything else. */
function instant(query: URLSearchParams, name: string): number {
  const value = query.get(name);
  if (!value) fail(400, 10001, `${name} is required`);
  const parsed = /^\d{4}-\d{2}-\d{2}(T.+)?$/.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(parsed)) fail(400, 10002, `${name} must be a date or an RFC 3339 timestamp`);
  return parsed;
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset, k: hex(`cursor:${offset}`, 8) })).toString('base64url');
}

function decodeCursor(cursor: string): number {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown; k?: unknown };
    if (typeof parsed.o === 'number' && Number.isInteger(parsed.o) && parsed.o >= 0 && parsed.k === hex(`cursor:${parsed.o}`, 8)) return parsed.o;
  } catch {
    // Falls through to the error.
  }
  return fail(400, 10005, 'Invalid cursor');
}

export function registerAuditLogRoutes(): void {
  onFakeWrite(recordWrite);
  route('GET', '/accounts/:accountId/logs/audit', (req) => {
    const { query } = req;
    const since = instant(query, 'since');
    const before = instant(query, 'before');
    if (since >= before) fail(400, 10003, 'since must be earlier than before');
    const limit = query.has('limit') ? Number(query.get('limit')) : 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) fail(400, 10004, 'limit must be between 1 and 1000');
    for (const value of query.getAll('action_type')) if (!ACTION_TYPES.includes(value)) fail(400, 10006, `Unknown action_type '${value}'`);
    for (const value of query.getAll('action_result')) if (!RESULTS.includes(value)) fail(400, 10006, `Unknown action_result '${value}'`);
    const direction = query.get('direction') === 'asc' ? 1 : -1;

    let items = entriesOf(req.account).filter((item) => {
      const time = Date.parse(item.action.time);
      return time > since && time < before;
    });
    for (const [name, read] of Object.entries(FILTERS)) {
      const fold = (value: string) => (name === 'actor_email' || name === 'zone_name' ? value.toLowerCase() : value);
      const include = query.getAll(name).map(fold);
      const exclude = query.getAll(`${name}.not`).map(fold);
      if (!include.length && !exclude.length) continue;
      items = items.filter((item) => {
        const value = read(item);
        const text = value === undefined ? undefined : String(value);
        if (include.length && (text === undefined || !include.includes(text))) return false;
        return !(exclude.length && text !== undefined && exclude.includes(text));
      });
    }
    items.sort((a, b) => direction * (a.action.time.localeCompare(b.action.time) || a.id.localeCompare(b.id)));

    const offset = query.get('cursor') ? decodeCursor(query.get('cursor')!) : 0;
    const slice = items.slice(offset, offset + limit);
    const more = offset + limit < items.length;
    return ok(clone(slice), { result_info: { count: String(slice.length), ...(more ? { cursor: encodeCursor(offset + limit) } : {}) } });
  });
}
