import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { and, eq, gt } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { Capability } from '@flarehub/shared';
import { config } from '../config';
import { db } from '../db';
import { sessions } from '../db/schema';
import { generateRandomToken, sha256Hex } from '../crypto/vault';
import { hasCapability, loadPrincipal, type AuthPrincipal } from './rbac';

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
    ip: c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || null,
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

export const requireAuth: MiddlewareHandler<{ Variables: AppVariables }> = async (c, next) => {
  const rawToken = getCookie(c, SESSION_COOKIE_NAME);
  if (!rawToken) {
    return c.json({ error: 'Unauthorized' }, 401);
  }

  const now = Date.now();
  const rows = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256Hex(rawToken)), gt(sessions.expiresAt, now)))
    .limit(1);

  const session = rows[0];
  if (!session) {
    deleteCookie(c, SESSION_COOKIE_NAME, { path: '/' });
    return c.json({ error: 'Session expired or invalid' }, 401);
  }

  const principal = await loadPrincipal(session.userId);
  if (!principal) {
    return c.json({ error: 'User disabled or not found' }, 401);
  }

  c.set('principal', principal);
  c.set('sessionId', session.id);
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
