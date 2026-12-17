import { z } from 'zod';
import type { ProductUnavailable } from './hyperdrive';
import { keyed } from './validation';

/**
 * Secrets Store of an account (`/accounts/{account_id}/secrets_store`): account-level secrets that Workers, AI Gateway
 * and other services bind to. A value is write-only: Cloudflare never returns it, so FlareHub can set, replace and copy
 * a value but never show one.
 */

/** Services a secret can be made available to. */
export const SECRET_SCOPES = ['workers', 'ai_gateway', 'dex', 'access', 'containers', 'websearch', 'agents'] as const;
export type SecretScope = (typeof SECRET_SCOPES)[number];

/** Cloudflare's limit on a value: 64 KiB. */
export const SECRET_MAX_BYTES = 65_536;

const name = z.string().trim().min(1).max(255);
const comment = z.string().trim().max(1024);
const scopes = z.array(z.enum(SECRET_SCOPES)).min(1).max(SECRET_SCOPES.length).transform((list) => [...new Set(list)]);
/** Kept verbatim; measured in bytes as Cloudflare does. */
const value = z.string().min(1).refine((text) => new TextEncoder().encode(text).length <= SECRET_MAX_BYTES, { message: 'At most 64 KiB', ...keyed('tooBig') });

export const CreateSecretStoreSchema = z.object({ name }).strict();
export type CreateSecretStoreInput = z.input<typeof CreateSecretStoreSchema>;

export const CreateSecretSchema = z.object({ name, value, comment: comment.optional(), scopes }).strict();
export type CreateSecretInput = z.input<typeof CreateSecretSchema>;

/** Comment and scopes; at least one of them. */
export const UpdateSecretSchema = z.object({ comment: comment.optional(), scopes: scopes.optional() }).strict()
  .refine((input) => input.comment !== undefined || input.scopes !== undefined, { message: 'Nothing to update', ...keyed('nothingToUpdate') });
export type UpdateSecretInput = z.input<typeof UpdateSecretSchema>;

/** A new value for the secret; bindings pick it up without a redeploy. */
export const RotateSecretValueSchema = z.object({ value }).strict();
export type RotateSecretValueInput = z.input<typeof RotateSecretValueSchema>;

/** A copy of the secret, value included, under a new name. */
export const DuplicateSecretSchema = z.object({ name, comment: comment.optional(), scopes: scopes.optional() }).strict();
export type DuplicateSecretInput = z.input<typeof DuplicateSecretSchema>;

export interface SecretStore {
  id: string;
  name: string;
  createdOn: string | null;
  modifiedOn: string | null;
}

export interface StoredSecret {
  id: string;
  storeId: string;
  name: string;
  comment: string | null;
  /** null: the secret inherits its store's scopes. */
  scopes: SecretScope[] | null;
  status: 'pending' | 'active' | 'deleted';
  createdOn: string | null;
  modifiedOn: string | null;
}

export type SecretsStoreOverview = {
  available: true;
  stores: SecretStore[];
  /** Secrets in use and allowed across the account; null when Cloudflare did not say. */
  quota: { used: number; limit: number } | null;
} | ProductUnavailable;
