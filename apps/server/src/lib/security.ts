import { createHash } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { config } from '../config';

/**
 * Content-Security-Policy of the web UI. Everything the app loads comes from its own origin; the only inline
 * script is the theme bootstrap in index.html, which is allowed by hash rather than by opening up `script-src`.
 * Inline styles stay allowed: the component library positions popovers through `style` attributes. Cloudflare Stream
 * is the one outside origin: video thumbnails and the player come from the account's `customer-<code>` subdomain,
 * and a browser upload goes straight to Stream's one-time upload URL.
 */
export function spaContentSecurityPolicy(inlineScriptHashes: string[] = []): string {
  return [
    "default-src 'self'",
    `script-src 'self'${inlineScriptHashes.map((hash) => ` '${hash}'`).join('')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://*.cloudflarestream.com https://videodelivery.net",
    "font-src 'self' data:",
    "connect-src 'self' https://*.cloudflarestream.com https://upload.videodelivery.net",
    "frame-src https://*.cloudflarestream.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** `sha256-…` source expressions for every inline `<script>` of an HTML document. */
export function inlineScriptHashes(html: string): string[] {
  const hashes: string[] = [];
  for (const match of html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    hashes.push('sha256-' + createHash('sha256').update(match[1]!).digest('base64'));
  }
  return hashes;
}

/** A JSON API response has nothing to load and nothing to be framed for. */
const API_CSP = "default-src 'none'; frame-ancestors 'none'";

/**
 * Headers every response carries. A handler that already set one keeps its own value (the SPA shell sets the CSP
 * that knows its inline script).
 */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  const headers = c.res.headers;
  const set = (name: string, value: string) => { if (!headers.has(name)) headers.set(name, value); };
  set('X-Content-Type-Options', 'nosniff');
  set('X-Frame-Options', 'DENY');
  set('Referrer-Policy', 'same-origin');
  set('Cross-Origin-Opener-Policy', 'same-origin');
  set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  set('Content-Security-Policy', API_CSP);
  // Only over HTTPS: on plain HTTP the header is ignored, and on a LAN install it would be a lie.
  if (config.origin.startsWith('https://')) set('Strict-Transport-Security', 'max-age=31536000');
};

function hostOf(value: string): string | null {
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * True when a browser request comes from the app itself. The `Origin` must be the configured one, or name the very
 * host the request was sent to (covers the Vite dev proxy and an instance reached by more than one name). Another
 * site cannot forge either: browsers set `Origin` and `Host` themselves. The host comparison ignores the scheme,
 * because TLS usually ends at the proxy and the server cannot tell which one the browser used.
 */
export function isSameOrigin(c: Context, origin: string): boolean {
  if (origin === config.origin) return true;
  const originHost = hostOf(origin);
  if (!originHost) return false; // "null" (sandboxed frame, file://) and garbage
  const hosts = [c.req.header('host')];
  if (config.trustProxy > 0) hosts.push(c.req.header('x-forwarded-host')?.split(',')[0]?.trim());
  return hosts.some((host) => host?.toLowerCase() === originHost);
}

/**
 * Refuses state-changing API requests a browser sends on behalf of another site. The session cookie is
 * SameSite=Lax, which already keeps it off cross-site POSTs; this is the second lock, and the one that still holds
 * for "same-site" neighbours such as another app on a sibling subdomain.
 *
 * Requests without an `Origin` header are not from a browser page (curl, scripts, IM callbacks) and carry no
 * ambient cookie a third party could ride on, so they pass.
 */
export const sameOriginWrites: MiddlewareHandler = async (c, next) => {
  const method = c.req.method;
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
  const origin = c.req.header('origin');
  if (origin && !isSameOrigin(c, origin)) {
    return c.json({ error: 'Cross-origin request refused', code: 'cross_origin' }, 403);
  }
  return next();
};
