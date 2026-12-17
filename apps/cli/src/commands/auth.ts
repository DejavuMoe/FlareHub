import type { MeResponse } from '@flarehub/shared';
import { str } from '../args';
import { ApiClient } from '../client';
import { checkTokenShape, normalizeServerUrl, readConfig, removeConfig, writeConfig } from '../config';
import type { Command, Context } from '../context';
import { CliError, EXIT, usageError } from '../errors';
import { formatTime, json, keyValues } from '../format';

function describeScope(binding: MeResponse['user']['bindings'][number]): string {
  return binding.scopeType === 'global' ? 'everywhere' : `${binding.scopeType} ${binding.scopeId}`;
}

function printIdentity(ctx: Context, url: string, me: MeResponse) {
  ctx.out(keyValues([
    ['Server', url],
    ['User', me.user.displayName && me.user.displayName !== me.user.email ? `${me.user.displayName} <${me.user.email}>` : me.user.email],
    ['Roles', me.user.isOwner ? 'Owner (everything)' : me.user.bindings.map((b) => `${b.roleName} (${describeScope(b)})`).join(', ') || 'none'],
    ['Token', me.accessToken ? me.accessToken.name : null],
    ['Expires', me.accessToken ? (me.accessToken.expiresAt === null ? 'never' : formatTime(me.accessToken.expiresAt)) : null],
  ], ctx.s));
}

async function readToken(ctx: Context, url: string): Promise<string> {
  const given = str(ctx.flags, 'token') ?? ctx.io.env.FLAREHUB_TOKEN;
  if (given) return checkTokenShape(given);
  if (ctx.io.stdinIsTTY) {
    ctx.io.stderr(`Create a token under Settings → Security → Access tokens at ${url}/settings/security\n`);
    const typed = await ctx.io.prompt('Access token: ', { secret: true });
    if (!typed.trim()) throw usageError('No token given');
    return checkTokenShape(typed);
  }
  // Piped: `echo $TOKEN | flarehub login --url …` keeps the token out of the process list.
  const piped = (await ctx.io.readStdin()).trim();
  if (!piped) throw usageError('No token: pass --token, set FLAREHUB_TOKEN or pipe the token on stdin');
  return checkTokenShape(piped);
}

const login: Command = {
  name: 'login',
  summary: 'Sign in to a FlareHub server with a personal access token',
  help: 'Checks the token against the server, then saves the server URL and the token in the config file (0600).\n' +
    'Without --token or FLAREHUB_TOKEN the token is asked for on the terminal (not echoed) or read from stdin.',
  flags: {
    url: { type: 'string', value: '<server>', description: 'The FlareHub server, e.g. https://flarehub.example.com (or FLAREHUB_URL)' },
    token: { type: 'string', value: '<token>', description: 'A personal access token (fhpat_…); prefer the prompt or stdin, which stay out of shell history' },
  },
  arity: [0, 0],
  async run(ctx) {
    const rawUrl = str(ctx.flags, 'url') ?? ctx.io.env.FLAREHUB_URL ?? readConfig(ctx.configPath).url;
    if (!rawUrl) throw usageError('Which server? Pass --url https://your-flarehub (or set FLAREHUB_URL)');
    const url = normalizeServerUrl(rawUrl);
    const { hostname, protocol } = new URL(url);
    if (protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
      ctx.io.stderr(ctx.s.yellow(`warning: ${url} is plain HTTP; the token travels unencrypted\n`));
    }
    const token = await readToken(ctx, url);
    const client = new ApiClient(url, token, ctx.io.fetch, `flarehub-cli/${ctx.version}`);
    let me: MeResponse;
    try {
      me = await client.get<MeResponse>('/auth/me');
    } catch (err) {
      if (err instanceof CliError && err.exitCode === EXIT.auth) {
        throw new CliError(`The server did not accept the token: ${err.message}`, EXIT.auth, err.requestId);
      }
      throw err;
    }
    writeConfig(ctx.configPath, { url, token });
    if (ctx.json) {
      ctx.out(json({ url, user: me.user, accessToken: me.accessToken ?? null, configPath: ctx.configPath }));
      return;
    }
    ctx.out(`Signed in to ${url} as ${me.user.email}${me.accessToken ? ` with token "${me.accessToken.name}"` : ''}.\n`);
    ctx.out(ctx.s.dim(`Saved to ${ctx.configPath}\n`));
  },
};

const logout: Command = {
  name: 'logout',
  summary: 'Forget the saved server and token (--revoke also revokes the token)',
  flags: {
    revoke: { type: 'boolean', description: 'Revoke the token on the server first, so it stops working everywhere' },
  },
  arity: [0, 0],
  async run(ctx) {
    let revoked: string | null = null;
    if (ctx.flags.revoke === true) {
      const client = ctx.client();
      const me = await client.get<MeResponse>('/auth/me');
      if (!me.accessToken) throw new CliError('Signed in without an access token; nothing to revoke');
      await client.del(`/access-tokens/${encodeURIComponent(me.accessToken.id)}`);
      revoked = me.accessToken.name;
    }
    const removed = removeConfig(ctx.configPath);
    if (ctx.json) {
      ctx.out(json({ removedConfig: removed, revokedToken: revoked }));
      return;
    }
    if (revoked) ctx.out(`Revoked token "${revoked}".\n`);
    ctx.out(removed ? `Signed out; removed ${ctx.configPath}.\n` : 'Not signed in; nothing to remove.\n');
    if (ctx.io.env.FLAREHUB_TOKEN) ctx.io.stderr(ctx.s.yellow('note: FLAREHUB_TOKEN is still set in this shell\n'));
  },
};

const whoami: Command = {
  name: 'whoami',
  summary: 'Show the server, user, roles and token in use',
  arity: [0, 0],
  async run(ctx) {
    const client = ctx.client();
    const me = await client.get<MeResponse>('/auth/me');
    if (ctx.json) {
      ctx.out(json({ url: client.baseUrl, ...me }));
      return;
    }
    printIdentity(ctx, client.baseUrl, me);
  },
};

export const authCommands = [login, logout, whoami];
