import { describe, expect, test } from 'bun:test';
import type { ZoneHold } from '../../../lib/api-security';
import {
  expiresState, fromDateInput, invalidUri, languagesValid, monthsAhead, normalizeUri, predictHold, readUriLines, renderSecurityTxt, toDateInput, undoSteps,
} from './protection-model';

const now = Date.parse('2026-12-16T12:00:00Z');
const hours = (n: number) => new Date(now + n * 3_600_000).toISOString();

describe('security.txt', () => {
  test('plain addresses become URIs', () => {
    expect(normalizeUri(' security@example.com ', 'contact')).toBe('mailto:security@example.com');
    expect(normalizeUri('+1 (201) 555-0123', 'contact')).toBe('tel:+1201555-0123');
    expect(normalizeUri('example.com/security', 'contact')).toBe('https://example.com/security');
    expect(normalizeUri('www.example.com', 'policy')).toBe('https://www.example.com');
    expect(normalizeUri('mailto:a@example.com', 'contact')).toBe('mailto:a@example.com');
    expect(normalizeUri('openpgp4fpr:5f2de5521c63a801', 'encryption')).toBe('openpgp4fpr:5f2de5521c63a801');
    // An email address is a contact, not a policy.
    expect(normalizeUri('policy@example.com', 'policy')).toBe('policy@example.com');
    expect(readUriLines('a@example.com\n\n a@example.com \nhttps://example.com/r', 'contact')).toEqual(['mailto:a@example.com', 'https://example.com/r']);
  });

  test('each field takes its own schemes', () => {
    expect(invalidUri(['mailto:a@example.com', 'tel:+12015550123', 'https://example.com/r'], 'contact')).toBeNull();
    expect(invalidUri(['https://example.com/policy', 'mailto:a@example.com'], 'policy')).toBe('mailto:a@example.com');
    expect(invalidUri(['http://example.com/r'], 'contact')).toBe('http://example.com/r');
    expect(invalidUri(['https://'], 'canonical')).toBe('https://');
    expect(invalidUri(['dns:key.example.com?type=OPENPGPKEY'], 'encryption')).toBeNull();
    expect(languagesValid('en, zh-CN')).toBe(true);
    expect(languagesValid('')).toBe(true);
    expect(languagesValid('English; Chinese')).toBe(false);
  });

  test('expiry: stale, soon, too far, fine', () => {
    expect(expiresState(hours(-1), now)).toBe('expired');
    expect(expiresState('not a date', now)).toBe('expired');
    expect(expiresState(hours(24 * 10), now)).toBe('soon');
    expect(expiresState(hours(24 * 200), now)).toBe('ok');
    expect(expiresState(hours(24 * 400), now)).toBe('long');
    expect(toDateInput('2027-06-30T23:59:59Z')).toBe('2027-06-30');
    expect(fromDateInput('2027-06-30')).toBe('2027-06-30T23:59:59Z');
    expect(fromDateInput('')).toBe('');
    expect(monthsAhead(3, now)).toBe('2027-03-16');
    expect(monthsAhead(12, now)).toBe('2027-12-15');
  });

  test('renders the file in RFC 9116 order', () => {
    expect(renderSecurityTxt({
      contact: ['mailto:security@example.com'], expires: '2027-06-30T23:59:59.000Z', encryption: [], acknowledgments: ['https://example.com/thanks'],
      preferredLanguages: ' en, zh ', canonical: ['https://example.com/.well-known/security.txt'], policy: ['https://example.com/policy'], hiring: [],
    })).toBe([
      'Contact: mailto:security@example.com',
      'Expires: 2027-06-30T23:59:59Z',
      'Acknowledgments: https://example.com/thanks',
      'Preferred-Languages: en, zh',
      'Canonical: https://example.com/.well-known/security.txt',
      'Policy: https://example.com/policy',
    ].join('\n'));
  });
});

describe('zone hold', () => {
  const on: ZoneHold = { state: 'on', includeSubdomains: true, releasedUntil: null };
  const released: ZoneHold = { state: 'released', includeSubdomains: true, releasedUntil: hours(5) };
  const off: ZoneHold = { state: 'off', includeSubdomains: false, releasedUntil: null };

  test('a change shows before Cloudflare confirms it', () => {
    expect(predictHold(on, [{ op: 'release', until: hours(1) }])).toEqual({ state: 'released', includeSubdomains: true, releasedUntil: hours(1) });
    expect(predictHold(released, [{ op: 'enable', includeSubdomains: false }])).toEqual({ state: 'on', includeSubdomains: false, releasedUntil: null });
    expect(predictHold(on, [{ op: 'remove' }]).state).toBe('off');
    expect(predictHold(off, [{ op: 'enable', includeSubdomains: true }, { op: 'release', until: hours(2) }]).state).toBe('released');
  });

  test('undo takes the shortest way back', () => {
    const steps = (before: ZoneHold, current: ZoneHold) => undoSteps(current, before, now);
    // Turned on, released, resumed, removed.
    expect(steps(off, on)).toEqual([{ op: 'remove' }]);
    expect(steps(on, released)).toEqual([{ op: 'enable', includeSubdomains: true }]);
    expect(steps(released, on)).toEqual([{ op: 'release', until: hours(5) }]);
    expect(steps(on, off)).toEqual([{ op: 'enable', includeSubdomains: true }]);
    expect(steps(released, off)).toEqual([{ op: 'enable', includeSubdomains: true }, { op: 'release', until: hours(5) }]);
    // A release moved to another end goes back to the old one.
    expect(steps(released, { ...released, releasedUntil: hours(24) })).toEqual([{ op: 'release', until: hours(5) }]);
    // Only the subdomains changed.
    expect(steps(on, { ...on, includeSubdomains: false })).toEqual([{ op: 'subdomains', includeSubdomains: true }]);
    expect(steps(released, { ...released, includeSubdomains: false })).toEqual([{ op: 'subdomains', includeSubdomains: true }]);
    // A release that has (almost) run out comes back as an active hold.
    const ending = { ...released, releasedUntil: hours(0.01) };
    expect(steps(ending, off)).toEqual([{ op: 'enable', includeSubdomains: true }]);
  });
});
