import type { R2UploadToken, R2UploadTokenRejection } from '@flarehub/shared';
import { R2_UPLOAD_TOKEN_NAME_PREFIX, R2_UPLOAD_TOKEN_PERMISSION } from '@flarehub/shared';
import { randomUUID } from 'node:crypto';
import { CloudflareApiError, cfFetch, type CfAuth } from '../cloudflare/client';
import type { S3Credentials } from '../cloudflare/r2-s3';
import { decryptSecret, encryptSecret, sha256Hex } from '../crypto/vault';
import { sqlite } from '../db';
import { r2UploadTokenAad } from '../db/schema';
import { ApiError } from '../lib/errors';
import { listPermissionGroups } from './api-tokens';
import { auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * The dedicated R2 token of an account connected with a Global API Key. A Global API Key has no S3 credentials, so
 * multipart uploads (R2's S3 API) are impossible with it alone. On an explicit request by someone who manages
 * credentials, FlareHub uses the key to create a user API token that holds one permission, Workers R2 Storage
 * Bucket Item Write ("Object Read & Write"), on the R2 buckets of that one account; it stores the token's value
 * encrypted and signs multipart requests with the S3 credentials derived from it (Access Key ID = token id, Secret
 * Access Key = SHA-256 of the value). Nothing else uses it: Sippy and every REST call keep the Global API Key.
 *
 * When R2 refuses it, Cloudflare is asked whether the token still works (`/user/tokens/verify` with its value): a
 * token deleted, disabled, expired or rolled at Cloudflare is marked rejected, uploads stop with a message that says
 * so, and the next create replaces it. Removing it deletes it at Cloudflare too. Creation, replacement and removal
 * are audited.
 */

interface Row {
  id: string;
  credential_id: string;
  cf_account_id: string;
  token_id: string;
  token_name: string;
  encrypted_value: string;
  created_at: number;
  rejected_at: number | null;
  rejection: R2UploadTokenRejection | null;
  created_by_name: string | null;
}

export interface UploadTokenSigner {
  row: Row;
  creds: S3Credentials;
}

const ACCOUNT = 'com.cloudflare.api.account';
const ALL_BUCKETS = 'com.cloudflare.edge.r2.bucket.*';
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const aad = (row: Pick<Row, 'id' | 'cf_account_id' | 'token_id'>) => r2UploadTokenAad(row.id, row.cf_account_id, row.token_id);

function rowOf(ctx: AccountContext): Row | null {
  if (ctx.auth.authType !== 'global_key' || !ctx.auth.credentialId) return null;
  return sqlite.query<Row, [string, string]>(
    `SELECT t.id, t.credential_id, t.cf_account_id, t.token_id, t.token_name, t.encrypted_value, t.created_at, t.rejected_at, t.rejection,
            u.display_name AS created_by_name
       FROM r2_upload_tokens t LEFT JOIN users u ON u.id = t.created_by
      WHERE t.credential_id = ? AND t.cf_account_id = ?`
  ).get(ctx.auth.credentialId, ctx.cfAccountId);
}

function view(row: Row): R2UploadToken {
  return {
    name: row.token_name, permission: R2_UPLOAD_TOKEN_PERMISSION, createdAt: row.created_at, createdBy: row.created_by_name,
    rejectedAt: row.rejected_at, rejection: row.rejection,
  };
}

/** The account's dedicated token, without its id or value; null when there is none (or no Global API Key). */
export function getUploadToken(ctx: AccountContext): R2UploadToken | null {
  const row = rowOf(ctx);
  return row ? view(row) : null;
}

/** The token's value as auth material for Cloudflare's REST API (the verify endpoint). */
function tokenAuth(ctx: AccountContext, value: string): CfAuth {
  return { authType: 'user_token', secret: value, userId: ctx.auth.userId, email: ctx.auth.email };
}

/** S3 credentials for a multipart upload on a Global-API-Key account; 422 without a token, 409 once it was rejected. */
export function uploadTokenSigner(ctx: AccountContext): UploadTokenSigner {
  const row = rowOf(ctx);
  if (!row) {
    throw new ApiError(422, 'This account is connected with a Global API Key, which has no S3 credentials: create its dedicated R2 upload token to upload files in parts', {
      reason: 'global_key_needs_token',
    });
  }
  if (row.rejected_at) throw rejectedError(row);
  const value = decryptSecret(row.encrypted_value, aad(row));
  return { row, creds: { accessKeyId: row.token_id, secretAccessKey: sha256Hex(value) } };
}

const REJECTION_TEXT: Record<R2UploadTokenRejection, string> = {
  refused: 'it was deleted, disabled or rolled at Cloudflare',
  disabled: 'it is disabled at Cloudflare',
  expired: 'it expired',
  mismatch: 'its value now belongs to another token',
};

function rejectedError(row: Row, s3Code?: string): ApiError {
  const why = row.rejection ? ` (${REJECTION_TEXT[row.rejection]})` : '';
  return new ApiError(409, `Cloudflare no longer accepts FlareHub's R2 upload token '${row.token_name}'${why}. Someone who manages credentials can create a new one.`, {
    code: 'r2_upload_token_rejected', reason: 'upload_token_rejected', ...(s3Code ? { s3Code } : {}),
  });
}

/**
 * R2 refused a request signed with the token: asks Cloudflare whether the token itself still works. When it does
 * not, the token is marked rejected and the 409 says so; otherwise this returns and the S3 error stands.
 */
export async function checkRefusedUploadToken(ctx: AccountContext, signer: UploadTokenSigner, s3Code: string): Promise<void> {
  let problem: R2UploadTokenRejection | null = null;
  try {
    const value = decryptSecret(signer.row.encrypted_value, aad(signer.row));
    const res = await cfFetch<{ id?: unknown; status?: unknown }>(tokenAuth(ctx, value), '/user/tokens/verify', { priority: ctx.priority });
    const status = typeof res.result?.status === 'string' ? res.result.status : 'active';
    if (status !== 'active') problem = status === 'disabled' || status === 'expired' ? status : 'refused';
    else if (res.result?.id !== undefined && res.result.id !== signer.row.token_id) problem = 'mismatch';
  } catch (err) {
    if (!(err instanceof CloudflareApiError) || ![400, 401, 403, 404].includes(err.status)) return;
    problem = 'refused';
  }
  if (!problem) return;
  const rejectedAt = Date.now();
  sqlite.run('UPDATE r2_upload_tokens SET rejected_at = ?, rejection = ? WHERE id = ? AND rejected_at IS NULL', [rejectedAt, problem, signer.row.id]);
  throw rejectedError({ ...signer.row, rejected_at: rejectedAt, rejection: problem }, s3Code);
}

function tokenName(ctx: AccountContext) {
  return `${R2_UPLOAD_TOKEN_NAME_PREFIX} ${ctx.name}`.slice(0, 120);
}

/** What a create would make on this account, for the confirmation the user sees first. */
export function plannedUploadToken(ctx: AccountContext): { name: string; permission: string } {
  return { name: tokenName(ctx), permission: R2_UPLOAD_TOKEN_PERMISSION };
}

function assertGlobalKey(ctx: AccountContext): string {
  if (ctx.auth.authType !== 'global_key' || !ctx.auth.credentialId) {
    throw new ApiError(409, 'Only accounts connected with a Global API Key need a dedicated R2 upload token: this one signs S3 requests with its own API token', {
      code: 'not_global_key',
    });
  }
  return ctx.auth.credentialId;
}

/** Deletes a token at Cloudflare; one that is already gone is fine. */
async function deleteAtCloudflare(ctx: AccountContext, tokenId: string): Promise<'deleted' | 'gone'> {
  try {
    await cfFetch(ctx.auth, `/user/tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE', priority: ctx.priority });
    return 'deleted';
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) return 'gone';
    throw err;
  }
}

const creating = new Set<string>();

/**
 * Creates the account's dedicated token at Cloudflare and stores it. A rejected token is replaced: the old one is
 * deleted at Cloudflare first (it may be gone already). A working one answers 409.
 */
export async function createUploadToken(ctx: AccountContext, actor: Actor): Promise<R2UploadToken> {
  const credentialId = assertGlobalKey(ctx);
  const lock = `${credentialId}:${ctx.cfAccountId}`;
  if (creating.has(lock)) throw new ApiError(409, 'The R2 upload token is being created already', { code: 'upload_token_pending' });
  creating.add(lock);
  try {
    const existing = rowOf(ctx);
    if (existing && !existing.rejected_at) {
      throw new ApiError(409, `This account already has an R2 upload token ('${existing.token_name}')`, { code: 'upload_token_exists' });
    }
    const groups = await listPermissionGroups(ctx, 'user');
    const group = groups.find((item) => item.name === R2_UPLOAD_TOKEN_PERMISSION);
    if (!group) throw new ApiError(502, `Cloudflare offers no '${R2_UPLOAD_TOKEN_PERMISSION}' permission to this Global API Key`);
    if (!group.selectable) throw new ApiError(403, `This Global API Key's user may not grant '${R2_UPLOAD_TOKEN_PERMISSION}'`);
    const name = tokenName(ctx);
    const body = {
      name,
      policies: [{ effect: 'allow', permission_groups: [{ id: group.id }], resources: { [`${ACCOUNT}.${ctx.cfAccountId}`]: { [ALL_BUCKETS]: '*' } } }],
    };
    const summary = `${existing ? `Replaced the rejected R2 upload token '${existing.token_name}' with` : 'Created'} user API token '${name}' `
      + `(${R2_UPLOAD_TOKEN_PERMISSION} on every R2 bucket of ${ctx.name}) to upload files in parts`;
    return await auditedWrite(
      { actor, action: existing ? 'r2.upload_token.replace' : 'r2.upload_token.create', targetScope: scope(ctx), secret: ctx.auth.secret, summary },
      async () => {
        if (existing) await deleteAtCloudflare(ctx, existing.token_id).catch(() => 'kept');
        const res = await cfFetch<{ id?: unknown; value?: unknown }>(ctx.auth, '/user/tokens', { method: 'POST', body, priority: ctx.priority });
        const tokenId = typeof res.result?.id === 'string' ? res.result.id : '';
        const value = typeof res.result?.value === 'string' ? res.result.value : '';
        if (!tokenId || !value) throw new ApiError(502, 'Cloudflare did not return the new token');
        const id = randomUUID();
        const createdAt = Date.now();
        const encrypted = encryptSecret(value, r2UploadTokenAad(id, ctx.cfAccountId, tokenId));
        sqlite.transaction(() => {
          if (existing) sqlite.run('DELETE FROM r2_upload_tokens WHERE id = ?', [existing.id]);
          sqlite.run(
            `INSERT INTO r2_upload_tokens (id, credential_id, cf_account_id, token_id, token_name, encrypted_value, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [id, credentialId, ctx.cfAccountId, tokenId, name, encrypted, actor.userId, createdAt]
          );
        })();
        return view(rowOf(ctx)!);
      }
    );
  } finally {
    creating.delete(lock);
  }
}

/** Deletes the token at Cloudflare (one already gone there is fine) and forgets it. */
export async function removeUploadToken(ctx: AccountContext, actor: Actor): Promise<{ removed: true; alreadyGone: boolean }> {
  assertGlobalKey(ctx);
  const row = rowOf(ctx);
  if (!row) throw new ApiError(404, 'This account has no R2 upload token');
  return auditedWrite(
    { actor, action: 'r2.upload_token.delete', targetScope: scope(ctx), secret: ctx.auth.secret, summary: `Removed R2 upload token '${row.token_name}' and deleted it at Cloudflare` },
    async () => {
      const outcome = await deleteAtCloudflare(ctx, row.token_id);
      sqlite.run('DELETE FROM r2_upload_tokens WHERE id = ?', [row.id]);
      return { removed: true as const, alreadyGone: outcome === 'gone' };
    }
  );
}

/**
 * Before a Global-API-Key credential is deleted: deletes its upload tokens at Cloudflare (best effort; the rows go
 * with the credential). Returns the names of the tokens that could not be deleted there.
 */
export async function deleteUploadTokensOfCredential(auth: CfAuth): Promise<string[]> {
  if (auth.authType !== 'global_key' || !auth.credentialId) return [];
  const rows = sqlite.query<{ token_id: string; token_name: string }, [string]>('SELECT token_id, token_name FROM r2_upload_tokens WHERE credential_id = ?')
    .all(auth.credentialId);
  const left: string[] = [];
  for (const row of rows) {
    try {
      await cfFetch(auth, `/user/tokens/${encodeURIComponent(row.token_id)}`, { method: 'DELETE', priority: 'background' });
    } catch (err) {
      if (!(err instanceof CloudflareApiError && err.status === 404)) left.push(row.token_name);
    }
  }
  return left;
}
