import * as OTPAuth from 'otpauth';
import { config } from '../config';
import { decryptSecret, encryptSecret } from '../crypto/vault';

const PERIOD = 30;

export function totpAad(userId: string): string {
  return `user_totp:${userId}`;
}

export function generateTotpSecret(): string {
  return new OTPAuth.Secret({ size: 20 }).base32;
}

export function encryptTotpSecret(userId: string, base32: string): string {
  return encryptSecret(base32, totpAad(userId));
}

export function decryptTotpSecret(userId: string, encrypted: string): string {
  return decryptSecret(encrypted, totpAad(userId));
}

export function buildTotp(base32: string, label: string): OTPAuth.TOTP {
  return new OTPAuth.TOTP({
    issuer: config.rpName,
    label,
    algorithm: 'SHA1',
    digits: 6,
    period: PERIOD,
    secret: OTPAuth.Secret.fromBase32(base32),
  });
}

/**
 * Last accepted TOTP counter per user, so a code cannot be replayed within its validity
 * window. Kept in memory: a restart only re-opens the (≤90 s) window of the last code.
 */
const lastAcceptedCounter = new Map<string, number>();

export function verifyTotpCode(userId: string, base32: string, label: string, code: string): boolean {
  if (!/^\d{6}$/.test(code)) return false;
  const totp = buildTotp(base32, label);
  const now = Date.now();
  const delta = totp.validate({
    token: code,
    timestamp: now,
    window: 1,
    afterCounter: lastAcceptedCounter.get(userId) ?? null,
  });
  if (delta === null) return false;
  lastAcceptedCounter.set(userId, totp.counter({ timestamp: now }) + delta);
  return true;
}

export function forgetTotpCounter(userId: string): void {
  lastAcceptedCounter.delete(userId);
}
