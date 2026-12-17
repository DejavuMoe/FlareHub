import { z } from 'zod';
import { keyed } from './validation';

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
  zone: { cfZoneId: string; name: string; plan: string };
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
