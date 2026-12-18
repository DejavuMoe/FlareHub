import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { decodeJwt } from 'jose';
import { BUILTIN_ROLE_IDS } from '@flarehub/shared';
import { demoHarness, type Harness } from './harness';
import { loadSsoConfig, SSO_DISABLED } from '../auth/sso-config';
import { ConfigError, configWarnings, loadConfig } from '../config';
import { forgetSsoRefusals, JWKS_TIMING, setSsoFetch } from '../auth/sso';
import { createFakeOidcProvider, createSigningKey, signToken, type FakeIdentity, type FakeOidcProvider, type SigningKey } from '../demo/fake-oidc';

/**
 * Single sign-on: OpenID Connect against an in-memory provider whose keys are generated here, and Cloudflare Access
 * assertions signed by a key generated here. No private key is ever written to disk.
 */

const ISSUER = 'https://idp.harness.test';
const CLIENT_ID = 'flarehub-harness';
const CLIENT_SECRET = 'harness-client-secret';
const TEAM = 'https://harness-team.cloudflareaccess.com';
const AUD = 'aud0123456789abcdef0123456789abcdef';
const PASSWORD = 'harness-password-1';

let h: Harness;
let owner: InstanceType<Harness['Client']>;
let idp: FakeOidcProvider;
let accessKey: SigningKey;
let accessCertsCalls = 0;

type Client = InstanceType<Harness['Client']>;

const OIDC_ENV = {
  FLAREHUB_OIDC_ISSUER: ISSUER,
  FLAREHUB_OIDC_CLIENT_ID: CLIENT_ID,
  FLAREHUB_OIDC_CLIENT_SECRET: CLIENT_SECRET,
  FLAREHUB_OIDC_NAME: 'Harness SSO',
};
const ACCESS_ENV = { FLAREHUB_ACCESS_TEAM_DOMAIN: 'harness-team', FLAREHUB_ACCESS_AUD: AUD };

/** Applies SSO settings the way the environment would; fails the test on any configuration problem. */
function configure(env: Record<string, string>) {
  const problems: string[] = [];
  h.config.sso = loadSsoConfig(env, problems);
  expect(problems).toEqual([]);
  forgetSsoRefusals();
}

/** Provider transport: Access certs for the team domain, everything else to the fake OIDC provider. */
function installTransport() {
  setSsoFetch(async (input, init) => {
    if (input.startsWith(TEAM)) {
      accessCertsCalls++;
      if (input !== `${TEAM}/cdn-cgi/access/certs`) return new Response('not found', { status: 404 });
      return Response.json({ keys: [accessKey.jwk], public_cert: { kid: accessKey.kid, cert: 'unused' } });
    }
    return idp.fetch(input, init);
  });
}

/** Runs the browser side of an OIDC sign-in and returns the callback's answer. */
async function oidcSignIn(client: Client, identity: FakeIdentity | { error: string }, next = '/zones') {
  const start = await client.get(`/api/auth/oidc/start?next=${encodeURIComponent(next)}`);
  expect(start.status).toBe(302);
  const authorizeUrl = start.headers.get('location')!;
  const back = new URL(idp.authorize(authorizeUrl, identity));
  const callback = await client.get(back.pathname + back.search);
  return { start, authorizeUrl, callbackPath: back.pathname + back.search, callback, location: callback.headers.get('location') };
}

async function createUser(email: string, roleId: string = BUILTIN_ROLE_IDS.VIEWER) {
  const created = await owner.post('/api/rbac/users', { email, password: PASSWORD, bindings: [{ roleId, scopeType: 'global' }] });
  expect(created.status).toBe(201);
  return created.body.user.id as string;
}

async function status(client: Client, headers: Record<string, string> = {}) {
  return (await client.request('GET', '/api/auth/status', undefined, headers)).body;
}

function userByEmail(email: string) {
  return h.database.sqlite.query<{ id: string; status: string }, [string]>('SELECT id, status FROM users WHERE email = ?').get(email);
}

function identitiesOf(userId: string) {
  return h.database.sqlite.query<{ provider: string; subject: string; email: string }, [string]>(
    'SELECT provider, subject, email FROM user_sso_identities WHERE user_id = ?'
  ).all(userId);
}

function allAuditText(): string {
  return h.database.sqlite.query<{ summary: string }, []>('SELECT summary FROM audit_logs').all().map((row) => row.summary).join('\n');
}

beforeAll(async () => {
  h = await demoHarness('sso');
  owner = await h.owner();
  idp = await createFakeOidcProvider({ issuer: ISSUER, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  accessKey = await createSigningKey();
  installTransport();
});

afterAll(() => {
  h.config.sso = SSO_DISABLED;
  setSsoFetch();
  h.cleanup();
});

beforeEach(() => {
  idp.tamper = null;
  idp.signWith = null;
  idp.down = false;
  idp.discoveryIssuer = null;
  idp.emailOnlyInUserinfo = false;
  idp.endSession = true;
  configure(OIDC_ENV);
});

describe('configuration', () => {
  test('nothing is configured by default', () => {
    const problems: string[] = [];
    expect(loadSsoConfig({}, problems)).toEqual(SSO_DISABLED);
    expect(problems).toEqual([]);
  });

  test('unusable values are reported, the Owner role is never given', () => {
    const problems: string[] = [];
    loadSsoConfig({
      FLAREHUB_OIDC_ISSUER: 'http://idp.example.com',
      FLAREHUB_OIDC_DEFAULT_ROLE: 'owner',
      FLAREHUB_OIDC_ALLOWED_DOMAINS: 'example.com, not a domain',
      FLAREHUB_OIDC_ROLE_MAP: 'admins=role_owner',
      FLAREHUB_OIDC_AUTO_PROVISION: 'yes',
      FLAREHUB_ACCESS_AUD: AUD,
    }, problems);
    const text = problems.join('\n');
    expect(text).toContain('FLAREHUB_OIDC_ISSUER');
    expect(text).toContain('FLAREHUB_OIDC_CLIENT_ID: required');
    expect(text).toContain('FLAREHUB_OIDC_DEFAULT_ROLE: the Owner role cannot be given');
    expect(text).toContain('FLAREHUB_OIDC_ROLE_MAP: the Owner role cannot be given');
    expect(text).toContain('FLAREHUB_OIDC_ROLE_MAP: set FLAREHUB_OIDC_ROLE_CLAIM');
    expect(text).toContain('"not"');
    expect(text).toContain('FLAREHUB_OIDC_AUTO_PROVISION: must be true or false');
    expect(text).toContain('FLAREHUB_ACCESS_TEAM_DOMAIN: required');
  });

  test('the server refuses to start with unusable SSO settings and warns about open automatic accounts', () => {
    expect(() => loadConfig({ FLAREHUB_OIDC_ISSUER: ISSUER })).toThrow(ConfigError);
    const open = loadConfig({ ...OIDC_ENV, FLAREHUB_OIDC_AUTO_PROVISION: 'true' });
    expect(configWarnings(open).join()).toContain('FLAREHUB_OIDC_AUTO_PROVISION is on without FLAREHUB_OIDC_ALLOWED_DOMAINS');
    expect(configWarnings(loadConfig({ ...OIDC_ENV, FLAREHUB_OIDC_AUTO_PROVISION: 'true', FLAREHUB_OIDC_ALLOWED_DOMAINS: 'corp.test' }))).toEqual([]);
  });

  test('SSO-only needs a provider; the Access team name becomes its issuer origin', () => {
    const problems: string[] = [];
    loadSsoConfig({ FLAREHUB_SSO_ONLY: 'true' }, problems);
    expect(problems.join()).toContain('FLAREHUB_SSO_ONLY');
    const ok: string[] = [];
    const sso = loadSsoConfig({ ...ACCESS_ENV, FLAREHUB_SSO_ONLY: 'true', FLAREHUB_OIDC_ISSUER: 'http://127.0.0.1:9000/realm', FLAREHUB_OIDC_CLIENT_ID: 'x' }, ok);
    expect(ok).toEqual([]);
    expect(sso.access?.teamOrigin).toBe(TEAM);
    expect(sso.oidc?.scopes).toBe('openid email profile');
    expect(sso.ssoOnly).toBe(true);
  });
});

describe('OpenID Connect', () => {
  test('status tells the sign-in page which methods exist', async () => {
    const body = await status(h.anonymous());
    expect(body.sso).toEqual({ oidc: { name: 'Harness SSO' }, access: false, ssoOnly: false });
    h.config.sso = SSO_DISABLED;
    expect((await status(h.anonymous())).sso).toEqual({ access: false, ssoOnly: false });
  });

  test('signs an existing user in by verified email, with PKCE, state and nonce', async () => {
    const userId = await createUser('alice@corp.test');
    const client = h.anonymous();
    const { authorizeUrl, callback, location } = await oidcSignIn(client, { sub: 'alice-1', email: 'alice@corp.test', name: 'Alice' });
    const params = new URL(authorizeUrl).searchParams;
    expect(authorizeUrl.startsWith(`${ISSUER}/authorize?`)).toBe(true);
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('redirect_uri')).toBe(`${h.config.origin}/api/auth/oidc/callback`);
    expect(params.get('state')).toBeTruthy();
    expect(params.get('nonce')).toBeTruthy();
    expect(params.get('scope')).toBe('openid email profile');
    expect(callback.status).toBe(302);
    expect(location).toBe('/zones');
    expect(callback.headers.get('cache-control')).toBe('no-store');

    const me = await status(client);
    expect(me.authenticated).toBe(true);
    expect(me.user.userId).toBe(userId);
    expect(identitiesOf(userId)).toEqual([{ provider: 'oidc', subject: 'alice-1', email: 'alice@corp.test' }]);
    expect(h.audits('auth.sso.link').at(-1)?.summary).toBe('OIDC (Harness SSO) identity linked to alice@corp.test by verified email');
    expect(h.audits('auth.login').at(-1)?.summary).toBe('User alice@corp.test signed in with OIDC (Harness SSO)');
    // The ID token went through the token endpoint and was checked against the published keys.
    expect(idp.calls).toContain('POST /token');
    expect(idp.calls).toContain('GET /jwks');
    expect(allAuditText()).not.toContain('eyJ');
  });

  test('a later sign-in goes by subject: a changed or reused email cannot take over another account', async () => {
    const alice = userByEmail('alice@corp.test')!.id;
    const bob = await createUser('bob@corp.test');

    // Alice's address at the provider changed to Bob's: she is still Alice.
    const moved = h.anonymous();
    await oidcSignIn(moved, { sub: 'alice-1', email: 'bob@corp.test' });
    expect((await status(moved)).user.userId).toBe(alice);
    expect(identitiesOf(bob)).toEqual([]);

    // Someone else at the provider now holds Alice's address: refused, Alice's account stays hers.
    const other = h.anonymous();
    const { location } = await oidcSignIn(other, { sub: 'mallory-1', email: 'alice@corp.test' });
    expect(location).toBe('/login?ssoError=identity_conflict');
    expect((await status(other)).authenticated).toBe(false);
    expect(h.audits('auth.sso').at(-1)).toMatchObject({ status: 'denied' });
    expect(h.audits('auth.sso').at(-1)?.summary).toContain('already linked to another OIDC (Harness SSO) identity');
  });

  test('ID tokens with the wrong audience, issuer, expiry, signature or nonce are refused', async () => {
    await createUser('carol@corp.test');
    const carol = { sub: 'carol-1', email: 'carol@corp.test' };
    const now = Math.floor(Date.now() / 1000);
    const cases: Array<[string, () => void | Promise<void>, string]> = [
      ['audience', () => { idp.tamper = (claims) => ({ ...claims, aud: 'someone-else' }); }, 'claim "aud"'],
      ['issuer', () => { idp.tamper = (claims) => ({ ...claims, iss: 'https://evil.example' }); }, 'claim "iss"'],
      ['expiry', () => { idp.tamper = (claims) => ({ ...claims, iat: now - 7200, exp: now - 3600 }); }, 'token expired'],
      ['signature', async () => { idp.signWith = await createSigningKey(idp.currentKey.kid); }, 'signature verification failed'],
      ['nonce', () => { idp.tamper = (claims) => ({ ...claims, nonce: 'nonce-from-another-sign-in' }); }, 'nonce does not match'],
      ['several audiences without azp', () => { idp.tamper = (claims) => ({ ...claims, aud: [CLIENT_ID, 'other-client'] }); }, 'azp'],
    ];
    for (const [name, arrange, reason] of cases) {
      idp.tamper = null;
      idp.signWith = null;
      forgetSsoRefusals();
      await arrange();
      const client = h.anonymous();
      const { location } = await oidcSignIn(client, carol);
      expect({ name, location }).toEqual({ name, location: '/login?ssoError=invalid_token' });
      expect((await status(client)).authenticated).toBe(false);
      expect(h.audits('auth.sso').at(-1)?.summary).toContain(reason);
    }
    expect(identitiesOf(userByEmail('carol@corp.test')!.id)).toEqual([]);
  });

  test('a state works once, only in the browser that started the sign-in, and an old nonce never passes', async () => {
    await createUser('erin@corp.test');
    const erin = { sub: 'erin-1', email: 'erin@corp.test' };
    const first = h.anonymous();
    const done = await oidcSignIn(first, erin);
    expect(done.location).toBe('/zones');
    const usedNonce = decodeJwt(idp.lastIdToken!).nonce;

    // Replaying the same callback: the state is spent.
    const replay = await h.anonymous().get(done.callbackPath);
    expect(replay.headers.get('location')).toBe('/login?ssoError=invalid_state');

    // A callback carried to another browser (login CSRF): its state cookie is missing.
    const starter = h.anonymous();
    const start = await starter.get('/api/auth/oidc/start');
    const back = new URL(idp.authorize(start.headers.get('location')!, erin));
    const victim = h.anonymous();
    const stolen = await victim.get(back.pathname + back.search);
    expect(stolen.headers.get('location')).toBe('/login?ssoError=invalid_state');
    expect((await status(victim)).authenticated).toBe(false);

    // A token minted for an earlier sign-in (its nonce) does not finish a new one.
    idp.tamper = (claims) => ({ ...claims, nonce: usedNonce as string });
    expect((await oidcSignIn(h.anonymous(), erin)).location).toBe('/login?ssoError=invalid_token');
  });

  test('the return path stays on FlareHub', async () => {
    await createUser('frank@corp.test');
    const result = await oidcSignIn(h.anonymous(), { sub: 'frank-1', email: 'frank@corp.test' }, '//evil.example/x');
    expect(result.location).toBe('/');
  });

  test('email domains outside the allowed list and unverified emails are refused', async () => {
    configure({ ...OIDC_ENV, FLAREHUB_OIDC_ALLOWED_DOMAINS: 'corp.test', FLAREHUB_OIDC_AUTO_PROVISION: 'true' });
    expect((await oidcSignIn(h.anonymous(), { sub: 'x-1', email: 'x@elsewhere.test' })).location).toBe('/login?ssoError=domain_not_allowed');
    expect(userByEmail('x@elsewhere.test')).toBeNull();
    expect(h.audits('auth.sso').at(-1)?.summary).toContain('email domain is not in the allowed list');
    expect((await oidcSignIn(h.anonymous(), { sub: 'y-1', email: 'y@corp.test', emailVerified: false })).location)
      .toBe('/login?ssoError=email_unverified');
    expect(userByEmail('y@corp.test')).toBeNull();
    // Narrowing the list later also shuts out identities that were linked before.
    configure({ ...OIDC_ENV, FLAREHUB_OIDC_ALLOWED_DOMAINS: 'other.test' });
    expect((await oidcSignIn(h.anonymous(), { sub: 'alice-1', email: 'alice@corp.test' })).location).toBe('/login?ssoError=domain_not_allowed');
  });

  test('disabled users stay locked out', async () => {
    const userId = await createUser('dana@corp.test');
    expect((await owner.patch(`/api/rbac/users/${userId}/status`, { status: 'disabled' })).status).toBe(200);
    const client = h.anonymous();
    expect((await oidcSignIn(client, { sub: 'dana-1', email: 'dana@corp.test' })).location).toBe('/login?ssoError=account_disabled');
    expect((await status(client)).authenticated).toBe(false);
    expect(identitiesOf(userId)).toEqual([]);
    expect(h.audits('auth.sso').at(-1)?.summary).toBe('OIDC (Harness SSO) sign-in refused for dana@corp.test: the user is disabled');

    // Linked first, disabled later: refused as well.
    const alice = userByEmail('alice@corp.test')!.id;
    await owner.patch(`/api/rbac/users/${alice}/status`, { status: 'disabled' });
    expect((await oidcSignIn(h.anonymous(), { sub: 'alice-1', email: 'alice@corp.test' })).location).toBe('/login?ssoError=account_disabled');
    await owner.patch(`/api/rbac/users/${alice}/status`, { status: 'active' });
  });

  test('unknown people are refused unless automatic accounts are on, which give the configured role only', async () => {
    expect((await oidcSignIn(h.anonymous(), { sub: 'gail-1', email: 'gail@corp.test' })).location).toBe('/login?ssoError=not_provisioned');
    expect(userByEmail('gail@corp.test')).toBeNull();

    configure({
      ...OIDC_ENV,
      FLAREHUB_OIDC_AUTO_PROVISION: 'true',
      FLAREHUB_OIDC_ROLE_CLAIM: 'groups',
      FLAREHUB_OIDC_ROLE_MAP: 'ops=operator,staff=viewer',
    });
    const gail = h.anonymous();
    expect((await oidcSignIn(gail, { sub: 'gail-1', email: 'gail@corp.test', name: 'Gail G.' })).location).toBe('/zones');
    const me = (await status(gail)).user;
    expect(me.displayName).toBe('Gail G.');
    expect(me.isOwner).toBe(false);
    expect(me.bindings.map((b: { roleId: string; scopeType: string }) => [b.roleId, b.scopeType])).toEqual([[BUILTIN_ROLE_IDS.VIEWER, 'global']]);
    expect(h.audits('auth.sso.provision').at(-1)?.summary).toBe('User gail@corp.test created by OIDC (Harness SSO) sign-in with role Viewer (global)');

    const hank = h.anonymous();
    await oidcSignIn(hank, { sub: 'hank-1', email: 'hank@corp.test', groups: ['staff', 'ops'] });
    expect((await status(hank)).user.bindings[0].roleId).toBe(BUILTIN_ROLE_IDS.OPERATOR);

    // A role that does not exist is a configuration problem, not a silent fallback.
    configure({ ...OIDC_ENV, FLAREHUB_OIDC_AUTO_PROVISION: 'true', FLAREHUB_OIDC_DEFAULT_ROLE: 'No such role' });
    expect((await oidcSignIn(h.anonymous(), { sub: 'ivy-1', email: 'ivy@corp.test' })).location).toBe('/login?ssoError=sso_misconfigured');
    expect(userByEmail('ivy@corp.test')).toBeNull();
  });

  test('email from userinfo when the ID token has none', async () => {
    await createUser('jack@corp.test');
    idp.emailOnlyInUserinfo = true;
    const client = h.anonymous();
    expect((await oidcSignIn(client, { sub: 'jack-1', email: 'jack@corp.test' })).location).toBe('/zones');
    expect((await status(client)).user.email).toBe('jack@corp.test');
    expect(idp.calls).toContain('GET /userinfo');
  });

  test('provider errors: unreachable, cancelled, wrong discovery issuer', async () => {
    setSsoFetch(async () => {
      throw new TypeError('fetch failed');
    });
    const unreachable = await h.anonymous().get('/api/auth/oidc/start');
    expect(unreachable.headers.get('location')).toBe('/login?ssoError=provider_unreachable');

    installTransport();
    idp.down = true;
    expect((await h.anonymous().get('/api/auth/oidc/start')).headers.get('location')).toBe('/login?ssoError=provider_unreachable');
    idp.down = false;

    expect((await oidcSignIn(h.anonymous(), { error: 'access_denied' })).location).toBe('/login?ssoError=provider_error');
    expect(h.audits('auth.sso').at(-1)?.summary).toContain('the provider answered access_denied');

    installTransport();
    idp.discoveryIssuer = 'https://impostor.example';
    expect((await h.anonymous().get('/api/auth/oidc/start')).headers.get('location')).toBe('/login?ssoError=provider_unreachable');
    idp.discoveryIssuer = null;
    installTransport();
  });

  test('a rotated signing key is picked up', async () => {
    const cooldown = JWKS_TIMING.cooldownMs;
    JWKS_TIMING.cooldownMs = 0;
    installTransport();
    try {
      const alice = { sub: 'alice-1', email: 'alice@corp.test' };
      expect((await oidcSignIn(h.anonymous(), alice)).location).toBe('/zones');
      const fetched = idp.calls.filter((call) => call === 'GET /jwks').length;
      await idp.rotateKeys(true);
      expect((await oidcSignIn(h.anonymous(), alice)).location).toBe('/zones');
      expect(idp.calls.filter((call) => call === 'GET /jwks').length).toBe(fetched + 1);
    } finally {
      JWKS_TIMING.cooldownMs = cooldown;
      installTransport();
    }
  });

  test('SSO-only keeps password sign-in for the Owner alone', async () => {
    configure({ ...OIDC_ENV, FLAREHUB_SSO_ONLY: 'true' });
    expect((await status(h.anonymous())).sso.ssoOnly).toBe(true);
    const refused = await h.anonymous().post('/api/auth/login', { email: 'bob@corp.test', password: PASSWORD });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('sso_only');
    expect(h.audits('auth.login').at(-1)).toMatchObject({ status: 'denied', summary: 'Password sign-in refused for bob@corp.test: single sign-on only' });
    // A wrong password still says only that.
    expect((await h.anonymous().post('/api/auth/login', { email: 'bob@corp.test', password: 'wrong-password' })).status).toBe(401);
    expect((await h.anonymous().post('/api/auth/login', { email: 'owner@harness.test', password: PASSWORD })).status).toBe(200);
  });
});

describe('linked identities on the users page', () => {
  test('admins see who is linked and can unlink; the next sign-in links by email again', async () => {
    const alice = userByEmail('alice@corp.test')!.id;
    const list = await owner.get('/api/rbac/users');
    const row = list.body.users.find((user: { id: string }) => user.id === alice);
    expect(row.ssoIdentities).toHaveLength(1);
    expect(row.ssoIdentities[0]).toMatchObject({ provider: 'oidc', issuer: ISSUER, subject: 'alice-1', email: 'alice@corp.test' });
    expect(row.ssoIdentities[0].lastLoginAt).toBeNumber();

    const viewer = await h.user('viewer');
    expect((await viewer.del(`/api/rbac/users/${alice}/sso/${row.ssoIdentities[0].id}`)).status).toBe(403);
    expect((await owner.del(`/api/rbac/users/${alice}/sso/missing`)).status).toBe(404);
    const unlinked = await owner.del(`/api/rbac/users/${alice}/sso/${row.ssoIdentities[0].id}`);
    expect(unlinked.status).toBe(200);
    expect(unlinked.body.user.ssoIdentities).toEqual([]);
    expect(h.audits('rbac.user.sso_unlink').at(-1)?.summary).toBe('OIDC identity (alice@corp.test) unlinked from alice@corp.test');

    // The identity that was refused as a conflict before can now take Alice's place.
    const client = h.anonymous();
    expect((await oidcSignIn(client, { sub: 'mallory-1', email: 'alice@corp.test' })).location).toBe('/zones');
    expect(identitiesOf(alice).map((identity) => identity.subject)).toEqual(['mallory-1']);
  });
});

const SYNC_ENV = {
  ...OIDC_ENV,
  FLAREHUB_OIDC_AUTO_PROVISION: 'true',
  FLAREHUB_OIDC_ROLE_CLAIM: 'groups',
  FLAREHUB_OIDC_ROLE_MAP: 'fh-admins=admin,fh-ops=operator,fh-staff=viewer',
  FLAREHUB_OIDC_SYNC_ROLES: 'true',
};

type BindingRow = { roleId: string; scopeType: string; scopeId: string | null; managedBy?: string };

/** The user's bindings as the users page lists them, sorted for comparison. */
async function bindingsOf(userId: string): Promise<BindingRow[]> {
  const list = await owner.get('/api/rbac/users');
  const row = list.body.users.find((user: { id: string }) => user.id === userId);
  return (row.bindings as BindingRow[])
    .map(({ roleId, scopeType, scopeId, managedBy }) => ({ roleId, scopeType, scopeId, ...(managedBy ? { managedBy } : {}) }))
    .sort((a, b) => `${a.scopeType}${a.roleId}`.localeCompare(`${b.scopeType}${b.roleId}`));
}

describe('signing out of the OIDC provider', () => {
  function storedIdTokens() {
    return h.database.sqlite.query<{ id: string; enc: string | null }, []>('SELECT id, oidc_id_token_enc AS enc FROM sessions').all();
  }

  test('logout returns the end-session URL with id_token_hint, the return address and client_id', async () => {
    const client = h.anonymous();
    await oidcSignIn(client, { sub: 'frank-1', email: 'frank@corp.test' });
    const issued = idp.lastIdToken!;
    // Stored encrypted with the session, never in the clear.
    const stored = storedIdTokens().filter((row) => row.enc);
    expect(stored.length).toBeGreaterThan(0);
    // (Not a search for "eyJ": random base64 ciphertext contains it now and then.)
    expect(stored.every((row) => row.enc!.startsWith('enc:') && !row.enc!.includes(issued.split('.')[1]!))).toBe(true);
    const before = stored.length;

    const out = await client.post('/api/auth/logout', {});
    expect(out.status).toBe(200);
    expect(out.body.accessLogout).toBeUndefined();
    const url = new URL(out.body.oidcLogout);
    expect(url.origin + url.pathname).toBe(`${ISSUER}/logout`);
    expect(url.searchParams.get('id_token_hint')).toBe(issued);
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe(`${h.config.origin}/login`);
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    // The token went with the session.
    expect(storedIdTokens().filter((row) => row.enc).length).toBe(before - 1);
    expect((await status(client)).authenticated).toBe(false);
    expect(allAuditText()).not.toContain('eyJ');

    // The provider accepts the hint and sends the browser back to the sign-in page.
    const ended = await idp.answerEndSession(new Request(out.body.oidcLogout));
    expect(ended.status).toBe(302);
    expect(ended.headers.get('location')).toBe(`${h.config.origin}/login`);
    expect(idp.signedOut).toContain('frank-1');
  });

  test('nothing for password sessions, when turned off, or when the provider has no end-session endpoint', async () => {
    const password = h.anonymous();
    expect((await password.post('/api/auth/login', { email: 'frank@corp.test', password: PASSWORD })).status).toBe(200);
    expect((await password.post('/api/auth/logout', {})).body).toEqual({ ok: true });

    const kept = () => storedIdTokens().filter((row) => row.enc).length;
    configure({ ...OIDC_ENV, FLAREHUB_OIDC_LOGOUT: 'false' });
    const off = h.anonymous();
    const beforeOff = kept();
    await oidcSignIn(off, { sub: 'frank-1', email: 'frank@corp.test' });
    expect(kept()).toBe(beforeOff);
    expect((await off.post('/api/auth/logout', {})).body).toEqual({ ok: true });

    // A session that kept its token, while the setting was turned off afterwards: still no provider logout.
    configure(OIDC_ENV);
    const later = h.anonymous();
    await oidcSignIn(later, { sub: 'frank-1', email: 'frank@corp.test' });
    configure({ ...OIDC_ENV, FLAREHUB_OIDC_LOGOUT: 'false' });
    expect((await later.post('/api/auth/logout', {})).body).toEqual({ ok: true });

    configure(OIDC_ENV);
    idp.endSession = false;
    installTransport(); // forgets the cached discovery document
    const plain = h.anonymous();
    const beforePlain = kept();
    await oidcSignIn(plain, { sub: 'frank-1', email: 'frank@corp.test' });
    expect(kept()).toBe(beforePlain);
    expect((await plain.post('/api/auth/logout', {})).body).toEqual({ ok: true });
    idp.endSession = true;
    installTransport();

    const problems: string[] = [];
    expect(loadSsoConfig({ ...OIDC_ENV, FLAREHUB_OIDC_LOGOUT: 'maybe' }, problems).oidc?.logout).toBe(true);
    expect(problems.join()).toContain('FLAREHUB_OIDC_LOGOUT: must be true or false');
  });
});

describe('role sync', () => {
  test('configuration: SYNC_ROLES needs a role map, and an unset default role then means none', () => {
    const problems: string[] = [];
    loadSsoConfig({ ...OIDC_ENV, FLAREHUB_OIDC_SYNC_ROLES: 'true' }, problems);
    expect(problems.join('\n')).toContain('FLAREHUB_OIDC_SYNC_ROLES: set FLAREHUB_OIDC_ROLE_CLAIM and FLAREHUB_OIDC_ROLE_MAP');
    const ok: string[] = [];
    expect(loadSsoConfig(SYNC_ENV, ok).oidc).toMatchObject({ syncRoles: true, defaultRole: null });
    expect(loadSsoConfig({ ...SYNC_ENV, FLAREHUB_OIDC_DEFAULT_ROLE: 'viewer' }, ok).oidc?.defaultRole).toBe('viewer');
    expect(loadSsoConfig({ ...OIDC_ENV, FLAREHUB_OIDC_DEFAULT_ROLE: 'None' }, ok).oidc?.defaultRole).toBeNull();
    // Without sync the default stays Viewer, as before.
    expect(loadSsoConfig(OIDC_ENV, ok).oidc).toMatchObject({ syncRoles: false, defaultRole: 'viewer' });
    expect(ok).toEqual([]);
  });

  test('off by default: the mapping only applies when the account is created', async () => {
    configure({ ...SYNC_ENV, FLAREHUB_OIDC_SYNC_ROLES: 'false', FLAREHUB_OIDC_DEFAULT_ROLE: 'viewer' });
    await oidcSignIn(h.anonymous(), { sub: 'olga-1', email: 'olga@corp.test', groups: ['fh-ops'] });
    const olga = userByEmail('olga@corp.test')!.id;
    expect(await bindingsOf(olga)).toEqual([{ roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'global', scopeId: null }]);
    await oidcSignIn(h.anonymous(), { sub: 'olga-1', email: 'olga@corp.test', groups: ['fh-admins'] });
    expect(await bindingsOf(olga)).toEqual([{ roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'global', scopeId: null }]);
    expect(h.audits('auth.sso.role')).toEqual([]);
  });

  test('every sign-in promotes or demotes the SSO-managed binding; live sessions follow at once', async () => {
    configure(SYNC_ENV);
    const first = h.anonymous();
    expect((await oidcSignIn(first, { sub: 'paul-1', email: 'paul@corp.test', groups: ['fh-ops'] })).location).toBe('/zones');
    const paul = userByEmail('paul@corp.test')!.id;
    expect(await bindingsOf(paul)).toEqual([{ roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'global', scopeId: null, managedBy: 'oidc' }]);

    // Promoted at the provider: the next sign-in brings Admin, and the session opened earlier has it too.
    expect((await oidcSignIn(h.anonymous(), { sub: 'paul-1', email: 'paul@corp.test', groups: ['other', 'fh-admins', 'fh-ops'] })).location).toBe('/zones');
    expect(await bindingsOf(paul)).toEqual([{ roleId: BUILTIN_ROLE_IDS.ADMIN, scopeType: 'global', scopeId: null, managedBy: 'oidc' }]);
    expect((await status(first)).user.bindings.map((b: { roleId: string }) => b.roleId)).toEqual([BUILTIN_ROLE_IDS.ADMIN]);
    expect(h.audits('auth.sso.role').at(-1)).toMatchObject({
      status: 'ok',
      summary: 'Role of paul@corp.test synced from OIDC (Harness SSO): Operator → Admin (global; groups contains "fh-admins")',
    });

    // The same role again changes nothing and writes nothing.
    const audited = h.audits('auth.sso.role').length;
    await oidcSignIn(h.anonymous(), { sub: 'paul-1', email: 'paul@corp.test', groups: ['fh-admins'] });
    expect(h.audits('auth.sso.role').length).toBe(audited);

    // An admin adds an account-scoped binding and keeps the synced one: it stays the provider's.
    const edited = await owner.put(`/api/rbac/users/${paul}/bindings`, {
      bindings: [{ roleId: BUILTIN_ROLE_IDS.ADMIN, scopeType: 'global' }, { roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'account', scopeId: 'acc-paul' }],
    });
    expect(edited.status).toBe(200);
    const scoped = { roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'account', scopeId: 'acc-paul' };
    expect(await bindingsOf(paul)).toEqual([scoped, { roleId: BUILTIN_ROLE_IDS.ADMIN, scopeType: 'global', scopeId: null, managedBy: 'oidc' }]);

    // Demoted at the provider: only the managed binding changes; the scoped one an admin granted stays.
    await oidcSignIn(h.anonymous(), { sub: 'paul-1', email: 'paul@corp.test', groups: ['fh-staff'] });
    expect(await bindingsOf(paul)).toEqual([scoped, { roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global', scopeId: null, managedBy: 'oidc' }]);
    expect(h.audits('auth.sso.role').at(-1)?.summary).toBe('Role of paul@corp.test synced from OIDC (Harness SSO): Admin → Viewer (global; groups contains "fh-staff")');
  });

  test('in no mapped group and no default role: the managed binding goes and the sign-in is refused', async () => {
    configure(SYNC_ENV);
    const paul = userByEmail('paul@corp.test')!.id;
    const earlier = h.anonymous();
    await oidcSignIn(earlier, { sub: 'paul-1', email: 'paul@corp.test', groups: ['fh-staff'] });
    const client = h.anonymous();
    expect((await oidcSignIn(client, { sub: 'paul-1', email: 'paul@corp.test', groups: ['contractors'] })).location).toBe('/login?ssoError=no_role');
    expect((await status(client)).authenticated).toBe(false);
    // Hand-granted scoped access is left as it was; the provider's role is gone, for the earlier session as well.
    expect(await bindingsOf(paul)).toEqual([{ roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'account', scopeId: 'acc-paul' }]);
    expect((await status(earlier)).user.bindings.map((b: { scopeType: string }) => b.scopeType)).toEqual(['account']);
    expect(h.audits('auth.sso.role').at(-1)?.summary).toBe('Role of paul@corp.test synced from OIDC (Harness SSO): Viewer → none (global; no mapped groups value, default role)');
    expect(h.audits('auth.sso').at(-1)).toMatchObject({ status: 'denied' });
    expect(h.audits('auth.sso').at(-1)?.summary).toContain('no role');

    // Nobody is created without a role either.
    expect((await oidcSignIn(h.anonymous(), { sub: 'rita-1', email: 'rita@corp.test' })).location).toBe('/login?ssoError=no_role');
    expect(userByEmail('rita@corp.test')).toBeNull();

    // With a default role, nothing mapped falls back to it.
    configure({ ...SYNC_ENV, FLAREHUB_OIDC_DEFAULT_ROLE: 'viewer' });
    expect((await oidcSignIn(h.anonymous(), { sub: 'paul-1', email: 'paul@corp.test', groups: ['contractors'] })).location).toBe('/zones');
    expect((await bindingsOf(paul)).find((b) => b.scopeType === 'global')).toEqual({ roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global', scopeId: null, managedBy: 'oidc' });
  });

  test('a global role granted by hand is never overwritten; a changed managed role becomes the admin\'s own', async () => {
    configure(SYNC_ENV);
    const quinn = await createUser('quinn@corp.test', BUILTIN_ROLE_IDS.VIEWER);
    await oidcSignIn(h.anonymous(), { sub: 'quinn-1', email: 'quinn@corp.test', groups: ['fh-admins'] });
    expect(await bindingsOf(quinn)).toEqual([
      { roleId: BUILTIN_ROLE_IDS.ADMIN, scopeType: 'global', scopeId: null, managedBy: 'oidc' },
      { roleId: BUILTIN_ROLE_IDS.VIEWER, scopeType: 'global', scopeId: null },
    ]);
    expect(h.audits('auth.sso.role').at(-1)?.summary).toBe('Role of quinn@corp.test synced from OIDC (Harness SSO): none → Admin (global; groups contains "fh-admins")');

    // The admin replaces the synced Admin with Operator: that binding is theirs, and the next sign-in adds Admin back beside it.
    await owner.put(`/api/rbac/users/${quinn}/bindings`, { bindings: [{ roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'global' }] });
    expect(await bindingsOf(quinn)).toEqual([{ roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'global', scopeId: null }]);
    await oidcSignIn(h.anonymous(), { sub: 'quinn-1', email: 'quinn@corp.test', groups: ['fh-admins'] });
    expect(await bindingsOf(quinn)).toEqual([
      { roleId: BUILTIN_ROLE_IDS.ADMIN, scopeType: 'global', scopeId: null, managedBy: 'oidc' },
      { roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'global', scopeId: null },
    ]);
  });

  test('the Owner is never changed by single sign-on', async () => {
    configure(SYNC_ENV);
    const ownerId = userByEmail('owner@harness.test')!.id;
    const before = await bindingsOf(ownerId);
    const audited = h.audits('auth.sso.role').length;
    const client = h.anonymous();
    expect((await oidcSignIn(client, { sub: 'owner-1', email: 'owner@harness.test', groups: ['fh-staff'] })).location).toBe('/zones');
    expect((await oidcSignIn(h.anonymous(), { sub: 'owner-1', email: 'owner@harness.test', groups: [] })).location).toBe('/zones');
    expect((await status(client)).user.isOwner).toBe(true);
    expect(await bindingsOf(ownerId)).toEqual(before);
    expect(h.audits('auth.sso.role').length).toBe(audited);
  });
});

describe('Cloudflare Access', () => {
  const now = () => Math.floor(Date.now() / 1000);
  const assertion = (claims: Record<string, unknown> = {}, key?: SigningKey) =>
    signToken({ iss: TEAM, aud: [AUD], sub: 'access-kim', email: 'kim@corp.test', iat: now(), exp: now() + 300, type: 'app', ...claims }, key ?? accessKey, { kid: accessKey.kid });
  const withAssertion = async (token: string) => ({ 'cf-access-jwt-assertion': token });

  beforeEach(() => configure(ACCESS_ENV));

  test('a valid assertion signs an existing user in straight away', async () => {
    const kim = await createUser('kim@corp.test');
    const client = h.anonymous();
    const body = await status(client, await withAssertion(await assertion()));
    expect(body.sso).toEqual({ access: true, ssoOnly: false });
    expect(body.authenticated).toBe(true);
    expect(body.user.userId).toBe(kim);
    expect(accessCertsCalls).toBeGreaterThan(0);
    // The session is an ordinary one: no assertion needed on the next request.
    expect((await status(client)).user.userId).toBe(kim);
    expect(identitiesOf(kim)).toEqual([{ provider: 'access', subject: 'access-kim', email: 'kim@corp.test' }]);
    expect(h.audits('auth.login').at(-1)?.summary).toBe('User kim@corp.test signed in with Cloudflare Access');
    expect(allAuditText()).not.toContain('eyJ');

    // Signing out behind Access sends the browser to end the Access session as well.
    const out = await client.request('POST', '/api/auth/logout', {}, await withAssertion(await assertion()));
    expect(out.body).toEqual({ ok: true, accessLogout: '/cdn-cgi/access/logout' });
  });

  test('wrong audience, wrong issuer, expired and forged assertions are refused', async () => {
    const forged = await createSigningKey(accessKey.kid);
    const cases: Array<[string, Promise<string>]> = [
      ['audience', assertion({ aud: ['another-application-aud'] })],
      ['issuer', assertion({ iss: 'https://other-team.cloudflareaccess.com' })],
      ['expired', assertion({ iat: now() - 7200, exp: now() - 3600 })],
      ['signature', assertion({}, forged)],
    ];
    for (const [name, token] of cases) {
      forgetSsoRefusals();
      const body = await status(h.anonymous(), await withAssertion(await token));
      expect({ name, authenticated: body.authenticated, ssoError: body.ssoError }).toEqual({ name, authenticated: false, ssoError: 'invalid_token' });
    }
    const garbage = await status(h.anonymous(), { 'cf-access-jwt-assertion': 'not-a-jwt' });
    expect(garbage.ssoError).toBe('invalid_token');
  });

  test('only the assertion header counts: not the cookie, not the email header', async () => {
    const token = await assertion();
    const cookieOnly = await status(h.anonymous(), { cookie: `CF_Authorization=${token}` });
    expect(cookieOnly.authenticated).toBe(false);
    expect(cookieOnly.ssoError).toBeUndefined();
    const emailHeader = await status(h.anonymous(), { 'cf-access-authenticated-user-email': 'kim@corp.test' });
    expect(emailHeader.authenticated).toBe(false);
    // Without Access configured, even a valid assertion is ignored.
    h.config.sso = SSO_DISABLED;
    expect((await status(h.anonymous(), await withAssertion(token))).authenticated).toBe(false);
  });

  test('service tokens, disabled users, unknown people and other domains are refused', async () => {
    const service = await status(h.anonymous(), await withAssertion(await assertion({ sub: '', email: undefined, common_name: 'svc.access' })));
    expect(service.authenticated).toBe(false);
    expect(['invalid_token', 'email_unverified']).toContain(service.ssoError);
    const serviceWithSub = await status(h.anonymous(), await withAssertion(await assertion({ sub: 'svc-1', email: undefined, common_name: 'svc.access' })));
    expect(serviceWithSub.ssoError).toBe('email_unverified');

    const lee = await createUser('lee@corp.test');
    await owner.patch(`/api/rbac/users/${lee}/status`, { status: 'disabled' });
    expect((await status(h.anonymous(), await withAssertion(await assertion({ sub: 'access-lee', email: 'lee@corp.test' })))).ssoError)
      .toBe('account_disabled');

    expect((await status(h.anonymous(), await withAssertion(await assertion({ sub: 'access-max', email: 'max@corp.test' })))).ssoError)
      .toBe('not_provisioned');
    expect(userByEmail('max@corp.test')).toBeNull();

    configure({ ...ACCESS_ENV, FLAREHUB_ACCESS_ALLOWED_DOMAINS: 'corp.test', FLAREHUB_ACCESS_AUTO_PROVISION: 'true', FLAREHUB_ACCESS_DEFAULT_ROLE: 'operator' });
    expect((await status(h.anonymous(), await withAssertion(await assertion({ sub: 'access-ned', email: 'ned@else.test' })))).ssoError)
      .toBe('domain_not_allowed');
    const max = await status(h.anonymous(), await withAssertion(await assertion({ sub: 'access-max', email: 'max@corp.test' })));
    expect(max.authenticated).toBe(true);
    expect(max.user.bindings.map((b: { roleId: string }) => b.roleId)).toEqual([BUILTIN_ROLE_IDS.OPERATOR]);
    expect(h.audits('auth.sso.provision').at(-1)?.summary).toBe('User max@corp.test created by Cloudflare Access sign-in with role Operator (global)');
  });

  test('roles follow Access groups when synced, under the Access provider', async () => {
    configure({
      ...ACCESS_ENV,
      FLAREHUB_ACCESS_AUTO_PROVISION: 'true',
      FLAREHUB_ACCESS_ROLE_CLAIM: 'custom.groups',
      FLAREHUB_ACCESS_ROLE_MAP: 'ops=operator,admins=admin',
      FLAREHUB_ACCESS_SYNC_ROLES: 'true',
    });
    const signIn = async (groups: string[]) =>
      status(h.anonymous(), await withAssertion(await assertion({ sub: 'access-uma', email: 'uma@corp.test', custom: { groups } })));
    expect((await signIn(['ops'])).authenticated).toBe(true);
    const uma = userByEmail('uma@corp.test')!.id;
    expect(await bindingsOf(uma)).toEqual([{ roleId: BUILTIN_ROLE_IDS.OPERATOR, scopeType: 'global', scopeId: null, managedBy: 'access' }]);
    expect((await signIn(['admins'])).user.bindings.map((b: { roleId: string }) => b.roleId)).toEqual([BUILTIN_ROLE_IDS.ADMIN]);
    expect(h.audits('auth.sso.role').at(-1)?.summary).toBe('Role of uma@corp.test synced from Cloudflare Access: Operator → Admin (global; custom.groups contains "admins")');
    forgetSsoRefusals();
    expect((await signIn([])).ssoError).toBe('no_role');
    expect(await bindingsOf(uma)).toEqual([]);
  });

  test('a refused visitor is audited once per window, not on every page load', async () => {
    forgetSsoRefusals();
    const before = h.audits('auth.sso').length;
    const token = await assertion({ sub: 'access-oz', email: 'oz@corp.test' });
    for (let i = 0; i < 3; i++) await status(h.anonymous(), await withAssertion(token));
    expect(h.audits('auth.sso').length).toBe(before + 1);
  });
});
