/** Live logs of a Worker: what FlareHub passes on from Cloudflare's tail socket, one per invocation. */

export type TailKind = 'fetch' | 'scheduled' | 'queue' | 'alarm' | 'email' | 'other';
export type TailLevel = 'debug' | 'info' | 'log' | 'warn' | 'error';

export interface TailEvent {
  /** Epoch ms of the invocation. */
  timestamp: number;
  kind: TailKind;
  /** `ok`, `exception`, `exceededCpu`, `canceled`, ... as Cloudflare reports it. */
  outcome: string;
  request: { method: string; url: string; status: number | null; country: string | null; colo: string | null } | null;
  /** Cron expression, queue name or mail sender: what triggered a non-HTTP invocation. */
  trigger: string | null;
  logs: Array<{ level: TailLevel; timestamp: number; message: string }>;
  exceptions: Array<{ name: string; message: string; timestamp: number }>;
}

/** Why a live log stream ended. */
export type TailEndReason = 'stopped' | 'timeout' | 'expired' | 'error' | string;
