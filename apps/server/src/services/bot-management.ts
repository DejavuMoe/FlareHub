import { ApiError } from '../lib/errors';
import { applyResourceChange } from './snapshots';
import type { Actor, PlanId, ZoneContext } from './zone-context';
import { jsonEqual, readResource, writableBotManagement } from './zone-resources';

/**
 * Bot protection settings of a zone (`/zones/{zone_id}/bot_management`). Which settings exist depends on the
 * product the zone has: Bot Fight Mode (Free), Super Bot Fight Mode (Pro: definitely automated; Business and
 * Enterprise without Bot Management: also likely automated) or Bot Management (Enterprise subscription). The AI
 * crawler and robots.txt settings exist on every plan.
 *
 * Cloudflare reports the settings the zone has; FlareHub shows those and refuses the others before Cloudflare does.
 */

export type BotVariant = 'fight_mode' | 'sbfm_pro' | 'sbfm_biz' | 'enterprise';

type FieldKind =
  | { type: 'boolean' }
  | { type: 'enum'; values: readonly string[] }
  | { type: 'agents'; values: readonly string[] };

const AI_POLICY = ['disabled', 'block', 'only_on_ad_pages'] as const;
const SBFM_ACTION = ['allow', 'block', 'managed_challenge'] as const;

/** Every setting FlareHub edits, with the products that have it. */
export const BOT_FIELDS = {
  // Bot Fight Mode / Super Bot Fight Mode / Bot Management
  fight_mode: { kind: { type: 'boolean' }, variants: ['fight_mode'] },
  enable_js: { kind: { type: 'boolean' } },
  sbfm_definitely_automated: { kind: { type: 'enum', values: SBFM_ACTION }, variants: ['sbfm_pro', 'sbfm_biz'] },
  sbfm_likely_automated: { kind: { type: 'enum', values: SBFM_ACTION }, variants: ['sbfm_biz'] },
  sbfm_verified_bots: { kind: { type: 'enum', values: ['allow', 'block'] }, variants: ['sbfm_pro', 'sbfm_biz'] },
  sbfm_static_resource_protection: { kind: { type: 'boolean' }, variants: ['sbfm_pro', 'sbfm_biz'] },
  optimize_wordpress: { kind: { type: 'boolean' }, variants: ['sbfm_pro', 'sbfm_biz'] },
  auto_update_model: { kind: { type: 'boolean' }, variants: ['enterprise'] },
  bm_cookie_enabled: { kind: { type: 'boolean' }, variants: ['enterprise'] },
  suppress_session_score: { kind: { type: 'boolean' }, variants: ['enterprise'] },
  jsd_api_results_enabled: { kind: { type: 'boolean' } },
  // AI crawlers
  ai_bots_protection: { kind: { type: 'enum', values: AI_POLICY } },
  crawler_protection: { kind: { type: 'enum', values: ['enabled', 'disabled'] } },
  content_bots_protection: { kind: { type: 'enum', values: ['block', 'disabled'] } },
  ai_agents: { kind: { type: 'agents', values: AI_POLICY } },
  // robots.txt
  is_robots_txt_managed: { kind: { type: 'boolean' } },
  ai_search: { kind: { type: 'enum', values: AI_POLICY } },
  ai_training: { kind: { type: 'enum', values: ['disabled', 'disallow', 'block', 'only_on_ad_pages'] } },
  ai_user: { kind: { type: 'enum', values: AI_POLICY } },
  bot_preference_sync_enabled: { kind: { type: 'boolean' } },
  cf_robots_variant: { kind: { type: 'enum', values: ['off', 'policy_only'] } },
} as const satisfies Record<string, { kind: FieldKind; variants?: readonly BotVariant[] }>;

export type BotField = keyof typeof BOT_FIELDS;
export const BOT_FIELD_NAMES = Object.keys(BOT_FIELDS) as BotField[];
export type BotSettings = Partial<Record<BotField, unknown>>;

export interface BotOverview {
  variant: BotVariant;
  /** The settings Cloudflare reports for the zone, the only ones it may change. */
  settings: BotSettings;
  usingLatestModel: boolean | null;
  /** Settings of a product the zone no longer has that are still active (after a plan change). */
  stale: Record<string, unknown> | null;
}

const ENTERPRISE_ONLY: BotField[] = ['auto_update_model', 'bm_cookie_enabled', 'suppress_session_score'];

/** The zone's bot product: its plan, refined by the settings Cloudflare reports. */
export function botVariant(plan: PlanId, state: Record<string, unknown>): BotVariant {
  if (ENTERPRISE_ONLY.some((field) => field in state)) return 'enterprise';
  if ('sbfm_likely_automated' in state) return 'sbfm_biz';
  if ('sbfm_definitely_automated' in state) return 'sbfm_pro';
  if ('fight_mode' in state) return 'fight_mode';
  return plan === 'free' ? 'fight_mode' : plan === 'pro' ? 'sbfm_pro' : 'sbfm_biz';
}

const allowedFor = (field: BotField, variant: BotVariant) => {
  const variants = (BOT_FIELDS[field] as { variants?: readonly BotVariant[] }).variants;
  return !variants || variants.includes(variant);
};

export function buildBotOverview(plan: PlanId, raw: unknown): BotOverview {
  const state = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const variant = botVariant(plan, state);
  const settings: BotSettings = {};
  for (const field of BOT_FIELD_NAMES) if (state[field] !== undefined && allowedFor(field, variant)) settings[field] = state[field];
  const stale = state.stale_zone_configuration && typeof state.stale_zone_configuration === 'object'
    ? Object.fromEntries(Object.entries(state.stale_zone_configuration as Record<string, unknown>).filter(([, value]) => value !== undefined && value !== null))
    : null;
  return {
    variant,
    settings,
    usingLatestModel: typeof state.using_latest_model === 'boolean' ? state.using_latest_model : null,
    stale: stale && Object.keys(stale).length ? stale : null,
  };
}

export async function readBotManagement(ctx: ZoneContext) {
  const state = await readResource(ctx, { type: 'bot_management' }) as Record<string, unknown>;
  return { state, overview: buildBotOverview(ctx.plan, state) };
}

const PRODUCT: Record<BotVariant, string> = {
  fight_mode: 'Bot Fight Mode', sbfm_pro: 'Super Bot Fight Mode for Pro', sbfm_biz: 'Super Bot Fight Mode for Business', enterprise: 'Bot Management',
};

function describe(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (value && typeof value === 'object') return Object.entries(value).map(([key, entry]) => `${key}=${String(entry)}`).join(', ');
  return String(value);
}

export async function updateBotManagement(ctx: ZoneContext, actor: Actor, patch: BotSettings) {
  const { state, overview } = await readBotManagement(ctx);
  const refused = (Object.keys(patch) as BotField[]).filter((field) => !allowedFor(field, overview.variant));
  if (refused.length) {
    const needs = refused.some((field) => ENTERPRISE_ONLY.includes(field)) ? 'Bot Management (Enterprise)' : 'a plan with Super Bot Fight Mode or Bot Fight Mode';
    throw new ApiError(422, `${refused.join(', ')} ${refused.length > 1 ? 'are' : 'is'} not part of ${PRODUCT[overview.variant]}, which this zone has; it needs ${needs}.`, {
      issues: refused.map((field) => ({ code: 'plan_required', path: [field], message: `Not available with ${PRODUCT[overview.variant]}` })),
      plan: ctx.plan,
    });
  }
  const current = writableBotManagement(state);
  const changes = (Object.entries(patch) as Array<[BotField, unknown]>).filter(([field, value]) => !jsonEqual(current[field], value));
  if (!changes.length) return { snapshotId: null, changed: false, overview };
  const next = { ...current, ...Object.fromEntries(changes) };
  const summary = `Update bot protection: ${changes.map(([field, value]) => `${field} ${describe(current[field] ?? 'unset')} → ${describe(value)}`).join('; ')}`;
  const result = await applyResourceChange(ctx, { type: 'bot_management' }, next, { actor, action: 'bots.update', summary, before: state });
  return { snapshotId: result.snapshotId, changed: result.changed, overview: buildBotOverview(ctx.plan, result.after ?? next) };
}
