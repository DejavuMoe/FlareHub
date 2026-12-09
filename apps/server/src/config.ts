import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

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
}

const dataDir = resolve(process.env.FLAREHUB_DATA_DIR || resolve(process.cwd(), '../../data'));
mkdirSync(dataDir, { recursive: true });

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
};
