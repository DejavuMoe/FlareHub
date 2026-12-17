import { TERRAFORM_SECTIONS, type TerraformExport, type TerraformSection } from '@flarehub/shared';
import { CloudflareApiError, cfFetch, type CfResultInfo } from '../cloudflare/client';
import { DNS_CACHE_STALE_MS, getCachedRecords, listLiveRecords, writableRecord } from './dns';
import type { ZoneContext } from './zone-context';
import { readResource, readResources, type RulesetState } from './zone-resources';

export const terraformSections = TERRAFORM_SECTIONS;
export type { TerraformSection };

const zoneSettings = [
  'ssl', 'always_use_https', 'min_tls_version', 'tls_1_3', 'http3', '0rtt', 'early_hints', 'ech', 'brotli',
  'automatic_https_rewrites', 'email_obfuscation', 'rocket_loader', 'mirage', 'browser_cache_ttl', 'cache_level',
];
const botSettings = [
  'fight_mode', 'enable_js', 'ai_bots_protection', 'crawler_protection', 'is_robots_txt_managed',
  'auto_update_model', 'optimize_wordpress', 'sbfm_definitely_automated', 'sbfm_likely_automated',
  'sbfm_static_resource_protection', 'sbfm_verified_bots', 'suppress_session_score',
];
const ruleFields = ['action', 'expression', 'description', 'enabled', 'ref', 'action_parameters', 'logging', 'ratelimit', 'exposed_credential_check'];

function hclString(value: string): string {
  const escapes: Record<string, string> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t' };
  const escaped = value.replace(/[\u0000-\u001f"\\]|[$%]\{/g, (char) => {
    if (char.length === 2) return char[0] + char;
    return escapes[char] ?? '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0');
  });
  return '"' + escaped + '"';
}

function hclValue(value: unknown, indent: string): string {
  const inner = indent + '  ';
  if (typeof value === 'string') return hclString(value);
  if (Array.isArray(value)) {
    if (!value.length) return '[]';
    return '[\n' + value.map((entry) => inner + hclValue(entry, inner) + ',\n').join('') + indent + ']';
  }
  if (value !== null && typeof value === 'object') {
    const body = hclAttributes(value as Record<string, unknown>, inner);
    return body ? '{\n' + body + indent + '}' : '{}';
  }
  return JSON.stringify(value) ?? 'null';
}

function hclAttributes(attributes: Record<string, unknown>, indent: string): string {
  return Object.entries(attributes)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => {
      // HCL reads an initial bare `for` key as the start of a for-expression.
      const name = key !== 'for' && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key) ? key : hclString(key);
      return indent + name + ' = ' + hclValue(value, indent) + '\n';
    })
    .join('');
}

function pick(object: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => Object.hasOwn(object, key)).map((key) => [key, object[key]]));
}

type RulesetSummary = { id: string; name: string; phase: string; kind: string };

async function listEntrypoints(ctx: ZoneContext): Promise<RulesetSummary[]> {
  const entries = new Map<string, RulesetSummary>();
  const seenCursors = new Set<string>();
  const path = '/zones/' + encodeURIComponent(ctx.zone.cfZoneId) + '/rulesets';
  let cursor: string | undefined;
  do {
    const page = await cfFetch<RulesetSummary[]>(ctx.auth, path, { priority: ctx.priority, query: { cursor } });
    for (const ruleset of page.result) {
      if (ruleset.kind === 'zone') entries.set(ruleset.phase, ruleset);
    }
    const info = page.result_info as (CfResultInfo & { cursors?: { after?: string } }) | undefined;
    cursor = info?.cursors?.after;
    if (cursor) {
      if (seenCursors.has(cursor)) throw new CloudflareApiError('Ruleset list repeated a pagination cursor', 502);
      seenCursors.add(cursor);
    }
  } while (cursor);
  return [...entries.values()].sort((a, b) => a.phase.localeCompare(b.phase));
}

export async function exportTerraform(ctx: ZoneContext, sections: readonly TerraformSection[] = terraformSections): Promise<TerraformExport> {
  const lines = [
    '# Cloudflare Terraform provider cloudflare/cloudflare v5.29.',
    '# Import existing Cloudflare resources into Terraform state before applying.',
  ];
  const zone_id = ctx.zone.cfZoneId;
  let resourceCount = 0;
  const add = (type: string, label: string, attrs: Record<string, unknown>) => {
    resourceCount++;
    lines.push('resource "cloudflare_' + type + '" ' + hclString(label) + ' {\n' +
      hclAttributes({ zone_id, ...attrs }, '  ') + '}');
  };

  if (sections.includes('dns')) {
    const cached = getCachedRecords(zone_id);
    const useCache = cached.syncedAt !== null && Date.now() - cached.syncedAt < DNS_CACHE_STALE_MS;
    const records = useCache ? cached.records : await listLiveRecords(ctx);
    if (useCache) lines.push('# DNS uses the cache synced at ' + new Date(cached.syncedAt!).toISOString() + '.');
    for (const record of [...records].sort((a, b) => a.id.localeCompare(b.id))) {
      const { type, name, content, ttl, proxied, priority, comment, data, tags } = writableRecord(record);
      const structured = data && Object.keys(data).length ? data : undefined;
      add('dns_record', 'dns_' + record.id.replace(/[^a-zA-Z0-9_-]/g, '_'), {
        name, type, content: structured ? undefined : content, data: structured, ttl,
        proxied, priority: ['MX', 'SRV', 'URI'].includes(type) ? priority : undefined, comment, tags,
      });
    }
  }

  if (sections.includes('settings')) {
    const refs = zoneSettings.map((key) => ({ type: 'zone_setting' as const, key }));
    const states = await readResources(ctx, refs);
    for (const setting_id of zoneSettings) {
      const state = states.get('zone_setting:' + setting_id)!;
      if (!state.ok && !(state.error instanceof CloudflareApiError && state.error.status === 404)) throw state.error;
      if (!state.ok || state.state == null) {
        lines.push('# Zone setting ' + setting_id + ' is unavailable.');
        continue;
      }
      add('zone_setting', 'setting_' + setting_id, { setting_id, value: state.state });
    }
  }

  if (sections.includes('bot_management')) {
    const bot = await readResource(ctx, { type: 'bot_management' }) as Record<string, unknown>;
    const attrs = pick(bot, botSettings);
    if (Object.keys(attrs).length) add('bot_management', 'bots', attrs);
  }

  if (sections.includes('rulesets')) {
    for (const entry of await listEntrypoints(ctx)) {
      const state = await readResource(ctx, { type: 'ruleset', key: entry.phase }) as RulesetState;
      if (!state.id) continue;
      const rules = state.rules.map((rule) => ({ ...pick(rule, ruleFields), ref: rule.ref ?? rule.id }));
      add('ruleset', entry.phase.replace(/[^a-zA-Z0-9_-]/g, '_'), {
        name: entry.name, kind: entry.kind, phase: entry.phase, description: state.description, rules,
      });
    }
  }

  return { hcl: lines.join('\n\n') + '\n', resourceCount, sections: [...sections], generatedAt: Date.now() };
}
