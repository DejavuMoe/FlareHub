import { z } from 'zod';

/**
 * Bulk transfers of the storage products: Workers KV bulk writes, deletes and exports
 * (`/accounts/{account_id}/storage/kv/namespaces/{namespace_id}/bulk…`) in the JSON format Wrangler reads and writes,
 * and D1 SQL imports and exports (`/accounts/{account_id}/d1/database/{database_id}/{import,export}`).
 */

// =======================================================================================
// Workers KV
// =======================================================================================

/** Cloudflare's limit on pairs (or keys) per bulk write or bulk delete. */
export const KV_BULK_MAX_PAIRS = 10_000;
/** Cloudflare's limit on one bulk write request ("100 megabytes or less"). */
export const KV_BULK_MAX_REQUEST_BYTES = 100_000_000;
export const KV_KEY_MAX_BYTES = 512;
/** Cloudflare's limit on one value. */
export const KV_VALUE_MAX_BYTES = 25 * 1024 * 1024;
export const KV_METADATA_MAX_BYTES = 1024;
/** The shortest `expiration_ttl` Cloudflare accepts; an absolute `expiration` must be this far in the future too. */
export const KV_MIN_TTL_SECONDS = 60;
/** An export stops after this many keys… */
export const KV_EXPORT_MAX_KEYS = 10_000;
/** …or once the values add up to this many bytes, so a download stays a size a browser and the server can hold. */
export const KV_EXPORT_MAX_BYTES = 25 * 1024 * 1024;

const encoder = new TextEncoder();
export const utf8Bytes = (text: string) => encoder.encode(text).byteLength;

/** Bytes a base64 string decodes to (padding aware), without decoding it. */
export function base64Bytes(text: string): number {
  const clean = text.replace(/\s+/g, '');
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.floor((clean.length * 3) / 4) - padding;
}

const BASE64 = /^[A-Za-z0-9+/\s]*={0,2}\s*$/;

export const KvKeyNameSchema = z.string().min(1).refine((key) => utf8Bytes(key) <= KV_KEY_MAX_BYTES, {
  message: `Keys are at most ${KV_KEY_MAX_BYTES} bytes`,
});

/** One pair of a bulk write, as Wrangler's `kv bulk put` file holds it. */
export const KvBulkEntrySchema = z.object({
  key: KvKeyNameSchema,
  value: z.string(),
  /** UNIX seconds. */
  expiration: z.number().int().positive().optional(),
  expiration_ttl: z.number().int().min(KV_MIN_TTL_SECONDS).optional(),
  metadata: z.unknown().optional(),
  /** The value is base64 and stored decoded (binary values). */
  base64: z.boolean().optional(),
}).superRefine((entry, ctx) => {
  if (entry.base64) {
    if (!BASE64.test(entry.value)) ctx.addIssue({ code: 'custom', path: ['value'], message: 'The value is not valid base64' });
    else if (base64Bytes(entry.value) > KV_VALUE_MAX_BYTES) ctx.addIssue({ code: 'custom', path: ['value'], message: 'Values are at most 25 MiB' });
  } else if (entry.value.length > KV_VALUE_MAX_BYTES || utf8Bytes(entry.value) > KV_VALUE_MAX_BYTES) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'Values are at most 25 MiB' });
  }
  if (entry.metadata !== undefined && utf8Bytes(JSON.stringify(entry.metadata) ?? '') > KV_METADATA_MAX_BYTES) {
    ctx.addIssue({ code: 'custom', path: ['metadata'], message: `Metadata must serialize to at most ${KV_METADATA_MAX_BYTES} bytes` });
  }
  // `expiration_ttl` wins at Cloudflare when both are set, so only a lone `expiration` has to be in the future.
  if (entry.expiration !== undefined && entry.expiration_ttl === undefined && entry.expiration < Math.floor(Date.now() / 1000) + KV_MIN_TTL_SECONDS) {
    ctx.addIssue({ code: 'custom', path: ['expiration'], message: 'Expiration must be at least 60 seconds in the future' });
  }
});
export type KvBulkEntry = z.infer<typeof KvBulkEntrySchema>;

export const KvBulkWriteSchema = z.object({
  entries: z.array(KvBulkEntrySchema).min(1).max(KV_BULK_MAX_PAIRS),
}).strict().refine((body) => new Set(body.entries.map((entry) => entry.key)).size === body.entries.length, {
  message: 'Each key may appear only once', path: ['entries'],
});

/** Which of these keys exist already (before a bulk write overwrites them). */
export const KvBulkPreviewSchema = z.object({ keys: z.array(KvKeyNameSchema).min(1).max(KV_BULK_MAX_PAIRS) }).strict();

export const KvPrefixQuerySchema = z.object({ prefix: z.string().max(KV_KEY_MAX_BYTES).optional() });

export interface KvBulkPreview {
  total: number;
  /** Keys that already hold a value and would be overwritten. */
  existing: number;
  /** Keys that would be created. */
  fresh: number;
  /** False when the namespace had too many keys to compare them all: `existing` is then a lower bound. */
  exact: boolean;
}

export interface KvBulkWriteResult {
  requested: number;
  written: number;
  /** Keys Cloudflare could not write; retrying them is safe. */
  unsuccessfulKeys: string[];
}

export interface KvKeyNames {
  names: string[];
  /** More keys match than one bulk delete takes. */
  capped: boolean;
}

export interface KvExport {
  namespaceId: string;
  prefix: string | null;
  entries: KvBulkEntry[];
  count: number;
  /** Bytes of the values (decoded). */
  valueBytes: number;
  /** Why the export stopped early, or null when it holds every matching key. */
  truncated: 'keys' | 'bytes' | null;
  /** Keys that disappeared between listing and reading them. */
  skipped: number;
}

// =======================================================================================
// D1
// =======================================================================================

/** Largest SQL file the import accepts here (Wrangler streams larger ones). */
export const D1_IMPORT_MAX_BYTES = 50 * 1024 * 1024;

export const D1ExportSchema = z.object({
  /** Table definitions only. */
  noData: z.boolean().default(false),
  /** Rows only. */
  noSchema: z.boolean().default(false),
  /** Empty means every table. */
  tables: z.array(z.string().min(1).max(512)).max(200).default([]),
}).strict().refine((value) => !(value.noData && value.noSchema), { message: 'Export the schema, the data or both', path: ['noData'] });
export type D1ExportInput = z.input<typeof D1ExportSchema>;

export const D1ImportSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  sql: z.string().min(1).refine((sql) => sql.length <= D1_IMPORT_MAX_BYTES && utf8Bytes(sql) <= D1_IMPORT_MAX_BYTES, {
    message: 'The SQL file is at most 50 MiB',
  }),
  /** The database name, typed by the user: an import can overwrite or drop data. */
  confirmName: z.string().min(1).max(64),
}).strict();
export type D1ImportInput = z.input<typeof D1ImportSchema>;

export type D1TransferKind = 'export' | 'import';
export type D1TransferStatus = 'running' | 'complete' | 'error';
/** Where a running transfer is: an import uploads, then D1 ingests; an export only runs. */
export type D1TransferPhase = 'uploading' | 'importing' | 'exporting' | 'done';

export interface D1ImportResult {
  numQueries: number | null;
  rowsRead: number | null;
  rowsWritten: number | null;
  changes: number | null;
  sizeAfter: number | null;
  durationMs: number | null;
  /** Time Travel bookmark right after the import, to restore to. */
  finalBookmark: string | null;
}

export interface D1Transfer {
  id: string;
  kind: D1TransferKind;
  databaseId: string;
  databaseName: string;
  status: D1TransferStatus;
  phase: D1TransferPhase;
  /** Progress lines Cloudflare reported, oldest first. */
  messages: string[];
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** The uploaded file (import) or the dump's file name (export). */
  filename: string | null;
  /** Size of the uploaded file (import). */
  bytes: number | null;
  /** Time Travel bookmark of the database when the transfer started. */
  atBookmark: string | null;
  result: D1ImportResult | null;
  /** The export can be downloaded (its link is valid for an hour). */
  downloadable: boolean;
}
