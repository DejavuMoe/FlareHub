/** Whether the live event stream (`lib/live-events.ts`) is open. No imports, so the API client can use it. */
import { useSyncExternalStore } from 'react';

let connected = false;
const watchers = new Set<() => void>();

export function setLiveConnected(next: boolean) {
  if (connected === next) return;
  connected = next;
  for (const watch of watchers) watch();
}

/** True while the live stream is open: polling can stop. */
export const isLive = () => connected;

/** The connection state for components. */
export function useLive(): boolean {
  return useSyncExternalStore((watch) => {
    watchers.add(watch);
    return () => watchers.delete(watch);
  }, isLive, () => false);
}

/** A polling interval that pauses while the live stream is open. */
export const pollUnlessLive = (ms: number) => () => (connected ? false : ms);
