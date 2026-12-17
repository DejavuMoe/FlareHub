import { Hono, type Context } from 'hono';
import type { SsoErrorCode } from '@flarehub/shared';
import { config } from '../config';
import { authLocked, noteAuthFailure } from '../auth/login-limiter';
import { ACCESS_ASSERTION_HEADER, verifyAccessAssertion } from '../auth/cf-access';
import { beginOidcFlow, completeOidcFlow, consumeOidcFlow } from '../auth/oidc';
import { auditRefusal, signInWithIdentity, SsoRefusal } from '../auth/sso';
import { clientIp, type AppEnv } from '../lib/http';
import { log } from '../lib/log';

/**
 * Single sign-on endpoints. No capability is involved: these create sessions, like `/api/auth/login`. The browser
 * reaches them by navigation (not fetch), so every outcome is a redirect: into the app on success, back to the
 * sign-in page with `?ssoError=<code>` otherwise.
 */

/** A same-site path to return to after sign-in; anything else lands on the home page. */
export function safeNext(next: string | undefined): string {
  if (!next?.startsWith('/') || next.startsWith('//') || next.includes('\\') || /[\u0000-\u001f]/.test(next)) return '/';
  const path = next.split(/[?#]/)[0];
  if (path === '/login' || path === '/setup') return '/';
  return next.slice(0, 2000);
}

function loginWithError(c: Context, code: SsoErrorCode) {
  c.header('Cache-Control', 'no-store');
  return c.redirect(`/login?ssoError=${code}`, 302);
}

/** Failures that say someone is replaying or forging responses count against the address, like wrong passwords. */
const SUSPICIOUS: SsoErrorCode[] = ['invalid_state', 'invalid_token'];

async function refused(c: Context, provider: 'oidc' | 'access', err: unknown): Promise<SsoErrorCode> {
  if (!(err instanceof SsoRefusal)) throw err;
  if (!err.audited) await auditRefusal(c, provider, err);
  if (SUSPICIOUS.includes(err.code)) noteAuthFailure({ ip: clientIp(c) });
  if (err.code === 'provider_unreachable' || err.code === 'sso_misconfigured') log.warn(`${provider} sign-in failed: ${err.reason}`);
  return err.code;
}

/**
 * Signs in a request that carries a Cloudflare Access assertion. Null when Access is not configured or the request
 * has no assertion; otherwise whether it worked, and why not.
 */
export async function accessSignIn(c: Context): Promise<{ ok: true; userId: string } | { ok: false; code: SsoErrorCode } | null> {
  const settings = config.sso.access;
  const token = c.req.header(ACCESS_ASSERTION_HEADER);
  if (!settings || !token) return null;
  if (authLocked({ ip: clientIp(c) })) return { ok: false, code: 'too_many_attempts' };
  try {
    const identity = await verifyAccessAssertion(token, settings);
    const { userId } = await signInWithIdentity(c, identity, settings);
    return { ok: true, userId };
  } catch (err) {
    return { ok: false, code: await refused(c, 'access', err) };
  }
}

export const oidcRoutes = new Hono<AppEnv>()
  .get('/start', async (c) => {
    const settings = config.sso.oidc;
    if (!settings) return loginWithError(c, 'sso_misconfigured');
    if (authLocked({ ip: clientIp(c) })) return loginWithError(c, 'too_many_attempts');
    try {
      const url = await beginOidcFlow(c, settings, safeNext(c.req.query('next')));
      c.header('Cache-Control', 'no-store');
      return c.redirect(url, 302);
    } catch (err) {
      return loginWithError(c, await refused(c, 'oidc', err));
    }
  })

  .get('/callback', async (c) => {
    const settings = config.sso.oidc;
    if (!settings) return loginWithError(c, 'sso_misconfigured');
    const query = c.req.query();
    // Taken first, so a state is single use whatever happens next.
    const flow = consumeOidcFlow(c, query.state);
    if (authLocked({ ip: clientIp(c) })) return loginWithError(c, 'too_many_attempts');
    try {
      if (query.error) {
        // The provider's own words stay in the audit log; the page only says the provider refused.
        const detail = `${query.error}${query.error_description ? `: ${query.error_description.slice(0, 200)}` : ''}`;
        throw new SsoRefusal('provider_error', `the provider answered ${detail}`);
      }
      if (!flow) throw new SsoRefusal('invalid_state', 'unknown, expired, reused or foreign state');
      if (!query.code) throw new SsoRefusal('invalid_state', 'the response has no code');
      const { identity, next } = await completeOidcFlow(settings, flow, { code: query.code, iss: query.iss });
      await signInWithIdentity(c, identity, settings);
      c.header('Cache-Control', 'no-store');
      return c.redirect(next, 302);
    } catch (err) {
      return loginWithError(c, await refused(c, 'oidc', err));
    }
  });
