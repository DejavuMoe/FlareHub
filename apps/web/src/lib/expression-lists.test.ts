import { describe, expect, test } from 'bun:test';
import { expressionLists, listCompletionAt, listProblems, listSuggestions } from './expression-lists';
import { buildCondition, explainExpression, listReferences, operatorsFor, parseExpression } from './wirefilter';

const LISTS = [
  { name: 'office_networks', kind: 'ip' as const, num_items: 4, description: 'Offices' },
  { name: 'blocked_scrapers', kind: 'ip' as const, num_items: 3, description: '' },
  { name: 'partner_hosts', kind: 'hostname' as const, num_items: 2, description: '' },
  { name: 'partner_asns', kind: 'asn' as const, num_items: 2, description: '' },
  { name: 'legacy_product_redirects', kind: 'redirect' as const, num_items: 5, description: '' },
];

describe('list references in expressions', () => {
  test('parse and read in plain language, negated and managed too', () => {
    expect(parseExpression('ip.src in $office_networks')).not.toBeNull();
    expect(explainExpression('ip.src in $office_networks', 'en')).toBe('Client IP is in the list office_networks');
    expect(explainExpression('not ip.src in $office_networks', 'zh')).toBe('客户端 IP 不在列表 office_networks 中');
    expect(explainExpression('ip.src in $cf.open_proxies and http.host in $partner_hosts', 'zh'))
      .toBe('客户端 IP 在 Cloudflare 托管列表“开放代理”中，且主机名在列表 partner_hosts 中');
    // A list named like a keyword is still a list.
    expect(listReferences('ip.src in $and')).toEqual([{ name: 'and', field: 'ip.src' }]);
  });

  test('references carry their field, once each; unreadable text still yields the names', () => {
    expect(listReferences('(ip.src in $office_networks or ip.src in $office_networks) and not ip.src.asnum in $partner_asns')).toEqual([
      { name: 'office_networks', field: 'ip.src' },
      { name: 'partner_asns', field: 'ip.src.asnum' },
    ]);
    expect(listReferences('ip.src in $office_networks and (')).toEqual([{ name: 'office_networks' }]);
    expect(listReferences('http.request.uri.path eq "/a$b"')).toEqual([]);
  });

  test('the builder offers list operators only where a list kind fits, and writes them', () => {
    expect(operatorsFor('ip.src')).toContain('in_list');
    expect(operatorsFor('http.host')).toContain('not_in_list');
    expect(operatorsFor('ip.src.asnum')).toContain('in_list');
    expect(operatorsFor('http.request.uri.path')).not.toContain('in_list');
    expect(buildCondition({ field: 'ip.src', operator: 'in_list', value: 'office_networks' })).toBe('ip.src in $office_networks');
    expect(buildCondition({ field: 'http.host', operator: 'not_in_list', value: '$partner_hosts' })).toBe('not http.host in $partner_hosts');
    expect(buildCondition({ field: 'ip.src', operator: 'in_list', value: 'bad name' })).toBeNull();
  });
});

describe('completion', () => {
  test('finds the name at the caret and the field it is matched against', () => {
    const text = 'ip.src in $off and true';
    expect(listCompletionAt(text, 14)).toEqual({ from: 10, to: 14, query: 'off', field: 'ip.src', kind: 'ip' });
    // The whole name is replaced, also past the caret.
    expect(listCompletionAt(text, 12)).toEqual({ from: 10, to: 14, query: 'o', field: 'ip.src', kind: 'ip' });
    expect(listCompletionAt('$', 1)).toEqual({ from: 0, to: 1, query: '' });
    expect(listCompletionAt('http.request.uri.path in $x', 27)).toEqual({ from: 25, to: 27, query: 'x', field: 'http.request.uri.path' });
  });

  test('stays quiet inside strings and away from a $', () => {
    expect(listCompletionAt('http.host eq "$abc', 18)).toBeNull();
    expect(listCompletionAt('http.request.uri.path matches r"^/a$b', 37)).toBeNull();
    expect(listCompletionAt('http.request.uri.path matches r"^/a$" and ip.src in $o', 54)).toMatchObject({ query: 'o', kind: 'ip' });
    expect(listCompletionAt('ip.src in $office ', 18)).toBeNull();
  });

  test('suggests lists of the field kind, prefix matches first, managed lists on Enterprise only', () => {
    const choices = expressionLists(LISTS, true);
    expect(choices.some((choice) => choice.name === 'legacy_product_redirects')).toBe(false);
    expect(listSuggestions(choices, { query: 'o', kind: 'ip' }).map((choice) => choice.name))
      .toEqual(['office_networks', 'cf.open_proxies', 'blocked_scrapers', 'cf.anonymizer', 'cf.botnetcc']);
    expect(listSuggestions(choices, { query: 'partner' }).map((choice) => choice.name)).toEqual(['partner_asns', 'partner_hosts']);
    expect(expressionLists(LISTS, false).some((choice) => choice.managed)).toBe(false);
  });
});

describe('problems', () => {
  test('flags unknown, redirect, plan-gated and misplaced lists', () => {
    const refs = listReferences('ip.src in $nope or ip.src in $legacy_product_redirects or ip.src in $cf.vpn or http.host in $office_networks or ip.src in $office_networks');
    expect(listProblems(refs, LISTS, false)).toEqual([
      { problem: 'missing', name: 'nope' },
      { problem: 'redirect', name: 'legacy_product_redirects' },
      { problem: 'managedPlan', name: 'cf.vpn' },
      { problem: 'wrongField', name: 'office_networks', kind: 'ip', field: 'http.host', expected: 'ip.src' },
    ]);
    expect(listProblems(listReferences('ip.src in $cf.vpn and ip.src in $cf.nothing'), LISTS, true)).toEqual([{ problem: 'missing', name: 'cf.nothing' }]);
  });
});
