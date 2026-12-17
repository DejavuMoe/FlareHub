import { z } from 'zod';

/**
 * Personal access tokens: what a script or the `flarehub` CLI sends as `Authorization: Bearer fhpat_…` to call the
 * REST API as the user who created the token, with that user's live role and scope. Shown once, stored as a hash.
 */

export const ACCESS_TOKEN_PREFIX = 'fhpat_';
/** Lifetimes the settings page offers; the API takes any whole number of days up to the maximum, or none. */
export const ACCESS_TOKEN_EXPIRY_DAYS = [7, 30, 90, 365] as const;
export const ACCESS_TOKEN_MAX_DAYS = 3650;
/** Live (not revoked) tokens one user may hold. */
export const ACCESS_TOKEN_LIMIT = 50;

export const CreateAccessTokenSchema = z.object({
  name: z.string().trim().min(1).max(100),
  /** Days until the token stops working; null keeps it until it is revoked. */
  expiresInDays: z.number().int().min(1).max(ACCESS_TOKEN_MAX_DAYS).nullable().default(90),
}).strict();

export type CreateAccessTokenInput = z.input<typeof CreateAccessTokenSchema>;

/** A token as listed: never the secret, only its first characters so the owner can tell tokens apart. */
export interface AccessTokenView {
  id: string;
  name: string;
  tokenPrefix: string;
  expiresAt: number | null;
  lastUsedAt: number | null;
  createdAt: number;
}

/** The answer to creating a token: the secret, this once. */
export interface CreatedAccessToken extends AccessTokenView {
  token: string;
}

/** How the caller of `/api/auth/me` signed in, when it was with a token. */
export interface AccessTokenIdentity {
  id: string;
  name: string;
  expiresAt: number | null;
}
