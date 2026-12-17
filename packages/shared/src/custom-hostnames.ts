import { z } from 'zod';
import { keyed } from './validation';

/**
 * Custom hostnames of a zone (Cloudflare for SaaS, `/zones/{zone_id}/custom_hostnames`): a customer's own domain that
 * points (CNAME) at the SaaS provider's zone, with a certificate Cloudflare issues for it once the customer proves
 * control. The fallback origin (`/custom_hostnames/fallback_origin`) receives their traffic unless a hostname names
 * its own origin server.
 */

/** Activation status of the hostname itself (ownership, routing). */
export const CUSTOM_HOSTNAME_STATUSES = [
  'active', 'pending', 'active_redeploying', 'moved', 'pending_deletion', 'deleted', 'pending_blocked', 'pending_migration',
  'pending_provisioned', 'test_pending', 'test_active', 'test_active_apex', 'test_blocked', 'test_failed', 'provisioned', 'blocked',
] as const;
export type CustomHostnameStatus = (typeof CUSTOM_HOSTNAME_STATUSES)[number];

/** Status of the hostname's certificate. */
export const CUSTOM_HOSTNAME_SSL_STATUSES = [
  'initializing', 'pending_validation', 'deleted', 'pending_issuance', 'pending_deployment', 'pending_deletion', 'pending_expiration',
  'expired', 'active', 'initializing_timed_out', 'validation_timed_out', 'issuance_timed_out', 'deployment_timed_out',
  'deletion_timed_out', 'pending_cleanup', 'staging_deployment', 'staging_active', 'deactivating', 'inactive', 'backup_issued',
  'holding_deployment',
] as const;
export type CustomHostnameSslStatus = (typeof CUSTOM_HOSTNAME_SSL_STATUSES)[number];

/** Domain control validation: a TXT record, a file served over HTTP (needs the CNAME in place), or an email to the domain's contacts. */
export const DCV_METHODS = ['txt', 'http', 'email'] as const;
export type DcvMethod = (typeof DCV_METHODS)[number];

/** Authorities a new certificate can come from (DigiCert no longer issues new ones). */
export const CUSTOM_HOSTNAME_CAS = ['google', 'lets_encrypt', 'ssl_com'] as const;
export type CustomHostnameCa = (typeof CUSTOM_HOSTNAME_CAS)[number];

export const CUSTOM_HOSTNAME_TLS_VERSIONS = ['1.0', '1.1', '1.2', '1.3'] as const;
export type CustomHostnameTlsVersion = (typeof CUSTOM_HOSTNAME_TLS_VERSIONS)[number];

export const FALLBACK_ORIGIN_STATUSES = ['initializing', 'pending_deployment', 'pending_deletion', 'active', 'deployment_timed_out', 'deletion_timed_out'] as const;
export type FallbackOriginStatus = (typeof FALLBACK_ORIGIN_STATUSES)[number];

/** Hostnames per page of the list. */
export const CUSTOM_HOSTNAMES_PER_PAGE = 20;
/** Custom metadata FlareHub edits: a few flat string pairs (Cloudflare allows nested JSON; such values are kept as they are). */
export const CUSTOM_METADATA_MAX_KEYS = 10;
/** Value of `customOriginSni` that sends the visitor's Host header as SNI. */
export const SNI_REQUEST_HOST = ':request_host_header:';

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

const Host = z.string().trim().toLowerCase().max(255).transform((value) => value.replace(/\.$/, ''))
  .refine((value) => HOST.test(value), { message: 'Enter a hostname such as app.customer.com', ...keyed('hostname') });

/** A custom hostname may be a leftmost wildcard (`*.customer.com`). */
const CustomHostnameName = z.string().trim().toLowerCase().max(255).transform((value) => value.replace(/\.$/, ''))
  .refine((value) => HOST.test(value.startsWith('*.') ? value.slice(2) : value), { message: 'Enter a hostname such as app.customer.com', ...keyed('hostname') });

const Sni = z.string().trim().toLowerCase().max(255)
  .refine((value) => value === SNI_REQUEST_HOST || HOST.test(value), { message: 'Enter a hostname such as origin.example.com', ...keyed('hostname') });

/** BoringSSL cipher names, such as ECDHE-RSA-AES128-GCM-SHA256. */
const Cipher = z.string().trim().max(64).regex(/^[A-Z0-9][A-Z0-9_-]*$/, 'Use BoringSSL cipher names such as ECDHE-RSA-AES128-GCM-SHA256');

const Metadata = z.record(z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_.-]+$/, 'Use letters, digits, dot, dash or underscore'), z.string().max(1024))
  .refine((value) => Object.keys(value).length <= CUSTOM_METADATA_MAX_KEYS, { message: `At most ${CUSTOM_METADATA_MAX_KEYS} keys` });

export const CustomHostnameSslSchema = z.object({
  method: z.enum(DCV_METHODS),
  /** Domain validation is the only kind Cloudflare offers. */
  type: z.literal('dv').default('dv'),
  certificateAuthority: z.enum(CUSTOM_HOSTNAME_CAS).optional(),
  minTlsVersion: z.enum(CUSTOM_HOSTNAME_TLS_VERSIONS).optional(),
  /** An allowlist of ciphers for TLS 1.2 and below; empty means Cloudflare's defaults. */
  ciphers: z.array(Cipher).max(32).optional(),
}).strict();
export type CustomHostnameSslInput = z.input<typeof CustomHostnameSslSchema>;

export const CreateCustomHostnameSchema = z.object({
  hostname: CustomHostnameName,
  ssl: CustomHostnameSslSchema,
  /** A host in the SaaS zone that this customer's traffic goes to instead of the fallback origin. */
  customOriginServer: Host.optional(),
  customOriginSni: Sni.optional(),
  customMetadata: Metadata.optional(),
}).strict();
export type CreateCustomHostnameInput = z.input<typeof CreateCustomHostnameSchema>;

/** `null` clears the custom origin (traffic goes back to the fallback origin) or its SNI. */
export const UpdateCustomHostnameSchema = z.object({
  ssl: CustomHostnameSslSchema.optional(),
  customOriginServer: Host.nullable().optional(),
  customOriginSni: Sni.nullable().optional(),
  customMetadata: Metadata.optional(),
}).strict().refine((body) => Object.values(body).some((value) => value !== undefined), { message: 'Nothing to update', ...keyed('nothingToUpdate') });
export type UpdateCustomHostnameInput = z.input<typeof UpdateCustomHostnameSchema>;

export const CustomHostnameListQuerySchema = z.object({
  q: z.string().trim().max(255).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});

export const FallbackOriginSchema = z.object({ origin: Host }).strict();
export type FallbackOriginInput = z.input<typeof FallbackOriginSchema>;

/** One record the customer (or their DNS host) adds so the authority issues the certificate. */
export interface CustomHostnameValidationRecord {
  txtName: string | null;
  txtValue: string | null;
  httpUrl: string | null;
  httpBody: string | null;
  cname: string | null;
  cnameTarget: string | null;
  emails: string[];
  status: string | null;
}

export interface CustomHostnameSsl {
  id: string | null;
  status: CustomHostnameSslStatus | string;
  method: DcvMethod | null;
  type: string;
  certificateAuthority: string | null;
  minTlsVersion: CustomHostnameTlsVersion | null;
  ciphers: string[];
  wildcard: boolean;
  bundleMethod: string | null;
  issuer: string | null;
  expiresOn: string | null;
  validationRecords: CustomHostnameValidationRecord[];
  validationErrors: string[];
}

export interface CustomHostname {
  id: string;
  hostname: string;
  status: CustomHostnameStatus | string;
  verificationErrors: string[];
  /** The TXT record that proves the customer owns the hostname, until it is active. */
  ownershipVerification: { name: string; value: string } | null;
  /** The same proof as a file served over HTTP. */
  ownershipVerificationHttp: { url: string; body: string } | null;
  ssl: CustomHostnameSsl | null;
  customOriginServer: string | null;
  customOriginSni: string | null;
  customMetadata: Record<string, unknown>;
  createdAt: string | null;
}

export interface CustomHostnameQuota {
  allocated: number;
  used: number;
  hardCap: number | null;
  exceeded: boolean;
}

export type CustomHostnameList =
  | { available: true; hostnames: CustomHostname[]; page: number; perPage: number; total: number; totalPages: number; quota: CustomHostnameQuota | null }
  | { available: false; reason: string };

export interface FallbackOrigin {
  origin: string;
  status: FallbackOriginStatus | string;
  errors: string[];
  createdAt: string | null;
  updatedAt: string | null;
}

const SSL_IN_PROGRESS: readonly string[] = ['initializing', 'pending_validation', 'pending_issuance', 'pending_deployment', 'staging_deployment', 'holding_deployment'];
const SSL_FAILED: readonly string[] = ['initializing_timed_out', 'validation_timed_out', 'issuance_timed_out', 'deployment_timed_out', 'expired'];
const HOSTNAME_IN_PROGRESS: readonly string[] = ['pending', 'pending_provisioned', 'pending_migration', 'test_pending', 'active_redeploying'];
const HOSTNAME_FAILED: readonly string[] = ['moved', 'blocked', 'pending_blocked', 'test_blocked', 'test_failed'];

export type CustomHostnamePhase = 'active' | 'pending' | 'failed' | 'other';

/**
 * Where a hostname stands as a whole: `failed` when Cloudflare gave up on it (a timed-out validation, a blocked or
 * moved hostname), `pending` while ownership or the certificate is still being worked on, `active` once both are.
 */
export function customHostnamePhase(hostname: Pick<CustomHostname, 'status' | 'ssl'>): CustomHostnamePhase {
  const ssl = hostname.ssl?.status ?? '';
  if (SSL_FAILED.includes(ssl) || HOSTNAME_FAILED.includes(hostname.status)) return 'failed';
  if (SSL_IN_PROGRESS.includes(ssl) || HOSTNAME_IN_PROGRESS.includes(hostname.status)) return 'pending';
  if (hostname.status === 'active' && (!hostname.ssl || ssl === 'active')) return 'active';
  return 'other';
}

/** Whether the fallback origin is still being set up or removed (worth checking again shortly). */
export const fallbackOriginPending = (origin: Pick<FallbackOrigin, 'status'>) =>
  ['initializing', 'pending_deployment', 'pending_deletion'].includes(origin.status);
