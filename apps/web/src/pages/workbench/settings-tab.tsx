import { Button } from '@cloudflare/kumo/components/button';
import {
  ZONE_SETTINGS, ZONE_SETTING_CATEGORIES, planAllows, type ZoneSettingCategory, type ZoneSettingDef,
} from '@flarehub/shared';
import { ArrowCounterClockwiseIcon, ArrowsClockwiseIcon, FloppyDiskIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PanelError, SearchField, SkeletonRows } from '../../components/layout';
import { UnsavedChangesGuard } from '../../components/unsaved';
import { Panel, PlanBadge } from '../../components/workbench-ui';
import {
  ApiError, hasCapability, queryClient, zoneSettingsApi, type BlueprintValue, type PlanId, type ZoneSettingState,
} from '../../lib/api';
import { notify } from '../../lib/toast';
import { usePrincipal } from '../auth';
import { entryDescription, entryLabel, optionLabel, settingEntry, valueSummary, type CatalogEntry } from '../blueprint/catalog';
import { PlanTag, ValueControl, type Draft } from '../blueprint/editor';

const settingsKey = (zoneId: string) => ['zone', zoneId, 'settings'] as const;

/** Controls that commit on change (no Save button): switches, segmented choices and selects. */
function commitsImmediately(entry: CatalogEntry) {
  const spec = entry.spec;
  return spec.kind === 'toggle' || spec.kind === 'enum' || spec.kind === 'choice' || (spec.kind === 'integer' && Boolean(spec.presets));
}

function SettingItem({ zoneId, entry, state, plan, canWrite }: {
  zoneId: string;
  entry: CatalogEntry;
  state: ZoneSettingState | undefined;
  plan: PlanId;
  canWrite: boolean;
}) {
  const { t, i18n } = useTranslation();
  const exists = (key: string) => i18n.exists(key);
  const label = entryLabel(entry, entry.target, t);
  const live = (state?.value ?? entry.defaultValue) as BlueprintValue;
  const [draft, setDraft] = useState<Draft | null>(null);
  const save = useMutation({
    mutationFn: (value: BlueprintValue) => zoneSettingsApi.update(zoneId, entry.id, value),
    onSuccess: (result) => {
      setDraft(null);
      if (result.changed) {
        notify.success(t('zs_saved', { name: label }), valueSummary(entry, result.after, t, exists) + (result.snapshotId ? ' · ' + t('snapshotRef', { id: result.snapshotId }) : ''));
      }
    },
    onError: (error) => notify.error(t('zs_failed', { name: label }), error instanceof ApiError ? error.detail ?? undefined : undefined),
    onSettled: () => queryClient.invalidateQueries({ queryKey: settingsKey(zoneId) }),
  });
  const allowed = planAllows(plan, entry.minPlan);
  const unavailable = state && !state.available;
  const disabled = !canWrite || !allowed || Boolean(unavailable) || save.isPending;
  const immediate = commitsImmediately(entry);
  const current: Draft = draft ?? { key: 0, target: entry.target, value: save.isPending && save.variables !== undefined ? save.variables : live };
  const dirty = draft !== null && JSON.stringify(draft.value) !== JSON.stringify(live) && !draft.jsonError;

  return <div className="grid gap-3 border-b border-kumo-hairline px-4 py-3.5 last:border-b-0 md:grid-cols-[minmax(0,1fr)_minmax(14rem,22rem)] md:items-center md:gap-6">
    <div className="min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-kumo-default">{label}</span>
        <PlanTag entry={entry} />
      </div>
      <p className="mt-0.5 text-xs text-kumo-subtle">{entryDescription(entry, t)}</p>
      <code className="mt-1 block font-mono text-[0.6875rem] text-kumo-inactive">{entry.id}</code>
    </div>
    <div className="grid gap-2">
      {unavailable ? <span className="text-xs text-kumo-subtle" title={state.error}>{t('zs_unavailable')}</span>
        : !allowed ? <span className="text-xs text-kumo-subtle">{t('zs_needsPlan', { plan: t('bp_plan_' + entry.minPlan) })} · {optionLabel(entry.id, live, t, exists)}</span>
          : <fieldset disabled={disabled} className="contents">
            <ValueControl entry={entry} draft={current} label={label} onChange={(patch) => {
              if (disabled) return;
              const next = { ...current, ...patch };
              if (immediate && patch.value !== undefined) {
                if (JSON.stringify(patch.value) !== JSON.stringify(live)) save.mutate(patch.value);
              } else {
                setDraft(next);
              }
            }} />
          </fieldset>}
      {!immediate && !unavailable && allowed && canWrite && <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" icon={ArrowCounterClockwiseIcon} disabled={!draft || save.isPending} onClick={() => setDraft(null)}>{t('zs_reset')}</Button>
        <Button size="sm" variant="primary" icon={FloppyDiskIcon} disabled={!dirty} loading={save.isPending} onClick={() => draft && save.mutate(draft.value)}>{t('save')}</Button>
      </div>}
      <UnsavedChangesGuard busy={save.isPending}
        dirty={draft !== null && (Boolean(draft.jsonError) || JSON.stringify(draft.value) !== JSON.stringify(live))} />
    </div>
  </div>;
}

/** Every zone setting from the shared catalogue, grouped like the dashboard (SSL, security, speed, caching …). */
export function SettingsTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const [category, setCategory] = useState<ZoneSettingCategory>('ssl');
  const [query, setQuery] = useState('');
  const settings = useQuery({ queryKey: settingsKey(zoneId), queryFn: ({ signal }) => zoneSettingsApi.list(zoneId, signal) });
  const entries = ZONE_SETTINGS.map((setting: ZoneSettingDef) => settingEntry(setting));
  const states = new Map(settings.data?.settings.map((state) => [state.id, state]));
  const needle = query.trim().toLowerCase();
  const matches = (entry: CatalogEntry) => !needle || entry.id.includes(needle) || entryLabel(entry, entry.target, t).toLowerCase().includes(needle);
  const visible = entries.filter((entry) => (needle ? true : entry.group === category) && matches(entry));
  const plan = settings.data?.plan ?? 'free';
  const canWrite = (entry: CatalogEntry) => hasCapability(user, entry.group === 'ssl' ? 'ssl:write' : 'tweaks:write');

  return <div className="grid gap-4 lg:grid-cols-[13rem_minmax(0,1fr)] lg:items-start">
    <nav aria-label={t('zs_categories')} className="panel grid gap-0.5 p-1.5 lg:sticky lg:top-4">
      {ZONE_SETTING_CATEGORIES.map((name) => {
        const count = entries.filter((entry) => entry.group === name).length;
        const active = !needle && name === category;
        return <button key={name} type="button" aria-current={active ? 'true' : undefined} onClick={() => { setQuery(''); setCategory(name); }}
          className={'flex cursor-pointer items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors '
            + (active ? 'bg-kumo-tint text-kumo-default' : 'text-kumo-strong hover:bg-kumo-tint/60 hover:text-kumo-default')}>
          <span className="truncate">{t('zsc_' + name)}</span>
          <span className="text-xs tabular-nums text-kumo-subtle">{count}</span>
        </button>;
      })}
    </nav>
    <Panel
      title={needle ? t('zs_searchResults') : t('zsc_' + category)}
      description={t('zs_description')}
      actions={<>
        <SearchField value={query} onChange={setQuery} placeholder={t('zs_search')} className="w-full sm:w-56" />
        <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} title={t('refresh')}
          loading={settings.isFetching} onClick={() => void settings.refetch()} />
      </>}
    >
      {settings.data && <div className="flex flex-wrap items-center gap-2 border-b border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle">
        <PlanBadge id={plan} />
        {t('zs_planHint')}
      </div>}
      {settings.isPending ? <SkeletonRows rows={8} columns={2} />
        : settings.isError ? <PanelError error={settings.error} retry={() => void settings.refetch()} />
          : !visible.length ? <EmptyState title={t('noMatches')} compact />
            : visible.map((entry) => <SettingItem key={entry.id} zoneId={zoneId} entry={entry} state={states.get(entry.id)}
              plan={plan} canWrite={canWrite(entry)} />)}
    </Panel>
  </div>;
}
