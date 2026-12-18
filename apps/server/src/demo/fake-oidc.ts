import { createHash, randomBytes } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, SignJWT, type CryptoKey, type JWK, type JWTPayload } from 'jose';
import type { SsoFetch } from '../auth/sso';

/**
 * A small OpenID Connect provider that lives in memory: discovery, JWKS, an authorize endpoint, the token endpoint
 * (authorization code + PKCE S256, client_secret_basic or _post), userinfo and an end-session endpoint (RP-initiated
 * logout). Its signing keys are generated when it
 * is created and never written anywhere.
 *
 * The tests drive it directly (`authorize()` returns the redirect a browser would follow) and tamper with what it
 * signs; the demo serves its authorize page so the "Sign in with …" button can be tried end to end.
 */

export interface FakeIdentity {
  sub: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  groups?: string[];
  /** Shown on the demo picker. */
  note?: string;
}

/** An RS256 key pair with its public JWK, for providers and for Access teams in the tests. */
export interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  jwk: JWK;
}

export async function createSigningKey(kid = `k-${randomBytes(6).toString('hex')}`): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  return { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' } };
}

export function signToken(claims: JWTPayload, key: SigningKey, header: { kid?: string; alg?: string } = {}): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: header.alg ?? 'RS256', kid: header.kid ?? key.kid, typ: 'JWT' })
    .sign(key.privateKey);
}

/** Who the demo provider's sign-in page offers; each one shows a different outcome. */
export const DEMO_SSO_IDENTITIES: FakeIdentity[] = [
  { sub: 'nw-riley', email: 'riley@northwind.example', name: 'Riley', note: 'Owner: linked to the FlareHub account by verified email' },
  { sub: 'nw-morgan', email: 'morgan@northwind.example', name: 'Morgan', groups: ['flarehub-admins'], note: 'Admin: linked by verified email, Admin synced from the groups claim' },
  { sub: 'nw-taylor', email: 'taylor@northwind.example', name: 'Taylor', groups: ['flarehub-operators'], note: 'Not in FlareHub yet: created as Operator (groups claim), kept in step on every sign-in' },
  { sub: 'nw-quinn', email: 'quinn@northwind.example', name: 'Quinn', groups: ['flarehub-viewers'], note: 'Not in FlareHub yet: created as Viewer (groups claim)' },
  { sub: 'nw-jamie', email: 'jamie@northwind.example', name: 'Jamie', groups: ['contractors'], note: 'In no mapped group and no default role: refused' },
  { sub: 'nw-sam', email: 'sam@northwind.example', name: 'Sam', note: 'Disabled in FlareHub: refused' },
  { sub: 'nw-drew', email: 'drew@northwind.example', emailVerified: false, name: 'Drew', note: 'Email not verified by the provider: refused' },
  { sub: 'ext-pat', email: 'pat@outside.example', name: 'Pat', note: 'Domain not allowed: refused' },
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

interface IssuedCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  nonce: string;
  identity: FakeIdentity;
  expiresAt: number;
}

export interface FakeOidcOptions {
  issuer: string;
  clientId: string;
  clientSecret?: string | null;
  /** Identities the demo picker offers. */
  identities?: FakeIdentity[];
  /** Leave email out of the ID token so FlareHub has to ask userinfo. */
  emailOnlyInUserinfo?: boolean;
}

export async function createFakeOidcProvider(options: FakeOidcOptions) {
  const issuer = options.issuer.replace(/\/+$/, '');
  const codes = new Map<string, IssuedCode>();
  const accessTokens = new Map<string, FakeIdentity>();
  const keys: SigningKey[] = [await createSigningKey()];

  const provider = {
    issuer,
    clientId: options.clientId,
    identities: options.identities ?? ([] as FakeIdentity[]),
    /** Requests FlareHub sent, `METHOD path`. */
    calls: [] as string[],
    /** When true every endpoint answers 503, like a provider that is down. */
    down: false,
    emailOnlyInUserinfo: options.emailOnlyInUserinfo ?? false,
    /** Changes the claims of the next ID tokens (wrong audience, expired, …). */
    tamper: null as ((claims: JWTPayload) => JWTPayload) | null,
    /** Signs ID tokens with this key instead of the published one (a forged signature). */
    signWith: null as SigningKey | null,
    /** The ID token issued last, for replay tests. */
    lastIdToken: null as string | null,
    /** Overrides the discovery document's issuer (a provider that claims to be someone else). */
    discoveryIssuer: null as string | null,
    /** Publish `end_session_endpoint` in discovery (RP-initiated logout). */
    endSession: true,
    /** Subjects whose provider session was ended through the end-session endpoint (the demo page). */
    signedOut: [] as string[],

    get currentKey(): SigningKey {
      return keys[0]!;
    },

    /** Publishes a new key first and signs with it from now on; the old key stays published like a real rotation. */
    async rotateKeys(dropOld = false): Promise<void> {
      keys.unshift(await createSigningKey());
      if (dropOld) keys.splice(1);
    },

    discovery() {
      return {
        issuer: provider.discoveryIssuer ?? issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`,
        ...(provider.endSession ? { end_session_endpoint: `${issuer}/logout` } : {}),
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      };
    },

    /**
     * What the provider does when the browser arrives at the authorize URL and `identity` signs in: the URL it sends
     * the browser back to, with a code (or the error it answers).
     */
    authorize(authorizeUrl: string, identity: FakeIdentity | { error: string }): string {
      const params = new URL(authorizeUrl).searchParams;
      const redirectUri = params.get('redirect_uri') ?? '';
      const back = new URL(redirectUri);
      if (params.get('client_id') !== options.clientId) throw new Error('fake OIDC: unknown client_id');
      if (params.get('response_type') !== 'code') throw new Error('fake OIDC: response_type must be code');
      if (params.get('code_challenge_method') !== 'S256' || !params.get('code_challenge')) throw new Error('fake OIDC: PKCE S256 required');
      if (!params.get('scope')?.split(' ').includes('openid')) throw new Error('fake OIDC: scope must include openid');
      const state = params.get('state');
      if (state) back.searchParams.set('state', state);
      back.searchParams.set('iss', issuer);
      if ('error' in identity) {
        back.searchParams.set('error', identity.error);
        return back.toString();
      }
      const code = randomBytes(16).toString('base64url');
      codes.set(code, {
        clientId: options.clientId,
        redirectUri,
        challenge: params.get('code_challenge')!,
        nonce: params.get('nonce') ?? '',
        identity,
        expiresAt: Date.now() + 60_000,
      });
      back.searchParams.set('code', code);
      return back.toString();
    },

    async idToken(identity: FakeIdentity, nonce: string): Promise<string> {
      const now = Math.floor(Date.now() / 1000);
      let claims: JWTPayload = {
        iss: issuer,
        sub: identity.sub,
        aud: options.clientId,
        iat: now,
        exp: now + 300,
        nonce,
        ...(identity.name ? { name: identity.name } : {}),
        ...(identity.groups ? { groups: identity.groups } : {}),
        ...(identity.email && !provider.emailOnlyInUserinfo
          ? { email: identity.email, email_verified: identity.emailVerified ?? true }
          : {}),
      };
      if (provider.tamper) claims = provider.tamper(claims);
      const token = await signToken(claims, provider.signWith ?? keys[0]!, { kid: keys[0]!.kid });
      provider.lastIdToken = token;
      return token;
    },

    /** Server-side transport for FlareHub (`setSsoFetch`): discovery, keys, token and userinfo. */
    fetch: (async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      provider.calls.push(`${method} ${url.pathname}`);
      if (!url.href.startsWith(issuer)) return json({ error: 'not found' }, 404);
      if (provider.down) return json({ error: 'temporarily_unavailable' }, 503);
      const path = url.href.slice(issuer.length).split('?')[0];
      if (path === '/.well-known/openid-configuration') return json(provider.discovery());
      if (path === '/jwks') return json({ keys: keys.map((key) => key.jwk) });
      if (path === '/token' && method === 'POST') return provider.token(init);
      if (path === '/userinfo') {
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        const identity = accessTokens.get(auth.replace(/^Bearer /, ''));
        if (!identity) return json({ error: 'invalid_token' }, 401);
        return json({ sub: identity.sub, email: identity.email, email_verified: identity.emailVerified ?? true, name: identity.name });
      }
      return json({ error: 'not found' }, 404);
    }) satisfies SsoFetch,

    async token(init?: RequestInit): Promise<Response> {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const headers = new Headers(init?.headers);
      let clientId = form.get('client_id');
      let secret = form.get('client_secret');
      const basic = headers.get('authorization');
      if (basic?.startsWith('Basic ')) {
        const [id, pass] = Buffer.from(basic.slice(6), 'base64').toString().split(':');
        clientId = decodeURIComponent(id ?? '');
        secret = decodeURIComponent(pass ?? '');
      }
      if (clientId !== options.clientId || (options.clientSecret && secret !== options.clientSecret)) {
        return json({ error: 'invalid_client' }, 401);
      }
      if (form.get('grant_type') !== 'authorization_code') return json({ error: 'unsupported_grant_type' }, 400);
      const code = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      if (!code || code.expiresAt < Date.now()) return json({ error: 'invalid_grant', error_description: 'unknown or used code' }, 400);
      if (code.redirectUri !== form.get('redirect_uri')) return json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, 400);
      const verifier = form.get('code_verifier') ?? '';
      if (createHash('sha256').update(verifier).digest('base64url') !== code.challenge) {
        return json({ error: 'invalid_grant', error_description: 'PKCE verification failed' }, 400);
      }
      const accessToken = randomBytes(16).toString('base64url');
      accessTokens.set(accessToken, code.identity);
      return json({ access_token: accessToken, token_type: 'Bearer', expires_in: 300, id_token: await provider.idToken(code.identity, code.nonce) });
    },

    /**
     * The end-session endpoint a browser is sent to when signing out of FlareHub: checks the hint names a token this
     * provider issued to the client, then returns to the registered address like a real provider. Without a usable
     * return address it shows a plain "signed out" page.
     */
    async answerEndSession(request: Request): Promise<Response> {
      const params = new URL(request.url).searchParams;
      const hint = params.get('id_token_hint');
      let subject: string | null = null;
      if (hint) {
        try {
          const { payload } = await jwtVerify(hint, createLocalJWKSet({ keys: keys.map((key) => key.jwk) }), {
            issuer,
            audience: options.clientId,
            // A hint may have expired by the time the user signs out; it still names the session to end.
            currentDate: new Date(0),
          });
          subject = typeof payload.sub === 'string' ? payload.sub : null;
        } catch {
          return new Response('Invalid id_token_hint', { status: 400 });
        }
      }
      if (params.get('client_id') && params.get('client_id') !== options.clientId) return new Response('Unknown client_id', { status: 400 });
      if (subject) provider.signedOut.push(subject);
      const back = params.get('post_logout_redirect_uri');
      if (back) return new Response(null, { status: 302, headers: { Location: back, 'Cache-Control': 'no-store' } });
      return new Response('Signed out of the demo identity provider.', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    },

    /**
     * The authorize page a browser sees in the demo: a list of identities to sign in as. Picking one (or cancelling)
     * redirects back to FlareHub like a real provider.
     */
    answerAuthorize(request: Request): Response {
      const url = new URL(request.url);
      const pick = url.searchParams.get('login');
      if (pick) {
        const identity = pick === 'cancel' ? { error: 'access_denied' } : provider.identities.find((item) => item.sub === pick);
        if (!identity) return new Response('Unknown identity', { status: 400 });
        try {
          return new Response(null, { status: 302, headers: { Location: provider.authorize(url.toString(), identity) } });
        } catch (err) {
          return new Response(err instanceof Error ? err.message : 'Bad request', { status: 400 });
        }
      }
      const escape = (value: string) => value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
      const link = (login: string) => {
        const next = new URL(url);
        next.searchParams.set('login', login);
        return escape(next.pathname + next.search);
      };
      const rows = provider.identities
        .map((identity) => `<li><a href="${link(identity.sub)}"><strong>${escape(identity.name ?? identity.sub)}</strong>`
          + `<span>${escape(identity.email ?? '(no email)')}</span>${identity.note ? `<em>${escape(identity.note)}</em>` : ''}</a></li>`)
        .join('');
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Demo identity provider</title><style>
body{font:15px/1.5 system-ui,sans-serif;background:#f4f4f5;color:#18181b;margin:0;display:grid;place-items:center;min-height:100vh}
main{background:#fff;border-radius:12px;box-shadow:0 1px 3px #0002;padding:28px;max-width:440px;width:calc(100% - 40px)}
h1{font-size:20px;margin:0 0 4px}p{margin:0 0 18px;color:#52525b}ul{list-style:none;padding:0;margin:0;display:grid;gap:8px}
a{display:grid;gap:2px;padding:10px 14px;border:1px solid #e4e4e7;border-radius:8px;color:inherit;text-decoration:none}
a:hover,a:focus{border-color:#f38020;outline:none}span{color:#52525b;font-size:13px}em{color:#a16207;font-size:12px;font-style:normal}
.cancel{margin-top:14px;text-align:center;border:0;color:#71717a}
</style></head><body><main><h1>Demo identity provider · 演示身份提供方</h1>
<p>Choose who signs in to FlareHub. 选择以哪个身份登录 FlareHub。</p><ul>${rows}</ul>
<a class="cancel" href="${link('cancel')}">Cancel · 取消</a></main></body></html>`;
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'",
        },
      });
    },
  };
  return provider;
}

export type FakeOidcProvider = Awaited<ReturnType<typeof createFakeOidcProvider>>;
