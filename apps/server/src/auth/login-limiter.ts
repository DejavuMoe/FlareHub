import { sqlite } from '../db';

const WINDOW_MS = 15 * 60 * 1000;
/** Failures against one account before it stops accepting attempts for the rest of the window. */
const MAX_PER_ACCOUNT = 10;
/**
 * Failures from one address, across every account. Higher than the per-account limit, since an office or a
 * reverse proxy that is not declared in FLAREHUB_TRUST_PROXY puts many people behind one address.
 */
const MAX_PER_ADDRESS = 50;

export interface AuthAttempt {
  /** Normalized email of the account being tried, when the request names one. */
  email?: string | null;
  ip?: string | null;
}

function keys(attempt: AuthAttempt): Array<{ key: string; limit: number }> {
  const out: Array<{ key: string; limit: number }> = [];
  if (attempt.email) out.push({ key: `email:${attempt.email}`, limit: MAX_PER_ACCOUNT });
  if (attempt.ip) out.push({ key: `ip:${attempt.ip}`, limit: MAX_PER_ADDRESS });
  return out;
}

/**
 * True when the account or the address has used up its failures for the current window. Counts live in SQLite,
 * so a restart does not hand an attacker a fresh allowance.
 */
export function authLocked(attempt: AuthAttempt, now = Date.now()): boolean {
  const read = sqlite.prepare<{ count: number; first_at: number }, [string]>('SELECT count, first_at FROM auth_failures WHERE key = ?');
  return keys(attempt).some(({ key, limit }) => {
    const row = read.get(key);
    return Boolean(row && now - row.first_at <= WINDOW_MS && row.count >= limit);
  });
}

/** Counts one failed attempt against the account and the address. */
export function noteAuthFailure(attempt: AuthAttempt, now = Date.now()): void {
  const bump = sqlite.prepare(
    `INSERT INTO auth_failures (key, count, first_at) VALUES (?1, 1, ?2)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN ?2 - first_at > ?3 THEN 1 ELSE count + 1 END,
       first_at = CASE WHEN ?2 - first_at > ?3 THEN ?2 ELSE first_at END`
  );
  for (const { key } of keys(attempt)) bump.run(key, now, WINDOW_MS);
}

/**
 * A successful sign-in clears the account's count. The address keeps its own: one good login must not reset the
 * allowance of a host that is also guessing other accounts.
 */
export function clearAuthFailures(email: string): void {
  sqlite.run('DELETE FROM auth_failures WHERE key = ?', [`email:${email}`]);
}

/** Drops counters whose window is over; returns how many. */
export function purgeAuthFailures(now = Date.now()): number {
  return sqlite.run('DELETE FROM auth_failures WHERE first_at < ?', [now - WINDOW_MS]).changes;
}
