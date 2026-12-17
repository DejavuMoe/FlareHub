import { z } from 'zod';
import type { BulkItemStatus, BulkJobStatus, ZoneRef } from './core-api';
import { keyed } from './validation';
import type { PlanTier } from './zone-settings';

/** A DNS record as FlareHub creates or edits it (Cloudflare checks the rest of the content itself). */

const ipv4 = z.ipv4();
const ipv6 = z.ipv6();

const DnsRecordFields = z.object({
  type: z.string().trim().min(1).max(10).transform((value) => value.toUpperCase()),
  name: z.string().trim().min(1).max(255),
  content: z.string().max(4096).optional(),
  ttl: z.number().int().min(1).max(86400).optional(),
  proxied: z.boolean().optional(),
  priority: z.number().int().min(0).max(65535).optional(),
  comment: z.string().max(500).nullable().optional(),
  tags: z.array(z.string().max(100)).max(20).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

type RecordFields = Partial<z.output<typeof DnsRecordFields>>;

/** A and AAAA records hold an address of their own family: caught here, with the field, before Cloudflare. */
function checkContent(record: RecordFields, ctx: z.core.$RefinementCtx<RecordFields>) {
  if (record.content === undefined || !record.type) return;
  const content = record.content.trim();
  if (!content && !record.data) {
    ctx.addIssue({ code: 'custom', path: ['content'], message: 'Content is required', ...keyed('required') });
  } else if (record.type === 'A' && !ipv4.safeParse(content).success) {
    ctx.addIssue({ code: 'custom', path: ['content'], message: 'An A record holds an IPv4 address', ...keyed('ipv4') });
  } else if (record.type === 'AAAA' && !ipv6.safeParse(content).success) {
    ctx.addIssue({ code: 'custom', path: ['content'], message: 'An AAAA record holds an IPv6 address', ...keyed('ipv6') });
  }
}

export const DnsRecordSchema = DnsRecordFields.superRefine(checkContent);

/** An edit: only the fields that change; when both the type and the content are sent they are checked together. */
export const DnsRecordPatchSchema = DnsRecordFields.partial()
  .superRefine(checkContent)
  .refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update', ...keyed('nothingToUpdate') });

export type DnsRecordInput = z.input<typeof DnsRecordSchema>;

// ---- Zone DNS routes (`/api/zones/:zoneId/dns`) -------------------------------------------------

export const DnsListQuerySchema = z.object({
  /** `true` reads the records from Cloudflare instead of the cache. */
  refresh: z.enum(['true', 'false']).optional(),
  type: z.string().trim().optional(),
  /** Part of the name or the content. */
  q: z.string().trim().max(200).optional(),
});

export const DnsExportQuerySchema = z.object({ format: z.enum(['bind', 'json']).default('bind') });

export const DnsImportSchema = z.object({
  format: z.enum(['bind', 'json']),
  content: z.union([z.string().max(5_000_000), z.array(z.unknown()), z.record(z.string(), z.unknown())]),
  /** Delete records of the zone the file does not hold. */
  removeMissing: z.boolean().default(false),
});

export type DnsImportInput = z.input<typeof DnsImportSchema>;

/** A record as Cloudflare returns it (the fields FlareHub reads; the rest pass through). */
export interface DnsRecordView {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  proxiable?: boolean;
  ttl: number;
  priority?: number;
  comment?: string | null;
  tags?: string[];
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface DnsListResponse {
  zone: ZoneRef;
  source: 'cache' | 'cloudflare';
  syncedAt: number | null;
  revalidating: boolean;
  records: DnsRecordView[];
}

export interface DnsWriteResult {
  record: DnsRecordView | null;
  snapshotId: string | null;
}

export interface DnsDeleteResult {
  deleted: string[];
  snapshotId: string | null;
}

/** A record read from an import file. */
export interface DnsImportedRecord {
  type: string;
  name: string;
  content: string;
  ttl: number;
  proxied?: boolean;
  priority?: number;
  comment?: string | null;
  /** JSON imports keep these from the file. */
  tags?: string[];
  data?: Record<string, unknown>;
}

export interface DnsImportSummary {
  added: number;
  modified: number;
  unchanged: number;
  removed: number;
}

/** What applying an import would change (`POST …/dns/import/preview`). */
export interface DnsImportPreview {
  zone: string;
  removeMissing: boolean;
  parseErrors: Array<{ line: number; message: string }>;
  added: DnsImportedRecord[];
  modified: Array<{ id: string; before: DnsRecordView; after: DnsImportedRecord; changes: string[] }>;
  unchanged: DnsRecordView[];
  removed: DnsRecordView[];
  summary: DnsImportSummary;
}

export interface DnsImportResult {
  applied: boolean;
  snapshotId: string | null;
  summary: DnsImportSummary & { removedApplied?: number };
  created?: number;
  updated?: number;
  deleted?: number;
}

// ---- Batch edits (`POST …/dns/batch`) ------------------------------------------------------------

export const DnsBatchSchema = z
  .object({
    action: z.enum(['set_proxied', 'set_ttl', 'delete']),
    recordIds: z.array(z.string().min(1)).min(1).max(1000),
    proxied: z.boolean().optional(),
    ttl: z.number().int().min(1).max(86400).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.action === 'set_proxied' && v.proxied === undefined) ctx.addIssue({ code: 'custom', path: ['proxied'], message: 'proxied is required' });
    if (v.action === 'set_ttl' && v.ttl === undefined) ctx.addIssue({ code: 'custom', path: ['ttl'], message: 'ttl is required' });
  });
export type DnsBatchInput = z.input<typeof DnsBatchSchema>;

export interface DnsBatchResponse {
  snapshotId: string | null;
  updated: number;
  deleted: number;
  /** Records the action does not apply to (proxying a record type that cannot be proxied). */
  skipped: string[];
}

/** `GET …/dns/export?format=json`. */
export interface DnsJsonExport {
  zone: string;
  exportedAt: string;
  records: DnsRecordView[];
}

// ---- Record scan (`…/dns/scan`) ------------------------------------------------------------------

/**
 * How a scanned record fits the zone: `new`, already there (`exists`: same type, name and content), or refused by
 * Cloudflare if accepted (`conflict`: a CNAME next to an A, AAAA or CNAME of the same name).
 */
export type DnsScanFit = 'new' | 'exists' | 'conflict';

export interface DnsScannedRecord extends DnsRecordView {
  fit: DnsScanFit;
  /** The zone record that makes it a duplicate or a conflict. */
  clash?: { id: string; type: string; name: string; content: string };
}

export interface DnsScanList {
  zone: { name: string; plan: PlanTier };
  records: DnsScannedRecord[];
}

const ScanId = z.string().trim().min(1).max(32);
export const DnsScanReviewSchema = z
  .object({
    accept: z.array(ScanId).max(500).default([]),
    reject: z.array(ScanId).max(500).default([]),
  })
  .strict()
  .refine((v) => v.accept.length + v.reject.length > 0, 'Nothing to review')
  .refine((v) => !v.accept.some((id) => v.reject.includes(id)), 'A record cannot be both accepted and rejected');
export type DnsScanReviewInput = z.input<typeof DnsScanReviewSchema>;

export interface DnsScanReview {
  accepted: DnsRecordView[];
  rejected: string[];
  snapshotId: string | null;
}

// ---- Cross-account reverse search and bulk replace (`/api/dns`) ------------------------------------

export const DNS_MATCH_MODES = ['exact', 'contains'] as const;
export type DnsMatchMode = (typeof DNS_MATCH_MODES)[number];

export const DnsReverseSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(255),
  /** Re-sync every visible zone from Cloudflare before searching. */
  refresh: z.enum(['true', 'false']).optional(),
  mode: z.enum(DNS_MATCH_MODES).default('contains'),
  /** Comma-separated record types. */
  types: z.string().trim().optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(500),
});

/** How much of the caller's DNS a search covered. */
export interface DnsIndexCoverage {
  /** Zones the caller can see. */
  zones: number;
  /** Zones whose records are in the cache, so search covers them. */
  indexed: number;
  /** Zones syncing right now (first sync or refresh). */
  syncing: number;
  /** Zones whose last sync failed; their records are missing or out of date. */
  failed: Array<{ cfZoneId: string; zoneName: string; error: string }>;
  /** Oldest cache among the indexed zones (epoch ms). */
  oldestSyncAt: number | null;
}

export interface DnsReverseSearchResult {
  query: string;
  mode: DnsMatchMode;
  total: number;
  zones: Array<{ cfZoneId: string; zoneName: string; cfAccountId: string; count: number }>;
  accounts: string[];
  results: Array<{
    cfZoneId: string;
    cfAccountId: string;
    zoneName: string;
    record: { id: string; type: string; name: string; content: string; proxied: boolean; ttl: number };
  }>;
  /** How much of the caller's DNS the search covered: zones in the local index, syncing, failed. */
  coverage: DnsIndexCoverage;
  note: string;
}

const RecordType = z.string().trim().min(1).max(10).transform((s) => s.toUpperCase());

export const DnsBulkReplaceSchema = z.object({
  find: z.string().trim().min(1).max(255),
  replace: z.string().trim().min(1).max(4096),
  mode: z.enum(DNS_MATCH_MODES).default('exact'),
  types: z.array(RecordType).max(20).optional(),
  zoneIds: z.array(z.string().min(1)).max(1000).optional(),
});
export type DnsBulkReplaceInput = z.input<typeof DnsBulkReplaceSchema>;

export const DnsBulkReplaceExecuteSchema = DnsBulkReplaceSchema.extend({
  /** Records picked in the preview; omitted = every writable match. */
  selection: z.array(z.object({ zoneId: z.string().min(1), recordId: z.string().min(1) })).max(5000).optional(),
});
export type DnsBulkReplaceExecuteInput = z.input<typeof DnsBulkReplaceExecuteSchema>;

export interface DnsReplacementChange {
  cfZoneId: string;
  zoneName: string;
  recordId: string;
  type: string;
  name: string;
  before: string;
  after: string;
}

export interface DnsBulkReplacePreview {
  dryRun: true;
  find: string;
  replace: string;
  mode: DnsMatchMode;
  total: number;
  writable: number;
  zones: number;
  /** `writable`: the caller has `dns:write` and `bulk:execute` on the record's zone. */
  changes: Array<DnsReplacementChange & { writable: boolean }>;
}

/** A bulk replace run (`POST /api/dns/bulk-replace/execute`): the finished job and what happened to each record. */
export interface DnsBulkReplaceExecution {
  jobId: string;
  status: BulkJobStatus;
  report: { total: number; ok: number; failed: number; skipped: number };
  items: Array<{
    cfZoneId: string;
    zoneName: string;
    recordId: string;
    before: string;
    after: string;
    status: BulkItemStatus;
    error: string | null;
    snapshotId: string | null;
  }>;
}
