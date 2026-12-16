import { describe, expect, test } from 'bun:test';
import { countryBlockRefused, editable, guessTarget, matchesQuery, normalizeValue, sortRules, validValue } from './access-model';

describe('IP access rule values', () => {
  test('accepts what Cloudflare takes for each target', () => {
    expect(validValue('ip', '198.51.100.4')).toBe(true);
    expect(validValue('ip', '198.51.100.256')).toBe(false);
    expect(validValue('ip', '2001:db8::1')).toBe(false);
    expect(validValue('ip6', '2001:db8::1')).toBe(true);
    expect(validValue('ip6', '2001:db8:0:0:0:0:0:1')).toBe(true);
    expect(validValue('ip6', '2001:db8::1::2')).toBe(false);
    expect(validValue('ip_range', '198.51.100.0/24')).toBe(true);
    expect(validValue('ip_range', '198.51.0.0/16')).toBe(true);
    expect(validValue('ip_range', '198.51.100.0/20')).toBe(false);
    expect(validValue('ip_range', '2001:db8::/48')).toBe(true);
    expect(validValue('ip_range', '2001:db8::/56')).toBe(false);
    expect(validValue('asn', 'AS13335')).toBe(true);
    expect(validValue('asn', '13335')).toBe(true);
    expect(validValue('asn', 'AS0')).toBe(false);
    expect(validValue('asn', 'AS4294967296')).toBe(false);
    expect(validValue('country', 'cn')).toBe(true);
    expect(validValue('country', 'T1')).toBe(true);
    expect(validValue('country', 'CHN')).toBe(false);
  });

  test('writes values the way Cloudflare stores them', () => {
    expect(normalizeValue('country', ' cn ')).toBe('CN');
    expect(normalizeValue('asn', '13335')).toBe('AS13335');
    expect(normalizeValue('asn', 'as13335')).toBe('AS13335');
    expect(normalizeValue('ip', ' 192.0.2.1 ')).toBe('192.0.2.1');
  });

  test('guesses the target from a typed value', () => {
    expect(guessTarget('192.0.2.1')).toBe('ip');
    expect(guessTarget('2001:db8::1')).toBe('ip6');
    expect(guessTarget('192.0.2.0/24')).toBe('ip_range');
    expect(guessTarget('2001:db8::/32')).toBe('ip_range');
    expect(guessTarget('192.0.2.0/20')).toBeNull();
    expect(guessTarget('AS13335')).toBe('asn');
    expect(guessTarget('13335')).toBe('asn');
    expect(guessTarget('de')).toBe('country');
    expect(guessTarget('T1')).toBe('country');
    expect(guessTarget('192.0.')).toBeNull();
    expect(guessTarget('')).toBeNull();
  });
});

describe('IP access rule permissions and plans', () => {
  test('blocking a country on a zone needs Enterprise', () => {
    expect(countryBlockRefused('block', 'country', 'business', 'zone')).toBe(true);
    expect(countryBlockRefused('block', 'country', 'enterprise', 'zone')).toBe(false);
    expect(countryBlockRefused('managed_challenge', 'country', 'free', 'zone')).toBe(false);
    expect(countryBlockRefused('block', 'country', 'free', 'account')).toBe(false);
    expect(countryBlockRefused('block', 'ip', 'free', 'zone')).toBe(false);
  });

  test('zone rules need zone access, account rules account access, user rules are read-only', () => {
    expect(editable({ scope: 'zone' }, true, false)).toBe(true);
    expect(editable({ scope: 'account' }, true, false)).toBe(false);
    expect(editable({ scope: 'account' }, false, true)).toBe(true);
    expect(editable({ scope: 'user' }, true, true)).toBe(false);
  });
});

describe('IP access rule lists', () => {
  test('search matches the value, the notes and a label', () => {
    const rule = { value: 'CN', notes: 'Credential stuffing' };
    expect(matchesQuery(rule, '')).toBe(true);
    expect(matchesQuery(rule, 'cn')).toBe(true);
    expect(matchesQuery(rule, 'STUFF')).toBe(true);
    expect(matchesQuery(rule, 'china', 'China')).toBe(true);
    expect(matchesQuery(rule, 'tor')).toBe(false);
  });

  test('shows this zone\'s rules first, newest first', () => {
    const rules = [
      { id: 'a', scope: 'account' as const, createdOn: '2026-12-10T00:00:00Z', mode: 'block', value: '1' },
      { id: 'z-old', scope: 'zone' as const, createdOn: '2026-01-01T00:00:00Z', mode: 'block', value: '2' },
      { id: 'z-new', scope: 'zone' as const, createdOn: '2026-12-01T00:00:00Z', mode: 'block', value: '3' },
      { id: 'u', scope: 'user' as const, createdOn: null, mode: 'block', value: '4' },
    ];
    expect(sortRules(rules).map((rule) => rule.id)).toEqual(['z-new', 'z-old', 'a', 'u']);
  });
});
