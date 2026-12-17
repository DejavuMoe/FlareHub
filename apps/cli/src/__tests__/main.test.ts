import { expect, test } from 'bun:test';
import type { Io } from '../context';
import { run, VERSION } from '../main';

async function cli(argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (text) => void out.push(text), stderr: (text) => void err.push(text),
    env: { FLAREHUB_CONFIG: '/nonexistent/flarehub.json' }, stdinIsTTY: false, stdoutIsTTY: false,
    fetch: () => Promise.reject(new Error('no network in this test')),
    prompt: async () => '', readStdin: async () => '', readFile: async () => '', writeFile: async () => {},
  };
  return { code: await run(argv, io), out: out.join(''), err: err.join('') };
}

test('help and version', async () => {
  const help = await cli(['--help']);
  expect(help.code).toBe(0);
  expect(help.out).toContain('dns rm <zone> <record>');
  expect((await cli(['help'])).code).toBe(0);
  const bare = await cli([]);
  expect(bare.code).toBe(2);
  expect(bare.err).toContain('Usage: flarehub');
  const commandHelp = await cli(['cache', 'purge', '--help']);
  expect(commandHelp.out).toContain('--everything');
  expect((await cli(['help', 'dns', 'import'])).out).toContain('--remove-missing');
  expect((await cli(['--version'])).out).toBe(`${VERSION}\n`);
});

test('usage errors exit 2 and say what is wrong', async () => {
  const unknown = await cli(['frobnicate']);
  expect(unknown.code).toBe(2);
  expect(unknown.err).toContain('Unknown command: frobnicate');
  const partial = await cli(['dns']);
  expect(partial.err).toContain('"dns" needs a subcommand');
  expect(partial.err).toContain('flarehub dns ls <zone>');
  expect((await cli(['dns', 'ls'])).err).toContain('Missing arguments: flarehub dns ls <zone>');
  expect((await cli(['whoami', 'extra'])).code).toBe(2);
  expect((await cli(['zones', 'ls', '--nme', 'x'])).err).toContain('Unknown option --nme');
});

test('errors are JSON on stderr with --json', async () => {
  const res = await cli(['zones', 'ls', '--json']);
  expect(res.code).toBe(3);
  expect(res.out).toBe('');
  expect(JSON.parse(res.err)).toMatchObject({ exitCode: 3, error: expect.stringContaining('Not signed in') });
});

test('an unreachable server is exit 1 with the address', async () => {
  const out: string[] = [];
  const io: Io = {
    stdout: () => {}, stderr: (text) => void out.push(text), env: { FLAREHUB_URL: 'http://127.0.0.1:9', FLAREHUB_TOKEN: `fhpat_${'a'.repeat(43)}` },
    stdinIsTTY: false, stdoutIsTTY: false, fetch: () => Promise.reject(new Error('connection refused')),
    prompt: async () => '', readStdin: async () => '', readFile: async () => '', writeFile: async () => {},
  };
  expect(await run(['whoami'], io)).toBe(1);
  expect(out.join('')).toContain('Could not reach http://127.0.0.1:9: connection refused');
});
