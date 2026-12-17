import { z } from 'zod';
import { formatted, keyed } from './validation';

/**
 * The people on a Cloudflare account (`/accounts/{account_id}/members`), not FlareHub's own users. A member's
 * access is either a list of legacy account roles or a list of policies: each policy allows (or denies) some
 * permission groups on resource groups, which is how access is limited to a few zones.
 */

export const MEMBER_STATUSES = ['accepted', 'pending'] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

export const MEMBER_POLICY_ACCESS = ['allow', 'deny'] as const;
export type MemberPolicyAccess = (typeof MEMBER_POLICY_ACCESS)[number];

/** How a member's access is expressed: legacy roles, or policies. Cloudflare takes one or the other. */
export const MEMBER_ACCESS_KINDS = ['roles', 'policies'] as const;
export type MemberAccessKind = (typeof MEMBER_ACCESS_KINDS)[number];

/** Cloudflare's limit on a member's email address. */
export const MEMBER_EMAIL_MAX = 90;
/** Upper bounds that keep one request reasonable; Cloudflare has far fewer roles and permission groups. */
export const MEMBER_MAX_ROLES = 20;
export const MEMBER_MAX_POLICIES = 10;
export const MEMBER_MAX_PERMISSION_GROUPS = 30;
export const MEMBER_MAX_ZONES = 100;

const CfId = formatted('cfId');

/** Where a policy applies: the whole account, or the zones it names. */
export const MEMBER_POLICY_SCOPES = ['account', 'zones'] as const;
export type MemberPolicyScope = (typeof MEMBER_POLICY_SCOPES)[number];

/**
 * One policy as FlareHub writes it: permission groups on the whole account, or on chosen zones. The server turns
 * the zones into a resource group (reusing one that covers exactly those zones). The scope is explicit, so a form
 * that meant "these zones" but lost them never grants the whole account.
 */
export const MemberPolicyInputSchema = z.object({
  access: z.enum(MEMBER_POLICY_ACCESS).default('allow'),
  permissionGroupIds: z.array(CfId).min(1, { message: 'Choose at least one permission group' }).max(MEMBER_MAX_PERMISSION_GROUPS)
    .transform((ids) => [...new Set(ids)]),
  scope: z.enum(MEMBER_POLICY_SCOPES).default('account'),
  zoneIds: z.array(CfId).max(MEMBER_MAX_ZONES).default([]).transform((ids) => [...new Set(ids)]),
}).strict().superRefine((policy, ctx) => {
  if (policy.scope === 'zones' && !policy.zoneIds.length) {
    ctx.addIssue({ code: 'too_small', origin: 'array', minimum: 1, inclusive: true, path: ['zoneIds'], message: 'Choose at least one zone' });
  }
  if (policy.scope === 'account' && policy.zoneIds.length) {
    ctx.addIssue({ code: 'custom', path: ['zoneIds'], message: 'A policy on the whole account names no zones' });
  }
});
export type MemberPolicyInput = z.input<typeof MemberPolicyInputSchema>;

const AccessFields = {
  kind: z.enum(MEMBER_ACCESS_KINDS),
  roles: z.array(CfId).max(MEMBER_MAX_ROLES).default([]).transform((ids) => [...new Set(ids)]),
  policies: z.array(MemberPolicyInputSchema).max(MEMBER_MAX_POLICIES).default([]),
};

/** The roles of a `roles` grant, the policies of a `policies` one: the other list must stay empty. */
function checkAccess(value: { kind: MemberAccessKind; roles: string[]; policies: unknown[] }, ctx: z.RefinementCtx) {
  if (value.kind === 'roles' && !value.roles.length) {
    ctx.addIssue({ code: 'custom', path: ['roles'], message: 'Choose at least one role', ...keyed('required') });
  }
  if (value.kind === 'policies' && !value.policies.length) {
    ctx.addIssue({ code: 'custom', path: ['policies'], message: 'Add at least one policy', ...keyed('required') });
  }
  const other = value.kind === 'roles' ? 'policies' : 'roles';
  if (value[other].length) {
    ctx.addIssue({ code: 'custom', path: [other], message: `A member has roles or policies, not both: leave ${other} empty` });
  }
}

export const InviteMemberSchema = z.object({
  email: z.string().trim().toLowerCase().max(MEMBER_EMAIL_MAX).pipe(z.email({ message: 'Enter an email address' })),
  ...AccessFields,
}).strict().superRefine(checkAccess);
export type InviteMemberInput = z.input<typeof InviteMemberSchema>;

/** Replaces a member's access; the email and the invitation status cannot change. */
export const UpdateMemberSchema = z.object(AccessFields).strict().superRefine(checkAccess);
export type UpdateMemberInput = z.input<typeof UpdateMemberSchema>;

/** A legacy account role, with Cloudflare's coarse permission map (`dns: { read, write }` …). */
export interface AccountRole {
  id: string;
  name: string;
  description: string;
  permissions: Record<string, { read: boolean; write: boolean }>;
}

/** A permission group a policy can grant. `zoneLevel`: it can be limited to zones. */
export interface PermissionGroup {
  id: string;
  name: string;
  description: string | null;
  category: string | null;
  zoneLevel: boolean;
}

/** What a policy applies to: the whole account, some zones, or a scope FlareHub only shows by name. */
export interface MemberResourceGroup {
  id: string;
  name: string;
  /** The group covers the whole account. */
  account: boolean;
  /** Zones the group covers, by id; the name when FlareHub knows the zone. */
  zones: Array<{ id: string; name: string | null }>;
}

export interface MemberPolicy {
  id: string | null;
  access: MemberPolicyAccess;
  permissionGroups: Array<{ id: string; name: string }>;
  resourceGroups: MemberResourceGroup[];
}

export interface AccountMember {
  id: string;
  email: string;
  /** First and last name, once the person accepted and filled them in. */
  name: string | null;
  userId: string | null;
  status: MemberStatus;
  /** Two-factor authentication on the person's Cloudflare login; null when Cloudflare does not say. */
  twoFactor: boolean | null;
  kind: MemberAccessKind;
  roles: Array<{ id: string; name: string }>;
  policies: MemberPolicy[];
  /** The Cloudflare user behind the credential FlareHub uses for this account. */
  self: boolean;
}

export interface AccountMembersOverview {
  members: AccountMember[];
  /** FlareHub knows which Cloudflare user its credential belongs to (not for account-owned tokens). */
  selfKnown: boolean;
}

/** What the invite and edit forms choose from. */
export interface MemberOptions {
  roles: AccountRole[];
  permissionGroups: PermissionGroup[];
  zones: Array<{ id: string; name: string }>;
}
