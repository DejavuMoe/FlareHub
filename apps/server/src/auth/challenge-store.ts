import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { config } from '../config';
import { generateRandomToken } from '../crypto/vault';

/**
 * Short-lived in-memory store for WebAuthn challenges. The browser holds only an opaque
 * handle in an httpOnly cookie; the challenge itself never leaves the server until it is
 * embedded in the options sent to the authenticator.
 */

export const WEBAUTHN_COOKIE_NAME = 'flarehub_webauthn';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

export type ChallengeKind = 'register' | 'login';

interface PendingChallenge {
  kind: ChallengeKind;
  challenge: string;
  userId: string | null;
  expiresAt: number;
}

const pending = new Map<string, PendingChallenge>();

function sweep(now: number): void {
  for (const [k, v] of pending) if (v.expiresAt <= now) pending.delete(k);
}

export function storeChallenge(c: Context, kind: ChallengeKind, challenge: string, userId: string | null): void {
  const now = Date.now();
  sweep(now);
  const handle = generateRandomToken('wac_');
  pending.set(handle, { kind, challenge, userId, expiresAt: now + CHALLENGE_TTL_MS });
  setCookie(c, WEBAUTHN_COOKIE_NAME, handle, {
    httpOnly: true,
    sameSite: 'Strict',
    secure: config.origin.startsWith('https://'),
    path: '/api/auth/passkey',
    maxAge: Math.floor(CHALLENGE_TTL_MS / 1000),
  });
}

/** Returns and invalidates the pending challenge for this request (single use). */
export function consumeChallenge(c: Context, kind: ChallengeKind): PendingChallenge | null {
  const handle = getCookie(c, WEBAUTHN_COOKIE_NAME);
  deleteCookie(c, WEBAUTHN_COOKIE_NAME, { path: '/api/auth/passkey' });
  if (!handle) return null;
  const entry = pending.get(handle);
  pending.delete(handle);
  if (!entry || entry.kind !== kind || entry.expiresAt <= Date.now()) return null;
  return entry;
}
