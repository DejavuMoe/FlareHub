import type { AccountView, ZoneView } from '@flarehub/shared';
import type { FlagSpecs, Flags } from './args';
import { ApiClient, type FetchLike } from './client';
import { configPath, readConfig, resolveCredentials, type Env } from './config';
import { CliError, EXIT, notFound, usageError } from './errors';
import type { Style } from './format';

/** Everything the CLI touches outside itself, so tests can run commands in-process. */
export interface Io {
  stdout(text: string): void;
  stderr(text: string): void;
  env: Env;
  stdinIsTTY: boolean;
  stdoutIsTTY: boolean;
  fetch: FetchLike;
  /** Asks on the terminal and returns the answer; `secret` does not echo what is typed. */
  prompt(question: string, opts?: { secret?: boolean }): Promise<string>;
  /** All of stdin, for a piped token or `-` as a file name. */
  readStdin(): Promise<string>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, text: string): Promise<void>;
}

export interface Context {
  io: Io;
  flags: Flags;
  /** `--json`: one JSON document on stdout, nothing else. */
  json: boolean;
  /** `--yes`: skip confirmations. */
  yes: boolean;
  /** `--account`: a Cloudflare account id or name that narrows zone lookups. */
  account?: string;
  s: Style;
  configPath: string;
  version: string;
  out(text: string): void;
  /** The API client for the configured server; an auth error (exit 3) when there is none. */
  client(): ApiClient;
  /** Asks before a destructive step: skipped by `--yes`, refused (exit 2) when there is no terminal to ask on. */
  confirm(question: string): Promise<void>;
}

export interface Command {
  /** The words that select it: `dns ls`. */
  name: string;
  /** Positional arguments for the usage line: `<zone> <record>`. */
  args?: string;
  summary: string;
  /** Longer help, shown by `flarehub <command> --help`. */
  help?: string;
  flags?: FlagSpecs;
  /** Allowed number of positional arguments. */
  arity: [min: number, max: number];
  run(ctx: Context, args: string[]): Promise<void>;
}

export function makeContext(io: Io, flags: Flags, opts: { json: boolean; s: Style; version: string }): Context {
  const path = configPath(io.env);
  let client: ApiClient | undefined;
  return {
    io, flags, json: opts.json, s: opts.s, version: opts.version, configPath: path,
    yes: flags.yes === true,
    account: typeof flags.account === 'string' ? flags.account : undefined,
    out: (text) => io.stdout(text),
    client() {
      if (client) return client;
      const { url, token } = resolveCredentials(io.env, readConfig(path));
      if (!url || !token) throw new CliError('Not signed in: run "flarehub login --url <server>" (or set FLAREHUB_URL and FLAREHUB_TOKEN)', EXIT.auth);
      client = new ApiClient(url.replace(/\/+$/, ''), token, io.fetch, `flarehub-cli/${opts.version}`);
      return client;
    },
    async confirm(question) {
      if (flags.yes === true) return;
      if (!io.stdinIsTTY) throw usageError(`${question} Refusing without confirmation; pass --yes to go ahead`);
      const answer = (await io.prompt(`${question} [y/N] `)).trim().toLowerCase();
      if (answer !== 'y' && answer !== 'yes') throw new CliError('Cancelled');
    },
  };
}

// ---- Lookups shared by several commands --------------------------------------------------------

const lower = (text: string) => text.trim().toLowerCase().replace(/\.$/, '');

/** `--account`: matched against the Cloudflare account id, FlareHub's id or the name (case-insensitive). */
export async function resolveAccount(ctx: Context, ref: string): Promise<AccountView> {
  const { accounts } = await ctx.client().get<{ accounts: AccountView[] }>('/assets/accounts');
  const exact = accounts.filter((a) => a.cfAccountId === ref || a.id === ref);
  const named = exact.length ? exact : accounts.filter((a) => lower(a.name) === lower(ref));
  if (!named.length) throw notFound(`No account "${ref}" (run "flarehub zones ls" to see the accounts you can use)`);
  if (named.length > 1) {
    throw usageError(`Several accounts are named "${ref}"; pass the account id`, named.map((a) => `${a.cfAccountId}  ${a.name}`));
  }
  return named[0]!;
}

/** A zone by name or id, within `--account` when given. */
export async function resolveZone(ctx: Context, ref: string): Promise<ZoneView> {
  const accountId = ctx.account ? (await resolveAccount(ctx, ctx.account)).cfAccountId : undefined;
  const { zones } = await ctx.client().get<{ zones: ZoneView[] }>('/assets/zones', { accountId });
  const byId = zones.filter((z) => z.cfZoneId === ref || z.id === ref);
  const matches = byId.length ? byId : zones.filter((z) => z.name === lower(ref));
  if (!matches.length) throw notFound(`No zone "${ref}"${ctx.account ? ` in account ${ctx.account}` : ''} (run "flarehub zones ls")`);
  if (matches.length > 1) {
    throw usageError(`Zone "${ref}" exists in several accounts; pass --account or the zone id`,
      matches.map((z) => `${z.cfZoneId}  ${z.name}  (${z.accountName ?? z.cfAccountId})`));
  }
  return matches[0]!;
}
