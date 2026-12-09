import { randomBytes } from 'node:crypto';
import { chmodSync, writeFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { config } from '../config';
import { decryptSecret, encryptSecret, getMasterKey } from '../crypto/vault';
import { db, initDatabase, sqlite } from '../db';
import { cfCredentials, users } from '../db/schema';

/**
 * CLI tool to atomically rotate the AES-256-GCM master key across all encrypted DB columns.
 * Usage: pnpm --filter @flarehub/server key:rotate
 */
async function main() {
  initDatabase();
  const oldKey = getMasterKey();
  const newKey = randomBytes(32);

  const allCreds = await db.select().from(cfCredentials);
  const allUsers = await db.select().from(users);

  sqlite.transaction(() => {
    for (const cred of allCreds) {
      const plaintext = decryptSecret(cred.encryptedSecret, `cf_cred:${cred.id}`, oldKey);
      const reEncrypted = encryptSecret(plaintext, `cf_cred:${cred.id}`, newKey);
      db.update(cfCredentials)
        .set({ encryptedSecret: reEncrypted, updatedAt: Date.now() })
        .where(eq(cfCredentials.id, cred.id))
        .run();
    }

    for (const user of allUsers) {
      if (!user.totpSecretEnc) continue;
      const plaintext = decryptSecret(user.totpSecretEnc, `user_totp:${user.id}`, oldKey);
      const reEncrypted = encryptSecret(plaintext, `user_totp:${user.id}`, newKey);
      db.update(users)
        .set({ totpSecretEnc: reEncrypted, updatedAt: Date.now() })
        .where(eq(users.id, user.id))
        .run();
    }
  })();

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
    console.log(`Rotated ${allCreds.length} credentials and updated ${config.masterKeyPath}`);
  }
}

main().catch((err) => {
  console.error('Key rotation failed:', err);
  process.exit(1);
});
