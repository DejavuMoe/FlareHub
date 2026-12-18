import { and, count, desc, eq, gt, isNull, or } from 'drizzle-orm';
import {
  ACCESS_TOKEN_LIMIT, ACCESS_TOKEN_PREFIX, type AccessTokenView, type CreateAccessTokenSchema, type CreatedAccessToken,
} from '@flarehub/shared';
import type { z } from 'zod';
import { generateRandomToken, sha256Hex } from '../crypto/vault';
import { db } from '../db';
import { personalAccessTokens } from '../db/schema';
import { ApiError } from '../lib/errors';
import { loadPrincipal, type AuthPrincipal } from './rbac';

/**
 * Personal access tokens: `Authorization: Bearer fhpat_…` for the CLI and scripts.
 *
 * A token is its creator acting through the REST API: it carries no permissions of its own, so every request is
 * checked against the user's live role bindings (a role taken away, or the user disabled, takes effect at once).
 * Only the SHA-256 of the secret is stored; the secret is shown once. What a token cannot do is decided by
 * `requireSession`: change the account's sign-in factors or mint further tokens.
 */

type TokenRow = typeof personalAccessTokens.$inferSelect;

const DAY_MS = 86_400_000;
/** `last_used_at` is written at most this often per token, so a busy script does not write on every request. */
const LAST_USED_GRANULARITY_MS = 60_000;
const BEARER = new RegExp(`^Bearer (${ACCESS_TOKEN_PREFIX}[A-Za-z0-9_-]{43})$`, 'i');

export function serializeAccessToken(row: TokenRow): AccessTokenView {
  return {
    id: row.id, name: row.name, tokenPrefix: row.tokenPrefix,
    expiresAt: row.expiresAt, lastUsedAt: row.lastUsedAt, createdAt: row.createdAt,
  };
}

const live = (now: number) => and(isNull(personalAccessTokens.revokedAt),
  or(isNull(personalAccessTokens.expiresAt), gt(personalAccessTokens.expiresAt, now)));

/** The user's tokens that still work, newest first. Revoked and expired ones are gone from the list (the audit log keeps them). */
export function listAccessTokens(userId: string): AccessTokenView[] {
  return db.select().from(personalAccessTokens)
    .where(and(eq(personalAccessTokens.userId, userId), live(Date.now())))
    .orderBy(desc(personalAccessTokens.createdAt)).all().map(serializeAccessToken);
}

export function createAccessToken(userId: string, input: z.output<typeof CreateAccessTokenSchema>): CreatedAccessToken {
  const now = Date.now();
  const held = db.select({ n: count() }).from(personalAccessTokens)
    .where(and(eq(personalAccessTokens.userId, userId), live(now))).get()?.n ?? 0;
  if (held >= ACCESS_TOKEN_LIMIT) {
    throw new ApiError(409, `You already hold ${ACCESS_TOKEN_LIMIT} access tokens; revoke one you no longer use first`);
  }
  const token = generateRandomToken(ACCESS_TOKEN_PREFIX);
  const row = db.insert(personalAccessTokens).values({
    id: crypto.randomUUID(), userId, name: input.name,
    tokenHash: sha256Hex(token), tokenPrefix: token.slice(0, ACCESS_TOKEN_PREFIX.length + 6),
    expiresAt: input.expiresInDays === null ? null : now + input.expiresInDays * DAY_MS, createdAt: now,
  }).returning().get();
  return { ...serializeAccessToken(row), token };
}

/** Revokes one of the user's live tokens; the revoked row, or null when there is none. */
export function revokeAccessToken(userId: string, id: string): TokenRow | null {
  return db.update(personalAccessTokens).set({ revokedAt: Date.now() })
    .where(and(eq(personalAccessTokens.userId, userId), eq(personalAccessTokens.id, id), isNull(personalAccessTokens.revokedAt)))
    .returning().get() ?? null;
}

/** Revokes every live token of the user (a password change does this); how many there were. */
export function revokeAllAccessTokens(userId: string): number {
  return db.update(personalAccessTokens).set({ revokedAt: Date.now() })
    .where(and(eq(personalAccessTokens.userId, userId), isNull(personalAccessTokens.revokedAt)))
    .returning({ id: personalAccessTokens.id }).all().length;
}

export function findAccessToken(id: string): TokenRow | null {
  return db.select().from(personalAccessTokens).where(eq(personalAccessTokens.id, id)).get() ?? null;
}

/** True when the header carries something shaped like a personal access token (valid or not). */
export function hasAccessTokenHeader(authorization: string | undefined): boolean {
  return /^Bearer\s+fhpat_/i.test(authorization ?? '');
}

export type AccessTokenLookup = { ok: true; token: TokenRow; principal: AuthPrincipal } | { ok: false };

/** Resolves `Authorization: Bearer fhpat_…` to the token and its user's live principal. */
export async function authenticateAccessToken(authorization: string | undefined): Promise<AccessTokenLookup> {
  const secret = BEARER.exec(authorization ?? '')?.[1];
  if (!secret) return { ok: false };
  const token = db.select().from(personalAccessTokens).where(eq(personalAccessTokens.tokenHash, sha256Hex(secret))).get();
  const now = Date.now();
  if (!token || token.revokedAt !== null || (token.expiresAt !== null && token.expiresAt <= now)) return { ok: false };
  const principal = await loadPrincipal(token.userId);
  if (!principal) return { ok: false };
  if (token.lastUsedAt === null || now - token.lastUsedAt >= LAST_USED_GRANULARITY_MS) {
    db.update(personalAccessTokens).set({ lastUsedAt: now }).where(eq(personalAccessTokens.id, token.id)).run();
  }
  return { ok: true, token, principal };
}
