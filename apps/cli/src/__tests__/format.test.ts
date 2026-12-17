import { describe, expect, test } from 'bun:test';
import { parseWhen } from '../commands/audit';
import { recordNameMatches } from '../commands/dns';
import { displayWidth, formatTime, formatTtl, keyValues, stripAnsi, style, table, truncate, wantsColor } from '../format';

describe('table', () => {
  test('aligns columns and leaves the last one unpadded', () => {
    expect(table(['NAME', 'TTL', 'ID'], [['www.example.com', '300', 'abc'], ['a', 'auto', 'd']])).toBe(
      'NAME             TTL   ID\n' +
      'www.example.com  300   abc\n' +
      'a                auto  d\n',
    );
  });

  test('counts wide characters and ignores colour codes', () => {
    const s = style(true);
    const out = table(['SUMMARY', 'STATUS'], [['更新记录', s.green('ok')], ['abc', 'error']]).split('\n');
    expect(stripAnsi(out[1]!)).toBe('更新记录  ok');
    expect(stripAnsi(out[2]!)).toBe('abc       error');
    expect(displayWidth('更新')).toBe(4);
    expect(displayWidth(s.red('x'))).toBe(1);
  });

  test('puts multi-line cells on one line', () => {
    expect(table(['A'], [['one\ntwo']])).toBe('A\none two\n');
  });
});

test('truncate ends in an ellipsis within the width', () => {
  expect(truncate('abcdef', 4)).toBe('abc…');
  expect(truncate('abc', 4)).toBe('abc');
  expect(displayWidth(truncate('中文中文中文', 5))).toBeLessThanOrEqual(5);
});

test('keyValues aligns labels and skips empty values', () => {
  expect(keyValues([['Name', 'a.example'], ['Zone ID', 'z1'], ['Token', null]])).toBe('Name:    a.example\nZone ID: z1\n');
});

test('formatTime and formatTtl', () => {
  expect(formatTime(null)).toBe('-');
  expect(formatTime(new Date(2026, 11, 17, 9, 5).getTime())).toBe('2026-12-17 09:05');
  expect(formatTtl(1)).toBe('auto');
  expect(formatTtl(300)).toBe('300');
});

test('colour follows the terminal, --no-color, NO_COLOR and --json', () => {
  expect(wantsColor({ flag: undefined, json: false, isTTY: true, env: {} })).toBe(true);
  expect(wantsColor({ flag: undefined, json: false, isTTY: false, env: {} })).toBe(false);
  expect(wantsColor({ flag: false, json: false, isTTY: true, env: {} })).toBe(false);
  expect(wantsColor({ flag: undefined, json: false, isTTY: true, env: { NO_COLOR: '1' } })).toBe(false);
  expect(wantsColor({ flag: undefined, json: true, isTTY: true, env: { FORCE_COLOR: '1' } })).toBe(false);
  expect(style(false).red('x')).toBe('x');
});

test('parseWhen takes durations and dates', () => {
  const now = Date.UTC(2026, 11, 17);
  expect(parseWhen('24h', now)).toBe(now - 86_400_000);
  expect(parseWhen('2w', now)).toBe(now - 14 * 86_400_000);
  expect(parseWhen('2026-12-01T00:00:00Z', now)).toBe(Date.UTC(2026, 11, 1));
  expect(() => parseWhen('soonish', now)).toThrow('Not a time');
});

test('record names: relative, absolute, trailing dot and apex', () => {
  expect(recordNameMatches('www.example.com', 'www', 'example.com')).toBe(true);
  expect(recordNameMatches('www.example.com', 'WWW.example.com.', 'example.com')).toBe(true);
  expect(recordNameMatches('example.com', '@', 'example.com')).toBe(true);
  expect(recordNameMatches('example.com', 'example.com', 'example.com')).toBe(true);
  expect(recordNameMatches('www.example.com', 'ww', 'example.com')).toBe(false);
});
