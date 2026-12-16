import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { and, eq, gt } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { Capability } from '@flarehub/shared';
import { config } from '../config';
import { db, sqlite } from '../db';
import { sessions } from '../db/schema';
import { generateRandomToken, sha256Hex } from '../crypto/vault';
import { hasCapability, loadPrincipal, type AuthPrincipal } from './rbac';
import { clientIp } from '../lib/http';

export const SESSION_COOKIE_NAME = 'flarehub_session';

export interface AppVariables {
  principal: AuthPrincipal;
  sessionId: string;
}

export async function createSession(
  c: Context,
  userId: string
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

export async function revokeCurrentSession(c: Context): Promise<void> {
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (rawToken) {
    await db.delete(sessions).where(eq(sessions.tokenHash, sha256Hex(rawToken)));
  }
  deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
}

export type SessionLookup =
  | { ok: true; sessionId: string; principal: AuthPrincipal }
  | { ok: false; reason: 'missing' | 'invalid' | 'disabled' };

/** Resolves the session cookie on a request into a principal without rejecting the request. */
export async function lookupSession(c: Context): Promise<SessionLookup> {
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (!rawToken) return { ok: false, reason: 'missing' };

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
    if (result.reason === 'invalid') {
      deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
      return c.json({ error: 'Session expired or invalid', code: 'session_expired' }, 401);
    }
    return c.json({ error: 'User disabled or not found', code: 'user_disabled' }, 401);
  }

  c.set('principal', result.principal);
  c.set('sessionId', result.sessionId);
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
