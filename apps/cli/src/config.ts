import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ACCESS_TOKEN_PREFIX } from '@flarehub/shared';
import { CliError, EXIT, usageError } from './errors';

/**
 * Where the CLI keeps the server address and the access token between runs: `config.json` in the user's config
 * directory (`%APPDATA%\flarehub` on Windows, `$XDG_CONFIG_HOME/flarehub` or `~/.config/flarehub` elsewhere), written
 * with 0600 permissions. `FLAREHUB_CONFIG` points somewhere else; `FLAREHUB_URL` and `FLAREHUB_TOKEN` override the file.
 */

export interface StoredConfig {
  url: string;
  token: string;
}

export type Env = Record<string, string | undefined>;

export function configPath(env: Env, platform: NodeJS.Platform = process.platform): string {
  if (env.FLAREHUB_CONFIG) return env.FLAREHUB_CONFIG;
  const base = platform === 'win32'
    ? env.APPDATA ?? join(env.USERPROFILE ?? homedir(), 'AppData', 'Roaming')
    : env.XDG_CONFIG_HOME || join(env.HOME ?? homedir(), '.config');
  return join(base, 'flarehub', 'config.json');
}

export function readConfig(path: string): Partial<StoredConfig> {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoredConfig>;
    return {
      ...(typeof parsed.url === 'string' ? { url: parsed.url } : {}),
      ...(typeof parsed.token === 'string' ? { token: parsed.token } : {}),
    };
  } catch {
    throw new CliError(`The config file ${path} is not valid JSON; run "flarehub logout" and sign in again`);
  }
}

/** Writes the config readable by the user only: the token in it is as good as their password for the API. */
export function writeConfig(path: string, config: StoredConfig): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  // `mode` applies only when the file is created; an older file keeps its permissions otherwise.
  chmodSync(path, 0o600);
}

export function removeConfig(path: string): boolean {
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

/** `https://hub.example.com/` → `https://hub.example.com`; anything that is not an http(s) URL is a usage error. */
export function normalizeServerUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw usageError(`Not a URL: ${raw} (expected something like https://flarehub.example.com)`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw usageError(`The server URL must start with http:// or https:// (got ${raw})`);
  if (url.username || url.password) throw usageError('Leave credentials out of the server URL; use an access token');
  return (url.origin + url.pathname).replace(/\/+$/, '');
}

const TOKEN_SHAPE = new RegExp(`^${ACCESS_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`);

export function checkTokenShape(token: string): string {
  const trimmed = token.trim();
  if (!TOKEN_SHAPE.test(trimmed)) {
    throw new CliError(`That is not a FlareHub access token (they start with ${ACCESS_TOKEN_PREFIX}); create one under Settings → Security`, EXIT.auth);
  }
  return trimmed;
}

/** The server and token to use: environment first, then the config file. */
export function resolveCredentials(env: Env, stored: Partial<StoredConfig>): { url?: string; token?: string } {
  return { url: env.FLAREHUB_URL || stored.url, token: env.FLAREHUB_TOKEN || stored.token };
}
