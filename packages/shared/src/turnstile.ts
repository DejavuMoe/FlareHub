import { z } from 'zod';
import { FORMATS, keyed } from './validation';

/**
 * Turnstile widgets of an account (`/accounts/{account_id}/challenges/widgets`): the sitekey a page embeds, the
 * secret its server verifies tokens with, and where and how the challenge runs.
 */

export const TURNSTILE_MODES = ['managed', 'non-interactive', 'invisible'] as const;
export type TurnstileMode = (typeof TURNSTILE_MODES)[number];

/** Clearance a widget on a Cloudflare zone may grant, like passing a challenge page. */
export const TURNSTILE_CLEARANCE_LEVELS = ['no_clearance', 'jschallenge', 'managed', 'interactive'] as const;
export type TurnstileClearanceLevel = (typeof TURNSTILE_CLEARANCE_LEVELS)[number];

export const TURNSTILE_REGIONS = ['world', 'china'] as const;
export type TurnstileRegion = (typeof TURNSTILE_REGIONS)[number];

/** Cloudflare's limit on hosts per widget. */
export const TURNSTILE_MAX_DOMAINS = 10;

const IP = z.union([z.ipv4(), z.ipv6()]);

/** A host the widget works on (and its subdomains): a hostname or an IP address. */
const WidgetDomain = z.string().trim().toLowerCase().max(253)
  .refine((value) => FORMATS.hostname.test(value) || IP.safeParse(value).success, { message: 'Enter a hostname or an IP address', ...keyed('widgetDomain') });

const Domains = z.array(WidgetDomain).min(1, { message: 'Add at least one domain' })
  .max(TURNSTILE_MAX_DOMAINS, { message: `At most ${TURNSTILE_MAX_DOMAINS} domains` })
  .transform((domains) => [...new Set(domains)]);

const WidgetFields = {
  name: z.string().trim().min(1, { message: 'Enter a name', ...keyed('required') }).max(254),
  domains: Domains,
  mode: z.enum(TURNSTILE_MODES),
  clearanceLevel: z.enum(TURNSTILE_CLEARANCE_LEVELS).optional(),
  /** Enterprise only. */
  botFightMode: z.boolean().optional(),
  /** Enterprise only. */
  ephemeralId: z.boolean().optional(),
  /** Enterprise only. */
  offlabel: z.boolean().optional(),
};

export const CreateTurnstileWidgetSchema = z.object({ ...WidgetFields, region: z.enum(TURNSTILE_REGIONS).default('world') }).strict();
export type CreateTurnstileWidgetInput = z.input<typeof CreateTurnstileWidgetSchema>;

/** The region is fixed at creation. */
export const UpdateTurnstileWidgetSchema = z.object(WidgetFields).strict();
export type UpdateTurnstileWidgetInput = z.input<typeof UpdateTurnstileWidgetSchema>;

export const RotateTurnstileSecretSchema = z.object({ invalidateImmediately: z.boolean().default(false) }).strict();

export interface TurnstileWidget {
  sitekey: string;
  name: string;
  domains: string[];
  mode: TurnstileMode;
  region: TurnstileRegion;
  clearanceLevel: TurnstileClearanceLevel;
  botFightMode: boolean;
  ephemeralId: boolean;
  offlabel: boolean;
  createdOn: string | null;
  modifiedOn: string | null;
}

/** A widget with its secret, shown once: a rotation always has the new secret. */
export interface TurnstileWidgetWithSecret {
  widget: TurnstileWidget;
  secret: string;
}

/** A new widget; `secret` is null when Cloudflare did not return one (it can still be revealed later). */
export interface CreatedTurnstileWidget {
  widget: TurnstileWidget;
  secret: string | null;
}
