/**
 * Single sign-on for FlareHub itself: an OpenID Connect provider (authorization code + PKCE) and Cloudflare Access
 * (the signed `Cf-Access-Jwt-Assertion` header). Both are configured through the server environment and off by default.
 */

export const SSO_PROVIDERS = ['oidc', 'access'] as const;
export type SsoProvider = (typeof SSO_PROVIDERS)[number];

/**
 * Why a single sign-on attempt did not end in a session. The server sends one of these back to the sign-in page
 * (`/login?ssoError=<code>`, or `ssoError` in `/api/auth/status` for Cloudflare Access); the page words it.
 */
export const SSO_ERROR_CODES = [
  /** Discovery, the token endpoint or the signing keys could not be reached or made no sense. */
  'provider_unreachable',
  /** The provider sent the user back with an error (they cancelled, or the provider refused them). */
  'provider_error',
  /** The sign-in took too long, was already used, or did not start in this browser. */
  'invalid_state',
  /** The identity token failed verification: signature, issuer, audience, expiry or nonce. */
  'invalid_token',
  /** The provider did not vouch for the email address. */
  'email_unverified',
  /** The email address belongs to a domain that may not sign in. */
  'domain_not_allowed',
  /** Nobody in FlareHub has this email address and automatic accounts are off. */
  'not_provisioned',
  /** The matching FlareHub user is disabled. */
  'account_disabled',
  /** The FlareHub user is already linked to another identity of the same provider. */
  'identity_conflict',
  /**
   * Roles follow the provider (`*_SYNC_ROLES`) and the sign-in maps to no role: the person is in none of the mapped
   * groups and there is no default role.
   */
  'no_role',
  /** The server's SSO settings do not work (for example the default role does not exist). */
  'sso_misconfigured',
  /** Too many failed attempts from this address. */
  'too_many_attempts',
] as const;
export type SsoErrorCode = (typeof SSO_ERROR_CODES)[number];

export function isSsoErrorCode(value: unknown): value is SsoErrorCode {
  return typeof value === 'string' && (SSO_ERROR_CODES as readonly string[]).includes(value);
}

/** What the sign-in page needs to know about the configured single sign-on (`/api/auth/status` → `sso`). */
export interface SsoStatusView {
  /** Present when an OpenID Connect provider is configured; `name` is shown on the button. */
  oidc?: { name: string };
  /** True when FlareHub trusts Cloudflare Access assertions. */
  access: boolean;
  /** Password and passkey sign-in are limited to the Owner (the recovery path). */
  ssoOnly: boolean;
}

/** One SSO identity linked to a FlareHub user, as the users admin page lists it. */
export interface SsoIdentityView {
  id: string;
  provider: SsoProvider;
  /** Issuer URL of the provider (the OIDC issuer, or `https://<team>.cloudflareaccess.com`). */
  issuer: string;
  /** Stable subject identifier at the provider. */
  subject: string;
  /** Email address the provider reported when the identity was linked or last used. */
  email: string;
  createdAt: number;
  lastLoginAt: number | null;
}
