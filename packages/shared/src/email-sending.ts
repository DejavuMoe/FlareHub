import { z } from 'zod';
import { keyed } from './validation';

/**
 * Email Sending: the sending subdomains of a zone (`/zones/{zone_id}/email/sending/subdomains`) with the DNS
 * records each one needs, and the account's suppression list (`/accounts/{account_id}/email/sending/suppressions`):
 * addresses Cloudflare will not send to, after a bounce, a complaint, a policy decision or by hand.
 */

/** Aggregated DNS state Cloudflare reports for a sending subdomain. */
export const SENDING_DNS_STATUSES = ['ready', 'unconfigured', 'unlocked', 'misconfigured'] as const;
export type SendingDnsStatus = (typeof SENDING_DNS_STATUSES)[number];

/** A required record compared with the zone's DNS: there, another value in its place, or absent. */
export type SendingRecordState = 'present' | 'conflict' | 'missing';

export const SUPPRESSION_REASONS = ['manual', 'complaint', 'hard_bounce', 'soft_bounce', 'policy'] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export const SUPPRESSION_SCOPES = ['account', 'sending_domain'] as const;
export type SuppressionScopeType = (typeof SUPPRESSION_SCOPES)[number];

/** Cloudflare's limit on a suppression note. */
export const SUPPRESSION_NOTE_MAX = 1000;

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

/** A host name, lower case and without a trailing dot. */
const Host = z.string().trim().toLowerCase().max(254).transform((value) => value.replace(/\.$/, ''))
  .refine((value) => HOST.test(value), { message: 'Enter a hostname such as mail.example.com', ...keyed('hostname') });

/** The domain mail is sent from: a host in the zone, or a leftmost wildcard (`*.example.com`, entitlement only). */
const SendingName = z.string().trim().toLowerCase().max(254).transform((value) => value.replace(/\.$/, ''))
  .refine((value) => HOST.test(value.startsWith('*.') ? value.slice(2) : value), { message: 'Enter a hostname such as mail.example.com', ...keyed('hostname') });

export const CreateSendingSubdomainSchema = z.object({ name: SendingName }).strict();
export type CreateSendingSubdomainInput = z.input<typeof CreateSendingSubdomainSchema>;

export const UpdateSendingSubdomainSchema = z.object({
  /** Whether sent messages can be previewed in the activity log. */
  previewEnabled: z.boolean().optional(),
  /** Whether a send that includes a suppressed recipient drops that recipient instead of failing as a whole. */
  dropSuppressedRecipients: z.boolean().optional(),
}).strict().refine((body) => body.previewEnabled !== undefined || body.dropSuppressedRecipients !== undefined, {
  message: 'Nothing to update', ...keyed('nothingToUpdate'),
});
export type UpdateSendingSubdomainInput = z.input<typeof UpdateSendingSubdomainSchema>;

const SuppressionScopeSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('account') }).strict(),
  z.object({ type: z.literal('sending_domain'), value: Host }).strict(),
]);
export type SuppressionScope = { type: 'account' } | { type: 'sending_domain'; value: string };

const Note = z.string().trim().max(SUPPRESSION_NOTE_MAX);

export const CreateSuppressionSchema = z.object({
  email: z.string().trim().toLowerCase().max(320).email(),
  /** Every sending domain of the account unless one is named. */
  scope: SuppressionScopeSchema.default({ type: 'account' }),
  /** Why the address is suppressed, for whoever reads the list later. */
  note: Note.optional(),
  /** Left out for a permanent suppression. */
  expiresAt: z.string().datetime().optional(),
}).strict();
export type CreateSuppressionInput = z.input<typeof CreateSuppressionSchema>;

/** The scope is fixed once the suppression exists. */
export const UpdateSuppressionSchema = z.object({
  /** An empty note clears it. */
  note: Note.optional(),
  /** `null` makes the suppression permanent. */
  expiresAt: z.string().datetime().nullable().optional(),
}).strict().refine((body) => body.note !== undefined || body.expiresAt !== undefined, { message: 'Nothing to update', ...keyed('nothingToUpdate') });
export type UpdateSuppressionInput = z.input<typeof UpdateSuppressionSchema>;

export const SuppressionQuerySchema = z.object({
  search: z.string().trim().max(320).optional(),
  reason: z.enum(SUPPRESSION_REASONS).optional(),
  scope: z.enum(SUPPRESSION_SCOPES).optional(),
});

export interface SendingSubdomain {
  /** Cloudflare's identifier of the subdomain. */
  tag: string;
  name: string;
  enabled: boolean;
  dkimSelector: string | null;
  returnPathDomain: string | null;
  previewEnabled: boolean;
  dropSuppressedRecipients: boolean;
  createdOn: string | null;
  modifiedOn: string | null;
}

export interface SendingDnsRecord {
  type: string;
  /** Fully qualified. */
  name: string;
  content: string;
  priority: number | null;
  ttl: number | null;
  /** Compared with the zone's DNS records as FlareHub last synced them. */
  state: SendingRecordState;
  /** Records of the zone at that name holding this record's place (the match when present). */
  current: Array<{ id: string; content: string }>;
}

/** A problem Cloudflare found (`dkim.missing`, `spf.multiple`, `sending_subdomain.conflict` …). */
export interface SendingDnsIssue {
  code: string;
  /** The record concerned: the one to add, or the one in the way. */
  record: { type: string; name: string; content: string } | null;
  conflictingSubdomain: string | null;
}

export interface SendingDns {
  /** Cloudflare's own verdict; null when it could not be read. */
  status: SendingDnsStatus | null;
  records: SendingDnsRecord[];
  issues: SendingDnsIssue[];
}

export interface SendingSubdomainView extends SendingSubdomain {
  /** Null when the DNS state could not be read; `dnsError` then says why. */
  dns: SendingDns | null;
  dnsError?: string;
}

/** Email Sending on a zone; `available: false` when the account is not entitled to it. */
export type EmailSendingOverview =
  | { available: true; subdomains: SendingSubdomainView[]; dnsCheckedAt: string | null }
  | { available: false; message: string };

/** What creating a sending subdomain would add to the zone, and what stands in the way. */
export interface SendingPreview {
  records: SendingDnsRecord[];
  issues: SendingDnsIssue[];
}

export interface Suppression {
  id: string;
  email: string;
  /** `manual`, `complaint`, `hard_bounce`, `soft_bounce`, `policy`, or a newer reason Cloudflare added. */
  reason: string;
  scope: SuppressionScope;
  note: string | null;
  /** Null for a permanent suppression. */
  expiresAt: string | null;
  createdAt: string | null;
  /** Cloudflare decides; such entries cannot be changed or removed. */
  readOnly: boolean;
}

export type SuppressionList =
  | { available: true; suppressions: Suppression[]; truncated: boolean }
  | { available: false; message: string };
