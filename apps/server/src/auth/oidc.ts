import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createHash } from 'node:crypto';
import { createRemoteJWKSet, customFetch, jwtVerify, type JWTPayload } from 'jose';
import { config } from '../config';
import { generateRandomToken } from '../crypto/vault';
import type { OidcSettings } from './sso-config';
import { ASYMMETRIC_ALGORITHMS, CLOCK_TOLERANCE_S, JWKS_TIMING, onSsoReset, ssoFetch, SsoRefusal, tokenRefusal, type VerifiedIdentity } from './sso';

/**
 * OpenID Connect sign-in: authorization code flow with PKCE (S256), `state` bound to the browser by a cookie and a
 * `nonce` bound to the state. The ID token is checked against the provider's published keys (cached, and fetched
 * again when a token names a key the cache does not have, which is how providers rotate), plus `iss`, `aud`, `exp`,
 * `iat` and `nonce`.
 */

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
  code_challenge_methods_supported?: string[];
}

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const FLOW_TTL_MS = 10 * 60 * 1000;
export const OIDC_COOKIE_NAME = 'flarehub_oidc';
const COOKIE_PATH = '/api/auth/oidc';

let discoveryCache: { issuer: string; fetchedAt: number; doc: Discovery } | null = null;
let keySet: { uri: string; keys: ReturnType<typeof createRemoteJWKSet> } | null = null;

interface PendingFlow {
  nonce: string;
  verifier: string;
  next: string;
  issuer: string;
  expiresAt: number;
}
const pending = new Map<string, PendingFlow>();

onSsoReset(() => {
  discoveryCache = null;
  keySet = null;
  pending.clear();
});

export function redirectUri(): string {
  return `${config.origin}/api/auth/oidc/callback`;
}

const trimSlash = (value: string) => value.replace(/\/+$/, '');

/** An endpoint from discovery: HTTPS, or plain HTTP only when the issuer itself is a loopback HTTP URL. */
function endpoint(value: unknown, issuer: string, name: string): string {
  if (typeof value !== 'string') throw new SsoRefusal('provider_unreachable', `discovery has no ${name}`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SsoRefusal('provider_unreachable', `discovery ${name} is not a URL`);
  }
  const plainAllowed = new URL(issuer).protocol === 'http:';
  if (url.protocol !== 'https:' && !(plainAllowed && url.protocol === 'http:')) {
    throw new SsoRefusal('provider_unreachable', `discovery ${name} must use https`);
  }
  return url.toString();
}

/** An endpoint sign-in can do without: one that is missing or unusable is left out instead of failing sign-in. */
function optionalEndpoint(value: unknown, issuer: string, name: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  try {
    return endpoint(value, issuer, name);
  } catch {
    return undefined;
  }
}

/** The provider's discovery document, cached for an hour; its `issuer` must be the configured one. */
export async function discover(settings: OidcSettings): Promise<Discovery> {
  if (discoveryCache?.issuer === settings.issuer && Date.now() - discoveryCache.fetchedAt < DISCOVERY_TTL_MS) {
    return discoveryCache.doc;
  }
  const url = `${trimSlash(settings.issuer)}/.well-known/openid-configuration`;
  let raw: Record<string, unknown>;
  try {
    const response = await ssoFetch(url, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`discovery answered HTTP ${response.status}`);
    raw = (await response.json()) as Record<string, unknown>;
  } catch (err) {
    throw new SsoRefusal('provider_unreachable', `discovery failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof raw.issuer !== 'string' || trimSlash(raw.issuer) !== trimSlash(settings.issuer)) {
    throw new SsoRefusal('provider_unreachable', `discovery issuer ${String(raw.issuer)} does not match ${settings.issuer}`);
  }
  const doc: Discovery = {
    issuer: raw.issuer,
    authorization_endpoint: endpoint(raw.authorization_endpoint, settings.issuer, 'authorization_endpoint'),
    token_endpoint: endpoint(raw.token_endpoint, settings.issuer, 'token_endpoint'),
    jwks_uri: endpoint(raw.jwks_uri, settings.issuer, 'jwks_uri'),
    userinfo_endpoint: raw.userinfo_endpoint ? endpoint(raw.userinfo_endpoint, settings.issuer, 'userinfo_endpoint') : undefined,
    end_session_endpoint: optionalEndpoint(raw.end_session_endpoint, settings.issuer, 'end_session_endpoint'),
    token_endpoint_auth_methods_supported: Array.isArray(raw.token_endpoint_auth_methods_supported)
      ? (raw.token_endpoint_auth_methods_supported as string[])
      : undefined,
    code_challenge_methods_supported: Array.isArray(raw.code_challenge_methods_supported)
      ? (raw.code_challenge_methods_supported as string[])
      : undefined,
  };
  if (doc.code_challenge_methods_supported && !doc.code_challenge_methods_supported.includes('S256')) {
    throw new SsoRefusal('provider_unreachable', 'the provider does not support PKCE with S256');
  }
  discoveryCache = { issuer: settings.issuer, fetchedAt: Date.now(), doc };
  return doc;
}

function keysFor(uri: string) {
  if (keySet?.uri !== uri) {
    keySet = {
      uri,
      keys: createRemoteJWKSet(new URL(uri), {
        cacheMaxAge: JWKS_TIMING.cacheMaxAgeMs,
        cooldownDuration: JWKS_TIMING.cooldownMs,
        [customFetch]: (url: string, options: RequestInit) => ssoFetch(url, options),
      }),
    };
  }
  return keySet.keys;
}

function sweep(now: number): void {
  for (const [state, flow] of pending) if (flow.expiresAt <= now) pending.delete(state);
}

/**
 * Starts a sign-in: remembers state, nonce and PKCE verifier on the server, binds the state to this browser with
 * an httpOnly cookie, and returns the provider URL to send the browser to.
 */
export async function beginOidcFlow(c: Context, settings: OidcSettings, next: string): Promise<string> {
  const doc = await discover(settings);
  const now = Date.now();
  sweep(now);
  const state = generateRandomToken();
  const nonce = generateRandomToken();
  const verifier = generateRandomToken();
  pending.set(state, { nonce, verifier, next, issuer: settings.issuer, expiresAt: now + FLOW_TTL_MS });
  // Lax, not Strict: the provider sends the browser back with a top-level cross-site GET, which Lax still carries.
  setCookie(c, OIDC_COOKIE_NAME, state, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: config.origin.startsWith('https://'),
    path: COOKIE_PATH,
    maxAge: Math.floor(FLOW_TTL_MS / 1000),
  });
  const url = new URL(doc.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', settings.clientId);
  url.searchParams.set('redirect_uri', redirectUri());
  url.searchParams.set('scope', settings.scopes);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

/** Takes the flow a callback belongs to, once: the state must be pending and must be the one this browser started. */
export function consumeOidcFlow(c: Context, state: string | undefined): PendingFlow | null {
  const cookie = getCookie(c, OIDC_COOKIE_NAME);
  deleteCookie(c, OIDC_COOKIE_NAME, { path: COOKIE_PATH });
  if (!state) return null;
  const flow = pending.get(state);
  pending.delete(state);
  if (!flow || cookie !== state || flow.expiresAt <= Date.now()) return null;
  return flow;
}

function emailVerified(value: unknown): boolean {
  return value === true || value === 'true';
}

/**
 * Exchanges the code (with the PKCE verifier), verifies the ID token and returns the identity. Email and its
 * verification come from the ID token, or from userinfo when the token carries no email.
 */
export async function completeOidcFlow(
  settings: OidcSettings,
  flow: PendingFlow,
  params: { code: string; iss?: string }
): Promise<{ identity: VerifiedIdentity; next: string }> {
  if (flow.issuer !== settings.issuer) throw new SsoRefusal('invalid_state', 'the provider changed during the sign-in');
  const doc = await discover(settings);
  // RFC 9207: a provider that names itself in the response must name the one this flow went to.
  if (params.iss !== undefined && params.iss !== doc.issuer) throw new SsoRefusal('invalid_token', `response issuer ${params.iss} does not match`);

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: redirectUri(),
    code_verifier: flow.verifier,
  });
  const headers: Record<string, string> = { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' };
  const methods = doc.token_endpoint_auth_methods_supported;
  if (settings.clientSecret && (!methods || methods.includes('client_secret_basic'))) {
    const credentials = `${encodeURIComponent(settings.clientId)}:${encodeURIComponent(settings.clientSecret)}`;
    headers.Authorization = `Basic ${Buffer.from(credentials).toString('base64')}`;
  } else {
    body.set('client_id', settings.clientId);
    if (settings.clientSecret) body.set('client_secret', settings.clientSecret);
  }

  let tokens: Record<string, unknown>;
  try {
    const response = await ssoFetch(doc.token_endpoint, { method: 'POST', headers, body: body.toString() });
    tokens = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      const error = typeof tokens.error === 'string' ? tokens.error : `HTTP ${response.status}`;
      if (error === 'invalid_client' || error === 'unauthorized_client') {
        throw new SsoRefusal('sso_misconfigured', `the provider refused the client credentials (${error})`);
      }
      if (response.status >= 500) throw new SsoRefusal('provider_unreachable', `token endpoint answered ${error}`);
      throw new SsoRefusal('invalid_state', `the provider refused the code (${error})`);
    }
  } catch (err) {
    if (err instanceof SsoRefusal) throw err;
    throw new SsoRefusal('provider_unreachable', `token request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (typeof tokens.id_token !== 'string') throw new SsoRefusal('invalid_token', 'the token response has no id_token');

  let claims: JWTPayload;
  try {
    ({ payload: claims } = await jwtVerify(tokens.id_token, keysFor(doc.jwks_uri), {
      issuer: doc.issuer,
      audience: settings.clientId,
      algorithms: ASYMMETRIC_ALGORITHMS,
      clockTolerance: CLOCK_TOLERANCE_S,
      requiredClaims: ['sub', 'exp', 'iat'],
    }));
  } catch (err) {
    throw tokenRefusal(err);
  }
  if (claims.nonce !== flow.nonce) throw new SsoRefusal('invalid_token', 'nonce does not match this sign-in');
  // With several audiences the token must have been issued to FlareHub itself.
  if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== settings.clientId) {
    throw new SsoRefusal('invalid_token', 'authorized party (azp) is not this client');
  }
  const subject = claims.sub!;

  let email = typeof claims.email === 'string' ? claims.email : null;
  let verified = emailVerified(claims.email_verified);
  if (!email && doc.userinfo_endpoint && typeof tokens.access_token === 'string') {
    const info = await userinfo(doc.userinfo_endpoint, tokens.access_token);
    // Userinfo is only trusted for the same subject the ID token names.
    if (info.sub === subject && typeof info.email === 'string') {
      email = info.email;
      verified = emailVerified(info.email_verified);
    }
  }

  // Kept with the session only when signing out of the provider will need it as `id_token_hint`.
  const keepIdToken = settings.logout && Boolean(doc.end_session_endpoint);
  return {
    identity: {
      provider: 'oidc', issuer: doc.issuer, subject, email, emailVerified: verified, claims,
      ...(keepIdToken ? { idToken: tokens.id_token } : {}),
    },
    next: flow.next,
  };
}

/**
 * OpenID Connect RP-Initiated Logout 1.0: where to send the browser so the provider ends its session too and then
 * returns to FlareHub's sign-in page. Null when the provider publishes no end-session endpoint or cannot be reached
 * (signing out of FlareHub has happened either way).
 */
export async function oidcLogoutUrl(settings: OidcSettings, idToken: string): Promise<string | null> {
  if (!settings.logout) return null;
  let doc: Discovery;
  try {
    doc = await discover(settings);
  } catch {
    return null;
  }
  if (!doc.end_session_endpoint) return null;
  const url = new URL(doc.end_session_endpoint);
  url.searchParams.set('id_token_hint', idToken);
  url.searchParams.set('post_logout_redirect_uri', `${config.origin}/login`);
  url.searchParams.set('client_id', settings.clientId);
  return url.toString();
}

async function userinfo(url: string, accessToken: string): Promise<Record<string, unknown>> {
  try {
    const response = await ssoFetch(url, { headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}` } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  } catch (err) {
    throw new SsoRefusal('provider_unreachable', `userinfo failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
