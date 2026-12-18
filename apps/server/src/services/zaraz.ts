import type {
  ZarazChange, ZarazConfigView, ZarazDiff, ZarazFieldChange, ZarazHistoryEntry, ZarazOverview, ZarazRule, ZarazSettings, ZarazTool, ZarazTrigger,
  ZarazVariable, ZarazWorkflow,
} from '@flarehub/shared';
import { ZARAZ_WORKFLOWS } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import type { ZoneContext } from './zone-context';

/**
 * Zaraz, read-only (`/zones/{zone_id}/settings/zaraz/*`): the published configuration summarised (tools, triggers,
 * variables, settings), the workflow and the publish history, plus a summary of what changed between two versions.
 * Nothing that may hold a credential leaves this module: variable values, tool settings values and the debug key
 * are dropped; a change to one is reported by name only.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const text = (value: unknown) => (typeof value === 'string' ? value : '');
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {});
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []);
const raws = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter((item): item is Raw => Boolean(item) && typeof item === 'object') : []);

const HISTORY_LIMIT = 50;
const zarazPath = (ctx: ZoneContext, suffix: string) => `/zones/${ctx.zone.cfZoneId}/settings/zaraz${suffix}`;

// =======================================================================================
// Configuration summary
// =======================================================================================

function describeRule(raw: Raw): ZarazRule {
  const settings = obj(raw.settings);
  switch (raw.action) {
    case 'clickListener': return { kind: 'clickListener', detail: `${text(settings.selector)} (${text(settings.type) || 'css'})` };
    case 'formSubmission': return { kind: 'formSubmission', detail: text(settings.selector) };
    case 'elementVisibility': return { kind: 'elementVisibility', detail: text(settings.selector) };
    case 'scrollDepth': return { kind: 'scrollDepth', detail: text(settings.positions) };
    case 'timer': return { kind: 'timer', detail: `${settings.interval ?? '?'} ms × ${settings.limit || '∞'}` };
    case 'variableMatch': return { kind: 'variableMatch', detail: `${text(settings.variable)} ~ ${text(settings.match)}` };
    default: return { kind: 'match', detail: [text(raw.match), text(raw.op), text(raw.value)].filter(Boolean).join(' ') };
  }
}

function summarizeTriggers(raw: Raw): ZarazTrigger[] {
  return Object.entries(obj(raw.triggers)).map(([id, value]) => {
    const trigger = obj(value);
    return {
      id,
      name: str(trigger.name) ?? id,
      description: text(trigger.description),
      system: str(trigger.system),
      loadRules: raws(trigger.loadRules).map(describeRule),
      excludeRules: raws(trigger.excludeRules).map(describeRule),
    };
  }).sort((a, b) => Number(b.system === 'pageload') - Number(a.system === 'pageload') || a.name.localeCompare(b.name));
}

function summarizeTools(raw: Raw, triggerName: (id: string) => string): ZarazTool[] {
  return Object.entries(obj(raw.tools)).map(([id, value]) => {
    const tool = obj(value);
    const worker = obj(tool.worker);
    // `actions` replaced the deprecated `neoEvents` list; either may be there.
    const actions = Object.keys(obj(tool.actions)).length
      ? Object.entries(obj(tool.actions)).map(([actionId, action]) => ({ actionId, action: obj(action) }))
      : raws(tool.neoEvents).map((action, index) => ({ actionId: String(index + 1), action }));
    return {
      id,
      name: str(tool.name) ?? id,
      component: str(tool.component) ?? str(worker.escapedWorkerName) ?? '',
      type: str(tool.type) ?? 'component',
      enabled: tool.enabled === true,
      defaultPurpose: str(tool.defaultPurpose),
      settingNames: Object.keys(obj(tool.settings)).sort(),
      permissions: strings(tool.permissions),
      blockingTriggers: strings(tool.blockingTriggers).map(triggerName),
      actions: actions.map(({ actionId, action }) => ({
        id: actionId,
        actionType: text(action.actionType) || 'event',
        firingTriggers: strings(action.firingTriggers).map(triggerName),
        blockingTriggers: strings(action.blockingTriggers).map(triggerName),
      })),
    };
  }).sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
}

function summarizeVariables(raw: Raw): ZarazVariable[] {
  return Object.entries(obj(raw.variables)).map(([id, value]) => {
    const variable = obj(value);
    return { id, name: str(variable.name) ?? id, type: str(variable.type) ?? 'string' };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function summarizeSettings(raw: Raw): ZarazSettings {
  const settings = obj(raw.settings);
  const consent = obj(raw.consent);
  const enricher = obj(settings.contextEnricher);
  const purposes = Object.keys(obj(consent.purposesWithTranslations)).length || Object.keys(obj(consent.purposes)).length;
  return {
    autoInjectScript: settings.autoInjectScript === true,
    dataLayer: raw.dataLayer === true,
    historyChange: raw.historyChange === true,
    ecommerce: settings.ecommerce === true,
    injectIframes: settings.injectIframes === true,
    hideIpAddress: settings.hideIPAddress === true,
    hideQueryParams: settings.hideQueryParams === true,
    hideUserAgent: settings.hideUserAgent === true,
    hideExternalReferer: settings.hideExternalReferer === true,
    cookieDomain: str(settings.cookieDomain),
    botScoreThreshold: typeof settings.botScoreThreshold === 'number' ? settings.botScoreThreshold : null,
    contextEnricher: str(enricher.escapedWorkerName),
    consentEnabled: consent.enabled === true,
    consentPurposes: purposes,
    monitoringEnabled: obj(raw.analytics).enabled === true,
  };
}

export function summarizeConfig(value: unknown): ZarazConfigView {
  const raw = obj(value);
  const triggers = summarizeTriggers(raw);
  const names = new Map(triggers.map((trigger) => [trigger.id, trigger.name]));
  const triggerName = (id: string) => names.get(id) ?? id;
  return {
    zarazVersion: typeof raw.zarazVersion === 'number' ? raw.zarazVersion : null,
    tools: summarizeTools(raw, triggerName),
    triggers,
    variables: summarizeVariables(raw),
    settings: summarizeSettings(raw),
  };
}

function serializeEntry(value: unknown): ZarazHistoryEntry | null {
  const raw = obj(value);
  if (typeof raw.id !== 'number') return null;
  return { id: raw.id, description: text(raw.description), userId: text(raw.userId), createdAt: text(raw.createdAt), updatedAt: text(raw.updatedAt) };
}

/** A Zaraz read that Cloudflare answers with 404 (never set up) is "nothing there", not a failure. */
async function optional<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) return null;
    throw err;
  }
}

export async function getZarazOverview(ctx: ZoneContext): Promise<ZarazOverview> {
  const [config, workflow, history] = await Promise.all([
    optional(async () => (await cfFetch<unknown>(ctx.auth, zarazPath(ctx, '/config'), { priority: ctx.priority })).result),
    optional(async () => (await cfFetch<unknown>(ctx.auth, zarazPath(ctx, '/workflow'), { priority: ctx.priority })).result).catch(() => null),
    optional(async () => (await cfFetch<unknown[]>(ctx.auth, zarazPath(ctx, '/history'), {
      priority: ctx.priority, query: { limit: HISTORY_LIMIT, sortField: 'updated_at', sortOrder: 'DESC' },
    })).result),
  ]);
  const view = config && typeof config === 'object' ? summarizeConfig(config) : null;
  const entries = (Array.isArray(history) ? history : []).map(serializeEntry).filter((entry): entry is ZarazHistoryEntry => entry !== null);
  return {
    configured: Boolean(view && (view.tools.length > 0 || entries.length > 0)),
    workflow: (ZARAZ_WORKFLOWS as readonly unknown[]).includes(workflow) ? (workflow as ZarazWorkflow) : null,
    config: view,
    history: entries,
    historyTruncated: entries.length >= HISTORY_LIMIT,
  };
}

// =======================================================================================
// What changed between two versions
// =======================================================================================

const shown = (value: unknown): string => (value === null || value === undefined || value === '' ? '—'
  : typeof value === 'boolean' ? (value ? 'on' : 'off') : Array.isArray(value) ? value.join(', ') || '—' : String(value));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Visible fields that differ, as `from → to`. */
function fieldChanges<T extends object>(before: T, after: T, keys: Array<keyof T & string>): ZarazFieldChange[] {
  return keys.filter((key) => !same(before[key], after[key])).map((key) => ({ field: key, from: shown(before[key]), to: shown(after[key]) }));
}

/** Changes of keyed collections (tools, triggers, variables) by id. */
function collectionChanges<T extends { id: string; name: string }>(
  area: ZarazChange['area'], before: T[], after: T[], compare: (a: T, b: T) => ZarazFieldChange[],
): ZarazChange[] {
  const old = new Map(before.map((item) => [item.id, item]));
  const changes: ZarazChange[] = [];
  for (const item of after) {
    const previous = old.get(item.id);
    if (!previous) changes.push({ area, kind: 'added', name: item.name, fields: [] });
    else {
      const fields = compare(previous, item);
      if (fields.length) changes.push({ area, kind: 'changed', name: item.name, fields });
    }
  }
  const current = new Set(after.map((item) => item.id));
  for (const item of before) if (!current.has(item.id)) changes.push({ area, kind: 'removed', name: item.name, fields: [] });
  return changes;
}

const ruleText = (rules: ZarazRule[]) => rules.map((rule) => `${rule.kind}: ${rule.detail}`);

export function diffConfigs(beforeRaw: unknown, afterRaw: unknown): ZarazChange[] {
  const before = summarizeConfig(beforeRaw);
  const after = summarizeConfig(afterRaw);
  const rawTools = (raw: unknown) => obj(obj(raw).tools);
  const rawVariables = (raw: unknown) => obj(obj(raw).variables);
  const tools = collectionChanges('tool', before.tools, after.tools, (a, b) => {
    const fields = fieldChanges(a, b, ['name', 'enabled', 'component', 'defaultPurpose', 'permissions', 'blockingTriggers']);
    if (!same(a.actions, b.actions)) fields.push({ field: 'actions', from: String(a.actions.length), to: String(b.actions.length) });
    // Setting values may be API keys: the names of the settings that changed, never their values.
    const oldSettings = obj(rawTools(beforeRaw)[a.id]).settings;
    const newSettings = obj(rawTools(afterRaw)[b.id]).settings;
    const keys = [...new Set([...Object.keys(obj(oldSettings)), ...Object.keys(obj(newSettings))])].sort();
    for (const key of keys) if (!same(obj(oldSettings)[key], obj(newSettings)[key])) fields.push({ field: `settings.${key}` });
    return fields;
  });
  const triggers = collectionChanges('trigger', before.triggers, after.triggers, (a, b) => {
    const fields = fieldChanges(a, b, ['name', 'description']);
    if (!same(a.loadRules, b.loadRules)) fields.push({ field: 'loadRules', from: shown(ruleText(a.loadRules)), to: shown(ruleText(b.loadRules)) });
    if (!same(a.excludeRules, b.excludeRules)) fields.push({ field: 'excludeRules', from: shown(ruleText(a.excludeRules)), to: shown(ruleText(b.excludeRules)) });
    return fields;
  });
  const variables = collectionChanges('variable', before.variables, after.variables, (a, b) => {
    const fields = fieldChanges(a, b, ['name', 'type']);
    if (!same(obj(rawVariables(beforeRaw)[a.id]).value, obj(rawVariables(afterRaw)[b.id]).value)) fields.push({ field: 'value' });
    return fields;
  });
  const settingKeys = Object.keys(after.settings) as Array<keyof ZarazSettings & string>;
  const settings = fieldChanges(before.settings, after.settings, settingKeys).map((field): ZarazChange => ({ area: 'setting', kind: 'changed', name: field.field, fields: [field] }));
  if (!same(obj(beforeRaw).debugKey, obj(afterRaw).debugKey)) settings.push({ area: 'setting', kind: 'changed', name: 'debugKey', fields: [{ field: 'debugKey' }] });
  return [...tools, ...triggers, ...variables, ...settings];
}

/** What changed from version `from` to version `to` (usually the one published before it). */
export async function getZarazDiff(ctx: ZoneContext, from: number, to: number): Promise<ZarazDiff> {
  const res = await optional(() => cfFetch<unknown>(ctx.auth, zarazPath(ctx, '/history/configs'), { priority: ctx.priority, query: { ids: [from, to] } }));
  const records = obj(res?.result);
  const older = obj(records[String(from)]);
  const newer = obj(records[String(to)]);
  const fromEntry = serializeEntry(older);
  const toEntry = serializeEntry(newer);
  if (!fromEntry || !toEntry) throw new ApiError(404, 'Zaraz version not found');
  return { from: fromEntry, to: toEntry, changes: diffConfigs(older.config, newer.config) };
}
