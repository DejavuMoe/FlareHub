import { describe, expect, test } from 'bun:test';
import type { TFunction } from 'i18next';
import {
  actionLabel, axisTicks, classifyAction, countryLabel, filterValueLabel, formatEventQuery, guessFilter, parseEventQuery, sourceLabel, totalsByClass,
  withFilter,
} from './events-model';

const t = ((key: string) => key) as unknown as TFunction;
const HOUR = 3_600_000;

describe('parseEventQuery', () => {
  test('reads key:value tokens', () => {
    expect(parseEventQuery('action:block country:CN path:/login')).toEqual({
      filters: { action: 'block', country: 'CN', path: '/login' }, unknown: [],
    });
  });

  test('accepts the written keys, aliases and quoted values', () => {
    expect(parseEventQuery('service:l7ddos rule:abc123 ua:"curl/8.7.1 extra" User-Agent:x').filters)
      .toEqual({ source: 'l7ddos', ruleId: 'abc123', userAgent: 'x' });
    expect(parseEventQuery('ua:"curl/8.7.1 extra" hostname:Shop.Example').filters)
      .toEqual({ userAgent: 'curl/8.7.1 extra', host: 'Shop.Example' });
  });

  test('recognises values without a key by their shape', () => {
    expect(parseEventQuery('203.0.113.9 AS13335 /wp-login.php 8f3a2b1c4d5e6f70-SJC').filters)
      .toEqual({ ip: '203.0.113.9', asn: 'AS13335', path: '/wp-login.php', ray: '8f3a2b1c4d5e6f70-SJC' });
    expect(parseEventQuery('2001:db8::1').filters).toEqual({ ip: '2001:db8::1' });
    expect(parseEventQuery('ip:2001:db8::1').filters).toEqual({ ip: '2001:db8::1' });
  });

  test('takes an IPv6 address that reads like a key as a whole value', () => {
    expect(parseEventQuery('abcd::1')).toEqual({ filters: { ip: 'abcd::1' }, unknown: [] });
  });

  test('reports what it does not understand', () => {
    expect(parseEventQuery('login colour:red action:block')).toEqual({ filters: { action: 'block' }, unknown: ['login', 'colour:red'] });
    expect(parseEventQuery('   ')).toEqual({ filters: {}, unknown: [] });
  });

  test('the last of two values for one key wins', () => {
    expect(parseEventQuery('country:US country:DE').filters).toEqual({ country: 'DE' });
  });
});

describe('formatEventQuery', () => {
  test('writes filters in a fixed order with the written keys', () => {
    expect(formatEventQuery({ path: '/login', action: 'block', source: 'waf', userAgent: 'curl' })).toBe('action:block service:waf path:/login ua:curl');
  });

  test('quotes values with spaces and survives a round trip', () => {
    const filters = { userAgent: 'Mozilla/5.0 (X11; Linux)', ruleId: 'r1', ip: '2001:db8::1' };
    const text = formatEventQuery(filters);
    expect(text).toBe('rule:r1 ip:2001:db8::1 ua:"Mozilla/5.0 (X11; Linux)"');
    expect(parseEventQuery(text).filters).toEqual(filters);
  });

  test('drops quotes inside a value rather than breaking the syntax', () => {
    expect(formatEventQuery({ userAgent: 'say "hi" now' })).toBe('ua:"say hi now"');
  });

  test('withFilter sets and removes one key', () => {
    expect(withFilter({ action: 'block' }, 'country', 'CN')).toEqual({ action: 'block', country: 'CN' });
    expect(withFilter({ action: 'block', country: 'CN' }, 'action', undefined)).toEqual({ country: 'CN' });
  });
});

describe('guessFilter', () => {
  test('leaves words alone', () => {
    expect(guessFilter('login')).toBeUndefined();
    expect(guessFilter('deadbeef')).toBeUndefined();
    expect(guessFilter('1.2.3')).toBeUndefined();
  });
});

describe('labels', () => {
  test('classifies actions', () => {
    expect(['block', 'connectionClose', 'drop'].map(classifyAction)).toEqual(['block', 'block', 'block']);
    expect(['managed_challenge', 'jschallenge', 'challenge'].map(classifyAction)).toEqual(['challenge', 'challenge', 'challenge']);
    expect(['log', 'skip', 'allow', 'managed_challenge_bypassed'].map(classifyAction)).toEqual(['other', 'other', 'other', 'challenge']);
  });

  test('names actions and services, and keeps unknown ones as they are', () => {
    expect(actionLabel(t, 'managed_challenge')).toBe('sev_action_managedChallenge');
    expect(actionLabel(t, 'challenge_solved')).toBe('sev_action_solved');
    expect(actionLabel(t, 'jschallenge_bypassed')).toBe('sev_action_passed');
    expect(actionLabel(t, 'something_new')).toBe('something_new');
    expect(sourceLabel(t, 'l7ddos')).toBe('sev_source_l7ddos');
    expect(sourceLabel(t, 'firewallCustom')).toBe('sev_source_firewallcustom');
    expect(sourceLabel(t, 'newService')).toBe('newService');
  });

  test('names countries', () => {
    expect(countryLabel(t, 'us', 'en')).toBe('United States (US)');
    expect(countryLabel(t, 'T1', 'en')).toBe('sev_country_tor');
    expect(countryLabel(t, 'XX', 'en')).toBe('sev_country_unknown');
  });

  test('labels filter values', () => {
    expect(filterValueLabel(t, 'asn', 'AS13335', 'en', 'CLOUDFLARENET')).toBe('AS13335 CLOUDFLARENET');
    expect(filterValueLabel(t, 'asn', '13335', 'en')).toBe('AS13335');
    expect(filterValueLabel(t, 'ruleId', 'r1', 'en', 'Block admin')).toBe('Block admin');
    expect(filterValueLabel(t, 'path', '/login', 'en')).toBe('/login');
  });

  test('adds up the series by class', () => {
    expect(totalsByClass([{ ts: 0, block: 2, challenge: 1, other: 0 }, { ts: 1, block: 3, challenge: 0, other: 4 }]))
      .toEqual({ block: 5, challenge: 1, other: 4 });
  });
});

describe('axisTicks', () => {
  const midnight = new Date(2026, 11, 1).getTime();
  const hours = (n: number) => Array.from({ length: n }, (_, index) => ({ ts: midnight + index * HOUR }));

  test('marks every third hour of a day', () => {
    expect(axisTicks(hours(24), 'hour')).toEqual([0, 3, 6, 9, 12, 15, 18, 21]);
  });

  test('marks midnights over a week', () => {
    expect(axisTicks(hours(168), 'hour')).toEqual([0, 24, 48, 72, 96, 120, 144]);
  });

  test('marks every tenth minute', () => {
    const minutes = Array.from({ length: 60 }, (_, index) => ({ ts: midnight + index * 60_000 }));
    expect(axisTicks(minutes, 'minute')).toEqual([0, 10, 20, 30, 40, 50]);
  });

  test('falls back to every n-th column', () => {
    const days = Array.from({ length: 30 }, (_, index) => ({ ts: midnight + index * 24 * HOUR }));
    expect(axisTicks(days, 'day')).toEqual([0, 5, 10, 15, 20, 25]);
    // Hourly buckets that never fall on a round local hour (a half-hour time zone).
    expect(axisTicks(hours(24).map((point) => ({ ts: point.ts + 30 * 60_000 })), 'hour')).toEqual([0, 4, 8, 12, 16, 20]);
  });
});
