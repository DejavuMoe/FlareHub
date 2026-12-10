import { config } from './config';
import { getMasterKey } from './crypto/vault';
import { initDatabase } from './db';
import { purgeExpiredSessions } from './auth/session';
import { createApp } from './app';
import { startAnalyticsArchiver } from './services/analytics';
import { startDnsIndexer } from './services/dns-index';
import { startDriftScheduler } from './services/drift';

initDatabase();
getMasterKey(); // fail fast on a malformed key; generates data/master.key on first start

const app = createApp();

const server = Bun.serve({
  port: config.port,
  hostname: config.host,
  fetch: app.fetch,
});

// Housekeeping: drop expired sessions hourly.
const sweep = setInterval(() => {
  try {
    purgeExpiredSessions();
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

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[flarehub] ${signal} received, shutting down`);
  stopDrift();
  stopDnsIndexer();
  clearInterval(sweep);
  // Let in-flight requests finish, but never hang on long-lived streams (MCP, keep-alive).
  setTimeout(() => process.exit(0), 10_000).unref?.();
  void Promise.resolve(server.stop())
    .catch((err) => console.error('[flarehub] server stop failed:', err))
    .finally(() => process.exit(0));
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

console.log(`[flarehub] listening on http://${server.hostname}:${server.port} (data: ${config.dataDir})`);

export type { AppType } from './app';
