import { afterAll, describe, expect, test } from 'bun:test';
import { buildUrl, CF_API_BASE, cfFetch, cfFetchAll, setCloudflareFetch, type CfAuth } from '../cloudflare/client';

const auth: CfAuth = { authType: 'account_token', secret: 'query-test-secret-0123456789', accountId: 'acc' };
const query = (url: string) => new URL(url).search;

afterAll(() => setCloudflareFetch());

describe('buildUrl', () => {
  test('sets scalars and leaves out undefined and null', () => {
    const url = buildUrl('/zones', { name: 'example.com', page: 2, is_deleted: false, cursor: undefined, search: null });
    expect(url.startsWith(`${CF_API_BASE}/zones?`)).toBe(true);
    expect(query(url)).toBe('?name=example.com&page=2&is_deleted=false');
  });

  test('adds the leading slash to a bare path', () => {
    expect(buildUrl('zones')).toBe(`${CF_API_BASE}/zones`);
  });

  test('repeats the key once per array element, in order', () => {
    expect(query(buildUrl('/x', { id: ['a', 'b', 'c'] }))).toBe('?id=a&id=b&id=c');
    expect(query(buildUrl('/x', { ids: [3, 1], flag: [true, false] }))).toBe('?ids=3&ids=1&flag=true&flag=false');
  });

  test('an empty array leaves the key out', () => {
    expect(query(buildUrl('/x', { status: [], q: 'a' }))).toBe('?q=a');
  });

  test('encodes values and keys', () => {
    expect(query(buildUrl('/x', { 'name.exact': 'a b&c', tag: ['env:prod', 'x=y'] }))).toBe('?name.exact=a+b%26c&tag=env%3Aprod&tag=x%3Dy');
  });

  test('a query value replaces one already written into the path; an array replaces it entirely', () => {
    expect(query(buildUrl('/x?page=1&id=old', { page: 3 }))).toBe('?page=3&id=old');
    expect(query(buildUrl('/x?id=old', { id: ['a', 'b'] }))).toBe('?id=a&id=b');
    expect(query(buildUrl('/x?id=old', { id: undefined }))).toBe('?id=old');
  });

  test('still refuses to leave the Cloudflare API', () => {
    expect(() => buildUrl('/../../elsewhere')).toThrow();
  });
});

describe('cfFetch / cfFetchAll queries', () => {
  test('cfFetch sends repeated keys', async () => {
    const seen: string[] = [];
    setCloudflareFetch(async (url) => {
      seen.push(url);
      return Response.json({ success: true, errors: [], messages: [], result: [] });
    });
    await cfFetch(auth, '/accounts/acc/devices/registrations/unrevoke', { method: 'POST', query: { id: ['r1', 'r2'] } });
    expect(query(seen[0]!)).toBe('?id=r1&id=r2');
  });

  test('cfFetchAll keeps array parameters on every page and pages with its own page/per_page', async () => {
    const seen: string[] = [];
    setCloudflareFetch(async (url) => {
      seen.push(url);
      const page = Number(new URL(url).searchParams.get('page'));
      return Response.json({ success: true, errors: [], messages: [], result: [page], result_info: { page, total_pages: 2 } });
    });
    const items = await cfFetchAll<number>(auth, '/zones', { query: { type: ['full', 'partial'], page: 9, per_page: 1 }, perPage: 5 });
    expect(items).toEqual([1, 2]);
    expect(seen.map(query)).toEqual([
      '?type=full&type=partial&page=1&per_page=5',
      '?type=full&type=partial&page=2&per_page=5',
    ]);
  });
});
