import { z } from 'zod';
import { checked, formatted, isIpOrCidr, keyed } from './validation';
import type { CfAuthType } from './index';

/**
 * Cloudflare API tokens (`/accounts/{account_id}/tokens`, `/user/tokens`): who may call the Cloudflare API with
 * what. Account tokens belong to the account and keep working when members leave; user tokens belong to the
 * Cloudflare user behind a credential and can reach every account that user can.
 */

export const API_TOKEN_OWNERS = ['account', 'user'] as const;
export type ApiTokenOwner = (typeof API_TOKEN_OWNERS)[number];

export const API_TOKEN_STATUSES = ['active', 'disabled', 'expired'] as const;
export type ApiTokenStatus = (typeof API_TOKEN_STATUSES)[number];

/** What a permission group applies to: the account itself, its zones, the user, or something else (R2 buckets). */
export const PERMISSION_SCOPES = ['account', 'zone', 'user', 'other'] as const;
export type PermissionScope = (typeof PERMISSION_SCOPES)[number];

/** Cloudflare's resource prefixes for the scopes above. */
export const PERMISSION_SCOPE_KEYS: Record<Exclude<PermissionScope, 'other'>, string> = {
  account: 'com.cloudflare.api.account',
  zone: 'com.cloudflare.api.account.zone',
  user: 'com.cloudflare.api.user',
};

export const API_TOKEN_NAME_MAX = 120;
export const API_TOKEN_MAX_POLICIES = 20;
export const API_TOKEN_MAX_ZONES = 100;
export const API_TOKEN_MAX_IP_RANGES = 50;

/** An address or a network; a bare address is sent as a /32 or /128 network. */
const IpRange = z.string().trim().max(64).pipe(checked('ipOrCidr', isIpOrCidr))
  .transform((value) => (value.includes('/') ? value : `${value}/${value.includes(':') ? 128 : 32}`));

const IpRanges = z.array(IpRange).max(API_TOKEN_MAX_IP_RANGES).default([]).transform((ranges) => [...new Set(ranges)]);

/** Where a policy applies, always within the account the page works on (or its user). */
const ResourceInput = z.discriminatedUnion('kind', [
  /** The account itself (account-scoped permissions). */
  z.object({ kind: z.literal('account') }).strict(),
  /** Every zone of the account, including zones added later. */
  z.object({ kind: z.literal('allZones') }).strict(),
  /** Chosen zones of the account. */
  z.object({ kind: z.literal('zones'), zoneIds: z.array(formatted('cfId')).min(1).max(API_TOKEN_MAX_ZONES) }).strict(),
  /** The Cloudflare user (user tokens only). */
  z.object({ kind: z.literal('user') }).strict(),
]);
export type ApiTokenResourceInput = z.input<typeof ResourceInput>;

const PolicyInput = z.object({
  effect: z.enum(['allow', 'deny']).default('allow'),
  permissionGroupIds: z.array(z.string().trim().min(1).max(64)).min(1).max(200).transform((ids) => [...new Set(ids)]),
  resources: ResourceInput,
}).strict();
export type ApiTokenPolicyInput = z.input<typeof PolicyInput>;

const Moment = z.iso.datetime({ offset: true }).nullable().optional();

export const CreateApiTokenSchema = z.object({
  name: z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(API_TOKEN_NAME_MAX),
  policies: z.array(PolicyInput).min(1, { message: 'Choose at least one permission', ...keyed('tokenPermissions') }).max(API_TOKEN_MAX_POLICIES),
  /** The token works from this moment on (UTC). */
  notBefore: Moment,
  /** The token stops working at this moment (UTC). */
  expiresOn: Moment,
  /** Client IP filter: only these networks may use the token. */
  ipIn: IpRanges,
  /** Client IP filter: these networks may never use the token. */
  ipNotIn: IpRanges,
}).strict().superRefine((value, ctx) => {
  if (!value.expiresOn) return;
  const expires = Date.parse(value.expiresOn);
  if (expires <= Date.now()) {
    ctx.addIssue({ code: 'custom', path: ['expiresOn'], message: 'The expiry must be in the future', ...keyed('tokenExpiry') });
  } else if (value.notBefore && expires <= Date.parse(value.notBefore)) {
    ctx.addIssue({ code: 'custom', path: ['expiresOn'], message: 'The expiry must be after the start', ...keyed('tokenExpiry') });
  }
});
export type CreateApiTokenInput = z.input<typeof CreateApiTokenSchema>;

/** Expired tokens cannot be switched back on; only Cloudflare sets `expired`. */
export const UpdateApiTokenStatusSchema = z.object({ status: z.enum(['active', 'disabled']) }).strict();

export const DeleteApiTokenQuerySchema = z.object({
  /** The token's name, typed by the user: required to delete the token FlareHub itself uses for the account. */
  confirm: z.string().max(API_TOKEN_NAME_MAX).optional(),
});

export interface ApiTokenPermissionGroup {
  id: string;
  name: string;
  scope: PermissionScope;
  /** Cloudflare's product category (`dns_and_zones`, `developer_platform` …), when it says. */
  category: string | null;
  /** False when the caller may not grant it (Cloudflare's `is_selectable`). */
  selectable: boolean;
}

export type ApiTokenResource =
  | { kind: 'account'; id: string; name: string | null }
  /** Every zone of one account. */
  | { kind: 'accountZones'; accountId: string; name: string | null }
  | { kind: 'zone'; id: string; name: string | null }
  | { kind: 'allAccounts' }
  /** Every zone of every account the user can reach. */
  | { kind: 'allZones' }
  | { kind: 'user'; id: string }
  /** A resource FlareHub does not model (R2 buckets …), as Cloudflare names it. */
  | { kind: 'other'; key: string };

export interface ApiTokenPolicy {
  id: string | null;
  effect: 'allow' | 'deny';
  permissionGroups: Array<{ id: string; name: string }>;
  resources: ApiTokenResource[];
}

/** A token as lists show it: never its value. */
export interface ApiToken {
  id: string;
  name: string;
  status: ApiTokenStatus;
  issuedOn: string | null;
  modifiedOn: string | null;
  lastUsedOn: string | null;
  notBefore: string | null;
  expiresOn: string | null;
  policies: ApiTokenPolicy[];
  ipIn: string[];
  ipNotIn: string[];
  /** `cfat…a1b2`: Cloudflare's prefix and last four characters, for tokens created or rolled recently. */
  hint: string | null;
}

/** The credential FlareHub reaches the account with, and which token it is (none for a Global API Key). */
export interface ApiTokenContext {
  credential: {
    id: string;
    name: string;
    authType: CfAuthType;
    tokenId: string | null;
    tokenOwner: ApiTokenOwner | null;
  };
  /** Whether that credential has a user behind it (account tokens do not, so they cannot reach user tokens). */
  userTokens: boolean;
}

/** A token value, shown once after it was created or rolled. */
export interface ApiTokenWithValue {
  token: ApiToken;
  value: string;
  /** The FlareHub credential that used the token before a roll: it needs the new value. */
  credential?: { id: string; name: string } | null;
}
