/**
 * Commands a page contributes to the command palette while it is mounted, and the "recently opened" list
 * the palette and the zones page read. Pages describe what can be done here; the palette decides how to
 * rank and show it.
 */
import type { Icon } from '@phosphor-icons/react';
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { onStorageUserChange, readUserItem, writeUserItem } from './user-storage';

export type Command = {
  id: string;
  title: string;
  /** What the command acts on, shown as secondary text (a zone name, a product). */
  subtitle?: string;
  /** Extra words the palette matches. */
  keywords?: string;
  icon?: Icon;
  /** Single-key shortcut that triggers the same action on this page (see `hotkey`). */
  shortcut?: string;
  run: () => void;
};

const sources = new Map<symbol, Command[]>();
const listeners = new Set<() => void>();
let snapshot: Command[] = [];

function emit() {
  snapshot = [...sources.values()].flat();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Registers palette commands for as long as the calling component is mounted. */
export function useCommands(commands: Array<Command | false | null | undefined>) {
  const key = useRef(Symbol('commands')).current;
  const list = commands.filter((command): command is Command => Boolean(command));
  const latest = useRef(list);
  latest.current = list;
  const signature = list.map((command) => [command.id, command.title, command.subtitle ?? '', command.shortcut ?? ''].join('|')).join('\n');
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-register only when what the palette shows changes; run() reads the newest closure
  useEffect(() => {
    // `run` always calls the newest closure, so pages do not have to memoise their handlers.
    sources.set(key, latest.current.map((command, index) => ({ ...command, run: () => latest.current[index]?.run() })));
    emit();
    return () => { sources.delete(key); emit(); };
  }, [key, signature]);
}

/** Commands contributed by the pages currently on screen. */
export function usePageCommands() {
  return useSyncExternalStore(subscribe, () => snapshot);
}

/* ---- Recently opened zones ------------------------------------------------------------------------ */

export type RecentZone = { zoneId: string; name: string; at: number };

const RECENT_KEY = 'recentZones';
const RECENT_LIMIT = 6;
const recentListeners = new Set<() => void>();
let recentCache: RecentZone[] | null = null;
// Another user signed in: their list is a different one.
onStorageUserChange(() => {
  recentCache = null;
  for (const listener of recentListeners) listener();
});

function readRecent(): RecentZone[] {
  if (recentCache) return recentCache;
  try {
    const parsed: unknown = JSON.parse(readUserItem(RECENT_KEY) ?? '[]');
    recentCache = Array.isArray(parsed)
      ? parsed.filter((item): item is RecentZone => Boolean(item) && typeof item.zoneId === 'string' && typeof item.name === 'string').slice(0, RECENT_LIMIT)
      : [];
  } catch {
    recentCache = [];
  }
  return recentCache;
}

/** Remembers that a zone was opened; the newest entry comes first. */
export function trackRecentZone(zoneId: string, name: string) {
  const current = readRecent();
  if (current[0]?.zoneId === zoneId && current[0].name === name) return;
  recentCache = [{ zoneId, name, at: Date.now() }, ...current.filter((item) => item.zoneId !== zoneId)].slice(0, RECENT_LIMIT);
  writeUserItem(RECENT_KEY, JSON.stringify(recentCache));
  for (const listener of recentListeners) listener();
}

export function useRecentZones() {
  return useSyncExternalStore((listener) => {
    recentListeners.add(listener);
    return () => { recentListeners.delete(listener); };
  }, readRecent);
}
