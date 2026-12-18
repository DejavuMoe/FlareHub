import { demoDataDir, demoOrigin, demoPort, demoSsoIssuer } from './env';
// `./env` must stay the first import: it pins the environment before config.ts is evaluated.
// This module is loaded by index.ts, after DNS lookups were taken offline.
import { config } from '../config';
import { getMasterKey } from '../crypto/vault';
import { initDatabase } from '../db';
import { purgeExpiredSessions } from '../auth/session';
import { createApp } from '../app';
import { startDnsIndexer } from '../services/dns-index';
import { startDriftScheduler } from '../services/drift';
import { startRegistrarReminders } from '../services/registrar-reminders';
import { ACCOUNTS, OWNER } from './data';
import { demoStats, installFakeCloudflare } from './fake-cloudflare';
import { answerDemoStreamUpload, DEMO_STREAM_UPLOAD_PATH } from './fake-stream';
import { dnsLookupsOffline } from './offline';
import { configuredLatencyMs, setLatencyEnabled } from './router';
import { DEMO_USERS, failedSeedSteps, seedDemo } from './seed';
import { setSsoFetch } from '../auth/sso';
import { createFakeOidcProvider, DEMO_SSO_IDENTITIES } from './fake-oidc';

/** Demo server body: installs the fakes, seeds the instance and serves it (see index.ts). */

installFakeCloudflare();

// The demo identity provider behind "Sign in with Northwind SSO": discovery, keys and tokens answered in-process.
const demoSso = demoSsoIssuer
  ? await createFakeOidcProvider({
      issuer: demoSsoIssuer,
      clientId: 'flarehub-demo',
      clientSecret: 'flarehub-demo-client-secret',
      identities: DEMO_SSO_IDENTITIES,
    })
  : null;
if (demoSso) setSsoFetch(demoSso.fetch);
const demoSsoAuthorizePath = demoSso ? `${new URL(demoSso.issuer).pathname}/authorize` : null;
const demoSsoLogoutPath = demoSso ? `${new URL(demoSso.issuer).pathname}/logout` : null;
initDatabase();
getMasterKey();

const app = createApp();

setLatencyEnabled(false);
const seedStarted = Date.now();
await seedDemo(app);
setLatencyEnabled(true);

const server = Bun.serve({
  port: config.port,
  hostname: config.host,
  // Live event streams (`/api/events`) send a heartbeat every 25 s; Bun's default would close them after 10 s.
  idleTimeout: 60,
  fetch(request) {
    // Diagnostics for the verification script; not part of the product API.
    const { pathname } = new URL(request.url);
    if (pathname === '/__demo/stats') return Response.json(demoStats());
    // Stands in for Stream's one-time upload URL, so a browser upload in the demo stays on this machine.
    if (pathname.startsWith(DEMO_STREAM_UPLOAD_PATH)) return answerDemoStreamUpload(request);
    // The demo identity provider's sign-in page.
    if (demoSso && pathname === demoSsoAuthorizePath) return demoSso.answerAuthorize(request);
    if (demoSso && pathname === demoSsoLogoutPath) return demoSso.answerEndSession(request);
    return app.fetch(request);
  },
});

const sweep = setInterval(() => {
  try {
    purgeExpiredSessions();
  } catch (err) {
    console.error('[demo] session sweep failed:', err);
  }
}, 60 * 60 * 1000);
sweep.unref?.();

// Safe in demo mode: scheduled drift checks only reach the fake Cloudflare API and the
// stubbed notification transport. The analytics archiver is intentionally not started.
const stopDrift = startDriftScheduler();
// Same reason: the DNS indexer only ever syncs zones from the fake API.
const stopDnsIndexer = startDnsIndexer();
// Same reason: Registrar reminders read the fake registrations; soon after start, so the demo inbox shows them.
const stopRegistrarReminders = startRegistrarReminders(10_000);

let shuttingDown = false;
function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[demo] ${signal} received, shutting down`);
  stopDrift();
  stopDnsIndexer();
  stopRegistrarReminders();
  clearInterval(sweep);
  setTimeout(() => process.exit(0), 3_000).unref?.();
  void Promise.resolve(server.stop(true))
    .catch(() => undefined)
    .finally(() => process.exit(0));
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

const zoneCount = ACCOUNTS.reduce((n, a) => n + a.zones.length, 0);
console.log(
  [
    '',
    `[demo] FlareHub demo is ready (seeded in ${Date.now() - seedStarted} ms)`,
    `[demo]   URL        http://${server.hostname}:${server.port}  (browser origin: ${demoOrigin})`,
    `[demo]   Login      ${OWNER.email} / ${OWNER.password}  (owner)`,
    ...DEMO_USERS.map((u) => `[demo]              ${u.email}  (${u.access}; same password)`),
    `[demo]   Cloudflare fake API, ${ACCOUNTS.length} accounts, ${zoneCount} zones, upstream latency ${configuredLatencyMs()} ms`,
    `[demo]   Data dir   ${demoDataDir} (recreated on every start)`,
    demoPort === config.port ? '' : `[demo]   warning: listening on ${config.port}, expected ${demoPort}`,
    failedSeedSteps.length ? `[demo]   warning: ${failedSeedSteps.length} seed step(s) failed: ${failedSeedSteps.join(', ')}` : '',
    (await dnsLookupsOffline()) ? '' : '[demo]   warning: DNS lookups are not intercepted on this Bun version; the live rule probe asks the system resolver',
  ]
    .filter((line, i) => line || i === 0)
    .join('\n')
);
