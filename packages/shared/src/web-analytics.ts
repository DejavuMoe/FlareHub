import { z } from 'zod';
import { keyed } from './validation';

/**
 * Web Analytics (RUM) sites of an account: a proxied zone whose pages Cloudflare injects the beacon into, or any
 * other host that adds the JS snippet itself. Rules of an injected site choose which hosts and paths are measured.
 */

const Hostname = z.string().trim().toLowerCase().min(1).max(253)
  .refine((host) => /^(\*\.)?([a-z0-9-]+\.)+[a-z0-9-]+$/.test(host), { message: 'Enter a hostname', ...keyed('hostname') });

export const CreateRumSiteSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('zone'), zoneTag: z.string().trim().min(1).max(64) }).strict(),
  z.object({ kind: z.literal('host'), host: Hostname }).strict(),
]);
export type CreateRumSiteInput = z.input<typeof CreateRumSiteSchema>;

export const UpdateRumSiteSchema = z.object({
  enabled: z.boolean().optional(),
  lite: z.boolean().optional(),
  autoInstall: z.boolean().optional(),
}).strict().refine((value) => Object.keys(value).length > 0, { message: 'Nothing to update', ...keyed('nothingToUpdate') });
export type UpdateRumSiteInput = z.input<typeof UpdateRumSiteSchema>;

/** A path pattern: `*`, or a path from the root with `*` wildcards. */
const RulePath = z.string().trim().min(1).max(500)
  .refine((path) => path === '*' || (path.startsWith('/') && !/\s/.test(path)), { message: 'Start the path with /', ...keyed('rulePath') });

export const RumRuleSchema = z.object({
  host: Hostname,
  paths: z.array(RulePath).min(1).max(20),
  inclusive: z.boolean().default(true),
  isPaused: z.boolean().default(false),
}).strict();
export type RumRuleInput = z.input<typeof RumRuleSchema>;

// ---- Answers of `/api/accounts/:accountId/web-analytics` ----------------------------------------

export interface RumRule {
  id: string;
  host: string;
  paths: string[];
  /** Measure (true) or skip (false) the matching pages. */
  inclusive: boolean;
  isPaused: boolean;
  priority: number | null;
  created: string | null;
}

export interface RumSite {
  siteTag: string;
  /** The zone or host the site measures. */
  name: string;
  host: string | null;
  zoneTag: string | null;
  /** Cloudflare injects the beacon into the zone's pages; otherwise the site pastes `snippet` itself. */
  autoInstall: boolean;
  /** Injection on or off (injected sites only). */
  enabled: boolean;
  /** Skip injecting for visitors in the EU. */
  lite: boolean;
  created: string | null;
  snippet: string;
  rulesetId: string | null;
  rules: RumRule[];
}

export interface WebAnalyticsOverview {
  sites: RumSite[];
  /** The account's zones, with the site measuring each (null: none yet). */
  zones: Array<{ tag: string; name: string; siteTag: string | null }>;
}
