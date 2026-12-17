/** Human output: aligned tables, key/value blocks, dates and a little colour. Machine output is `--json`. */

export interface Style {
  bold(text: string): string;
  dim(text: string): string;
  green(text: string): string;
  red(text: string): string;
  yellow(text: string): string;
}

const wrap = (open: number, close: number) => (text: string) => `\x1b[${open}m${text}\x1b[${close}m`;

export function style(color: boolean): Style {
  if (!color) {
    const same = (text: string) => text;
    return { bold: same, dim: same, green: same, red: same, yellow: same };
  }
  return { bold: wrap(1, 22), dim: wrap(2, 22), green: wrap(32, 39), red: wrap(31, 39), yellow: wrap(33, 39) };
}

/** Colour is on for a terminal, unless `--no-color`, `NO_COLOR` or `--json` says otherwise. */
export function wantsColor(opts: { flag: boolean | undefined; json: boolean; isTTY: boolean; env: Record<string, string | undefined> }): boolean {
  if (opts.json || opts.flag === false) return false;
  if (opts.env.NO_COLOR !== undefined && opts.env.NO_COLOR !== '') return false;
  if (opts.env.FORCE_COLOR && opts.env.FORCE_COLOR !== '0') return true;
  return opts.isTTY && opts.env.TERM !== 'dumb';
}

const ANSI = /\x1b\[[0-9;]*m/g;

export const stripAnsi = (text: string) => text.replace(ANSI, '');

function isWide(code: number): boolean {
  return (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd);
}

/** Columns a string takes in a terminal: CJK and emoji count two, escapes and combining marks none. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const char of stripAnsi(text)) {
    const code = char.codePointAt(0)!;
    if (code < 0x20 || (code >= 0x300 && code <= 0x36f) || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) continue;
    width += isWide(code) ? 2 : 1;
  }
  return width;
}

/** Cuts `text` to `max` columns, ending in an ellipsis when it had to cut. */
export function truncate(text: string, max: number): string {
  if (displayWidth(text) <= max) return text;
  let out = '';
  let width = 0;
  for (const char of text) {
    const w = displayWidth(char);
    if (width + w > max - 1) break;
    out += char;
    width += w;
  }
  return out + '…';
}

const pad = (text: string, width: number) => text + ' '.repeat(Math.max(0, width - displayWidth(text)));

/** One line per row, columns separated by two spaces; the last column is not padded. Newlines in cells become spaces. */
export function table(headers: string[], rows: string[][], s: Style = style(false)): string {
  const clean = rows.map((row) => row.map((cell) => cell.replace(/[\r\n\t]+/g, ' ')));
  const widths = headers.map((header, i) => Math.max(displayWidth(header), ...clean.map((row) => displayWidth(row[i] ?? ''))));
  const line = (cells: string[]) => cells.map((cell, i) => (i === cells.length - 1 ? cell : pad(cell, widths[i]!))).join('  ').trimEnd();
  return [s.bold(line(headers)), ...clean.map(line)].join('\n') + '\n';
}

/** `label: value` lines with the labels aligned. Empty values are skipped. */
export function keyValues(pairs: Array<[string, string | null | undefined]>, s: Style = style(false)): string {
  const shown = pairs.filter(([, value]) => value !== null && value !== undefined && value !== '') as Array<[string, string]>;
  const width = Math.max(0, ...shown.map(([key]) => displayWidth(key)));
  return shown.map(([key, value]) => `${s.dim(pad(key + ':', width + 1))} ${value}`).join('\n') + '\n';
}

const two = (n: number) => String(n).padStart(2, '0');

/** `2026-12-17 09:05` in local time; `-` for none. */
export function formatTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '-';
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Cloudflare's TTL 1 means "automatic". */
export const formatTtl = (ttl: number | undefined) => (ttl === undefined ? '-' : ttl === 1 ? 'auto' : String(ttl));

export function statusColor(s: Style, status: string): string {
  if (['ok', 'active', 'completed', 'clean', 'enabled'].includes(status)) return s.green(status);
  if (['error', 'failed', 'drifted', 'denied', 'interrupted'].includes(status)) return s.red(status);
  if (['pending', 'running', 'queued', 'completed_with_errors', 'paused', 'moved', 'never'].includes(status)) return s.yellow(status);
  return status;
}

export const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
