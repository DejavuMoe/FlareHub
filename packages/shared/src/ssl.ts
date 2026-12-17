import { z } from 'zod';
import type { OnOff } from './core-api';
import { pattern } from './validation';
import type { PlanTier } from './zone-settings';

/**
 * SSL/TLS of a zone: the encryption settings (`/api/zones/:zoneId/ssl`), edge certificate packs (`/certificates`),
 * custom certificates and Keyless SSL (`/custom-certificates`), Authenticated Origin Pulls (`/origin-pulls`), mTLS
 * client certificates (`/client-certificates`) and Origin CA certificates (`/origin-certificates`).
 */

const OnOffSchema = z.enum(['on', 'off']);
const pemText = (max: number) => z.string().trim().min(1).max(max);

// ---- SSL/TLS settings (`/api/zones/:zoneId/ssl`) -------------------------------------------------

export type SslMode = 'off' | 'flexible' | 'full' | 'strict';
export type TlsVersion = '1.0' | '1.1' | '1.2' | '1.3';
export type Tls13Mode = 'on' | 'off' | 'zrt';

export const CERTIFICATE_AUTHORITIES = ['google', 'lets_encrypt', 'ssl_com'] as const;
export type CertificateAuthority = (typeof CERTIFICATE_AUTHORITIES)[number];

export const HstsSchema = z.object({
  enabled: z.boolean(),
  max_age: z.number().int().min(0).max(31536000 * 2).default(15552000),
  include_subdomains: z.boolean().default(false),
  preload: z.boolean().default(false),
  nosniff: z.boolean().default(true),
});
export type Hsts = z.output<typeof HstsSchema>;

export const SslPatchSchema = z
  .object({
    ssl: z.enum(['off', 'flexible', 'full', 'strict']).optional(),
    universalSsl: z.boolean().optional(),
    alwaysUseHttps: OnOffSchema.optional(),
    minTlsVersion: z.enum(['1.0', '1.1', '1.2', '1.3']).optional(),
    tls13: z.enum(['on', 'off', 'zrt']).optional(),
    automaticHttpsRewrites: OnOffSchema.optional(),
    hsts: HstsSchema.optional(),
    ech: OnOffSchema.optional(),
    /** Authenticated Origin Pulls with Cloudflare's own client certificate (the zone-wide switch). */
    originPulls: OnOffSchema.optional(),
    totalTls: z.object({ enabled: z.boolean(), certificateAuthority: z.enum(CERTIFICATE_AUTHORITIES).optional() }).strict().optional(),
    /** Required to turn encryption off (`ssl: "off"`), disable Universal SSL or stop Authenticated Origin Pulls. */
    confirm: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'confirm'), 'Nothing to update');
export type SslPatch = z.input<typeof SslPatchSchema>;

export interface SslState {
  zone: { cfZoneId: string; name: string; plan: PlanTier };
  ssl: SslMode | null;
  universalSsl: boolean;
  alwaysUseHttps: OnOff | null;
  minTlsVersion: TlsVersion | null;
  tls13: Tls13Mode | null;
  automaticHttpsRewrites: OnOff | null;
  hsts: Partial<Hsts> | null;
  ech: OnOff | null;
  /** Authenticated Origin Pulls with Cloudflare's certificate, zone-wide. */
  originPulls: OnOff | null;
  /** `null` when the zone has no Advanced Certificate Manager. */
  totalTls: { enabled: boolean; certificateAuthority: string } | null;
}

// ---- Edge certificates (`/api/zones/:zoneId/certificates`) ---------------------------------------

export const CERTIFICATE_VALIDATION_METHODS = ['txt', 'http', 'email'] as const;
export type CertificateValidationMethod = (typeof CERTIFICATE_VALIDATION_METHODS)[number];

export const CertificateOrderSchema = z
  .object({
    hosts: z.array(z.string().trim().toLowerCase().regex(...pattern('wildcardHostname'))).min(1).max(50),
    certificateAuthority: z.enum(CERTIFICATE_AUTHORITIES).default('google'),
    validationMethod: z.enum(CERTIFICATE_VALIDATION_METHODS).default('txt'),
    validityDays: z.union([z.literal(14), z.literal(30), z.literal(90), z.literal(365)]).default(90),
    cloudflareBranding: z.boolean().default(false),
  })
  .strict();
export type CertificateOrder = z.input<typeof CertificateOrderSchema>;

export interface CertificateValidationRecord {
  txtName: string | null;
  txtValue: string | null;
  httpUrl: string | null;
  httpBody: string | null;
  emails: string[];
}

export interface CertificatePack {
  id: string;
  /** `universal`, `advanced`, or one of Cloudflare's legacy and custom pack types. */
  type: string;
  hosts: string[];
  status: string;
  certificateAuthority: string | null;
  validationMethod: string | null;
  validityDays: number | null;
  issuer: string | null;
  signature: string | null;
  expiresOn: string | null;
  createdOn: string | null;
  validationRecords: CertificateValidationRecord[];
  validationErrors: string[];
  deletable: boolean;
}

export interface CertificatePackList {
  zone: { name: string; plan: PlanTier };
  packs: CertificatePack[];
  /** Advanced certificates the zone may hold; null when the token cannot read it. */
  quota: { allocated: number; used: number } | null;
}

// ---- Custom certificates and Keyless SSL (`/api/zones/:zoneId/custom-certificates`) ---------------

export const BUNDLE_METHODS = ['ubiquitous', 'optimal', 'force'] as const;
export type BundleMethod = (typeof BUNDLE_METHODS)[number];
export const GEO_RESTRICTIONS = ['us', 'eu', 'highest_security'] as const;
export type GeoRestriction = (typeof GEO_RESTRICTIONS)[number];

export const CustomCertificateUploadSchema = z
  .object({
    certificate: pemText(65_536),
    privateKey: pemText(32_768),
    bundleMethod: z.enum(BUNDLE_METHODS).default('ubiquitous'),
    /** `sni_custom` serves clients that send SNI (every current one); `legacy_custom` also answers the rest. */
    type: z.enum(['sni_custom', 'legacy_custom']).default('sni_custom'),
    /** Geo Key Manager: where the private key may be held. */
    geoRestriction: z.enum(GEO_RESTRICTIONS).optional(),
  })
  .strict();
export type CustomCertificateUpload = z.input<typeof CustomCertificateUploadSchema>;

/** A new pair, or only a new bundle method. */
export const CustomCertificateReplaceSchema = z
  .object({ certificate: pemText(65_536).optional(), privateKey: pemText(32_768).optional(), bundleMethod: z.enum(BUNDLE_METHODS).optional() })
  .strict()
  .refine((body) => Boolean(body.certificate) === Boolean(body.privateKey), 'Send the new certificate together with its private key')
  .refine((body) => body.certificate || body.bundleMethod, 'Nothing to change');
export type CustomCertificateReplace = z.input<typeof CustomCertificateReplaceSchema>;

/** Every certificate id, the one to use first at the start. */
export const CustomCertificatePrioritySchema = z.object({ order: z.array(z.string().trim().min(1).max(36)).min(1).max(100) }).strict()
  .refine((body) => new Set(body.order).size === body.order.length, 'Each certificate may appear once');

export interface CustomCertificate {
  id: string;
  hosts: string[];
  issuer: string | null;
  signature: string | null;
  /** `active`, `pending`, `initializing`, `expired` or `deleted`. */
  status: string;
  bundleMethod: BundleMethod | null;
  geoRestriction: GeoRestriction | null;
  /** Cloudflare's policy restriction of where the certificate is served, when set. */
  policy: string | null;
  priority: number | null;
  expiresOn: string | null;
  uploadedOn: string | null;
  keylessServer: string | null;
}

export interface KeylessServer {
  id: string;
  name: string;
  host: string | null;
  port: number | null;
  status: string | null;
  enabled: boolean;
  tunnel: { privateIp: string; vnetId: string | null } | null;
}

export interface CustomCertificateList {
  zone: { name: string; plan: PlanTier };
  /** Whether the zone's plan has custom certificates at all (Business and Enterprise). */
  available: boolean;
  /** How many the zone may hold; null when Cloudflare did not say. */
  quota: number | null;
  /** In the order Cloudflare uses them: priority 1 first. */
  certificates: CustomCertificate[];
  keyless: KeylessServer[];
}

// ---- Authenticated Origin Pulls with the zone's own certificates (`/api/zones/:zoneId/origin-pulls`) --

export const CertificatePairSchema = z.object({ certificate: pemText(65_536), privateKey: pemText(32_768) }).strict();
export type CertificatePair = z.input<typeof CertificatePairSchema>;

export const OriginPullsZoneLevelSchema = z.object({ enabled: z.boolean() }).strict();

export const OriginPullHostnamesSchema = z
  .object({
    config: z
      .array(
        z.object({
          hostname: z.string().trim().toLowerCase().max(253).regex(...pattern('wildcardHostname')),
          certificateId: z.string().trim().min(1).max(36),
          /** `null` removes the association. */
          enabled: z.boolean().nullable(),
        }).strict(),
      )
      .min(1)
      .max(100)
      .refine((config) => new Set(config.map((entry) => entry.hostname)).size === config.length, 'Each hostname may appear once'),
  })
  .strict();
/** `enabled: null` removes the hostname. */
export type OriginPullHostnameChange = z.input<typeof OriginPullHostnamesSchema>['config'][number];

export interface ClientAuthCertificate {
  id: string;
  issuer: string | null;
  serialNumber: string | null;
  signature: string | null;
  /** `initializing`, `pending_deployment`, `active`, `pending_deletion`, or one of the `*_timed_out` states. */
  status: string;
  expiresOn: string | null;
  uploadedOn: string | null;
}

export interface OriginPullHostname {
  hostname: string;
  certificateId: string | null;
  enabled: boolean | null;
  status: string | null;
  updatedAt: string | null;
}

export interface OriginPullsState {
  zone: { name: string };
  /** Cloudflare's own certificate for every request (the `tls_client_auth` setting); null when unreadable. */
  global: OnOff | null;
  /** The zone's own certificate for every request; null when unreadable. */
  zoneLevel: { enabled: boolean | null };
  zoneCertificates: ClientAuthCertificate[];
  hostnameCertificates: ClientAuthCertificate[];
  associations: OriginPullHostname[];
}

// ---- mTLS client certificates (`/api/zones/:zoneId/client-certificates`) --------------------------

/** Fifteen years, the longest Cloudflare's own CAs issue for. */
export const CLIENT_CERTIFICATE_MAX_DAYS = 5475;
const ClientValidity = z.number().int().min(1).max(CLIENT_CERTIFICATE_MAX_DAYS);
/** Cloudflare's managed CA takes a common name of any shape; keep it printable and short. */
const CommonName = z.string().trim().min(1).max(64).regex(...pattern('printableAscii'));

export const ClientCertificateCreateSchema = z.union([
  // FlareHub makes the key and the CSR; the key is returned once.
  z.object({ commonName: CommonName, keyType: z.enum(['rsa', 'ecc']).default('rsa'), validityDays: ClientValidity }).strict(),
  // The caller keeps its own key and sends only the CSR.
  z.object({ csr: z.string().trim().min(1).max(16_384).regex(/-----BEGIN (NEW )?CERTIFICATE REQUEST-----/, 'Not a PEM certificate request'), validityDays: ClientValidity }).strict(),
]);
export type ClientCertificateInput = z.input<typeof ClientCertificateCreateSchema>;

export const ClientCertificateHostnamesSchema = z
  .object({
    hostnames: z.array(z.string().trim().toLowerCase().max(253).regex(...pattern('wildcardHostname'))).max(500),
  })
  .strict()
  .refine((body) => new Set(body.hostnames).size === body.hostnames.length, 'Each hostname may appear once');

export interface ClientCertificate {
  id: string;
  commonName: string | null;
  organization: string | null;
  certificateAuthority: string | null;
  /** `active`, `pending_revocation`, `pending_reactivation` or `revoked`. */
  status: string;
  issuedOn: string | null;
  expiresOn: string | null;
  validityDays: number | null;
  serialNumber: string | null;
  fingerprintSha256: string | null;
  /** Public: the certificate is what the client presents. */
  pem: string | null;
}

export interface ClientCertificateList {
  zone: { name: string; plan: PlanTier };
  certificates: ClientCertificate[];
  /** Hostnames on which Cloudflare asks for a client certificate; null when Cloudflare would not say. */
  hostnames: string[] | null;
}

/** `privateKey` is set only when FlareHub made the key; it is shown once and kept nowhere. */
export interface IssuedClientCertificate {
  certificate: ClientCertificate;
  privateKey: string | null;
}

// ---- Origin CA certificates (`/api/zones/:zoneId/origin-certificates`) ----------------------------

/** The validity periods Origin CA offers, 7 days to 15 years. */
export const ORIGIN_VALIDITY_DAYS = [7, 30, 90, 365, 730, 1095, 5475] as const;

export const OriginCertificateCreateSchema = z
  .object({
    hostnames: z.array(z.string().trim().toLowerCase().regex(...pattern('wildcardHostname'))).min(1).max(100),
    keyType: z.enum(['rsa', 'ecc']).default('rsa'),
    validityDays: z.union(ORIGIN_VALIDITY_DAYS.map((days) => z.literal(days))).default(5475),
  })
  .strict();
export type OriginCertificateInput = z.input<typeof OriginCertificateCreateSchema>;

export interface OriginCertificate {
  id: string;
  hostnames: string[];
  expiresOn: string | null;
  /** `rsa`, `ecc`, or Cloudflare's own name for anything else (keyless). */
  keyType: string | null;
  validityDays: number | null;
}

export interface OriginCertificateList {
  zone: { name: string };
  certificates: OriginCertificate[];
}

/** What issuing returns, once: the certificate and the private key made for it. Neither is stored by FlareHub. */
export interface IssuedOriginCertificate {
  certificate: OriginCertificate;
  pem: string;
  privateKey: string;
}
