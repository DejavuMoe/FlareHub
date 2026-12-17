import { z } from 'zod';

/**
 * Zaraz (`/zones/{zone_id}/settings/zaraz/*`), read-only: the third-party tools a zone loads at the edge, the triggers
 * that fire them, the general settings and the publish history. Values that can hold credentials (variable values,
 * tool settings, the debug key) are never passed on: tools show which settings they have, not what is in them.
 */

export const ZARAZ_WORKFLOWS = ['realtime', 'preview'] as const;
export type ZarazWorkflow = (typeof ZARAZ_WORKFLOWS)[number];

export interface ZarazToolAction {
  id: string;
  actionType: string;
  /** Trigger names (ids when the trigger is gone). */
  firingTriggers: string[];
  blockingTriggers: string[];
}

export interface ZarazTool {
  id: string;
  name: string;
  /** The Managed Component, such as `google-analytics_v4`; a Worker's name for a custom one. */
  component: string;
  type: 'component' | 'custom-mc' | string;
  enabled: boolean;
  defaultPurpose: string | null;
  /** Names of the settings the tool has, without their values. */
  settingNames: string[];
  permissions: string[];
  blockingTriggers: string[];
  actions: ZarazToolAction[];
}

/**
 * One rule of a trigger: `kind` is `match` (a variable compared with a value) or a listener (`clickListener`, `timer`,
 * `formSubmission`, `variableMatch`, `scrollDepth`, `elementVisibility`); `detail` is its technical part, such as
 * "{{ system.page.url.pathname }} STARTS_WITH /checkout" or "#buy (css)".
 */
export interface ZarazRule {
  kind: string;
  detail: string;
}

export interface ZarazTrigger {
  id: string;
  name: string;
  description: string;
  /** `pageload` for the built-in Pageview trigger. */
  system: string | null;
  loadRules: ZarazRule[];
  excludeRules: ZarazRule[];
}

export interface ZarazVariable {
  id: string;
  name: string;
  /** `string`, `secret` or `worker`; the value is never shown. */
  type: string;
}

export interface ZarazSettings {
  autoInjectScript: boolean;
  dataLayer: boolean;
  historyChange: boolean;
  ecommerce: boolean;
  injectIframes: boolean;
  hideIpAddress: boolean;
  hideQueryParams: boolean;
  hideUserAgent: boolean;
  hideExternalReferer: boolean;
  cookieDomain: string | null;
  botScoreThreshold: number | null;
  /** The Worker that edits the Zaraz context, if any. */
  contextEnricher: string | null;
  consentEnabled: boolean;
  consentPurposes: number;
  monitoringEnabled: boolean;
}

export interface ZarazConfigView {
  zarazVersion: number | null;
  tools: ZarazTool[];
  triggers: ZarazTrigger[];
  variables: ZarazVariable[];
  settings: ZarazSettings;
}

export interface ZarazHistoryEntry {
  id: number;
  description: string;
  userId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ZarazOverview {
  /** False when Zaraz was never set up on the zone: no tools and nothing published. */
  configured: boolean;
  workflow: ZarazWorkflow | null;
  config: ZarazConfigView | null;
  /** Newest first. */
  history: ZarazHistoryEntry[];
  /** More versions exist than were loaded. */
  historyTruncated: boolean;
}

/** A field that changed; `from`/`to` are left out when the value may be secret (tool settings, variable values). */
export interface ZarazFieldChange {
  field: string;
  from?: string;
  to?: string;
}

/** One change between two published versions. */
export interface ZarazChange {
  area: 'tool' | 'trigger' | 'variable' | 'setting';
  kind: 'added' | 'removed' | 'changed';
  name: string;
  fields: ZarazFieldChange[];
}

export interface ZarazDiff {
  from: ZarazHistoryEntry;
  to: ZarazHistoryEntry;
  changes: ZarazChange[];
}

export const ZarazDiffQuerySchema = z.object({
  from: z.coerce.number().int().min(0),
  to: z.coerce.number().int().min(0),
}).strict().refine((query) => query.from !== query.to, { message: 'Pick two different versions', path: ['to'] });
