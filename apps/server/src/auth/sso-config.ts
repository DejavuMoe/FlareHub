/**
 * Single sign-on settings, read from the environment together with the rest of the configuration (see config.ts).
 * Everything is off unless its variables are set; a variable that is set but unusable is reported at start, never
 * quietly ignored: a typo in an allowed domain must not open sign-in to everyone.
 */

type Env = Record<string, string | undefined>;

/** Who may sign in through a provider, and what a first sign-in creates. */
export interface SsoPolicy {
  /** Lower-case email domains allowed to sign in; empty allows every domain. */
  allowedDomains: string[];
  /** Create a FlareHub user for a verified email nobody has yet. Off by default. */
  autoProvision: boolean;
  /**
   * Role given when no mapping matches: `viewer`, `operator`, `admin`, a role id or a custom role name. Null (`none`,
   * or left unset while roles are synced) means no role: such a sign-in is refused.
   */
  defaultRole: string | null;
  /** Claim (dotted path, e.g. `groups` or `custom.groups`) whose values pick the role. */
  roleClaim: string | null;
  /** `claim value → role`, first match wins. Used when an account is created, and on every sign-in with `syncRoles`. */
  roleMap: Array<{ value: string; role: string }>;
  /**
   * Recompute the role on every sign-in and keep the user's SSO-managed global binding in step. Off by default:
   * then the mapping only applies when an account is created and later changes are made in FlareHub.
   */
  syncRoles: boolean;
}

export interface OidcSettings extends SsoPolicy {
  /** Issuer URL exactly as the provider publishes it in discovery (`iss`). */
  issuer: string;
  clientId: string;
  /** Empty for a public client: PKCE alone protects the code. */
  clientSecret: string | null;
  /** Space-separated; always contains `openid`. */
  scopes: string;
  /** Shown on the sign-in button: "Sign in with <name>". */
  name: string;
  /**
   * Sign out of the provider too (RP-initiated logout) when its discovery document has an `end_session_endpoint`.
   * On by default; `FLAREHUB_OIDC_LOGOUT=false` turns it off for providers that refuse an unregistered return URL.
   */
  logout: boolean;
}

export interface AccessSettings extends SsoPolicy {
  /** `https://<team>.cloudflareaccess.com`, the issuer of Access tokens. */
  teamOrigin: string;
  /** Application Audience (AUD) tags accepted in `aud`. */
  audiences: string[];
}

export interface SsoConfig {
  oidc: OidcSettings | null;
  access: AccessSettings | null;
  /** Password and passkey sign-in only for the Owner (who must always be able to get back in). */
  ssoOnly: boolean;
}

export const SSO_DISABLED: SsoConfig = { oidc: null, access: null, ssoOnly: false };

const blank = (value: string | undefined) => (value === undefined || value.trim() === '' ? undefined : value.trim());

const OWNER_ROLE_NAMES = new Set(['owner', 'role_owner']);
const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
const CLAIM_PATH = /^[A-Za-z0-9_:\-./]{1,100}$/;

function flagValue(env: Env, name: string, problems: string[], fallback = false): boolean {
  const raw = blank(env[name])?.toLowerCase();
  if (raw === undefined) return fallback;
  if (raw === 'false') return false;
  if (raw === 'true') return true;
  problems.push(`${name}: must be true or false (got "${env[name]}")`);
  return fallback;
}

function list(value: string | undefined): string[] {
  return (blank(value) ?? '').split(/[,\s]+/).map((item) => item.trim()).filter(Boolean);
}

function role(name: string, value: string | undefined, fallback: string, problems: string[]): string {
  const chosen = blank(value) ?? fallback;
  if (OWNER_ROLE_NAMES.has(chosen.toLowerCase())) {
    problems.push(`${name}: the Owner role cannot be given through single sign-on`);
    return fallback;
  }
  if (chosen.length > 100) problems.push(`${name}: role names are at most 100 characters`);
  return chosen;
}

function policy(env: Env, prefix: string, problems: string[]): SsoPolicy {
  const allowedDomains: string[] = [];
  for (const item of list(env[`${prefix}_ALLOWED_DOMAINS`])) {
    const domain = item.toLowerCase().replace(/^@/, '');
    if (!DOMAIN.test(domain)) problems.push(`${prefix}_ALLOWED_DOMAINS: "${item}" is not a domain such as example.com`);
    else allowedDomains.push(domain);
  }
  const roleClaim = blank(env[`${prefix}_ROLE_CLAIM`]) ?? null;
  if (roleClaim && !CLAIM_PATH.test(roleClaim)) problems.push(`${prefix}_ROLE_CLAIM: "${roleClaim}" is not a claim name such as groups`);
  const roleMap: SsoPolicy['roleMap'] = [];
  for (const entry of (blank(env[`${prefix}_ROLE_MAP`]) ?? '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const at = entry.lastIndexOf('=');
    const value = at > 0 ? entry.slice(0, at).trim() : '';
    const target = at > 0 ? entry.slice(at + 1).trim() : '';
    if (!value || !target) {
      problems.push(`${prefix}_ROLE_MAP: "${entry}" must look like claim-value=role`);
      continue;
    }
    roleMap.push({ value, role: role(`${prefix}_ROLE_MAP`, target, 'viewer', problems) });
  }
  if (roleMap.length && !roleClaim) problems.push(`${prefix}_ROLE_MAP: set ${prefix}_ROLE_CLAIM to the claim the values come from`);
  const syncRoles = flagValue(env, `${prefix}_SYNC_ROLES`, problems);
  if (syncRoles && (!roleClaim || !roleMap.length)) {
    problems.push(`${prefix}_SYNC_ROLES: set ${prefix}_ROLE_CLAIM and ${prefix}_ROLE_MAP, the roles to keep in step with the provider`);
  }
  // `none` gives no role. With synced roles an unset default means none as well: whoever the provider puts in no
  // mapped group gets no access, instead of quietly keeping a viewer role.
  const rawDefault = blank(env[`${prefix}_DEFAULT_ROLE`]);
  const defaultRole = rawDefault?.toLowerCase() === 'none' || (rawDefault === undefined && syncRoles)
    ? null
    : role(`${prefix}_DEFAULT_ROLE`, rawDefault, 'viewer', problems);
  return {
    allowedDomains,
    autoProvision: flagValue(env, `${prefix}_AUTO_PROVISION`, problems),
    defaultRole,
    roleClaim,
    roleMap,
    syncRoles,
  };
}

/** Loopback hosts may use plain HTTP (a provider on the same machine during development). */
function loopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function oidcSettings(env: Env, problems: string[]): OidcSettings | null {
  const issuer = blank(env.FLAREHUB_OIDC_ISSUER);
  const clientId = blank(env.FLAREHUB_OIDC_CLIENT_ID);
  if (!issuer) {
    if (clientId) problems.push('FLAREHUB_OIDC_CLIENT_ID: set FLAREHUB_OIDC_ISSUER as well, or remove it');
    return null;
  }
  try {
    const url = new URL(issuer);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(url.hostname))) throw new Error('scheme');
    if (url.search || url.hash || url.username || url.password) throw new Error('parts');
  } catch {
    problems.push(`FLAREHUB_OIDC_ISSUER: must be the provider's https:// issuer URL, without query (got "${issuer}")`);
  }
  if (!clientId) problems.push('FLAREHUB_OIDC_CLIENT_ID: required when FLAREHUB_OIDC_ISSUER is set');
  const scopes = new Set(list(env.FLAREHUB_OIDC_SCOPES).length ? list(env.FLAREHUB_OIDC_SCOPES) : ['openid', 'email', 'profile']);
  scopes.add('openid');
  const name = blank(env.FLAREHUB_OIDC_NAME) ?? 'SSO';
  if (name.length > 40) problems.push('FLAREHUB_OIDC_NAME: at most 40 characters');
  return {
    issuer,
    clientId: clientId ?? '',
    clientSecret: blank(env.FLAREHUB_OIDC_CLIENT_SECRET) ?? null,
    scopes: [...scopes].join(' '),
    name: name.slice(0, 40),
    logout: flagValue(env, 'FLAREHUB_OIDC_LOGOUT', problems, true),
    ...policy(env, 'FLAREHUB_OIDC', problems),
  };
}

function accessSettings(env: Env, problems: string[]): AccessSettings | null {
  const team = blank(env.FLAREHUB_ACCESS_TEAM_DOMAIN);
  const audiences = list(env.FLAREHUB_ACCESS_AUD);
  if (!team && !audiences.length) return null;
  if (!team) problems.push('FLAREHUB_ACCESS_TEAM_DOMAIN: required when FLAREHUB_ACCESS_AUD is set');
  if (!audiences.length) problems.push('FLAREHUB_ACCESS_AUD: required when FLAREHUB_ACCESS_TEAM_DOMAIN is set (the Application Audience tag)');
  let teamOrigin = '';
  if (team) {
    // `myteam`, `myteam.cloudflareaccess.com` or `https://myteam.cloudflareaccess.com`.
    const host = team.toLowerCase().replace(/^https:\/\//, '').replace(/\/+$/, '');
    const full = host.includes('.') ? host : `${host}.cloudflareaccess.com`;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(full)) {
      problems.push(`FLAREHUB_ACCESS_TEAM_DOMAIN: must be your team name or <team>.cloudflareaccess.com (got "${team}")`);
    } else {
      teamOrigin = `https://${full}`;
    }
  }
  for (const aud of audiences) {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(aud)) problems.push(`FLAREHUB_ACCESS_AUD: "${aud}" is not an Application Audience tag`);
  }
  return { teamOrigin, audiences, ...policy(env, 'FLAREHUB_ACCESS', problems) };
}

/** Reads the SSO variables; every unusable value is added to `problems`. */
export function loadSsoConfig(env: Env, problems: string[]): SsoConfig {
  const oidc = oidcSettings(env, problems);
  const access = accessSettings(env, problems);
  const ssoOnly = flagValue(env, 'FLAREHUB_SSO_ONLY', problems);
  if (ssoOnly && !oidc && !access) {
    problems.push('FLAREHUB_SSO_ONLY: configure FLAREHUB_OIDC_ISSUER or FLAREHUB_ACCESS_TEAM_DOMAIN first');
  }
  return { oidc, access, ssoOnly };
}
