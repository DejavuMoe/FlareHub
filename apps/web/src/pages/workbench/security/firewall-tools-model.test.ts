import { describe, expect, test } from 'bun:test';
import {
  lockdownAddressValid, lockdownMatches, lockdownUrl, looksLikeWildcard, parseLines, readLockdownDraft, sortLockdowns, sortUaRules, uaMatches,
} from './firewall-tools-model';

describe('Zone Lockdown input', () => {
  test('reads one entry per line, comma or blank, without repeats', () => {
    expect(parseLines(' 192.0.2.1\n\n192.0.2.2, 192.0.2.1\t198.51.100.0/24 ')).toEqual(['192.0.2.1', '192.0.2.2', '198.51.100.0/24']);
    expect(parseLines('   ')).toEqual([]);
  });

  test('takes addresses and the ranges Cloudflare allows', () => {
    for (const ok of ['192.0.2.1', '2001:db8::1', '198.51.0.0/16', '198.51.100.0/24', '2001:db8::/32', '2001:db8::/48', '2001:db8::/64']) {
      expect(lockdownAddressValid(ok)).toBe(true);
    }
    for (const bad of ['198.51.100.0/20', '192.0.2.1/32', '2001:db8::/128', '2001:db8::/56', 'AS13335', 'example.com', '']) {
      expect(lockdownAddressValid(bad)).toBe(false);
    }
  });

  test('keeps URLs on the zone and writes them as Cloudflare stores them', () => {
    expect(lockdownUrl('https://Example.COM/Admin/*', 'example.com')).toBe('example.com/Admin/*');
    expect(lockdownUrl('/wp-login.php', 'example.com')).toBe('example.com/wp-login.php');
    expect(lockdownUrl('*.example.com/*', 'example.com')).toBe('*.example.com/*');
    expect(lockdownUrl('staging.example.com', 'example.com')).toBe('staging.example.com');
    for (const bad of ['notexample.com/*', 'example.org/admin', 'exa mple.com', 'https://', '']) expect(lockdownUrl(bad, 'example.com')).toBeNull();
  });

  test('splits a draft into what will be sent and what is wrong', () => {
    expect(readLockdownDraft('/admin/*\nexample.com/admin/*\nother.org/x', '192.0.2.1\n10.0.0.0/8', 'example.com')).toEqual({
      urls: ['example.com/admin/*'], badUrls: ['other.org/x'], addresses: ['192.0.2.1'], badAddresses: ['10.0.0.0/8'],
    });
  });
});

describe('listing', () => {
  test('a star in a user agent is literal', () => {
    expect(looksLikeWildcard('Mozilla/5.0 *')).toBe(true);
    expect(looksLikeWildcard('curl/8.4.0')).toBe(false);
  });

  test('search matches user agents, URLs, addresses and descriptions', () => {
    expect(uaMatches({ userAgent: 'curl/8.4.0', description: 'CLI' }, 'CURL')).toBe(true);
    expect(uaMatches({ userAgent: 'curl/8.4.0', description: 'CLI' }, 'wget')).toBe(false);
    const rule = { urls: ['example.com/admin/*'], addresses: ['192.0.2.1'], description: 'Office' };
    expect(lockdownMatches(rule, 'admin')).toBe(true);
    expect(lockdownMatches(rule, '192.0.2')).toBe(true);
    expect(lockdownMatches(rule, 'office')).toBe(true);
    expect(lockdownMatches(rule, 'staging')).toBe(false);
  });

  test('orders rules the way they act', () => {
    expect(sortUaRules([{ paused: true, userAgent: 'a' }, { paused: false, userAgent: 'c' }, { paused: false, userAgent: 'b' }]).map((rule) => rule.userAgent))
      .toEqual(['b', 'c', 'a']);
    expect(sortLockdowns([
      { id: 'none-old', priority: null, createdOn: '2026-01-01' },
      { id: 'two', priority: 2, createdOn: '2026-01-01' },
      { id: 'none-new', priority: null, createdOn: '2026-06-01' },
      { id: 'one', priority: 1, createdOn: '2025-01-01' },
    ]).map((rule) => rule.id)).toEqual(['one', 'two', 'none-new', 'none-old']);
  });
});
