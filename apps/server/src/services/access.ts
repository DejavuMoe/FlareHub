import type {
  AccessApp, AccessAppParsed, AccessAppPolicy, AccessCors, AccessDecision, AccessGroup, AccessIdentityProvider, AccessIdpParsed,
  AccessOrganization, AccessOverview, AccessPolicy, AccessRule, AccessSaasSummary, AccessServiceToken, AccessServiceTokenWithSecret,
} from '@flarehub/shared';
import {
  ACCESS_DECISIONS, AccessGroupSchema, AccessPolicySchema, CreateAccessAppSchema, CreateAccessIdpSchema, CreateAccessServiceTokenSchema,
  UpdateAccessAppSchema, UpdateAccessIdpSchema, UpdateAccessOrganizationSchema, UpdateAccessServiceTokenSchema,
  type AccessGroupInput, type AccessIdpInput, type AccessPolicyInput, type CreateAccessAppInput, type CreateAccessServiceTokenInput,
  type UpdateAccessAppInput, type UpdateAccessOrganizationInput, type UpdateAccessServiceTokenInput,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { ApiError } from '../lib/errors';
import { withoutEcho } from './dev-products';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Cloudflare Zero Trust Access (`/accounts/{account_id}/access/...`). Cloudflare's objects are turned into FlareHub's
 * camelCase views; rules into the tagged `AccessRule` shape and back. Writes that replace a whole object (PUT on an
 * app, an identity provider or the organization) start from what Cloudflare returned, so settings FlareHub does not
 * edit (cookie attributes, SCIM, SAML setup, private destinations …) are kept.
 *
 * Secrets never leave this module: service token client secrets come back only from create and rotate, and the
 * client secrets of identity providers are written, sent back unchanged on edit, and never serialized.
 */

type Raw = Record<string, any>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : []);
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {});
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const path = (ctx: AccountContext, sub: string) => accountPath(ctx, `/access${sub}`);
const id = (value: string) => `/${encodeURIComponent(value)}`;
const PER_PAGE = 50;
const MAX_PAGES = 20;

async function listAll(ctx: AccountContext, sub: string): Promise<Raw[]> {
  const items: Raw[] = [];
  for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo++) {
    const res = await cfFetch<unknown[]>(ctx.auth, path(ctx, sub), { priority: ctx.priority, query: { page: pageNo, per_page: PER_PAGE } });
    const batch = Array.isArray(res.result) ? res.result.filter((item): item is Raw => Boolean(item) && typeof item === 'object') : [];
    items.push(...batch);
    const info = res.result_info as { total_pages?: number } | undefined;
    if (batch.length < PER_PAGE || (info?.total_pages !== undefined && pageNo >= info.total_pages)) break;
  }
  return items;
}

async function readOne(ctx: AccountContext, sub: string, what: string): Promise<Raw> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, path(ctx, sub), { priority: ctx.priority });
    if (res.result && typeof res.result === 'object') return res.result as Raw;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, `${what} not found`);
    throw err;
  }
  throw new ApiError(404, `${what} not found`);
}

const send = (ctx: AccountContext, method: string, sub: string, body?: unknown) =>
  cfFetch<unknown>(ctx.auth, path(ctx, sub), { priority: ctx.priority, method, ...(body !== undefined ? { body } : {}) }).then((res) => obj(res.result));

// =======================================================================================
// Rules
// =======================================================================================

/** Cloudflare's `{ email: { email } }` as a FlareHub rule; selectors FlareHub does not edit are kept as `other`. */
export function toRule(raw: unknown): AccessRule {
  const entry = obj(raw);
  const key = Object.keys(entry)[0] ?? '';
  const v = obj(entry[key]);
  const s = (name: string) => (typeof v[name] === 'string' ? (v[name] as string) : '');
  switch (key) {
    case 'email': return { type: 'email', email: s('email') };
    case 'email_domain': return { type: 'emailDomain', domain: s('domain') };
    case 'everyone': return { type: 'everyone' };
    case 'ip': return { type: 'ip', ip: s('ip') };
    case 'group': return { type: 'group', id: s('id') };
    case 'service_token': return { type: 'serviceToken', tokenId: s('token_id') };
    case 'any_valid_service_token': return { type: 'anyValidServiceToken' };
    case 'geo': return { type: 'country', countryCode: s('country_code') };
    case 'device_posture': return { type: 'devicePosture', integrationUid: s('integration_uid') };
    case 'login_method': return { type: 'loginMethod', id: s('id') };
    case 'azureAD': return { type: 'azureGroup', id: s('id'), identityProviderId: s('identity_provider_id') };
    case 'github-organization': return { type: 'githubOrganization', name: s('name'), ...(s('team') ? { team: s('team') } : {}), identityProviderId: s('identity_provider_id') };
    case 'gsuite': return { type: 'googleGroup', email: s('email'), identityProviderId: s('identity_provider_id') };
    case 'okta': return { type: 'oktaGroup', name: s('name'), identityProviderId: s('identity_provider_id') };
    default: return { type: 'other', key, value: entry[key] ?? {} };
  }
}

export function fromRule(rule: AccessRule): Raw {
  switch (rule.type) {
    case 'email': return { email: { email: rule.email } };
    case 'emailDomain': return { email_domain: { domain: rule.domain } };
    case 'everyone': return { everyone: {} };
    case 'ip': return { ip: { ip: rule.ip } };
    case 'group': return { group: { id: rule.id } };
    case 'serviceToken': return { service_token: { token_id: rule.tokenId } };
    case 'anyValidServiceToken': return { any_valid_service_token: {} };
    case 'country': return { geo: { country_code: rule.countryCode } };
    case 'devicePosture': return { device_posture: { integration_uid: rule.integrationUid } };
    case 'loginMethod': return { login_method: { id: rule.id } };
    case 'azureGroup': return { azureAD: { id: rule.id, identity_provider_id: rule.identityProviderId } };
    case 'githubOrganization': return { 'github-organization': { name: rule.name, ...(rule.team ? { team: rule.team } : {}), identity_provider_id: rule.identityProviderId } };
    case 'googleGroup': return { gsuite: { email: rule.email, identity_provider_id: rule.identityProviderId } };
    case 'oktaGroup': return { okta: { name: rule.name, identity_provider_id: rule.identityProviderId } };
    case 'other': return { [rule.key]: rule.value ?? {} };
  }
}

const rulesOf = (value: unknown) => (Array.isArray(value) ? value.map(toRule) : []);
const ruleSet = (raw: Raw) => ({ include: rulesOf(raw.include), exclude: rulesOf(raw.exclude), require: rulesOf(raw.require) });
const rawRuleSet = (input: { include: AccessRule[]; exclude: AccessRule[]; require: AccessRule[] }) =>
  ({ include: input.include.map(fromRule), exclude: input.exclude.map(fromRule), require: input.require.map(fromRule) });
const decisionOf = (value: unknown): AccessDecision => (ACCESS_DECISIONS as readonly unknown[]).includes(value) ? (value as AccessDecision) : 'allow';
const groupIds = (raw: Raw) => [...new Set([raw.include, raw.exclude, raw.require].flatMap((list) => (Array.isArray(list) ? list : []))
  .map((rule) => obj(obj(rule).group).id).filter((value): value is string => typeof value === 'string'))];

// =======================================================================================
// Organization
// =======================================================================================

export function serializeOrganization(raw: Raw): AccessOrganization {
  const design = obj(raw.login_design);
  return {
    name: str(raw.name) ?? '',
    authDomain: str(raw.auth_domain) ?? '',
    loginDesign: {
      backgroundColor: str(design.background_color), textColor: str(design.text_color), headerText: str(design.header_text),
      footerText: str(design.footer_text), logoPath: str(design.logo_path),
    },
    sessionDuration: str(raw.session_duration),
    autoRedirectToIdentity: raw.auto_redirect_to_identity === true,
    isUiReadOnly: raw.is_ui_read_only === true,
    createdAt: str(raw.created_at),
    updatedAt: str(raw.updated_at),
  };
}

/** The account's Zero Trust organization, or why Access is not available here (no organization, or refused). */
export async function getOverview(ctx: AccountContext): Promise<AccessOverview> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, path(ctx, '/organizations'), { priority: ctx.priority });
    const raw = obj(res.result);
    if (!str(raw.auth_domain)) return { available: false, reason: 'no_organization', message: 'This account has no Zero Trust organization' };
    return { available: true, organization: serializeOrganization(raw) };
  } catch (err) {
    if (!(err instanceof CloudflareApiError)) throw err;
    const message = sanitizeUpstreamMessage(err, [ctx.auth.secret]);
    if (err.status === 404 || /organization/i.test(message)) return { available: false, reason: 'no_organization', message };
    if (err.status === 403 || err.status === 402) return { available: false, reason: 'refused', message };
    throw err;
  }
}

const ORG_READ_ONLY = ['created_at', 'updated_at', 'trusted_accounts'];

/** The login page's name and look; every other organization setting is sent back as it is. */
export async function updateOrganization(ctx: AccountContext, actor: Actor, input: UpdateAccessOrganizationInput): Promise<AccessOrganization> {
  const parsed = UpdateAccessOrganizationSchema.parse(input);
  const current = await readOne(ctx, '/organizations', 'Zero Trust organization');
  const body: Raw = Object.fromEntries(Object.entries(current).filter(([key]) => !ORG_READ_ONLY.includes(key)));
  const design: Raw = { ...obj(current.login_design) };
  const set = (key: string, value: string | undefined) => {
    if (value === undefined) delete design[key];
    else design[key] = value;
  };
  set('background_color', parsed.loginDesign.backgroundColor);
  set('text_color', parsed.loginDesign.textColor);
  set('header_text', parsed.loginDesign.headerText);
  set('footer_text', parsed.loginDesign.footerText);
  body.name = parsed.name;
  body.login_design = design;
  return auditedWrite(
    { actor, action: 'access.organization.update', targetScope: scope(ctx), summary: `Updated the Zero Trust login page of ${str(current.auth_domain) ?? ctx.name}`, secret: ctx.auth.secret },
    async () => serializeOrganization(await send(ctx, 'PUT', '/organizations', body)),
  );
}

// =======================================================================================
// Applications
// =======================================================================================

function serializeCors(raw: unknown): AccessCors | null {
  const c = obj(raw);
  if (!Object.keys(c).length) return null;
  return {
    allowAllOrigins: c.allow_all_origins === true, allowedOrigins: strings(c.allowed_origins),
    allowAllMethods: c.allow_all_methods === true, allowedMethods: strings(c.allowed_methods),
    allowAllHeaders: c.allow_all_headers === true, allowedHeaders: strings(c.allowed_headers),
    allowCredentials: c.allow_credentials === true, maxAge: typeof c.max_age === 'number' ? c.max_age : null,
  };
}

function serializeSaas(raw: unknown): AccessSaasSummary | null {
  const s = obj(raw);
  if (!Object.keys(s).length) return null;
  return {
    authType: s.auth_type === 'oidc' || s.client_id ? 'oidc' : 'saml',
    spEntityId: str(s.sp_entity_id), consumerServiceUrl: str(s.consumer_service_url), idpEntityId: str(s.idp_entity_id),
    ssoEndpoint: str(s.sso_endpoint), nameIdFormat: str(s.name_id_format), clientId: str(s.client_id),
    redirectUris: strings(s.redirect_uris), scopes: strings(s.scopes),
  };
}

const isPublic = (destination: Raw) => destination.type === 'public' || (destination.type === undefined && typeof destination.uri === 'string');

export function serializeApp(raw: Raw): AccessApp | null {
  const appId = str(raw.id);
  if (!appId) return null;
  const destinations = (Array.isArray(raw.destinations) ? raw.destinations : []).map(obj);
  const publicUris = destinations.filter(isPublic).map((destination) => str(destination.uri)).filter((uri): uri is string => uri !== null);
  const legacy = strings(raw.self_hosted_domains);
  const domain = str(raw.domain);
  const policies: AccessAppPolicy[] = (Array.isArray(raw.policies) ? raw.policies : []).map(obj).filter((policy) => str(policy.id))
    .map((policy, index) => ({
      id: policy.id as string, name: str(policy.name) ?? (policy.id as string), decision: decisionOf(policy.decision),
      precedence: typeof policy.precedence === 'number' ? policy.precedence : index + 1, reusable: policy.reusable !== false, groups: groupIds(policy),
    }))
    .sort((a, b) => a.precedence - b.precedence);
  return {
    id: appId,
    aud: str(raw.aud),
    name: str(raw.name) ?? appId,
    type: str(raw.type) ?? 'self_hosted',
    domain,
    destinations: publicUris.length ? publicUris : legacy.length ? legacy : domain && raw.type !== 'bookmark' ? [domain] : [],
    otherDestinations: destinations.filter((destination) => !isPublic(destination)).length,
    sessionDuration: str(raw.session_duration),
    allowedIdps: strings(raw.allowed_idps),
    autoRedirectToIdentity: raw.auto_redirect_to_identity === true,
    appLauncherVisible: raw.app_launcher_visible !== false,
    policies,
    cors: serializeCors(raw.cors_headers),
    saas: serializeSaas(raw.saas_app),
    logoUrl: str(raw.logo_url),
    tags: strings(raw.tags),
    createdAt: str(raw.created_at),
    updatedAt: str(raw.updated_at),
  };
}

const appOrFail = (raw: Raw) => serializeApp(raw) ?? (() => { throw new ApiError(502, 'Cloudflare did not return the application'); })();

export async function listApps(ctx: AccountContext): Promise<AccessApp[]> {
  return (await listAll(ctx, '/apps')).map(serializeApp).filter((app): app is AccessApp => app !== null);
}

const policyLinks = (ids: readonly string[]) => ids.map((policyId, index) => ({ id: policyId, precedence: index + 1 }));

function corsBody(cors: NonNullable<Extract<AccessAppParsed, { type: 'self_hosted' }>['cors']>): Raw {
  return {
    ...(cors.allowAllOrigins ? { allow_all_origins: true } : { allowed_origins: cors.allowedOrigins }),
    ...(cors.allowAllMethods ? { allow_all_methods: true } : { allowed_methods: cors.allowedMethods }),
    ...(cors.allowAllHeaders ? { allow_all_headers: true } : { allowed_headers: cors.allowedHeaders }),
    allow_credentials: cors.allowCredentials,
    ...(cors.maxAge !== null ? { max_age: cors.maxAge } : {}),
  };
}

const APP_READ_ONLY = ['id', 'aud', 'created_at', 'updated_at', 'policies'];

/** The PUT / POST body for an app: `current` (as Cloudflare returned it) with FlareHub's fields laid over it. */
function appBody(input: AccessAppParsed, current: Raw = {}): Raw {
  const body: Raw = Object.fromEntries(Object.entries(current).filter(([key]) => !APP_READ_ONLY.includes(key)));
  body.type = input.type;
  body.name = input.name;
  body.policies = policyLinks(input.policies);
  if (input.type === 'self_hosted') {
    const others = (Array.isArray(current.destinations) ? current.destinations : []).map(obj).filter((destination) => !isPublic(destination));
    body.domain = input.destinations[0];
    body.destinations = [...input.destinations.map((uri) => ({ type: 'public', uri })), ...others];
    delete body.self_hosted_domains;
    body.session_duration = input.sessionDuration;
  }
  if (input.type === 'bookmark') {
    body.domain = input.domain;
    if (input.logoUrl) body.logo_url = input.logoUrl;
    else delete body.logo_url;
  }
  if (input.type !== 'bookmark') {
    body.allowed_idps = input.allowedIdps;
    body.auto_redirect_to_identity = input.autoRedirectToIdentity;
  }
  body.app_launcher_visible = input.appLauncherVisible;
  if (input.type === 'self_hosted' && input.cors !== undefined) {
    if (input.cors === null) delete body.cors_headers;
    else body.cors_headers = corsBody(input.cors);
  }
  return body;
}

const appTarget = (input: AccessAppParsed) => (input.type === 'self_hosted' ? input.destinations.join(', ') : input.type === 'bookmark' ? input.domain : 'SaaS');

export async function createApp(ctx: AccountContext, actor: Actor, input: CreateAccessAppInput): Promise<AccessApp> {
  const parsed = CreateAccessAppSchema.parse(input);
  return auditedWrite(
    { actor, action: 'access.app.create', targetScope: scope(ctx), summary: `Created Access application ${parsed.name} (${parsed.type}) for ${appTarget(parsed)}`, secret: ctx.auth.secret },
    async () => appOrFail(await send(ctx, 'POST', '/apps', appBody(parsed))),
  );
}

export async function updateApp(ctx: AccountContext, actor: Actor, appId: string, input: UpdateAccessAppInput): Promise<AccessApp> {
  const parsed = UpdateAccessAppSchema.parse(input);
  const current = await readOne(ctx, `/apps${id(appId)}`, 'Access application');
  if (current.type !== parsed.type) throw new ApiError(400, `This application is ${current.type}; its type cannot be changed`);
  return auditedWrite(
    { actor, action: 'access.app.update', targetScope: scope(ctx), summary: `Updated Access application ${parsed.name} (${parsed.type}): ${appTarget(parsed)}, ${parsed.policies.length} policies`, secret: ctx.auth.secret },
    async () => appOrFail(await send(ctx, 'PUT', `/apps${id(appId)}`, appBody(parsed, current))),
  );
}

/** Attaches, detaches and reorders an app's policies (first = evaluated first); everything else stays. */
export async function setAppPolicies(ctx: AccountContext, actor: Actor, appId: string, policies: string[]): Promise<AccessApp> {
  const current = await readOne(ctx, `/apps${id(appId)}`, 'Access application');
  if (current.type === 'infrastructure') throw new ApiError(400, 'Infrastructure applications define their policies inline; edit them in Cloudflare');
  const body: Raw = Object.fromEntries(Object.entries(current).filter(([key]) => !APP_READ_ONLY.includes(key)));
  body.policies = policyLinks(policies);
  const known = new Map((Array.isArray(current.policies) ? current.policies : []).map(obj).map((policy) => [policy.id, str(policy.name)]));
  const names = policies.map((policyId) => known.get(policyId) ?? policyId).join(' > ') || 'none';
  return auditedWrite(
    { actor, action: 'access.app.policies', targetScope: scope(ctx), summary: `Access application ${str(current.name) ?? appId}: policies ${names}`, secret: ctx.auth.secret },
    async () => appOrFail(await send(ctx, 'PUT', `/apps${id(appId)}`, body)),
  );
}

export async function deleteApp(ctx: AccountContext, actor: Actor, appId: string): Promise<void> {
  const current = await readOne(ctx, `/apps${id(appId)}`, 'Access application');
  await auditedWrite(
    { actor, action: 'access.app.delete', targetScope: scope(ctx), summary: `Deleted Access application ${str(current.name) ?? appId} (${str(current.type) ?? 'app'})`, secret: ctx.auth.secret },
    () => send(ctx, 'DELETE', `/apps${id(appId)}`),
  );
}

// =======================================================================================
// Reusable policies and groups
// =======================================================================================

export function serializePolicy(raw: Raw): AccessPolicy | null {
  const policyId = str(raw.id);
  if (!policyId) return null;
  return {
    id: policyId, name: str(raw.name) ?? policyId, decision: decisionOf(raw.decision), ...ruleSet(raw),
    sessionDuration: str(raw.session_duration),
    purposeJustificationRequired: raw.purpose_justification_required === true,
    purposeJustificationPrompt: str(raw.purpose_justification_prompt),
    approvalRequired: raw.approval_required === true,
    appCount: typeof raw.app_count === 'number' ? raw.app_count : 0,
    createdAt: str(raw.created_at), updatedAt: str(raw.updated_at),
  };
}

export async function listPolicies(ctx: AccountContext): Promise<AccessPolicy[]> {
  return (await listAll(ctx, '/policies')).map(serializePolicy).filter((policy): policy is AccessPolicy => policy !== null);
}

/** Settings of a policy FlareHub does not edit, sent back as they are when it is replaced. */
const POLICY_KEPT = ['approval_groups', 'approval_required', 'isolation_required', 'mfa_config', 'connection_rules', 'policy_resolution_account_id'];

function policyBody(parsed: ReturnType<typeof AccessPolicySchema.parse>, current: Raw = {}): Raw {
  return {
    ...Object.fromEntries(POLICY_KEPT.filter((key) => current[key] !== undefined).map((key) => [key, current[key]])),
    name: parsed.name, decision: parsed.decision, ...rawRuleSet(parsed),
    ...(parsed.sessionDuration ? { session_duration: parsed.sessionDuration } : {}),
    purpose_justification_required: parsed.purposeJustificationRequired,
    ...(parsed.purposeJustificationRequired && parsed.purposeJustificationPrompt ? { purpose_justification_prompt: parsed.purposeJustificationPrompt } : {}),
  };
}

const policyOrFail = (raw: Raw) => serializePolicy(raw) ?? (() => { throw new ApiError(502, 'Cloudflare did not return the policy'); })();
const ruleCount = (set: { include: unknown[]; exclude: unknown[]; require: unknown[] }) => set.include.length + set.exclude.length + set.require.length;

export async function createPolicy(ctx: AccountContext, actor: Actor, input: AccessPolicyInput): Promise<AccessPolicy> {
  const parsed = AccessPolicySchema.parse(input);
  return auditedWrite(
    { actor, action: 'access.policy.create', targetScope: scope(ctx), summary: `Created Access policy ${parsed.name} (${parsed.decision}, ${ruleCount(parsed)} rules)`, secret: ctx.auth.secret },
    async () => policyOrFail(await send(ctx, 'POST', '/policies', policyBody(parsed))),
  );
}

export async function updatePolicy(ctx: AccountContext, actor: Actor, policyId: string, input: AccessPolicyInput): Promise<AccessPolicy> {
  const parsed = AccessPolicySchema.parse(input);
  const current = await readOne(ctx, `/policies${id(policyId)}`, 'Access policy');
  return auditedWrite(
    { actor, action: 'access.policy.update', targetScope: scope(ctx), summary: `Updated Access policy ${parsed.name} (${parsed.decision}, ${ruleCount(parsed)} rules)`, secret: ctx.auth.secret },
    async () => policyOrFail(await send(ctx, 'PUT', `/policies${id(policyId)}`, policyBody(parsed, current))),
  );
}

export async function deletePolicy(ctx: AccountContext, actor: Actor, policyId: string): Promise<void> {
  const current = await readOne(ctx, `/policies${id(policyId)}`, 'Access policy');
  await auditedWrite(
    { actor, action: 'access.policy.delete', targetScope: scope(ctx), summary: `Deleted Access policy ${str(current.name) ?? policyId}`, secret: ctx.auth.secret },
    () => send(ctx, 'DELETE', `/policies${id(policyId)}`),
  );
}

export function serializeGroup(raw: Raw): AccessGroup | null {
  const groupId = str(raw.id);
  if (!groupId) return null;
  return {
    id: groupId, name: str(raw.name) ?? groupId, ...ruleSet(raw), isDefault: raw.is_default === true,
    createdAt: str(raw.created_at), updatedAt: str(raw.updated_at),
  };
}

export async function listGroups(ctx: AccountContext): Promise<AccessGroup[]> {
  return (await listAll(ctx, '/groups')).map(serializeGroup).filter((group): group is AccessGroup => group !== null);
}

const groupOrFail = (raw: Raw) => serializeGroup(raw) ?? (() => { throw new ApiError(502, 'Cloudflare did not return the group'); })();

export async function createGroup(ctx: AccountContext, actor: Actor, input: AccessGroupInput): Promise<AccessGroup> {
  const parsed = AccessGroupSchema.parse(input);
  return auditedWrite(
    { actor, action: 'access.group.create', targetScope: scope(ctx), summary: `Created Access group ${parsed.name} (${ruleCount(parsed)} rules)`, secret: ctx.auth.secret },
    async () => groupOrFail(await send(ctx, 'POST', '/groups', { name: parsed.name, ...rawRuleSet(parsed) })),
  );
}

export async function updateGroup(ctx: AccountContext, actor: Actor, groupId: string, input: AccessGroupInput): Promise<AccessGroup> {
  const parsed = AccessGroupSchema.parse(input);
  const current = await readOne(ctx, `/groups${id(groupId)}`, 'Access group');
  return auditedWrite(
    { actor, action: 'access.group.update', targetScope: scope(ctx), summary: `Updated Access group ${parsed.name} (${ruleCount(parsed)} rules)`, secret: ctx.auth.secret },
    async () => groupOrFail(await send(ctx, 'PUT', `/groups${id(groupId)}`, { name: parsed.name, ...rawRuleSet(parsed), is_default: current.is_default === true })),
  );
}

export async function deleteGroup(ctx: AccountContext, actor: Actor, groupId: string): Promise<void> {
  const current = await readOne(ctx, `/groups${id(groupId)}`, 'Access group');
  await auditedWrite(
    { actor, action: 'access.group.delete', targetScope: scope(ctx), summary: `Deleted Access group ${str(current.name) ?? groupId}`, secret: ctx.auth.secret },
    () => send(ctx, 'DELETE', `/groups${id(groupId)}`),
  );
}

// =======================================================================================
// Service tokens
// =======================================================================================

/** Never carries the client secret, whatever Cloudflare's answer holds. */
export function serializeServiceToken(raw: Raw): AccessServiceToken | null {
  const tokenId = str(raw.id);
  if (!tokenId) return null;
  return {
    id: tokenId, name: str(raw.name) ?? tokenId, clientId: str(raw.client_id) ?? '', duration: str(raw.duration),
    expiresAt: str(raw.expires_at), lastSeenAt: str(raw.last_seen_at), enabled: raw.enabled !== false,
    leakReportedAt: str(raw.leak_reported_at), createdAt: str(raw.created_at), updatedAt: str(raw.updated_at),
  };
}

const tokenOrFail = (raw: Raw) => serializeServiceToken(raw) ?? (() => { throw new ApiError(502, 'Cloudflare did not return the service token'); })();

function withSecret(raw: Raw): AccessServiceTokenWithSecret {
  const clientSecret = str(raw.client_secret);
  if (!clientSecret) throw new ApiError(502, 'Cloudflare did not return the client secret');
  return { token: tokenOrFail(raw), clientSecret };
}

export async function listServiceTokens(ctx: AccountContext): Promise<AccessServiceToken[]> {
  return (await listAll(ctx, '/service_tokens')).map(serializeServiceToken).filter((token): token is AccessServiceToken => token !== null);
}

export async function createServiceToken(ctx: AccountContext, actor: Actor, input: CreateAccessServiceTokenInput): Promise<AccessServiceTokenWithSecret> {
  const parsed = CreateAccessServiceTokenSchema.parse(input);
  return auditedWrite(
    { actor, action: 'access.token.create', targetScope: scope(ctx), summary: `Created Access service token ${parsed.name} (valid ${parsed.duration})`, secret: ctx.auth.secret },
    async () => withSecret(await send(ctx, 'POST', '/service_tokens', { name: parsed.name, duration: parsed.duration })),
  );
}

export async function updateServiceToken(ctx: AccountContext, actor: Actor, tokenId: string, input: UpdateAccessServiceTokenInput): Promise<AccessServiceToken> {
  const parsed = UpdateAccessServiceTokenSchema.parse(input);
  const current = await readOne(ctx, `/service_tokens${id(tokenId)}`, 'Service token');
  return auditedWrite(
    { actor, action: 'access.token.update', targetScope: scope(ctx), summary: `Updated Access service token ${str(current.name) ?? tokenId}: name ${parsed.name}${parsed.duration ? `, duration ${parsed.duration}` : ''}`, secret: ctx.auth.secret },
    async () => tokenOrFail(await send(ctx, 'PUT', `/service_tokens${id(tokenId)}`, { name: parsed.name, ...(parsed.duration ? { duration: parsed.duration } : {}) })),
  );
}

/** Extends the expiry by the token's duration, from now; the client secret stays. */
export async function refreshServiceToken(ctx: AccountContext, actor: Actor, tokenId: string): Promise<AccessServiceToken> {
  const current = await readOne(ctx, `/service_tokens${id(tokenId)}`, 'Service token');
  return auditedWrite(
    { actor, action: 'access.token.refresh', targetScope: scope(ctx), summary: `Extended Access service token ${str(current.name) ?? tokenId} by ${str(current.duration) ?? 'its duration'}`, secret: ctx.auth.secret },
    async () => tokenOrFail(await send(ctx, 'POST', `/service_tokens${id(tokenId)}/refresh`)),
  );
}

/** A new client secret; the old one keeps working for `graceHours` (0: revoked at once). */
export async function rotateServiceToken(ctx: AccountContext, actor: Actor, tokenId: string, graceHours: number): Promise<AccessServiceTokenWithSecret> {
  const current = await readOne(ctx, `/service_tokens${id(tokenId)}`, 'Service token');
  const previousExpires = graceHours > 0 ? new Date(Date.now() + graceHours * 3_600_000).toISOString() : undefined;
  return auditedWrite(
    {
      actor, action: 'access.token.rotate', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Rotated the client secret of Access service token ${str(current.name) ?? tokenId}${graceHours > 0 ? `, old secret valid for ${graceHours} h` : ', old secret revoked now'}`,
    },
    async () => withSecret(await send(ctx, 'POST', `/service_tokens${id(tokenId)}/rotate`, previousExpires ? { previous_client_secret_expires_at: previousExpires } : {})),
  );
}

export async function deleteServiceToken(ctx: AccountContext, actor: Actor, tokenId: string): Promise<void> {
  const current = await readOne(ctx, `/service_tokens${id(tokenId)}`, 'Service token');
  await auditedWrite(
    { actor, action: 'access.token.delete', targetScope: scope(ctx), summary: `Deleted Access service token ${str(current.name) ?? tokenId} (${str(current.client_id) ?? 'no client id'})`, secret: ctx.auth.secret },
    () => send(ctx, 'DELETE', `/service_tokens${id(tokenId)}`),
  );
}

// =======================================================================================
// Identity providers
// =======================================================================================

export function serializeIdp(raw: Raw): AccessIdentityProvider | null {
  const idpId = str(raw.id);
  if (!idpId) return null;
  const c = obj(raw.config);
  return {
    id: idpId, name: str(raw.name) ?? idpId, type: str(raw.type) ?? 'unknown',
    config: {
      clientId: str(c.client_id), directoryId: str(c.directory_id), supportGroups: c.support_groups === true,
      authUrl: str(c.auth_url), tokenUrl: str(c.token_url), certsUrl: str(c.certs_url), scopes: strings(c.scopes),
      pkceEnabled: c.pkce_enabled === true, emailClaimName: str(c.email_claim_name),
    },
    hasClientSecret: Boolean(str(c.client_secret)),
    scimEnabled: obj(raw.scim_config).enabled === true,
    readOnly: raw.read_only === true,
  };
}

const idpOrFail = (raw: Raw) => serializeIdp(raw) ?? (() => { throw new ApiError(502, 'Cloudflare did not return the identity provider'); })();

/** The config FlareHub edits for each type. */
function idpConfig(input: AccessIdpParsed): Raw {
  if (input.type === 'onetimepin') return {};
  const config: Raw = { client_id: input.clientId };
  if (input.type === 'azureAD') Object.assign(config, { directory_id: input.directoryId, support_groups: input.supportGroups === true });
  if (input.type === 'oidc') {
    Object.assign(config, { auth_url: input.authUrl, token_url: input.tokenUrl, certs_url: input.certsUrl, pkce_enabled: input.pkceEnabled === true });
    if (input.scopes?.length) config.scopes = input.scopes;
  }
  if ((input.type === 'oidc' || input.type === 'google') && input.emailClaimName) config.email_claim_name = input.emailClaimName;
  return config;
}

export async function listIdps(ctx: AccountContext): Promise<AccessIdentityProvider[]> {
  return (await listAll(ctx, '/identity_providers')).map(serializeIdp).filter((idp): idp is AccessIdentityProvider => idp !== null);
}

export async function createIdp(ctx: AccountContext, actor: Actor, input: AccessIdpInput): Promise<AccessIdentityProvider> {
  const parsed = CreateAccessIdpSchema.parse(input);
  const config = idpConfig(parsed);
  if (parsed.clientSecret) config.client_secret = parsed.clientSecret;
  return auditedWrite(
    { actor, action: 'access.idp.create', targetScope: scope(ctx), summary: `Added Access identity provider ${parsed.name} (${parsed.type})`, secret: ctx.auth.secret },
    () => withoutEcho([parsed.clientSecret], async () => idpOrFail(await send(ctx, 'POST', '/identity_providers', { name: parsed.name, type: parsed.type, config }))),
  );
}

/** PUT replaces the provider: the stored client secret, SCIM and other settings go back as Cloudflare returned them. */
export async function updateIdp(ctx: AccountContext, actor: Actor, idpId: string, input: AccessIdpInput): Promise<AccessIdentityProvider> {
  const parsed = UpdateAccessIdpSchema.parse(input);
  const current = await readOne(ctx, `/identity_providers${id(idpId)}`, 'Identity provider');
  if (current.type !== parsed.type) throw new ApiError(400, `This identity provider is ${current.type}; its type cannot be changed`);
  if (current.read_only === true) throw new ApiError(409, 'Cloudflare marks this identity provider read-only');
  const config: Raw = { ...obj(current.config), ...idpConfig(parsed) };
  if (parsed.clientSecret) config.client_secret = parsed.clientSecret;
  const scim = obj(current.scim_config);
  const { secret: _secret, scim_base_url: _url, ...scimSettings } = scim;
  const body: Raw = { name: parsed.name, type: parsed.type, config, ...(Object.keys(scim).length ? { scim_config: scimSettings } : {}) };
  return auditedWrite(
    {
      actor, action: 'access.idp.update', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Updated Access identity provider ${parsed.name} (${parsed.type})${parsed.clientSecret ? ', new client secret' : ''}`,
    },
    () => withoutEcho([parsed.clientSecret, str(obj(current.config).client_secret)], async () => idpOrFail(await send(ctx, 'PUT', `/identity_providers${id(idpId)}`, body))),
  );
}

export async function deleteIdp(ctx: AccountContext, actor: Actor, idpId: string): Promise<void> {
  const current = await readOne(ctx, `/identity_providers${id(idpId)}`, 'Identity provider');
  await auditedWrite(
    { actor, action: 'access.idp.delete', targetScope: scope(ctx), summary: `Deleted Access identity provider ${str(current.name) ?? idpId} (${str(current.type) ?? 'idp'})`, secret: ctx.auth.secret },
    () => send(ctx, 'DELETE', `/identity_providers${id(idpId)}`),
  );
}
