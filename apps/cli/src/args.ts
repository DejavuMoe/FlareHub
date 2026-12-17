import { usageError } from './errors';

/**
 * A small argument parser (no dependency): GNU-style long flags (`--name value`, `--name=value`), a few one-letter
 * aliases (`-y`), `--no-<flag>` for booleans, repeatable list flags and `--` to end flags. Unknown flags are usage
 * errors rather than being silently ignored, so a typo never turns a filtered command into an unfiltered one.
 */

export type FlagType = 'boolean' | 'string' | 'list';

export interface FlagSpec {
  type: FlagType;
  /** One-letter alias, without the dash. */
  short?: string;
  /** For help output: the value's placeholder (`<url>`). */
  value?: string;
  description: string;
}

export type FlagSpecs = Record<string, FlagSpec>;
export type FlagValue = boolean | string | string[];
export type Flags = Record<string, FlagValue | undefined>;

export interface Parsed {
  positionals: string[];
  flags: Flags;
}

function lookup(specs: FlagSpecs, token: string): { name: string; spec: FlagSpec; negated: boolean } | null {
  if (token.startsWith('--')) {
    const name = token.slice(2);
    if (specs[name]) return { name, spec: specs[name]!, negated: false };
    if (name.startsWith('no-') && specs[name.slice(3)]?.type === 'boolean') {
      return { name: name.slice(3), spec: specs[name.slice(3)]!, negated: true };
    }
    return null;
  }
  const short = token.slice(1);
  const entry = Object.entries(specs).find(([, spec]) => spec.short === short);
  return entry ? { name: entry[0], spec: entry[1], negated: false } : null;
}

/** Parses `argv` against `specs`; throws a usage error for an unknown flag or a flag missing its value. */
export function parseArgs(argv: readonly string[], specs: FlagSpecs): Parsed {
  const positionals: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    // A lone dash (stdin, by convention) and negative numbers are values, not flags.
    if (token === '-' || !token.startsWith('-') || /^-\d/.test(token)) {
      positionals.push(token);
      continue;
    }
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    const key = eq === -1 ? token : token.slice(0, eq);
    const found = lookup(specs, key);
    if (!found) throw usageError(`Unknown option ${key}`);
    const { name, spec, negated } = found;
    if (spec.type === 'boolean') {
      if (eq !== -1) {
        const raw = token.slice(eq + 1).toLowerCase();
        if (raw !== 'true' && raw !== 'false') throw usageError(`Option --${name} takes no value (or true/false)`);
        flags[name] = raw === 'true' ? !negated : negated;
      } else {
        flags[name] = !negated;
      }
      continue;
    }
    if (negated) throw usageError(`Unknown option ${key}`);
    let value: string;
    if (eq !== -1) {
      value = token.slice(eq + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith('-') && next !== '-' && !/^-\d/.test(next))) {
        throw usageError(`Option --${name} needs a value${spec.value ? ` (${spec.value})` : ''}`);
      }
      value = next;
      i++;
    }
    if (spec.type === 'list') flags[name] = [...((flags[name] as string[] | undefined) ?? []), value];
    else flags[name] = value;
  }
  return { positionals, flags };
}

/**
 * The leading words of `argv` that are not flags or flag values: where the command name is. `valueFlags` are the
 * flags (any command's) that take a value, so `--account acme zones ls` finds `zones ls`, not `acme zones`.
 */
export function leadingWords(argv: readonly string[], valueFlags: ReadonlySet<string>, shortValueFlags: ReadonlySet<string> = new Set()): string[] {
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') break;
    if (token.startsWith('-') && token !== '-') {
      const isLong = token.startsWith('--');
      const name = isLong ? token.slice(2) : token.slice(1);
      if (isLong && !name.includes('=') && valueFlags.has(name)) i++;
      else if (!isLong && shortValueFlags.has(name)) i++;
      continue;
    }
    words.push(token);
  }
  return words;
}

export const str = (flags: Flags, name: string): string | undefined => {
  const value = flags[name];
  return typeof value === 'string' ? value : undefined;
};
export const list = (flags: Flags, name: string): string[] => {
  const value = flags[name];
  return Array.isArray(value) ? value : [];
};
export const bool = (flags: Flags, name: string): boolean | undefined => {
  const value = flags[name];
  return typeof value === 'boolean' ? value : undefined;
};

/** A whole number flag, checked here so a typo is a usage error before anything is sent. */
export function int(flags: Flags, name: string, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}): number | undefined {
  const raw = str(flags, name);
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw)) throw usageError(`--${name} must be a whole number`);
  const value = Number(raw);
  if (value < min || value > max) throw usageError(`--${name} must be between ${min} and ${max}`);
  return value;
}
