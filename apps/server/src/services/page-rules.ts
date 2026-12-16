import { PAGE_RULE_LIMITS, type PageRuleAction } from '@flarehub/shared';
import { cfFetch } from '../cloudflare/client';
import type { ZoneContext } from './zone-context';
import { zonePath } from './zone-resources';

// ---------------------------------------------------------------------------------------
// Page Rules (`/zones/{zone_id}/pagerules`): listed, turned on or off and deleted. New settings belong in modern
// rules; the web converts each Page Rule into drafts of them (`convertPageRule` in @flarehub/shared).
// ---------------------------------------------------------------------------------------

export interface PageRule {
  id: string;
  /** The URL pattern (the `matches` constraint of its URL target). */
  pattern: string;
  actions: PageRuleAction[];
  /** Higher runs first; only the first matching Page Rule applies. */
  priority: number;
  status: 'active' | 'disabled';
  created_on: string | null;
  modified_on: string | null;
}

export interface PageRulesOverview {
  plan: ZoneContext['plan'];
  limit: number;
  /** In the order Cloudflare evaluates them. */
  rules: PageRule[];
}

const text = (value: unknown) => typeof value === 'string' && value ? value : null;

function toPageRule(raw: unknown): PageRule | null {
  const item = (raw ?? {}) as Record<string, unknown>;
  const id = text(item.id);
  if (!id) return null;
  const targets = Array.isArray(item.targets) ? item.targets as Array<Record<string, unknown>> : [];
  const url = targets.find((target) => target?.target === 'url');
  const constraint = (url?.constraint ?? {}) as Record<string, unknown>;
  return {
    id,
    pattern: text(constraint.value) ?? '',
    actions: (Array.isArray(item.actions) ? item.actions as Array<Record<string, unknown>> : [])
      .filter((action) => typeof action?.id === 'string')
      .map((action) => ('value' in action ? { id: action.id as string, value: action.value } : { id: action.id as string })),
    priority: typeof item.priority === 'number' ? item.priority : 0,
    status: item.status === 'active' ? 'active' : 'disabled',
    created_on: text(item.created_on),
    modified_on: text(item.modified_on),
  };
}

export async function listPageRules(ctx: ZoneContext): Promise<PageRule[]> {
  const res = await cfFetch<unknown[]>(ctx.auth, zonePath(ctx, '/pagerules'), { priority: ctx.priority });
  return (Array.isArray(res.result) ? res.result : []).map(toPageRule).filter((rule): rule is PageRule => rule !== null)
    .sort((a, b) => b.priority - a.priority);
}

export async function pageRulesOverview(ctx: ZoneContext): Promise<PageRulesOverview> {
  return { plan: ctx.plan, limit: PAGE_RULE_LIMITS[ctx.plan], rules: await listPageRules(ctx) };
}

export async function setPageRuleStatus(ctx: ZoneContext, rule: PageRule, status: PageRule['status']): Promise<PageRule> {
  const res = await cfFetch<unknown>(ctx.auth, zonePath(ctx, `/pagerules/${encodeURIComponent(rule.id)}`), {
    method: 'PATCH', body: { status }, priority: ctx.priority,
  });
  return toPageRule(res.result) ?? { ...rule, status };
}

export async function deletePageRule(ctx: ZoneContext, rule: PageRule): Promise<void> {
  await cfFetch(ctx.auth, zonePath(ctx, `/pagerules/${encodeURIComponent(rule.id)}`), { method: 'DELETE', priority: ctx.priority });
}
