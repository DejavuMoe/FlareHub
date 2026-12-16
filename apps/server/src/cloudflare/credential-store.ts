import { eq } from 'drizzle-orm';
import type { CfAuthType } from '@flarehub/shared';
import { db } from '../db';
import { cfCredentials } from '../db/schema';
import { decryptSecret, encryptSecret } from '../crypto/vault';
import type { CfAuth } from './client';

/** AAD binding a credential ciphertext to its row id (must match cli/rotate-key.ts). */
export function credentialAad(credentialId: string): string {
  return `cf_cred:${credentialId}`;
}

export function encryptCredentialSecret(credentialId: string, secret: string): string {
  return encryptSecret(secret, credentialAad(credentialId));
}

export type CfCredentialRow = typeof cfCredentials.$inferSelect;

export async function getCredentialRow(credentialId: string): Promise<CfCredentialRow | null> {
  const rows = await db.select().from(cfCredentials).where(eq(cfCredentials.id, credentialId)).limit(1);
  return rows[0] ?? null;
}

/** Decrypts a stored credential into the auth material used by the Cloudflare client. */
export function credentialToAuth(row: CfCredentialRow): CfAuth {
  return {
    credentialId: row.id,
    authType: row.authType as CfAuthType,
    secret: decryptSecret(row.encryptedSecret, credentialAad(row.id)),
    accountId: row.accountIdHint,
    email: row.emailHint,
    userId: row.cfUserId,
  };
}
