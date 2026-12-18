import { randomBytes } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { decryptSecret, encryptSecret, getMasterKey } from '../crypto/vault';
import { db, initDatabase, sqlite } from '../db';
import { approvalRequests, notificationChannels } from '../db/mcp-tables';
import {
  cfCredentials,
  d1SignedUrlAad,
  d1Transfers,
  r2UploadTokenAad,
  r2UploadTokens,
  sessionIdTokenAad,
  sessions,
  users,
} from '../db/schema';

/**
 * Rotate all AES-256-GCM columns in one SQLite transaction with the server stopped.
 * Usage: pnpm --filter @flarehub/server key:rotate
 */
function main() {
  initDatabase();
  const oldKey = getMasterKey();
  const newKey = randomBytes(32);

  sqlite.transaction(() => {
    for (const cred of db.select().from(cfCredentials).all()) {
      const plaintext = decryptSecret(cred.encryptedSecret, `cf_cred:${cred.id}`, oldKey);
      const reEncrypted = encryptSecret(plaintext, `cf_cred:${cred.id}`, newKey);
      db.update(cfCredentials)
        .set({ encryptedSecret: reEncrypted, updatedAt: Date.now() })
        .where(eq(cfCredentials.id, cred.id))
        .run();
    }

    for (const user of db.select().from(users).all()) {
      if (!user.totpSecretEnc) continue;
      const plaintext = decryptSecret(user.totpSecretEnc, `user_totp:${user.id}`, oldKey);
      const reEncrypted = encryptSecret(plaintext, `user_totp:${user.id}`, newKey);
      db.update(users)
        .set({ totpSecretEnc: reEncrypted, updatedAt: Date.now() })
        .where(eq(users.id, user.id))
        .run();
    }

    for (const channel of db.select().from(notificationChannels).all()) {
      const aad = `notif_ch:${channel.id}`;
      const plaintext = decryptSecret(channel.configEnc, aad, oldKey);
      db.update(notificationChannels)
        .set({ configEnc: encryptSecret(plaintext, aad, newKey) })
        .where(eq(notificationChannels.id, channel.id))
        .run();
    }

    for (const approval of db.select().from(approvalRequests).all()) {
      const payload = JSON.parse(approval.requestPayloadJson) as { encrypted?: unknown } | null;
      if (typeof payload?.encrypted !== 'string' || !payload.encrypted.startsWith('enc:v1:')) continue;
      const aad = `approval:${approval.id}`;
      const plaintext = decryptSecret(payload.encrypted, aad, oldKey);
      db.update(approvalRequests)
        .set({ requestPayloadJson: JSON.stringify({ ...payload, encrypted: encryptSecret(plaintext, aad, newKey) }) })
        .where(eq(approvalRequests.id, approval.id))
        .run();
    }

    for (const job of db.select({ id: d1Transfers.id, signedUrlEnc: d1Transfers.signedUrlEnc }).from(d1Transfers).all()) {
      if (!job.signedUrlEnc) continue;
      const plaintext = decryptSecret(job.signedUrlEnc, d1SignedUrlAad(job.id), oldKey);
      db.update(d1Transfers)
        .set({ signedUrlEnc: encryptSecret(plaintext, d1SignedUrlAad(job.id), newKey) })
        .where(eq(d1Transfers.id, job.id))
        .run();
    }

    for (const token of db.select().from(r2UploadTokens).all()) {
      const aad = r2UploadTokenAad(token.id, token.cfAccountId, token.tokenId);
      const plaintext = decryptSecret(token.encryptedValue, aad, oldKey);
      db.update(r2UploadTokens)
        .set({ encryptedValue: encryptSecret(plaintext, aad, newKey) })
        .where(eq(r2UploadTokens.id, token.id))
        .run();
    }

    for (const session of db.select({ id: sessions.id, enc: sessions.oidcIdTokenEnc }).from(sessions).all()) {
      if (!session.enc) continue;
      const plaintext = decryptSecret(session.enc, sessionIdTokenAad(session.id), oldKey);
      db.update(sessions)
        .set({ oidcIdTokenEnc: encryptSecret(plaintext, sessionIdTokenAad(session.id), newKey) })
        .where(eq(sessions.id, session.id))
        .run();
    }
  }).immediate();

  if (config.masterKeyEnv) {
    console.log('Database rotated successfully.');
    console.log('Update FLAREHUB_MASTER_KEY to the new hex key below:');
    console.log(newKey.toString('hex'));
  } else {
    writeFileSync(config.masterKeyPath, newKey.toString('hex') + '\n', { mode: 0o600 });
    try {
      chmodSync(config.masterKeyPath, 0o600);
    } catch {
      // Windows no-op
    }
    console.log(`Rotated encrypted database fields and updated ${config.masterKeyPath}`);
  }
}

try {
  main();
} catch (err) {
  console.error('Key rotation failed:', err);
  process.exit(1);
}
