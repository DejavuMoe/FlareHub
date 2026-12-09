import { createHash } from 'node:crypto';

/**
 * Deterministic helpers shared by the demo fakes: stable ids, a seeded PRNG and timestamps
 * relative to the moment the demo process started. Nothing here may use `Math.random()`.
 */

/** Anchor for every relative timestamp of the demo data set (process start). */
export const NOW = Date.now();

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const ms = {
  minutes: (n: number) => n * MINUTE,
  hours: (n: number) => n * HOUR,
  days: (n: number) => n * DAY,
};

/** ISO timestamp `agoMs` milliseconds before the demo started. */
export function isoAgo(agoMs: number): string {
  return new Date(NOW - agoMs).toISOString();
}
export const minutesAgo = (n: number) => isoAgo(n * MINUTE);
export const hoursAgo = (n: number) => isoAgo(n * HOUR);
export const daysAgo = (n: number) => isoAgo(n * DAY);
/** ISO timestamp `n` days after the demo started (expiry dates). */
export const daysAhead = (n: number) => new Date(NOW + n * DAY).toISOString();
/** Current wall-clock ISO timestamp (for resources created or modified at runtime). */
export const nowIso = () => new Date().toISOString();

/** Stable lowercase hex id derived from a seed (Cloudflare ids are 32 hex characters). */
export function hex(seed: string, length = 32): string {
  let out = '';
  for (let i = 0; out.length < length; i++) {
    out += createHash('sha256').update(`${seed}#${i}`).digest('hex');
  }
  return out.slice(0, length);
}

/** Stable UUID-shaped id derived from a seed (tunnels, D1 databases, deployments …). */
export function uuid(seed: string): string {
  const h = hex(`uuid:${seed}`, 32);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const counters = new Map<string, number>();

/** Id for a resource created at runtime: deterministic per kind and creation order. */
export function newId(kind: string, length = 32): string {
  const n = (counters.get(kind) ?? 0) + 1;
  counters.set(kind, n);
  return hex(`runtime:${kind}:${n}`, length);
}

/** UUID-shaped variant of `newId`. */
export function newUuid(kind: string): string {
  const n = (counters.get(`uuid:${kind}`) ?? 0) + 1;
  counters.set(`uuid:${kind}`, n);
  return uuid(`runtime:${kind}:${n}`);
}

/** Seeded PRNG (mulberry32) returning floats in [0, 1). */
export function rng(seed: string): () => number {
  let a = Number.parseInt(hex(`rng:${seed}`, 8), 16) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic float in [0, 1) for a single seed (no generator state needed). */
export function rand(seed: string): number {
  return Number.parseInt(hex(`rand:${seed}`, 8), 16) / 4294967296;
}

/** Deterministic integer in [min, max] for a seed. */
export function randInt(seed: string, min: number, max: number): number {
  return min + Math.floor(rand(seed) * (max - min + 1));
}

export function pick<T>(next: () => number, items: readonly T[]): T {
  return items[Math.floor(next() * items.length)] as T;
}

/** Deep copy of plain JSON data (handlers must never hand out live state objects). */
export function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

export function sleep(durationMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}
