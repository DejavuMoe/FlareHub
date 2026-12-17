import { describe, expect, test } from 'bun:test';
import type { Zone } from './api';
import {
  decodeQuickRecord, encodeQuickRecord, inferRecordType, isHostname, isIpv4, isIpv6, parseIntents, parseQuickRecord, zoneForHostname,
} from './intents';

const zone = (name: string) => ({ id: name, cfZoneId: name + '-id', name }) as unknown as Zone;
const SHOP = zone('shop.example');
const DOCS = zone('docs.shop.example');
const BLOG = zone('blog.example');
const ZONES = [SHOP, DOCS, BLOG];

describe('value shapes', () => {
  test('addresses and hostnames', () => {
    expect(isIpv4('203.0.113.10')).toBe(true);
    expect(isIpv4('256.1.1.1')).toBe(false);
    expect(isIpv4('1.2.3')).toBe(false);
    expect(isIpv6('2001:db8::1')).toBe(true);
    expect(isIpv6('::1')).toBe(true);
    expect(isIpv6('12:30')).toBe(false);
    expect(isHostname('www.shop.example')).toBe(true);
    expect(isHostname('shop.example.')).toBe(true);
    expect(isHostname('localhost')).toBe(false);
    expect(isHostname('-bad.example')).toBe(false);
  });

  test('a bare value implies its record type', () => {
    expect(inferRecordType('203.0.113.10')).toBe('A');
    expect(inferRecordType('2001:db8::1')).toBe('AAAA');
    expect(inferRecordType('origin.example.net')).toBe('CNAME');
    expect(inferRecordType('v=spf1 include:_spf.example ~all')).toBe('TXT');
    expect(inferRecordType('"quoted text"')).toBe('TXT');
    expect(inferRecordType('google-site-verification=abc')).toBe('TXT');
    expect(inferRecordType('just words')).toBeUndefined();
    expect(inferRecordType('  ')).toBeUndefined();
  });
});

describe('quick records', () => {
  test('type, name and content in the usual order, with trailing flags', () => {
    expect(parseQuickRecord('a www 203.0.113.10 proxied')).toEqual({ type: 'A', name: 'www', content: '203.0.113.10', proxied: true, ttl: 1, priority: undefined });
    expect(parseQuickRecord('AAAA @ 2001:db8::1 ttl=300 灰云')).toEqual({ type: 'AAAA', name: '@', content: '2001:db8::1', proxied: false, ttl: 300, priority: undefined });
    expect(parseQuickRecord('txt _dmarc "v=DMARC1; p=none"')).toMatchObject({ type: 'TXT', name: '_dmarc', content: '"v=DMARC1; p=none"' });
  });

  test('MX takes an optional priority and defaults to 10', () => {
    expect(parseQuickRecord('MX @ 20 mail.example.net')).toMatchObject({ type: 'MX', content: 'mail.example.net', priority: 20 });
    expect(parseQuickRecord('mx @ mail.example.net')).toMatchObject({ type: 'MX', priority: 10 });
  });

  test('only address and hostname types can be proxied', () => {
    expect(parseQuickRecord('txt @ hello proxied')).toMatchObject({ type: 'TXT', proxied: false });
    expect(parseQuickRecord('cname www origin.example.net orange')).toMatchObject({ type: 'CNAME', proxied: true });
  });

  test('the type may be left out only when the content is unambiguous', () => {
    expect(parseQuickRecord('www 203.0.113.10')).toMatchObject({ type: 'A', name: 'www' });
    expect(parseQuickRecord('cdn origin.example.net')).toMatchObject({ type: 'CNAME' });
    // Ordinary search text is never a record.
    expect(parseQuickRecord('www hello world')).toBeNull();
    expect(parseQuickRecord('www v=spf1')).toBeNull();
    expect(parseQuickRecord('origin.example.net')).toBeNull();
  });

  test('rejects mismatched content and bad names', () => {
    expect(parseQuickRecord('a www 2001:db8::1')).toBeNull();
    expect(parseQuickRecord('aaaa www 203.0.113.10')).toBeNull();
    expect(parseQuickRecord('a bad/name 203.0.113.10')).toBeNull();
    expect(parseQuickRecord('a www proxied')).toBeNull();
  });

  test('round-trips through the URL and rejects junk', () => {
    const record = parseQuickRecord('MX @ 5 mail.example.net')!;
    expect(decodeQuickRecord(encodeQuickRecord(record))).toEqual(record);
    expect(decodeQuickRecord(undefined)).toBeNull();
    expect(decodeQuickRecord('{not json')).toBeNull();
    expect(decodeQuickRecord('[1,2,3]')).toBeNull();
    expect(decodeQuickRecord('["a","www","203.0.113.10",1,-5]')).toMatchObject({ type: 'A', proxied: true, ttl: 1 });
  });
});

describe('intents', () => {
  test('the longest zone suffix wins', () => {
    expect(zoneForHostname('api.docs.shop.example', ZONES)).toBe(DOCS);
    expect(zoneForHostname('WWW.Shop.Example.', ZONES)).toBe(SHOP);
    expect(zoneForHostname('notshop.example', ZONES)).toBeUndefined();
  });

  test('an address looks up where it is used', () => {
    expect(parseIntents('203.0.113.10', ZONES)).toEqual([{ kind: 'reverse', value: '203.0.113.10' }]);
  });

  test('a hostname inside a zone opens it and offers the reverse lookup', () => {
    expect(parseIntents('www.blog.example.', ZONES)).toEqual([
      { kind: 'host', zone: BLOG, hostname: 'www.blog.example' },
      { kind: 'reverse', value: 'www.blog.example' },
    ]);
    // The zone apex is not a host inside it.
    expect(parseIntents('blog.example', ZONES)).toEqual([{ kind: 'reverse', value: 'blog.example' }]);
  });

  test('a verb and a zone in either order, in English or Chinese', () => {
    expect(parseIntents('purge shop.example', ZONES)).toEqual([{ kind: 'zone', zone: SHOP, verb: 'purge' }]);
    expect(parseIntents('blog.example 证书', ZONES)).toEqual([{ kind: 'zone', zone: BLOG, verb: 'ssl' }]);
    expect(parseIntents('purge unknown.example', ZONES)).toEqual([]);
  });

  test('a lone verb acts on the zone in view', () => {
    expect(parseIntents('快照', ZONES, SHOP)).toEqual([{ kind: 'zone', zone: SHOP, verb: 'snapshots' }]);
    expect(parseIntents('快照', ZONES)).toEqual([]);
  });

  test('a record goes to the zone its absolute name names, else the zone in view', () => {
    expect(parseIntents('a api.docs.shop.example 203.0.113.7', ZONES)).toEqual([
      { kind: 'record', zone: DOCS, record: expect.objectContaining({ name: 'api.docs.shop.example' }) },
    ]);
    expect(parseIntents('a www 203.0.113.7', ZONES, BLOG)).toEqual([
      { kind: 'record', zone: BLOG, record: expect.objectContaining({ name: 'www' }) },
    ]);
    expect(parseIntents('a www 203.0.113.7', ZONES)).toEqual([]);
    expect(parseIntents('   ', ZONES)).toEqual([]);
  });
});
