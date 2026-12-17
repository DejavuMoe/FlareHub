import { eq } from 'drizzle-orm';
import { hasCapability, loadPrincipal } from '../auth/rbac';
import { CloudflareApiError, verifyCredential, type VerifyResult } from '../cloudflare/client';
import { credentialToAuth, type CfCredentialRow } from '../cloudflare/credential-store';
import { RateLimitExceededError } from '../cloudflare/rate-limiter';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { syncCredentialAssets } from '../cloudflare/sync';
import { config } from '../config';
import { db } from '../db';
import { inAppNotifications } from '../db/mcp-tables';
import { cfCredentials, users } from '../db/schema';
import { activeChannels, credentialEvent } from '../notifications/dispatcher';
import { deliver } from '../notifications/outbox';
import { log } from '../lib/log';
import { publish } from './live-events';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WATCH_INTERVAL_MS = 6 * HOUR;

/** Reminder stages, in days before expiry. One reminder per stage and expiry date. */
export const EXPIRY_STAGES = [7, 1] as const;

export interface CredentialWatchReport {
  checked: number;
  synced: number;
  /** Credentials that Cloudflare now rejects and that were fine before this run. */
  invalidated: number;
  reminded: number;
}

/**
 * Whether the answer settles the question. A timeout, a 5xx or our own rate limit says nothing about the
 * credential, and marking a working credential invalid on a network blip would be worse than not checking.
 */
function conclusive(result: VerifyResult): boolean {
  if (result.valid || result.status) return true;
  return result.httpStatus === 400 || result.httpStatus === 401 || result.httpStatus === 403;
}

/** The stage a credential is in, or null when it does not expire soon (or already has). */
export function expiryStage(expiresAt: number | null, now: number): (typeof EXPIRY_STAGES)[number] | null {
  if (expiresAt === null || expiresAt <= now) return null;
  const left = expiresAt - now;
  if (left <= DAY) return 1;
  return left <= 7 * DAY ? 7 : null;
}

async function alert(title: string, body: string): Promise<void> {
  const candidates = db.select({ id: users.id }).from(users).where(eq(users.status, 'active')).all();
  const principals = await Promise.all(candidates.map(({ id }) => loadPrincipal(id)));
  const link = '/credentials';
  db.transaction((tx) => {
    for (const principal of principals) {
      if (!principal || !hasCapability(principal, 'credential:manage')) continue;
      tx.insert(inAppNotifications)
        .values({ id: crypto.randomUUID(), userId: principal.userId, type: credentialEvent, title, body, link, createdAt: Date.now() })
        .run();
    }
  });
  publish('notifications', principals.flatMap((principal) => principal && hasCapability(principal, 'credential:manage') ? [principal.userId] : []));
  const notification = { event: credentialEvent, title, body, link: new URL(link, config.origin).href } as const;
  await Promise.all(activeChannels().map((channel) => deliver(channel, notification)));
}

async function verify(row: CfCredentialRow, now: number, report: CredentialWatchReport): Promise<CfCredentialRow> {
  const auth = credentialToAuth(row);
  let result: VerifyResult;
  try {
    result = await verifyCredential(auth);
  } catch {
    return row; // network trouble: nothing learned
  }
  if (!conclusive(result)) return row;

  const status = result.valid ? 'active' : result.status === 'expired' ? 'expired' : 'invalid';
  const fromCloudflare = result.expiresOn ? Date.parse(result.expiresOn) : NaN;
  const patch = {
    status,
    lastVerifiedAt: now,
    lastError: result.valid ? null : sanitizeUpstreamMessage(result.error ?? 'Verification failed', [auth.secret]),
    // A date set by hand wins; otherwise follow what Cloudflare reports, which changes when a token is rolled.
    expiresAt: row.expiresAt ?? (Number.isFinite(fromCloudflare) ? fromCloudflare : null),
    cfUserId: result.userId ?? row.cfUserId,
    updatedAt: now,
  };
  db.update(cfCredentials).set(patch).where(eq(cfCredentials.id, row.id)).run();
  if (!result.valid && row.status === 'active') {
    report.invalidated += 1;
    await alert(
      `Cloudflare credential '${row.name}' stopped working`,
      `Cloudflare now rejects this credential: ${patch.lastError}. Everything that uses it will fail until it is replaced.`
    );
  }
  return { ...row, ...patch };
}

async function remind(row: CfCredentialRow, now: number, report: CredentialWatchReport): Promise<void> {
  const stage = expiryStage(row.expiresAt, now);
  if (stage === null) return;
  // Keyed by the date too: a token rolled to a new expiry gets its reminders again.
  const marker = `${row.expiresAt}:${stage}`;
  if (row.expiryReminded === marker) return;
  // The 7-day reminder is skipped when the 1-day one for the same date already went out.
  if (stage === 7 && row.expiryReminded === `${row.expiresAt}:1`) return;
  db.update(cfCredentials).set({ expiryReminded: marker }).where(eq(cfCredentials.id, row.id)).run();
  report.reminded += 1;
  const when = new Date(row.expiresAt!).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  await alert(
    stage === 1 ? `Cloudflare credential '${row.name}' expires within a day` : `Cloudflare credential '${row.name}' expires within 7 days`,
    `It expires on ${when}. Roll the token in Cloudflare and update it here before then.`
  );
}

/**
 * One pass over every stored credential: check that Cloudflare still accepts it, refresh its accounts and zones,
 * and send expiry reminders 7 days and 1 day ahead. Credentials that are already known to be broken are checked
 * again (they may have been fixed on the Cloudflare side) but not synced.
 */
export async function watchCredentials(now = Date.now()): Promise<CredentialWatchReport> {
  const report: CredentialWatchReport = { checked: 0, synced: 0, invalidated: 0, reminded: 0 };
  for (const stored of db.select().from(cfCredentials).all()) {
    report.checked += 1;
    const row = await verify(stored, now, report);
    if (row.status === 'active') {
      try {
        await syncCredentialAssets(row.id, { priority: 'background' });
        report.synced += 1;
      } catch (err) {
        // syncCredentialAssets already recorded the failure on the credential; a spent budget is simply retried next pass.
        if (!(err instanceof RateLimitExceededError) && !(err instanceof CloudflareApiError)) {
          log.warn('scheduled sync failed for credential', row.id);
        }
      }
    }
    await remind(row, now, report);
  }
  return report;
}

/** Watches credentials shortly after start and then every 6 hours. Returns the stop function. */
export function startCredentialWatch(): () => void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    watchCredentials()
      .catch((err) => log.error('credential watch failed:', err))
      .finally(() => { running = false; });
  };
  const first = setTimeout(tick, 2 * 60_000);
  const timer = setInterval(tick, WATCH_INTERVAL_MS);
  first.unref?.();
  timer.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
