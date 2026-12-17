import { z } from 'zod';
import type { AuditStatus } from './audit';
import { FORMATS } from './validation';

/**
 * Cloudflare's own audit log of an account (`/accounts/{account_id}/logs/audit`, version 2), read beside FlareHub's
 * audit log: who changed what in the account, through the dashboard, the API or FlareHub's own credential.
 */

export const CF_AUDIT_ACTION_TYPES = ['create', 'update', 'delete', 'view'] as const;
export type CfAuditActionType = (typeof CF_AUDIT_ACTION_TYPES)[number];

export const CF_AUDIT_RESULTS = ['success', 'failure'] as const;
export type CfAuditResult = (typeof CF_AUDIT_RESULTS)[number];

/** How the actor authenticated, as Cloudflare records it. */
export const CF_AUDIT_ACTOR_CONTEXTS = ['api', 'api_key', 'api_token', 'dash', 'oauth', 'origin_ca_key'] as const;
export type CfAuditActorContext = (typeof CF_AUDIT_ACTOR_CONTEXTS)[number];

/** Entries per page of the Cloudflare view. */
export const CF_AUDIT_PAGE_SIZE = 50;
/** Rows one export may hold; narrower filters cover the rest. */
export const CF_AUDIT_EXPORT_LIMIT = 5_000;
/**
 * How far apart in time a Cloudflare entry and a FlareHub entry on the same account or zone may be to be shown as
 * the same change. FlareHub records its entry after Cloudflare answered, so the two are normally seconds apart.
 */
export const CF_AUDIT_MATCH_WINDOW_MS = 2 * 60_000;

const Instant = z.string().datetime({ offset: true });

const FilterFields = {
  /** Start of the window (exclusive, as Cloudflare reads it). */
  since: Instant,
  /** End of the window (exclusive). */
  before: Instant,
  actorEmail: z.string().trim().toLowerCase().email().max(254).optional(),
  actionType: z.enum(CF_AUDIT_ACTION_TYPES).optional(),
  result: z.enum(CF_AUDIT_RESULTS).optional(),
  zoneName: z.string().trim().toLowerCase().regex(FORMATS.hostname, 'Enter a zone name such as example.com').optional(),
  /** Only what FlareHub's credential did in the account. */
  via: z.literal('flarehub').optional(),
};

const ordered = (value: { since: string; before: string }) => Date.parse(value.since) < Date.parse(value.before);
const orderIssue = { message: 'since must be before before', path: ['since'] };

export const CfAuditFilterSchema = z.object(FilterFields).strict().refine(ordered, orderIssue);
export type CfAuditFilters = z.input<typeof CfAuditFilterSchema>;

export const CfAuditQuerySchema = z.object({
  ...FilterFields,
  /** Opaque position from the previous page's `cursor`. */
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(CF_AUDIT_PAGE_SIZE),
}).strict().refine(ordered, orderIssue);
export type CfAuditQuery = z.output<typeof CfAuditQuerySchema>;

export const CfAuditExportQuerySchema = z.object({ ...FilterFields, format: z.enum(['csv', 'json']).default('csv') }).strict().refine(ordered, orderIssue);

/** The FlareHub audit entry recorded for the same change, found by time and target (a heuristic). */
export interface CfAuditMatch {
  id: string;
  action: string;
  summary: string;
  status: AuditStatus;
  createdAt: number;
  actorEmail: string | null;
  /** FlareHub's entry time minus Cloudflare's, in milliseconds. */
  deltaMs: number;
}

export interface CfAuditEntry {
  id: string;
  /** When Cloudflare logged the action (ISO 8601). */
  time: string;
  action: { type: string; description: string | null; result: string | null };
  actor: {
    type: string | null;
    context: string | null;
    email: string | null;
    id: string | null;
    ipAddress: string | null;
    tokenId: string | null;
    tokenName: string | null;
  };
  resource: { id: string | null; product: string | null; type: string | null; scope: string | null };
  zone: { id: string | null; name: string | null } | null;
  raw: { method: string | null; uri: string | null; statusCode: number | null; cfRayId: string | null; userAgent: string | null };
  /** Done with the credential FlareHub uses for this account. */
  viaFlareHub: boolean;
  /** Only for entries done via FlareHub, and only when the caller may see the FlareHub entry. */
  match: CfAuditMatch | null;
}

/**
 * How FlareHub recognises its own credential in Cloudflare's log: an API token by its id, a Global API Key by its
 * email (`api_key` context). `known` is false when the token id could not be read, so nothing is marked.
 */
export interface CfAuditIdentity {
  credentialName: string;
  kind: 'api_token' | 'api_key';
  known: boolean;
}

export interface CfAuditPage {
  entries: CfAuditEntry[];
  /** Position of the next page; null on the last one. */
  cursor: string | null;
  identity: CfAuditIdentity;
}
