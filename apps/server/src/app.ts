import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { config } from './config';
import { sqlite } from './db';
import { authRoutes } from './routes/auth';
import { accessTokenRoutes } from './routes/access-tokens';
import { oidcRoutes } from './routes/sso';
import { rbacRoutes } from './routes/rbac';
import { credentialRoutes } from './routes/credentials';
import { assetRoutes } from './routes/assets';
import { auditRoutes } from './routes/audit';
import { snapshotRoutes, zoneSnapshotRoutes } from './routes/snapshots';
import { dnsRoutes, zoneDnsRoutes } from './routes/dns';
import { analyticsRoutes, cacheRoutes, sslRoutes } from './routes/zone-ops';
import { observatoryRoutes } from './routes/observatory';
import { certificateRoutes } from './routes/certificates';
import { originCaRoutes } from './routes/origin-ca';
import { customCertificateRoutes } from './routes/custom-certificates';
import { originPullRoutes } from './routes/origin-pulls';
import { clientCertificateRoutes } from './routes/client-certificates';
import { accountAccessRuleRoutes, zoneAccessRuleRoutes } from './routes/access-rules';
import { firewallToolRoutes } from './routes/firewall-tools';
import { dnsAccountRoutes } from './routes/dns-account';
import { dnsSettingsRoutes } from './routes/dns-settings';
import { rulesetRoutes } from './routes/rulesets';
import { wafRoutes } from './routes/waf';
import { botRoutes } from './routes/bots';
import { securityEventRoutes } from './routes/security-events';
import { ddosRoutes } from './routes/ddos';
import { ruleListRoutes } from './routes/rule-lists';
import { bulkRedirectRoutes } from './routes/bulk-redirects';
import { accountWafRoutes } from './routes/account-waf';
import { webAnalyticsRoutes } from './routes/web-analytics';
import { turnstileRoutes } from './routes/turnstile';
import { rulePackRoutes, zoneRulePackRoutes } from './routes/rule-packs';
import { accountLoadBalancingRoutes, healthCheckRoutes, zoneLoadBalancingRoutes } from './routes/load-balancing';
import { customHostnameRoutes } from './routes/custom-hostnames';
import { accountLogpushRoutes, zoneLogpushRoutes } from './routes/logpush';
import { zeroTrustRoutes } from './routes/zero-trust';
import { accessRoutes } from './routes/access';
import { gatewayRoutes } from './routes/gateway';
import { workerVersionRoutes } from './routes/worker-versions';
import { aiProductRoutes } from './routes/ai-products';
import { registrarRoutes } from './routes/registrar';
import { alertRoutes } from './routes/alerts';
import { billingRoutes, zonePlanRoutes } from './routes/billing';
import { cfAuditRoutes } from './routes/cf-audit';
import { memberRoutes } from './routes/members';
import { apiTokenRoutes } from './routes/api-tokens';
import { queueRoutes } from './routes/queues';
import { emailSendingAccountRoutes, zoneEmailSendingRoutes } from './routes/email-sending';
import { hyperdriveRoutes } from './routes/hyperdrive';
import { vectorizeRoutes } from './routes/vectorize';
import { secretsStoreRoutes } from './routes/secrets-store';
import { imagesRoutes } from './routes/images';
import { streamRoutes } from './routes/stream';
import { zoneExtrasRoutes } from './routes/zone-extras';
import { spectrumRoutes, waitingRoomRoutes, zarazRoutes } from './routes/traffic-apps';
import { blueprintRoutes, bulkJobRoutes, zoneTweakRoutes, zoneSettingRoutes } from './routes/tweaks';
import { liveEventRoutes } from './routes/live-events';
import { openapiRoutes } from './routes/openapi';
import { computeAccountRoutes, zoneWorkerRoutes } from './routes/compute';
import { workerBindingRoutes } from './routes/worker-bindings';
import { storageAccountRoutes } from './routes/storage';
import { r2OpsRoutes } from './routes/r2-ops';
import { storageTransferRoutes } from './routes/storage-transfer';
import { pagesGitRoutes } from './routes/pages-git';
import { zoneLifecycleRoutes } from './routes/zone-lifecycle';
import { securityTxtRoutes, zoneHoldRoutes } from './routes/zone-protection';
import { leakedCredentialRoutes } from './routes/leaked-credentials';
import { pageRuleRoutes } from './routes/page-rules';
import { managedTransformRoutes, urlNormalizationRoutes } from './routes/rule-settings';
import { snippetRoutes, snippetRuleRoutes } from './routes/snippets';
import { errorAssetRoutes, errorPageRoutes } from './routes/custom-errors';
import { apiShieldRoutes, clientSecurityRoutes } from './routes/client-security';
import { networkAccountRoutes, zoneEmailRoutingRoutes } from './routes/network';
import { CloudflareApiError } from './cloudflare/client';
import { RateLimitExceededError } from './cloudflare/rate-limiter';
import { ApiError } from './lib/errors';
import { inlineScriptHashes, sameOriginWrites, securityHeaders, spaContentSecurityPolicy } from './lib/security';
import type { AppEnv } from './lib/http';
import { mountMcp } from './mcp/mount';
import { mountDriftTerraformRoutes } from './routes/drift-terraform';
import { currentRequestId, log, requestContext, requestIdFrom } from './lib/log';

const startedAt = Date.now();

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Serves the built SPA from `webDistDir`. Real files are served directly; any other
 * non-API path falls back to index.html so client-side routing works on deep links.
 */
function serveSpa(webDistDir: string, pathname: string): Response | null {
  const indexPath = resolve(webDistDir, 'index.html');
  if (!existsSync(indexPath)) return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    decoded = '/';
  }
  const candidate = resolve(webDistDir, `.${decoded}`);
  const insideRoot = candidate === webDistDir || candidate.startsWith(webDistDir + sep);

  if (insideRoot && candidate !== webDistDir && isFile(candidate)) {
    const headers: Record<string, string> = {};
    // Vite emits content-hashed files under /assets — safe to cache forever.
    if (decoded.startsWith('/assets/')) headers['Cache-Control'] = 'public, max-age=31536000, immutable';
    return new Response(Bun.file(candidate), { headers });
  }

  // Missing files that look like static assets should 404 instead of returning HTML.
  if (extname(decoded) && extname(decoded) !== '.html') return null;

  return new Response(Bun.file(indexPath), {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': shellPolicy(indexPath),
    },
  });
}

let shellPolicyCache: { key: string; policy: string } | null = null;

/** CSP of the SPA shell, with the hashes of its inline scripts; recomputed when index.html changes on disk. */
function shellPolicy(indexPath: string): string {
  const stat = statSync(indexPath);
  const key = `${indexPath}:${stat.mtimeMs}:${stat.size}`;
  if (shellPolicyCache?.key !== key) {
    shellPolicyCache = { key, policy: spaContentSecurityPolicy(inlineScriptHashes(readFileSync(indexPath, 'utf8'))) };
  }
  return shellPolicyCache.policy;
}

/**
 * Gives the request an id (a well-formed inbound `X-Request-Id` is kept, so a proxy's id lines up with ours),
 * runs the rest inside that log context and returns the id on the response.
 */
export const requestTracing: MiddlewareHandler = async (c, next) => {
  const requestId = requestIdFrom(c.req.header('x-request-id'));
  const started = performance.now();
  await requestContext.run({ requestId }, next);
  c.header('X-Request-Id', requestId);
  const { pathname } = new URL(c.req.url);
  if (config.logRequests && (pathname.startsWith('/api/') || pathname.startsWith('/mcp')) && pathname !== '/api/health') {
    requestContext.run({ requestId }, () =>
      log.info(`${c.req.method} ${pathname} ${c.res.status} ${Math.round(performance.now() - started)}ms`));
  }
};

/** Turns whatever a handler threw into the response the client gets. */
export function handleAppError(err: Error, c: Context): Response {
  if (err instanceof HTTPException) return err.getResponse();
  if (err instanceof ApiError) return c.json({ error: err.message, ...err.details }, err.status);
  if (err instanceof RateLimitExceededError) {
    return c.json({ error: err.message, retryAfterMs: err.retryAfterMs }, 429);
  }
  if (err instanceof CloudflareApiError) {
    // Upstream messages are already sanitized by the Cloudflare client.
    return c.json({ error: `Cloudflare API error: ${err.message}`, cfStatus: err.status, cfErrors: err.errors }, 502);
  }
  log.error('Unhandled error:', err);
  // The id is what someone reporting the failure can quote, and what finds this line in the log.
  return c.json({ error: 'Internal server error', requestId: currentRequestId() }, 500);
}

/** Upper bound for any `/api/auth` request body. */
export const AUTH_BODY_LIMIT = 64 * 1024;

export function createApp(opts: { webDistDir?: string } = {}) {
  const webDistDir = resolve(opts.webDistDir ?? config.webDistDir);

  const app = new Hono<AppEnv>()
    // First, so everything after it, including the error handler, runs inside the request's log context.
    .use(requestTracing)
    .use(securityHeaders)
    .use('/api/*', sameOriginWrites)
    .get('/api/health', (c) => {
      const base = { version: config.version, uptimeMs: Date.now() - startedAt, time: new Date().toISOString() };
      try {
        // The process answering is not enough: a server that cannot read its database serves nothing useful.
        sqlite.query('SELECT 1').get();
        return c.json({ status: 'ok', ...base });
      } catch {
        return c.json({ status: 'unavailable', ...base }, 503);
      }
    })
    // Sign-in, bootstrap and passkey bodies are a few KB and most of them arrive before any session exists: keep an
    // anonymous client from making the server buffer the runtime's whole default body size.
    .use('/api/auth/*', bodyLimit({ maxSize: AUTH_BODY_LIMIT, onError: (c) => c.json({ error: 'Request body is too large' }, 413) }))
    .route('/api/auth', authRoutes)
    .route('/api/access-tokens', accessTokenRoutes)
    .route('/api/auth/oidc', oidcRoutes)
    .route('/api/rbac', rbacRoutes)
    .route('/api/credentials', credentialRoutes)
    .route('/api/assets', assetRoutes)
    .route('/api/audit', auditRoutes)
    // M3 site workbench (zone scoped)
    .route('/api/zones/:zoneId/dns', zoneDnsRoutes)
    .route('/api/zones/:zoneId/ssl', sslRoutes)
    .route('/api/zones/:zoneId/certificates', certificateRoutes)
    .route('/api/zones/:zoneId/origin-certificates', originCaRoutes)
    .route('/api/zones/:zoneId/custom-certificates', customCertificateRoutes)
    .route('/api/zones/:zoneId/origin-pulls', originPullRoutes)
    .route('/api/zones/:zoneId/client-certificates', clientCertificateRoutes)
    .route('/api/zones/:zoneId/custom-hostnames', customHostnameRoutes)
    .route('/api/zones/:zoneId/dns-settings', dnsSettingsRoutes)
    .route('/api/zones/:zoneId/cache', cacheRoutes)
    .route('/api/zones/:zoneId/speed', observatoryRoutes)
    .route('/api/zones/:zoneId/rulesets', rulesetRoutes)
    .route('/api/zones/:zoneId/waf', wafRoutes)
    .route('/api/zones/:zoneId/ddos', ddosRoutes)
    .route('/api/zones/:zoneId/bots', botRoutes)
    .route('/api/zones/:zoneId/security-events', securityEventRoutes)
    .route('/api/zones/:zoneId/firewall/access-rules', zoneAccessRuleRoutes)
    .route('/api/zones/:zoneId/firewall', firewallToolRoutes)
    .route('/api/zones/:zoneId/hold', zoneHoldRoutes)
    .route('/api/zones/:zoneId/security-txt', securityTxtRoutes)
    .route('/api/zones/:zoneId/leaked-credentials', leakedCredentialRoutes)
    .route('/api/zones/:zoneId/snippets', snippetRoutes)
    .route('/api/zones/:zoneId/snippet-rules', snippetRuleRoutes)
    .route('/api/zones/:zoneId/error-assets', errorAssetRoutes)
    .route('/api/zones/:zoneId/error-pages', errorPageRoutes)
    .route('/api/zones/:zoneId/managed-transforms', managedTransformRoutes)
    .route('/api/zones/:zoneId/url-normalization', urlNormalizationRoutes)
    .route('/api/zones/:zoneId/page-rules', pageRuleRoutes)
    .route('/api/zones/:zoneId/client-security', clientSecurityRoutes)
    .route('/api/zones/:zoneId/api-shield', apiShieldRoutes)
    .route('/api/zones/:zoneId/analytics', analyticsRoutes)
    .route('/api/zones/:zoneId/logpush', zoneLogpushRoutes)
    .route('/api/zones/:zoneId/tweaks', zoneTweakRoutes)
    .route('/api/zones/:zoneId/rule-packs', zoneRulePackRoutes)
    .route('/api/zones/:zoneId/settings', zoneSettingRoutes)
    .route('/api/zones/:zoneId/snapshots', zoneSnapshotRoutes)
    .route('/api/zones/:zoneId/plan', zonePlanRoutes)
    // V2 Developer Platform & Network (zone scoped)
    .route('/api/zones/:zoneId/workers', zoneWorkerRoutes)
    .route('/api/zones/:zoneId/email-routing', zoneEmailRoutingRoutes)
    .route('/api/zones/:zoneId/email-sending', zoneEmailSendingRoutes)
    .route('/api/zones/:zoneId/load-balancing', zoneLoadBalancingRoutes)
    .route('/api/zones/:zoneId/health-checks', healthCheckRoutes)
    .route('/api/zones/:zoneId/waiting-rooms', waitingRoomRoutes)
    .route('/api/zones/:zoneId/spectrum', spectrumRoutes)
    .route('/api/zones/:zoneId/zaraz', zarazRoutes)
    // V2 Developer Platform & Network (account scoped)
    .route('/api/accounts/:accountId', computeAccountRoutes)
    .route('/api/accounts/:accountId', workerBindingRoutes)
    .route('/api/accounts/:accountId/worker-versions/:scriptName', workerVersionRoutes)
    .route('/api/accounts/:accountId', storageAccountRoutes)
    .route('/api/accounts/:accountId', storageTransferRoutes)
    .route('/api/accounts/:accountId', pagesGitRoutes)
    .route('/api/accounts/:accountId', networkAccountRoutes)
    .route('/api/accounts/:accountId/dns', dnsAccountRoutes)
    .route('/api/accounts/:accountId/firewall/access-rules', accountAccessRuleRoutes)
    .route('/api/accounts/:accountId/rules/lists', ruleListRoutes)
    .route('/api/accounts/:accountId/rules/redirects', bulkRedirectRoutes)
    .route('/api/accounts/:accountId/rules/waf', accountWafRoutes)
    .route('/api/accounts/:accountId/web-analytics', webAnalyticsRoutes)
    .route('/api/accounts/:accountId/turnstile', turnstileRoutes)
    .route('/api/accounts/:accountId/load-balancing', accountLoadBalancingRoutes)
    .route('/api/accounts/:accountId/logpush', accountLogpushRoutes)
    .route('/api/accounts/:accountId/zero-trust', zeroTrustRoutes)
    .route('/api/accounts/:accountId/access', accessRoutes)
    .route('/api/accounts/:accountId/gateway', gatewayRoutes)
    .route('/api/accounts/:accountId/registrar', registrarRoutes)
    .route('/api/accounts/:accountId/alerts', alertRoutes)
    .route('/api/accounts/:accountId/billing', billingRoutes)
    .route('/api/accounts/:accountId/audit-logs', cfAuditRoutes)
    .route('/api/accounts/:accountId/members', memberRoutes)
    .route('/api/accounts/:accountId/api-tokens', apiTokenRoutes)
    .route('/api/accounts/:accountId/queues', queueRoutes)
    .route('/api/accounts/:accountId/email-sending', emailSendingAccountRoutes)
    .route('/api/accounts/:accountId/hyperdrive', hyperdriveRoutes)
    .route('/api/accounts/:accountId/vectorize', vectorizeRoutes)
    .route('/api/accounts/:accountId/secrets-store', secretsStoreRoutes)
    .route('/api/accounts/:accountId/images', imagesRoutes)
    .route('/api/accounts/:accountId/stream', streamRoutes)
    .route('/api/accounts/:accountId/r2-ops', r2OpsRoutes)
    .route('/api/accounts/:accountId', aiProductRoutes)
    // Cross-account tools, M4 blueprints, M5 OpenAPI engine, M7 snapshots
    .route('/api/dns', dnsRoutes)
    .route('/api/blueprints', blueprintRoutes)
    .route('/api/rule-packs', rulePackRoutes)
    .route('/api/bulk-jobs', bulkJobRoutes)
    .route('/api/events', liveEventRoutes)
    .route('/api/openapi', openapiRoutes)
    .route('/api/snapshots', snapshotRoutes)
    .route('/api', zoneExtrasRoutes)
    .route('/api', zoneLifecycleRoutes);

  mountMcp(app);
  mountDriftTerraformRoutes(app);
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  app.get('*', (c) => {
    const { pathname } = new URL(c.req.url);
    if (pathname === '/mcp' || pathname.startsWith('/mcp/')) return c.json({ error: 'Not found' }, 404);
    const res = serveSpa(webDistDir, pathname);
    if (res) return res;
    return c.text('Flarehub web UI is not built. Run `pnpm build` or use the Vite dev server.', 404);
  });

  app.onError(handleAppError);

  return app;
}

/** Hono RPC type for the web client: `hc<AppType>('/')`. */
export type AppType = ReturnType<typeof createApp>;
