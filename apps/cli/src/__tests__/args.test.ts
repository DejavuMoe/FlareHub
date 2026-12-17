import { describe, expect, test } from 'bun:test';
import { type FlagSpecs, int, leadingWords, parseArgs } from '../args';
import { CliError } from '../errors';
import { COMMANDS, findCommand } from '../main';

const specs: FlagSpecs = {
  json: { type: 'boolean', description: '' },
  yes: { type: 'boolean', short: 'y', description: '' },
  proxied: { type: 'boolean', description: '' },
  account: { type: 'string', description: '' },
  url: { type: 'list', description: '' },
  output: { type: 'string', short: 'o', description: '' },
};

const usage = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    return (err as CliError).exitCode;
  }
  throw new Error('expected a usage error');
};

describe('parseArgs', () => {
  test('long, short, = and -- forms', () => {
    expect(parseArgs(['dns', 'ls', 'a.example', '--json', '--account=acme', '-y', '-o', 'out.zone'], specs)).toEqual({
      positionals: ['dns', 'ls', 'a.example'],
      flags: { json: true, account: 'acme', yes: true, output: 'out.zone' },
    });
    expect(parseArgs(['add', '--', '--not-a-flag', '-y'], specs).positionals).toEqual(['add', '--not-a-flag', '-y']);
  });

  test('--no-<flag> and explicit booleans; tristate when absent', () => {
    expect(parseArgs(['--no-proxied'], specs).flags).toEqual({ proxied: false });
    expect(parseArgs(['--proxied=false'], specs).flags).toEqual({ proxied: false });
    expect(parseArgs([], specs).flags.proxied).toBeUndefined();
    expect(usage(() => parseArgs(['--proxied=maybe'], specs))).toBe(2);
    expect(usage(() => parseArgs(['--no-account'], specs))).toBe(2);
  });

  test('list flags repeat', () => {
    expect(parseArgs(['--url', 'https://a/1', '--url=https://a/2'], specs).flags.url).toEqual(['https://a/1', 'https://a/2']);
  });

  test('values that look like numbers or stdin are not flags', () => {
    expect(parseArgs(['import', 'zone', '-'], specs).positionals).toEqual(['import', 'zone', '-']);
    expect(parseArgs(['--account', '-1'], specs).flags.account).toBe('-1');
  });

  test('unknown flags and missing values are usage errors', () => {
    expect(usage(() => parseArgs(['--jsno'], specs))).toBe(2);
    expect(usage(() => parseArgs(['-x'], specs))).toBe(2);
    expect(usage(() => parseArgs(['--account'], specs))).toBe(2);
    expect(usage(() => parseArgs(['--account', '--json'], specs))).toBe(2);
  });

  test('int() checks whole numbers and ranges', () => {
    expect(int({ ttl: '300' }, 'ttl', { min: 1, max: 86400 })).toBe(300);
    expect(int({}, 'ttl')).toBeUndefined();
    expect(usage(() => int({ ttl: '5m' }, 'ttl'))).toBe(2);
    expect(usage(() => int({ ttl: '0' }, 'ttl', { min: 1 }))).toBe(2);
  });
});

describe('command lookup', () => {
  test('finds the command past global flags and their values', () => {
    const words = leadingWords(['--account', 'acme', 'zones', 'ls', '--name', 'shop'], new Set(['account', 'name']));
    expect(words).toEqual(['zones', 'ls']);
    expect(findCommand(words)?.name).toBe('zones ls');
    expect(leadingWords(['-o', 'x.zone', 'dns', 'export', 'a.example'], new Set(), new Set(['o']))).toEqual(['dns', 'export', 'a.example']);
  });

  test('singular and plural spellings', () => {
    expect(findCommand(['zone', 'ls'])?.name).toBe('zones ls');
    expect(findCommand(['zones', 'show', 'a.example'])?.name).toBe('zone show');
    expect(findCommand(['snapshot', 'ls'])?.name).toBe('snapshots ls');
    expect(findCommand(['whoami', 'extra'])?.name).toBe('whoami');
    expect(findCommand(['dns'])).toBeUndefined();
  });

  test('every command has a summary and a sane arity', () => {
    for (const command of COMMANDS) {
      expect(command.summary.length).toBeGreaterThan(10);
      expect(command.arity[0]).toBeLessThanOrEqual(command.arity[1]);
      const declared = (command.args ?? '').split(' ').filter(Boolean);
      expect(declared.length).toBe(command.arity[1]);
      expect(declared.filter((arg) => arg.startsWith('<')).length).toBe(command.arity[0]);
    }
  });
});
