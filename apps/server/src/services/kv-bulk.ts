/**
 * Workers KV bulk transfers in the JSON format Wrangler uses (`[{ key, value, expiration?, expiration_ttl?,
 * metadata?, base64? }]`): a preview of which keys a write would overwrite, the bulk write itself, the key names
 * under a prefix (for a bulk delete) and an export of keys with their values.
 *
 * Values never reach the audit log or the server log; summaries carry counts and sizes only.
 */
import {
  base64Bytes, KV_BULK_MAX_PAIRS, KV_EXPORT_MAX_BYTES, KV_EXPORT_MAX_KEYS, KvBulkWriteSchema, utf8Bytes,
  type KvBulkEntry, type KvBulkPreview, type KvBulkWriteResult, type KvExport, type KvKeyNames,
} from '@flarehub/shared';
import type { z } from 'zod';
import { cfFetch, CloudflareApiError } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, cfRaw, seg, type AccountContext } from './dev-platform';

/** Keys per page of `GET …/keys` (Cloudflare's maximum). */
const LIST_PAGE = 1000;
/** Pages of keys a preview compares against before it settles for a lower bound. */
const PREVIEW_MAX_PAGES = 50;
/** Keys per `POST …/bulk/get` (Cloudflare's maximum). */
const BULK_GET_MAX = 100;
/** Concurrent single-value reads when a value has to be fetched as bytes. */
const RAW_CONCURRENCY = 6;

const namespacePath = (ctx: AccountContext, namespaceId: string, sub = '') =>
  accountPath(ctx, `/storage/kv/namespaces/${seg('namespaceId', namespaceId)}${sub}`);

interface ListedKey {
  name: string;
  expiration?: number;
  metadata?: unknown;
}

/** One page of key names (with expiration and metadata) under a prefix. */
async function listPage(ctx: AccountContext, namespaceId: string, prefix: string, cursor: string | undefined) {
  const res = await cfFetch<unknown[]>(ctx.auth, namespacePath(ctx, namespaceId, '/keys'), {
    priority: ctx.priority,
    query: { prefix: prefix || undefined, cursor, limit: LIST_PAGE },
  });
  const keys: ListedKey[] = (Array.isArray(res.result) ? res.result : []).flatMap((raw) => {
    const k = (raw ?? {}) as Record<string, unknown>;
    if (typeof k.name !== 'string') return [];
    return [{
      name: k.name,
      ...(typeof k.expiration === 'number' ? { expiration: k.expiration } : {}),
      ...(k.metadata !== undefined && k.metadata !== null ? { metadata: k.metadata } : {}),
    }];
  });
  const next = (res.result_info as { cursor?: string } | undefined)?.cursor;
  return { keys, cursor: next ? next : undefined };
}

/** Longest common prefix of the keys: the narrowest listing that still sees all of them. */
export function commonPrefix(keys: string[]): string {
  if (!keys.length) return '';
  let prefix = keys[0]!;
  for (const key of keys) {
    let i = 0;
    while (i < prefix.length && i < key.length && prefix[i] === key[i]) i++;
    prefix = prefix.slice(0, i);
    if (!prefix) break;
  }
  // Do not cut a surrogate pair in half.
  return prefix.replace(/[\uD800-\uDBFF]$/, '');
}

export async function previewKvBulkWrite(ctx: AccountContext, namespaceId: string, keys: string[]): Promise<KvBulkPreview> {
  const wanted = new Set(keys);
  const prefix = commonPrefix([...wanted]);
  let existing = 0;
  let cursor: string | undefined;
  let exact = true;
  for (let page = 0; ; page++) {
    if (page >= PREVIEW_MAX_PAGES) {
      exact = false;
      break;
    }
    const listed = await listPage(ctx, namespaceId, prefix, cursor);
    for (const key of listed.keys) if (wanted.has(key.name)) existing++;
    cursor = listed.cursor;
    if (!cursor || existing === wanted.size) break;
  }
  return { total: wanted.size, existing, fresh: wanted.size - existing, exact };
}

/** Byte counts of a bulk write, for its audit summary. */
export function describeKvBulkWrite(entries: KvBulkEntry[]) {
  let bytes = 0;
  let binary = 0;
  let expiring = 0;
  for (const entry of entries) {
    bytes += entry.base64 ? base64Bytes(entry.value) : utf8Bytes(entry.value);
    if (entry.base64) binary++;
    if (entry.expiration !== undefined || entry.expiration_ttl !== undefined) expiring++;
  }
  return { bytes, binary, expiring };
}

export async function writeKvBulk(
  ctx: AccountContext, namespaceId: string, input: z.input<typeof KvBulkWriteSchema>,
): Promise<KvBulkWriteResult> {
  const { entries } = KvBulkWriteSchema.parse(input);
  const res = await cfFetch<{ successful_key_count?: number; unsuccessful_keys?: unknown[] } | null>(
    ctx.auth, namespacePath(ctx, namespaceId, '/bulk'),
    {
      method: 'PUT',
      priority: ctx.priority,
      timeoutMs: 180_000,
      body: entries.map((entry) => ({
        key: entry.key,
        value: entry.value,
        ...(entry.expiration !== undefined ? { expiration: entry.expiration } : {}),
        ...(entry.expiration_ttl !== undefined ? { expiration_ttl: entry.expiration_ttl } : {}),
        ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
        ...(entry.base64 ? { base64: true } : {}),
      })),
    },
  );
  const result = res.result ?? {};
  const unsuccessful = (Array.isArray(result.unsuccessful_keys) ? result.unsuccessful_keys : []).filter((k): k is string => typeof k === 'string');
  return {
    requested: entries.length,
    written: typeof result.successful_key_count === 'number' ? result.successful_key_count : entries.length - unsuccessful.length,
    unsuccessfulKeys: unsuccessful,
  };
}

/** Key names under a prefix, at most one bulk delete's worth. */
export async function listKvKeyNames(ctx: AccountContext, namespaceId: string, prefix: string): Promise<KvKeyNames> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await listPage(ctx, namespaceId, prefix, cursor);
    for (const key of listed.keys) {
      if (names.length >= KV_BULK_MAX_PAIRS) return { names, capped: true };
      names.push(key.name);
    }
    cursor = listed.cursor;
  } while (cursor);
  return { names, capped: false };
}

// ---------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------

const fatalUtf8 = new TextDecoder('utf-8', { fatal: true });

/** A value as an export entry: text when it is valid UTF-8, base64 otherwise. */
function encodeValue(bytes: Uint8Array): { value: string; base64?: true } {
  try {
    return { value: fatalUtf8.decode(bytes) };
  } catch {
    return { value: Buffer.from(bytes).toString('base64'), base64: true };
  }
}

/** One value as bytes; null when the key is gone. */
async function readRaw(ctx: AccountContext, namespaceId: string, key: string): Promise<Uint8Array | null> {
  try {
    const res = await cfRaw(ctx, namespacePath(ctx, namespaceId, `/values/${seg('key', key)}`), { method: 'GET' });
    return new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) return null;
    throw err;
  }
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

/**
 * Values of up to 100 keys. `bulk/get` returns text and does not support binary values, so a batch it refuses, and
 * any value it could only return with replacement characters, is read again byte for byte.
 */
async function readValues(ctx: AccountContext, namespaceId: string, names: string[]): Promise<Map<string, { value: string; base64?: true } | null>> {
  const values = new Map<string, { value: string; base64?: true } | null>();
  let again: string[] = [];
  try {
    const res = await cfFetch<{ values?: Record<string, unknown> }>(ctx.auth, namespacePath(ctx, namespaceId, '/bulk/get'), {
      method: 'POST',
      priority: ctx.priority,
      body: { keys: names, type: 'text' },
    });
    const got = res.result?.values ?? {};
    for (const name of names) {
      const value = got[name];
      if (value === null || value === undefined) values.set(name, null);
      else if (typeof value !== 'string' || value.includes('\uFFFD')) again.push(name);
      else values.set(name, { value });
    }
  } catch (err) {
    if (!(err instanceof CloudflareApiError) || err.status >= 500 || err.status === 429) throw err;
    again = names;
  }
  const bytes = await mapLimit(again, RAW_CONCURRENCY, (name) => readRaw(ctx, namespaceId, name));
  again.forEach((name, i) => values.set(name, bytes[i] ? encodeValue(bytes[i]!) : null));
  return values;
}

/**
 * Every key under `prefix` with its value, expiration and metadata, in Wrangler's bulk format. Stops at
 * `KV_EXPORT_MAX_KEYS` keys or `KV_EXPORT_MAX_BYTES` of values and says so.
 */
export async function exportKv(ctx: AccountContext, namespaceId: string, prefix: string): Promise<KvExport> {
  const entries: KvBulkEntry[] = [];
  let valueBytes = 0;
  let skipped = 0;
  let truncated: KvExport['truncated'] = null;
  let cursor: string | undefined;
  outer: do {
    const listed = await listPage(ctx, namespaceId, prefix, cursor);
    cursor = listed.cursor;
    for (let at = 0; at < listed.keys.length; at += BULK_GET_MAX) {
      const batch = listed.keys.slice(at, at + BULK_GET_MAX);
      const values = await readValues(ctx, namespaceId, batch.map((key) => key.name));
      for (const key of batch) {
        const read = values.get(key.name);
        if (!read) {
          skipped++;
          continue;
        }
        if (entries.length >= KV_EXPORT_MAX_KEYS) {
          truncated = 'keys';
          break outer;
        }
        const size = read.base64 ? base64Bytes(read.value) : utf8Bytes(read.value);
        if (valueBytes + size > KV_EXPORT_MAX_BYTES) {
          truncated = 'bytes';
          break outer;
        }
        valueBytes += size;
        entries.push({
          key: key.name,
          value: read.value,
          ...(read.base64 ? { base64: true } : {}),
          ...(key.expiration !== undefined ? { expiration: key.expiration } : {}),
          ...(key.metadata !== undefined ? { metadata: key.metadata } : {}),
        });
      }
    }
  } while (cursor);
  return { namespaceId, prefix: prefix || null, entries, count: entries.length, valueBytes, truncated, skipped };
}

/** Raised when a prefix cannot be used as a listing filter. */
export function assertPrefix(prefix: string | undefined): string {
  if (prefix && /[\u0000-\u001f]/.test(prefix)) throw new ApiError(400, 'Invalid prefix');
  return prefix ?? '';
}
