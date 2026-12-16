import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback, useMemo, useRef, useState } from 'react';
import { formatSort, parseSort } from './table-sort';

type Value = string | number | undefined;

/**
 * Search parameters a plain list page keeps in its URL: the text filter, a state filter, the page and the order.
 * `validateSearch` of such a route returns this, so the values survive a reload and can be linked.
 */
export interface ListSearch {
  /** A section of the page (a tab), when it has more than one. */
  view?: string;
  q?: string;
  status?: string;
  page?: number;
  sort?: string;
}

export function parseListSearch(search: Record<string, unknown>): ListSearch {
  const page = Number(search.page);
  return {
    view: typeof search.view === 'string' && search.view ? search.view : undefined,
    q: typeof search.q === 'string' && search.q ? search.q : undefined,
    status: typeof search.status === 'string' && search.status ? search.status : undefined,
    page: Number.isInteger(page) && page > 1 ? page : undefined,
    sort: formatSort(parseSort(search.sort)),
  };
}

/** The value of one parameter, read with the type of its default. */
function read(raw: unknown, fallback: Value): Value {
  if (typeof fallback === 'number') {
    const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
    return Number.isFinite(value) ? value : fallback;
  }
  return typeof raw === 'string' && raw ? raw : typeof raw === 'number' ? String(raw) : fallback;
}

/** A patch may also clear parameters the hook does not read, such as the open item or the order. */
type Patch<T> = Partial<T> & Record<string, Value>;

/**
 * Page state kept in the current route's search, so filters, the page number and the open item survive a reload
 * and can be shared as a link. Values equal to their default (or empty) are left out of the URL. Updates replace
 * the history entry unless `push` is set. The route's `validateSearch` must let the keys through.
 *
 *   const [{ q, page }, update] = useSearchState({ q: '', page: 1 });
 *   update({ q: next, page: 1 });
 */
export function useSearchState<T extends Record<string, Value>>(defaults: T): [T, (patch: Patch<T>, options?: { push?: boolean }) => void] {
  const raw = useRouterState({ select: (state) => state.location.search as Record<string, unknown> });
  const navigate = useNavigate();
  // The defaults are a literal at the call site: keep the first ones so `update` stays stable.
  const initial = useRef(defaults).current;
  const values = useMemo(() => {
    const out: Record<string, Value> = {};
    for (const key of Object.keys(initial)) out[key] = read(raw[key], initial[key]);
    return out as T;
  }, [raw, initial]);
  const update = useCallback((patch: Patch<T>, options?: { push?: boolean }) => {
    void navigate({
      to: '.',
      search: ((previous: Record<string, unknown>) => {
        const next = { ...previous };
        for (const [key, value] of Object.entries(patch)) {
          next[key] = value === undefined || value === '' || value === (initial as Record<string, Value>)[key] ? undefined : value;
        }
        return next;
      }) as never,
      replace: !options?.push,
    });
  }, [navigate, initial]);
  return [values, update];
}

/**
 * A text filter bound to a search parameter (`q` by default). The field shows what was typed at once while the URL
 * follows; values written here are told apart from navigation (Back, a link), which replaces the text. `reset` is
 * merged into every write, such as `{ page: undefined }` to return to the first page.
 */
export function useSearchText(key = 'q', reset: Record<string, Value> = {}): [string, (value: string) => void] {
  const [state, update] = useSearchState<Record<string, Value>>({ [key]: '' });
  const url = String(state[key] ?? '');
  const [text, setText] = useState(url);
  const written = useRef<string[]>([]);
  const seen = useRef(url);
  if (url !== seen.current) {
    seen.current = url;
    const index = written.current.indexOf(url);
    if (index >= 0) written.current.splice(0, index + 1);
    else {
      written.current = [];
      if (url !== text) setText(url);
    }
  }
  const resetRef = useRef(reset);
  resetRef.current = reset;
  const change = useCallback((value: string) => {
    setText(value);
    written.current.push(value);
    update({ ...resetRef.current, [key]: value });
  }, [key, update]);
  return [text, change];
}
