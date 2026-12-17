import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { loadSsoConfig, type SsoConfig } from './auth/sso-config';

/** Days each kind of history is kept; 0 keeps it forever. */
export interface RetentionPolicy {
  auditDays: number;
  snapshotDays: number;
  driftRunDays: number;
  approvalDays: number;
  notificationDays: number;
  bulkJobDays: number;
}

export interface AppConfig {
  port: number;
  host: string;
  dataDir: string;
  dbPath: string;
  masterKeyPath: string;
  masterKeyEnv?: string;
  rpId: string;
  rpName: string;
  origin: string;
  webDistDir: string;
  sessionTtlMs: number;
  retention: RetentionPolicy;
  /**
   * How many reverse proxies in front of the server are trusted to report the client address in `X-Forwarded-For`.
   * 0 (the default) ignores the header: anyone can send it, so trusting it blindly lets a client pick its own IP.
   */
  trustProxy: number;
  /** Release the server was built from (`v0.4.0`), or `dev` outside a release image. */
  version: string;
  /** Lets notification webhooks point at private and loopback addresses (a receiver on the LAN). Off by default. */
  webhookAllowPrivate: boolean;
  /** `json` prints one object per line for log collectors (read by `lib/log.ts` straight from the environment). */
  logFormat: 'text' | 'json';
  /** Write one line per API and MCP request. */
  logRequests: boolean;
  /** Optional single sign-on: OpenID Connect and Cloudflare Access (see auth/sso-config.ts). */
  sso: SsoConfig;
}

type Env = Record<string, string | undefined>;

/** Raised when the environment holds a value the server cannot run with. One line per problem. */
export class ConfigError extends Error {
  constructor(public problems: string[]) {
    super(`Invalid configuration:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

const blank = (value: string | undefined) => (value === undefined || value.trim() === '' ? undefined : value.trim());

/** An integer setting: unset takes the default, anything that is not an integer in range is a reported problem. */
const integer = (min: number, max: number, fallback: number) =>
  z.preprocess(blank, z.coerce.number().int().min(min).max(max).default(fallback));

const flag = z.preprocess(
  (value) => blank(value as string | undefined)?.toLowerCase(),
  z.enum(['true', 'false']).default('false').transform((value) => value === 'true')
);

const EnvSchema = z.object({
  PORT: integer(1, 65_535, 0),
  FLAREHUB_PORT: integer(1, 65_535, 3456),
  HOST: z.preprocess(blank, z.string().default('0.0.0.0')),
  FLAREHUB_ORIGIN: z.preprocess(blank, z.string().optional()),
  FLAREHUB_RP_ID: z.preprocess(blank, z.string().regex(/^[a-z0-9.-]+$/i, 'must be a hostname, without scheme, port or path').optional()),
  FLAREHUB_RP_NAME: z.preprocess(blank, z.string().max(100).default('Flarehub')),
  FLAREHUB_SESSION_TTL_DAYS: z.preprocess(blank, z.coerce.number().positive().max(3650).default(7)),
  // A hop count, or `true` for one proxy.
  FLAREHUB_TRUST_PROXY: z.preprocess(
    (value) => ({ true: '1', false: '0' })[blank(value as string | undefined)?.toLowerCase() ?? ''] ?? blank(value as string | undefined),
    z.coerce.number().int().min(0).max(16).default(0)
  ),
  FLAREHUB_WEBHOOK_ALLOW_PRIVATE: flag,
  FLAREHUB_LOG_FORMAT: z.preprocess((value) => blank(value as string | undefined)?.toLowerCase(), z.enum(['text', 'json']).default('text')),
  FLAREHUB_LOG_REQUESTS: flag,
  FLAREHUB_RETENTION_AUDIT_DAYS: integer(0, 36_500, 365),
  FLAREHUB_RETENTION_SNAPSHOT_DAYS: integer(0, 36_500, 180),
  FLAREHUB_RETENTION_DRIFT_RUN_DAYS: integer(0, 36_500, 90),
  FLAREHUB_RETENTION_APPROVAL_DAYS: integer(0, 36_500, 180),
  FLAREHUB_RETENTION_NOTIFICATION_DAYS: integer(0, 36_500, 90),
  FLAREHUB_RETENTION_BULK_JOB_DAYS: integer(0, 36_500, 180),
});

/**
 * Builds the configuration from an environment. A value that is set but unusable is an error, never a silent
 * fallback: a typo in `FLAREHUB_RETENTION_AUDIT_DAYS` must not quietly become "delete after a year".
 */
export function loadConfig(env: Env, cwd = process.cwd()): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  const problems = parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
  const values = parsed.success ? parsed.data : EnvSchema.parse({});

  const port = blank(env.PORT) ? values.PORT : values.FLAREHUB_PORT;
  // Read straight from the environment, so a bad origin is reported together with any other problem.
  let origin = blank(env.FLAREHUB_ORIGIN) ?? `http://localhost:${port}`;
  let originHost = 'localhost';
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
    if (url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
      problems.push(`FLAREHUB_ORIGIN: must be an origin such as https://flarehub.example.com, without a path (got "${origin}")`);
    }
    // What a browser sends in the Origin header: no trailing slash, default port dropped.
    origin = url.origin;
    originHost = url.hostname;
  } catch {
    problems.push(`FLAREHUB_ORIGIN: must be an http(s) origin such as https://flarehub.example.com (got "${origin}")`);
  }
  const sso = loadSsoConfig(env, problems);
  if (problems.length) throw new ConfigError(problems);

  const dataDir = resolve(blank(env.FLAREHUB_DATA_DIR) ?? resolve(cwd, '../../data'));
  return {
    port,
    host: values.HOST,
    dataDir,
    dbPath: resolve(blank(env.FLAREHUB_DB_PATH) ?? resolve(dataDir, 'flarehub.db')),
    masterKeyPath: resolve(blank(env.FLAREHUB_MASTER_KEY_FILE) ?? resolve(dataDir, 'master.key')),
    masterKeyEnv: env.FLAREHUB_MASTER_KEY,
    rpId: values.FLAREHUB_RP_ID ?? originHost,
    rpName: values.FLAREHUB_RP_NAME,
    origin,
    webDistDir: resolve(blank(env.FLAREHUB_WEB_DIST) ?? resolve(cwd, '../web/dist')),
    sessionTtlMs: values.FLAREHUB_SESSION_TTL_DAYS * 24 * 60 * 60 * 1000,
    version: blank(env.FLAREHUB_VERSION) ?? 'dev',
    trustProxy: values.FLAREHUB_TRUST_PROXY,
    webhookAllowPrivate: values.FLAREHUB_WEBHOOK_ALLOW_PRIVATE,
    logFormat: values.FLAREHUB_LOG_FORMAT,
    logRequests: values.FLAREHUB_LOG_REQUESTS,
    sso,
    retention: {
      auditDays: values.FLAREHUB_RETENTION_AUDIT_DAYS,
      snapshotDays: values.FLAREHUB_RETENTION_SNAPSHOT_DAYS,
      driftRunDays: values.FLAREHUB_RETENTION_DRIFT_RUN_DAYS,
      approvalDays: values.FLAREHUB_RETENTION_APPROVAL_DAYS,
      notificationDays: values.FLAREHUB_RETENTION_NOTIFICATION_DAYS,
      bulkJobDays: values.FLAREHUB_RETENTION_BULK_JOB_DAYS,
    },
  };
}

/**
 * Things that work but deserve a line in the log at start. Kept out of `loadConfig` so tests and tools that only
 * read the configuration stay quiet.
 */
export function configWarnings(current: AppConfig): string[] {
  const warnings: string[] = [];
  const { protocol, hostname } = new URL(current.origin);
  const local = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  if (protocol === 'http:' && !local) {
    warnings.push(
      `FLAREHUB_ORIGIN is ${current.origin}: sessions and Cloudflare credentials travel unencrypted, and browsers refuse passkeys over plain HTTP. Put HTTPS in front (see docs/DEPLOYMENT.md).`
    );
  }
  for (const [name, settings] of [['OIDC', current.sso.oidc], ['ACCESS', current.sso.access]] as const) {
    if (settings?.autoProvision && !settings.allowedDomains.length) {
      warnings.push(`FLAREHUB_${name}_AUTO_PROVISION is on without FLAREHUB_${name}_ALLOWED_DOMAINS: anyone the provider signs in gets a FlareHub account.`);
    }
  }
  return warnings;
}

function loadOrExit(): AppConfig {
  try {
    return loadConfig(process.env);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    console.error(`[flarehub] ${err.message}`);
    process.exit(1);
  }
}

export const config: AppConfig = loadOrExit();
mkdirSync(config.dataDir, { recursive: true });
