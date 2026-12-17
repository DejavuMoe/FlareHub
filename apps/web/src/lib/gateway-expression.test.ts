import { describe, expect, test } from 'bun:test';
import { blankCondition, buildGatewayCondition, buildGatewayExpression, conditionProblem, parseGatewayExpression, selectorDef } from './gateway-expression';

const LIST = '5e6a3d2c-69e0-4a4b-8d3a-1c8f8e2f1a2b';

describe('building Gateway expressions', () => {
  test('array fields are matched with any(), scalars directly; values are quoted by kind', () => {
    expect(buildGatewayCondition('dns', { selector: 'domain', operator: 'is', values: ['example.com'] })).toBe('any(dns.domains[*] == "example.com")');
    expect(buildGatewayCondition('dns', { selector: 'host', operator: 'in', values: ['a.example', 'say "hi"'] })).toBe('dns.fqdn in {"a.example" "say \\"hi\\""}');
    expect(buildGatewayCondition('dns', { selector: 'contentCategory', operator: 'notIn', values: ['99', '145'] }))
      .toBe('not(any(dns.content_category[*] in {99 145}))');
    expect(buildGatewayCondition('l4', { selector: 'dstIp', operator: 'in', values: ['10.0.0.0/8', '2001:db8::1'] })).toBe('net.dst.ip in {10.0.0.0/8 2001:db8::1}');
    expect(buildGatewayCondition('l4', { selector: 'dstPort', operator: 'is', values: ['22'] })).toBe('net.dst.port == 22');
    expect(buildGatewayCondition('http', { selector: 'url', operator: 'notInList', values: [LIST] })).toBe(`not(http.request.uri in $${LIST})`);
    expect(buildGatewayCondition('http', { selector: 'host', operator: 'matches', values: ['.*\\.example$'] })).toBe('http.request.host matches ".*\\\\.example$"');
  });

  test('incomplete or invalid conditions write nothing', () => {
    const port = selectorDef('l4', 'dstPort')!;
    expect(conditionProblem(port, { selector: 'dstPort', operator: 'is', values: [] })).toBe('empty');
    expect(conditionProblem(port, { selector: 'dstPort', operator: 'is', values: ['70000'] })).toBe('port');
    expect(conditionProblem(port, { selector: 'dstPort', operator: 'is', values: ['22', '23'] })).toBe('one');
    expect(conditionProblem(selectorDef('l4', 'dstIp')!, { selector: 'dstIp', operator: 'is', values: ['10.0.0.300'] })).toBe('ip');
    expect(conditionProblem(selectorDef('dns', 'host')!, { selector: 'host', operator: 'inList', values: ['office'] })).toBe('list');
    // An operator the selector does not have.
    expect(buildGatewayCondition('dns', { selector: 'contentCategory', operator: 'is', values: ['99'] })).toBeNull();
    expect(buildGatewayExpression('dns', [{ selector: 'domain', operator: 'is', values: ['a.example'] }, blankCondition('dns')], 'and')).toBeNull();
    expect(buildGatewayExpression('dns', [], 'and')).toBe('');
  });
});

describe('reading Gateway expressions', () => {
  const roundTrip = (filter: 'dns' | 'l4' | 'http', expression: string) => {
    const parsed = parseGatewayExpression(filter, expression);
    return parsed && buildGatewayExpression(filter, parsed.conditions, parsed.combiner);
  };

  test('what the builder writes, it reads back', () => {
    for (const [filter, expression] of [
      ['dns', 'any(dns.domains[*] == "example.com") and not(any(dns.content_category[*] in {99 145}))'],
      ['dns', `any(dns.domains[*] in $${LIST}) or dns.fqdn matches ".*\\\\.test$"`],
      ['l4', `net.dst.ip in $${LIST} and net.dst.port == 22`],
      ['l4', 'net.dst.port in {3389} and net.protocol == "tcp"'],
      ['http', 'any(app.ids[*] in {505 506 507}) and http.request.method == "POST"'],
      ['http', 'not(http.request.method in {"GET" "HEAD"})'],
    ] as const) expect(roundTrip(filter, expression)).toBe(expression);
  });

  test('Cloudflare spellings: brackets, not without brackets, eq / ne, &&', () => {
    expect(parseGatewayExpression('dns', '(any(dns.security_category[*] in {68 80}))')).toEqual({
      conditions: [{ selector: 'securityCategory', operator: 'in', values: ['68', '80'] }], combiner: 'and',
    });
    expect(parseGatewayExpression('http', 'not http.request.host == "a.example" && http.request.uri ne "https://b.example/"')?.conditions).toEqual([
      { selector: 'host', operator: 'isNot', values: ['a.example'] }, { selector: 'url', operator: 'isNot', values: ['https://b.example/'] },
    ]);
    expect(parseGatewayExpression('dns', '')).toEqual({ conditions: [], combiner: 'and' });
  });

  test('anything the builder cannot show exactly is left to the raw editor', () => {
    for (const [filter, expression] of [
      ['dns', 'any(dns.domains[*] == "a.example") and dns.fqdn == "b.example" or dns.fqdn == "c.example"'],
      ['http', 'any(http.request.uri.security_category[*] in {169})'],
      ['http', 'http.request.host == "a.example" and (http.request.method == "GET" or http.request.method == "HEAD")'],
      ['l4', 'net.dst.port == "22"'],
      ['l4', 'net.dst.ip == "10.0.0.1"'],
      ['dns', 'dns.fqdn == example.com'],
      ['dns', 'any(dns.domains[*] == "a.example"'],
      ['dns', 'dns.fqdn in $office_networks'],
      ['http', 'any(dns.domains[*] == "a.example")'],
    ] as const) expect(parseGatewayExpression(filter, expression)).toBeNull();
  });
});
