/**
 * Live logs of a Worker: reads `GET /api/accounts/:accountId/workers/:name/tail` (text/event-stream) with fetch, so an
 * error answer (403, 404, 429) keeps its message, which EventSource would hide.
 */
import type { TailEvent } from '@flarehub/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, endpoint } from './api';

export type { TailEvent };

export type TailState =
  | { status: 'idle' }
  | { status: 'connecting' }
  | { status: 'live'; since: number }
  | { status: 'ended'; reason: string }
  | { status: 'error'; error: unknown };

/** Entries kept on screen; older ones fall off. */
export const TAIL_KEEP = 500;

export interface TailEntry extends TailEvent {
  /** Stable key for the list. */
  seq: number;
}

export function useWorkerTail(accountId: string, name: string) {
  const [state, setState] = useState<TailState>({ status: 'idle' });
  const [entries, setEntries] = useState<TailEntry[]>([]);
  const [dropped, setDropped] = useState(0);
  const abort = useRef<AbortController | null>(null);
  const seq = useRef(0);

  const stop = useCallback(() => {
    abort.current?.abort();
    abort.current = null;
  }, []);

  const start = useCallback(async () => {
    stop();
    const controller = new AbortController();
    abort.current = controller;
    setState({ status: 'connecting' });
    setDropped(0);
    let ended = 'stopped';
    try {
      const response = await fetch(`/api${endpoint(endpoint('/accounts', accountId) + '/workers', name)}/tail`, {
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
        const batch: TailEntry[] = [];
        while (cut >= 0) {
          const frame = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          cut = buffer.indexOf('\n\n');
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          if (!event || !data) continue;
          const payload = JSON.parse(data);
          if (event === 'ready') setState({ status: 'live', since: Date.now() });
          else if (event === 'log') batch.push({ ...(payload as TailEvent), seq: ++seq.current });
          else if (event === 'dropped') setDropped((n) => n + (payload.count as number));
          else if (event === 'end') ended = String(payload.reason ?? 'stopped');
        }
        if (batch.length) setEntries((current) => [...batch.reverse(), ...current].slice(0, TAIL_KEEP));
      }
      setState({ status: 'ended', reason: ended });
    } catch (error) {
      if (controller.signal.aborted) setState({ status: 'ended', reason: 'stopped' });
      else setState({ status: 'error', error });
    } finally {
      if (abort.current === controller) abort.current = null;
    }
  }, [accountId, name, stop]);

  // Leaving the page (or switching Worker) hangs up, which deletes the tail at Cloudflare.
  useEffect(() => stop, [stop]);

  return { state, entries, dropped, start, stop, clear: () => { setEntries([]); setDropped(0); } };
}

/** Whether an invocation went wrong: an exception, an error log, a 5xx or a non-ok outcome. */
export function isProblem(entry: TailEvent): boolean {
  return entry.outcome !== 'ok' || entry.exceptions.length > 0 || (entry.request?.status ?? 0) >= 500
    || entry.logs.some((line) => line.level === 'error');
}
