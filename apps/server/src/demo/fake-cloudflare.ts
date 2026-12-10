import { setCloudflareFetch } from '../cloudflare/client';
import { cfRateLimiter } from '../cloudflare/rate-limiter';
import openapiSeed from '../data/openapi-seed.json';
import { setDevPlatformFetch } from '../services/dev-platform';
import { setOpenApiFetch } from '../services/openapi-engine';
import { setStorageFetch } from '../services/storage';
import { EGRESS_IP } from './data';
import { registerComputeRoutes } from './fake-compute';
import { registerNetworkRoutes } from './fake-network';
import { registerStorageRoutes } from './fake-storage';
import { registerZoneRoutes } from './fake-zone';
import { refusedLookups } from './offline';
import { dispatch, onUpstreamCall, stats, type FetchLike } from './router';
import { hex, sleep } from './util';

/**
 * Installs the stateful in-memory fake Cloudflare API on every outbound seam of the server:
 *
 * - `setCloudflareFetch` / `setDevPlatformFetch` / `setStorageFetch` → the fake API router;
 * - `setOpenApiFetch` → an OpenAPI document generated from the bundled offline seed;
 * - `globalThis.fetch` → a guard that answers the few remaining callers (public-IP probes,
 *   notification webhooks) locally and refuses everything else, so no request can leave the
 *   machine even from a code path that does not use an injectable transport.
 */

/** Outbound requests refused by the global fetch guard (should stay empty). */
export const blockedFetches: string[] = [];
/** Notification deliveries swallowed by the guard, newest last (`host path`). */
export const deliveredWebhooks: string[] = [];

interface SeedOperation {
  operationId: string;
  method: string;
  path: string;
  tag: string;
  summary: string;
  description?: string;
  parameters?: unknown[];
  requestBody?: unknown;
  permissions?: string[];
}

/** Rebuilds a minimal OpenAPI document from the curated seed so "sync schema" works offline. */
function openApiDocument(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of (openapiSeed as { operations: SeedOperation[] }).operations) {
    const pathParams = [...op.path.matchAll(/\{([^}]+)\}/g)].map((m) => ({
      name: m[1],
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));
    const item = (paths[op.path] ??= {});
    item[op.method.toLowerCase()] = {
      operationId: op.operationId,
      tags: [op.tag],
      summary: op.summary,
      description: op.description ?? '',
      parameters: op.parameters?.length ? op.parameters : pathParams,
      ...(op.requestBody ? { requestBody: { content: { 'application/json': { schema: op.requestBody } } } } : {}),
      ...(op.permissions?.length ? { 'x-api-token-group': op.permissions } : {}),
    };
  }
  return { openapi: '3.0.3', info: { title: 'Cloudflare API (demo offline subset)', version: 'demo' }, paths };
}

const openApiFetch: FetchLike = async (input) => {
  const url = new URL(input);
  if (url.hostname === 'api.github.com') {
    // Commit SHA lookup (`Accept: application/vnd.github.sha`): a stable fake revision.
    return new Response(hex('openapi-schema-commit', 40), { headers: { 'Content-Type': 'text/plain' } });
  }
  return new Response(JSON.stringify(openApiDocument()), { headers: { 'Content-Type': 'application/json' } });
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function isAborted(init?: RequestInit): boolean {
  return Boolean(init?.signal?.aborted);
}

/** Replacement for `globalThis.fetch`: nothing passes through to the network. */
async function guardedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    blockedFetches.push(href);
    console.warn(`[demo] blocked outbound fetch ${href}`);
    return json({ error: 'Demo mode: outbound requests are disabled' }, 503);
  }
  const host = url.hostname.toLowerCase();

  // A Cloudflare call that bypassed the injectable transports still lands on the fake.
  if (host === 'api.cloudflare.com') {
    const request = input instanceof Request ? input : null;
    return dispatch(url.toString(), request ? { method: request.method, headers: request.headers, body: await request.arrayBuffer() } : init);
  }

  // Public egress IP probes (credentials page).
  if (host === 'egress4.flarehub-demo.example') return new Response(`${EGRESS_IP.ipv4}\n`, { headers: { 'Content-Type': 'text/plain' } });
  if (host === 'egress6.flarehub-demo.example') return new Response(`${EGRESS_IP.ipv6}\n`, { headers: { 'Content-Type': 'text/plain' } });

  // Notification providers: accepted locally, never delivered.
  if (host === 'api.telegram.org') {
    if (url.pathname.endsWith('/getUpdates')) {
      // Long polling: hold the request like Telegram would, so the poller does not spin.
      for (let waited = 0; waited < 25_000 && !isAborted(init); waited += 500) await sleep(500);
      return json({ ok: true, result: [] });
    }
    deliveredWebhooks.push(`${host} ${url.pathname.replace(/bot[^/]+/, 'bot<token>')}`);
    return json({ ok: true, result: { message_id: deliveredWebhooks.length } });
  }
  if (host === 'open.feishu.cn') {
    deliveredWebhooks.push(`${host} ${url.pathname}`);
    return json({ code: 0, StatusCode: 0, msg: 'ok', tenant_access_token: 'demo-tenant-access-token', expire: 7200 });
  }
  if (host.endsWith('.example') || host === 'example') {
    deliveredWebhooks.push(`${host} ${url.pathname}`);
    if (deliveredWebhooks.length > 200) deliveredWebhooks.splice(0, deliveredWebhooks.length - 200);
    return json({ ok: true, code: 0, StatusCode: 0 });
  }

  blockedFetches.push(`${(init?.method ?? 'GET').toUpperCase()} ${url.origin}${url.pathname}`);
  console.warn(`[demo] blocked outbound fetch ${(init?.method ?? 'GET').toUpperCase()} ${url.origin}${url.pathname}`);
  return json({ error: 'Demo mode: outbound requests are disabled' }, 503);
}

let installed = false;

export function installFakeCloudflare(): void {
  if (installed) return;
  installed = true;

  registerZoneRoutes();
  registerComputeRoutes();
  registerStorageRoutes();
  registerNetworkRoutes();

  setCloudflareFetch(dispatch);
  setDevPlatformFetch(dispatch);
  setStorageFetch(dispatch);
  setOpenApiFetch(openApiFetch);
  globalThis.fetch = Object.assign(guardedFetch, { preconnect: () => undefined }) as unknown as typeof fetch;

  // The local limiter mirrors Cloudflare's 1,200 requests / 5 minutes per identity. A demo
  // session that clicks through every page (or the verification script) would exhaust it, so
  // the buckets are cleared well before that point.
  let sinceReset = 0;
  onUpstreamCall(() => {
    if (++sinceReset >= 600) {
      sinceReset = 0;
      cfRateLimiter.reset();
    }
  });
}

/** Counters reported by `GET /__demo/stats` (used by the verification script). */
export function demoStats() {
  return {
    upstreamCalls: stats.calls,
    unhandled: [...stats.unhandled].map(([request, count]) => ({ request, count })),
    crashes: stats.crashes,
    blockedFetches,
    deliveredWebhooks: deliveredWebhooks.length,
    refusedLookups: refusedLookups.length,
  };
}
