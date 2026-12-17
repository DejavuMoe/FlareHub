import { eq } from 'drizzle-orm';
import { daysUntil, registrarReminderStage, type Registration, type RegistrarReminderStage } from '@flarehub/shared';
import { hasCapability, loadPrincipal, type AuthPrincipal } from '../auth/rbac';
import { credentialToAuth, getCredentialRow } from '../cloudflare/credential-store';
import { sanitizeUpstreamMessage } from '../cloudflare/redact';
import { config } from '../config';
import { db, sqlite } from '../db';
import { inAppNotifications } from '../db/mcp-tables';
import { users } from '../db/schema';
import { log } from '../lib/log';
import { activeChannels, registrarEvent } from '../notifications/dispatcher';
import { deliver } from '../notifications/outbox';
import type { AccountContext } from './dev-platform';
import { publish } from './live-events';
import { listRegistrations } from './registrar';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
/** How often the registrations are read. Reminders are per day, so a daily pass is enough. */
export const REMINDER_INTERVAL_MS = DAY;
/** The first pass, after start: late enough not to compete with start-up work. */
export const FIRST_PASS_DELAY_MS = 3 * 60_000;
/** Reminder rows about expiry dates this far in the past are dropped. */
const KEEP_SENT_MS = 90 * DAY;

export interface RegistrarReminderReport {
  /** Accounts whose registrations were read. */
  accounts: number;
  /** Accounts Cloudflare did not answer for (no Registrar permission on the token, an outage). */
  failed: number;
  reminded: number;
}

interface AccountRow {
  credential_id: string;
  cf_account_id: string;
  name: string;
  auth_type: string;
  account_id_hint: string | null;
}

/**
 * Every account reachable through an active credential, once, through the credential synced last. An account
 * token only ever reaches its own account. These reads run as FlareHub itself, at background priority.
 */
async function accountContexts(): Promise<AccountContext[]> {
  const rows = sqlite
    .query<AccountRow, []>(
      `SELECT a.credential_id, a.cf_account_id, a.name, c.auth_type, c.account_id_hint
         FROM cf_accounts a JOIN cf_credentials c ON c.id = a.credential_id
        WHERE c.status = 'active'
        ORDER BY a.synced_at DESC`
    )
    .all();
  const chosen = new Map<string, AccountRow>();
  for (const row of rows) {
    if (chosen.has(row.cf_account_id)) continue;
    if (row.auth_type === 'account_token' && row.account_id_hint !== row.cf_account_id) continue;
    chosen.set(row.cf_account_id, row);
  }
  const contexts: AccountContext[] = [];
  for (const row of chosen.values()) {
    const credential = await getCredentialRow(row.credential_id);
    if (credential) contexts.push({ cfAccountId: row.cf_account_id, name: row.name, auth: credentialToAuth(credential), priority: 'background' });
  }
  return contexts;
}

const day = (iso: string) => iso.slice(0, 10);
const inDays = (days: number) => (days <= 1 ? 'within a day' : `in ${days} days`);

/**
 * What the reminder says. With auto-renew on it is a heads-up (Cloudflare renews up to 30 days ahead and charges the
 * account's payment method); with it off the domain is about to be lost, and the message says so plainly.
 */
export function reminderText(registration: Registration, stage: RegistrarReminderStage, accountName: string, now: number) {
  const expiresAt = registration.expiresAt!;
  const left = daysUntil(Date.parse(expiresAt), now);
  const domain = registration.domainName;
  if (registration.autoRenew) {
    return {
      title: `Domain ${domain} expires ${inDays(left)}`,
      body: `${domain} (account ${accountName}) expires on ${day(expiresAt)}. Auto-renew is on: Cloudflare renews it before `
        + `${day(expiresAt)} and charges the account's default payment method. `
        + (stage <= 7 ? 'If it has not renewed by now, check that payment method in the Cloudflare dashboard.' : 'Nothing to do unless that payment method has changed.'),
    };
  }
  return {
    title: `Domain ${domain} expires ${inDays(left)} and will not renew`,
    body: `Auto-renew is off: ${domain} (account ${accountName}) expires on ${day(expiresAt)} and stops resolving unless it is renewed. `
      + 'Turn auto-renew on in FlareHub (Registrar) or renew it in the Cloudflare dashboard. '
      + 'After expiry the domain enters a grace period, then redemption, and can finally be registered by anyone.',
  };
}

function alreadySent(cfAccountId: string, domain: string, expiresAt: number, stage: RegistrarReminderStage): boolean {
  // A tighter threshold that already went out covers the wider one (a first pass 5 days ahead sends only the 7-day reminder).
  const row = sqlite
    .query<{ n: number }, [string, string, number, number]>(
      'SELECT COUNT(*) AS n FROM registrar_reminders WHERE cf_account_id = ? AND domain_name = ? AND expires_at = ? AND threshold_days <= ?'
    )
    .get(cfAccountId, domain, expiresAt, stage);
  return (row?.n ?? 0) > 0;
}

/** Active users who can see the account: those who can open its Registrar page. */
function recipientsFor(principals: AuthPrincipal[], cfAccountId: string): string[] {
  return principals.filter((principal) => hasCapability(principal, 'asset:read', { cfAccountId })).map((principal) => principal.userId);
}

async function remind(ctx: AccountContext, registration: Registration, stage: RegistrarReminderStage, principals: AuthPrincipal[], now: number) {
  const { title, body } = reminderText(registration, stage, ctx.name, now);
  const link = `/registrar?account=${encodeURIComponent(ctx.cfAccountId)}&item=${encodeURIComponent(registration.domainName)}`;
  const recipients = recipientsFor(principals, ctx.cfAccountId);
  db.transaction((tx) => {
    for (const userId of recipients) {
      tx.insert(inAppNotifications).values({ id: crypto.randomUUID(), userId, type: registrarEvent, title, body, link, createdAt: now }).run();
    }
  });
  publish('notifications', recipients);
  // A channel that is down right now still counts: the outbox keeps trying.
  const notification = { event: registrarEvent, title, body, link: new URL(link, config.origin).href } as const;
  await Promise.all(activeChannels().map((channel) => deliver(channel, notification)));
}

/**
 * One pass over every account's registrations: a reminder for each active domain that expires within 30 days, and
 * again within 7 days. Each reminder goes out once per domain, threshold and expiry date (stored in
 * `registrar_reminders`), so a renewed domain is reminded again before its next expiry. An account Cloudflare does
 * not answer for is skipped and tried again on the next pass.
 */
export async function remindExpiringDomains(now = Date.now()): Promise<RegistrarReminderReport> {
  const report: RegistrarReminderReport = { accounts: 0, failed: 0, reminded: 0 };
  const candidates = db.select({ id: users.id }).from(users).where(eq(users.status, 'active')).all();
  const principals = (await Promise.all(candidates.map(({ id }) => loadPrincipal(id)))).filter((p): p is AuthPrincipal => Boolean(p));
  for (const ctx of await accountContexts()) {
    let registrations: Registration[];
    try {
      registrations = await listRegistrations(ctx);
    } catch (err) {
      report.failed += 1;
      log.warn('registrar reminders: could not read registrations of account', ctx.cfAccountId, sanitizeUpstreamMessage(err, [ctx.auth.secret]));
      continue;
    }
    report.accounts += 1;
    for (const registration of registrations) {
      if (registration.status !== 'active' || !registration.expiresAt) continue;
      const expiresAt = Date.parse(registration.expiresAt);
      const stage = registrarReminderStage(expiresAt, now);
      if (stage === null || alreadySent(ctx.cfAccountId, registration.domainName, expiresAt, stage)) continue;
      sqlite.run(
        'INSERT OR IGNORE INTO registrar_reminders (cf_account_id, domain_name, expires_at, threshold_days, sent_at) VALUES (?, ?, ?, ?, ?)',
        [ctx.cfAccountId, registration.domainName, expiresAt, stage, now]
      );
      report.reminded += 1;
      await remind(ctx, registration, stage, principals, now);
    }
  }
  sqlite.run('DELETE FROM registrar_reminders WHERE expires_at < ?', [now - KEEP_SENT_MS]);
  return report;
}

/** Checks registrations shortly after start and then daily. Returns the stop function. */
export function startRegistrarReminders(firstDelayMs = FIRST_PASS_DELAY_MS): () => void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    remindExpiringDomains()
      .catch((err) => log.error('registrar reminders failed:', sanitizeUpstreamMessage(err)))
      .finally(() => { running = false; });
  };
  const first = setTimeout(tick, firstDelayMs);
  const timer = setInterval(tick, REMINDER_INTERVAL_MS);
  first.unref?.();
  timer.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
