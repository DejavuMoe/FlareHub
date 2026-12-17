import type { DemoAccountKey, DemoZone } from './data';
import { hex } from './util';

/**
 * Seed data of the Email Sending fake, kept apart from the handlers so the DNS fake can seed the records the
 * subdomains publish (and FlareHub's DNS cache then holds them from the first sync).
 *
 * Northwind sends from `mail.northwind.example` (every record published and locked: ready) and has just added
 * `orders.northwind-shop.example`, whose DKIM key is not in the zone yet. Aurora is entitled but sends from
 * nowhere; Kite Labs has no Email Sending at all.
 */

export interface SendingSeed {
  zone: string;
  name: string;
  ageDays: number;
  previewEnabled: boolean;
  dropSuppressedRecipients: boolean;
  /** Kinds of required record left out of the zone. */
  missing: RecordKind[];
}

export type RecordKind = 'mx' | 'spf' | 'dkim' | 'dmarc';

export const SENDING_SEEDS: SendingSeed[] = [
  { zone: 'northwind.example', name: 'mail.northwind.example', ageDays: 120, previewEnabled: true, dropSuppressedRecipients: true, missing: [] },
  { zone: 'northwind-shop.example', name: 'orders.northwind-shop.example', ageDays: 2, previewEnabled: false, dropSuppressedRecipients: false, missing: ['dkim'] },
];

/** Accounts that may use Email Sending. */
export const SENDING_ACCOUNTS: DemoAccountKey[] = ['northwind', 'aurora'];

export const DKIM_SELECTOR = 'cf-bounce';
export const returnPath = (name: string) => `cf-bounce.${name.replace(/^\*\./, '')}`;

/** Deterministic base64 blob shaped like an RSA public key (not a real key). */
function dkimKey(seed: string): string {
  const body = Buffer.from(hex(`sending-dkim:${seed}`, 540), 'hex').toString('base64');
  return `v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA${body}IDAQAB`;
}

export interface WantedRecord {
  kind: RecordKind;
  type: 'MX' | 'TXT';
  /** Fully qualified. */
  name: string;
  /** TXT content unquoted. */
  content: string;
  priority?: number;
  ttl: number;
}

/** The records a sending subdomain needs: bounce MX and SPF on the return path, its DKIM key, a DMARC policy. */
export function sendingRecords(name: string): WantedRecord[] {
  const base = name.replace(/^\*\./, '');
  return [
    { kind: 'mx', type: 'MX', name: returnPath(base), content: 'route1.mx.cloudflare.net', priority: 10, ttl: 1 },
    { kind: 'spf', type: 'TXT', name: returnPath(base), content: 'v=spf1 include:_spf.mx.cloudflare.net ~all', ttl: 1 },
    { kind: 'dkim', type: 'TXT', name: `${DKIM_SELECTOR}._domainkey.${base}`, content: dkimKey(base), ttl: 1 },
    { kind: 'dmarc', type: 'TXT', name: `_dmarc.${base}`, content: 'v=DMARC1; p=reject; adkim=r; aspf=r', ttl: 1 },
  ];
}

/** DNS seeds (in the DNS fake's tuple shape) for the subdomains of a zone. */
export function emailSendingSeeds(zone: DemoZone): Array<[string, string, string, { priority?: number; comment?: string }]> {
  return SENDING_SEEDS.filter((seed) => seed.zone === zone.name).flatMap((seed) => sendingRecords(seed.name)
    .filter((record) => !seed.missing.includes(record.kind))
    .map((record): [string, string, string, { priority?: number; comment?: string }] => [
      record.type, record.name, record.type === 'TXT' ? `"${record.content}"` : record.content,
      { ...(record.priority !== undefined ? { priority: record.priority } : {}), comment: 'Email Sending' },
    ]));
}

export interface SuppressionSeed {
  email: string;
  reason: string;
  scope: { type: 'account' } | { type: 'sending_domain'; value: string };
  ageDays: number;
  /** Days from now; omitted for a permanent suppression. */
  expiresInDays?: number;
  note?: string;
  readOnly?: boolean;
}

export const SUPPRESSION_SEEDS: Partial<Record<DemoAccountKey, SuppressionSeed[]>> = {
  northwind: [
    { email: 'm.okafor@customer-mail.example', reason: 'complaint', scope: { type: 'sending_domain', value: 'orders.northwind-shop.example' }, ageDays: 1 },
    { email: 'inbox-full@retail-partner.example', reason: 'soft_bounce', scope: { type: 'sending_domain', value: 'mail.northwind.example' }, ageDays: 3, expiresInDays: 4 },
    { email: 'info@northwnid-typo.example', reason: 'hard_bounce', scope: { type: 'account' }, ageDays: 9 },
    { email: 'k.tanaka@customer-mail.example', reason: 'complaint', scope: { type: 'account' }, ageDays: 12 },
    { email: 'qa-seed@northwind.example', reason: 'manual', scope: { type: 'sending_domain', value: 'mail.northwind.example' }, ageDays: 21, expiresInDays: 30, note: 'Test inbox: never mail it from production' },
    { email: 'j.alvarez@oldmail.example', reason: 'hard_bounce', scope: { type: 'sending_domain', value: 'mail.northwind.example' }, ageDays: 40 },
    { email: 'procurement@defunct-supplier.example', reason: 'hard_bounce', scope: { type: 'account' }, ageDays: 75 },
    { email: 'legal-hold@northwind.example', reason: 'manual', scope: { type: 'account' }, ageDays: 200, note: 'Legal asked us to stop all automated mail to this mailbox' },
    { email: 'abuse@blocked-sender.example', reason: 'policy', scope: { type: 'account' }, ageDays: 300, readOnly: true },
  ],
  aurora: [
    { email: 'studio-old@aurora-studio.example', reason: 'hard_bounce', scope: { type: 'account' }, ageDays: 18 },
    { email: 'press@magazine.example', reason: 'manual', scope: { type: 'account' }, ageDays: 60, note: 'Asked to be removed from launch announcements' },
  ],
};
