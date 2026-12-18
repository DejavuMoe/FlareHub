import { authLocked, clearAuthFailures, noteAuthFailure } from '../auth/login-limiter';
import { Hono } from 'hono';
import { and, count, eq } from 'drizzle-orm';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import {
  BootstrapRequestSchema, BUILTIN_ROLE_IDS, ChangePasswordSchema, formatted, LoginSchema, type AccessTokenIdentity, type AuthStatusView,
  type ChangePasswordResult,
  type LogoutResult, type MeResponse, type PasskeyView, type TotpSetupView,
} from '@flarehub/shared';
import { config } from '../config';
import { db, sqlite } from '../db';
import { userPasskeys, userRoleBindings, users } from '../db/schema';
import { recordAudit } from '../audit/logger';
import { loadPrincipal, serializePrincipal } from '../auth/rbac';
import { createSession, currentSessionIdToken, lookupSession, requireAuth, requireSession, revokeCurrentSession, revokeUserSessions } from '../auth/session';
import { oidcLogoutUrl } from '../auth/oidc';
import { findAccessToken, revokeAllAccessTokens } from '../auth/access-tokens';
import { revokeAllMcpTokens } from '../mcp/tokens';
import {
  buildTotp,
  decryptTotpSecret,
  encryptTotpSecret,
  forgetTotpCounter,
  generateTotpSecret,
  verifyTotpCode,
} from '../auth/totp';
import { consumeChallenge, storeChallenge } from '../auth/challenge-store';
import { hashPassword, normalizeEmail, verifyPassword } from '../auth/password';
import { clientIp, errorMessage, fieldError, jsonBody, type AppEnv } from '../lib/http';
import { ssoStatus } from '../auth/sso';
import { ACCESS_ASSERTION_HEADER, ACCESS_LOGOUT_PATH } from '../auth/cf-access';
import { accessSignIn } from './sso';

function countUsers(): number {
  const row = db.select({ n: count() }).from(users).get();
  return row?.n ?? 0;
}

// A fixed argon2id hash so unknown emails cost the same as wrong passwords (timing parity).
let dummyHash: Promise<string> | null = null;
function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(`flarehub-dummy-${randomUUID()}`);
  return dummyHash;
}

const TOO_MANY_ATTEMPTS = { error: 'Too many failed attempts, try again later', code: 'too_many_attempts' } as const;
const SSO_ONLY = { error: 'Password and passkey sign-in are turned off: use single sign-on', code: 'sso_only' } as const;

/** With FLAREHUB_SSO_ONLY, only the Owner keeps password and passkey sign-in: the way back in when SSO breaks. */
function localSignInRefused(user: { isOwner: boolean }): boolean {
  return config.sso.ssoOnly && !user.isOwner;
}

/**
 * Optional first-run guard: when FLAREHUB_SETUP_TOKEN is set, bootstrap requires the same value
 * in the `x-setup-token` header or the `setupToken` body field. Unset (the default) keeps
 * out-of-the-box web setup working on a fresh install.
 */
export function setupTokenRequired(): boolean {
  return Boolean(process.env.FLAREHUB_SETUP_TOKEN);
}

export function isValidSetupToken(provided: string | null | undefined): boolean {
  const expected = process.env.FLAREHUB_SETUP_TOKEN;
  if (!expected) return true;
  if (!provided) return false;
  // Compare fixed-length digests so the check is constant-time regardless of input length.
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}


const TotpCodeSchema = z.object({ code: formatted('totp') });
const TotpDisableSchema = z
  .object({
    code: formatted('totp').optional(),
    password: z.string().min(1).optional(),
  })
  .refine((v) => v.code || v.password, { message: 'Provide the current TOTP code or your password' });

const PasskeyRegisterVerifySchema = z.object({
  response: z.custom<RegistrationResponseJSON>((v) => typeof v === 'object' && v !== null),
  name: z.string().trim().min(1).max(80).optional(),
});
const PasskeyLoginOptionsSchema = z.object({ email: z.string().email().optional() });
const PasskeyLoginVerifySchema = z.object({
  response: z.custom<AuthenticationResponseJSON>((v) => typeof v === 'object' && v !== null),
});

function parseTransports(json: string | null): AuthenticatorTransport[] | undefined {
  if (!json) return undefined;
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as AuthenticatorTransport[]) : undefined;
  } catch {
    return undefined;
  }
}

export const authRoutes = new Hono<AppEnv>()
  .get('/status', async (c) => {
    const needsBootstrap = countUsers() === 0;
    const session = await lookupSession(c);
    // Behind Cloudflare Access, a valid assertion signs the visitor in straight away.
    const access = !session.ok && !needsBootstrap ? await accessSignIn(c) : null;
    const user = session.ok ? serializePrincipal(session.principal) : access?.ok ? await principalPayload(access.userId) : null;
    return c.json({
      needsBootstrap,
      setupTokenRequired: needsBootstrap && setupTokenRequired(),
      authenticated: Boolean(user),
      user: user ?? undefined,
      sso: ssoStatus(),
      ...(access && !access.ok ? { ssoError: access.code } : {}),
    } satisfies AuthStatusView);
  })

  .post('/bootstrap', jsonBody(BootstrapRequestSchema), async (c) => {
    const body = c.req.valid('json');
    if (countUsers() > 0) return c.json({ error: 'Flarehub is already initialized' }, 409);
    // The setup token is a secret like any other: guessing it is limited per address.
    if (authLocked({ ip: clientIp(c) })) return c.json(TOO_MANY_ATTEMPTS, 429);
    if (!isValidSetupToken(c.req.header('x-setup-token') ?? body.setupToken)) {
      if (setupTokenRequired()) noteAuthFailure({ ip: clientIp(c) });
      await recordAudit({
        action: 'auth.bootstrap',
        targetScope: 'global',
        summary: 'Bootstrap rejected: missing or invalid setup token',
        status: 'denied',
        ip: clientIp(c),
      });
      return c.json({ error: 'A valid setup token is required (FLAREHUB_SETUP_TOKEN)' }, 403);
    }

    const email = normalizeEmail(body.email);
    const passwordHash = await hashPassword(body.password);
    const userId = randomUUID();
    const now = Date.now();

    // Re-check inside a synchronous transaction so two concurrent bootstraps cannot both win.
    const created = sqlite.transaction(() => {
      if (countUsers() > 0) return false;
      db.insert(users)
        .values({
          id: userId,
          email,
          displayName: body.displayName?.trim() || email.split('@')[0] || email,
          passwordHash,
          isOwner: true,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        })
        .run();
      db.insert(userRoleBindings)
        .values({
          id: randomUUID(),
          userId,
          roleId: BUILTIN_ROLE_IDS.OWNER,
          scopeType: 'global',
          scopeId: null,
          createdAt: now,
        })
        .run();
      return true;
    })();
    if (!created) return c.json({ error: 'Flarehub is already initialized' }, 409);

    await createSession(c, userId);
    await recordAudit({
      actorUserId: userId,
      action: 'auth.bootstrap',
      targetScope: 'global',
      summary: `Owner account ${email} created`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ ok: true, user: await principalPayload(userId) }, 201);
  })

  .post('/login', jsonBody(LoginSchema), async (c) => {
    const body = c.req.valid('json');
    const email = normalizeEmail(body.email);
    const ip = clientIp(c);

    if (authLocked({ email, ip })) return c.json(TOO_MANY_ATTEMPTS, 429);

    const user = db.select().from(users).where(eq(users.email, email)).get();
    const passwordOk = await verifyPassword(body.password, user?.passwordHash ?? (await getDummyHash()));

    if (!user || !passwordOk || user.status !== 'active') {
      noteAuthFailure({ email, ip });
      await recordAudit({
        actorUserId: user?.id ?? null,
        action: 'auth.login',
        targetScope: 'global',
        summary: `Failed login for ${email}${user && user.status !== 'active' ? ' (disabled)' : ''}`,
        status: 'denied',
        ip,
      });
      return c.json({ error: 'Invalid email or password' }, 401);
    }
    if (localSignInRefused(user)) {
      await recordAudit({
        actorUserId: user.id, action: 'auth.login', targetScope: 'global',
        summary: `Password sign-in refused for ${email}: single sign-on only`, status: 'denied', ip,
      });
      return c.json(SSO_ONLY, 403);
    }

    if (user.totpEnabled && user.totpSecretEnc) {
      if (!body.totpCode) {
        return c.json({ error: 'TOTP code required', totpRequired: true }, 401);
      }
      const secret = decryptTotpSecret(user.id, user.totpSecretEnc);
      if (!verifyTotpCode(user.id, secret, user.email, body.totpCode)) {
        noteAuthFailure({ email, ip });
        await recordAudit({
          actorUserId: user.id,
          action: 'auth.login',
          targetScope: 'global',
          summary: `Invalid TOTP code for ${email}`,
          status: 'denied',
          ip,
        });
        return c.json({ error: 'Invalid TOTP code', totpRequired: true }, 401);
      }
    }

    clearAuthFailures(email);
    await createSession(c, user.id);
    await recordAudit({
      actorUserId: user.id,
      action: 'auth.login',
      targetScope: 'global',
      summary: `User ${email} signed in with password${user.totpEnabled ? ' + TOTP' : ''}`,
      status: 'ok',
      ip,
    });
    return c.json({ ok: true, user: await principalPayload(user.id) });
  })

  .post('/logout', async (c) => {
    const session = await lookupSession(c);
    // Read before the session row (and the ID token stored with it) is deleted.
    const idToken = session.ok ? currentSessionIdToken(c) : null;
    await revokeCurrentSession(c);
    if (session.ok) {
      await recordAudit({
        actorUserId: session.principal.userId,
        action: 'auth.logout',
        targetScope: 'global',
        summary: `User ${session.principal.email} signed out`,
        status: 'ok',
        ip: clientIp(c),
      });
    }
    // Signed in through OIDC: the provider's session ends too, or "Sign in with …" would let anyone at this browser back in.
    const oidcLogout = idToken && config.sso.oidc ? await oidcLogoutUrl(config.sso.oidc, idToken) : null;
    // Behind Access the next page load would sign the user in again: their Access session has to end too.
    const accessLogout = config.sso.access && c.req.header(ACCESS_ASSERTION_HEADER) ? ACCESS_LOGOUT_PATH : null;
    return c.json({ ok: true, ...(accessLogout ? { accessLogout } : {}), ...(oidcLogout ? { oidcLogout } : {}) } satisfies LogoutResult);
  })

  .get('/me', requireAuth, (c) => {
    const tokenId = c.get('accessTokenId');
    const token = tokenId ? findAccessToken(tokenId) : null;
    // `accessToken` tells a script which token it is using (the CLI's `whoami` and `logout --revoke`).
    const accessToken: AccessTokenIdentity | undefined = token ? { id: token.id, name: token.name, expiresAt: token.expiresAt } : undefined;
    return c.json({ user: serializePrincipal(c.get('principal')), ...(accessToken ? { accessToken } : {}) } satisfies MeResponse);
  })

  // ---- Password ---------------------------------------------------------------------------
  /**
   * Changes the caller's password. Every other session of the user is signed out and every personal access token and
   * MCP token is revoked: whoever may have learned the old password may also have made a token with it.
   */
  .post('/password', requireAuth, requireSession, jsonBody(ChangePasswordSchema), async (c) => {
    const principal = c.get('principal');
    const body = c.req.valid('json');
    const ip = clientIp(c);
    const user = db.select().from(users).where(eq(users.id, principal.userId)).get();
    if (!user) return c.json({ error: 'Not authenticated' }, 401);
    if (authLocked({ email: user.email, ip })) return c.json(TOO_MANY_ATTEMPTS, 429);
    if (!(await verifyPassword(body.currentPassword, user.passwordHash))) {
      noteAuthFailure({ email: user.email, ip });
      await recordAudit({
        actorUserId: user.id, action: 'auth.password_change', targetScope: 'global',
        summary: `Password change for ${user.email} rejected: wrong current password`, status: 'denied', ip,
      });
      return fieldError(c, 'currentPassword', 'wrongPassword', 'Current password is incorrect');
    }
    await db.update(users).set({ passwordHash: await hashPassword(body.newPassword), updatedAt: Date.now() }).where(eq(users.id, user.id));
    await revokeUserSessions(user.id);
    const revokedAccessTokens = revokeAllAccessTokens(user.id);
    const revokedMcpTokens = revokeAllMcpTokens(user.id);
    await createSession(c, user.id);
    await recordAudit({
      actorUserId: user.id, action: 'auth.password_change', targetScope: 'global',
      summary: `User ${user.email} changed their password; other sessions signed out, `
        + `${revokedAccessTokens} access token(s) and ${revokedMcpTokens} MCP token(s) revoked`,
      status: 'ok', ip,
    });
    return c.json({ ok: true, revokedAccessTokens, revokedMcpTokens } satisfies ChangePasswordResult);
  })

  // ---- TOTP 2FA --------------------------------------------------------------------------
  .post('/totp/setup', requireAuth, requireSession, async (c) => {
    const principal = c.get('principal');
    if (principal.totpEnabled) return c.json({ error: 'TOTP is already enabled' }, 409);

    const secret = generateTotpSecret();
    await db
      .update(users)
      .set({ totpSecretEnc: encryptTotpSecret(principal.userId, secret), updatedAt: Date.now() })
      .where(eq(users.id, principal.userId));

    const totp = buildTotp(secret, principal.email);
    return c.json({ secret, otpauthUrl: totp.toString() } satisfies TotpSetupView);
  })

  .post('/totp/enable', requireAuth, requireSession, jsonBody(TotpCodeSchema), async (c) => {
    const principal = c.get('principal');
    const { code } = c.req.valid('json');
    const user = db.select().from(users).where(eq(users.id, principal.userId)).get();
    if (!user?.totpSecretEnc) return c.json({ error: 'Call /totp/setup first' }, 400);
    if (user.totpEnabled) return c.json({ error: 'TOTP is already enabled' }, 409);

    const secret = decryptTotpSecret(user.id, user.totpSecretEnc);
    if (!verifyTotpCode(user.id, secret, user.email, code)) {
      return c.json({ error: 'Invalid TOTP code' }, 400);
    }
    await db.update(users).set({ totpEnabled: true, updatedAt: Date.now() }).where(eq(users.id, user.id));
    await recordAudit({
      actorUserId: user.id,
      action: 'auth.totp.enable',
      targetScope: 'global',
      summary: `TOTP 2FA enabled for ${user.email}`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ ok: true, totpEnabled: true });
  })

  .post('/totp/disable', requireAuth, requireSession, jsonBody(TotpDisableSchema), async (c) => {
    const principal = c.get('principal');
    const body = c.req.valid('json');
    const user = db.select().from(users).where(eq(users.id, principal.userId)).get();
    if (!user?.totpEnabled || !user.totpSecretEnc) return c.json({ error: 'TOTP is not enabled' }, 400);

    let ok = false;
    if (body.code) {
      ok = verifyTotpCode(user.id, decryptTotpSecret(user.id, user.totpSecretEnc), user.email, body.code);
    } else if (body.password) {
      ok = await verifyPassword(body.password, user.passwordHash);
    }
    if (!ok) return c.json({ error: 'Verification failed' }, 400);

    await db
      .update(users)
      .set({ totpEnabled: false, totpSecretEnc: null, updatedAt: Date.now() })
      .where(eq(users.id, user.id));
    forgetTotpCounter(user.id);
    await recordAudit({
      actorUserId: user.id,
      action: 'auth.totp.disable',
      targetScope: 'global',
      summary: `TOTP 2FA disabled for ${user.email}`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ ok: true, totpEnabled: false });
  })

  // ---- Passkeys (WebAuthn) ---------------------------------------------------------------
  .post('/passkey/register/options', requireAuth, requireSession, async (c) => {
    const principal = c.get('principal');
    const existing = db.select().from(userPasskeys).where(eq(userPasskeys.userId, principal.userId)).all();

    const options = await generateRegistrationOptions({
      rpName: config.rpName,
      rpID: config.rpId,
      userName: principal.email,
      userDisplayName: principal.displayName,
      userID: new TextEncoder().encode(principal.userId),
      attestationType: 'none',
      excludeCredentials: existing.map((p) => ({
        id: p.credentialId,
        transports: parseTransports(p.transportsJson),
      })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    });
    storeChallenge(c, 'register', options.challenge, principal.userId);
    return c.json(options);
  })

  .post('/passkey/register/verify', requireAuth, requireSession, jsonBody(PasskeyRegisterVerifySchema), async (c) => {
    const principal = c.get('principal');
    const body = c.req.valid('json');
    const pending = consumeChallenge(c, 'register');
    if (!pending || pending.userId !== principal.userId) {
      return c.json({ error: 'Registration challenge expired or missing' }, 400);
    }

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: pending.challenge,
        expectedOrigin: config.origin,
        expectedRPID: config.rpId,
        requireUserVerification: true,
      });
    } catch (err) {
      return c.json({ error: `Passkey registration failed: ${errorMessage(err)}` }, 400);
    }
    if (!verification.verified) return c.json({ error: 'Passkey registration could not be verified' }, 400);

    const { credential } = verification.registrationInfo;
    const id = randomUUID();
    const name = body.name ?? `Passkey ${new Date().toISOString().slice(0, 10)}`;
    await db.insert(userPasskeys).values({
      id,
      userId: principal.userId,
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter,
      transportsJson: credential.transports ? JSON.stringify(credential.transports) : null,
      name,
      createdAt: Date.now(),
    });
    await recordAudit({
      actorUserId: principal.userId,
      action: 'auth.passkey.register',
      targetScope: 'global',
      summary: `Passkey "${name}" registered for ${principal.email}`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ ok: true, passkey: { id, name } }, 201);
  })

  .post('/passkey/login/options', async (c) => {
    // Body is optional: without an email the browser offers discoverable credentials.
    let email: string | undefined;
    try {
      const raw = await c.req.json();
      const parsed = PasskeyLoginOptionsSchema.safeParse(raw);
      if (parsed.success && parsed.data.email) email = normalizeEmail(parsed.data.email);
    } catch {
      // no / non-JSON body
    }

    let allowCredentials: { id: string; transports?: AuthenticatorTransport[] }[] | undefined;
    if (email) {
      const user = db.select().from(users).where(eq(users.email, email)).get();
      if (user) {
        allowCredentials = db
          .select()
          .from(userPasskeys)
          .where(eq(userPasskeys.userId, user.id))
          .all()
          .map((p) => ({ id: p.credentialId, transports: parseTransports(p.transportsJson) }));
      }
    }

    const options = await generateAuthenticationOptions({
      rpID: config.rpId,
      allowCredentials,
      // Passkeys are a passwordless factor: demand user verification (PIN / biometrics).
      userVerification: 'required',
    });
    storeChallenge(c, 'login', options.challenge, null);
    return c.json(options);
  })

  .post('/passkey/login/verify', jsonBody(PasskeyLoginVerifySchema), async (c) => {
    const { response } = c.req.valid('json');
    const ip = clientIp(c);
    if (authLocked({ ip })) return c.json(TOO_MANY_ATTEMPTS, 429);
    const pending = consumeChallenge(c, 'login');
    if (!pending) return c.json({ error: 'Login challenge expired or missing' }, 400);

    const passkey = db.select().from(userPasskeys).where(eq(userPasskeys.credentialId, response.id)).get();
    if (!passkey) {
      noteAuthFailure({ ip });
      return c.json({ error: 'Unknown passkey' }, 401);
    }

    const user = db.select().from(users).where(eq(users.id, passkey.userId)).get();
    if (user?.status !== 'active') {
      noteAuthFailure({ ip });
      return c.json({ error: 'User disabled or not found' }, 401);
    }
    if (authLocked({ email: user.email })) return c.json(TOO_MANY_ATTEMPTS, 429);

    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: pending.challenge,
        expectedOrigin: config.origin,
        expectedRPID: config.rpId,
        credential: {
          id: passkey.credentialId,
          publicKey: Uint8Array.from(Buffer.from(passkey.publicKey, 'base64url')),
          counter: passkey.counter,
          transports: parseTransports(passkey.transportsJson),
        },
        requireUserVerification: true,
      });
    } catch (err) {
      noteAuthFailure({ email: user.email, ip });
      return c.json({ error: `Passkey authentication failed: ${errorMessage(err)}` }, 401);
    }
    if (!verification.verified) {
      noteAuthFailure({ email: user.email, ip });
      return c.json({ error: 'Passkey authentication failed' }, 401);
    }
    if (localSignInRefused(user)) {
      await recordAudit({
        actorUserId: user.id, action: 'auth.login', targetScope: 'global',
        summary: `Passkey sign-in refused for ${user.email}: single sign-on only`, status: 'denied', ip,
      });
      return c.json(SSO_ONLY, 403);
    }

    await db
      .update(userPasskeys)
      .set({ counter: verification.authenticationInfo.newCounter })
      .where(eq(userPasskeys.id, passkey.id));
    clearAuthFailures(user.email);
    await createSession(c, user.id);
    await recordAudit({
      actorUserId: user.id,
      action: 'auth.login',
      targetScope: 'global',
      summary: `User ${user.email} signed in with passkey "${passkey.name}"`,
      status: 'ok',
      ip,
    });
    return c.json({ ok: true, user: await principalPayload(user.id) });
  })

  .get('/passkeys', requireAuth, (c) => {
    const principal = c.get('principal');
    const rows = db.select().from(userPasskeys).where(eq(userPasskeys.userId, principal.userId)).all();
    return c.json({
      passkeys: rows.map((p): PasskeyView => ({
        id: p.id,
        name: p.name,
        transports: parseTransports(p.transportsJson) ?? [],
        createdAt: p.createdAt,
      })),
    });
  })

  .delete('/passkeys/:id', requireAuth, requireSession, async (c) => {
    const principal = c.get('principal');
    const id = c.req.param('id');
    const owned = and(eq(userPasskeys.id, id), eq(userPasskeys.userId, principal.userId));
    if (!db.select({ id: userPasskeys.id }).from(userPasskeys).where(owned).get()) {
      return c.json({ error: 'Passkey not found' }, 404);
    }
    db.delete(userPasskeys).where(owned).run();
    await recordAudit({
      actorUserId: principal.userId,
      action: 'auth.passkey.delete',
      targetScope: 'global',
      summary: `Passkey ${id} removed by ${principal.email}`,
      status: 'ok',
      ip: clientIp(c),
    });
    return c.json({ ok: true });
  });

async function principalPayload(userId: string) {
  const principal = await loadPrincipal(userId);
  return principal ? serializePrincipal(principal) : null;
}
