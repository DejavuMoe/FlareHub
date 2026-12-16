import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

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
  /** Lets notification webhooks point at private and loopback addresses (a receiver on the LAN). Off by default. */
  webhookAllowPrivate: boolean;
}

const dataDir = resolve(process.env.FLAREHUB_DATA_DIR || resolve(process.cwd(), '../../data'));
mkdirSync(dataDir, { recursive: true });

/** Whole days from an env variable; anything that is not a non-negative number falls back to the default. */
function days(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/** `FLAREHUB_TRUST_PROXY`: a hop count, or `true` for one proxy. */
function proxyHops(raw: string | undefined): number {
  const value = raw?.trim().toLowerCase();
  if (!value || value === 'false') return 0;
  if (value === 'true') return 1;
  const hops = Number(value);
  return Number.isInteger(hops) && hops > 0 ? hops : 0;
}

const port = Number(process.env.PORT || process.env.FLAREHUB_PORT || 3456);
const host = process.env.HOST || '0.0.0.0';
const origin = process.env.FLAREHUB_ORIGIN || `http://localhost:${port}`;
const rpId = process.env.FLAREHUB_RP_ID || new URL(origin).hostname;

export const config: AppConfig = {
  port,
  host,
  dataDir,
  dbPath: resolve(process.env.FLAREHUB_DB_PATH || resolve(dataDir, 'flarehub.db')),
  masterKeyPath: resolve(process.env.FLAREHUB_MASTER_KEY_FILE || resolve(dataDir, 'master.key')),
  masterKeyEnv: process.env.FLAREHUB_MASTER_KEY,
  rpId,
  rpName: process.env.FLAREHUB_RP_NAME || 'Flarehub',
  origin,
  webDistDir: resolve(process.env.FLAREHUB_WEB_DIST || resolve(process.cwd(), '../web/dist')),
  sessionTtlMs: Number(process.env.FLAREHUB_SESSION_TTL_DAYS || 7) * 24 * 60 * 60 * 1000,
  trustProxy: proxyHops(process.env.FLAREHUB_TRUST_PROXY),
  webhookAllowPrivate: process.env.FLAREHUB_WEBHOOK_ALLOW_PRIVATE?.trim().toLowerCase() === 'true',
  retention: {
    auditDays: days('FLAREHUB_RETENTION_AUDIT_DAYS', 365),
    snapshotDays: days('FLAREHUB_RETENTION_SNAPSHOT_DAYS', 180),
    driftRunDays: days('FLAREHUB_RETENTION_DRIFT_RUN_DAYS', 90),
    approvalDays: days('FLAREHUB_RETENTION_APPROVAL_DAYS', 180),
    notificationDays: days('FLAREHUB_RETENTION_NOTIFICATION_DAYS', 90),
    bulkJobDays: days('FLAREHUB_RETENTION_BULK_JOB_DAYS', 180),
  },
};
