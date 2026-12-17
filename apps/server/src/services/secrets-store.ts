import type {
  CreateSecretInput, CreateSecretStoreInput, DuplicateSecretInput, RotateSecretValueInput, SecretScope, SecretStore, SecretsStoreOverview, StoredSecret,
  UpdateSecretInput,
} from '@flarehub/shared';
import {
  CreateSecretSchema, CreateSecretStoreSchema, DuplicateSecretSchema, RotateSecretValueSchema, SECRET_SCOPES, UpdateSecretSchema,
} from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import { unavailable, withoutEcho } from './dev-products';
import type { Actor } from './zone-context';

/**
 * Secrets Store (`/accounts/{account_id}/secrets_store`). A secret's value is write-only end to end: Cloudflare never
 * returns it, FlareHub sends it only on create and rotate, and no response, audit summary or error message repeats it.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const obj = (value: unknown): Raw | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null);
const STATUSES = ['pending', 'active', 'deleted'] as const;

export function serializeStore(raw: unknown): SecretStore | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  return { id, name: str(r.name) ?? id, createdOn: str(r.created), modifiedOn: str(r.modified) };
}

export function serializeSecret(raw: unknown): StoredSecret | null {
  const r = obj(raw);
  const id = r && str(r.id);
  if (!r || !id) return null;
  return {
    id,
    storeId: str(r.store_id) ?? '',
    name: str(r.name) ?? id,
    comment: str(r.comment),
    scopes: Array.isArray(r.scopes) ? r.scopes.filter((item): item is SecretScope => (SECRET_SCOPES as readonly unknown[]).includes(item)) : null,
    status: (STATUSES as readonly unknown[]).includes(r.status) ? (r.status as StoredSecret['status']) : 'active',
    createdOn: str(r.created),
    modifiedOn: str(r.modified),
  };
}

const base = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/secrets_store${suffix}`);
const storePath = (ctx: AccountContext, storeId: string, suffix = '') => base(ctx, `/stores/${encodeURIComponent(storeId)}${suffix}`);
const secretPath = (ctx: AccountContext, storeId: string, secretId: string, suffix = '') =>
  storePath(ctx, storeId, `/secrets/${encodeURIComponent(secretId)}${suffix}`);
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const PER_PAGE = 100;
const MAX_PAGES = 20;

async function listAll<T>(ctx: AccountContext, path: string, serialize: (raw: unknown) => T | null): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await cfFetch<unknown[]>(ctx.auth, path, { priority: ctx.priority, query: { page, per_page: PER_PAGE, order: 'name', direction: 'asc' } });
    const batch = Array.isArray(res.result) ? res.result : [];
    items.push(...batch.map(serialize).filter((item): item is T => item !== null));
    const info = res.result_info as { total_pages?: number } | undefined;
    if (batch.length < PER_PAGE || (info?.total_pages !== undefined && page >= info.total_pages)) break;
  }
  return items;
}

async function readQuota(ctx: AccountContext) {
  try {
    const secrets = obj(obj((await cfFetch<unknown>(ctx.auth, base(ctx, '/quota'), { priority: ctx.priority })).result)?.secrets);
    return secrets && typeof secrets.usage === 'number' && typeof secrets.quota === 'number' ? { used: secrets.usage, limit: secrets.quota } : null;
  } catch {
    return null;
  }
}

/** The account's stores and its secret quota, or why it cannot use Secrets Store. */
export async function secretsStoreOverview(ctx: AccountContext): Promise<SecretsStoreOverview> {
  try {
    const [stores, quota] = await Promise.all([listAll(ctx, base(ctx, '/stores'), serializeStore), readQuota(ctx)]);
    return { available: true, stores, quota };
  } catch (err) {
    return unavailable(ctx, err);
  }
}

function storeMissing(err: unknown): never {
  if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Secrets store not found');
  throw err;
}

export async function createStore(ctx: AccountContext, actor: Actor, input: CreateSecretStoreInput): Promise<SecretStore> {
  const parsed = CreateSecretStoreSchema.parse(input);
  return auditedWrite(
    { actor, action: 'secrets_store.store.create', targetScope: scope(ctx), summary: `Created secrets store ${parsed.name}`, secret: ctx.auth.secret },
    async () => {
      const store = serializeStore((await cfFetch<unknown>(ctx.auth, base(ctx, '/stores'), { priority: ctx.priority, method: 'POST', body: parsed })).result);
      if (!store) throw new ApiError(502, 'Cloudflare did not return the new store');
      return store;
    }
  );
}

export async function listSecrets(ctx: AccountContext, storeId: string): Promise<StoredSecret[]> {
  return listAll(ctx, storePath(ctx, storeId, '/secrets'), serializeSecret).catch(storeMissing);
}

async function getSecret(ctx: AccountContext, storeId: string, secretId: string): Promise<StoredSecret> {
  try {
    const secret = serializeSecret((await cfFetch<unknown>(ctx.auth, secretPath(ctx, storeId, secretId), { priority: ctx.priority })).result);
    if (secret) return secret;
  } catch (err) {
    if (!(err instanceof CloudflareApiError && err.status === 404)) throw err;
  }
  throw new ApiError(404, 'Secret not found');
}

const scopeText = (scopes: readonly string[] | null | undefined) => (scopes ? scopes.join(', ') || 'no service' : "the store's scopes");

export async function createSecret(ctx: AccountContext, actor: Actor, storeId: string, input: CreateSecretInput): Promise<StoredSecret> {
  const parsed = CreateSecretSchema.parse(input);
  const item = { name: parsed.name, value: parsed.value, scopes: parsed.scopes, ...(parsed.comment ? { comment: parsed.comment } : {}) };
  return auditedWrite(
    { actor, action: 'secrets_store.secret.create', targetScope: scope(ctx), summary: `Created secret ${parsed.name} for ${scopeText(parsed.scopes)}`, secret: ctx.auth.secret },
    () => withoutEcho([parsed.value], async () => {
      // Cloudflare takes a batch; FlareHub creates one at a time so each gets its own audit row.
      const res = await cfFetch<unknown>(ctx.auth, storePath(ctx, storeId, '/secrets'), { priority: ctx.priority, method: 'POST', body: [item] }).catch(storeMissing);
      const secret = serializeSecret(Array.isArray(res.result) ? res.result[0] : res.result);
      if (!secret) throw new ApiError(502, 'Cloudflare did not return the new secret');
      return secret;
    })
  );
}

/** The comment and scopes; the value is changed only by `rotateSecretValue`. */
export async function updateSecret(ctx: AccountContext, actor: Actor, storeId: string, secretId: string, input: UpdateSecretInput): Promise<StoredSecret> {
  const current = await getSecret(ctx, storeId, secretId);
  const parsed = UpdateSecretSchema.parse(input);
  const changes = [
    parsed.comment !== undefined && parsed.comment !== (current.comment ?? '') && (parsed.comment ? 'comment changed' : 'comment cleared'),
    parsed.scopes !== undefined && `scopes ${scopeText(current.scopes)} → ${scopeText(parsed.scopes)}`,
  ].filter(Boolean).join('; ') || 'no visible change';
  return auditedWrite(
    { actor, action: 'secrets_store.secret.update', targetScope: scope(ctx), summary: `Secret ${current.name}: ${changes}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, secretPath(ctx, storeId, secretId), { priority: ctx.priority, method: 'PATCH', body: parsed });
      return serializeSecret(res.result) ?? { ...current, ...parsed, comment: parsed.comment ?? current.comment };
    }
  );
}

/** A new value in place: bindings resolve to it from then on, without a redeploy. */
export async function rotateSecretValue(ctx: AccountContext, actor: Actor, storeId: string, secretId: string, input: RotateSecretValueInput): Promise<StoredSecret> {
  const current = await getSecret(ctx, storeId, secretId);
  const { value } = RotateSecretValueSchema.parse(input);
  return auditedWrite(
    { actor, action: 'secrets_store.secret.rotate', targetScope: scope(ctx), summary: `Replaced the value of secret ${current.name}`, secret: ctx.auth.secret },
    () => withoutEcho([value], async () => {
      const res = await cfFetch<unknown>(ctx.auth, secretPath(ctx, storeId, secretId), { priority: ctx.priority, method: 'PATCH', body: { value } });
      return serializeSecret(res.result) ?? current;
    })
  );
}

/** A copy under a new name, value included (Cloudflare copies it; FlareHub never sees it). */
export async function duplicateSecret(ctx: AccountContext, actor: Actor, storeId: string, secretId: string, input: DuplicateSecretInput): Promise<StoredSecret> {
  const current = await getSecret(ctx, storeId, secretId);
  const parsed = DuplicateSecretSchema.parse(input);
  const body = { name: parsed.name, ...(parsed.comment ? { comment: parsed.comment } : {}), ...(parsed.scopes ? { scopes: parsed.scopes } : {}) };
  return auditedWrite(
    { actor, action: 'secrets_store.secret.duplicate', targetScope: scope(ctx), summary: `Copied secret ${current.name} to ${parsed.name}`, secret: ctx.auth.secret },
    async () => {
      const secret = serializeSecret((await cfFetch<unknown>(ctx.auth, secretPath(ctx, storeId, secretId, '/duplicate'), { priority: ctx.priority, method: 'POST', body })).result);
      if (!secret) throw new ApiError(502, 'Cloudflare did not return the copy');
      return secret;
    }
  );
}

export async function deleteSecret(ctx: AccountContext, actor: Actor, storeId: string, secretId: string): Promise<void> {
  const current = await getSecret(ctx, storeId, secretId);
  await auditedWrite(
    { actor, action: 'secrets_store.secret.delete', targetScope: scope(ctx), summary: `Deleted secret ${current.name} (${secretId})`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, secretPath(ctx, storeId, secretId), { priority: ctx.priority, method: 'DELETE' })
  );
}
