/**
 * Live change events for open browser tabs (`GET /api/events`, server-sent events). An event says only *what kind*
 * of data changed (the inbox, the approval queue, bulk jobs); the page then asks the regular endpoints again with
 * its own permissions, so an event never carries data a subscriber could not read.
 *
 * Events are coalesced: a burst (a bulk job finishing items one by one) reaches each tab at most once per
 * `COALESCE_MS` per kind.
 */

export const LIVE_EVENTS = ['notifications', 'approvals', 'jobs'] as const;
export type LiveEvent = (typeof LIVE_EVENTS)[number];

/** `close`: the server is shutting down; the stream ends. */
type Listener = (event: LiveEvent | 'close') => void;

const COALESCE_MS = 400;
const subscribers = new Map<string, Set<Listener>>();
/** Recipients waiting for the next flush, per kind; `null`: everyone. */
const pending = new Map<LiveEvent, Set<string> | null>();
let timer: ReturnType<typeof setTimeout> | null = null;

/** Registers one open stream of a user; returns the function that removes it. */
export function subscribe(userId: string, listener: Listener): () => void {
  const set = subscribers.get(userId) ?? new Set<Listener>();
  set.add(listener);
  subscribers.set(userId, set);
  return () => {
    set.delete(listener);
    if (!set.size) subscribers.delete(userId);
  };
}

/** How many streams are open (for tests and diagnostics). */
export function liveSubscriberCount(): number {
  let count = 0;
  for (const set of subscribers.values()) count += set.size;
  return count;
}

function flush() {
  timer = null;
  const batch = [...pending];
  pending.clear();
  for (const [event, recipients] of batch) {
    for (const [userId, listeners] of subscribers) {
      if (recipients && !recipients.has(userId)) continue;
      for (const listener of listeners) {
        try {
          listener(event);
        } catch {
          // A stream that broke is removed by its own abort handler.
        }
      }
    }
  }
}

/** Tells the given users (everyone when omitted) that data of this kind changed. */
export function publish(event: LiveEvent, userIds?: Iterable<string>): void {
  const current = pending.get(event);
  if (current === null) {
    // Already going to everyone.
  } else if (!userIds) {
    pending.set(event, null);
  } else {
    const next = current ?? new Set<string>();
    for (const id of userIds) next.add(id);
    pending.set(event, next);
  }
  timer ??= setTimeout(flush, COALESCE_MS);
  (timer as { unref?: () => void }).unref?.();
}

/** Ends every open stream (shutdown), so stopping the server does not wait for browser tabs. */
export function closeAllStreams(): void {
  for (const listeners of subscribers.values()) {
    for (const listener of [...listeners]) listener('close');
  }
}
