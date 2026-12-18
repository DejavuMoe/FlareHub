import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { and, eq, gt } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { Capability } from '@flarehub/shared';
import { config } from '../config';
import { db, sqlite } from '../db';
import { sessions, sessionIdTokenAad } from '../db/schema';
import { decryptSecret, encryptSecret, generateRandomToken, sha256Hex } from '../crypto/vault';
import { hasCapability, loadPrincipal, type AuthPrincipal } from './rbac';
import { authenticateAccessToken, hasAccessTokenHeader } from './access-tokens';
import { clientIp } from '../lib/http';
import { requestContext } from '../lib/log';

export const SESSION_COOKIE_NAME = 'flarehub_session';

export interface AppVariables {
  principal: AuthPrincipal;
  sessionId: string;
  /** Set when the request was authenticated with a personal access token instead of the session cookie. */
  accessTokenId?: string;
}

/**
 * Opens a session and sets its cookie. `oidcIdToken` is kept (encrypted, deleted with the session) when the session
 * comes from an OIDC sign-in whose provider can be signed out of: it is the `id_token_hint` at logout.
 */
export async function createSession(
  c: Context,
  userId: string,
  options: { oidcIdToken?: string } = {}
): Promise<{ sessionId: string; expiresAt: number }> {
  const rawToken = generateRandomToken('fhs_');
  const tokenHash = sha256Hex(rawToken);
  const now = Date.now();
  const expiresAt = now + config.sessionTtlMs;
  const sessionId = randomUUID();

  await db.insert(sessions).values({
    id: sessionId,
    userId,
    tokenHash,
    expiresAt,
    ip: clientIp(c),
    userAgent: c.req.header('user-agent') || null,
    createdAt: now,
    oidcIdTokenEnc: options.oidcIdToken ? encryptSecret(options.oidcIdToken, sessionIdTokenAad(sessionId)) : null,
  });

  setCookie(c, SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: config.origin.startsWith('https://'),
    path: '/',
    maxAge: Math.floor(config.sessionTtlMs / 1000),
  });

  return { sessionId, expiresAt };
}

/** The OIDC ID token stored with the request's session, if any (null when it cannot be decrypted). */
export function currentSessionIdToken(c: Context): string | null {
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (!rawToken) return null;
  const row = db
    .select({ id: sessions.id, oidcIdTokenEnc: sessions.oidcIdTokenEnc })
    .from(sessions)
    .where(eq(sessions.tokenHash, sha256Hex(rawToken)))
    .get();
  if (!row?.oidcIdTokenEnc) return null;
  try {
    return decryptSecret(row.oidcIdTokenEnc, sessionIdTokenAad(row.id));
  } catch {
    return null;
  }
}

export async function revokeCurrentSession(c: Context): Promise<void> {
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (rawToken) {
    await db.delete(sessions).where(eq(sessions.tokenHash, sha256Hex(rawToken)));
  }
  deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
}

export type SessionLookup =
  | { ok: true; sessionId: string; principal: AuthPrincipal; accessTokenId?: string }
  | { ok: false; reason: 'missing' | 'invalid' | 'disabled' | 'token_invalid' };

/**
 * Resolves the session cookie on a request into a principal without rejecting the request. A request without the
 * cookie may instead carry a personal access token (`Authorization: Bearer fhpat_…`, see ./access-tokens).
 */
export async function lookupSession(c: Context): Promise<SessionLookup> {
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (!rawToken) {
    const authorization = c.req.header('authorization');
    if (!hasAccessTokenHeader(authorization)) return { ok: false, reason: 'missing' };
    const found = await authenticateAccessToken(authorization);
    if (!found.ok) return { ok: false, reason: 'token_invalid' };
    const context = requestContext.getStore();
    if (context) context.accessTokenId = found.token.id;
    return { ok: true, sessionId: `token:${found.token.id}`, principal: found.principal, accessTokenId: found.token.id };
  }

  const rows = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256Hex(rawToken)), gt(sessions.expiresAt, Date.now())))
    .limit(1);

  const session = rows[0];
  if (!session) return { ok: false, reason: 'invalid' };

  const principal = await loadPrincipal(session.userId);
  if (!principal) return { ok: false, reason: 'disabled' };

  return { ok: true, sessionId: session.id, principal };
}

/** Deletes every session of a user (e.g. after disabling the account). */
export async function revokeUserSessions(userId: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.userId, userId));
}

/** Removes expired sessions; returns how many were deleted. */
export function purgeExpiredSessions(): number {
  return sqlite.run('DELETE FROM sessions WHERE expires_at < ?', [Date.now()]).changes;
}

export const requireAuth: MiddlewareHandler<{ Variables: AppVariables }> = async (c, next) => {
  const result = await lookupSession(c);
  if (!result.ok) {
    if (result.reason === 'missing') return c.json({ error: 'Unauthorized', code: 'unauthenticated' }, 401);
    if (result.reason === 'token_invalid') {
      return c.json({ error: 'Access token is invalid, expired or revoked', code: 'token_invalid' }, 401, { 'WWW-Authenticate': 'Bearer' });
    }
    if (result.reason === 'invalid') {
      deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
      return c.json({ error: 'Session expired or invalid', code: 'session_expired' }, 401);
    }
    return c.json({ error: 'User disabled or not found', code: 'user_disabled' }, 401);
  }

  c.set('principal', result.principal);
  c.set('sessionId', result.sessionId);
  if (result.accessTokenId) c.set('accessTokenId', result.accessTokenId);
  await next();
};

/**
 * After `requireAuth`: refuses requests made with a personal access token. Guards what a leaked token must not be
 * able to do on top of the user's role: change the account's password or second factors, and mint more tokens.
 */
export const requireSession: MiddlewareHandler<{ Variables: AppVariables }> = async (c, next) => {
  if (c.get('accessTokenId')) {
    return c.json({ error: 'This needs a signed-in browser session; access tokens cannot do it', code: 'session_required' }, 403);
  }
  await next();
};

export function requireCapability(
  capability: Capability
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (c, next) => {
    const principal = c.get('principal');
    if (!principal || !hasCapability(principal, capability)) {
      return c.json({ error: `Forbidden: missing capability '${capability}'` }, 403);
    }
    await next();
  };
}
