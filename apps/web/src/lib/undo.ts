/**
 * Undo instead of confirm.
 *
 * A routine delete does not ask "are you sure?". The item disappears at once, a toast offers Undo for a few
 * seconds, and only then is the request sent. Undo therefore never has to re-create anything: nothing was
 * deleted yet. Typed confirmation stays for the few actions that cannot be deferred (deleting a whole zone,
 * bucket, database …).
 *
 *   deleteWithUndo<{ records: DnsRecord[] }>({
 *     queryKey: dnsKey(zoneId),
 *     hide: (data) => ({ ...data, records: data.records.filter((r) => r.id !== record.id) }),
 *     commit: () => dnsApi.remove(zoneId, record.id),
 *     message: t('ux_deleted', { name: record.name }),
 *   });
 *
 * While a delete is pending, refetches of the same query keep the item hidden; leaving the page, signing out
 * or closing the tab sends pending requests immediately (`flushPendingUndo`). Ctrl/⌘+Z undoes the latest one.
 */
import { hashKey, type QueryKey } from '@tanstack/react-query';
import i18next from 'i18next';
import { ApiError, queryClient, transport } from './api';
import { notify, toasts } from './toast';

/** Grace period before a deferred action is sent. */
export const UNDO_WINDOW_MS = 6000;

type Operation = {
  id: number;
  hash: string | null;
  hide?: (data: never) => unknown;
  timer: number;
  toastId: string;
  run: () => Promise<void>;
  undo: () => void;
};

const operations: Operation[] = [];
/** Actions that were sent at once and can be taken back by running their inverse, until the toast expires. */
const inverses: Array<{ id: number; until: number; undo: () => void }> = [];
/** Last server data per query, before pending hides are applied. */
const raw = new Map<string, { key: QueryKey; data: unknown }>();
let applying = false;
let nextId = 1;
let listening = false;

function project(hash: string) {
  const entry = raw.get(hash);
  if (!entry || entry.data === undefined) return;
  let data: unknown = entry.data;
  for (const operation of operations) {
    if (operation.hash === hash && operation.hide) data = (operation.hide as (value: unknown) => unknown)(data);
  }
  applying = true;
  try { queryClient.setQueryData(entry.key, () => data as never); } finally { applying = false; }
}

function listen() {
  if (listening) return;
  listening = true;
  // Keep pending items hidden when their query refetches (window focus, invalidation, polling).
  queryClient.getQueryCache().subscribe((event) => {
    if (applying || event.type !== 'updated' || event.action.type !== 'success') return;
    const hash = event.query.queryHash;
    const entry = raw.get(hash);
    if (!entry) return;
    entry.data = event.query.state.data;
    project(hash);
  });
  window.addEventListener('pagehide', () => flushPendingUndo());
  window.addEventListener('keydown', (event) => {
    if (event.key.toLowerCase() !== 'z' || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
    // The most recent undoable action wins, whether it is still deferred or was sent and has an inverse.
    const now = Date.now();
    for (let index = inverses.length - 1; index >= 0; index--) if (inverses[index]!.until < now) inverses.splice(index, 1);
    const deferred = operations[operations.length - 1];
    const inverse = inverses[inverses.length - 1];
    const latest = inverse && (!deferred || inverse.id > deferred.id) ? inverse : deferred;
    if (!latest) return;
    event.preventDefault();
    latest.undo();
  });
}

function settle(operation: Operation) {
  const index = operations.indexOf(operation);
  if (index >= 0) operations.splice(index, 1);
  window.clearTimeout(operation.timer);
  toasts.close(operation.toastId);
  if (operation.hash && !operations.some((other) => other.hash === operation.hash)) raw.delete(operation.hash);
}

function errorDetail(error: unknown) {
  return error instanceof ApiError ? error.detail ?? error.code ?? String(error.status) : error instanceof Error ? error.message : undefined;
}

export type DeferredOptions = {
  /** Toast text, e.g. "Deleted www.example.com". */
  message: string;
  /** Sends the request once the undo window has passed. */
  commit: () => Promise<unknown>;
  /** Called when the user takes the action back (nothing was sent). */
  onUndo?: () => void;
  /** Called after the request succeeded. */
  onCommitted?: () => void;
  /** Called after the request failed, before the error toast. */
  onFailed?: (error: unknown) => void;
  /** Queries refreshed after the request settles. */
  invalidate?: QueryKey[];
  delay?: number;
};

type CacheOptions<TData> = DeferredOptions & {
  /** Query whose cached data lists the item. */
  queryKey: QueryKey;
  /** The cached data without the item. Must be idempotent: it is re-applied after each refetch. */
  hide: (data: TData) => TData;
};

function start(options: DeferredOptions, cache?: { queryKey: QueryKey; hide: (data: never) => unknown }) {
  listen();
  const hash = cache ? hashKey(cache.queryKey) : null;
  if (cache && hash && !raw.has(hash)) raw.set(hash, { key: cache.queryKey, data: queryClient.getQueryData(cache.queryKey) });

  const refresh = () => {
    for (const key of [...(cache ? [cache.queryKey] : []), ...(options.invalidate ?? [])]) void queryClient.invalidateQueries({ queryKey: key });
  };
  const operation: Operation = {
    id: nextId++,
    hash,
    hide: cache?.hide,
    timer: 0,
    toastId: '',
    run: async () => {
      // Bake the removal into the server copy, so the item does not flash back before the refetch lands.
      const entry = hash ? raw.get(hash) : undefined;
      if (entry && entry.data !== undefined && cache) entry.data = (cache.hide as (value: unknown) => unknown)(entry.data);
      settle(operation);
      try {
        await options.commit();
        options.onCommitted?.();
      } catch (error) {
        options.onFailed?.(error);
        notify.error(i18next.t('ux_undoCommitFailed', { message: options.message }), errorDetail(error));
      } finally {
        refresh();
      }
    },
    undo: () => {
      settle(operation);
      if (hash) {
        if (raw.has(hash)) project(hash);
        else if (cache) void queryClient.invalidateQueries({ queryKey: cache.queryKey });
      }
      options.onUndo?.();
      refresh();
      notify.info(i18next.t('ux_undone'));
    },
  };
  operations.push(operation);
  if (hash) project(hash);
  operation.toastId = toasts.add({
    title: options.message,
    timeout: 0,
    actions: [{ children: i18next.t('ux_undo'), size: 'sm', variant: 'secondary', onClick: () => operation.undo() }],
  } as Parameters<typeof toasts.add>[0]) as string;
  operation.timer = window.setTimeout(() => void operation.run(), options.delay ?? UNDO_WINDOW_MS);
}

/** Runs `commit` after the undo window unless the user takes it back. For actions without a cached list. */
export function deferWithUndo(options: DeferredOptions) {
  start(options);
}

/** Hides the item from its cached list now, deletes it after the undo window unless the user takes it back. */
export function deleteWithUndo<TData>(options: CacheOptions<TData>) {
  start(options, { queryKey: options.queryKey, hide: options.hide as (data: never) => unknown });
}

/**
 * The same mechanism for a change that is not a delete but should still be recallable before it takes effect
 * (pausing a zone): `hide` is then "the cached data with the change applied".
 */
export const changeWithUndo = deleteWithUndo;

/**
 * Sends every pending deferred action now. Called when the page is closed and before signing out, so a
 * delete the user already saw happen is never silently dropped.
 */
export function flushPendingUndo() {
  if (!operations.length) return Promise.resolve();
  transport.keepalive = true;
  try {
    return Promise.allSettled([...operations].map((operation) => operation.run())).then(() => undefined);
  } finally {
    transport.keepalive = false;
  }
}

/**
 * The cached data as the server last returned it, with items that pending deletes hide still in it. Writes that
 * send a whole list (CORS, lifecycle and lock rules, cron triggers) must start from this, not from what is on
 * screen, or saving another change during the undo window would delete the hidden item for good.
 */
export function serverData<TData>(queryKey: QueryKey): TData | undefined {
  const entry = raw.get(hashKey(queryKey));
  return (entry ? entry.data : queryClient.getQueryData(queryKey)) as TData | undefined;
}

/**
 * Sends the pending deletes of one query now. For editors that address items by position or rewrite the whole
 * list from what is on screen (moving a rule, the JSON editor): once the user moves on, the delete is settled
 * first, so positions on screen and on the server agree.
 */
export function commitPending(queryKey: QueryKey) {
  const hash = hashKey(queryKey);
  const due = operations.filter((operation) => operation.hash === hash);
  if (!due.length) return Promise.resolve();
  return Promise.allSettled(due.map((operation) => operation.run())).then(() => undefined);
}

/** Number of deferred actions still inside their undo window. */
export function pendingUndoCount() {
  return operations.length;
}

/**
 * For actions that are sent immediately and have a real inverse (pause ↔ resume, enable ↔ disable): a
 * success toast with an Undo button that runs the inverse. Ctrl/⌘+Z does the same while the toast is up.
 */
export function notifyWithUndo(message: string, undo: () => void) {
  listen();
  const entry = {
    id: nextId++,
    until: Date.now() + UNDO_WINDOW_MS,
    undo: () => {
      const index = inverses.indexOf(entry);
      if (index >= 0) inverses.splice(index, 1);
      toasts.close(toastId);
      undo();
    },
  };
  inverses.push(entry);
  const toastId = toasts.add({
    title: message,
    variant: 'success',
    timeout: UNDO_WINDOW_MS,
    actions: [{ children: i18next.t('ux_undo'), size: 'sm', variant: 'secondary', onClick: () => entry.undo() }],
  } as Parameters<typeof toasts.add>[0]) as string;
}
