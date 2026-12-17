import { OWNER } from './data';
import { verifyCompute } from './verify-compute';
import { verifyHub } from './verify-hub';
import { createVerifyContext } from './verify-lib';
import { verifyNetwork } from './verify-network';
import { verifyStorage } from './verify-storage';
import { verifyTransfer } from './verify-transfer';
import { verifyZones } from './verify-zone';

/**
 * Throwaway verification of a running demo server: signs in as the owner, calls every GET
 * endpoint the web UI uses for every account / zone / resource, exercises a representative
 * write per area and reports failures plus the number of upstream calls the fake Cloudflare
 * API did not handle.
 *
 *   bun src/demo/verify.ts [baseUrl]        (default http://127.0.0.1:3466)
 *   FLAREHUB_DEMO_VERIFY_ONLY=zones,hub     run only some areas
 */

const baseUrl = (process.argv[2] || process.env.FLAREHUB_DEMO_URL || `http://127.0.0.1:${process.env.FLAREHUB_DEMO_PORT || 3466}`).replace(/\/+$/, '');
const only = (process.env.FLAREHUB_DEMO_VERIFY_ONLY || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const ctx = createVerifyContext(baseUrl);
const started = Date.now();

async function demoStats(): Promise<any> {
  const res = await ctx.request('GET', '/__demo/stats');
  return res.status === 200 ? res.body : null;
}

const before = await demoStats();
if (!before) {
  console.error(`No demo server answers at ${baseUrl} (start it with: bun src/demo/index.ts)`);
  process.exit(2);
}

await ctx.section('auth', async () => {
  await ctx.send('POST', '/api/auth/login', { email: OWNER.email, password: OWNER.password });
  const me = await ctx.get('/api/auth/me');
  ctx.check(me?.user?.email === OWNER.email, 'owner session', JSON.stringify(me).slice(0, 200));
  ctx.accounts = (await ctx.get('/api/assets/accounts'))?.accounts ?? [];
  ctx.zones = (await ctx.get('/api/assets/zones'))?.zones ?? [];
  ctx.check(ctx.accounts.length === 3, 'three accounts are connected', `got ${ctx.accounts.length}`);
  ctx.check(ctx.zones.length >= 12, 'twelve zones are mirrored', `got ${ctx.zones.length}`);
});

const areas: Array<[string, () => Promise<void>]> = [
  ['hub', () => verifyHub(ctx)],
  ['zones', () => verifyZones(ctx)],
  ['compute', () => verifyCompute(ctx)],
  ['storage', () => verifyStorage(ctx)],
  ['transfer', () => verifyTransfer(ctx)],
  ['network', () => verifyNetwork(ctx)],
];
for (const [name, run] of areas) {
  if (only.length && !only.includes(name)) continue;
  const failuresBefore = ctx.failures.length;
  const passedBefore = ctx.passed;
  await ctx.section(name, run);
  console.log(`[verify] ${name}: ${ctx.passed - passedBefore} ok, ${ctx.failures.length - failuresBefore} failed`);
}

const after = await demoStats();
const unhandled: Array<{ request: string; count: number }> = after?.unhandled ?? [];
const unhandledLines = unhandled.reduce((n, u) => n + u.count, 0);

console.log('');
if (ctx.failures.length) {
  console.log(`FAILURES (${ctx.failures.length})`);
  console.table(ctx.failures.map((f) => ({ area: f.area, request: f.request.slice(0, 110), status: f.status, detail: f.detail.slice(0, 160) })));
} else {
  console.log('FAILURES (0)');
}
if (unhandled.length) {
  console.log(`Unhandled upstream routes (${unhandled.length} distinct):`);
  for (const u of unhandled) console.log(`  [demo] unhandled ${u.request}  x${u.count}`);
}
if (after?.crashes?.length) {
  console.log(`Fake handler crashes (${after.crashes.length}):`);
  for (const crash of after.crashes.slice(0, 20)) console.log(`  ${String(crash).split('\n')[0]}`);
}
if (after?.blockedFetches?.length) {
  console.log(`Blocked outbound fetches (${after.blockedFetches.length}):`);
  for (const blocked of after.blockedFetches.slice(0, 20)) console.log(`  ${blocked}`);
}
console.log(
  `\n[verify] ${ctx.passed} passed, ${ctx.failures.length} failed, ` +
    `${unhandledLines} "[demo] unhandled" upstream line(s), ${after?.crashes?.length ?? 0} fake crash(es), ` +
    `${after?.blockedFetches?.length ?? 0} blocked outbound fetch(es), ` +
    `${(after?.upstreamCalls ?? 0) - (before.upstreamCalls ?? 0)} upstream calls during the run, ${Date.now() - started} ms`
);
process.exit(ctx.failures.length || unhandledLines || after?.crashes?.length || after?.blockedFetches?.length ? 1 : 0);
