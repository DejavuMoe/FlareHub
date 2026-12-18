import { z } from 'zod';
import { FORMATS, keyed } from './validation';

/**
 * Hyperdrive configurations of an account (`/accounts/{account_id}/hyperdrive/configs`): a pooled, cached connection
 * from Workers to a PostgreSQL or MySQL database. The database password and an Access client secret are write-only:
 * Cloudflare never returns them, and FlareHub never echoes or logs them.
 */

export const HYPERDRIVE_SCHEMES = ['postgres', 'postgresql', 'mysql'] as const;
export type HyperdriveScheme = (typeof HYPERDRIVE_SCHEMES)[number];

/** Where the database is reached: a public host and port, a host behind Cloudflare Access (Tunnel), or a Workers VPC Service. */
export const HYPERDRIVE_ORIGIN_KINDS = ['public', 'access', 'vpc'] as const;
export type HyperdriveOriginKind = (typeof HYPERDRIVE_ORIGIN_KINDS)[number];
/** The kinds a form can create or switch to; a VPC Service origin is shown and kept, not set up here. */
export const HYPERDRIVE_EDITABLE_ORIGIN_KINDS = ['public', 'access'] as const;

/** Cloudflare's bounds on caching: `max_age` 1–3600 s (default 60), `stale_while_revalidate` ≥ 0 (default 15). */
export const HYPERDRIVE_MAX_AGE_LIMIT = 3600;
export const HYPERDRIVE_DEFAULT_MAX_AGE = 60;
export const HYPERDRIVE_DEFAULT_SWR = 15;
/** Soft limit on connections to the origin: at least 5; at most 20 on Workers Free and 100 on Workers Paid. */
export const HYPERDRIVE_MIN_CONNECTIONS = 5;
export const HYPERDRIVE_MAX_CONNECTIONS = 100;
/** Cloudflare's limit on every text field of a configuration. */
const MAX = 2048;

export const defaultPort = (scheme: HyperdriveScheme) => (scheme === 'mysql' ? 3306 : 5432);

const IP = z.union([z.ipv4(), z.ipv6()]);
const isHost = (value: string) => FORMATS.hostname.test(value) || IP.safeParse(value).success;

const text = z.string().trim().max(MAX);
const required = text.min(1, { message: 'Required' });
/** Write-only values: kept verbatim (a password may start or end with a space). Empty means "keep the current one" on edit. */
const writeOnly = z.string().max(MAX);
const Port = z.number().int().min(1).max(65535);
const Seconds = z.number().int();

const Fields = {
  name: required,
  scheme: z.enum(HYPERDRIVE_SCHEMES),
  database: required,
  user: required,
  password: writeOnly.optional(),
  kind: z.enum(HYPERDRIVE_EDITABLE_ORIGIN_KINDS),
  host: z.string().trim().toLowerCase().max(253).optional(),
  port: Port.optional(),
  accessClientId: text.optional(),
  accessClientSecret: writeOnly.optional(),
  cachingDisabled: z.boolean().default(false),
  maxAge: Seconds.min(1).max(HYPERDRIVE_MAX_AGE_LIMIT).optional(),
  staleWhileRevalidate: Seconds.min(0).optional(),
  originConnectionLimit: z.number().int().min(HYPERDRIVE_MIN_CONNECTIONS).max(HYPERDRIVE_MAX_CONNECTIONS).optional(),
};

type Draft = { kind: HyperdriveOriginKind; host?: string; port?: number; accessClientId?: string; accessClientSecret?: string; password?: string };

/** The location fields each kind needs; `creating` also needs the write-only values. */
function checkOrigin(value: Draft, ctx: z.RefinementCtx, creating: boolean) {
  const missing = (path: string) => ctx.addIssue({ code: 'custom', path: [path], message: 'Required', ...keyed('required') });
  if (creating && !value.password) missing('password');
  // A VPC Service origin keeps its location; only the connection options change.
  if (value.kind === 'vpc') return;
  if (!value.host) missing('host');
  else if (!isHost(value.host)) ctx.addIssue({ code: 'custom', path: ['host'], message: 'Enter a hostname or an IP address', ...keyed('widgetDomain') });
  if (value.kind === 'public' && value.port === undefined) missing('port');
  if (value.kind === 'access' && !value.accessClientId) missing('accessClientId');
  if (creating && value.kind === 'access' && !value.accessClientSecret) missing('accessClientSecret');
}

export const CreateHyperdriveSchema = z.object(Fields).strict().superRefine((value, ctx) => checkOrigin(value, ctx, true));
export type CreateHyperdriveInput = z.input<typeof CreateHyperdriveSchema>;

/**
 * The same fields; the password and the Access client secret may be left empty to keep the current ones. Changing an
 * Access origin's host or client ID needs the client secret again (Cloudflare replaces the whole location).
 */
export const UpdateHyperdriveSchema = z.object({ ...Fields, kind: z.enum(HYPERDRIVE_ORIGIN_KINDS) }).strict().superRefine((value, ctx) => checkOrigin(value, ctx, false));
export type UpdateHyperdriveInput = z.input<typeof UpdateHyperdriveSchema>;

export interface HyperdriveOrigin {
  kind: HyperdriveOriginKind;
  scheme: HyperdriveScheme;
  database: string;
  user: string;
  /** Public and Access origins. */
  host: string | null;
  /** Public origins. */
  port: number | null;
  /** Access origins; the client secret is never returned. */
  accessClientId: string | null;
  /** Workers VPC Service origins. */
  serviceId: string | null;
}

export interface HyperdriveConfig {
  id: string;
  name: string;
  origin: HyperdriveOrigin;
  caching: { disabled: boolean; maxAge: number | null; staleWhileRevalidate: number | null };
  mtls: { caCertificateId: string | null; mtlsCertificateId: string | null; sslmode: string | null } | null;
  originConnectionLimit: number | null;
  /** A Cloudflare-managed PlanetScale database, chosen at creation and read-only after. */
  integration: { provider: string; organization: string; database: string; branch: string } | null;
  createdOn: string | null;
  modifiedOn: string | null;
  restartedOn: string | null;
}

/** A product the account cannot use: Cloudflare refused the read (not enabled, not entitled, or the token lacks access). */
export interface ProductUnavailable {
  available: false;
  /** Cloudflare's reason, sanitized. */
  message: string;
  /** Cloudflare's answer says the account has no subscription to the product (Images, Stream). */
  notSubscribed?: boolean;
}

export type HyperdriveOverview = { available: true; configs: HyperdriveConfig[] } | ProductUnavailable;
