import type {
  AccountMember, AccountMembersOverview, AccountRole, InviteMemberInput, MemberOptions, MemberPolicy, MemberResourceGroup,
  PermissionGroup, UpdateMemberInput,
} from '@flarehub/shared';
import { InviteMemberSchema, MEMBER_POLICY_ACCESS, MEMBER_STATUSES, UpdateMemberSchema } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { sqlite } from '../db';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Members of a Cloudflare account (`/accounts/{account_id}/members`): the people who can sign in to the account,
 * not FlareHub's users. Access is legacy roles or policies; a policy limited to some zones points at a resource
 * group that covers exactly those zones, which FlareHub finds or creates (`/iam/resource_groups`).
 *
 * The member behind FlareHub's own credential is marked `self` when the credential names its Cloudflare user (User
 * API Tokens and Global API Keys); FlareHub refuses to change or remove it, so it cannot lock itself out.
 */

type Raw = Record<string, unknown>;
type Parsed<T extends { parse: (value: unknown) => unknown }> = ReturnType<T['parse']>;

const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const obj = (value: unknown): Raw | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const oneOf = <T extends string>(values: readonly T[], value: unknown, fallback: T): T =>
  (values as readonly unknown[]).includes(value) ? (value as T) : fallback;

const ACCOUNT_SCOPE = 'com.cloudflare.api.account';
const ZONE_PREFIX = `${ACCOUNT_SCOPE}.zone.`;
const accountKey = (ctx: AccountContext) => `${ACCOUNT_SCOPE}.${ctx.cfAccountId}`;
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const PER_PAGE = 50;
const MAX_PAGES = 40;

/** The account's zones FlareHub has synced, by id. */
function knownZones(ctx: AccountContext): Map<string, string> {
  const rows = sqlite.query<{ cf_zone_id: string; name: string }, [string]>(
    'SELECT DISTINCT cf_zone_id, name FROM cf_zones WHERE cf_account_id = ? ORDER BY name',
  ).all(ctx.cfAccountId);
  return new Map(rows.map((row) => [row.cf_zone_id, row.name]));
}

// =======================================================================================
// Serialization
// =======================================================================================

/** What a resource group covers: the whole account (`*`, the account itself, every zone) or some zones. */
export function serializeResourceGroup(raw: unknown, ctx: AccountContext, zones: Map<string, string>): MemberResourceGroup | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  const objects = list(obj(r.scope)?.objects).map((item) => str(obj(item)?.key)).filter((key): key is string => key !== null);
  const whole = objects.some((key) => key === '*' || key === accountKey(ctx) || key === `${ZONE_PREFIX}*`);
  const zoneIds = objects.filter((key) => key.startsWith(ZONE_PREFIX) && key !== `${ZONE_PREFIX}*`).map((key) => key.slice(ZONE_PREFIX.length));
  return { id, name: str(r.name) ?? id, account: whole, zones: zoneIds.map((zoneId) => ({ id: zoneId, name: zones.get(zoneId) ?? null })) };
}

function serializePolicy(raw: unknown, ctx: AccountContext, zones: Map<string, string>): MemberPolicy | null {
  const r = obj(raw);
  if (!r) return null;
  return {
    id: str(r.id),
    access: oneOf(MEMBER_POLICY_ACCESS, r.access, 'allow'),
    permissionGroups: list(r.permission_groups).flatMap((item) => {
      const group = obj(item);
      const id = group && str(group.id);
      return id ? [{ id, name: str(group.name) ?? id }] : [];
    }),
    resourceGroups: list(r.resource_groups).map((item) => serializeResourceGroup(item, ctx, zones))
      .filter((group): group is MemberResourceGroup => group !== null),
  };
}

export function serializeMember(raw: unknown, ctx: AccountContext, zones: Map<string, string>): AccountMember | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  const user = obj(r.user) ?? {};
  const email = (str(r.email) ?? str(user.email) ?? '').toLowerCase();
  const userId = str(user.id);
  const roles = list(r.roles).flatMap((item) => {
    const role = obj(item);
    const roleId = role ? str(role.id) : str(item);
    return roleId ? [{ id: roleId, name: (role && str(role.name)) ?? roleId }] : [];
  });
  const policies = list(r.policies).map((item) => serializePolicy(item, ctx, zones)).filter((policy): policy is MemberPolicy => policy !== null);
  const name = [str(user.first_name), str(user.last_name)].filter(Boolean).join(' ');
  const credentialEmail = ctx.auth.authType === 'global_key' ? ctx.auth.email?.toLowerCase() : null;
  return {
    id,
    email,
    name: name || null,
    userId,
    status: oneOf(MEMBER_STATUSES, r.status, 'pending'),
    twoFactor: typeof user.two_factor_authentication_enabled === 'boolean' ? user.two_factor_authentication_enabled : null,
    // Cloudflare may list policies equivalent to a member's roles as well: roles are what the member was given.
    kind: roles.length || !policies.length ? 'roles' : 'policies',
    roles,
    policies,
    self: Boolean((userId && ctx.auth.userId && userId === ctx.auth.userId) || (credentialEmail && email === credentialEmail)),
  };
}

export function serializeRole(raw: unknown): AccountRole | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  const permissions: AccountRole['permissions'] = {};
  for (const [area, value] of Object.entries(obj(r.permissions) ?? {})) {
    const grant = obj(value);
    if (grant) permissions[area] = { read: grant.read === true, write: grant.write === true };
  }
  return { id, name: str(r.name) ?? id, description: str(r.description) ?? '', permissions };
}

export function serializePermissionGroup(raw: unknown): PermissionGroup | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  const meta = obj(r.meta) ?? {};
  const scopes = (str(meta.scopes) ?? '').split(/[\s,]+/);
  return {
    id,
    name: str(r.name) ?? id,
    description: str(meta.description),
    category: str(meta.category),
    zoneLevel: scopes.includes(`${ACCOUNT_SCOPE}.zone`),
  };
}

// =======================================================================================
// Reads
// =======================================================================================

async function readAll(ctx: AccountContext, path: string, query: Record<string, string | number> = {}): Promise<unknown[]> {
  const items: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, path), { priority: ctx.priority, query: { ...query, page, per_page: PER_PAGE } });
    const batch = list(res.result);
    items.push(...batch);
    const info = res.result_info as { total_pages?: number; total_count?: number } | undefined;
    if (batch.length < PER_PAGE || (info?.total_pages !== undefined && page >= info.total_pages)) break;
    if (info?.total_count !== undefined && items.length >= info.total_count) break;
  }
  return items;
}

export async function listMembers(ctx: AccountContext): Promise<AccountMembersOverview> {
  const zones = knownZones(ctx);
  const raw = await readAll(ctx, '/members', { order: 'user.email', direction: 'asc' });
  const members = raw.map((item) => serializeMember(item, ctx, zones)).filter((member): member is AccountMember => member !== null);
  return { members, selfKnown: Boolean(ctx.auth.userId || (ctx.auth.authType === 'global_key' && ctx.auth.email)) };
}

async function readMember(ctx: AccountContext, memberId: string): Promise<AccountMember> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, accountPath(ctx, `/members/${encodeURIComponent(memberId)}`), { priority: ctx.priority });
    const member = serializeMember(res.result, ctx, knownZones(ctx));
    if (member) return member;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Member not found');
    throw err;
  }
  throw new ApiError(404, 'Member not found');
}

export const getMember = readMember;

/**
 * Roles, permission groups and zones for the invite and edit forms. A credential that may manage members but not
 * read permission groups still gets the roles: the policy form then says there is nothing to choose from.
 */
export async function memberOptions(ctx: AccountContext): Promise<MemberOptions> {
  const [roles, groups] = await Promise.all([
    readAll(ctx, '/roles'),
    readAll(ctx, '/iam/permission_groups').catch((err) => {
      if (err instanceof CloudflareApiError && (err.status === 403 || err.status === 404)) return [];
      throw err;
    }),
  ]);
  return {
    roles: roles.map(serializeRole).filter((role): role is AccountRole => role !== null),
    permissionGroups: groups.map(serializePermissionGroup).filter((group): group is PermissionGroup => group !== null)
      .sort((a, b) => Number(a.zoneLevel) - Number(b.zoneLevel) || a.name.localeCompare(b.name)),
    zones: [...knownZones(ctx)].map(([id, name]) => ({ id, name })),
  };
}

// =======================================================================================
// Writes
// =======================================================================================

type Access = Parsed<typeof UpdateMemberSchema>;

/** Zones a policy names must be zones of this account FlareHub knows; a 400 at the field otherwise. */
function assertZones(access: Access, zones: Map<string, string>) {
  const issues = access.policies.flatMap((policy, index) => policy.zoneIds.filter((zoneId) => !zones.has(zoneId)).map(() => ({
    path: `policies.${index}.zoneIds`, code: 'custom', message: 'Not a zone of this account',
  })));
  if (issues.length) throw new ApiError(400, 'A policy names a zone that is not on this account', { issues });
}

/**
 * The body's roles or policies. Each policy's zones become a resource group: one that covers exactly those zones
 * (or the whole account) when there is one, a new one otherwise. `created` collects new groups so a failed write
 * can remove them again.
 */
async function accessBody(ctx: AccountContext, access: Access, zones: Map<string, string>, created: string[]) {
  if (access.kind === 'roles') return { roles: access.roles.map((id) => ({ id })) };
  const groupsPath = accountPath(ctx, '/iam/resource_groups');
  const existing = list((await cfFetch<unknown[]>(ctx.auth, groupsPath, { priority: ctx.priority })).result)
    .map((item) => serializeResourceGroup(item, ctx, zones)).filter((group): group is MemberResourceGroup => group !== null);
  const sameZones = (group: MemberResourceGroup, zoneIds: string[]) =>
    !group.account && group.zones.length === zoneIds.length && zoneIds.every((zoneId) => group.zones.some((zone) => zone.id === zoneId));

  const groupFor = async (zoneIds: string[]): Promise<string> => {
    const found = zoneIds.length ? existing.find((group) => sameZones(group, zoneIds)) : existing.find((group) => group.account && !group.zones.length);
    if (found) return found.id;
    const names = zoneIds.map((zoneId) => zones.get(zoneId) ?? zoneId);
    const name = zoneIds.length ? `FlareHub: ${names.join(', ')}`.slice(0, 200) : 'FlareHub: whole account';
    const res = await cfFetch<unknown>(ctx.auth, groupsPath, {
      priority: ctx.priority, method: 'POST',
      body: { name, scope: { key: accountKey(ctx), objects: zoneIds.length ? zoneIds.map((zoneId) => ({ key: `${ZONE_PREFIX}${zoneId}` })) : [{ key: '*' }] } },
    });
    const group = serializeResourceGroup(res.result, ctx, zones);
    if (!group) throw new ApiError(502, 'Cloudflare did not return the new resource group');
    created.push(group.id);
    existing.push(group);
    return group.id;
  };

  const policies = [];
  for (const policy of access.policies) {
    policies.push({
      access: policy.access,
      permission_groups: policy.permissionGroupIds.map((id) => ({ id })),
      resource_groups: [{ id: await groupFor(policy.zoneIds) }],
    });
  }
  return { policies };
}

/** Removes resource groups made for a write that then failed; best effort, the write's error is what matters. */
async function dropGroups(ctx: AccountContext, ids: string[]) {
  for (const id of ids) {
    await cfFetch(ctx.auth, accountPath(ctx, `/iam/resource_groups/${encodeURIComponent(id)}`), { priority: ctx.priority, method: 'DELETE' }).catch(() => undefined);
  }
}

/** "roles Administrator, DNS" or "allow Domain DNS on northwind-shop.example", for audit summaries. */
function describeAccess(access: Access, zones: Map<string, string>, names: Map<string, string>): string {
  if (access.kind === 'roles') return `roles ${access.roles.map((id) => names.get(id) ?? id).join(', ')}`;
  return access.policies.map((policy) => {
    const where = policy.zoneIds.length ? policy.zoneIds.map((zoneId) => zones.get(zoneId) ?? zoneId).join(', ') : 'the whole account';
    return `${policy.access} ${policy.permissionGroupIds.map((id) => names.get(id) ?? id).join(', ')} on ${where}`;
  }).join('; ');
}

/** Names of the roles or permission groups a write grants, so its audit summary reads well; ids when unknown. */
async function grantNames(ctx: AccountContext, access: Access): Promise<Map<string, string>> {
  try {
    const items = access.kind === 'roles'
      ? (await readAll(ctx, '/roles')).map(serializeRole)
      : (await readAll(ctx, '/iam/permission_groups')).map(serializePermissionGroup);
    return new Map(items.flatMap((item) => (item ? [[item.id, item.name] as const] : [])));
  } catch {
    return new Map();
  }
}

async function writeWithGroups<T>(ctx: AccountContext, access: Access, zones: Map<string, string>, send: (body: Raw) => Promise<T>): Promise<T> {
  const created: string[] = [];
  try {
    return await send(await accessBody(ctx, access, zones, created));
  } catch (err) {
    await dropGroups(ctx, created);
    throw err;
  }
}

export async function inviteMember(ctx: AccountContext, actor: Actor, input: InviteMemberInput): Promise<AccountMember> {
  const parsed = InviteMemberSchema.parse(input);
  const zones = knownZones(ctx);
  assertZones(parsed, zones);
  const names = await grantNames(ctx, parsed);
  return auditedWrite(
    { actor, action: 'members.invite', targetScope: scope(ctx), summary: `Invited ${parsed.email} to ${ctx.name} with ${describeAccess(parsed, zones, names)}`, secret: ctx.auth.secret },
    () => writeWithGroups(ctx, parsed, zones, async (body) => {
      const res = await cfFetch<unknown>(ctx.auth, accountPath(ctx, '/members'), { priority: ctx.priority, method: 'POST', body: { email: parsed.email, ...body } });
      const member = serializeMember(res.result, ctx, knownZones(ctx));
      if (!member) throw new ApiError(502, 'Cloudflare did not return the new member');
      return member;
    }),
  );
}

/** The credential's own member is off limits: changing or removing it could cut FlareHub off from the account. */
function assertNotSelf(member: AccountMember, what: string) {
  if (member.self) {
    throw new ApiError(409, `${member.email} is the Cloudflare user behind the credential FlareHub uses for this account; ${what} it here could lock FlareHub out. Use the Cloudflare dashboard instead.`, { code: 'self_member' });
  }
}

export async function updateMember(ctx: AccountContext, actor: Actor, memberId: string, input: UpdateMemberInput): Promise<AccountMember> {
  const current = await readMember(ctx, memberId);
  assertNotSelf(current, 'changing');
  const parsed = UpdateMemberSchema.parse(input);
  const zones = knownZones(ctx);
  assertZones(parsed, zones);
  const names = await grantNames(ctx, parsed);
  return auditedWrite(
    { actor, action: 'members.update', targetScope: scope(ctx), summary: `Changed the access of ${current.email} on ${ctx.name} to ${describeAccess(parsed, zones, names)}`, secret: ctx.auth.secret },
    () => writeWithGroups(ctx, parsed, zones, async (body) => {
      const res = await cfFetch<unknown>(ctx.auth, accountPath(ctx, `/members/${encodeURIComponent(memberId)}`), { priority: ctx.priority, method: 'PUT', body });
      return serializeMember(res.result, ctx, knownZones(ctx)) ?? current;
    }),
  );
}

export async function removeMember(ctx: AccountContext, actor: Actor, memberId: string): Promise<void> {
  const current = await readMember(ctx, memberId);
  assertNotSelf(current, 'removing');
  await auditedWrite(
    {
      actor, action: 'members.remove', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `${current.status === 'pending' ? 'Withdrew the invitation of' : 'Removed'} ${current.email} from ${ctx.name}`,
    },
    () => cfFetch(ctx.auth, accountPath(ctx, `/members/${encodeURIComponent(memberId)}`), { priority: ctx.priority, method: 'DELETE' }),
  );
}
