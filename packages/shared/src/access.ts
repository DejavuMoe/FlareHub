import { z } from 'zod';
import { checked, formatted, isIpOrCidr, keyed } from './validation';

/**
 * Cloudflare Zero Trust Access of an account (`/accounts/{account_id}/access/...`): the organization (team domain),
 * applications, reusable policies, Access groups, service tokens and identity providers. Rules are FlareHub's own
 * tagged shape (`{ type: 'email', email }`); the server translates them to and from Cloudflare's
 * (`{ email: { email } }`). Rule kinds FlareHub does not edit travel as `other` and are kept as they are.
 */

// ---------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------

export const ACCESS_APP_TYPES = [
  'self_hosted', 'saas', 'ssh', 'vnc', 'rdp', 'bookmark', 'infrastructure', 'app_launcher', 'warp', 'biso', 'dash_sso',
  'end_user', 'mcp', 'mcp_portal', 'proxy_endpoint',
] as const;
export type AccessAppType = (typeof ACCESS_APP_TYPES)[number];
/** Types FlareHub creates. SaaS apps can be edited (name, login, policies) but their SAML / OIDC setup stays read-only. */
export const ACCESS_CREATABLE_APP_TYPES = ['self_hosted', 'bookmark'] as const;
export const ACCESS_EDITABLE_APP_TYPES = ['self_hosted', 'bookmark', 'saas'] as const;
/** Apps Cloudflare manages for the organization itself; they are not deleted from here. */
export const ACCESS_SYSTEM_APP_TYPES: readonly string[] = ['app_launcher', 'warp', 'biso', 'dash_sso', 'proxy_endpoint'];

export const ACCESS_DECISIONS = ['allow', 'deny', 'bypass', 'non_identity'] as const;
export type AccessDecision = (typeof ACCESS_DECISIONS)[number];

export const ACCESS_IDP_TYPES = [
  'onetimepin', 'azureAD', 'saml', 'centrify', 'facebook', 'github', 'google-apps', 'google', 'linkedin', 'oidc', 'duo', 'okta',
  'onelogin', 'pingone', 'yandex', 'cloudflare', 'passkeys',
] as const;
export const ACCESS_EDITABLE_IDP_TYPES = ['onetimepin', 'github', 'google', 'azureAD', 'oidc'] as const;
export type AccessEditableIdpType = (typeof ACCESS_EDITABLE_IDP_TYPES)[number];

export const ACCESS_CORS_METHODS = ['GET', 'POST', 'HEAD', 'PUT', 'DELETE', 'CONNECT', 'OPTIONS', 'TRACE', 'PATCH'] as const;

/** Session lengths offered in forms; any Go-style duration (`2h45m`) is accepted. */
export const ACCESS_SESSION_PRESETS = ['15m', '30m', '1h', '6h', '12h', '24h', '168h', '730h'] as const;
/** Service token lifetimes offered in forms. */
export const ACCESS_TOKEN_DURATIONS = ['720h', '2160h', '4380h', '8760h', '17520h', 'forever'] as const;
/** A service token that expires within this many days is flagged. */
export const ACCESS_TOKEN_EXPIRY_WARNING_DAYS = 30;
export const ACCESS_MAX_RULES = 50;
export const ACCESS_MAX_DESTINATIONS = 20;
export const ACCESS_MAX_APP_POLICIES = 50;

/** Every Zero Trust team domain ends in this. */
export const ACCESS_TEAM_DOMAIN_SUFFIX = '.cloudflareaccess.com';

// ---------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------

export const ACCESS_RULE_TYPES = [
  'email', 'emailDomain', 'everyone', 'ip', 'group', 'serviceToken', 'anyValidServiceToken', 'country', 'devicePosture',
  'loginMethod', 'azureGroup', 'githubOrganization', 'googleGroup', 'oktaGroup',
] as const;
export type AccessRuleType = (typeof ACCESS_RULE_TYPES)[number];
/** Selectors that need no identity: the only ones a `non_identity` (service auth) policy may use. */
export const ACCESS_NON_IDENTITY_RULE_TYPES: readonly AccessRuleType[] = ['everyone', 'ip', 'serviceToken', 'anyValidServiceToken', 'country', 'devicePosture'];
/** Selectors that read a group from an identity provider. */
export const ACCESS_IDP_GROUP_RULES: Partial<Record<AccessRuleType, AccessEditableIdpType | 'okta'>> = {
  azureGroup: 'azureAD', githubOrganization: 'github', googleGroup: 'google', oktaGroup: 'okta',
};

export type AccessRule =
  | { type: 'email'; email: string }
  | { type: 'emailDomain'; domain: string }
  | { type: 'everyone' }
  | { type: 'ip'; ip: string }
  | { type: 'group'; id: string }
  | { type: 'serviceToken'; tokenId: string }
  | { type: 'anyValidServiceToken' }
  | { type: 'country'; countryCode: string }
  | { type: 'devicePosture'; integrationUid: string }
  | { type: 'loginMethod'; id: string }
  | { type: 'azureGroup'; id: string; identityProviderId: string }
  | { type: 'githubOrganization'; name: string; team?: string; identityProviderId: string }
  | { type: 'googleGroup'; email: string; identityProviderId: string }
  | { type: 'oktaGroup'; name: string; identityProviderId: string }
  /** A selector FlareHub does not edit (SAML attribute, OIDC claim, certificate …): Cloudflare's own object, kept verbatim. */
  | { type: 'other'; key: string; value: unknown };

const required = (what: string) => ({ message: `Enter ${what}`, ...keyed('required') });
/** An ID of another Access object (group, service token, identity provider). */
const RefId = z.string().trim().min(1, required('a value')).max(64);
const Text = (max: number, what = 'a value') => z.string().trim().min(1, required(what)).max(max);
const Email = z.string().trim().toLowerCase().max(320).pipe(z.email({ message: 'Enter an email address' }));
const Hostname = z.string().trim().toLowerCase().max(253).transform((value) => value.replace(/^@/, '')).pipe(formatted('hostname'));
/** An IP address or network; a single address is sent as a /32 or /128. */
const IpRange = z.string().trim().max(64).pipe(checked('ipOrCidr', isIpOrCidr))
  .transform((value) => (value.includes('/') ? value : `${value}/${value.includes(':') ? 128 : 32}`));
const CountryCode = z.string().trim().toUpperCase().pipe(formatted('countryCode'));

export const AccessRuleSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('email'), email: Email }).strict(),
  z.object({ type: z.literal('emailDomain'), domain: Hostname }).strict(),
  z.object({ type: z.literal('everyone') }).strict(),
  z.object({ type: z.literal('ip'), ip: IpRange }).strict(),
  z.object({ type: z.literal('group'), id: RefId }).strict(),
  z.object({ type: z.literal('serviceToken'), tokenId: RefId }).strict(),
  z.object({ type: z.literal('anyValidServiceToken') }).strict(),
  z.object({ type: z.literal('country'), countryCode: CountryCode }).strict(),
  z.object({ type: z.literal('devicePosture'), integrationUid: RefId }).strict(),
  z.object({ type: z.literal('loginMethod'), id: RefId }).strict(),
  z.object({ type: z.literal('azureGroup'), id: Text(256, 'the group ID'), identityProviderId: RefId }).strict(),
  z.object({
    type: z.literal('githubOrganization'), name: Text(256, 'the organization'), team: z.string().trim().max(256).optional()
      .transform((value) => value || undefined), identityProviderId: RefId,
  }).strict(),
  z.object({ type: z.literal('googleGroup'), email: Email, identityProviderId: RefId }).strict(),
  z.object({ type: z.literal('oktaGroup'), name: Text(256, 'the group'), identityProviderId: RefId }).strict(),
  z.object({ type: z.literal('other'), key: z.string().min(1).max(64), value: z.unknown() }).strict(),
]);

const Rules = z.array(AccessRuleSchema).max(ACCESS_MAX_RULES);

/** Include (any), require (all) and exclude (none), as policies and groups share them. */
export const AccessRuleSetFields = {
  include: Rules.min(1, { message: 'Add at least one Include rule' }),
  exclude: Rules.default([]),
  require: Rules.default([]),
};

export interface AccessRuleSet {
  include: AccessRule[];
  exclude: AccessRule[];
  require: AccessRule[];
}

/** Go-style durations as Access takes them: `30m`, `24h`, `2h45m`. */
const DURATION = /^(?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/;
const durationIssue = { message: 'Use a duration such as 30m, 24h or 2h45m', params: { format: 'accessDuration' } };
export const AccessDuration = z.string().trim().max(32).refine((value) => DURATION.test(value), durationIssue);
const TokenDuration = z.string().trim().max(32).refine((value) => value === 'forever' || DURATION.test(value), durationIssue);

export function isAccessDuration(value: string): boolean {
  return DURATION.test(value.trim());
}

// ---------------------------------------------------------------------------------------
// Organization
// ---------------------------------------------------------------------------------------

export interface AccessLoginDesign {
  backgroundColor: string | null;
  textColor: string | null;
  headerText: string | null;
  footerText: string | null;
  logoPath: string | null;
}

export interface AccessOrganization {
  name: string;
  /** The team domain, `<team>.cloudflareaccess.com`. */
  authDomain: string;
  loginDesign: AccessLoginDesign;
  sessionDuration: string | null;
  autoRedirectToIdentity: boolean;
  /** Settings are locked to the API in Cloudflare's dashboard. */
  isUiReadOnly: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

/** The account has a Zero Trust organization, or why Access cannot be used here. */
export type AccessOverview =
  | { available: true; organization: AccessOrganization }
  | { available: false; reason: 'no_organization' | 'refused'; message: string };

const Color = z.string().trim().max(32).refine((value) => value === '' || /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(value), {
  message: 'Use a hex color such as #1f6feb', params: { format: 'hexColor' },
}).transform((value) => value || undefined).optional();
const OptionalText = (max: number) => z.string().trim().max(max).optional().transform((value) => value || undefined);

/** The login page's look; other organization settings are left as they are. */
export const UpdateAccessOrganizationSchema = z.object({
  name: Text(128, 'a name'),
  loginDesign: z.object({
    backgroundColor: Color,
    textColor: Color,
    headerText: OptionalText(128),
    footerText: OptionalText(128),
  }).strict(),
}).strict();
export type UpdateAccessOrganizationInput = z.input<typeof UpdateAccessOrganizationSchema>;

// ---------------------------------------------------------------------------------------
// Applications
// ---------------------------------------------------------------------------------------

export interface AccessCors {
  allowAllOrigins: boolean;
  allowedOrigins: string[];
  allowAllMethods: boolean;
  allowedMethods: string[];
  allowAllHeaders: boolean;
  allowedHeaders: string[];
  allowCredentials: boolean;
  maxAge: number | null;
}

/** A policy on an app, in precedence order. App-scoped (legacy) policies are not reusable. */
export interface AccessAppPolicy {
  id: string;
  name: string;
  decision: AccessDecision;
  precedence: number;
  reusable: boolean;
  /** Access groups the policy's rules reference. */
  groups: string[];
}

/** The SAML / OIDC side of a SaaS app, shown read-only. Never carries the OIDC client secret. */
export interface AccessSaasSummary {
  authType: 'saml' | 'oidc';
  spEntityId: string | null;
  consumerServiceUrl: string | null;
  idpEntityId: string | null;
  ssoEndpoint: string | null;
  nameIdFormat: string | null;
  clientId: string | null;
  redirectUris: string[];
  scopes: string[];
}

export interface AccessApp {
  id: string;
  aud: string | null;
  name: string;
  /** One of `ACCESS_APP_TYPES`, or a type Cloudflare added since. */
  type: string;
  /** The primary hostname (and path), or a bookmark's URL. */
  domain: string | null;
  /** Public hostnames and paths the app protects. */
  destinations: string[];
  /** Private network, Worker and other destinations, kept as they are on edit. */
  otherDestinations: number;
  sessionDuration: string | null;
  /** Empty: every identity provider of the account. */
  allowedIdps: string[];
  autoRedirectToIdentity: boolean;
  appLauncherVisible: boolean;
  policies: AccessAppPolicy[];
  cors: AccessCors | null;
  saas: AccessSaasSummary | null;
  logoUrl: string | null;
  tags: string[];
  createdAt: string | null;
  updatedAt: string | null;
}

/** A public destination: a hostname (`*.` allowed) with an optional path. */
const Destination = z.string().trim().toLowerCase().max(512).refine(
  (value) => /^(?:\*\.)?(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z][a-z0-9-]{0,62}(?::\d{1,5})?(?:\/\S*)?$/.test(value),
  { message: 'Enter a hostname, optionally with a path', ...keyed('hostname') },
);

const CorsSchema = z.object({
  allowAllOrigins: z.boolean().default(false),
  allowedOrigins: z.array(z.string().trim().max(512).refine((value) => /^https?:\/\/\S+$/.test(value), { message: 'Enter an origin such as https://example.com', ...keyed('webUrl') })).max(50).default([]),
  allowAllMethods: z.boolean().default(false),
  allowedMethods: z.array(z.enum(ACCESS_CORS_METHODS)).max(ACCESS_CORS_METHODS.length).default([]),
  allowAllHeaders: z.boolean().default(false),
  allowedHeaders: z.array(z.string().trim().min(1).max(256)).max(50).default([]),
  allowCredentials: z.boolean().default(false),
  maxAge: z.number().int().min(-1).max(86400).nullable().default(null),
}).strict();
export type AccessCorsInput = z.input<typeof CorsSchema>;

const IdpIds = z.array(RefId).max(50).default([]);
const PolicyIds = z.array(RefId).max(ACCESS_MAX_APP_POLICIES).default([]);
const AppName = Text(256, 'a name');

const SelfHostedApp = z.object({
  type: z.literal('self_hosted'),
  name: AppName,
  destinations: z.array(Destination).min(1, { message: 'Add at least one hostname' }).max(ACCESS_MAX_DESTINATIONS),
  sessionDuration: AccessDuration.default('24h'),
  allowedIdps: IdpIds,
  autoRedirectToIdentity: z.boolean().default(false),
  appLauncherVisible: z.boolean().default(true),
  /** `null` turns CORS handling off; left out keeps what the app has. */
  cors: CorsSchema.nullable().optional(),
  policies: PolicyIds,
}).strict();

const BookmarkApp = z.object({
  type: z.literal('bookmark'),
  name: AppName,
  domain: z.string().trim().max(512).refine((value) => /^(?:https?:\/\/)?[^\s/]+\.[^\s/]+(?:\/\S*)?$/i.test(value), { message: 'Enter a URL', ...keyed('webUrl') }),
  appLauncherVisible: z.boolean().default(true),
  logoUrl: z.string().trim().max(1024).refine((value) => value === '' || /^https:\/\/\S+$/.test(value), { message: 'Enter an https:// URL', ...keyed('httpsUrl') })
    .optional().transform((value) => value || undefined),
  policies: PolicyIds,
}).strict();

/** SaaS apps: who may sign in and how; the SAML / OIDC configuration is kept as it is. */
const SaasApp = z.object({
  type: z.literal('saas'),
  name: AppName,
  allowedIdps: IdpIds,
  autoRedirectToIdentity: z.boolean().default(false),
  appLauncherVisible: z.boolean().default(true),
  policies: PolicyIds,
}).strict();

function checkApp(value: { allowedIdps?: string[]; autoRedirectToIdentity?: boolean; policies: string[] }, ctx: z.RefinementCtx) {
  if (value.autoRedirectToIdentity && value.allowedIdps?.length !== 1) {
    ctx.addIssue({ code: 'custom', path: ['allowedIdps'], message: 'Skipping the login page needs exactly one identity provider', ...keyed('oneValue') });
  }
  const seen = new Set<string>();
  value.policies.forEach((id, index) => {
    if (seen.has(id)) ctx.addIssue({ code: 'custom', path: ['policies', index], message: 'This policy is attached twice', ...keyed('duplicate') });
    seen.add(id);
  });
}

export const CreateAccessAppSchema = z.discriminatedUnion('type', [SelfHostedApp, BookmarkApp]).superRefine(checkApp);
export type CreateAccessAppInput = z.input<typeof CreateAccessAppSchema>;
export const UpdateAccessAppSchema = z.discriminatedUnion('type', [SelfHostedApp, BookmarkApp, SaasApp]).superRefine(checkApp);
export type UpdateAccessAppInput = z.input<typeof UpdateAccessAppSchema>;
export type AccessAppParsed = z.output<typeof UpdateAccessAppSchema>;

/** The policies of an app in their new order (first = highest precedence). */
export const SetAccessAppPoliciesSchema = z.object({ policies: PolicyIds }).strict().superRefine(checkApp);

// ---------------------------------------------------------------------------------------
// Reusable policies and groups
// ---------------------------------------------------------------------------------------

export interface AccessPolicy extends AccessRuleSet {
  id: string;
  name: string;
  decision: AccessDecision;
  sessionDuration: string | null;
  purposeJustificationRequired: boolean;
  purposeJustificationPrompt: string | null;
  approvalRequired: boolean;
  /** Applications that use the policy, as Cloudflare counts them. */
  appCount: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export const AccessPolicySchema = z.object({
  name: Text(256, 'a name'),
  decision: z.enum(ACCESS_DECISIONS),
  ...AccessRuleSetFields,
  /** Empty: the app's session duration applies. */
  sessionDuration: z.union([z.literal(''), AccessDuration]).optional().transform((value) => value || undefined),
  purposeJustificationRequired: z.boolean().default(false),
  purposeJustificationPrompt: OptionalText(1024),
}).strict().superRefine((value, ctx) => {
  if (value.decision !== 'non_identity') return;
  for (const key of ['include', 'require', 'exclude'] as const) {
    value[key].forEach((rule, index) => {
      if (rule.type !== 'other' && !ACCESS_NON_IDENTITY_RULE_TYPES.includes(rule.type)) {
        ctx.addIssue({ code: 'custom', path: [key, index], message: 'Service auth policies only take non-identity rules', ...keyed('notOffered') });
      }
    });
  }
});
export type AccessPolicyInput = z.input<typeof AccessPolicySchema>;

export interface AccessGroup extends AccessRuleSet {
  id: string;
  name: string;
  isDefault: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export const AccessGroupSchema = z.object({ name: Text(256, 'a name'), ...AccessRuleSetFields }).strict();
export type AccessGroupInput = z.input<typeof AccessGroupSchema>;

// ---------------------------------------------------------------------------------------
// Service tokens
// ---------------------------------------------------------------------------------------

export interface AccessServiceToken {
  id: string;
  name: string;
  /** Sent in `CF-Access-Client-Id`; not secret. */
  clientId: string;
  duration: string | null;
  expiresAt: string | null;
  lastSeenAt: string | null;
  enabled: boolean;
  /** A secret scanning partner reported the client secret as leaked. */
  leakReportedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** A service token with its client secret: returned once, when it is created or rotated. */
export interface AccessServiceTokenWithSecret {
  token: AccessServiceToken;
  clientSecret: string;
}

export const CreateAccessServiceTokenSchema = z.object({
  name: Text(256, 'a name'),
  duration: TokenDuration.default('8760h'),
}).strict();
export type CreateAccessServiceTokenInput = z.input<typeof CreateAccessServiceTokenSchema>;

export const UpdateAccessServiceTokenSchema = z.object({ name: Text(256, 'a name'), duration: TokenDuration.optional() }).strict();
export type UpdateAccessServiceTokenInput = z.input<typeof UpdateAccessServiceTokenSchema>;

/** How long the old client secret keeps working after a rotation; 0 revokes it at once. */
export const RotateAccessServiceTokenSchema = z.object({ graceHours: z.number().int().min(0).max(168).default(0) }).strict();

/** Expired, expiring within `ACCESS_TOKEN_EXPIRY_WARNING_DAYS`, or fine (no expiry counts as fine). */
export function serviceTokenExpiry(token: Pick<AccessServiceToken, 'expiresAt'>, now = Date.now()): 'expired' | 'expiring' | 'ok' {
  const at = token.expiresAt ? Date.parse(token.expiresAt) : Number.NaN;
  if (!Number.isFinite(at)) return 'ok';
  if (at <= now) return 'expired';
  return at - now <= ACCESS_TOKEN_EXPIRY_WARNING_DAYS * 86_400_000 ? 'expiring' : 'ok';
}

// ---------------------------------------------------------------------------------------
// Identity providers
// ---------------------------------------------------------------------------------------

/** Non-secret settings of an identity provider; `client_secret` and other secrets are never part of it. */
export interface AccessIdpConfig {
  clientId: string | null;
  directoryId: string | null;
  supportGroups: boolean;
  authUrl: string | null;
  tokenUrl: string | null;
  certsUrl: string | null;
  scopes: string[];
  pkceEnabled: boolean;
  emailClaimName: string | null;
}

export interface AccessIdentityProvider {
  id: string;
  name: string;
  type: string;
  config: AccessIdpConfig;
  /** A client secret is stored at Cloudflare (it is never shown). */
  hasClientSecret: boolean;
  scimEnabled: boolean;
  /** Cloudflare marks it immutable through the API. */
  readOnly: boolean;
}

const HttpsUrl = z.string().trim().max(1024).refine((value) => /^https:\/\/\S+$/.test(value), { message: 'Enter an https:// URL', ...keyed('httpsUrl') });
const OptionalHttpsUrl = z.union([z.literal(''), HttpsUrl]).optional().transform((value) => value || undefined);

const IdpFields = z.object({
  type: z.enum(ACCESS_EDITABLE_IDP_TYPES),
  name: Text(256, 'a name'),
  clientId: OptionalText(512),
  /** Write-only. Left out while editing keeps the stored one. */
  clientSecret: z.string().max(4096).optional().transform((value) => value?.trim() || undefined),
  directoryId: OptionalText(128),
  supportGroups: z.boolean().optional(),
  authUrl: OptionalHttpsUrl,
  tokenUrl: OptionalHttpsUrl,
  certsUrl: OptionalHttpsUrl,
  scopes: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
  pkceEnabled: z.boolean().optional(),
  emailClaimName: OptionalText(128),
}).strict();

function checkIdp(creating: boolean) {
  return (value: z.output<typeof IdpFields>, ctx: z.RefinementCtx) => {
    if (value.type === 'onetimepin') return;
    const need = (path: keyof typeof value, what: string) => {
      if (!value[path]) ctx.addIssue({ code: 'custom', path: [path], message: `Enter ${what}`, ...keyed('required') });
    };
    need('clientId', 'the client ID');
    if (creating) need('clientSecret', 'the client secret');
    if (value.type === 'azureAD') need('directoryId', 'the directory ID');
    if (value.type === 'oidc') {
      need('authUrl', 'the authorization URL');
      need('tokenUrl', 'the token URL');
      need('certsUrl', 'the certificate (JWKS) URL');
    }
  };
}

export const CreateAccessIdpSchema = IdpFields.superRefine(checkIdp(true));
export const UpdateAccessIdpSchema = IdpFields.superRefine(checkIdp(false));
export type AccessIdpInput = z.input<typeof CreateAccessIdpSchema>;
export type AccessIdpParsed = z.output<typeof CreateAccessIdpSchema>;

/** Where an identity provider sends people back: the value to register at GitHub, Google, Azure AD or the OIDC provider. */
export function accessCallbackUrl(authDomain: string): string {
  return `https://${authDomain}/cdn-cgi/access/callback`;
}

// ---------------------------------------------------------------------------------------
// Where things are used
// ---------------------------------------------------------------------------------------

/** Apps a policy is attached to. */
export function appsUsingPolicy(policyId: string, apps: readonly AccessApp[]): AccessApp[] {
  return apps.filter((app) => app.policies.some((policy) => policy.id === policyId));
}

/** Rules of a set that point at an Access group. */
export function groupsOfRules(set: AccessRuleSet): string[] {
  return [...new Set([...set.include, ...set.require, ...set.exclude].flatMap((rule) => (rule.type === 'group' ? [rule.id] : [])))];
}

/** Reusable policies, other groups and apps (through their app-scoped policies) that reference a group. */
export function groupUsage(groupId: string, policies: readonly AccessPolicy[], groups: readonly AccessGroup[], apps: readonly AccessApp[]) {
  const reusable = new Set(policies.map((policy) => policy.id));
  return {
    policies: policies.filter((policy) => groupsOfRules(policy).includes(groupId)),
    groups: groups.filter((group) => group.id !== groupId && groupsOfRules(group).includes(groupId)),
    apps: apps.filter((app) => app.policies.some((policy) => !reusable.has(policy.id) && policy.groups.includes(groupId))),
  };
}

