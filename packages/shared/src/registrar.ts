import { z } from 'zod';
import { FORMATS } from './validation';

/**
 * Domains registered with Cloudflare Registrar (`/accounts/{account_id}/registrar/registrations`): when each one
 * expires, whether Cloudflare renews it, and its transfer lock and WHOIS privacy. Cloudflare's API changes only
 * `auto_renew`; the lock and privacy are shown as they are, and changed in the Cloudflare dashboard.
 */

export const REGISTRATION_STATUSES = [
  'active', 'registration_pending', 'transfer_pending', 'expired', 'suspended', 'redemption_period', 'pending_delete',
] as const;
export type RegistrationStatus = (typeof REGISTRATION_STATUSES)[number];

/** `redaction`: the registrant's personal data is withheld from public WHOIS / RDAP. */
export const REGISTRAR_PRIVACY_MODES = ['off', 'redaction'] as const;
export type RegistrarPrivacyMode = (typeof REGISTRAR_PRIVACY_MODES)[number];

/**
 * Days before expiry at which FlareHub reminds the people who can see the account, once per domain, threshold and
 * expiry date. The first is also the "expires soon" window on the page, the last the "urgent" one.
 */
export const REGISTRAR_REMINDER_DAYS = [30, 7] as const;
export type RegistrarReminderStage = (typeof REGISTRAR_REMINDER_DAYS)[number];
export const REGISTRAR_SOON_DAYS = REGISTRAR_REMINDER_DAYS[0];
export const REGISTRAR_URGENT_DAYS = REGISTRAR_REMINDER_DAYS[REGISTRAR_REMINDER_DAYS.length - 1]!;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The tightest reminder threshold a domain expiring at `expiresAt` is within, or null (far off, or already past). */
export function registrarReminderStage(expiresAt: number | null, now: number): RegistrarReminderStage | null {
  if (expiresAt === null || !Number.isFinite(expiresAt) || expiresAt <= now) return null;
  let stage: RegistrarReminderStage | null = null;
  for (const days of REGISTRAR_REMINDER_DAYS) if (expiresAt - now <= days * DAY_MS) stage = days;
  return stage;
}

/** Whole days until `expiresAt`, rounded up (a domain expiring in 3 hours expires "in 1 day"); negative once past. */
export function daysUntil(expiresAt: number, now: number): number {
  return Math.ceil((expiresAt - now) / DAY_MS);
}

/** A registered domain name, as it appears in the Registrar path. */
export const RegistrarDomainSchema = z.string().trim().toLowerCase().regex(FORMATS.hostname, { message: 'Enter a domain name such as example.com' });

/** The one change Cloudflare's Registrar API accepts. Turning it on lets Cloudflare charge the renewal. */
export const UpdateRegistrationSchema = z.object({ autoRenew: z.boolean() }).strict();
export type UpdateRegistrationInput = z.input<typeof UpdateRegistrationSchema>;

/** The FlareHub zone of the same name in the same account, when there is one. */
export interface RegistrationZone {
  cfZoneId: string;
  status: string;
  /** The Cloudflare name servers assigned to the zone. */
  nameServers: string[];
}

export interface Registration {
  domainName: string;
  status: RegistrationStatus;
  createdAt: string | null;
  /** Null only while a registration or transfer is pending. */
  expiresAt: string | null;
  autoRenew: boolean;
  /** Transfer lock: while on, the domain cannot be moved to another registrar. */
  locked: boolean;
  privacyMode: RegistrarPrivacyMode;
  zone: RegistrationZone | null;
}

/** States of Cloudflare's asynchronous update workflow. */
export const REGISTRAR_WORKFLOW_STATES = ['pending', 'in_progress', 'action_required', 'blocked', 'succeeded', 'failed'] as const;
export type RegistrarWorkflowState = (typeof REGISTRAR_WORKFLOW_STATES)[number];

export interface RegistrarWorkflow {
  state: RegistrarWorkflowState;
  completed: boolean;
  error: string | null;
}

/** After a change: the registration as it is now, and whether the registry has yet to confirm it. */
export interface RegistrationUpdate {
  registration: Registration;
  pending: boolean;
}
