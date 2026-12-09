/** Argon2id password hashing via Bun's built-in implementation. */
export function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: 'argon2id' });
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return Bun.password.verify(password, hash);
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
