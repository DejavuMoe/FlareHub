import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback, useMemo } from 'react';

export interface SortState {
  key: string;
  dir: 'asc' | 'desc';
}

type SortValue = string | number | boolean | null | undefined;
export type SortAccessors<T> = Record<string, (row: T) => SortValue>;

/** `name` sorts ascending, `-name` descending. Anything else means "the list's own order". */
export function parseSort(value: unknown): SortState | undefined {
  if (typeof value !== 'string' || !/^-?[A-Za-z][\w-]*$/.test(value)) return undefined;
  return value.startsWith('-') ? { key: value.slice(1), dir: 'desc' } : { key: value, dir: 'asc' };
}

export const formatSort = (sort: SortState | undefined) => (sort ? (sort.dir === 'desc' ? '-' : '') + sort.key : undefined);

/** A column header cycles: ascending, descending, back to the list's own order. */
export function nextSort(current: SortState | undefined, key: string): SortState | undefined {
  if (current?.key !== key) return { key, dir: 'asc' };
  return current.dir === 'asc' ? { key, dir: 'desc' } : undefined;
}

/**
 * Sorted copy of `rows`. Empty values go last in both directions, text compares the way the reader's language
 * expects (numbers inside names in numeric order), and equal rows keep their original order.
 */
export function sortRows<T>(rows: T[], sort: SortState | undefined, accessors: SortAccessors<T>, locale?: string): T[] {
  const read = sort && accessors[sort.key];
  if (!sort || !read) return rows;
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const sign = sort.dir === 'desc' ? -1 : 1;
  const empty = (value: SortValue) => value === null || value === undefined || value === '';
  return rows
    .map((row, index) => ({ row, index, value: read(row) }))
    .sort((a, b) => {
      if (empty(a.value) || empty(b.value)) return empty(a.value) === empty(b.value) ? a.index - b.index : empty(a.value) ? 1 : -1;
      const order = typeof a.value === 'string' || typeof b.value === 'string'
        ? collator.compare(String(a.value), String(b.value))
        : Number(a.value) - Number(b.value);
      return order ? order * sign : a.index - b.index;
    })
    .map((entry) => entry.row);
}

/**
 * Sort order kept in the URL (`?sort=name`, `?sort=-name`), so a sorted list can be linked and survives reload.
 * The route's `validateSearch` must let `sort` through.
 */
export function useUrlSort(): [SortState | undefined, (key: string) => void] {
  const raw = useRouterState({ select: (state) => (state.location.search as Record<string, unknown>).sort });
  const navigate = useNavigate();
  const sort = useMemo(() => parseSort(raw), [raw]);
  const toggle = useCallback((key: string) => {
    void navigate({
      to: '.',
      search: ((previous: Record<string, unknown>) => ({ ...previous, sort: formatSort(nextSort(parseSort(previous.sort), key)) })) as never,
      replace: true,
    });
  }, [navigate]);
  return [sort, toggle];
}
