import { config, configWarnings } from './config';
import { attachRateLimitStore } from './cloudflare/rate-limit-store';
import { getMasterKey } from './crypto/vault';
import { initDatabase } from './db';
import { purgeAuthFailures } from './auth/login-limiter';
import { purgeExpiredSessions } from './auth/session';
import { createApp } from './app';
import { startOutbox } from './notifications/outbox';
import { startCredentialWatch } from './services/credential-watch';
import { startAnalyticsArchiver } from './services/analytics';
import { startDnsIndexer } from './services/dns-index';
import { startDriftScheduler } from './services/drift';
import { startRetention } from './services/retention';
import { drainBulkJobs, recoverInterruptedBulkJobs } from './services/power-tweaks';

for (const warning of configWarnings(config)) console.warn(`[flarehub] warning: ${warning}`);

initDatabase();
getMasterKey(); // fail fast on a malformed key; generates data/master.key on first start

// A Cloudflare 429 block outlives the process that ran into it.
const blocked = attachRateLimitStore();
if (blocked) console.warn(`[flarehub] ${blocked} Cloudflare identit${blocked === 1 ? 'y is' : 'ies are'} still rate-limited from before the restart`);

// Bulk jobs live in this process: whatever an earlier process left open can no longer be running.
const interrupted = recoverInterruptedBulkJobs();
if (interrupted) console.warn(`[flarehub] closed ${interrupted} bulk job(s) interrupted by the last shutdown`);

const app = createApp();

const server = Bun.serve({
  port: config.port,
  hostname: config.host,
  fetch: app.fetch,
});

// Housekeeping: drop expired sessions and finished sign-in lockouts hourly.
const sweep = setInterval(() => {
  try {
    purgeExpiredSessions();
    purgeAuthFailures();
  } catch (err) {
    console.error('[flarehub] session sweep failed:', err);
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

// Notifications a channel did not accept are retried from the outbox.
const stopOutbox = startOutbox();

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[flarehub] ${signal} received, shutting down`);
  stopDrift();
  stopDnsIndexer();
  stopRetention();
  stopCredentialWatch();
  stopOutbox();
  clearInterval(sweep);
  // Let in-flight requests finish, but never hang on long-lived streams (MCP, keep-alive).
  setTimeout(() => process.exit(0), 10_000).unref?.();
  // Bulk jobs finish the item they are on and close themselves as interrupted, so none is left `running`.
  void Promise.allSettled([
    Promise.resolve(server.stop()).catch((err) => console.error('[flarehub] server stop failed:', err)),
    drainBulkJobs(8_000),
  ]).finally(() => process.exit(0));
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

console.log(`[flarehub] listening on http://${server.hostname}:${server.port} (data: ${config.dataDir})`);

export type { AppType } from './app';
