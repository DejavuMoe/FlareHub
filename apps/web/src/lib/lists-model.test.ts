import { describe, expect, test } from 'bun:test';
import { itemsToCsv, parsePasted } from './lists-model';

describe('pasted list items', () => {
  test('IP lines take a comment after the first comma and skip blanks, comments and a header', () => {
    const { items, problems } = parsePasted('ip', 'ip,comment\n192.0.2.1, office, 3rd floor\n\n# staging\n10.0.0.0/8\n2001:db8::/32,v6');
    expect(problems).toEqual([]);
    expect(items).toEqual([
      { ip: '192.0.2.1', comment: 'office, 3rd floor' },
      { ip: '10.0.0.0/8', comment: undefined },
      { ip: '2001:db8::/32', comment: 'v6' },
    ]);
  });

  test('bad and repeated lines are reported with their line numbers', () => {
    const { items, problems } = parsePasted('ip', '192.0.2.1\n192.0.2.999\n192.0.2.1');
    expect(items).toHaveLength(1);
    expect(problems.map((problem) => [problem.line, problem.issues[0]?.format ?? problem.issues[0]?.params?.key])).toEqual([
      [2, 'ipOrCidr'], [3, 'duplicateLine'],
    ]);
  });

  test('ASNs may be written with or without AS; hostnames are lower-cased', () => {
    expect(parsePasted('asn', 'AS64496,carrier\n64511').items).toEqual([{ asn: 64496, comment: 'carrier' }, { asn: 64511, comment: undefined }]);
    expect(parsePasted('hostname', '*.Example.com').items).toEqual([{ hostname: { url_hostname: '*.example.com' }, comment: undefined }]);
  });

  test('redirect lines follow the dashboard CSV and round-trip through an export', () => {
    const text = 'source_url,target_url,status_code\nexample.com/a,https://example.com/b,302,TRUE,FALSE,TRUE,FALSE\n"example.com/c,d",https://example.com/e';
    const { items, problems } = parsePasted('redirect', text);
    expect(problems).toEqual([]);
    expect(items).toEqual([
      { redirect: { source_url: 'example.com/a', target_url: 'https://example.com/b', status_code: 302, preserve_query_string: true, include_subdomains: false, subpath_matching: true, preserve_path_suffix: false } },
      { redirect: { source_url: 'example.com/c,d', target_url: 'https://example.com/e' } },
    ]);
    const csv = itemsToCsv('redirect', items.map((item, index) => ({ id: String(index), ...item })) as never);
    expect(parsePasted('redirect', csv).items[0]).toEqual(items[0]!);
    expect(csv.split('\n')[1]).toBe('"example.com/c,d",https://example.com/e,301,FALSE,FALSE,FALSE,TRUE');
  });
});
