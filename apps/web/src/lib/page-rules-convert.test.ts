import { convertPageRule, pageRuleExpression, type PageRuleLike } from '@flarehub/shared';
import { describe, expect, test } from 'bun:test';
import { parseExpression } from './wirefilter';

// The Page Rule → modern rules converter (@flarehub/shared), checked here so every expression it writes is also one
// the rule editor can read.

const convert = (pattern: string, actions: PageRuleLike['actions']) => convertPageRule({ pattern, actions }, 'From a Page Rule');

describe('page rule patterns', () => {
  test.each([
    ['*example.com/*', '(http.host wildcard "*example.com")'],
    ['example.com/images/*', '(http.host wildcard "example.com" and http.request.uri.path wildcard "/images/*")'],
    ['Example.com', '(http.host wildcard "example.com" and http.request.uri.path wildcard "/")'],
    ['https://example.com/*', '(http.host wildcard "example.com" and ssl)'],
    ['http://*', '(not ssl)'],
    ['*://shop.example.com/*.jpg', '(http.host wildcard "shop.example.com" and http.request.uri.path wildcard "/*.jpg")'],
    ['example.com/search?q=*', '(http.request.full_uri wildcard "http*://example.com/search?q=*")'],
    ['example.com/say-"hi"', '(http.host wildcard "example.com" and http.request.uri.path wildcard "/say-\\"hi\\"")'],
  ])('%s', (pattern, expression) => {
    expect(pageRuleExpression(pattern)).toBe(expression);
    expect(parseExpression(expression)).not.toBeNull();
  });
});

describe('page rule conversion', () => {
  test('a forwarding URL becomes a redirect matching both schemes, its $n moved past the scheme wildcard', () => {
    const out = convert('www.example.com/*', [{ id: 'forwarding_url', value: { url: 'https://example.com/$1', status_code: 301 } }]);
    expect(out.rules).toEqual([{
      phase: 'http_request_dynamic_redirect',
      from: ['forwarding_url'],
      rule: {
        description: 'From a Page Rule', enabled: true, action: 'redirect',
        expression: '(http.request.full_uri wildcard "http*://www.example.com/*")',
        action_parameters: { from_value: {
          target_url: { expression: 'wildcard_replace(http.request.full_uri, "http*://www.example.com/*", "https://example.com/${2}")' },
          status_code: 301, preserve_query_string: true,
        } },
      },
    }]);
    expect(out.notes).toEqual([]);
    const fixed = convert('https://example.com/old', [{ id: 'forwarding_url', value: { url: 'https://example.com/new', status_code: 302 } }]);
    expect(fixed.rules[0]!.rule.action_parameters).toEqual({ from_value: { target_url: { value: 'https://example.com/new' }, status_code: 302, preserve_query_string: true } });
    expect(fixed.notes).toEqual(['redirect_query']);
  });

  test('Always Use HTTPS redirects plain HTTP requests of the pattern', () => {
    const out = convert('http://*example.com/*', [{ id: 'always_use_https' }]);
    expect(out.rules[0]!.rule.expression).toBe('(http.host wildcard "*example.com" and not ssl)');
    expect(out.rules[0]!.rule.action_parameters).toEqual({
      from_value: { target_url: { expression: 'concat("https://", http.host, http.request.uri.path)' }, status_code: 301, preserve_query_string: true },
    });
  });

  test('cache settings become one cache rule; cookies get rules of their own', () => {
    const out = convert('*example.com/static/*', [
      { id: 'cache_level', value: 'cache_everything' },
      { id: 'edge_cache_ttl', value: 2_592_000 },
      { id: 'browser_cache_ttl', value: 86_400 },
      { id: 'cache_deception_armor', value: 'on' },
      { id: 'sort_query_string_for_cache', value: 'on' },
      { id: 'origin_error_page_pass_thru', value: 'off' },
      { id: 'bypass_cache_on_cookie', value: 'session_.*' },
    ]);
    expect(out.rules.map((r) => [r.phase, r.from, r.rule.expression, r.rule.action_parameters])).toEqual([
      ['http_request_cache_settings', ['bypass_cache_on_cookie'],
        '(http.host wildcard "*example.com" and http.request.uri.path wildcard "/static/*" and http.cookie matches "session_.*")', { cache: false }],
      ['http_request_cache_settings', ['cache_level', 'edge_cache_ttl', 'browser_cache_ttl', 'cache_deception_armor', 'sort_query_string_for_cache', 'origin_error_page_pass_thru'],
        '(http.host wildcard "*example.com" and http.request.uri.path wildcard "/static/*")', {
          cache: true,
          browser_ttl: { mode: 'override_origin', default: 86_400 },
          origin_error_page_passthru: false,
          edge_ttl: { mode: 'override_origin', default: 2_592_000 },
          cache_key: { cache_deception_armor: true, ignore_query_strings_order: true },
        }],
    ]);
    expect(out.notes).toEqual([]);
  });

  test('a TTL without Cache Everything still makes the rule eligible for cache, and says so; status TTLs map their keys', () => {
    const out = convert('example.com/assets/*', [{ id: 'cache_ttl_by_status', value: { '200-299': 604_800, '404': 'no-cache', '500': 'no-store' } }]);
    expect(out.rules[0]!.rule.action_parameters).toEqual({
      cache: true,
      edge_ttl: { mode: 'respect_origin', status_code_ttl: [
        { status_code_range: { from: 200, to: 299 }, value: 604_800 }, { status_code: 404, value: 0 }, { status_code: 500, value: -1 },
      ] },
    });
    expect(out.notes).toEqual(['cache_eligible']);
  });

  test('zone settings become a configuration rule, overrides an origin rule, header settings Managed Transforms', () => {
    const out = convert('example.com/account/*', [
      { id: 'cache_level', value: 'bypass' },
      { id: 'security_level', value: 'high' },
      { id: 'browser_check', value: 'on' },
      { id: 'rocket_loader', value: 'off' },
      { id: 'ssl', value: 'strict' },
      { id: 'host_header_override', value: 'origin.example.net' },
      { id: 'resolve_override', value: 'backend.example.net' },
      { id: 'ip_geolocation', value: 'on' },
      { id: 'true_client_ip_header', value: 'off' },
      { id: 'disable_security' },
    ]);
    expect(out.rules.map((r) => [r.phase, r.rule.action, r.rule.action_parameters])).toEqual([
      ['http_request_cache_settings', 'set_cache_settings', { cache: false }],
      ['http_config_settings', 'set_config', { security_level: 'high', bic: true, rocket_loader: false, ssl: 'strict', email_obfuscation: false, hotlink_protection: false }],
      ['http_request_origin', 'route', { host_header: 'origin.example.net', origin: { host: 'backend.example.net' } }],
    ]);
    expect(out.transforms).toEqual([{ id: 'add_visitor_location_headers', from: 'ip_geolocation' }]);
    expect(out.notes).toEqual(['disable_security_waf']);
  });

  test('retired, manual and unknown settings are listed with why', () => {
    const out = convert('example.com/*', [
      { id: 'waf', value: 'off' },
      { id: 'cache_level', value: 'simplified' },
      { id: 'cache_key_fields', value: {} },
      { id: 'polish', value: 'webp' },
      { id: 'teleport', value: 'on' },
    ]);
    expect(out.rules).toEqual([]);
    expect(out.unconverted).toEqual([
      { id: 'waf', reason: 'deprecated' },
      { id: 'cache_level', reason: 'manual' },
      { id: 'cache_key_fields', reason: 'manual' },
      { id: 'polish', reason: 'manual' },
      { id: 'teleport', reason: 'unknown' },
    ]);
  });

  test('every expression a conversion writes parses', () => {
    const out = convert('https://*.example.com/shop/*', [
      { id: 'forwarding_url', value: { url: 'https://shop.example.com/$2', status_code: 301 } },
      { id: 'cache_on_cookie', value: 'cart=.*' },
      { id: 'security_level', value: 'under_attack' },
    ]);
    for (const { rule } of out.rules) expect(parseExpression(rule.expression)).not.toBeNull();
  });
});
