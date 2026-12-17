import { createRemoteJWKSet, customFetch, jwtVerify, type JWTPayload } from 'jose';
import type { AccessSettings } from './sso-config';
import { CLOCK_TOLERANCE_S, JWKS_TIMING, onSsoReset, ssoFetch, SsoRefusal, tokenRefusal, type VerifiedIdentity } from './sso';

/**
 * Cloudflare Access in front of FlareHub. Access signs every request it lets through with a JWT in the
 * `Cf-Access-Jwt-Assertion` header; that header is the only thing trusted. The `CF_Authorization` cookie alone and
 * the plain `Cf-Access-Authenticated-User-Email` header are never read: anything that reaches FlareHub without
 * passing Access could set them.
 *
 * The token must be signed by a key from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (cached and
 * refetched when Access rotates keys), issued by that team domain, for one of the configured AUD tags, and current.
 */

export const ACCESS_ASSERTION_HEADER = 'cf-access-jwt-assertion';
/** Where a browser behind Access ends its Access session. */
export const ACCESS_LOGOUT_PATH = '/cdn-cgi/access/logout';

let keySet: { origin: string; keys: ReturnType<typeof createRemoteJWKSet> } | null = null;
onSsoReset(() => {
  keySet = null;
});

function keysFor(teamOrigin: string) {
  if (keySet?.origin !== teamOrigin) {
    keySet = {
      origin: teamOrigin,
      keys: createRemoteJWKSet(new URL(`${teamOrigin}/cdn-cgi/access/certs`), {
        cacheMaxAge: JWKS_TIMING.cacheMaxAgeMs,
        cooldownDuration: JWKS_TIMING.cooldownMs,
        [customFetch]: (url: string, options: RequestInit) => ssoFetch(url, options),
      }),
    };
  }
  return keySet.keys;
}

export async function verifyAccessAssertion(token: string, settings: AccessSettings): Promise<VerifiedIdentity> {
  let claims: JWTPayload;
  try {
    ({ payload: claims } = await jwtVerify(token, keysFor(settings.teamOrigin), {
      issuer: settings.teamOrigin,
      audience: settings.audiences,
      // Access signs with RS256.
      algorithms: ['RS256'],
      clockTolerance: CLOCK_TOLERANCE_S,
      requiredClaims: ['sub', 'exp'],
    }));
  } catch (err) {
    throw tokenRefusal(err);
  }
  const subject = claims.sub;
  if (!subject) throw new SsoRefusal('invalid_token', 'the Access token has no subject');
  // A service token carries a `common_name` and no email: it identifies a machine, not a FlareHub user.
  const email = typeof claims.email === 'string' && claims.email ? claims.email : null;
  // Access only issues an email after the identity provider authenticated the person.
  return { provider: 'access', issuer: settings.teamOrigin, subject, email, emailVerified: email !== null, claims };
}
