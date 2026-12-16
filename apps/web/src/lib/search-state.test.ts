import { describe, expect, test } from 'bun:test';
import { parseListSearch } from './search-state';

describe('list search parameters', () => {
  test('keep what a list page can use and drop the rest', () => {
    expect(parseListSearch({ view: 'roles', q: 'dns', status: 'error', page: 3, sort: '-created', other: 'x' }))
      .toEqual({ view: 'roles', q: 'dns', status: 'error', page: 3, sort: '-created' });
    expect(parseListSearch({ page: '2' }).page).toBe(2);
  });

  test('leave defaults and bad values out of the URL', () => {
    expect(parseListSearch({ view: '', q: '', status: '', page: 1, sort: 'bad sort!' }))
      .toEqual({ view: undefined, q: undefined, status: undefined, page: undefined, sort: undefined });
    expect(parseListSearch({ page: 0 }).page).toBeUndefined();
    expect(parseListSearch({ page: 2.5 }).page).toBeUndefined();
    expect(parseListSearch({ page: 'abc' }).page).toBeUndefined();
  });
});
