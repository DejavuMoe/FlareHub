import type { Context } from 'hono';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { errors as joseErrors, type JWTPayload } from 'jose';
import { BUILTIN_ROLE_IDS, type SsoErrorCode, type SsoProvider, type SsoStatusView } from '@flarehub/shared';
import { config } from '../config';
import { db, sqlite } from '../db';
import { roles, userRoleBindings, userSsoIdentities, users } from '../db/schema';
import { recordAudit } from '../audit/logger';
import { generateRandomToken } from '../crypto/vault';
import { clientIp } from '../lib/http';
import { hashPassword, normalizeEmail } from './password';
import { createSession } from './session';
import type { SsoPolicy } from './sso-config';

/**
 * What both single sign-on methods share once the provider's token has been verified: find the FlareHub user the
 * identity belongs to (by its subject, then once by verified email), create one when that is allowed, refuse
 * disabled users, and open an ordinary session. Every sign-in, refusal, link and automatic account is audited;
 * tokens never are.
 */

/** Outbound requests to identity providers. Tests and the demo swap in their own fake provider. */
export type SsoFetch = (input: string, init?: RequestInit) => Promise<Response>;

const networkFetch: SsoFetch = (input, init) => fetch(input, init);
let transport: SsoFetch = networkFetch;
const resetHooks: Array<() => void> = [];

/** Every call to a provider gives up after this long, so a hung provider cannot hold a sign-in forever. */
const PROVIDER_TIMEOUT_MS = 10_000;

export function ssoFetch(input: string, init: RequestInit = {}): Promise<Response> {
  return transport(input, { ...init, signal: init.signal ?? AbortSignal.timeout(PROVIDER_TIMEOUT_MS) });
}

/** Replaces the provider transport (no argument restores the network) and forgets cached discovery and keys. */
export function setSsoFetch(fetcher?: SsoFetch): void {
  transport = fetcher ?? networkFetch;
  for (const reset of resetHooks) reset();
}

/** Lets a module drop what it cached from providers when the transport or the settings change. */
export function onSsoReset(reset: () => void): void {
  resetHooks.push(reset);
}

/** A sign-in that ends without a session; `reason` is English detail for the audit log and the server log. */
export class SsoRefusal extends Error {
  /** Set once the refusal has been written to the audit log. */
  audited = false;

  constructor(
    public code: SsoErrorCode,
    public reason: string
  ) {
    super(reason);
    this.name = 'SsoRefusal';
  }
}

/**
 * Turns a failure while verifying a token into a refusal: unreachable or broken key endpoints are the provider's
 * fault, anything else jose rejects (signature, issuer, audience, expiry, algorithm) is a bad token.
 */
export function tokenRefusal(err: unknown): SsoRefusal {
  if (err instanceof SsoRefusal) return err;
  if (err instanceof joseErrors.JOSEError) {
    if (err instanceof joseErrors.JWKSTimeout || err instanceof joseErrors.JWKSInvalid || err.code === 'ERR_JOSE_GENERIC') {
      return new SsoRefusal('provider_unreachable', `signing keys unavailable: ${err.message}`);
    }
    if (err instanceof joseErrors.JWTExpired) return new SsoRefusal('invalid_token', 'token expired');
    if (err instanceof joseErrors.JWTClaimValidationFailed) return new SsoRefusal('invalid_token', `claim "${err.claim}" rejected: ${err.reason}`);
    if (err instanceof joseErrors.JWSSignatureVerificationFailed) return new SsoRefusal('invalid_token', 'signature verification failed');
    if (err instanceof joseErrors.JWKSNoMatchingKey) return new SsoRefusal('invalid_token', 'no signing key matches the token');
    return new SsoRefusal('invalid_token', err.message);
  }
  return new SsoRefusal('provider_unreachable', err instanceof Error ? err.message : String(err));
}

/** Signature algorithms accepted in identity tokens: asymmetric only, so `none` and shared-secret HMAC never pass. */
export const ASYMMETRIC_ALGORITHMS = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA', 'Ed25519'];

/**
 * How provider signing keys are cached: kept for `cacheMaxAgeMs`; a token naming a key the cache does not have
 * fetches the key set again (that is how rotation is picked up), at most once per `cooldownMs`.
 */
export const JWKS_TIMING = { cacheMaxAgeMs: 10 * 60 * 1000, cooldownMs: 30 * 1000 };

/** Seconds of clock difference tolerated between FlareHub and the provider. */
export const CLOCK_TOLERANCE_S = 60;

/** An identity whose token has been verified. */
export interface VerifiedIdentity {
  provider: SsoProvider;
  issuer: string;
  subject: string;
  email: string | null;
  /** The provider vouches that the address belongs to the person. */
  emailVerified: boolean;
  claims: JWTPayload;
  /** The raw OIDC ID token, set only when it is needed to sign out of the provider later. */
  idToken?: string;
}

export function providerLabel(provider: SsoProvider): string {
  return provider === 'oidc' ? `OIDC (${config.sso.oidc?.name ?? 'SSO'})` : 'Cloudflare Access';
}

export function ssoStatus(): SsoStatusView {
  return {
    ...(config.sso.oidc ? { oidc: { name: config.sso.oidc.name } } : {}),
    access: Boolean(config.sso.access),
    ssoOnly: config.sso.ssoOnly,
  };
}

/** Values of a claim given as a dotted path (`groups`, `custom.groups`), as strings. */
function claimValues(claims: JWTPayload, path: string): string[] {
  let value: unknown = claims;
  for (const part of path.split('.')) {
    if (!value || typeof value !== 'object') return [];
    value = (value as Record<string, unknown>)[part];
  }
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
}

const BUILTIN_SHORT_NAMES: Record<string, string> = {
  viewer: BUILTIN_ROLE_IDS.VIEWER,
  operator: BUILTIN_ROLE_IDS.OPERATOR,
  admin: BUILTIN_ROLE_IDS.ADMIN,
};

/** The role id a configured role name stands for: a built-in short name, a role id or a role name. Never the Owner. */
export function resolveRole(name: string): { id: string; name: string } | null {
  const id = BUILTIN_SHORT_NAMES[name.toLowerCase()] ?? name;
  const row = db.select().from(roles).where(eq(roles.id, id)).get() ?? db.select().from(roles).where(eq(roles.name, name)).get();
  if (!row || row.id === BUILTIN_ROLE_IDS.OWNER) return null;
  return { id: row.id, name: row.name };
}

/**
 * The role a sign-in maps to: the first mapped claim value it carries (`value`), otherwise the default role. A null
 * role means none: no mapping matched and there is no default.
 */
export function mappedRole(policy: SsoPolicy, claims: JWTPayload): { role: string | null; value: string | null } {
  if (policy.roleClaim) {
    const values = new Set(claimValues(claims, policy.roleClaim));
    const match = policy.roleMap.find((entry) => values.has(entry.value));
    if (match) return { role: match.role, value: match.value };
  }
  return { role: policy.defaultRole, value: null };
}

/** Why a sign-in got the role it got, for the audit log. */
function mappingReason(policy: SsoPolicy, value: string | null): string {
  if (value !== null) return `${policy.roleClaim} contains "${value}"`;
  return policy.roleClaim ? `no mapped ${policy.roleClaim} value, default role` : 'default role';
}

function displayNameFor(claims: JWTPayload, email: string): string {
  for (const key of ['name', 'preferred_username', 'nickname']) {
    const value = claims[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 80);
  }
  return email.split('@')[0] || email;
}

function domainAllowed(policy: SsoPolicy, email: string): boolean {
  if (!policy.allowedDomains.length) return true;
  const domain = email.slice(email.lastIndexOf('@') + 1);
  return policy.allowedDomains.includes(domain);
}

/**
 * Access refusals of one identity are audited once per window: Access re-checks on every visit to the sign-in page.
 * An OIDC refusal follows a deliberate click and is always written.
 */
const REFUSAL_AUDIT_WINDOW_MS = 10 * 60 * 1000;
const recentRefusals = new Map<string, number>();

export async function auditRefusal(
  c: Context,
  provider: SsoProvider,
  refusal: SsoRefusal,
  who: { email?: string | null; subject?: string | null; userId?: string | null } = {}
): Promise<void> {
  const now = Date.now();
  const key = `${provider}|${who.subject ?? clientIp(c) ?? ''}|${refusal.code}`;
  const last = recentRefusals.get(key);
  refusal.audited = true;
  if (provider === 'access' && last && now - last < REFUSAL_AUDIT_WINDOW_MS) return;
  for (const [k, at] of recentRefusals) if (now - at >= REFUSAL_AUDIT_WINDOW_MS) recentRefusals.delete(k);
  recentRefusals.set(key, now);
  const name = who.email ?? (who.subject ? `subject ${who.subject}` : 'an unidentified user');
  await recordAudit({
    actorUserId: who.userId ?? null,
    action: 'auth.sso',
    targetScope: 'global',
    summary: `${providerLabel(provider)} sign-in refused for ${name}: ${refusal.reason}`,
    status: 'denied',
    ip: clientIp(c),
  });
}

/** Forgets which refusals were audited lately (tests). */
export function forgetSsoRefusals(): void {
  recentRefusals.clear();
}

type UserRow = typeof users.$inferSelect;

/**
 * Finds or creates the FlareHub user of a verified identity and signs them in. Throws `SsoRefusal` (already
 * audited) when the identity may not sign in.
 */
export async function signInWithIdentity(c: Context, identity: VerifiedIdentity, policy: SsoPolicy): Promise<{ userId: string }> {
  const label = providerLabel(identity.provider);
  const email = identity.email ? normalizeEmail(identity.email) : null;
  const ip = clientIp(c);
  const refuse = async (code: SsoErrorCode, reason: string, userId?: string | null) => {
    const refusal = new SsoRefusal(code, reason);
    await auditRefusal(c, identity.provider, refusal, { email, subject: identity.subject, userId });
    return refusal;
  };

  const sameIdentity = and(
    eq(userSsoIdentities.provider, identity.provider),
    eq(userSsoIdentities.issuer, identity.issuer),
    eq(userSsoIdentities.subject, identity.subject)
  );
  const linked = db.select().from(userSsoIdentities).where(sameIdentity).get();

  // The domain rule holds for every sign-in, so narrowing it later also shuts out identities linked before.
  if (policy.allowedDomains.length) {
    if (!email) throw await refuse('email_unverified', 'the provider sent no email address', linked?.userId);
    if (!domainAllowed(policy, email)) throw await refuse('domain_not_allowed', `email domain is not in the allowed list`, linked?.userId);
  }

  let user: UserRow | undefined;
  let provisioned = false;
  if (linked) {
    user = db.select().from(users).where(eq(users.id, linked.userId)).get();
    if (!user) throw await refuse('not_provisioned', 'the linked user no longer exists');
  } else {
    if (!email) throw await refuse('email_unverified', 'the provider sent no email address');
    if (!identity.emailVerified) throw await refuse('email_unverified', 'the provider did not mark the email address as verified');
    user = db.select().from(users).where(eq(users.email, email)).get();
    if (user) {
      const other = db
        .select({ id: userSsoIdentities.id })
        .from(userSsoIdentities)
        .where(and(eq(userSsoIdentities.userId, user.id), eq(userSsoIdentities.provider, identity.provider), eq(userSsoIdentities.issuer, identity.issuer)))
        .get();
      // The account already belongs to another person at this provider: the email moved, or was reused.
      if (other) throw await refuse('identity_conflict', `${user.email} is already linked to another ${label} identity`, user.id);
      if (user.status !== 'active') throw await refuse('account_disabled', 'the user is disabled', user.id);
      const linkedNow = linkIdentity(user.id, identity, email);
      if (!linkedNow) throw await refuse('identity_conflict', 'the identity was linked by a concurrent sign-in', user.id);
      await recordAudit({
        actorUserId: user.id,
        action: 'auth.sso.link',
        targetScope: 'global',
        summary: `${label} identity linked to ${user.email} by verified email`,
        status: 'ok',
        ip,
      });
    } else {
      if (!policy.autoProvision) throw await refuse('not_provisioned', 'no FlareHub user has this email address and automatic accounts are off');
      const mapped = mappedRole(policy, identity.claims);
      if (!mapped.role) throw await refuse('no_role', `no role for a new account: ${mappingReason(policy, null)} is none`);
      const role = resolveRole(mapped.role);
      if (!role) throw await refuse('sso_misconfigured', `role "${mapped.role}" for new accounts does not exist`);
      user = await provisionUser(identity, email, role.id, policy.syncRoles);
      provisioned = true;
      if (!user) throw await refuse('identity_conflict', 'the email address was taken by a concurrent sign-in');
      await recordAudit({
        actorUserId: user.id,
        action: 'auth.sso.provision',
        targetScope: 'global',
        summary: `User ${email} created by ${label} sign-in with role ${role.name} (global)`,
        status: 'ok',
        ip,
      });
    }
  }

  if (user.status !== 'active') throw await refuse('account_disabled', 'the user is disabled', user.id);

  // The Owner's access never depends on a provider; a new account already got its role above.
  if (policy.syncRoles && !user.isOwner && !provisioned) {
    const mapped = mappedRole(policy, identity.claims);
    const role = mapped.role ? resolveRole(mapped.role) : null;
    if (mapped.role && !role) throw await refuse('sso_misconfigured', `role "${mapped.role}" does not exist`, user.id);
    const change = syncManagedRole(user.id, identity.provider, role?.id ?? null);
    if (change) {
      await recordAudit({
        actorUserId: user.id,
        action: 'auth.sso.role',
        targetScope: 'global',
        summary: `Role of ${user.email} synced from ${label}: ${change.from.join(', ') || 'none'} → ${role?.name ?? 'none'} (global; ${mappingReason(policy, mapped.value)})`,
        status: 'ok',
        ip,
      });
    }
    // Taken out of every mapped group with no default role: the provider no longer grants any access here.
    if (!role) throw await refuse('no_role', `no role: ${mappingReason(policy, null)} is none`, user.id);
  }

  db.update(userSsoIdentities)
    .set({ lastLoginAt: Date.now(), ...(email ? { email } : {}) })
    .where(sameIdentity)
    .run();
  await createSession(c, user.id, { oidcIdToken: identity.idToken });
  await recordAudit({
    actorUserId: user.id,
    action: 'auth.login',
    targetScope: 'global',
    summary: `User ${user.email} signed in with ${label}`,
    status: 'ok',
    ip,
  });
  return { userId: user.id };
}

/** Links an identity to a user; false when the identity or the user's slot for this provider was taken meanwhile. */
function linkIdentity(userId: string, identity: VerifiedIdentity, email: string): boolean {
  try {
    db.insert(userSsoIdentities)
      .values({
        id: randomUUID(),
        userId,
        provider: identity.provider,
        issuer: identity.issuer,
        subject: identity.subject,
        email,
        createdAt: Date.now(),
        lastLoginAt: null,
      })
      .run();
    return true;
  } catch {
    return false;
  }
}

/**
 * Makes the user's SSO-managed global binding grant `roleId` (none when null), leaving bindings granted by hand alone.
 * Returns the role names it replaced when anything changed, null when the binding already matched.
 */
function syncManagedRole(userId: string, provider: SsoProvider, roleId: string | null): { from: string[] } | null {
  return sqlite.transaction(() => {
    const managed = db
      .select({ id: userRoleBindings.id, roleId: userRoleBindings.roleId, managedBy: userRoleBindings.managedBy, roleName: roles.name })
      .from(userRoleBindings)
      .innerJoin(roles, eq(userRoleBindings.roleId, roles.id))
      .where(and(eq(userRoleBindings.userId, userId), eq(userRoleBindings.scopeType, 'global'), isNotNull(userRoleBindings.managedBy)))
      .all();
    if (managed.length === 1 && managed[0]!.roleId === roleId) {
      // Same role, now kept by the provider this sign-in came through.
      if (managed[0]!.managedBy !== provider) db.update(userRoleBindings).set({ managedBy: provider }).where(eq(userRoleBindings.id, managed[0]!.id)).run();
      return null;
    }
    if (!managed.length && !roleId) return null;
    if (managed.length) db.delete(userRoleBindings).where(inArray(userRoleBindings.id, managed.map((row) => row.id))).run();
    if (roleId) {
      db.insert(userRoleBindings)
        .values({ id: randomUUID(), userId, roleId, scopeType: 'global', scopeId: null, createdAt: Date.now(), managedBy: provider })
        .run();
    }
    return { from: managed.map((row) => row.roleName) };
  }).immediate();
}

/**
 * Creates an active user with one global binding and the identity already linked. The password is a random secret
 * nobody knows: the account signs in through single sign-on until an admin or the user sets one up otherwise. With
 * synced roles the binding is marked as the provider's, so later sign-ins keep it in step.
 */
async function provisionUser(identity: VerifiedIdentity, email: string, roleId: string, managed: boolean): Promise<UserRow | undefined> {
  const passwordHash = await hashPassword(generateRandomToken());
  const userId = randomUUID();
  const now = Date.now();
  const created = sqlite.transaction(() => {
    if (db.select({ id: users.id }).from(users).where(eq(users.email, email)).get()) return false;
    db.insert(users)
      .values({
        id: userId,
        email,
        displayName: displayNameFor(identity.claims, email),
        passwordHash,
        status: 'active',
        isOwner: false,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    db.insert(userRoleBindings)
      .values({ id: randomUUID(), userId, roleId, scopeType: 'global', scopeId: null, createdAt: now, managedBy: managed ? identity.provider : null })
      .run();
    db.insert(userSsoIdentities)
      .values({
        id: randomUUID(),
        userId,
        provider: identity.provider,
        issuer: identity.issuer,
        subject: identity.subject,
        email,
        createdAt: now,
        lastLoginAt: null,
      })
      .run();
    return true;
  });
  try {
    if (!created()) return undefined;
  } catch {
    // The identity was linked by a concurrent sign-in.
    return undefined;
  }
  return db.select().from(users).where(eq(users.id, userId)).get();
}
