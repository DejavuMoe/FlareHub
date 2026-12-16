import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  CidrText, CreateMcpTokenSchema, DnsRecordSchema, FORMAT_HINTS, FORMATS, fieldIssues, pattern, type FieldIssue,
} from '@flarehub/shared';
import { enForm } from '../i18n/en/form';
import { zhCNForm } from '../i18n/zh-CN/form';
import type { TFunction } from 'i18next';
import { ApiError } from './api';
import { allShownAtFields, issueText, serverIssues, underField } from './form-check';

/** Stands in for i18next: the key, plus the options that matter, so the test reads which message was picked. */
const known = new Set(['fv_required', 'fv_minChars', 'fv_minItems', 'fv_atMost', 'fv_format', 'fv_choice', 'fv_invalid',
  'fv_integer', 'fv_fmt_resourceId', 'fv_ipv4', 'fv_unknownKeys']);
const t = ((key: string, options?: Record<string, unknown>) => {
  if (!known.has(key)) return options && 'defaultValue' in options ? options.defaultValue : key;
  const count = options?.count ?? options?.value;
  return count === undefined ? key : `${key}:${String(count)}`;
}) as unknown as TFunction;

const issue = (fields: Partial<FieldIssue>): FieldIssue => ({ path: 'name', code: 'custom', message: 'm', ...fields });

describe('issueText', () => {
  test('picks a message from the zod code and its limits', () => {
    expect(issueText(t, issue({ code: 'too_small', origin: 'string', minimum: 1 }))).toBe('fv_required');
    expect(issueText(t, issue({ code: 'too_small', origin: 'string', minimum: 10 }))).toBe('fv_minChars:10');
    expect(issueText(t, issue({ code: 'too_small', origin: 'array', minimum: 1 }))).toBe('fv_minItems:1');
    expect(issueText(t, issue({ code: 'too_big', origin: 'number', maximum: 86400 }))).toBe('fv_atMost:86400');
    expect(issueText(t, issue({ code: 'invalid_type', expected: 'int' }))).toBe('fv_integer');
    expect(issueText(t, issue({ code: 'invalid_value', values: ['a'] }))).toBe('fv_choice');
    expect(issueText(t, issue({ code: 'unrecognized_keys', keys: ['x'] }))).toBe('fv_unknownKeys');
  });

  test('a named format has its own message; an unknown one falls back to a general one', () => {
    expect(issueText(t, issue({ code: 'invalid_format', format: 'resourceId' }))).toBe('fv_fmt_resourceId');
    expect(issueText(t, issue({ code: 'invalid_format', format: 'regex' }))).toBe('fv_format');
  });

  test('a custom key wins; an unknown key falls back to the code', () => {
    expect(issueText(t, issue({ params: { key: 'ipv4' } }))).toBe('fv_ipv4');
    expect(issueText(t, issue({ params: { key: 'noSuchKey' } }))).toBe('fv_invalid');
  });

  test('works on what the shared schemas report', () => {
    const token = CreateMcpTokenSchema.safeParse({ name: '', scopes: [{ scopeType: 'zone', scopeId: 'not ok' }] });
    expect(fieldIssues(token.error!.issues).map((item) => [item.path, issueText(t, item)])).toEqual([
      ['name', 'fv_required'],
      ['scopes.0.scopeId', 'fv_fmt_resourceId'],
    ]);
    const record = DnsRecordSchema.safeParse({ type: 'a', name: 'www', content: '2001:db8::1' });
    expect(fieldIssues(record.error!.issues).map((item) => issueText(t, item))).toEqual(['fv_ipv4']);
  });
});

describe('named formats', () => {
  test('each has a message in both languages', () => {
    const missing = Object.keys(FORMAT_HINTS).map((name) => 'fv_fmt_' + name)
      .filter((key) => !(key in enForm) || !(key in zhCNForm));
    expect(missing).toEqual([]);
    expect(Object.keys(FORMATS).every((name) => name in FORMAT_HINTS)).toBe(true);
  });

  test('host names', () => {
    const check = (name: 'hostname' | 'wildcardHostname', values: string[]) => values.filter((value) => !FORMATS[name].test(value));
    expect(check('hostname', ['app.example.com', 'ns1.example.co.uk', 'files.xn--p1ai', 'a.b'])).toEqual([]);
    expect(check('hostname', ['example', '-a.example.com', 'a-.example.com', 'a_b.example.com', '*.example.com', 'example.123', 'App.example.com'])
      .length).toBe(7);
    expect(check('wildcardHostname', ['example.com', '*.example.com', '_acme.example.com', 'shop.xn--p1ai'])).toEqual([]);
    expect(check('wildcardHostname', ['*', '*.com.', 'a.*.example.com', 'example', 'example.c'])
      .length).toBe(5);
  });

  test('a pattern check and the CIDR check report their format by name', () => {
    const worker = z.string().max(63).regex(...pattern('workerName')).safeParse('-bad');
    expect(fieldIssues(worker.error!.issues).map((item) => item.format)).toEqual(['workerName']);
    const network = CidrText.safeParse('1:2:3/64');
    expect(fieldIssues(network.error!.issues).map((item) => [item.code, item.format])).toEqual([['invalid_format', 'cidr']]);
  });
});

describe('server issues', () => {
  const invalid = new ApiError(400, undefined, 'Invalid request', {
    issues: [issue({ path: 'bindings.0.scopeId' }), issue({ path: '' }), 'not an issue'],
  });

  test('come only from a 400 with issues, and only well-formed ones', () => {
    expect(serverIssues(invalid).map((item) => item.path)).toEqual(['bindings.0.scopeId', '']);
    expect(serverIssues(new ApiError(422, undefined, undefined, { issues: [issue({})] }))).toEqual([]);
    expect(serverIssues(new Error('x'))).toEqual([]);
  });

  test('a problem belongs to its field and anything inside it', () => {
    expect(underField('bindings.0.scopeId', 'bindings')).toBe(true);
    expect(underField('bindings.0.scopeId', 'bindings.0.scopeId')).toBe(true);
    expect(underField('bindingsX', 'bindings')).toBe(false);
  });

  test('the banner is left out only when every problem is at a field', () => {
    expect(allShownAtFields(invalid, (path) => underField(path, 'bindings'))).toBe(false);
    const fieldsOnly = new ApiError(400, undefined, undefined, { issues: [issue({ path: 'name' })] });
    expect(allShownAtFields(fieldsOnly, (path) => path === 'name')).toBe(true);
    expect(allShownAtFields(new ApiError(500), () => true)).toBe(false);
  });
});
