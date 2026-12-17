import type {
  FieldIssue, GatewayApplication, GatewayBlockPage, GatewayCatalog, GatewayCategory, GatewayList, GatewayListItem,
  GatewayListType, GatewayLocation, GatewayRule, GatewayRuleSettings, GatewaySettings, GatewayStatus,
} from '@flarehub/shared';
import {
  GATEWAY_ACTION_SETTINGS, GATEWAY_EDITABLE_LIST_TYPES, GATEWAY_LIST_TYPES, GATEWAY_SETTING_KEYS, GatewayLocationSchema, GatewayRuleSchema,
  GatewaySettingsPatchSchema, PatchGatewayListItemsSchema, ReorderGatewayRulesSchema, UpdateGatewayListSchema, CreateGatewayListSchema,
  isGatewayListValue, normalizeGatewayListValue,
} from '@flarehub/shared';
import type { z } from 'zod';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { productRefusal } from './ai-common';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Cloudflare Zero Trust Gateway (`/accounts/{account_id}/gateway/…`): DNS, network and HTTP policies, the lists they
 * match against, DNS locations and the account settings. Edits change only what the editor owns: a rule keeps its
 * identity and device posture expressions, schedule, expiration and every rule setting the editor does not show; a
 * location keeps its endpoints and TTL cap; the settings keep every collection the page leaves alone.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' ? value : '');
const strOrNull = (value: unknown) => (typeof value === 'string' && value ? value : null);
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : {});
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const gw = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/gateway${suffix}`);
const enc = encodeURIComponent;
const FILTER_NAMES: Record<string, string> = { dns: 'DNS', l4: 'network', http: 'HTTP' };

/** Cloudflare's 404 becomes FlareHub's, with a name for the thing that is missing. */
async function readOne(ctx: AccountContext, path: string, what: string): Promise<Raw> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, path, { priority: ctx.priority });
    if (res.result && typeof res.result === 'object') return res.result as Raw;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, `${what} not found`);
    throw err;
  }
  throw new ApiError(404, `${what} not found`);
}

const results = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter((item): item is Raw => Boolean(item) && typeof item === 'object') : []);

// =======================================================================================
// Availability
// =======================================================================================

/** Whether the account has Zero Trust: a refusal is a state of the account, not an error. */
export async function gatewayStatus(ctx: AccountContext): Promise<GatewayStatus> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, gw(ctx), { priority: ctx.priority });
    const r = obj(res.result);
    return { available: true, gatewayTag: strOrNull(r.gateway_tag), providerName: strOrNull(r.provider_name) };
  } catch (err) {
    const refusal = productRefusal(err);
    if (refusal) return refusal;
    throw err;
  }
}

// =======================================================================================
// Rules
// =======================================================================================

function ruleSettingsOf(raw: Raw): { settings: GatewayRuleSettings; other: string[] } {
  const s = obj(raw.rule_settings);
  const settings: GatewayRuleSettings = {};
  if (typeof s.block_page_enabled === 'boolean') settings.blockPageEnabled = s.block_page_enabled;
  if (str(s.block_reason)) settings.blockReason = str(s.block_reason);
  if (Array.isArray(s.override_ips) && s.override_ips.length) settings.overrideIps = s.override_ips.filter((ip): ip is string => typeof ip === 'string');
  if (str(s.override_host)) settings.overrideHost = str(s.override_host);
  const l4 = obj(s.l4override);
  if (str(l4.ip)) settings.l4override = { ip: str(l4.ip), port: typeof l4.port === 'number' ? l4.port : 0 };
  const redirect = obj(s.redirect);
  if (str(redirect.target_uri)) {
    settings.redirect = { targetUri: str(redirect.target_uri), preservePathAndQuery: redirect.preserve_path_and_query === true, includeContext: redirect.include_context === true };
  }
  const blockPage = obj(s.block_page);
  if (str(blockPage.target_uri)) settings.blockPage = { targetUri: str(blockPage.target_uri), includeContext: blockPage.include_context === true };
  const owned = new Set(Object.values(GATEWAY_SETTING_KEYS));
  const meaningful = (value: unknown) => value !== null && value !== undefined && value !== false && value !== ''
    && !(Array.isArray(value) && !value.length) && !(typeof value === 'object' && !Array.isArray(value) && !Object.keys(value as Raw).length);
  const other = Object.entries(s).filter(([key, value]) => !owned.has(key) && meaningful(value)).map(([key]) => key).sort();
  return { settings, other };
}

export function serializeRule(raw: unknown): GatewayRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = strOrNull(r.id);
  if (!id) return null;
  const filters = Array.isArray(r.filters) ? r.filters.filter((f): f is string => typeof f === 'string') : [];
  const { settings, other } = ruleSettingsOf(r);
  const schedule = obj(r.schedule);
  return {
    id,
    name: str(r.name) || id,
    description: str(r.description),
    action: str(r.action),
    enabled: r.enabled === true,
    filter: filters[0] ?? '',
    precedence: typeof r.precedence === 'number' ? r.precedence : 0,
    traffic: str(r.traffic),
    identity: str(r.identity),
    devicePosture: str(r.device_posture),
    settings,
    otherSettings: other,
    scheduled: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].some((day) => str(schedule[day])),
    readOnly: r.read_only === true,
    warning: strOrNull(r.warning_status),
    createdAt: strOrNull(r.created_at),
    updatedAt: strOrNull(r.updated_at),
  };
}

const byPrecedence = (a: GatewayRule, b: GatewayRule) => a.precedence - b.precedence || a.name.localeCompare(b.name);

/** Every rule of the account in precedence order (Cloudflare does not page this list). */
export async function listRules(ctx: AccountContext): Promise<GatewayRule[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, gw(ctx, '/rules'), { priority: ctx.priority, query: { order_by: 'precedence', direction: 'asc' } });
  return results(res.result).map(serializeRule).filter((rule): rule is GatewayRule => rule !== null).sort(byPrecedence);
}

const readRule = (ctx: AccountContext, id: string) => readOne(ctx, gw(ctx, `/rules/${enc(id)}`), 'Gateway rule');

export async function getRule(ctx: AccountContext, id: string): Promise<GatewayRule> {
  const rule = serializeRule(await readRule(ctx, id));
  if (!rule) throw new ApiError(404, 'Gateway rule not found');
  return rule;
}

type RuleValues = z.output<typeof GatewayRuleSchema>;

/** The rule's `rule_settings`: the editor's settings for the action, over everything else the rule had. */
function mergedSettings(current: Raw, rule: RuleValues): Raw {
  const merged: Raw = { ...current };
  for (const key of Object.values(GATEWAY_SETTING_KEYS)) delete merged[key];
  const allowed = new Set(GATEWAY_ACTION_SETTINGS[`${rule.filter}:${rule.action}`] ?? []);
  const s = rule.settings;
  if (allowed.has('blockPageEnabled') && s.blockPageEnabled !== undefined) merged.block_page_enabled = s.blockPageEnabled;
  if (allowed.has('blockReason') && s.blockReason) merged.block_reason = s.blockReason;
  if (allowed.has('overrideIps') && s.overrideIps?.length) merged.override_ips = s.overrideIps;
  if (allowed.has('overrideHost') && s.overrideHost) merged.override_host = s.overrideHost;
  if (allowed.has('l4override') && s.l4override) merged.l4override = { ip: s.l4override.ip, port: s.l4override.port };
  if (allowed.has('redirect') && s.redirect) {
    merged.redirect = { target_uri: s.redirect.targetUri, preserve_path_and_query: s.redirect.preservePathAndQuery, include_context: s.redirect.includeContext };
  }
  if (allowed.has('blockPage') && s.blockPage) merged.block_page = { target_uri: s.blockPage.targetUri, include_context: s.blockPage.includeContext };
  return merged;
}

function ruleBody(rule: RuleValues, current: Raw, precedence: number): Raw {
  const body: Raw = {
    name: rule.name,
    description: rule.description,
    action: rule.action,
    enabled: rule.enabled,
    filters: [rule.filter],
    precedence,
    traffic: rule.traffic,
    identity: rule.identity ?? str(current.identity),
    device_posture: rule.devicePosture ?? str(current.device_posture),
    rule_settings: mergedSettings(obj(current.rule_settings), rule),
  };
  // A DNS schedule and an expiration stay as they were (the read-only `expired` flag is Cloudflare's to set).
  if (current.schedule && typeof current.schedule === 'object') body.schedule = current.schedule;
  const expiration = obj(current.expiration);
  if (Object.keys(expiration).length) {
    const { expired: _expired, ...rest } = expiration;
    body.expiration = rest;
  }
  return body;
}

/** A new rule runs after every rule its filter has. */
export async function createRule(ctx: AccountContext, actor: Actor, input: z.input<typeof GatewayRuleSchema>): Promise<GatewayRule> {
  const rule = GatewayRuleSchema.parse(input);
  const existing = await listRules(ctx);
  const precedence = Math.max(0, ...existing.map((other) => other.precedence)) + 1000;
  return auditedWrite(
    { actor, action: 'gateway.rule.create', targetScope: scope(ctx), summary: `Created ${FILTER_NAMES[rule.filter]} Gateway rule "${rule.name}" (${rule.action}${rule.enabled ? '' : ', disabled'})`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, gw(ctx, '/rules'), { priority: ctx.priority, method: 'POST', body: ruleBody(rule, {}, precedence) });
      const created = serializeRule(res.result);
      if (!created) throw new ApiError(502, 'Cloudflare did not return the new rule');
      return created;
    }
  );
}

function refuseShared(raw: Raw) {
  if (raw.read_only === true) throw new ApiError(409, 'This rule is shared from another account and cannot be changed here');
}

/** PUT replaces the rule: what the editor does not own is sent back as it was. The filter of a rule is fixed. */
export async function updateRule(ctx: AccountContext, actor: Actor, id: string, input: z.input<typeof GatewayRuleSchema>): Promise<GatewayRule> {
  const rule = GatewayRuleSchema.parse(input);
  const raw = await readRule(ctx, id);
  const current = serializeRule(raw);
  if (!current) throw new ApiError(404, 'Gateway rule not found');
  refuseShared(raw);
  if (current.filter !== rule.filter) {
    throw new ApiError(400, 'The filter of a rule cannot change', { issues: [{ path: 'filter', code: 'custom', message: 'The filter of a rule cannot change' }] });
  }
  const changes = [
    rule.name !== current.name && `name "${rule.name}"`,
    rule.action !== current.action && `action ${rule.action}`,
    rule.enabled !== current.enabled && (rule.enabled ? 'enabled' : 'disabled'),
    rule.traffic !== current.traffic && 'traffic expression',
    rule.identity !== undefined && rule.identity !== current.identity && 'identity expression',
    rule.devicePosture !== undefined && rule.devicePosture !== current.devicePosture && 'device posture expression',
    rule.description !== current.description && 'description',
  ].filter(Boolean).join('; ') || 'settings';
  return auditedWrite(
    { actor, action: 'gateway.rule.update', targetScope: scope(ctx), summary: `${FILTER_NAMES[current.filter] ?? current.filter} Gateway rule "${current.name}": ${changes}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, gw(ctx, `/rules/${enc(id)}`), { priority: ctx.priority, method: 'PUT', body: ruleBody(rule, raw, current.precedence) });
      return serializeRule(res.result) ?? current;
    }
  );
}

export async function toggleRule(ctx: AccountContext, actor: Actor, id: string, enabled: boolean): Promise<GatewayRule> {
  const raw = await readRule(ctx, id);
  const current = serializeRule(raw);
  if (!current) throw new ApiError(404, 'Gateway rule not found');
  refuseShared(raw);
  return auditedWrite(
    { actor, action: 'gateway.rule.toggle', targetScope: scope(ctx), summary: `${enabled ? 'Enabled' : 'Disabled'} ${FILTER_NAMES[current.filter] ?? current.filter} Gateway rule "${current.name}"`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, gw(ctx, `/rules/${enc(id)}`), { priority: ctx.priority, method: 'PATCH', body: { enabled } });
      return serializeRule(res.result) ?? { ...current, enabled };
    }
  );
}

/**
 * Puts one filter's rules in the given order. The filter keeps the precedence values it already uses, handed out in
 * the new order, so rules of the other filters keep their place; only the rules that move are sent.
 */
export async function reorderRules(ctx: AccountContext, actor: Actor, input: z.input<typeof ReorderGatewayRulesSchema>): Promise<GatewayRule[]> {
  const { filter, ids } = ReorderGatewayRulesSchema.parse(input);
  const rules = await listRules(ctx);
  const ofFilter = rules.filter((rule) => rule.filter === filter);
  const known = new Set(ofFilter.map((rule) => rule.id));
  if (ids.length !== ofFilter.length || ids.some((id) => !known.has(id))) {
    throw new ApiError(409, `The ${FILTER_NAMES[filter]} rules changed meanwhile; reload them and try again`);
  }
  const slots = ofFilter.map((rule) => rule.precedence).sort((a, b) => a - b);
  // Equal precedence values cannot express an order: spread them out from the first.
  for (let index = 1; index < slots.length; index++) if (slots[index]! <= slots[index - 1]!) slots[index] = slots[index - 1]! + 1;
  const byId = new Map(ofFilter.map((rule) => [rule.id, rule]));
  const changes = ids.map((id, index) => ({ id, precedence: slots[index]! })).filter((change) => byId.get(change.id)!.precedence !== change.precedence);
  if (!changes.length) return rules;
  if (changes.some((change) => byId.get(change.id)!.readOnly)) {
    throw new ApiError(409, 'A rule shared from another account cannot move');
  }
  const names = ids.map((id) => `"${byId.get(id)!.name}"`).join(', ');
  return auditedWrite(
    { actor, action: 'gateway.rule.reorder', targetScope: scope(ctx), summary: `Reordered ${FILTER_NAMES[filter]} Gateway rules: ${names}`.slice(0, 900), secret: ctx.auth.secret },
    async () => {
      await cfFetch(ctx.auth, gw(ctx, '/rules'), { priority: ctx.priority, method: 'PATCH', body: changes });
      return listRules(ctx);
    }
  );
}

export async function deleteRule(ctx: AccountContext, actor: Actor, id: string): Promise<void> {
  const raw = await readRule(ctx, id);
  const current = serializeRule(raw);
  if (!current) throw new ApiError(404, 'Gateway rule not found');
  refuseShared(raw);
  await auditedWrite(
    { actor, action: 'gateway.rule.delete', targetScope: scope(ctx), summary: `Deleted ${FILTER_NAMES[current.filter] ?? current.filter} Gateway rule "${current.name}" (${current.action})`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, gw(ctx, `/rules/${enc(id)}`), { priority: ctx.priority, method: 'DELETE' })
  );
}

// =======================================================================================
// Categories and applications
// =======================================================================================

function serializeCategory(raw: Raw): GatewayCategory | null {
  if (typeof raw.id !== 'number') return null;
  return {
    id: raw.id,
    name: str(raw.name) || String(raw.id),
    description: str(raw.description),
    class: strOrNull(raw.class),
    beta: raw.beta === true,
    subcategories: results(raw.subcategories).map(serializeCategory).filter((item): item is GatewayCategory => item !== null),
  };
}

/** Content and security categories, applications and application types, for the rule editor. */
export async function catalog(ctx: AccountContext): Promise<GatewayCatalog> {
  const [categories, apps] = await Promise.all([
    cfFetch<unknown[]>(ctx.auth, gw(ctx, '/categories'), { priority: ctx.priority }),
    cfFetch<unknown[]>(ctx.auth, gw(ctx, '/app_types'), { priority: ctx.priority }),
  ]);
  const applications: GatewayApplication[] = [];
  const applicationTypes: GatewayApplication[] = [];
  for (const raw of results(apps.result)) {
    if (typeof raw.id !== 'number') continue;
    // An application names its type; a type has none.
    if (typeof raw.application_type_id === 'number') applications.push({ id: raw.id, name: str(raw.name) || String(raw.id), typeId: raw.application_type_id });
    else applicationTypes.push({ id: raw.id, name: str(raw.name) || String(raw.id), typeId: null });
  }
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  return {
    categories: results(categories.result).map(serializeCategory).filter((item): item is GatewayCategory => item !== null).sort(byName),
    applications: applications.sort(byName),
    applicationTypes: applicationTypes.sort(byName),
  };
}

// =======================================================================================
// Lists
// =======================================================================================

export function serializeList(raw: unknown): GatewayList | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = strOrNull(r.id);
  if (!id) return null;
  const type = (GATEWAY_LIST_TYPES as readonly unknown[]).includes(r.type) ? r.type as GatewayListType : 'DOMAIN';
  return {
    id, type,
    name: str(r.name) || id,
    description: str(r.description),
    count: typeof r.count === 'number' ? r.count : Array.isArray(r.items) ? r.items.length : 0,
    createdAt: strOrNull(r.created_at),
    updatedAt: strOrNull(r.updated_at),
  };
}

const serializeItem = (raw: Raw): GatewayListItem => ({ value: str(raw.value), description: str(raw.description), createdAt: strOrNull(raw.created_at) });

export async function listLists(ctx: AccountContext): Promise<GatewayList[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, gw(ctx, '/lists'), { priority: ctx.priority });
  return results(res.result).map(serializeList).filter((list): list is GatewayList => list !== null).sort((a, b) => a.name.localeCompare(b.name));
}

const ITEMS_PER_PAGE = 1000;
const MAX_ITEM_PAGES = 50;

async function listItems(ctx: AccountContext, id: string): Promise<GatewayListItem[]> {
  const items: GatewayListItem[] = [];
  for (let page = 1; page <= MAX_ITEM_PAGES; page++) {
    const res = await cfFetch<unknown>(ctx.auth, gw(ctx, `/lists/${enc(id)}/items`), { priority: ctx.priority, query: { page, per_page: ITEMS_PER_PAGE } });
    // The items come as one array, or (in older answers) as an array of arrays.
    const batch = (Array.isArray(res.result) ? res.result.flat() : []).filter((item): item is Raw => Boolean(item) && typeof item === 'object');
    items.push(...batch.map(serializeItem));
    const info = res.result_info as { total_pages?: number } | undefined;
    if (batch.length < ITEMS_PER_PAGE || (info?.total_pages !== undefined && page >= info.total_pages)) break;
  }
  return items;
}

async function readList(ctx: AccountContext, id: string): Promise<GatewayList> {
  const list = serializeList(await readOne(ctx, gw(ctx, `/lists/${enc(id)}`), 'Gateway list'));
  if (!list) throw new ApiError(404, 'Gateway list not found');
  return list;
}

export async function getList(ctx: AccountContext, id: string): Promise<{ list: GatewayList; items: GatewayListItem[] }> {
  const list = await readList(ctx, id);
  const items = await listItems(ctx, id);
  return { list: { ...list, count: items.length }, items };
}

const editable = (list: GatewayList) => (GATEWAY_EDITABLE_LIST_TYPES as readonly string[]).includes(list.type);

export async function createList(ctx: AccountContext, actor: Actor, input: z.input<typeof CreateGatewayListSchema>): Promise<GatewayList> {
  const parsed = CreateGatewayListSchema.parse(input);
  const items = dedupe(parsed.items.map((item) => ({ ...item, value: normalizeGatewayListValue(parsed.type, item.value) })));
  return auditedWrite(
    { actor, action: 'gateway.list.create', targetScope: scope(ctx), summary: `Created Gateway ${parsed.type} list "${parsed.name}" with ${items.length} item(s)`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, gw(ctx, '/lists'), {
        priority: ctx.priority, method: 'POST', body: { name: parsed.name, description: parsed.description, type: parsed.type, items: items.map(itemBody) },
      });
      const list = serializeList(res.result);
      if (!list) throw new ApiError(502, 'Cloudflare did not return the new list');
      return list;
    }
  );
}

const itemBody = (item: { value: string; description?: string }) => (item.description ? { value: item.value, description: item.description } : { value: item.value });

function dedupe<T extends { value: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.value)) return false;
    seen.add(item.value);
    return true;
  });
}

/** Renames a list. PUT replaces the items too, so the current ones are sent back. */
export async function updateList(ctx: AccountContext, actor: Actor, id: string, input: z.input<typeof UpdateGatewayListSchema>): Promise<GatewayList> {
  const parsed = UpdateGatewayListSchema.parse(input);
  const { list, items } = await getList(ctx, id);
  if (!editable(list)) throw new ApiError(409, `${list.type} lists are managed in Cloudflare`);
  const changes = [parsed.name !== list.name && `name "${parsed.name}"`, parsed.description !== list.description && 'description'].filter(Boolean).join('; ') || 'no visible change';
  return auditedWrite(
    { actor, action: 'gateway.list.update', targetScope: scope(ctx), summary: `Gateway list "${list.name}": ${changes}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, gw(ctx, `/lists/${enc(id)}`), {
        priority: ctx.priority, method: 'PUT',
        body: { name: parsed.name, description: parsed.description, items: items.map((item) => itemBody({ value: item.value, description: item.description || undefined })) },
      });
      return { ...(serializeList(res.result) ?? { ...list, ...parsed }), count: items.length };
    }
  );
}

/** Adds and removes items; added values must fit the list's type. */
export async function patchListItems(ctx: AccountContext, actor: Actor, id: string, input: z.input<typeof PatchGatewayListItemsSchema>) {
  const parsed = PatchGatewayListItemsSchema.parse(input);
  const list = await readList(ctx, id);
  if (!editable(list)) throw new ApiError(409, `${list.type} lists are managed in Cloudflare`);
  const issues: FieldIssue[] = [];
  const append = parsed.append.map((item, index) => {
    const value = normalizeGatewayListValue(list.type, item.value);
    if (!isGatewayListValue(list.type, value)) {
      issues.push({ path: `append.${index}.value`, code: 'custom', message: `Not a valid ${list.type.toLowerCase()} entry`, params: { key: 'gwListValue', type: list.type } });
    }
    return { ...item, value };
  });
  if (issues.length) throw new ApiError(400, `Some values do not fit a ${list.type} list`, { issues });
  const remove = [...new Set(parsed.remove.map((value) => normalizeGatewayListValue(list.type, value)))];
  const added = dedupe(append);
  const parts = [added.length && `added ${added.length}`, remove.length && `removed ${remove.length}`].filter(Boolean).join(', ');
  return auditedWrite(
    { actor, action: 'gateway.list.items', targetScope: scope(ctx), summary: `Gateway list "${list.name}": ${parts} item(s)`, secret: ctx.auth.secret },
    async () => {
      await cfFetch(ctx.auth, gw(ctx, `/lists/${enc(id)}`), {
        priority: ctx.priority, method: 'PATCH', body: { ...(added.length ? { append: added.map(itemBody) } : {}), ...(remove.length ? { remove } : {}) },
      });
      return getList(ctx, id);
    }
  );
}

export async function deleteList(ctx: AccountContext, actor: Actor, id: string): Promise<void> {
  const list = await readList(ctx, id);
  await auditedWrite(
    { actor, action: 'gateway.list.delete', targetScope: scope(ctx), summary: `Deleted Gateway ${list.type} list "${list.name}" (${list.count} item(s))`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, gw(ctx, `/lists/${enc(id)}`), { priority: ctx.priority, method: 'DELETE' })
  );
}

// =======================================================================================
// Locations
// =======================================================================================

const networksOf = (value: unknown) => results(value).map((entry) => str(entry.network)).filter(Boolean);

export function serializeLocation(raw: unknown): GatewayLocation | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const id = strOrNull(r.id);
  if (!id) return null;
  const doh = strOrNull(r.doh_subdomain);
  return {
    id,
    name: str(r.name) || id,
    clientDefault: r.client_default === true,
    ecsSupport: r.ecs_support === true,
    networks: networksOf(r.networks),
    dohSubdomain: doh,
    dohUrl: doh ? `https://${doh}.cloudflare-gateway.com/dns-query` : null,
    dotHost: doh ? `${doh}.cloudflare-gateway.com` : null,
    ipv4Destination: strOrNull(r.ipv4_destination),
    ipv4DestinationBackup: strOrNull(r.ipv4_destination_backup),
    ipv6Destination: strOrNull(r.ip),
    createdAt: strOrNull(r.created_at),
    updatedAt: strOrNull(r.updated_at),
  };
}

export async function listLocations(ctx: AccountContext): Promise<GatewayLocation[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, gw(ctx, '/locations'), { priority: ctx.priority });
  return results(res.result).map(serializeLocation).filter((location): location is GatewayLocation => location !== null)
    .sort((a, b) => Number(b.clientDefault) - Number(a.clientDefault) || a.name.localeCompare(b.name));
}

type LocationValues = z.output<typeof GatewayLocationSchema>;

function locationBody(input: LocationValues, current: Raw): Raw {
  // Endpoints, DNS64, the TTL cap and the destination pair stay as they are; read-only fields are not sent.
  const keep = ['dns64_enabled', 'dns_destination_ips_id', 'dns_destination_ipv6_block_id', 'endpoints', 'max_ttl'];
  const body: Raw = {};
  for (const key of keep) if (current[key] !== undefined && current[key] !== null) body[key] = current[key];
  return { ...body, name: input.name, networks: input.networks.map((network) => ({ network })), client_default: input.clientDefault, ecs_support: input.ecsSupport };
}

export async function createLocation(ctx: AccountContext, actor: Actor, input: z.input<typeof GatewayLocationSchema>): Promise<GatewayLocation> {
  const parsed = GatewayLocationSchema.parse(input);
  return auditedWrite(
    {
      actor, action: 'gateway.location.create', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Created Gateway location "${parsed.name}"${parsed.networks.length ? ` for ${parsed.networks.join(', ')}` : ''}${parsed.clientDefault ? ' (default)' : ''}`,
    },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, gw(ctx, '/locations'), { priority: ctx.priority, method: 'POST', body: locationBody(parsed, {}) });
      const location = serializeLocation(res.result);
      if (!location) throw new ApiError(502, 'Cloudflare did not return the new location');
      return location;
    }
  );
}

const readLocation = (ctx: AccountContext, id: string) => readOne(ctx, gw(ctx, `/locations/${enc(id)}`), 'Gateway location');

export async function updateLocation(ctx: AccountContext, actor: Actor, id: string, input: z.input<typeof GatewayLocationSchema>): Promise<GatewayLocation> {
  const parsed = GatewayLocationSchema.parse(input);
  const raw = await readLocation(ctx, id);
  const current = serializeLocation(raw);
  if (!current) throw new ApiError(404, 'Gateway location not found');
  const changes = [
    parsed.name !== current.name && `name "${parsed.name}"`,
    parsed.networks.join(',') !== current.networks.join(',') && `networks ${parsed.networks.join(', ') || 'none'}`,
    parsed.clientDefault !== current.clientDefault && (parsed.clientDefault ? 'made default' : 'no longer default'),
    parsed.ecsSupport !== current.ecsSupport && `EDNS client subnet ${parsed.ecsSupport ? 'on' : 'off'}`,
  ].filter(Boolean).join('; ') || 'no visible change';
  return auditedWrite(
    { actor, action: 'gateway.location.update', targetScope: scope(ctx), summary: `Gateway location "${current.name}": ${changes}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, gw(ctx, `/locations/${enc(id)}`), { priority: ctx.priority, method: 'PUT', body: locationBody(parsed, raw) });
      return serializeLocation(res.result) ?? current;
    }
  );
}

export async function deleteLocation(ctx: AccountContext, actor: Actor, id: string): Promise<void> {
  const current = serializeLocation(await readLocation(ctx, id));
  if (!current) throw new ApiError(404, 'Gateway location not found');
  await auditedWrite(
    { actor, action: 'gateway.location.delete', targetScope: scope(ctx), summary: `Deleted Gateway location "${current.name}"`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, gw(ctx, `/locations/${enc(id)}`), { priority: ctx.priority, method: 'DELETE' })
  );
}

// =======================================================================================
// Account settings
// =======================================================================================

const EDITED_SETTINGS = new Set(['tls_decrypt', 'activity_log', 'protocol_detection', 'browser_isolation', 'block_page']);

export function serializeSettings(raw: unknown): GatewaySettings {
  const r = obj(raw);
  const s = obj(r.settings);
  const bp = obj(s.block_page);
  const isolation = s.browser_isolation && typeof s.browser_isolation === 'object' ? obj(s.browser_isolation) : null;
  const blockPage: GatewayBlockPage = {
    enabled: bp.enabled === true,
    mode: str(bp.mode),
    name: str(bp.name),
    headerText: str(bp.header_text),
    footerText: str(bp.footer_text),
    mailtoAddress: str(bp.mailto_address),
    backgroundColor: str(bp.background_color),
    targetUri: str(bp.target_uri),
    readOnly: bp.read_only === true,
  };
  return {
    tlsDecrypt: obj(s.tls_decrypt).enabled === true,
    activityLog: obj(s.activity_log).enabled === true,
    protocolDetection: obj(s.protocol_detection).enabled === true,
    browserIsolation: isolation && { urlBrowserIsolationEnabled: isolation.url_browser_isolation_enabled === true, nonIdentityEnabled: isolation.non_identity_enabled === true },
    blockPage,
    other: Object.entries(s).filter(([key, value]) => !EDITED_SETTINGS.has(key) && value !== null && value !== undefined)
      .map(([key, value]) => ({ key, value })).sort((a, b) => a.key.localeCompare(b.key)),
    updatedAt: strOrNull(r.updated_at),
  };
}

async function readSettings(ctx: AccountContext): Promise<Raw> {
  const res = await cfFetch<unknown>(ctx.auth, gw(ctx, '/configuration'), { priority: ctx.priority });
  return obj(res.result);
}

export async function getSettings(ctx: AccountContext): Promise<GatewaySettings> {
  return serializeSettings(await readSettings(ctx));
}

/**
 * Changes the given settings with one PATCH of the collections they belong to; each collection is sent whole, the
 * values the change leaves out as they were.
 */
export async function patchSettings(ctx: AccountContext, actor: Actor, input: z.input<typeof GatewaySettingsPatchSchema>): Promise<GatewaySettings> {
  const patch = GatewaySettingsPatchSchema.parse(input);
  const current = obj((await readSettings(ctx)).settings);
  const settings: Raw = {};
  const changes: string[] = [];
  const toggle = (key: string, value: boolean | undefined, label: string) => {
    if (value === undefined) return;
    settings[key] = { ...obj(current[key]), enabled: value };
    changes.push(`${label} ${value ? 'on' : 'off'}`);
  };
  toggle('tls_decrypt', patch.tlsDecrypt, 'TLS decryption');
  toggle('activity_log', patch.activityLog, 'activity logging');
  toggle('protocol_detection', patch.protocolDetection, 'protocol detection');
  if (patch.browserIsolation) {
    const next = { ...obj(current.browser_isolation) };
    const { urlBrowserIsolationEnabled: url, nonIdentityEnabled: nonIdentity } = patch.browserIsolation;
    if (url !== undefined) { next.url_browser_isolation_enabled = url; changes.push(`clientless browser isolation ${url ? 'on' : 'off'}`); }
    if (nonIdentity !== undefined) { next.non_identity_enabled = nonIdentity; changes.push(`non-identity isolation ${nonIdentity ? 'on' : 'off'}`); }
    settings.browser_isolation = next;
  }
  if (patch.blockPage) {
    const currentPage = obj(current.block_page);
    if (currentPage.read_only === true) throw new ApiError(409, 'The block page is shared from another account and cannot be changed here');
    const { read_only: _r, source_account: _s, version: _v, ...next } = currentPage;
    const fields: Array<[keyof NonNullable<typeof patch.blockPage>, string]> = [
      ['enabled', 'enabled'], ['name', 'name'], ['headerText', 'header_text'], ['footerText', 'footer_text'], ['mailtoAddress', 'mailto_address'], ['backgroundColor', 'background_color'],
    ];
    for (const [field, key] of fields) {
      const value = patch.blockPage[field];
      if (value !== undefined) next[key] = value;
    }
    settings.block_page = next;
    changes.push(patch.blockPage.enabled === undefined ? 'block page text' : `custom block page ${patch.blockPage.enabled ? 'on' : 'off'}`);
  }
  return auditedWrite(
    { actor, action: 'gateway.settings.update', targetScope: scope(ctx), summary: `Gateway settings: ${changes.join('; ')}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, gw(ctx, '/configuration'), { priority: ctx.priority, method: 'PATCH', body: { settings } });
      return serializeSettings(res.result);
    }
  );
}
