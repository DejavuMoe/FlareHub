import type { DemoAccount } from './data';
import { fail, notFound, page, route } from './router';
import { clone, hex, newId } from './util';

// ---------------------------------------------------------------------------------------
// Account members (`/accounts/{account_id}/members`), legacy roles (`/roles`) and the IAM pieces member policies
// are made of (`/iam/permission_groups`, `/iam/resource_groups`). A member has roles or policies, never both; an
// invitation stays pending until the person accepts it. The account always keeps one accepted Super Administrator.
// Error codes are the fake's own.
// ---------------------------------------------------------------------------------------

type Permissions = Record<string, { read: boolean; write: boolean }>;

interface Role {
  id: string;
  name: string;
  description: string;
  permissions: Permissions;
}

interface PermissionGroup {
  id: string;
  name: string;
  meta: { category: string; description: string; editable: string; label: string; scopes: string };
}

interface ResourceGroup {
  id: string;
  name: string;
  meta: { key: string; value: string };
  scope: { key: string; objects: Array<{ key: string }> };
}

interface Policy {
  id: string;
  access: 'allow' | 'deny';
  permission_groups: string[];
  resource_groups: string[];
}

interface Member {
  id: string;
  email: string;
  status: 'accepted' | 'pending';
  user: { id?: string; email: string; first_name: string | null; last_name: string | null; two_factor_authentication_enabled: boolean };
  roles: string[];
  policies: Policy[];
}

// --- Roles ------------------------------------------------------------------------------

const AREAS = ['analytics', 'billing', 'cache_purge', 'dns', 'dns_records', 'lb', 'logs', 'organization', 'ssl', 'waf', 'zone_settings', 'zones'];

function permissions(read: string[] | 'all', write: string[] | 'all' = []): Permissions {
  return Object.fromEntries(AREAS.map((area) => [area, {
    read: read === 'all' || read.includes(area),
    write: write === 'all' || write.includes(area),
  }]));
}

const role = (name: string, description: string, perms: Permissions): Role => ({ id: hex(`cf-role:${name}`), name, description, permissions: perms });

const SUPER_ADMIN = 'Super Administrator - All Privileges';
const ROLES: Role[] = [
  role(SUPER_ADMIN, 'Can edit any Cloudflare setting, make purchases, update billing, and manage memberships. Super Administrators can revoke the access of other Super Administrators.', permissions('all', 'all')),
  role('Administrator', 'Can access the full account, except for membership management and billing.', permissions('all', AREAS.filter((area) => !['billing', 'organization'].includes(area)))),
  role('Administrator Read Only', 'Can access the full account in read-only mode.', permissions('all')),
  role('Analytics', 'Can read Analytics.', permissions(['analytics', 'zones'])),
  role('Audit Logs Viewer', 'Can view Audit Logs.', permissions(['logs'])),
  role('Billing', 'Can edit the account’s billing profile and subscriptions.', permissions(['billing', 'zones'], ['billing'])),
  role('Cache Purge', 'Can purge the edge cache.', permissions(['cache_purge', 'zones'], ['cache_purge'])),
  role('DNS', 'Can edit DNS records.', permissions(['dns', 'dns_records', 'zones'], ['dns', 'dns_records'])),
  role('Firewall', 'Can edit WAF, IP Firewall, and Zone Lockdown settings.', permissions(['waf', 'zones'], ['waf'])),
  role('Load Balancer', 'Can edit Load Balancers, Pools, Origins, and Health Checks.', permissions(['lb', 'zones'], ['lb'])),
  role('Log Share', 'Can edit Log Share configuration.', permissions(['logs', 'zones'], ['logs'])),
  role('SSL/TLS, Caching, Performance, Page Rules, and Customization', 'Can edit most Cloudflare settings except for DNS and Firewall.', permissions(['ssl', 'zone_settings', 'zones'], ['ssl', 'zone_settings'])),
  role('Workers Platform Admin', 'Can edit Workers, KV, D1, R2 and Pages.', permissions(['zones'])),
];
const roleByName = (name: string) => ROLES.find((item) => item.name === name)!;

// --- Permission groups -------------------------------------------------------------------

const ACCOUNT_SCOPE = 'com.cloudflare.api.account';
const ZONE_SCOPE = 'com.cloudflare.api.account.zone';

const group = (name: string, zoneLevel: boolean, description: string): PermissionGroup => ({
  id: hex(`cf-permission-group:${name}`),
  name,
  meta: { category: zoneLevel ? 'Domain' : 'Account', description, editable: 'false', label: name.toLowerCase().replace(/[^a-z0-9]+/g, '_'), scopes: zoneLevel ? ZONE_SCOPE : ACCOUNT_SCOPE },
});

const PERMISSION_GROUPS: PermissionGroup[] = [
  group(SUPER_ADMIN, false, 'Full access to the account, including members and billing.'),
  group('Administrator', false, 'Full access to the account, except members and billing.'),
  group('Administrator Read Only', false, 'Read-only access to the whole account.'),
  group('Billing', false, 'Billing profile, invoices and subscriptions.'),
  group('Audit Logs Viewer', false, 'Read the account audit log.'),
  group('Workers Platform Admin', false, 'Workers, KV, D1, R2 and Pages.'),
  group('Domain Administrator', true, 'Full access to a domain.'),
  group('Domain Administrator Read Only', true, 'Read-only access to a domain.'),
  group('Domain DNS', true, 'Edit the DNS records of a domain.'),
  group('Domain Firewall', true, 'Edit WAF and firewall settings of a domain.'),
  group('Domain Cache Purge', true, 'Purge the cache of a domain.'),
  group('Domain Analytics', true, 'Read the analytics of a domain.'),
  group('Domain SSL and Certificates', true, 'Edit SSL/TLS settings and certificates of a domain.'),
];
const groupByName = (name: string) => PERMISSION_GROUPS.find((item) => item.name === name)!;
const isZoneLevel = (groupId: string) => PERMISSION_GROUPS.find((item) => item.id === groupId)?.meta.scopes === ZONE_SCOPE;

// --- Per-account state -------------------------------------------------------------------

interface AccountState {
  members: Member[];
  resourceGroups: ResourceGroup[];
}

const store = new Map<string, AccountState>();
const accountKey = (account: DemoAccount) => `${ACCOUNT_SCOPE}.${account.id}`;
const zoneKey = (zoneId: string) => `${ZONE_SCOPE}.${zoneId}`;

function accountGroup(account: DemoAccount): ResourceGroup {
  return {
    id: hex(`cf-resource-group:${account.id}:account`), name: accountKey(account), meta: { key: 'editable', value: 'false' },
    scope: { key: accountKey(account), objects: [{ key: '*' }] },
  };
}

function zoneGroup(account: DemoAccount, name: string, zoneNames: string[]): ResourceGroup {
  const zones = account.zones.filter((zone) => zoneNames.includes(zone.name));
  return {
    id: hex(`cf-resource-group:${account.id}:${name}`), name, meta: { key: 'editable', value: 'true' },
    scope: { key: accountKey(account), objects: zones.map((zone) => ({ key: zoneKey(zone.id) })) },
  };
}

function person(account: DemoAccount, email: string, first: string | null, last: string | null, extra: Partial<Member> = {}, twoFactor = true): Member {
  const pending = extra.status === 'pending';
  return {
    id: hex(`cf-member:${account.id}:${email}`), email, status: 'accepted', roles: [], policies: [],
    user: {
      ...(pending ? {} : { id: hex(`cf-user:${email}`) }), email, first_name: first, last_name: last, two_factor_authentication_enabled: pending ? false : twoFactor,
    },
    ...extra,
  };
}

const withRoles = (...names: string[]) => ({ roles: names.map((name) => roleByName(name).id) });

function stateOf(account: DemoAccount): AccountState {
  let state = store.get(account.id);
  if (state) return state;
  const everything = accountGroup(account);
  state = { members: [], resourceGroups: [everything] };
  // The user behind the credential FlareHub uses (`GET /user` answers `user:<key>`), where the credential has one.
  const owner = (email: string, first: string, last: string) => {
    const member = person(account, email, first, last, withRoles(SUPER_ADMIN));
    member.user.id = hex(`user:${account.key}`);
    return member;
  };
  if (account.key === 'northwind') {
    const shopAndDocs = zoneGroup(account, 'Shop and docs', ['northwind-shop.example', 'northwind-docs.example']);
    state.resourceGroups.push(shopAndDocs);
    state.members.push(
      person(account, 'riley@northwind.example', 'Riley', 'Chen', withRoles(SUPER_ADMIN)),
      person(account, 'morgan@northwind.example', 'Morgan', 'Ellis', withRoles('Administrator')),
      person(account, 'priya@northwind.example', 'Priya', 'Nair', withRoles('DNS', 'Analytics')),
      person(account, 'jonas@northwind.example', 'Jonas', 'Berg', withRoles('Firewall', 'Cache Purge'), false),
      person(account, 'dev@pixelwharf.example', 'Ade', 'Okafor', {
        policies: [{
          id: hex(`cf-policy:${account.id}:pixelwharf`), access: 'allow',
          permission_groups: [groupByName('Domain DNS').id, groupByName('Domain Cache Purge').id], resource_groups: [shopAndDocs.id],
        }],
      }),
      person(account, 'sam@northwind.example', null, null, { status: 'pending', ...withRoles('Administrator Read Only') }),
    );
  } else if (account.key === 'aurora') {
    state.members.push(
      owner('mara@aurora-studio.example', 'Mara', 'Lindqvist'),
      person(account, 'leo@aurora-studio.example', 'Leo', 'Moreau', withRoles('Administrator Read Only')),
      person(account, 'press@aurora-studio.example', null, null, { status: 'pending', ...withRoles('Analytics') }),
    );
  } else {
    state.members.push(owner('ops@kitelabs.example', 'Kai', 'Tanaka'));
  }
  store.set(account.id, state);
  return state;
}

// --- Answers in Cloudflare's shape ---------------------------------------------------------

function memberView(state: AccountState, member: Member) {
  const groupView = (id: string) => {
    const item = PERMISSION_GROUPS.find((candidate) => candidate.id === id);
    return item ? clone(item) : { id };
  };
  const resourceView = (id: string) => clone(state.resourceGroups.find((candidate) => candidate.id === id) ?? { id });
  return {
    id: member.id,
    email: member.email,
    status: member.status,
    user: clone(member.user),
    roles: member.roles.map((id) => clone(ROLES.find((item) => item.id === id) ?? { id })),
    policies: member.policies.map((policy) => ({
      id: policy.id, access: policy.access,
      permission_groups: policy.permission_groups.map(groupView), resource_groups: policy.resource_groups.map(resourceView),
    })),
  };
}

const isSuperAdmin = (state: AccountState, member: Member) => member.status === 'accepted' && (
  member.roles.includes(roleByName(SUPER_ADMIN).id)
  || member.policies.some((policy) => policy.access === 'allow' && policy.permission_groups.includes(groupByName(SUPER_ADMIN).id)
    && policy.resource_groups.some((id) => state.resourceGroups.find((item) => item.id === id)?.scope.objects.some((object) => object.key === '*'))));

function keepsSuperAdmin(state: AccountState, without: Member, replacement?: Member) {
  const others = state.members.filter((member) => member !== without);
  if ([...others, ...(replacement ? [replacement] : [])].some((member) => isSuperAdmin(state, member))) return;
  fail(400, 1205, 'The account must keep at least one Super Administrator');
}

// --- Validation ---------------------------------------------------------------------------

const idOf = (value: unknown) => (typeof value === 'string' ? value : value && typeof value === 'object' ? (value as { id?: unknown }).id : undefined);

/** The roles or the policies of a create / update body, checked the way Cloudflare does. */
function accessOf(state: AccountState, body: Record<string, unknown>): Pick<Member, 'roles' | 'policies'> {
  const hasRoles = Array.isArray(body.roles) && body.roles.length > 0;
  const hasPolicies = Array.isArray(body.policies) && body.policies.length > 0;
  if (hasRoles === hasPolicies) fail(400, 1201, 'Provide either roles or policies');
  if (hasRoles) {
    const ids = (body.roles as unknown[]).map(idOf);
    const unknown = ids.find((id) => !ROLES.some((item) => item.id === id));
    if (unknown !== undefined) fail(400, 1202, `Role ${String(unknown)} does not exist`);
    return { roles: [...new Set(ids as string[])], policies: [] };
  }
  const policies = (body.policies as unknown[]).map((raw): Policy => {
    const policy = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    if (policy.access !== 'allow' && policy.access !== 'deny') fail(400, 1203, 'policy access must be allow or deny');
    const groups = Array.isArray(policy.permission_groups) ? policy.permission_groups.map(idOf) : [];
    const resources = Array.isArray(policy.resource_groups) ? policy.resource_groups.map(idOf) : [];
    if (!groups.length || !resources.length) fail(400, 1203, 'A policy needs permission groups and resource groups');
    const missingGroup = groups.find((id) => !PERMISSION_GROUPS.some((item) => item.id === id));
    if (missingGroup !== undefined) fail(400, 1203, `Permission group ${String(missingGroup)} does not exist`);
    const scoped = resources.map((id) => state.resourceGroups.find((item) => item.id === id) ?? fail(400, 1203, `Resource group ${String(id)} does not exist`));
    const zoneScoped = scoped.some((item) => !item.scope.objects.some((object) => object.key === '*'));
    const accountOnly = groups.find((id) => !isZoneLevel(id as string));
    if (zoneScoped && accountOnly) {
      fail(400, 1204, `Permission group ${PERMISSION_GROUPS.find((item) => item.id === accountOnly)!.name} applies to the whole account and cannot be limited to zones`);
    }
    return { id: newId('cf-policy'), access: policy.access, permission_groups: [...new Set(groups as string[])], resource_groups: [...new Set(resources as string[])] };
  });
  return { roles: [], policies };
}

function find(state: AccountState, memberId: string): Member {
  return state.members.find((member) => member.id === memberId) ?? notFound('Member');
}

export function registerMemberRoutes(): void {
  // --- Members ------------------------------------------------------------------------------
  route('GET', '/accounts/:accountId/members', (req) => {
    const state = stateOf(req.account);
    const status = req.query.get('status');
    const order = req.query.get('order') ?? 'user.email';
    const direction = req.query.get('direction') === 'desc' ? -1 : 1;
    const keyOf = (member: Member) => order === 'status' ? member.status
      : order === 'user.first_name' ? member.user.first_name ?? '' : order === 'user.last_name' ? member.user.last_name ?? '' : member.email;
    const members = state.members.filter((member) => !status || member.status === status)
      .sort((a, b) => direction * keyOf(a).localeCompare(keyOf(b)));
    return page(members.map((member) => memberView(state, member)), req.query, 20);
  });
  route('POST', '/accounts/:accountId/members', (req) => {
    const state = stateOf(req.account);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!email || email.length > 90 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 1200, 'A valid email is required');
    if (body.status !== undefined && body.status !== 'pending' && body.status !== 'accepted') fail(400, 1200, 'status must be accepted or pending');
    if (state.members.some((member) => member.email === email)) fail(400, 1206, `${email} is already a member of this account`);
    const member: Member = {
      ...person(req.account, email, null, null, { status: 'pending' }),
      id: newId('cf-member'), ...accessOf(state, body),
    };
    state.members.push(member);
    return memberView(state, member);
  });
  route('GET', '/accounts/:accountId/members/:memberId', (req) => {
    const state = stateOf(req.account);
    return memberView(state, find(state, req.params.memberId!));
  });
  route('PUT', '/accounts/:accountId/members/:memberId', (req) => {
    const state = stateOf(req.account);
    const current = find(state, req.params.memberId!);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const next = { ...current, ...accessOf(state, body) };
    if (isSuperAdmin(state, current)) keepsSuperAdmin(state, current, next);
    Object.assign(current, { roles: next.roles, policies: next.policies });
    return memberView(state, current);
  });
  route('DELETE', '/accounts/:accountId/members/:memberId', (req) => {
    const state = stateOf(req.account);
    const current = find(state, req.params.memberId!);
    if (isSuperAdmin(state, current)) keepsSuperAdmin(state, current);
    state.members.splice(state.members.indexOf(current), 1);
    return { id: current.id };
  });

  // --- Roles --------------------------------------------------------------------------------
  route('GET', '/accounts/:accountId/roles', (req) => page(clone(ROLES), req.query, 20));
  route('GET', '/accounts/:accountId/roles/:roleId', (req) => clone(ROLES.find((item) => item.id === req.params.roleId) ?? notFound('Role')));

  // --- IAM ----------------------------------------------------------------------------------
  route('GET', '/accounts/:accountId/iam/permission_groups', (req) => {
    const id = req.query.get('id');
    const name = req.query.get('name');
    const label = req.query.get('label');
    const groups = PERMISSION_GROUPS.filter((item) => (!id || item.id === id) && (!name || item.name === name) && (!label || item.meta.label === label));
    return page(clone(groups), req.query, 20);
  });
  route('GET', '/accounts/:accountId/iam/resource_groups', (req) => {
    const id = req.query.get('id');
    const name = req.query.get('name');
    return clone(stateOf(req.account).resourceGroups.filter((item) => (!id || item.id === id) && (!name || item.name === name)));
  });
  route('POST', '/accounts/:accountId/iam/resource_groups', (req) => {
    const state = stateOf(req.account);
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { name?: unknown; scope?: { key?: unknown; objects?: unknown } };
    if (typeof body.name !== 'string' || !body.name.trim()) fail(400, 1300, 'name is required');
    if (state.resourceGroups.some((item) => item.name === body.name)) fail(400, 1301, `A resource group named ${body.name} already exists`);
    if (body.scope?.key !== accountKey(req.account)) fail(400, 1302, 'scope.key must name this account');
    const objects = Array.isArray(body.scope.objects) ? body.scope.objects.map((object) => String((object as { key?: unknown })?.key ?? '')) : [];
    if (!objects.length) fail(400, 1302, 'scope.objects must not be empty');
    for (const key of objects) {
      const zoneId = key.startsWith(`${ZONE_SCOPE}.`) ? key.slice(ZONE_SCOPE.length + 1) : null;
      if (key !== '*' && !req.account.zones.some((zone) => zone.id === zoneId)) fail(400, 1302, `Unknown scope object ${key}`);
    }
    const created: ResourceGroup = {
      id: newId('cf-resource-group'), name: body.name, meta: { key: 'editable', value: 'true' },
      scope: { key: accountKey(req.account), objects: [...new Set(objects)].map((key) => ({ key })) },
    };
    state.resourceGroups.push(created);
    return clone(created);
  });
  route('DELETE', '/accounts/:accountId/iam/resource_groups/:groupId', (req) => {
    const state = stateOf(req.account);
    const current = state.resourceGroups.find((item) => item.id === req.params.groupId) ?? notFound('Resource group');
    if (current.meta.value === 'false') fail(400, 1303, 'This resource group cannot be deleted');
    if (state.members.some((member) => member.policies.some((policy) => policy.resource_groups.includes(current.id)))) {
      fail(400, 1304, 'The resource group is used by a member policy');
    }
    state.resourceGroups.splice(state.resourceGroups.indexOf(current), 1);
    return { id: current.id };
  });
}
