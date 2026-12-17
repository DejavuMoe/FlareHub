/**
 * Instant Logs of a zone: reads `GET /api/zones/:zoneId/logpush/instant-logs/stream` (text/event-stream) with fetch, so
 * an error answer (403, 429, a plan refusal) keeps its message, which EventSource would hide. FlareHub holds the
 * Cloudflare WebSocket; leaving the view hangs up, which ends the session.
 */
import type { InstantLogEvent } from '@flarehub/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from './api';
import { instantLogsUrl } from './api-logpush';

export type { InstantLogEvent };

export type InstantLogsState =
  | { status: 'idle' }
  | { status: 'connecting' }
  | { status: 'live'; since: number }
  | { status: 'ended'; reason: string }
  | { status: 'error'; error: unknown };

/** Requests kept on screen; older ones fall off. */
export const INSTANT_LOGS_KEEP = 500;

export interface InstantLogEntry extends InstantLogEvent {
  seq: number;
}

export interface InstantLogsOptions {
  sample: number;
  host: string;
  path: string;
  /** 0 (everything), 4 (4xx and 5xx) or 5 (5xx). */
  minStatus: 0 | 4 | 5;
}

export function useInstantLogs(zoneId: string) {
  const [state, setState] = useState<InstantLogsState>({ status: 'idle' });
  const [entries, setEntries] = useState<InstantLogEntry[]>([]);
  const [dropped, setDropped] = useState(0);
  const abort = useRef<AbortController | null>(null);
  const seq = useRef(0);

  const stop = useCallback(() => {
    abort.current?.abort();
    abort.current = null;
  }, []);

  const start = useCallback(async (options: InstantLogsOptions) => {
    stop();
    const controller = new AbortController();
    abort.current = controller;
    setState({ status: 'connecting' });
    setDropped(0);
    let ended = 'stopped';
    const query = new URLSearchParams({ sample: String(options.sample) });
    if (options.host.trim()) query.set('host', options.host.trim());
    if (options.path.trim()) query.set('path', options.path.trim());
    if (options.minStatus) query.set('minStatus', String(options.minStatus));
    try {
      const response = await fetch(instantLogsUrl(zoneId, query), {
        signal: controller.signal, credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'text/event-stream' },
      });
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => null) as { error?: string; code?: string } | null;
        throw new ApiError(response.status, body?.code, body?.error);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let cut = buffer.indexOf('\n\n');
        const batch: InstantLogEntry[] = [];
        while (cut >= 0) {
          const frame = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          cut = buffer.indexOf('\n\n');
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          if (!event || !data) continue;
          const payload = JSON.parse(data);
          if (event === 'ready') setState({ status: 'live', since: Date.now() });
          else if (event === 'log') batch.push({ ...(payload as InstantLogEvent), seq: ++seq.current });
          else if (event === 'dropped') setDropped((n) => n + (payload.count as number));
          else if (event === 'end') ended = String(payload.reason ?? 'stopped');
        }
        if (batch.length) setEntries((current) => [...batch.reverse(), ...current].slice(0, INSTANT_LOGS_KEEP));
      }
      setState({ status: 'ended', reason: ended });
    } catch (error) {
      if (controller.signal.aborted) setState({ status: 'ended', reason: 'stopped' });
      else setState({ status: 'error', error });
    } finally {
      if (abort.current === controller) abort.current = null;
    }
  }, [zoneId, stop]);

  useEffect(() => stop, [stop]);

  return { state, entries, dropped, start, stop, clear: () => { setEntries([]); setDropped(0); } };
}
