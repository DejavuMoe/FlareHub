import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Switch } from '@cloudflare/kumo/components/switch';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PanelError, SkeletonRows } from '../../../components/layout';
import { Select } from '../../../components/ui';
import { Panel } from '../../../components/workbench-ui';
import { queryClient } from '../../../lib/api';
import { botsApi, botsKey, type BotOverview, type BotSettings, type BotWriteResult } from '../../../lib/api-security';
import { describeError } from '../../../lib/optimistic';
import { notify } from '../../../lib/toast';
import { notifyChange, zoneSnapshotsKey } from './change-toast';

type Field = Exclude<keyof BotSettings, 'ai_agents'>;
/** A switch over a boolean, or over two values of a string setting. */
type Control = { kind: 'switch'; on?: string; off?: string } | { kind: 'select'; values: readonly string[] };

const SBFM_ACTIONS = ['allow', 'managed_challenge', 'block'] as const;
const AI_POLICY = ['disabled', 'only_on_ad_pages', 'block'] as const;
const SWITCH: Control = { kind: 'switch' };

/** The settings, grouped as Cloudflare's dashboard does; a zone shows the ones its product has. */
const GROUPS: ReadonlyArray<{ key: 'traffic' | 'ai' | 'robots'; fields: ReadonlyArray<[Field, Control]> }> = [
  { key: 'traffic', fields: [
    ['fight_mode', SWITCH],
    ['sbfm_definitely_automated', { kind: 'select', values: SBFM_ACTIONS }],
    ['sbfm_likely_automated', { kind: 'select', values: SBFM_ACTIONS }],
    ['sbfm_verified_bots', { kind: 'select', values: ['allow', 'block'] }],
    ['sbfm_static_resource_protection', SWITCH],
    ['optimize_wordpress', SWITCH],
    ['auto_update_model', SWITCH],
    ['bm_cookie_enabled', SWITCH],
    ['suppress_session_score', SWITCH],
    ['enable_js', SWITCH],
    ['jsd_api_results_enabled', SWITCH],
  ] },
  { key: 'ai', fields: [
    ['ai_bots_protection', { kind: 'select', values: AI_POLICY }],
    ['crawler_protection', { kind: 'switch', on: 'enabled', off: 'disabled' }],
    ['content_bots_protection', { kind: 'switch', on: 'block', off: 'disabled' }],
  ] },
  { key: 'robots', fields: [
    ['is_robots_txt_managed', SWITCH],
    ['bot_preference_sync_enabled', SWITCH],
    ['ai_search', { kind: 'select', values: AI_POLICY }],
    ['ai_training', { kind: 'select', values: ['disabled', 'disallow', 'only_on_ad_pages', 'block'] }],
    ['ai_user', { kind: 'select', values: AI_POLICY }],
    ['cf_robots_variant', { kind: 'select', values: ['off', 'policy_only'] }],
  ] },
];

const AGENTS: Record<string, string> = { anthropic_agent: 'Anthropic', google_agent: 'Google', openai_agent: 'OpenAI', instinct: 'Instinct', muse: 'Muse' };

const ROBOTS_POLICY = new Set(['ai_search', 'ai_training', 'ai_user']);
/** How a value reads: the AI crawler and robots.txt policies say what they block. */
export function botValueLabel(t: TFunction, field: string, value: unknown): string {
  if (typeof value === 'boolean') return t(value ? 'bot_on' : 'bot_off');
  const group = field === 'ai_bots_protection' || field === 'ai_agents' ? 'ai_' : ROBOTS_POLICY.has(field) ? 'robots_' : '';
  return t(`bot_v_${group}${String(value)}`, { defaultValue: String(value) });
}

/**
 * Bot protection in the Security tab: the zone's bot product (Bot Fight Mode, Super Bot Fight Mode or Bot
 * Management) and the AI crawler and robots.txt settings. Each change applies at once; the toast undoes it.
 */
export function BotsPanel({ zoneId, canWrite }: { zoneId: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const query = useQuery({ queryKey: botsKey(zoneId), queryFn: ({ signal }) => botsApi.overview(zoneId, signal) });
  const data = query.data;

  function apply(result: BotWriteResult) {
    queryClient.setQueryData<BotOverview>(botsKey(zoneId), (cached) => cached && { ...cached, ...result.overview });
    void queryClient.invalidateQueries({ queryKey: zoneSnapshotsKey(zoneId) });
  }

  /** Optimistic: the control moves at once and moves back if Cloudflare refuses. */
  const change = useMutation({
    mutationFn: ({ patch }: { patch: BotSettings; message: string }) => botsApi.update(zoneId, patch),
    onMutate: async ({ patch }) => {
      await queryClient.cancelQueries({ queryKey: botsKey(zoneId) });
      const previous = queryClient.getQueryData<BotOverview>(botsKey(zoneId));
      queryClient.setQueryData<BotOverview>(botsKey(zoneId), (cached) => cached && { ...cached, settings: { ...cached.settings, ...patch } });
      return { previous };
    },
    onError: (error, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(botsKey(zoneId), context.previous);
      notify.error(t('bot_changeFailed'), describeError(error));
    },
    onSuccess: (result, { message }) => {
      apply(result);
      notifyChange(t, message, result, [botsKey(zoneId), zoneSnapshotsKey(zoneId)]);
    },
  });

  const set = (field: keyof BotSettings, value: unknown, name: string, shown: unknown = value) =>
    change.mutate({ patch: { [field]: value }, message: t('bot_changed', { name, value: botValueLabel(t, field, shown) }) });
  const busy = (field: keyof BotSettings) => change.isPending && field in (change.variables?.patch ?? {});

  return <Panel title={t('bot_title')} description={t('bot_description')}
    actions={data && <>
      {data.usingLatestModel === false && <Badge variant="warning">{t('bot_oldModel')}</Badge>}
      <Badge variant="info">{t('bot_variant_' + data.variant)}</Badge>
    </>}>
    {query.isError ? <PanelError error={query.error} retry={() => void query.refetch()} />
      : !data ? <div className="p-4"><SkeletonRows rows={5} columns={2} /></div>
        : <>
          {data.stale && <div className="border-b border-kumo-hairline px-4 py-2.5">
            <Banner variant="alert" size="sm" description={t('bot_stale', {
              settings: Object.entries(data.stale).map(([key, value]) => t('bot_changed', { name: t('bot_f_' + key, { defaultValue: key }), value: botValueLabel(t, key, value) })).join(t('bot_separator')),
            })} />
          </div>}
          {GROUPS.map((group) => {
            const rows: ReactNode[] = group.fields.filter(([field]) => data.settings[field] !== undefined).map(([field, control]) => {
              const name = t('bot_f_' + field);
              const value = data.settings[field];
              return <SettingRow key={field} label={name} description={t('bot_d_' + field)}>
                {control.kind === 'switch'
                  ? <Switch aria-label={name} disabled={!canWrite || busy(field)}
                    checked={control.on ? value === control.on : value === true}
                    onCheckedChange={(checked) => set(field, control.on ? (checked ? control.on : control.off) : checked, name, checked)} />
                  : <Select aria-label={name} size="sm" className="w-56" value={String(value)} disabled={!canWrite || busy(field)}
                    options={[...control.values, ...(control.values.includes(String(value)) ? [] : [String(value)])]
                      .map((option) => ({ value: option, label: botValueLabel(t, field, option) }))}
                    onChange={(next) => next !== value && set(field, next, name)} />}
              </SettingRow>;
            });
            if (group.key === 'ai' && data.settings.ai_agents) {
              const agents = data.settings.ai_agents;
              for (const [agent, value] of Object.entries(agents)) {
                const name = t('bot_agent', { name: AGENTS[agent] ?? agent });
                rows.push(<SettingRow key={'agent-' + agent} label={name} description={t('bot_d_ai_agents')}>
                  <Select aria-label={name} size="sm" className="w-56" value={value} disabled={!canWrite || busy('ai_agents')}
                    options={AI_POLICY.map((option) => ({ value: option, label: botValueLabel(t, 'ai_agents', option) }))}
                    onChange={(next) => next !== value && set('ai_agents', { ...agents, [agent]: next }, name, next)} />
                </SettingRow>);
              }
            }
            if (!rows.length) return null;
            return <section key={group.key} className="border-b border-kumo-hairline last:border-b-0">
              <h3 className="fh-section-title m-0 px-4 pt-3">{t('bot_group_' + group.key)}</h3>
              <ul className="m-0 grid list-none p-0">{rows}</ul>
            </section>;
          })}
          <p className="m-0 border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">
            {t('bot_planHint_' + data.variant)}{!canWrite && ' ' + t('bot_readOnly')}
          </p>
        </>}
  </Panel>;
}

function SettingRow({ label, description, children }: { label: string; description: string; children: ReactNode }) {
  return <li className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-kumo-hairline px-4 py-3 last:border-b-0">
    <div className="grid min-w-0 flex-1 basis-80 gap-0.5">
      <span className="text-sm font-medium">{label}</span>
      <span className="text-xs text-kumo-subtle">{description}</span>
    </div>
    <div className="flex shrink-0 items-center">{children}</div>
  </li>;
}
