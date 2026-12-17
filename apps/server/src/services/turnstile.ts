import type {
  CreatedTurnstileWidget, CreateTurnstileWidgetInput, TurnstileWidget, TurnstileWidgetWithSecret, UpdateTurnstileWidgetInput,
} from '@flarehub/shared';
import { CreateTurnstileWidgetSchema, TURNSTILE_CLEARANCE_LEVELS, TURNSTILE_MODES, TURNSTILE_REGIONS, UpdateTurnstileWidgetSchema } from '@flarehub/shared';
import { CloudflareApiError, cfFetch } from '../cloudflare/client';
import { ApiError } from '../lib/errors';
import { accountPath, auditedWrite, type AccountContext } from './dev-platform';
import type { Actor } from './zone-context';

/**
 * Turnstile widgets (`/accounts/{account_id}/challenges/widgets`). Lists and details never carry the secret: it is
 * shown once when a widget is created or its secret rotated, and otherwise only through `revealSecret`, which needs
 * write access and is audited.
 */

type Raw = Record<string, unknown>;
const str = (value: unknown) => (typeof value === 'string' && value ? value : null);
const oneOf = <T extends string>(values: readonly T[], value: unknown, fallback: T): T =>
  (values as readonly unknown[]).includes(value) ? (value as T) : fallback;

export function serializeWidget(raw: unknown): TurnstileWidget | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Raw;
  const sitekey = str(r.sitekey);
  if (!sitekey) return null;
  return {
    sitekey,
    name: str(r.name) ?? sitekey,
    domains: Array.isArray(r.domains) ? r.domains.filter((domain): domain is string => typeof domain === 'string') : [],
    mode: oneOf(TURNSTILE_MODES, r.mode, 'managed'),
    region: oneOf(TURNSTILE_REGIONS, r.region, 'world'),
    clearanceLevel: oneOf(TURNSTILE_CLEARANCE_LEVELS, r.clearance_level, 'no_clearance'),
    botFightMode: r.bot_fight_mode === true,
    ephemeralId: r.ephemeral_id === true,
    offlabel: r.offlabel === true,
    createdOn: str(r.created_on),
    modifiedOn: str(r.modified_on),
  };
}

const widgetsPath = (ctx: AccountContext, suffix = '') => accountPath(ctx, `/challenges/widgets${suffix}`);
const widgetPath = (ctx: AccountContext, sitekey: string, suffix = '') => widgetsPath(ctx, `/${encodeURIComponent(sitekey)}${suffix}`);
const scope = (ctx: AccountContext) => `account:${ctx.cfAccountId}`;
const PER_PAGE = 50;
const MAX_PAGES = 20;

export async function listWidgets(ctx: AccountContext): Promise<TurnstileWidget[]> {
  const widgets: TurnstileWidget[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await cfFetch<unknown[]>(ctx.auth, widgetsPath(ctx), {
      priority: ctx.priority, query: { page, per_page: PER_PAGE, order: 'created_on', direction: 'desc' },
    });
    const batch = Array.isArray(res.result) ? res.result : [];
    widgets.push(...batch.map(serializeWidget).filter((widget): widget is TurnstileWidget => widget !== null));
    const info = res.result_info as { total_pages?: number } | undefined;
    if (batch.length < PER_PAGE || (info?.total_pages !== undefined && page >= info.total_pages)) break;
  }
  return widgets;
}

async function readWidget(ctx: AccountContext, sitekey: string): Promise<Raw> {
  try {
    const res = await cfFetch<unknown>(ctx.auth, widgetPath(ctx, sitekey), { priority: ctx.priority });
    if (res.result && typeof res.result === 'object') return res.result as Raw;
  } catch (err) {
    if (err instanceof CloudflareApiError && err.status === 404) throw new ApiError(404, 'Turnstile widget not found');
    throw err;
  }
  throw new ApiError(404, 'Turnstile widget not found');
}

export async function getWidget(ctx: AccountContext, sitekey: string): Promise<TurnstileWidget> {
  const widget = serializeWidget(await readWidget(ctx, sitekey));
  if (!widget) throw new ApiError(404, 'Turnstile widget not found');
  return widget;
}

function widgetBody(input: ReturnType<typeof UpdateTurnstileWidgetSchema.parse>) {
  return {
    name: input.name,
    domains: input.domains,
    mode: input.mode,
    ...(input.clearanceLevel !== undefined ? { clearance_level: input.clearanceLevel } : {}),
    ...(input.botFightMode !== undefined ? { bot_fight_mode: input.botFightMode } : {}),
    ...(input.ephemeralId !== undefined ? { ephemeral_id: input.ephemeralId } : {}),
    ...(input.offlabel !== undefined ? { offlabel: input.offlabel } : {}),
  };
}

/** The new widget with its secret, shown to the user once. */
export async function createWidget(ctx: AccountContext, actor: Actor, input: CreateTurnstileWidgetInput): Promise<CreatedTurnstileWidget> {
  const parsed = CreateTurnstileWidgetSchema.parse(input);
  return auditedWrite(
    { actor, action: 'turnstile.widget.create', targetScope: scope(ctx), summary: `Created Turnstile widget ${parsed.name} (${parsed.mode}) for ${parsed.domains.join(', ')}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, widgetsPath(ctx), {
        priority: ctx.priority, method: 'POST', body: { ...widgetBody(parsed), region: parsed.region },
      });
      const widget = serializeWidget(res.result);
      if (!widget) throw new ApiError(502, 'Cloudflare did not return the new widget');
      return { widget, secret: str((res.result as Raw).secret) };
    }
  );
}

/** PUT replaces the widget: options the change leaves out keep their current value. */
export async function updateWidget(ctx: AccountContext, actor: Actor, sitekey: string, input: UpdateTurnstileWidgetInput) {
  const current = await getWidget(ctx, sitekey);
  const parsed = UpdateTurnstileWidgetSchema.parse(input);
  const body = {
    clearance_level: current.clearanceLevel, bot_fight_mode: current.botFightMode, ephemeral_id: current.ephemeralId, offlabel: current.offlabel,
    ...widgetBody(parsed),
  };
  const changes = [
    parsed.name !== current.name && `name ${parsed.name}`,
    parsed.mode !== current.mode && `mode ${parsed.mode}`,
    parsed.domains.join(',') !== current.domains.join(',') && `domains ${parsed.domains.join(', ')}`,
    body.clearance_level !== current.clearanceLevel && `clearance ${body.clearance_level}`,
  ].filter(Boolean).join('; ') || 'no visible change';
  return auditedWrite(
    { actor, action: 'turnstile.widget.update', targetScope: scope(ctx), summary: `Turnstile widget ${current.name}: ${changes}`, secret: ctx.auth.secret },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, widgetPath(ctx, sitekey), { priority: ctx.priority, method: 'PUT', body });
      return serializeWidget(res.result) ?? { ...current, ...parsed, clearanceLevel: body.clearance_level };
    }
  );
}

export async function deleteWidget(ctx: AccountContext, actor: Actor, sitekey: string): Promise<void> {
  const current = await getWidget(ctx, sitekey);
  await auditedWrite(
    { actor, action: 'turnstile.widget.delete', targetScope: scope(ctx), summary: `Deleted Turnstile widget ${current.name} (${sitekey})`, secret: ctx.auth.secret },
    () => cfFetch(ctx.auth, widgetPath(ctx, sitekey), { priority: ctx.priority, method: 'DELETE' })
  );
}

/** A new secret; unless `invalidateImmediately`, the old one keeps working for two hours. */
export async function rotateSecret(ctx: AccountContext, actor: Actor, sitekey: string, invalidateImmediately: boolean): Promise<TurnstileWidgetWithSecret> {
  const current = await getWidget(ctx, sitekey);
  return auditedWrite(
    {
      actor, action: 'turnstile.secret.rotate', targetScope: scope(ctx), secret: ctx.auth.secret,
      summary: `Rotated the secret of Turnstile widget ${current.name}${invalidateImmediately ? ', old secret revoked now' : ', old secret valid for 2 hours'}`,
    },
    async () => {
      const res = await cfFetch<unknown>(ctx.auth, widgetPath(ctx, sitekey, '/rotate_secret'), {
        priority: ctx.priority, method: 'POST', body: { invalidate_immediately: invalidateImmediately },
      });
      const secret = res.result && typeof res.result === 'object' ? str((res.result as Raw).secret) : null;
      if (!secret) throw new ApiError(502, 'Cloudflare did not return the new secret');
      return { widget: serializeWidget(res.result) ?? current, secret };
    }
  );
}

/** The current secret, for a user who needs to configure a server; every reveal is audited. */
export async function revealSecret(ctx: AccountContext, actor: Actor, sitekey: string): Promise<string> {
  return auditedWrite(
    { actor, action: 'turnstile.secret.reveal', targetScope: scope(ctx), summary: `Revealed the secret of Turnstile widget ${sitekey}`, secret: ctx.auth.secret },
    async () => {
      const secret = str((await readWidget(ctx, sitekey)).secret);
      if (!secret) throw new ApiError(502, 'Cloudflare did not return the secret');
      return secret;
    }
  );
}
