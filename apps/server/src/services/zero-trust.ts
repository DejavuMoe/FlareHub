import type {
  DeviceBatchFailure, DeviceRevokeResult, DeviceUnrevokeResult,
  DeviceEnrollment, DeviceListQuery, DevicePage, DeviceProfile, DeviceSort, EnrollmentPolicy, EnrollmentRule, UpdateDeviceProfileInput,
  WarpDevice, WarpRegistration, ZeroTrustOrganization,
} from '@flarehub/shared';
import { DeviceListQuerySchema, UpdateDeviceProfileSchema } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, seg, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Zero Trust devices of an account: the WARP clients enrolled in its Zero Trust organization
 * (`/devices/physical-devices`, `/devices/registrations`), who may enroll one (the Access application of type
 * `warp`, read only here) and the default device settings profile (`/devices/policy`). Accounts without a Zero
 * Trust organization are refused by Cloudflare; `getOrganization` tells the page so before it asks for devices.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const num = (value: unknown, fallback = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {});
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const devicesPath = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/devices${suffix}`);

// ---------------------------------------------------------------------------------------
// Organization (the entitlement)
// ---------------------------------------------------------------------------------------

/** `team.cloudflareaccess.com` → `team`. */
function teamName(authDomain: string): string {
  return authDomain.replace(/\.cloudflareaccess\.com$/i, '');
}

/** Whether Zero Trust is set up on the account; a missing organization is an answer, not an error. */
export async function getOrganization(ctx: AccountContext): Promise<ZeroTrustOrganization> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, accountPath(ctx, '/access/organizations'), { priority: ctx.priority });
    const org = obj(res.result);
    const authDomain = str(org.auth_domain);
    if (authDomain) return { available: true, name: str(org.name) ?? teamName(authDomain), authDomain, teamName: teamName(authDomain) };
    return { available: false, reason: 'not_set_up', message: 'Zero Trust has not been set up on this account.' };
  } catch (err) {
    if (!(err instanceof CloudflareApiError)) throw err;
    if (err.status === 404) return { available: false, reason: 'not_set_up', message: 'Zero Trust has not been set up on this account.' };
    if (err.status === 403) return { available: false, reason: 'no_permission', message: err.message };
    throw err;
  }
}

// ---------------------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------------------

export function serializeDevice(raw: unknown): WarpDevice | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  const user = obj(r.last_seen_user);
  const active = num(r.active_registrations);
  return {
    id,
    name: str(r.name) ?? id,
    deviceType: str(r.device_type),
    osVersion: str(r.os_version),
    osVersionExtra: str(r.os_version_extra),
    clientVersion: str(r.client_version),
    userEmail: str(user.email),
    userName: str(user.name),
    lastSeenAt: str(r.last_seen_at),
    createdAt: str(r.created_at),
    updatedAt: str(r.updated_at),
    activeRegistrations: active,
    revoked: active === 0 && !str(r.deleted_at),
    model: str(r.model),
    manufacturer: str(r.manufacturer),
    serialNumber: str(r.serial_number),
    macAddress: str(r.mac_address),
    publicIp: str(r.public_ip),
    multiuser: r.multiuser === true,
    profileName: str(obj(obj(r.last_seen_registration).policy).name),
  };
}

export function serializeRegistration(raw: unknown): WarpRegistration | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  const user = obj(r.user);
  const policy = obj(r.policy);
  return {
    id,
    userEmail: str(user.email),
    userName: str(user.name),
    registrationType: str(r.registration_type),
    tunnelType: str(r.tunnel_type),
    virtualIpv4: str(r.virtual_ipv4),
    virtualIpv6: str(r.virtual_ipv6),
    profileName: str(policy.name),
    profileIsDefault: policy.default === true,
    clientVersion: str(obj(r.device).client_version),
    createdAt: str(r.created_at),
    lastSeenAt: str(r.last_seen_at),
    revokedAt: str(r.revoked_at),
  };
}

const SORT_FIELDS: Record<DeviceSort, string> = {
  name: 'name', lastSeen: 'last_seen_at', created: 'created_at', clientVersion: 'client_version', email: 'last_seen_user.email',
};
const ACTIVE_FILTER = { all: 'include', active: 'only', revoked: 'exclude' } as const;

/** One page of devices; Cloudflare pages them with an opaque cursor. */
export async function listDevices(ctx: AccountContext, query: DeviceListQuery): Promise<DevicePage> {
  const q = DeviceListQuerySchema.parse(query);
  const res = await cfFetch<unknown[]>(ctx.auth, devicesPath(ctx, '/physical-devices'), {
    priority: ctx.priority,
    query: {
      per_page: q.perPage, cursor: q.cursor, search: q.search || undefined, sort_by: SORT_FIELDS[q.sort], sort_order: q.order,
      active_registrations: ACTIVE_FILTER[q.status], include: 'last_seen_registration.policy',
    },
  });
  const items = Array.isArray(res.result) ? res.result : [];
  const info = (res.result_info ?? {}) as { cursor?: unknown; total_count?: unknown };
  const devices = items.map(serializeDevice).filter((device): device is WarpDevice => device !== null);
  // Cloudflare hands out a cursor on the last page too; an empty or short page ends the list.
  const cursor = devices.length >= q.perPage ? str(info.cursor) : null;
  return { devices, cursor, totalCount: typeof info.total_count === 'number' ? info.total_count : null };
}

async function readDevice(ctx: AccountContext, deviceId: string): Promise<WarpDevice> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, devicesPath(ctx, `/physical-devices/${seg('deviceId', deviceId)}`), {
      priority: ctx.priority, query: { include: 'last_seen_registration.policy' },
    });
    const device = serializeDevice(res.result);
    if (device) return device;
  } catch (err) {
    if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
  }
  throw new ApiError(404, 'Device not found');
}

async function listRegistrations(ctx: AccountContext, deviceId: string, status: 'all' | 'revoked' | 'active') {
  const res = await cfFetch<unknown[]>(ctx.auth, devicesPath(ctx, '/registrations'), {
    priority: ctx.priority, query: { 'device.id': deviceId, status, include: 'policy', per_page: 100 },
  });
  return (Array.isArray(res.result) ? res.result : []).map(serializeRegistration).filter((item): item is WarpRegistration => item !== null);
}

/** A device with every registration it has had, revoked ones included. */
export async function getDevice(ctx: AccountContext, deviceId: string) {
  const device = await readDevice(ctx, deviceId);
  const registrations = await listRegistrations(ctx, device.id, 'all');
  return { device, registrations };
}

interface BatchResult {
  done: string[];
  failed: DeviceBatchFailure[];
}

/** Runs `act` on every device, one audited write each; fails as a whole only when not one of them went through. */
async function eachDevice(ctx: AccountContext, deviceIds: string[], act: (device: WarpDevice) => Promise<boolean>): Promise<BatchResult> {
  const result: BatchResult = { done: [], failed: [] };
  let first: unknown = null;
  for (const id of deviceIds) {
    let name: string | null = null;
    try {
      const device = await readDevice(ctx, id);
      name = device.name;
      if (await act(device)) result.done.push(device.id);
    } catch (err) {
      first ??= err;
      result.failed.push({
        id, name, error: err instanceof Error ? err.message : 'Failed',
        ...(err instanceof CloudflareApiError ? { cfErrors: err.errors } : {}),
      });
    }
  }
  if (!result.done.length && first) throw first;
  return result;
}

const owner = (device: WarpDevice) => (device.userEmail ? ` (${device.userEmail})` : '');

/**
 * Revokes every registration of each device: WARP on it disconnects and cannot connect again until it is
 * unrevoked or re-enrolled. Devices already revoked are left alone.
 */
export async function revokeDevices(ctx: AccountContext, actor: Actor, deviceIds: string[]): Promise<DeviceRevokeResult> {
  const result = await eachDevice(ctx, deviceIds, async (device) => {
    if (device.revoked) return true;
    await auditedWrite(
      { actor, action: 'zero_trust.device.revoke', targetScope: scope(ctx), summary: `Revoked WARP device ${device.name}${owner(device)}`, secret: ctx.auth.secret },
      () => cfFetch(ctx.auth, devicesPath(ctx, `/physical-devices/${seg('deviceId', device.id)}/revoke`), { priority: ctx.priority, method: 'POST' })
    );
    return true;
  });
  return { revoked: result.done, failed: result.failed };
}

/** Restores the revoked registrations of each device, so it connects again without re-enrolling. */
export async function unrevokeDevices(ctx: AccountContext, actor: Actor, deviceIds: string[]): Promise<DeviceUnrevokeResult> {
  const result = await eachDevice(ctx, deviceIds, async (device) => {
    const revoked = (await listRegistrations(ctx, device.id, 'revoked')).map((registration) => registration.id);
    if (!revoked.length) return true;
    const ids = new URLSearchParams(revoked.map((id) => ['id', id]));
    await auditedWrite(
      {
        actor, action: 'zero_trust.device.unrevoke', targetScope: scope(ctx), secret: ctx.auth.secret,
        summary: `Unrevoked WARP device ${device.name}${owner(device)}: ${revoked.length} registration${revoked.length === 1 ? '' : 's'}`,
      },
      // The registration IDs go in the query string, the key repeated once per ID.
      () => cfFetch(ctx.auth, `${devicesPath(ctx, '/registrations/unrevoke')}?${ids}`, { priority: ctx.priority, method: 'POST' })
    );
    return true;
  });
  return { unrevoked: result.done, failed: result.failed };
}

// ---------------------------------------------------------------------------------------
// Enrollment permissions (read only)
// ---------------------------------------------------------------------------------------

/** The field of each Access rule kind that names what it matches. */
const RULE_VALUE_FIELDS = ['email', 'domain', 'ip', 'country_code', 'name', 'common_name', 'email_domain', 'attribute_value', 'claim_value', 'id', 'token_id', 'integration_uid', 'tag'];

export function serializeRule(raw: unknown): EnrollmentRule | null {
  const r = obj(raw);
  const kind = Object.keys(r)[0];
  if (!kind) return null;
  const inner = obj(r[kind]);
  const field = RULE_VALUE_FIELDS.find((key) => typeof inner[key] === 'string' && inner[key]);
  return { kind, value: field ? inner[field] as string : null };
}

const rules = (value: unknown) => (Array.isArray(value) ? value : []).map(serializeRule).filter((rule): rule is EnrollmentRule => rule !== null);

export function serializePolicy(raw: unknown): EnrollmentPolicy | null {
  const r = obj(raw);
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    name: str(r.name) ?? id,
    decision: str(r.decision) ?? 'allow',
    precedence: typeof r.precedence === 'number' ? r.precedence : null,
    include: rules(r.include),
    require: rules(r.require),
    exclude: rules(r.exclude),
  };
}

const APPS_PER_PAGE = 100;

/** The Access application of type `warp` and its policies, in the order Access evaluates them. */
export async function getEnrollment(ctx: AccountContext): Promise<DeviceEnrollment> {
  let app: Raw | null = null;
  for (let page = 1; page <= 10 && !app; page++) {
    const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, '/access/apps'), { priority: ctx.priority, query: { page, per_page: APPS_PER_PAGE } });
    const items = Array.isArray(res.result) ? res.result : [];
    app = (items.map(obj).find((item) => item.type === 'warp')) ?? null;
    if (items.length < APPS_PER_PAGE) break;
  }
  const appId = app ? str(app.id) : null;
  if (!app || !appId) return { appId: null, sessionDuration: null, policies: [] };
  const res = await cfFetch<unknown[]>(ctx.auth, accountPath(ctx, `/access/apps/${seg('appId', appId)}/policies`), { priority: ctx.priority });
  const policies = (Array.isArray(res.result) ? res.result : []).map(serializePolicy).filter((policy): policy is EnrollmentPolicy => policy !== null)
    .sort((a, b) => (a.precedence ?? Number.MAX_SAFE_INTEGER) - (b.precedence ?? Number.MAX_SAFE_INTEGER));
  return { appId, sessionDuration: str(app.session_duration), policies };
}

// ---------------------------------------------------------------------------------------
// Default device settings profile
// ---------------------------------------------------------------------------------------

export function serializeProfile(raw: unknown): DeviceProfile {
  const r = obj(raw);
  const include = Array.isArray(r.include) ? r.include : [];
  const exclude = Array.isArray(r.exclude) ? r.exclude : [];
  return {
    switchLocked: r.switch_locked === true,
    allowedToLeave: r.allowed_to_leave !== false,
    allowModeSwitch: r.allow_mode_switch === true,
    allowUpdates: r.allow_updates === true,
    autoConnect: num(r.auto_connect),
    captivePortal: num(r.captive_portal, 180),
    serviceMode: str(obj(r.service_mode_v2).mode),
    tunnelProtocol: str(r.tunnel_protocol),
    // Cloudflare keeps one of the two lists: an include list means only those routes go through WARP.
    splitTunnelMode: include.length ? 'include' : 'exclude',
    splitTunnelCount: include.length || exclude.length,
    fallbackDomainCount: Array.isArray(r.fallback_domains) ? r.fallback_domains.length : 0,
    supportUrl: str(r.support_url),
  };
}

export async function getDeviceProfile(ctx: AccountContext): Promise<DeviceProfile> {
  const res = await cfFetch<unknown>(ctx.auth, devicesPath(ctx, '/policy'), { priority: ctx.priority });
  return serializeProfile(res.result);
}

const TOGGLE_FIELDS = {
  switchLocked: 'switch_locked', allowedToLeave: 'allowed_to_leave', allowModeSwitch: 'allow_mode_switch', allowUpdates: 'allow_updates',
} as const;

/** Changes toggles of the default profile; PATCH leaves every other setting as it is. */
export async function updateDeviceProfile(ctx: AccountContext, actor: Actor, input: UpdateDeviceProfileInput): Promise<DeviceProfile> {
  const parsed = UpdateDeviceProfileSchema.parse(input);
  const body: Record<string, boolean> = {};
  const changes: string[] = [];
  for (const [key, field] of Object.entries(TOGGLE_FIELDS) as Array<[keyof typeof TOGGLE_FIELDS, string]>) {
    const value = parsed[key];
    if (value === undefined) continue;
    body[field] = value;
    changes.push(`${field} ${value ? 'on' : 'off'}`);
  }
  return auditedWrite(
    { actor, action: 'zero_trust.device_profile.update', targetScope: scope(ctx), summary: `Default device profile: ${changes.join(', ')}`, secret: ctx.auth.secret },
    async () => serializeProfile((await cfFetch<unknown>(ctx.auth, devicesPath(ctx, '/policy'), { priority: ctx.priority, method: 'PATCH', body })).result)
  );
}
