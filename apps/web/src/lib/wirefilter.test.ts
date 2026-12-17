import { describe, expect, test } from 'bun:test';
import { buildCondition, buildExpression, builderFields, explainAction, explainExpression, langOf, operatorsFor, parseExpression } from './wirefilter';

describe('building expressions', () => {
  test('each field type gets its own operators', () => {
    expect(operatorsFor('ip.src')).toEqual(['eq', 'ne', 'in', 'not_in', 'in_list', 'not_in_list']);
    expect(operatorsFor('cf.client.bot')).toEqual(['is_true', 'is_false']);
    // An unknown field is treated as a string.
    expect(operatorsFor('http.request.headers["x"]')).toContain('contains');
    // Response fields appear only in response phases.
    expect(builderFields('http_custom_errors').length).toBeGreaterThan(builderFields().length);
    expect(builderFields().some((field) => field.field === 'http.response.code')).toBe(false);
  });

  test('values are quoted and escaped by type', () => {
    expect(buildCondition({ field: 'http.host', operator: 'eq', value: 'say "hi"\\' })).toBe('http.host eq "say \\"hi\\"\\\\"');
    expect(buildCondition({ field: 'ip.src', operator: 'in', value: '203.0.113.0/24, 198.51.100.7' })).toBe('ip.src in {203.0.113.0/24 198.51.100.7}');
    expect(buildCondition({ field: 'ip.src.country', operator: 'not_in', value: 'cn，ru us' })).toBe('not ip.src.country in {"CN" "RU" "US"}');
    expect(buildCondition({ field: 'ip.src.asnum', operator: 'eq', value: '13335' })).toBe('ip.src.asnum eq 13335');
    expect(buildCondition({ field: 'http.request.uri.path', operator: 'starts_with', value: '/api/' })).toBe('starts_with(http.request.uri.path, "/api/")');
    expect(buildCondition({ field: 'http.user_agent', operator: 'not_contains', value: 'curl' })).toBe('not http.user_agent contains "curl"');
    expect(buildCondition({ field: 'cf.client.bot', operator: 'is_false', value: '' })).toBe('not cf.client.bot');
    expect(buildCondition({ field: 'ssl', operator: 'is_true', value: '' })).toBe('ssl');
  });

  test('list references keep a valid name only', () => {
    expect(buildCondition({ field: 'ip.src', operator: 'not_in_list', value: '$cf.open_proxies' })).toBe('not ip.src in $cf.open_proxies');
    expect(buildCondition({ field: 'ip.src', operator: 'in_list', value: 'office_networks' })).toBe('ip.src in $office_networks');
    expect(buildCondition({ field: 'ip.src', operator: 'in_list', value: 'bad name' })).toBeNull();
  });

  test('incomplete conditions hold the whole expression back', () => {
    expect(buildCondition({ field: 'http.host', operator: 'eq', value: '  ' })).toBeNull();
    expect(buildCondition({ field: 'ip.src.asnum', operator: 'eq', value: 'AS13335' })).toBeNull();
    expect(buildExpression([], 'and')).toBeNull();
    expect(buildExpression([{ field: 'http.host', operator: 'eq', value: 'a' }, { field: 'http.host', operator: 'eq', value: '' }], 'and')).toBeNull();
    expect(buildExpression([{ field: 'http.host', operator: 'eq', value: 'a' }], 'and')).toBe('(http.host eq "a")');
    expect(buildExpression([
      { field: 'http.host', operator: 'eq', value: 'a' },
      { field: 'http.request.uri.path', operator: 'starts_with', value: '/x' },
    ], 'or')).toBe('(http.host eq "a") or (starts_with(http.request.uri.path, "/x"))');
  });

  test('everything the builder writes parses back', () => {
    for (const [field, operator, value] of [
      ['http.host', 'eq', 'a"b'], ['ip.src', 'in', '10.0.0.0/8 192.0.2.1'], ['ip.src.country', 'in', 'cn'], ['http.request.uri.path', 'ends_with', '.php'],
      ['http.request.uri.path', 'matches', '^/a+$'], ['cf.client.bot', 'is_true', ''], ['ip.src', 'not_in_list', 'blocked'],
    ] as const) {
      const built = buildCondition({ field, operator, value });
      expect(built).not.toBeNull();
      expect(parseExpression(built!)).not.toBeNull();
    }
  });
});

describe('parsing', () => {
  test('a tree with precedence, both operator spellings and raw strings', () => {
    expect(parseExpression('http.host eq "a" or ip.src eq 1.1.1.1')).toEqual({
      kind: 'or',
      items: [
        { kind: 'cmp', left: { kind: 'field', name: 'http.host' }, op: 'eq', right: { kind: 'str', value: 'a' } },
        { kind: 'cmp', left: { kind: 'field', name: 'ip.src' }, op: 'eq', right: { kind: 'raw', value: '1.1.1.1' } },
      ],
    });
    expect(parseExpression('http.host == "x" && ip.src != 1.1.1.1')).toMatchObject({ kind: 'and' });
    expect(parseExpression('http.request.uri.path matches r#"^/a"b$"#')).toMatchObject({ right: { kind: 'str', value: '^/a"b$' } });
  });

  test('broken input is null, not an exception', () => {
    for (const text of ['', '   ', 'http.host eq "a" and (', 'http.host eq "unterminated', 'r#"open', ')']) {
      expect(parseExpression(text)).toBeNull();
    }
  });
});

describe('plain-language reading', () => {
  test('known fields read as words in both languages', () => {
    expect(explainExpression('http.host eq "shop.example"', 'zh')).toBe('主机名等于 “shop.example”');
    expect(explainExpression('http.host eq "shop.example"', 'en')).toBe('Hostname equals "shop.example"');
    expect(explainExpression('starts_with(http.request.uri.path, "/api/")', 'en')).toBe('URI path starts with "/api/"');
    expect(explainExpression('lower(http.host) eq "a"', 'zh')).toBe('主机名（小写）等于 “a”');
  });

  test('Latin text before a Chinese predicate gets a space', () => {
    expect(explainExpression('ip.src in {203.0.113.0/24 198.51.100.7}', 'zh')).toBe('客户端 IP 属于 {203.0.113.0/24、198.51.100.7}');
    expect(explainExpression('http.host == "x" && ip.src != 1.1.1.1', 'zh')).toBe('主机名等于 “x”，且客户端 IP 不等于 1.1.1.1');
  });

  test('unknown fields stay verbatim, and are not capitalised', () => {
    expect(explainExpression('cf.threat_score gt 10', 'zh')).toBe('cf.threat_score 大于 10');
    expect(explainExpression('cf.threat_score gt 10', 'en')).toBe('cf.threat_score is greater than 10');
  });

  test('negation and grouping', () => {
    expect(explainExpression('(http.request.uri.path contains "/admin" and not cf.client.bot) or http.request.method eq "POST"', 'en'))
      .toBe('(URI path contains "/admin" and the request is not from a known good bot) or request method equals "POST"');
    expect(explainExpression('not ip.src.country in {"CN"}', 'en')).toMatch(/^Country is not one of \{.*\(CN\)\}$/);
  });

  test('unparsable text has no reading', () => {
    expect(explainExpression('http.host eq "a" and (', 'en')).toBeNull();
  });

  test('actions and languages', () => {
    expect(explainAction('block', undefined, 'zh')).toBe('阻止请求');
    expect(explainAction('set_cache_settings', { cache: false }, 'en')).toBe('bypass the cache');
    expect(explainAction('set_cache_settings', {}, 'zh')).toBe('调整缓存设置');
    expect(explainAction('weird', undefined, 'en')).toBe('weird');
    expect(explainAction(undefined, undefined, 'en')).toBeNull();
    expect([langOf('zh-CN'), langOf('ZH'), langOf('en-US'), langOf(undefined)]).toEqual(['zh', 'zh', 'en', 'en']);
  });
});
