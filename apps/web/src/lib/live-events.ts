/**
 * Live change events from the server (`GET /api/events`, server-sent events). Each event names the data that
 * changed; the matching queries are refetched with the person's own permissions. While the stream is open the
 * inbox, the approval queue and running jobs stop polling; when it drops they poll again until it is back, and
 * every live query is refetched on reconnect so nothing that changed in between is missed.
 */
import { useEffect } from 'react';
import { queryClient } from './api';
import { setLiveConnected } from './live-state';

const KEYS = {
  notifications: ['notifications'],
  approvals: ['approvals'],
  jobs: ['bulk-jobs'],
} as const;
type LiveEvent = keyof typeof KEYS;

/** Opens the stream for the signed-in session; mounted once by the app shell. */
export function useLiveEvents(): void {
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const source = new EventSource('/api/events', { withCredentials: true });
    let opened = false;
    const refetch = (event: LiveEvent) => void queryClient.invalidateQueries({ queryKey: KEYS[event] });
    source.addEventListener('ready', () => {
      // A reconnect: whatever changed while the stream was down is fetched now.
      if (opened) (Object.keys(KEYS) as LiveEvent[]).forEach(refetch);
      opened = true;
      setLiveConnected(true);
    });
    for (const event of Object.keys(KEYS) as LiveEvent[]) source.addEventListener(event, () => refetch(event));
    // The browser reconnects by itself (the server asks for 5 s); until then queries poll.
    source.onerror = () => setLiveConnected(false);
    return () => {
      source.close();
      setLiveConnected(false);
    };
  }, []);
}
