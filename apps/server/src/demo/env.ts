import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Demo environment. Imported first by the demo entry: `config.ts` reads the environment when
 * it is first imported, so everything is pinned here before any server module loads.
 *
 * The data directory is a throwaway folder under the OS temp dir, recreated on every start;
 * the user's real data directory, master key and database are never opened.
 */

const DEFAULT_PORT = 3466;
const requestedPort = Number(process.env.FLAREHUB_DEMO_PORT || DEFAULT_PORT);
export const demoPort = Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : DEFAULT_PORT;

export const demoDataDir = join(tmpdir(), demoPort === DEFAULT_PORT ? 'flarehub-demo' : `flarehub-demo-${demoPort}`);

try {
  rmSync(demoDataDir, { recursive: true, force: true });
} catch (err) {
  console.error(
    `[demo] could not reset ${demoDataDir} (is another demo instance still running on port ${demoPort}?):`,
    err instanceof Error ? err.message : err
  );
  process.exit(1);
}
mkdirSync(demoDataDir, { recursive: true });

/** Browser origin the demo is opened from (differs from the server when Vite proxies `/api`). */
export const demoOrigin = (process.env.FLAREHUB_DEMO_ORIGIN || `http://localhost:${demoPort}`).replace(/\/+$/, '');

process.env.FLAREHUB_DATA_DIR = demoDataDir;
process.env.PORT = String(demoPort);
process.env.HOST = '127.0.0.1';
process.env.FLAREHUB_ORIGIN = demoOrigin;
// The seed plays several people by sending X-Forwarded-For, so the demo trusts one hop.
process.env.FLAREHUB_TRUST_PROXY = '1';
// Demo webhooks go to made-up hosts answered by the stubbed fetch; there is nothing to resolve.
process.env.FLAREHUB_WEBHOOK_ALLOW_PRIVATE = 'true';
process.env.FLAREHUB_WEB_DIST ||= resolve(import.meta.dir, '../../../web/dist');

// Never inherit settings that point at a real installation or change the upstream.
for (const name of [
  'FLAREHUB_PORT',
  'FLAREHUB_DB_PATH',
  'FLAREHUB_MASTER_KEY',
  'FLAREHUB_MASTER_KEY_FILE',
  'FLAREHUB_SETUP_TOKEN',
  'FLAREHUB_RP_ID',
  'FLAREHUB_CF_API_BASE',
  'FLAREHUB_OPENAPI_SCHEMA_URL',
]) {
  delete process.env[name];
}

// Never inherit single sign-on settings; the demo brings its own identity provider below.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('FLAREHUB_OIDC_') || name.startsWith('FLAREHUB_ACCESS_') || name === 'FLAREHUB_SSO_ONLY') delete process.env[name];
}

/**
 * Issuer of the demo identity provider (fake-oidc.ts), served by this process under /api so the Vite proxy reaches it
 * too. Plain HTTP issuers are only accepted on loopback, so an origin elsewhere leaves single sign-on off.
 */
export const demoSsoIssuer = (() => {
  const { protocol, hostname } = new URL(demoOrigin);
  const loopback = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  return protocol === 'https:' || loopback ? `${demoOrigin}/api/__demo/sso` : null;
})();
if (demoSsoIssuer) {
  process.env.FLAREHUB_OIDC_ISSUER = demoSsoIssuer;
  process.env.FLAREHUB_OIDC_CLIENT_ID = 'flarehub-demo';
  process.env.FLAREHUB_OIDC_CLIENT_SECRET = 'flarehub-demo-client-secret';
  process.env.FLAREHUB_OIDC_NAME = 'Northwind SSO';
  process.env.FLAREHUB_OIDC_ALLOWED_DOMAINS = 'northwind.example,aurora-studio.example';
  process.env.FLAREHUB_OIDC_AUTO_PROVISION = 'true';
  process.env.FLAREHUB_OIDC_DEFAULT_ROLE = 'none';
  process.env.FLAREHUB_OIDC_ROLE_CLAIM = 'groups';
  process.env.FLAREHUB_OIDC_ROLE_MAP = 'flarehub-admins=admin,flarehub-operators=operator,flarehub-viewers=viewer';
  process.env.FLAREHUB_OIDC_SYNC_ROLES = 'true';
}

// Public-IP probes are answered by the stubbed global fetch (see fake-cloudflare.ts).
process.env.FLAREHUB_EGRESS_IPV4_PROBES = 'https://egress4.flarehub-demo.example/';
process.env.FLAREHUB_EGRESS_IPV6_PROBES = 'https://egress6.flarehub-demo.example/';
