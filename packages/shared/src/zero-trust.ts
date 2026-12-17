import { z } from 'zod';
import { keyed } from './validation';

/**
 * Zero Trust networking basics of an account: the virtual networks private routes live in
 * (`/accounts/{account_id}/teamnet/virtual_networks`), the WARP devices enrolled in the Zero Trust organization
 * (`/devices/physical-devices`, `/devices/registrations`), who may enroll them (the Access application of type
 * `warp`) and the default device settings profile (`/devices/policy`).
 */

/** No control characters: names end up in audit summaries. */
const PRINTABLE = /^[^\u0000-\u001f\u007f]*$/;

// ---------------------------------------------------------------------------------------
// Virtual networks
// ---------------------------------------------------------------------------------------

/** Cloudflare's limits on a virtual network's name and comment. */
export const VNET_NAME_MAX = 256;
export const VNET_COMMENT_MAX = 256;

const VnetName = z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(VNET_NAME_MAX)
  .regex(PRINTABLE, { message: 'No control characters' });
const VnetComment = z.string().trim().max(VNET_COMMENT_MAX).regex(PRINTABLE, { message: 'No control characters' });

export const CreateVirtualNetworkSchema = z.object({
  name: VnetName,
  comment: VnetComment.default(''),
  /** Makes it the account's default network; the previous default stops being one. */
  isDefault: z.boolean().default(false),
}).strict();
export type CreateVirtualNetworkInput = z.input<typeof CreateVirtualNetworkSchema>;

/**
 * A network stops being the default only when another one becomes it, so `isDefault` can only be set to true.
 */
export const UpdateVirtualNetworkSchema = z.object({
  name: VnetName.optional(),
  comment: VnetComment.optional(),
  isDefault: z.literal(true).optional(),
}).strict().refine((value) => Object.values(value).some((field) => field !== undefined), { message: 'Nothing to update', ...keyed('nothingToUpdate') });
export type UpdateVirtualNetworkInput = z.input<typeof UpdateVirtualNetworkSchema>;

// ---------------------------------------------------------------------------------------
// Zero Trust organization
// ---------------------------------------------------------------------------------------

/**
 * Whether the account has a Zero Trust organization, which devices and their enrollment need. `not_set_up`: Zero
 * Trust was never started on the account; `no_permission`: the credential may not read it.
 */
export type ZeroTrustOrganization =
  | { available: true; name: string; authDomain: string; teamName: string }
  | { available: false; reason: 'not_set_up' | 'no_permission'; message: string };

// ---------------------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------------------

/** Which devices a list shows: Cloudflare's `active_registrations` filter (include, only, exclude). */
export const DEVICE_STATUS_FILTERS = ['all', 'active', 'revoked'] as const;
export type DeviceStatusFilter = (typeof DEVICE_STATUS_FILTERS)[number];

export const DEVICE_SORTS = ['name', 'lastSeen', 'created', 'clientVersion', 'email'] as const;
export type DeviceSort = (typeof DEVICE_SORTS)[number];

export const DEVICE_PAGE_SIZE = 25;

export const DeviceListQuerySchema = z.object({
  /** Matched by Cloudflare against the device's name, user, model, serial number … */
  search: z.string().trim().max(100).optional(),
  cursor: z.string().trim().max(512).optional(),
  status: z.enum(DEVICE_STATUS_FILTERS).default('all'),
  sort: z.enum(DEVICE_SORTS).default('lastSeen'),
  order: z.enum(['asc', 'desc']).default('desc'),
  perPage: z.coerce.number().int().min(1).max(100).default(DEVICE_PAGE_SIZE),
}).strict();
/** A query as callers write it (the query string carries `perPage` as text, which the schema coerces). */
export type DeviceListQuery = Omit<z.input<typeof DeviceListQuerySchema>, 'perPage'> & { perPage?: number };

/** How many devices one revoke or unrevoke may name. */
export const DEVICE_BATCH_MAX = 50;

const DeviceId = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9-]+$/, { message: 'Not a device ID' });

export const DeviceIdsSchema = z.object({
  deviceIds: z.array(DeviceId).min(1, { message: 'Choose at least one device' }).max(DEVICE_BATCH_MAX)
    .transform((ids) => [...new Set(ids)]),
}).strict();
export type DeviceIdsInput = z.input<typeof DeviceIdsSchema>;

/** A device a revoke / unrevoke batch did not go through for (the rest are listed by ID). */
export interface DeviceBatchFailure {
  id: string;
  name: string | null;
  error: string;
  /** Cloudflare's own errors, when Cloudflare refused it. */
  cfErrors?: Array<{ code: number | string; message: string }>;
}

export interface DeviceRevokeResult {
  revoked: string[];
  failed: DeviceBatchFailure[];
}

export interface DeviceUnrevokeResult {
  unrevoked: string[];
  failed: DeviceBatchFailure[];
}

/** A WARP device. `revoked`: it has no active registration left, so it cannot connect. */
export interface WarpDevice {
  id: string;
  name: string;
  /** The operating system: windows, mac, linux, android, ios, chromeos … */
  deviceType: string | null;
  osVersion: string | null;
  osVersionExtra: string | null;
  clientVersion: string | null;
  userEmail: string | null;
  userName: string | null;
  lastSeenAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  activeRegistrations: number;
  revoked: boolean;
  model: string | null;
  manufacturer: string | null;
  serialNumber: string | null;
  macAddress: string | null;
  /** Deprecated by Cloudflare in favour of DEX, still reported. */
  publicIp: string | null;
  /** Several people sign in on it, each with a registration of their own. */
  multiuser: boolean;
  /** The device settings profile its last registration got. */
  profileName: string | null;
}

/** One user's WARP configuration on a device. */
export interface WarpRegistration {
  id: string;
  userEmail: string | null;
  userName: string | null;
  registrationType: string | null;
  tunnelType: string | null;
  virtualIpv4: string | null;
  virtualIpv6: string | null;
  profileName: string | null;
  profileIsDefault: boolean;
  clientVersion: string | null;
  createdAt: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
}

export interface DevicePage {
  devices: WarpDevice[];
  /** Pass back for the next page; null on the last one. */
  cursor: string | null;
  totalCount: number | null;
}

// ---------------------------------------------------------------------------------------
// Enrollment and the default device profile
// ---------------------------------------------------------------------------------------

/** One condition of an enrollment policy: `kind` is Cloudflare's rule name (email, email_domain, everyone …). */
export interface EnrollmentRule {
  kind: string;
  value: string | null;
}

export interface EnrollmentPolicy {
  id: string;
  name: string;
  /** allow, deny, bypass, non_identity. */
  decision: string;
  precedence: number | null;
  include: EnrollmentRule[];
  require: EnrollmentRule[];
  exclude: EnrollmentRule[];
}

/**
 * Who may enroll a device: the Access application of type `warp` and its policies. `appId` null: enrollment
 * permissions were never set up, so nobody can enroll.
 */
export interface DeviceEnrollment {
  appId: string | null;
  sessionDuration: string | null;
  policies: EnrollmentPolicy[];
}

/** The toggles of the default device settings profile FlareHub changes. */
export const DEVICE_PROFILE_TOGGLES = ['switchLocked', 'allowedToLeave', 'allowModeSwitch', 'allowUpdates'] as const;
export type DeviceProfileToggle = (typeof DEVICE_PROFILE_TOGGLES)[number];

export interface DeviceProfile {
  switchLocked: boolean;
  allowedToLeave: boolean;
  allowModeSwitch: boolean;
  allowUpdates: boolean;
  /** Seconds before WARP reconnects after the user turned it off; 0: never. */
  autoConnect: number;
  /** Seconds WARP waits for a captive portal login. */
  captivePortal: number;
  serviceMode: string | null;
  tunnelProtocol: string | null;
  /** Split tunnels: `exclude` sends everything but the listed routes through WARP, `include` only them. */
  splitTunnelMode: 'exclude' | 'include';
  splitTunnelCount: number;
  fallbackDomainCount: number;
  supportUrl: string | null;
}

export const UpdateDeviceProfileSchema = z.object({
  switchLocked: z.boolean().optional(),
  allowedToLeave: z.boolean().optional(),
  allowModeSwitch: z.boolean().optional(),
  allowUpdates: z.boolean().optional(),
}).strict().refine((value) => Object.values(value).some((field) => field !== undefined), { message: 'Nothing to update', ...keyed('nothingToUpdate') });
export type UpdateDeviceProfileInput = z.input<typeof UpdateDeviceProfileSchema>;
