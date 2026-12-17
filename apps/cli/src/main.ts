import pkg from '../package.json';
import { type FlagSpecs, leadingWords, parseArgs } from './args';
import { auditCommands } from './commands/audit';
import { authCommands } from './commands/auth';
import { cacheCommands } from './commands/cache';
import { dnsCommands } from './commands/dns';
import { driftCommands, jobCommands, snapshotCommands } from './commands/jobs';
import { zoneCommands } from './commands/zones';
import { type Command, type Io, makeContext } from './context';
import { CliError, EXIT, usageError } from './errors';
import { displayWidth, style, wantsColor } from './format';

export const VERSION: string = pkg.version;

export const GLOBAL_FLAGS: FlagSpecs = {
  json: { type: 'boolean', description: 'Machine-readable JSON on stdout (errors as JSON on stderr)' },
  account: { type: 'string', value: '<account>', description: 'Cloudflare account (id or name) to look zones up in' },
  yes: { type: 'boolean', short: 'y', description: 'Do not ask before destructive changes' },
  color: { type: 'boolean', description: 'Colour output (--no-color turns it off; so does NO_COLOR)' },
  help: { type: 'boolean', short: 'h', description: 'Show help' },
  version: { type: 'boolean', short: 'V', description: 'Show the version' },
};

export const COMMANDS: Command[] = [
  ...authCommands, ...zoneCommands, ...dnsCommands, ...cacheCommands, ...auditCommands, ...jobCommands, ...snapshotCommands, ...driftCommands,
];

/** Every flag, of any command, that takes a value: needed to find the command words before the command is known. */
const VALUE_FLAGS = new Set(
  [GLOBAL_FLAGS, ...COMMANDS.map((command) => command.flags ?? {})].flatMap((specs) =>
    Object.entries(specs).filter(([, spec]) => spec.type !== 'boolean').map(([name]) => name)),
);
const SHORT_VALUE_FLAGS = new Set(
  [GLOBAL_FLAGS, ...COMMANDS.map((command) => command.flags ?? {})].flatMap((specs) =>
    Object.values(specs).filter((spec) => spec.type !== 'boolean' && spec.short).map((spec) => spec.short!)),
);

/** The command named by the leading words (`dns ls`); `zone ls` and `zones show` are accepted too. */
export function findCommand(words: string[]): Command | undefined {
  const alias = (word: string | undefined) => (word === 'zone' ? 'zones' : word === 'snapshot' ? 'snapshots' : word === 'job' ? 'jobs' : word);
  const canonical = (name: string) => name.split(' ').map(alias).join(' ');
  for (const length of [2, 1]) {
    if (words.length < length) continue;
    const wanted = canonical(words.slice(0, length).join(' '));
    const found = COMMANDS.find((command) => canonical(command.name) === wanted);
    if (found) return found;
  }
  return undefined;
}

function flagLines(specs: FlagSpecs): string[] {
  const entries = Object.entries(specs).map(([name, spec]) => {
    const label = `${spec.short ? `-${spec.short}, ` : '    '}--${name}${spec.value ? ` ${spec.value}` : ''}`;
    return [label, spec.description] as const;
  });
  const width = Math.max(0, ...entries.map(([label]) => displayWidth(label)));
  return entries.map(([label, description]) => `  ${label.padEnd(width)}  ${description}`);
}

export function mainHelp(): string {
  const width = Math.max(...COMMANDS.map((command) => `${command.name} ${command.args ?? ''}`.trim().length));
  return [
    `flarehub ${VERSION}: command-line client for a FlareHub server`,
    '',
    'Usage: flarehub <command> [arguments] [options]',
    '',
    'Commands:',
    ...COMMANDS.map((command) => `  ${`${command.name} ${command.args ?? ''}`.trim().padEnd(width)}  ${command.summary}`),
    '',
    'Global options:',
    ...flagLines(GLOBAL_FLAGS),
    '',
    'Environment: FLAREHUB_URL and FLAREHUB_TOKEN override the saved login; FLAREHUB_CONFIG moves the config file.',
    'Exit codes: 0 ok, 1 error, 2 usage, 3 not signed in or not allowed, 4 not found.',
    'Run "flarehub <command> --help" for the options of a command.',
    '',
  ].join('\n');
}

export function commandHelp(command: Command): string {
  return [
    `Usage: flarehub ${command.name}${command.args ? ` ${command.args}` : ''} [options]`,
    '',
    command.summary + '.',
    ...(command.help ? ['', command.help] : []),
    ...(command.flags && Object.keys(command.flags).length ? ['', 'Options:', ...flagLines(command.flags)] : []),
    '',
    'Global options:',
    ...flagLines(GLOBAL_FLAGS),
    '',
  ].join('\n');
}

function reportError(io: Io, err: unknown, asJson: boolean, color: boolean): number {
  const error = err instanceof CliError ? err : new CliError(`Unexpected error: ${err instanceof Error ? err.message : String(err)}`);
  if (asJson) {
    io.stderr(JSON.stringify({ error: error.message, exitCode: error.exitCode, ...(error.requestId ? { requestId: error.requestId } : {}), ...(error.details.length ? { details: error.details } : {}) }) + '\n');
    return error.exitCode;
  }
  const s = style(color);
  io.stderr(`${s.red('error:')} ${error.message}\n`);
  for (const line of error.details) io.stderr(`  ${line}\n`);
  if (error.requestId) io.stderr(s.dim(`  request id: ${error.requestId}\n`));
  if (error.exitCode === EXIT.usage && !error.details.length) io.stderr(s.dim('  Run "flarehub --help" for usage.\n'));
  return error.exitCode;
}

/** Runs one command line; returns the exit code. Never throws and never exits the process (tests call it directly). */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  const jsonRequested = argv.includes('--json');
  const colorFor = (asJson: boolean) => wantsColor({
    flag: argv.includes('--no-color') ? false : undefined, json: asJson, isTTY: io.stdoutIsTTY, env: io.env,
  });
  try {
    const words = leadingWords(argv, VALUE_FLAGS, SHORT_VALUE_FLAGS);
    const command = findCommand(words[0] === 'help' ? words.slice(1) : words);
    if (!command) {
      const globals = parseArgs(argv.filter((token) => !words.includes(token)), GLOBAL_FLAGS).flags;
      if (globals.version) {
        io.stdout(jsonRequested ? JSON.stringify({ version: VERSION }) + '\n' : `${VERSION}\n`);
        return EXIT.ok;
      }
      if (!words.length || words[0] === 'help' || globals.help) {
        if (words.length > (words[0] === 'help' ? 1 : 0)) throw usageError(`Unknown command: ${words.slice(words[0] === 'help' ? 1 : 0).join(' ')}`);
        (words.length || globals.help ? io.stdout : io.stderr)(mainHelp());
        return words.length || globals.help ? EXIT.ok : EXIT.usage;
      }
      const near = COMMANDS.filter((candidate) => candidate.name.split(' ')[0] === words[0] || candidate.name.split(' ')[0] === `${words[0]}s`);
      const message = near.length && words.length === 1 ? `"${words[0]}" needs a subcommand:` : `Unknown command: ${words.slice(0, 2).join(' ')}`;
      throw usageError(message, near.map((candidate) => `flarehub ${candidate.name} ${candidate.args ?? ''}`.trim()));
    }
    const parsed = parseArgs(argv, { ...GLOBAL_FLAGS, ...command.flags });
    const skip = command.name.split(' ').length + (words[0] === 'help' ? 1 : 0);
    const args = parsed.positionals.slice(skip);
    if (parsed.flags.help || words[0] === 'help') {
      io.stdout(commandHelp(command));
      return EXIT.ok;
    }
    const [min, max] = command.arity;
    if (args.length < min || args.length > max) {
      throw usageError(`${args.length < min ? 'Missing arguments' : 'Too many arguments'}: flarehub ${command.name}${command.args ? ` ${command.args}` : ''}`);
    }
    const asJson = parsed.flags.json === true;
    const ctx = makeContext(io, parsed.flags, { json: asJson, s: style(colorFor(asJson)), version: VERSION });
    await command.run(ctx, args);
    return EXIT.ok;
  } catch (err) {
    return reportError(io, err, jsonRequested, colorFor(jsonRequested));
  }
}
