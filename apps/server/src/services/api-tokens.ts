import type {
  ApiToken, ApiTokenContext, ApiTokenOwner, ApiTokenPermissionGroup, ApiTokenPolicy, ApiTokenResource, ApiTokenWithValue,
  CreateApiTokenInput, FieldIssue, PermissionScope,
} from '@flarehub/shared';
import { API_TOKEN_STATUSES, CreateApiTokenSchema, PERMISSION_SCOPE_KEYS } from '@flarehub/shared';
import { CloudflareApiError, cfFetch, type CfFetchOptions } from '../cloudflare/client';
import { getCredentialRow } from '../cloudflare/credential-store';
import { sqlite } from '../db';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Cloudflare API tokens of an account (`/accounts/{account_id}/tokens`) and of the user behind the account's
 * credential (`/user/tokens`). Lists never carry a value: Cloudflare returns it once, when a token is created or
 * rolled. FlareHub knows which token it uses itself by asking Cloudflare to verify its own credential, and refuses
 * to disable that token, or to delete it unless the user types its name.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);

const ACCOUNT = PERMISSION_SCOPE_KEYS.account;
const ZONE = PERMISSION_SCOPE_KEYS.zone;
const USER = PERMISSION_SCOPE_KEYS.user;
const ALL_ZONES = `${ZONE}.*`;
const SCOPE_BY_KEY = new Map<string, PermissionScope>([[ACCOUNT, 'account'], [ZONE, 'zone'], [USER, 'user']]);

// =======================================================================================
// Views
// =======================================================================================

export function serializePermissionGroup(raw: unknown): ApiTokenPermissionGroup | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = str(r.id);
  if (!id) return null;
  const meta = (r.meta && typeof r.meta === 'object' ? r.meta : {}) as Raw;
  const scopes = [...strings(r.scopes), ...strings([meta.scopes])];
  return {
    id,
    name: str(r.name) ?? id,
    scope: scopes.map((key) => SCOPE_BY_KEY.get(key)).find(Boolean) ?? 'other',
    category: str(r.category) ?? str(meta.category),
    selectable: r.is_selectable !== false,
  };
}

/** Names of the accounts and zones resources refer to, from the asset cache. */
interface Names {
  accounts: Map<string, string>;
  zones: Map<string, string>;
}

function namesFor(resourceKeys: string[]): Names {
  const zoneIds = new Set<string>();
  const accountIds = new Set<string>();
  for (const key of resourceKeys) {
    if (key.startsWith(`${ZONE}.`)) zoneIds.add(key.slice(ZONE.length + 1));
    else if (key.startsWith(`${ACCOUNT}.`)) accountIds.add(key.slice(ACCOUNT.length + 1));
  }
  const lookup = (sql: string, ids: Set<string>) => new Map(ids.size
    ? sqlite.query<{ id: string; name: string }, [string]>(sql).all(JSON.stringify([...ids])).map((row) => [row.id, row.name])
    : []);
  return {
    zones: lookup('SELECT DISTINCT cf_zone_id AS id, name FROM cf_zones WHERE cf_zone_id IN (SELECT value FROM json_each(?))', zoneIds),
    accounts: lookup('SELECT DISTINCT cf_account_id AS id, name FROM cf_accounts WHERE cf_account_id IN (SELECT value FROM json_each(?))', accountIds),
  };
}

function resourceKeys(policies: unknown): string[] {
  const keys: string[] = [];
  for (const policy of Array.isArray(policies) ? policies : []) {
    const resources = policy && typeof policy === 'object' ? (policy as Raw).resources : null;
    if (!resources || typeof resources !== 'object') continue;
    for (const [key, value] of Object.entries(resources)) {
      keys.push(key);
      if (value && typeof value === 'object') keys.push(...Object.keys(value));
    }
  }
  return keys;
}

function resource(key: string, names: Names): ApiTokenResource {
  if (key === ALL_ZONES) return { kind: 'allZones' };
  if (key === `${ACCOUNT}.*`) return { kind: 'allAccounts' };
  if (key.startsWith(`${ZONE}.`)) {
    const id = key.slice(ZONE.length + 1);
    return { kind: 'zone', id, name: names.zones.get(id) ?? null };
  }
  if (key.startsWith(`${ACCOUNT}.`)) {
    const id = key.slice(ACCOUNT.length + 1);
    return { kind: 'account', id, name: names.accounts.get(id) ?? null };
  }
  if (key.startsWith(`${USER}.`)) return { kind: 'user', id: key.slice(USER.length + 1) };
  return { kind: 'other', key };
}

/** Cloudflare's resource map as a list: `{ account: { zone.*: * } }` is "every zone of that account". */
function resources(raw: unknown, names: Names): ApiTokenResource[] {
  if (!raw || typeof raw !== 'object') return [];
  const out: ApiTokenResource[] = [];
  for (const [key, value] of Object.entries(raw as Raw)) {
    if (value && typeof value === 'object') {
      const accountId = key.startsWith(`${ACCOUNT}.`) ? key.slice(ACCOUNT.length + 1) : null;
      for (const inner of Object.keys(value)) {
        if (inner === ALL_ZONES && accountId) out.push({ kind: 'accountZones', accountId, name: names.accounts.get(accountId) ?? null });
        else out.push(resource(inner, names));
      }
    } else {
      out.push(resource(key, names));
    }
  }
  return out;
}

function policies(raw: unknown, names: Names): ApiTokenPolicy[] {
  return (Array.isArray(raw) ? raw : []).filter((item): item is Raw => Boolean(item) && typeof item === 'object').map((item) => ({
    id: str(item.id),
    effect: item.effect === 'deny' ? 'deny' : 'allow',
    permissionGroups: (Array.isArray(item.permission_groups) ? item.permission_groups : [])
      .map((group) => serializePermissionGroup(group))
      .filter((group): group is ApiTokenPermissionGroup => group !== null)
      .map(({ id, name }) => ({ id, name })),
    resources: resources(item.resources, names),
  }));
}

export function serializeToken(raw: unknown, names: Names = namesFor(resourceKeys((raw as Raw | null)?.policies))): ApiToken | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = str(r.id);
  if (!id) return null;
  const requestIp = ((r.condition as Raw | undefined)?.request_ip ?? {}) as Raw;
  const prefix = str(r.token_prefix);
  const suffix = str(r.token_suffix);
  return {
    id,
    name: str(r.name) ?? id,
    status: (API_TOKEN_STATUSES as readonly unknown[]).includes(r.status) ? (r.status as ApiToken['status']) : 'active',
    issuedOn: str(r.issued_on),
    modifiedOn: str(r.modified_on),
    lastUsedOn: str(r.last_used_on),
    notBefore: str(r.not_before),
    expiresOn: str(r.expires_on),
    policies: policies(r.policies, names),
    ipIn: strings(requestIp.in),
    ipNotIn: strings(requestIp.not_in),
    hint: prefix && suffix ? `${prefix}…${suffix}` : suffix ? `…${suffix}` : null,
  };
}

// =======================================================================================
// Calls
// =======================================================================================

const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const tokensPath = (ctx: AccountContext, owner: ApiTokenOwner, suffix = '') =>
  owner === 'account' ? accountPath(ctx, `/tokens${suffix}`) : `/user/tokens${suffix}`;
const tokenPath = (ctx: AccountContext, owner: ApiTokenOwner, tokenId: string, suffix = '') =>
  tokensPath(ctx, owner, `/${encodeURIComponent(tokenId)}${suffix}`);
const ownerLabel = (owner: ApiTokenOwner) => (owner === 'account' ? 'account API token' : 'user API token');
const PER_PAGE = 50;
const MAX_PAGES = 20;

/**
 * A Cloudflare call whose refusal (the credential may not manage tokens) becomes a 403 that says so, with
 * `code: cf_token_refused` for the page to explain what the credential is missing.
 */
async function call<T>(ctx: AccountContext, path: string, opts: CfFetchOptions = {}) {
  try {
    return await cfFetch<T>(ctx.auth, path, { priority: ctx.priority, ...opts });
  } catch (err) {
    if (err instanceof CloudflareApiError && (err.status === 401 || err.status === 403)) {
      const needs = ctx.auth.authType === 'global_key' ? 'the Global API Key may lack access to this account'
        : ctx.auth.authType === 'account_token' ? 'an account API token needs the "Account API Tokens Read" or "Write" permission'
          : 'a user API token needs the "API Tokens Read" or "Write" permission (and "Account API Tokens" for account tokens)';
      throw new ApiError(403, `Cloudflare refused to let this account's credential manage API tokens: ${err.message}. To manage tokens, ${needs}.`, {
        code: 'cf_token_refused', cfStatus: err.status, cfErrors: err.errors,
      });
    }
    throw err;
  }
}

/** An account token has no user behind it: Cloudflare has no user tokens to show for it. */
function assertOwner(ctx: AccountContext, owner: ApiTokenOwner): void {
  if (owner === 'user' && ctx.auth.authType === 'account_token') {
    throw new ApiError(409, 'This account is reached with an account API token, which belongs to no user, so it has no user tokens to manage.', { code: 'no_user' });
  }
}

/** The token this account's credential is, from Cloudflare's verify endpoint; null for a Global API Key. */
async function credentialToken(ctx: AccountContext): Promise<{ owner: ApiTokenOwner; id: string } | null> {
  const owner: ApiTokenOwner | null = ctx.auth.authType === 'account_token' ? 'account' : ctx.auth.authType === 'user_token' ? 'user' : null;
  if (!owner) return null;
  try {
    const res = await cfFetch<{ id?: string }>(ctx.auth, tokensPath(ctx, owner, '/verify'), { priority: ctx.priority });
    const id = str(res.result?.id);
    return id ? { owner, id } : null;
  } catch {
    return null;
  }
}

export async function getContext(ctx: AccountContext): Promise<ApiTokenContext> {
  const row = ctx.auth.credentialId ? await getCredentialRow(ctx.auth.credentialId) : null;
  const token = await credentialToken(ctx);
  return {
    credential: { id: row?.id ?? '', name: row?.name ?? ctx.name, authType: ctx.auth.authType, tokenId: token?.id ?? null, tokenOwner: token?.owner ?? null },
    userTokens: ctx.auth.authType !== 'account_token',
  };
}

export async function listTokens(ctx: AccountContext, owner: ApiTokenOwner): Promise<ApiToken[]> {
  assertOwner(ctx, owner);
  const raws: unknown[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await call<unknown[]>(ctx, tokensPath(ctx, owner), { query: { page, per_page: PER_PAGE, direction: 'desc', include_expired: true } });
    const batch = Array.isArray(res.result) ? res.result : [];
    raws.push(...batch);
    const info = res.result_info;
    if (batch.length < PER_PAGE || (info?.total_pages !== undefined && page >= info.total_pages)) break;
  }
  const names = namesFor(raws.flatMap((raw) => resourceKeys((raw as Raw | null)?.policies)));
  return raws.map((raw) => serializeToken(raw, names)).filter((token): token is ApiToken => token !== null);
}

export async function listPermissionGroups(ctx: AccountContext, owner: ApiTokenOwner): Promise<ApiTokenPermissionGroup[]> {
  assertOwner(ctx, owner);
  const res = await call<unknown[]>(ctx, tokensPath(ctx, owner, '/permission_groups'));
  return (Array.isArray(res.result) ? res.result : [])
    .map(serializePermissionGroup)
    .filter((group): group is ApiTokenPermissionGroup => group !== null)
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function readToken(ctx: AccountContext, owner: ApiTokenOwner, tokenId: string): Promise<Raw> {
  assertOwner(ctx, owner);
  try {
    const res = await call<unknown>(ctx, tokenPath(ctx, owner, tokenId));
    if (res.result && typeof res.result === 'object') return res.result as Raw;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'API token not found');
    throw err;
  }
  throw new ApiError(404, 'API token not found');
}

export async function getToken(ctx: AccountContext, owner: ApiTokenOwner, tokenId: string): Promise<ApiToken> {
  const token = serializeToken(await readToken(ctx, owner, tokenId));
  if (!token) throw new ApiError(404, 'API token not found');
  return token;
}

// =======================================================================================
// Writes
// =======================================================================================

const ZONE_RESOURCES = new Set(['allZones', 'zones']);

/** What a policy's resources are, in Cloudflare's notation, for the account the page works on. */
function resourceMap(ctx: AccountContext, resources: ReturnType<typeof CreateApiTokenSchema.parse>['policies'][number]['resources'], userId: string | null) {
  const account = `${ACCOUNT}.${ctx.cfAccountId}`;
  switch (resources.kind) {
    case 'account': return { [account]: '*' };
    case 'allZones': return { [account]: { [ALL_ZONES]: '*' } };
    case 'zones': return Object.fromEntries(resources.zoneIds.map((id) => [`${ZONE}.${id.toLowerCase()}`, '*']));
    case 'user': return { [`${USER}.${userId}`]: '*' };
  }
}

/** "DNS Write, Zone Read on 2 zones (a.example, b.example)" — for audit summaries. */
function describePolicies(ctx: AccountContext, parsed: ReturnType<typeof CreateApiTokenSchema.parse>, groups: Map<string, ApiTokenPermissionGroup>) {
  const zones = namesFor(parsed.policies.flatMap((policy) => (policy.resources.kind === 'zones' ? policy.resources.zoneIds.map((id) => `${ZONE}.${id}`) : []))).zones;
  return parsed.policies.map((policy) => {
    const names = policy.permissionGroupIds.map((id) => groups.get(id)?.name ?? id).join(', ');
    const where = policy.resources.kind === 'account' ? `account ${ctx.name}`
      : policy.resources.kind === 'allZones' ? `all zones of ${ctx.name}`
        : policy.resources.kind === 'user' ? 'the user'
          : `zones ${policy.resources.zoneIds.map((id) => zones.get(id) ?? id).join(', ')}`;
    return `${policy.effect === 'deny' ? 'deny ' : ''}${names} on ${where}`;
  }).join('; ');
}

/** Checks permissions against Cloudflare's catalogue and resources against the account; 400 with field issues. */
function checkPolicies(ctx: AccountContext, owner: ApiTokenOwner, parsed: ReturnType<typeof CreateApiTokenSchema.parse>, groups: Map<string, ApiTokenPermissionGroup>) {
  const issues: FieldIssue[] = [];
  const issue = (path: string, message: string, key?: 'tokenScope') => issues.push({ path, code: 'custom', message, ...(key ? { params: { key } } : {}) });
  const accountZones = new Set(sqlite.query<{ id: string }, [string]>('SELECT DISTINCT cf_zone_id AS id FROM cf_zones WHERE cf_account_id = ?')
    .all(ctx.cfAccountId).map((row) => row.id.toLowerCase()));
  parsed.policies.forEach((policy, index) => {
    const at = `policies.${index}`;
    if (policy.resources.kind === 'user' && owner === 'account') issue(`${at}.resources`, 'Only user tokens can hold user permissions', 'tokenScope');
    if (policy.resources.kind === 'zones') {
      policy.resources.zoneIds.forEach((id, zone) => {
        if (!accountZones.has(id.toLowerCase())) issue(`${at}.resources.zoneIds.${zone}`, `Zone ${id} is not a zone of ${ctx.name}`);
      });
    }
    for (const id of policy.permissionGroupIds) {
      const group = groups.get(id);
      if (!group) issue(`${at}.permissionGroupIds`, `Cloudflare offers no permission group ${id} here`);
      else if (!group.selectable) issue(`${at}.permissionGroupIds`, `${group.name} cannot be granted by this credential`);
      else if (group.scope === 'other'
        || (group.scope === 'zone' ? !ZONE_RESOURCES.has(policy.resources.kind) : group.scope !== policy.resources.kind)) {
        issue(`${at}.permissionGroupIds`, `${group.name} does not apply to the chosen resources`, 'tokenScope');
      }
    }
  });
  if (issues.length) throw new ApiError(400, 'Invalid request', { issues });
}

async function userIdOf(ctx: AccountContext): Promise<string> {
  if (ctx.auth.userId) return ctx.auth.userId;
  const res = await call<{ id?: string }>(ctx, '/user');
  const id = str(res.result?.id);
  if (!id) throw new ApiError(502, 'Cloudflare did not say which user this credential belongs to');
  return id;
}

/** The new token with its value, shown to the user once. */
export async function createToken(ctx: AccountContext, actor: Actor, owner: ApiTokenOwner, input: CreateApiTokenInput): Promise<ApiTokenWithValue> {
  assertOwner(ctx, owner);
  const parsed = CreateApiTokenSchema.parse(input);
  const groups = new Map((await listPermissionGroups(ctx, owner)).map((group) => [group.id, group]));
  checkPolicies(ctx, owner, parsed, groups);
  const userId = parsed.policies.some((policy) => policy.resources.kind === 'user') ? await userIdOf(ctx) : null;
  const condition = parsed.ipIn.length || parsed.ipNotIn.length
    ? { request_ip: { ...(parsed.ipIn.length ? { in: parsed.ipIn } : {}), ...(parsed.ipNotIn.length ? { not_in: parsed.ipNotIn } : {}) } }
    : undefined;
  const body = {
    name: parsed.name,
    policies: parsed.policies.map((policy) => ({
      effect: policy.effect,
      permission_groups: policy.permissionGroupIds.map((id) => ({ id })),
      resources: resourceMap(ctx, policy.resources, userId),
    })),
    ...(parsed.notBefore ? { not_before: parsed.notBefore } : {}),
    ...(parsed.expiresOn ? { expires_on: parsed.expiresOn } : {}),
    ...(condition ? { condition } : {}),
  };
  const extras = [
    parsed.notBefore && `from ${parsed.notBefore}`,
    parsed.expiresOn && `until ${parsed.expiresOn}`,
    condition && `client IP filter (${parsed.ipIn.length} allowed, ${parsed.ipNotIn.length} blocked)`,
  ].filter(Boolean).join(', ');
  return auditedWrite(
    {
      actor, action: 'api_token.create', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Created ${ownerLabel(owner)} '${parsed.name}': ${describePolicies(ctx, parsed, groups)}${extras ? `; ${extras}` : ''}`,
    },
    async () => {
      const res = await call<unknown>(ctx, tokensPath(ctx, owner), { method: 'POST', body });
      const token = serializeToken(res.result);
      const value = res.result && typeof res.result === 'object' ? str((res.result as Raw).value) : null;
      if (!token || !value) throw new ApiError(502, 'Cloudflare did not return the new token');
      return { token, value };
    }
  );
}

/** Cloudflare's PUT replaces the token: everything is sent back as read, with the new status. */
function putBody(raw: Raw, status: 'active' | 'disabled') {
  return {
    name: raw.name,
    policies: (Array.isArray(raw.policies) ? raw.policies : []).map((policy: Raw) => ({
      ...(policy.id ? { id: policy.id } : {}),
      effect: policy.effect,
      permission_groups: (Array.isArray(policy.permission_groups) ? policy.permission_groups : []).map((group: Raw) => ({ id: group.id })),
      resources: policy.resources,
    })),
    ...(raw.not_before ? { not_before: raw.not_before } : {}),
    ...(raw.expires_on ? { expires_on: raw.expires_on } : {}),
    ...(raw.condition ? { condition: raw.condition } : {}),
    status,
  };
}

/** Switches a token off or back on. The token FlareHub uses for this account cannot be switched off here. */
export async function setTokenStatus(ctx: AccountContext, actor: Actor, owner: ApiTokenOwner, tokenId: string, status: 'active' | 'disabled'): Promise<ApiToken> {
  const raw = await readToken(ctx, owner, tokenId);
  const name = str(raw.name) ?? tokenId;
  if (status === 'disabled') {
    const own = await credentialToken(ctx);
    if (own?.owner === owner && own.id === tokenId) {
      throw new ApiError(409, `FlareHub reaches ${ctx.name} with ${name}: disabling it would cut FlareHub off, and FlareHub could not enable it again.`, { code: 'token_in_use' });
    }
  }
  if (raw.status === 'expired' && status === 'active') throw new ApiError(409, `${name} has expired; an expired token cannot be enabled again`, { code: 'token_expired' });
  return auditedWrite(
    { actor, action: 'api_token.status', targetScope: scope(ctx), secret: ctx.auth.secret, summary: `${status === 'active' ? 'Enabled' : 'Disabled'} ${ownerLabel(owner)} '${name}'` },
    async () => {
      const res = await call<unknown>(ctx, tokenPath(ctx, owner, tokenId), { method: 'PUT', body: putBody(raw, status) });
      return serializeToken(res.result) ?? { ...(serializeToken(raw) as ApiToken), status };
    }
  );
}

/**
 * A new value for the token; the old one stops working at once. When it is the token FlareHub uses for this
 * account, the answer names that credential, which needs the new value.
 */
export async function rollToken(ctx: AccountContext, actor: Actor, owner: ApiTokenOwner, tokenId: string): Promise<ApiTokenWithValue> {
  const raw = await readToken(ctx, owner, tokenId);
  const name = str(raw.name) ?? tokenId;
  const own = await credentialToken(ctx);
  const inUse = own?.owner === owner && own.id === tokenId && ctx.auth.credentialId;
  const credential = inUse ? await getCredentialRow(ctx.auth.credentialId!) : null;
  return auditedWrite(
    {
      actor, action: 'api_token.roll', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Rolled the value of ${ownerLabel(owner)} '${name}'${credential ? ` (used by FlareHub credential '${credential.name}')` : ''}`,
    },
    async () => {
      const res = await call<unknown>(ctx, tokenPath(ctx, owner, tokenId, '/value'), { method: 'PUT', body: {} });
      const value = str(res.result);
      if (!value) throw new ApiError(502, 'Cloudflare did not return the new value');
      const token = serializeToken(raw) as ApiToken;
      return { token: { ...token, hint: `…${value.slice(-4)}`, modifiedOn: new Date().toISOString() }, value, credential: credential ? { id: credential.id, name: credential.name } : null };
    }
  );
}

/** Deletes a token; the one FlareHub uses for this account only when `confirm` is its name. */
export async function deleteToken(ctx: AccountContext, actor: Actor, owner: ApiTokenOwner, tokenId: string, confirm?: string): Promise<void> {
  const raw = await readToken(ctx, owner, tokenId);
  const name = str(raw.name) ?? tokenId;
  const own = await credentialToken(ctx);
  const inUse = own?.owner === owner && own.id === tokenId;
  if (inUse && confirm !== name) {
    throw new ApiError(409, `FlareHub reaches ${ctx.name} with ${name}: deleting it cuts FlareHub off from this account. Type the token's name to delete it anyway.`, { code: 'token_in_use' });
  }
  await auditedWrite(
    { actor, action: 'api_token.delete', targetScope: scope(ctx), secret: ctx.auth.secret, summary: `Deleted ${ownerLabel(owner)} '${name}'${inUse ? ', the token FlareHub used for this account' : ''}` },
    () => call(ctx, tokenPath(ctx, owner, tokenId), { method: 'DELETE' })
  );
}
