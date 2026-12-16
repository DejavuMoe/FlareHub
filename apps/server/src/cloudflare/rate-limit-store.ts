import { sqlite } from '../db';
import { cfRateLimiter } from './rate-limiter';
import { log } from '../lib/log';

/**
 * Keeps Cloudflare 429 blocks in SQLite. A block lasts up to five minutes and belongs to the Cloudflare identity,
 * not to this process: forgetting it on restart sends the next requests into the block again.
 *
 * Call once after the database is ready. Returns how many blocks were still in force.
 */
export function attachRateLimitStore(now = Date.now()): number {
  sqlite.run('DELETE FROM cf_rate_blocks WHERE blocked_until <= ?', [now]);
  const active = sqlite.query<{ key: string; blocked_until: number }, []>('SELECT key, blocked_until FROM cf_rate_blocks').all();
  for (const row of active) cfRateLimiter.restoreBlock(row.key, row.blocked_until);

  const save = sqlite.prepare(
    'INSERT INTO cf_rate_blocks (key, blocked_until) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET blocked_until = excluded.blocked_until'
  );
  cfRateLimiter.onBlock((key, blockedUntil) => {
    try {
      save.run(key, blockedUntil);
    } catch (err) {
      // The in-memory block still holds; only its survival across a restart is lost.
      log.warn('could not persist a rate-limit block:', err instanceof Error ? err.message : err);
    }
  });
  return active.length;
}
