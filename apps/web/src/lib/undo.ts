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
 * While a delete is pending it is a layer of the cache overlay (`cache-overlay.ts`), so refetches of the same
 * query keep the item hidden; leaving the page, signing out or closing the tab sends pending requests
 * immediately (`flushPendingUndo`). Ctrl/⌘+Z undoes the latest one.
 */
import { hashKey, type QueryKey } from '@tanstack/react-query';
import i18next from 'i18next';
import { ApiError, cacheOverlay, queryClient, transport } from './api';
import type { Layer } from './cache-overlay';
import { notify, toasts } from './toast';

/** Grace period before a deferred action is sent. */
export const UNDO_WINDOW_MS = 6000;

type Operation = {
  id: number;
  hash: string | null;
  layer?: Layer;
  timer: number;
  toastId: string;
  run: () => Promise<void>;
  undo: () => void;
  /** Too large to send as a keepalive request when the page closes (see `DeferredOptions.large`). */
  large: boolean;
};

const operations: Operation[] = [];
/** Actions that were sent at once and can be taken back by running their inverse, until the toast expires. */
const inverses: Array<{ id: number; until: number; undo: () => void }> = [];
let nextId = 1;
let listening = false;

function listen() {
  if (listening) return;
  listening = true;
  window.addEventListener('pagehide', () => flushPendingUndo());
  // Browsers cap keepalive requests at 64 KB in total, so a large pending action could be lost when the tab closes:
  // ask first, and the user can stay until it is sent.
  window.addEventListener('beforeunload', (event) => {
    if (!operations.some((operation) => operation.large)) return;
    event.preventDefault();
    event.returnValue = '';
  });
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
  /**
   * The request body is too large for a keepalive request (browsers allow 64 KB in total), e.g. a bulk delete of
   * thousands of keys. While it is pending, closing the tab asks first instead of risking the request being dropped.
   */
  large?: boolean;
};

type CacheOptions<TData> = DeferredOptions & {
  /** Query whose cached data lists the item. */
  queryKey: QueryKey;
  /** The cached data without the item. Must be idempotent: it is re-applied after each refetch. */
  hide: (data: TData) => TData;
};

function start<TData>(options: DeferredOptions, cache?: { queryKey: QueryKey; hide: (data: TData) => TData }) {
  listen();
  const hash = cache ? hashKey(cache.queryKey) : null;

  const refresh = () => {
    for (const key of [...(cache ? [cache.queryKey] : []), ...(options.invalidate ?? [])]) void queryClient.invalidateQueries({ queryKey: key });
  };
  const operation: Operation = {
    id: nextId++,
    hash,
    timer: 0,
    toastId: '',
    large: Boolean(options.large),
    run: async () => {
      // Bake the removal into the server copy, so the item does not flash back before the refetch lands.
      operation.layer?.commit();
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
      operation.layer?.drop();
      options.onUndo?.();
      refresh();
      notify.info(i18next.t('ux_undone'));
    },
  };
  operations.push(operation);
  if (cache) operation.layer = cacheOverlay.layer(cache.queryKey, cache.hide);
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
  start(options, { queryKey: options.queryKey, hide: options.hide });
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
  try {
    // `run` starts its request synchronously, so the flag applies to that request only. A large one is sent without
    // keepalive (which would refuse it outright): it still completes on sign-out, and closing the tab asked first.
    return Promise.allSettled([...operations].map((operation) => {
      transport.keepalive = !operation.large;
      return operation.run();
    })).then(() => undefined);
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
  return cacheOverlay.server<TData>(queryKey);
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
