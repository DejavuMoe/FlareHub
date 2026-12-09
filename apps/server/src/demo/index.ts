import './env';
// `./env` must stay the first import: it pins the environment before config.ts is evaluated.
import { blockDnsLookups } from './offline';

/**
 * FlareHub demo mode: the real server on 127.0.0.1 backed by a stateful in-memory fake
 * Cloudflare API and a throwaway data directory. Start it with `pnpm --filter
 * @flarehub/server demo` (or `bun src/demo/index.ts`).
 *
 * Environment:
 * - FLAREHUB_DEMO_ORIGIN      browser origin when the web UI is served elsewhere (e.g. the Vite
 *                             dev server proxying /api): `http://localhost:5199`
 * - FLAREHUB_DEMO_LATENCY_MS  artificial latency of every upstream call (default 120, 0 = off)
 * - FLAREHUB_DEMO_PORT        listen port (default 3466)
 *
 * The server itself lives in main.ts and is imported dynamically: hostname lookups have to be
 * taken offline before the first server module is linked (see offline.ts).
 */

blockDnsLookups();
await import('./main');
