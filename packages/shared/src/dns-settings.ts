import { z } from 'zod';
import { formatted, pattern } from './validation';
import type { PlanTier } from './zone-settings';

/**
 * DNS settings of a zone (`/api/zones/:zoneId/dns-settings`, `/transfers`), DNSSEC (`/api/zones/:zoneId/dnssec`) and
 * the account's custom nameservers (`/api/accounts/:accountId/dns/custom-nameservers`).
 */

// ---- DNS settings ---------------------------------------------------------------------------------

export const NAMESERVER_TYPES = ['cloudflare.standard', 'cloudflare.advanced', 'custom.account', 'custom.zone'] as const;
export type NameserverType = (typeof NAMESERVER_TYPES)[number];

/** A DNS name; the SOA `rname` is one too, with the mailbox's local part as its first label. */
const dnsName = z.string().trim().toLowerCase().regex(...pattern('dnsName'));
const seconds = (min: number, max: number) => z.number().int().min(min).max(max);

export const SoaSchema = z.object({
  mname: dnsName.nullable(),
  rname: dnsName,
  refresh: seconds(600, 86400),
  retry: seconds(600, 86400),
  expire: seconds(86400, 2419200),
  minTtl: seconds(60, 86400),
  ttl: seconds(300, 86400),
}).partial().strict();

export const DnsSettingsPatchSchema = z.object({
  flattenAllCnames: z.boolean().optional(),
  multiProvider: z.boolean().optional(),
  secondaryOverrides: z.boolean().optional(),
  nsTtl: seconds(30, 86400).optional(),
  soa: SoaSchema.optional(),
  nameservers: z.object({ type: z.enum(NAMESERVER_TYPES), nsSet: z.number().int().min(1).max(5).optional() }).strict().optional(),
}).strict().refine((body) => Object.keys(body).length > 0, 'Nothing to change');
export type DnsSettingsPatch = z.input<typeof DnsSettingsPatchSchema>;

export interface SoaRecord {
  mname: string | null;
  rname: string | null;
  refresh: number | null;
  retry: number | null;
  expire: number | null;
  minTtl: number | null;
  ttl: number | null;
}

export interface DnsSettings {
  flattenAllCnames: boolean;
  multiProvider: boolean;
  nsTtl: number;
  secondaryOverrides: boolean;
  foundationDns: boolean;
  zoneMode: string;
  /** `type` is one of NAMESERVER_TYPES, or whatever newer type Cloudflare reports. */
  nameservers: { type: string; nsSet: number | null };
  soa: SoaRecord;
}

/** An account custom nameserver, with the addresses to register as glue records at the registrar. */
export interface CustomNameserver {
  name: string;
  set: number;
  status: string | null;
  /** A / AAAA addresses to register as glue records at the registrar. */
  addresses: string[];
}

export interface DnsSettingsView {
  zone: { name: string; plan: PlanTier; type: string; accountId: string };
  /** DNS write access on the zone's account: custom nameservers belong to the account. */
  canManageNameservers: boolean;
  settings: DnsSettings;
  nameServers: string[];
  vanityNameServers: string[];
  /** Account custom nameservers; null when the token cannot read them. */
  customNameservers: CustomNameserver[] | null;
}

export interface DnsSettingsUpdateResult {
  settings: DnsSettings;
  changed: boolean;
}

/** A transfer peer: its TSIG key by name and algorithm only, never the secret. */
export interface TransferPeer {
  id: string;
  name: string | null;
  ip: string | null;
  port: number | null;
  ixfr: boolean;
  tsig: { name: string | null; algorithm: string | null } | null;
}

/** Secondary DNS zone transfers; a direction that is not set up is null. */
export interface ZoneTransfers {
  incoming: {
    peers: TransferPeer[];
    autoRefreshSeconds: number | null;
    soaSerial: number | null;
    checkedAt: string | null;
    modifiedAt: string | null;
  } | null;
  outgoing: {
    peers: TransferPeer[];
    status: string | null;
    soaSerial: number | null;
    checkedAt: string | null;
    lastTransferredAt: string | null;
  } | null;
  /** Part of it could not be read with this API token. */
  denied: boolean;
}

// ---- Account custom nameservers -------------------------------------------------------------------

export const CustomNameserverCreateSchema = z.object({
  name: z.string().trim().toLowerCase().transform((v) => v.replace(/\.$/, '')).pipe(formatted('hostname')),
  set: z.number().int().min(1).max(5).default(1),
}).strict();
export type CustomNameserverInput = z.input<typeof CustomNameserverCreateSchema>;

// ---- DNSSEC -----------------------------------------------------------------------------------------

export const DnssecPatchSchema = z.object({
  status: z.enum(['active', 'disabled']).optional(),
  dnssec_multi_signer: z.boolean().optional(),
  dnssec_presigned: z.boolean().optional(),
  dnssec_use_nsec3: z.boolean().optional(),
}).strict().refine((body) => Object.keys(body).length > 0, 'Provide at least one DNSSEC setting');
export type DnssecPatch = z.input<typeof DnssecPatchSchema>;

/** `active`, `pending`, `disabled`, `pending-disabled`, `error`, or a newer status. */
export type DnssecStatus = string;

/** The zone's DNSSEC as Cloudflare returns it; `GET`/`PATCH …/dnssec` answer `{ dnssec }`. */
export interface DnssecState {
  status: DnssecStatus;
  ds?: string | null;
  digest?: string | null;
  digest_type?: string | null;
  digest_algorithm?: string | null;
  algorithm?: string | null;
  key_tag?: number | null;
  key_type?: string | null;
  flags?: number | null;
  public_key?: string | null;
  modified_on?: string | null;
  dnssec_multi_signer?: boolean;
  dnssec_presigned?: boolean;
  dnssec_use_nsec3?: boolean;
}
