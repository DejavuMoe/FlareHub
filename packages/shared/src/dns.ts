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
