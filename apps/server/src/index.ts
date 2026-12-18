import { config, configWarnings } from './config';
import { attachRateLimitStore } from './cloudflare/rate-limit-store';
import { getMasterKey } from './crypto/vault';
import { initDatabase } from './db';
import { purgeAuthFailures } from './auth/login-limiter';
import { purgeExpiredSessions } from './auth/session';
import { createApp } from './app';
import { startOutbox } from './notifications/outbox';
import { startCredentialWatch } from './services/credential-watch';
import { startRegistrarReminders } from './services/registrar-reminders';
import { startAnalyticsArchiver } from './services/analytics';
import { startDnsIndexer } from './services/dns-index';
import { startDriftScheduler } from './services/drift';
import { startRetention } from './services/retention';
import { drainBulkJobs, recoverInterruptedBulkJobs } from './services/power-tweaks';
import { resumeD1Transfers } from './services/d1-transfer';
import { log } from './lib/log';
import { closeAllStreams } from './services/live-events';

for (const warning of configWarnings(config)) log.warn(`${warning}`);

initDatabase();
getMasterKey(); // fail fast on a malformed key; generates data/master.key on first start

// A Cloudflare 429 block outlives the process that ran into it.
const blocked = attachRateLimitStore();
if (blocked) log.warn(`${blocked} Cloudflare identit${blocked === 1 ? 'y is' : 'ies are'} still rate-limited from before the restart`);

// Bulk jobs live in this process: whatever an earlier process left open can no longer be running.
const interrupted = recoverInterruptedBulkJobs();
if (interrupted) log.warn(`closed ${interrupted} bulk job(s) interrupted by the last shutdown`);

// D1 exports and imports are polled at Cloudflare, which cancels an export nobody polls: pick them up again at once.
const resumedD1 = resumeD1Transfers();
if (resumedD1) log.info(`picked up ${resumedD1} D1 export/import job(s) the last shutdown left running`);

const app = createApp();

const server = Bun.serve({
  port: config.port,
  hostname: config.host,
  // Live event streams (`/api/events`) send a heartbeat every 25 s; Bun's default would close them after 10 s.
  idleTimeout: 60,
  fetch: app.fetch,
});

// Housekeeping: drop expired sessions and finished sign-in lockouts hourly.
const sweep = setInterval(() => {
  try {
    purgeExpiredSessions();
    purgeAuthFailures();
  } catch (err) {
    log.error('session sweep failed:', err);
  }
}, 60 * 60 * 1000);
sweep.unref?.();

// Optional long-term GraphQL analytics archive (only zones with an enabled policy are pulled).
startAnalyticsArchiver();

// Scheduled drift checks for enabled monitors (server entrypoint only, never in createApp()/tests).
const stopDrift = startDriftScheduler();

// Keep every zone's DNS records in the local search index, not only zones whose DNS tab was opened.
const stopDnsIndexer = startDnsIndexer();

// Daily: delete history past its retention period and let SQLite refresh its statistics.
const stopRetention = startRetention();

// Every 6 hours: is each credential still accepted, what can it see now, and does it expire soon.
const stopCredentialWatch = startCredentialWatch();

// Daily: remind the people who can see an account of its Registrar domains expiring within 30 and 7 days.
const stopRegistrarReminders = startRegistrarReminders();

// Notifications a channel did not accept are retried from the outbox.
const stopOutbox = startOutbox();

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${signal} received, shutting down`);
  stopDrift();
  stopDnsIndexer();
  stopRetention();
  stopCredentialWatch();
  stopRegistrarReminders();
  stopOutbox();
  clearInterval(sweep);
  // Open live event streams would keep server.stop() waiting.
  closeAllStreams();
  // Let in-flight requests finish, but never hang on long-lived streams (MCP, keep-alive).
  setTimeout(() => process.exit(0), 10_000).unref?.();
  // Bulk jobs finish the item they are on and close themselves as interrupted, so none is left `running`.
  void Promise.allSettled([
    Promise.resolve(server.stop()).catch((err) => log.error('server stop failed:', err)),
    drainBulkJobs(8_000),
  ]).finally(() => process.exit(0));
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

log.info(`listening on http://${server.hostname}:${server.port} (data: ${config.dataDir})`);

export type { AppType } from './app';
