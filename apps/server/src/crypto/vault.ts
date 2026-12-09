import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { config } from '../config';

const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12;
const KEY_BYTES = 32;
const PREFIX = 'enc:v1:';

let cachedKey: Buffer | null = null;

function parseHexKey(raw: string): Buffer {
  const trimmed = raw.trim();
  const buf = Buffer.from(trimmed, 'hex');
  if (buf.length !== KEY_BYTES) {
    throw new Error(
      `Invalid Flarehub master key: expected ${KEY_BYTES * 2} hex characters (256-bit), got ${trimmed.length} chars`
    );
  }
  return buf;
}

/**
 * Loads the 256-bit master key from FLAREHUB_MASTER_KEY env var or data/master.key.
 * Auto-generates data/master.key (mode 0600) on first startup if missing.
 */
export function getMasterKey(): Buffer {
  if (cachedKey) return cachedKey;

  if (config.masterKeyEnv) {
    cachedKey = parseHexKey(config.masterKeyEnv);
    return cachedKey;
  }

  if (!existsSync(config.masterKeyPath)) {
    const generated = randomBytes(KEY_BYTES);
    writeFileSync(config.masterKeyPath, generated.toString('hex') + '\n', { mode: 0o600 });
    try {
      chmodSync(config.masterKeyPath, 0o600);
    } catch {
      // chmod may be a no-op on Windows filesystems
    }
    cachedKey = generated;
    return cachedKey;
  }

  const raw = readFileSync(config.masterKeyPath, 'utf8');
  cachedKey = parseHexKey(raw);
  return cachedKey;
}

export function encryptSecret(plaintext: string, aad: string, keyOverride?: Buffer): string {
  const key = keyOverride ?? getMasterKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));

  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return `${PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

export function decryptSecret(ciphertext: string, aad: string, keyOverride?: Buffer): string {
  if (!ciphertext.startsWith(PREFIX)) {
    throw new Error('Unsupported encrypted payload format');
  }
  const key = keyOverride ?? getMasterKey();
  const parts = ciphertext.slice(PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted payload');
  }
  const [ivB64, tagB64, dataB64] = parts as [string, string, string];
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const encrypted = Buffer.from(dataB64, 'base64');

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString('utf8');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function generateRandomToken(prefix = ''): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}
