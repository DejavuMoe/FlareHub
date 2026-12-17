import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { VARIANT_CONTENT_TYPES, VARIANT_EXTENSIONS } from '@flarehub/shared';
import { ArrowsClockwiseIcon, ImagesIcon, PencilSimpleIcon, PlusIcon, TrashIcon, XIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PlanLocked, PlanNeedBadge, useCan } from '../../components/access';
import { EmptyState, Panel, SkeletonRows } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { Confirm, ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { SettingRow } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import {
  cachePerformanceApi, cachePerformanceKeys, clearRunning, type CachePerformance, type Feature, type OnOffValue, type Variants,
} from '../../lib/api-cache-performance';
import { optimistic } from '../../lib/optimistic';
import { notifyWithUndo } from '../../lib/undo';

type Switchable = 'cacheReserve' | 'regionalTieredCache' | 'argoSmartRouting';

/** `image/webp` → `WebP`. */
const typeLabel = (type: string) => {
  const name = type.replace(/^image\//, '');
  return name === 'webp' ? 'WebP' : name === 'avif' ? 'AVIF' : name === 'jp2' ? 'JPEG 2000' : name.toUpperCase();
};

function useOverview(zoneId: string) {
  return useQuery({
    queryKey: cachePerformanceKeys.overview(zoneId),
    queryFn: ({ signal }) => cachePerformanceApi.overview(zoneId, signal),
    // A running Cache Reserve clear finishes on its own: check back until it has.
    refetchInterval: (query) => {
      const reserve = query.state.data?.cacheReserve;
      return reserve?.available && clearRunning(reserve.clear) ? 10_000 : false;
    },
  });
}

/** Why a feature cannot be switched here: the plan it needs, or that the zone has not bought it. */
function Missing({ feature, notSubscribed }: { feature: Feature<object>; notSubscribed: string }) {
  if (feature.available) return null;
  if (feature.reason === 'plan') return <PlanNeedBadge need={feature.needs} />;
  return <span className="text-xs text-kumo-subtle" title={feature.message}>{notSubscribed}</span>;
}

/**
 * Cache Reserve (with clearing it), Regional Tiered Cache and Argo Smart Routing: each a switch, each a separate
 * product the zone may not have.
 */
export function CachePerformancePanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('cache:purge');
  const key = cachePerformanceKeys.overview(zoneId);
  const overview = useOverview(zoneId);
  const [confirmClear, setConfirmClear] = useState(false);
  const name = (field: Switchable) => t('cp_name_' + field);

  const toggle = useMutation(optimistic(key, (data: CachePerformance, { field, value }: { field: Switchable; value: OnOffValue }) => {
    const feature = data[field];
    return feature.available ? { ...data, [field]: { ...feature, value } } : data;
  }, {
    mutationFn: ({ field, value }) => cachePerformanceApi.update(zoneId, { [field]: value }),
    failed: t('cp_toggleFailed'),
    onSuccess: (_, { field, value }) => {
      void queryClient.invalidateQueries({ queryKey: ['zone', zoneId, 'snapshots'] });
      notifyWithUndo(t(value === 'on' ? 'cp_turnedOn' : 'cp_turnedOff', { name: name(field) }),
        () => toggle.mutate({ field, value: value === 'on' ? 'off' : 'on' }));
    },
  }));

  const clear = useMutation({
    mutationFn: () => cachePerformanceApi.clearReserve(zoneId),
    onSuccess: ({ clear: started }) => {
      setConfirmClear(false);
      queryClient.setQueryData<CachePerformance>(key, (data) => data && data.cacheReserve.available
        ? { ...data, cacheReserve: { ...data.cacheReserve, clear: started } } : data);
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });

  const row = (field: Switchable, description: string, extra?: { warning?: string; locked?: boolean; notSubscribed?: string }) => {
    const feature = overview.data![field];
    const usable = feature.available && feature.editable;
    return <SettingRow key={field} label={name(field)} description={description} warning={extra?.warning}>
      {!feature.available ? <Missing feature={feature} notSubscribed={extra?.notSubscribed ?? t('cp_notSubscribed')} />
        : !feature.editable ? <span className="text-xs text-kumo-subtle">{extra?.notSubscribed ?? t('cp_notSubscribed')}</span>
          : null}
      {usable && <Switch aria-label={name(field)} checked={feature.value === 'on'} disabled={!canWrite || extra?.locked}
        onCheckedChange={(on) => toggle.mutate({ field, value: on ? 'on' : 'off' })} />}
    </SettingRow>;
  };

  const data = overview.data;
  const reserve = data?.cacheReserve;
  const running = reserve?.available ? clearRunning(reserve.clear) : false;

  const clearRow = () => {
    if (!reserve?.available) return null;
    const last = reserve.clear;
    const description = running
      ? <>{t('cp_clearRunning')} <IsoDate value={last!.startedAt} /></>
      : reserve.value === 'on' ? t('cp_clearNeedsOff')
        : last ? <>{t('cp_clearLast')} <IsoDate value={last.endedAt ?? last.startedAt} /></>
          : t('cp_clearDescription');
    return <SettingRow label={t('cp_clear')} description={description}>
      {running && <Badge variant="info">{t('cp_clearing')}</Badge>}
      <Button size="sm" variant="secondary-destructive" icon={TrashIcon} disabled={!canWrite || running || reserve.value === 'on'}
        onClick={() => { clear.reset(); setConfirmClear(true); }}>{t('cp_clearAction')}</Button>
    </SettingRow>;
  };

  return <Panel title={t('cp_title')} description={t('cp_description')}
    actions={<Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} title={t('refresh')}
      loading={overview.isFetching} onClick={() => void overview.refetch()} />}>
    {overview.isPending ? <SkeletonRows rows={4} columns={2} />
      : overview.isError ? <div className="p-4"><ErrorNotice error={overview.error} retry={() => void overview.refetch()} /></div>
        : <>
          {row('cacheReserve', t('cp_reserveDescription'), {
            locked: running,
            warning: running ? t('cp_reserveLocked') : undefined,
            notSubscribed: t('cp_reserveNotSubscribed'),
          })}
          {clearRow()}
          {row('regionalTieredCache', t('cp_regionalDescription'))}
          {row('argoSmartRouting', t('cp_argoDescription'), { notSubscribed: t('cp_argoNotSubscribed') })}
        </>}
    {confirmClear && <Confirm title={t('cp_clearConfirmTitle')} description={t('cp_clearConfirm')} action={t('cp_clearAction')}
      busy={clear.isPending} error={clear.error} onClose={() => setConfirmClear(false)} onConfirm={() => clear.mutate()} />}
  </Panel>;
}

/** Cache variants (Enterprise): for each file extension, the image types Cloudflare may serve in its place. */
export function CacheVariantsPanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('cache:purge');
  const key = cachePerformanceKeys.overview(zoneId);
  const overview = useOverview(zoneId);
  const [editing, setEditing] = useState(false);

  const save = useMutation(optimistic(key, (data: CachePerformance, { value }: { value: Variants | null; previous: Variants | null; undo?: boolean }) =>
    data.variants.available ? { ...data, variants: { ...data.variants, value } } : data, {
    mutationFn: ({ value }) => cachePerformanceApi.setVariants(zoneId, { value }),
    failed: t('cp_variantsFailed'),
    onSuccess: (result, { value, previous, undo }) => {
      setEditing(false);
      void queryClient.invalidateQueries({ queryKey: ['zone', zoneId, 'snapshots'] });
      if (undo || !result.changed) return;
      notifyWithUndo(t(value ? 'cp_variantsSaved' : 'cp_variantsRemoved'), () => save.mutate({ value: previous, previous: value, undo: true }));
    },
  }));

  const variants = overview.data?.variants;
  const value = variants?.available ? variants.value : null;
  const entries = Object.entries(value ?? {});

  let body;
  if (overview.isPending) body = <SkeletonRows rows={2} columns={2} />;
  else if (overview.isError) body = <div className="p-4"><ErrorNotice error={overview.error} retry={() => void overview.refetch()} /></div>;
  else if (!variants!.available) {
    body = variants!.reason === 'plan'
      ? <PlanLocked need="enterprise" current={overview.data!.zone.plan} description={t('cp_variantsLocked')} />
      : <EmptyState compact icon={ImagesIcon} title={t('cp_variantsUnavailable')} description={variants!.message} />;
  } else if (!entries.length) {
    body = <EmptyState compact icon={ImagesIcon} title={t('cp_variantsEmpty')} description={t('cp_variantsEmptyHint')}
      action={canWrite ? <Button size="sm" icon={PlusIcon} onClick={() => { save.reset(); setEditing(true); }}>{t('cp_variantsAdd')}</Button> : undefined} />;
  } else {
    body = <ul className="m-0 list-none p-0">
      {entries.map(([ext, types]) => <li key={ext} className="flex flex-wrap items-center gap-2 border-b border-kumo-hairline px-4 py-2.5 last:border-b-0">
        <code className="w-16 text-sm">.{ext}</code>
        <span className="text-xs text-kumo-subtle" aria-hidden>→</span>
        <span className="sr-only">{t('cp_variantsServedAs')}</span>
        {types.map((type) => <Badge key={type} variant="secondary">{typeLabel(type)}</Badge>)}
      </li>)}
    </ul>;
  }

  const editable = variants?.available && canWrite;
  return <Panel title={t('cp_variantsTitle')} description={t('cp_variantsDescription')}
    actions={editable && entries.length > 0 ? <div className="flex gap-1">
      <Button size="sm" variant="ghost" icon={TrashIcon} onClick={() => save.mutate({ value: null, previous: value })}>{t('cp_variantsRemoveAll')}</Button>
      <Button size="sm" icon={PencilSimpleIcon} onClick={() => { save.reset(); setEditing(true); }}>{t('edit')}</Button>
    </div> : undefined}>
    {body}
    {editing && <VariantsEditor initial={value} busy={save.isPending} error={save.error}
      onClose={() => setEditing(false)} onSave={(next) => save.mutate({ value: next, previous: value })} />}
  </Panel>;
}

function VariantsEditor({ initial, busy, error, onClose, onSave }: {
  initial: Variants | null;
  busy: boolean;
  error: unknown;
  onClose: () => void;
  onSave: (value: Variants | null) => void;
}) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<Array<[string, string[]]>>(() => Object.entries(initial ?? {}));
  const [shown, setShown] = useState(false);
  const used = new Set(rows.map(([ext]) => ext));
  const left = VARIANT_EXTENSIONS.filter((ext) => !used.has(ext));
  const emptyRow = rows.findIndex(([, types]) => !types.length);
  const dirty = JSON.stringify(rows) !== JSON.stringify(Object.entries(initial ?? {}));

  const toggleType = (index: number, type: string) => setRows((current) => current.map((row, i) => i !== index ? row
    : [row[0], row[1].includes(type) ? row[1].filter((item) => item !== type) : [...row[1], type]]));

  function submit(event: FormEvent) {
    event.preventDefault();
    setShown(true);
    if (emptyRow >= 0) {
      document.querySelector<HTMLElement>(`[data-variant-row="${emptyRow}"] button[aria-pressed]`)?.focus();
      return;
    }
    onSave(rows.length ? Object.fromEntries(rows) : null);
  }

  return <Modal title={t('cp_variantsEdit')} description={t('cp_variantsEditHint')} onClose={onClose} busy={busy} dirty={dirty} wide>
    <form className="grid gap-4" onSubmit={submit} noValidate>
      {rows.length === 0 && <p className="m-0 text-sm text-kumo-subtle">{t('cp_variantsNone')}</p>}
      {rows.map(([ext, types], index) => {
        const invalid = shown && !types.length;
        return <fieldset key={ext} data-variant-row={index} aria-invalid={invalid || undefined}
          className={'m-0 grid gap-2 rounded-lg border p-3 ' + (invalid ? 'border-kumo-danger' : 'border-kumo-line')}>
          <legend className="sr-only">{t('cp_variantsFor', { ext })}</legend>
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm"><code>.{ext}</code> <span className="text-kumo-subtle">{t('cp_variantsMayBe')}</span></span>
            <Button type="button" size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('cp_variantsRemove', { ext })}
              title={t('cp_variantsRemove', { ext })} onClick={() => setRows((current) => current.filter((_, i) => i !== index))} />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {VARIANT_CONTENT_TYPES.map((type) => {
              const on = types.includes(type);
              return <button key={type} type="button" aria-pressed={on}
                onClick={() => toggleType(index, type)}
                className={'inline-flex h-7 cursor-pointer items-center rounded-full border px-2.5 text-xs transition-colors duration-150 ease-out '
                  + (on ? 'border-kumo-brand bg-kumo-info-tint text-kumo-default'
                    : 'border-kumo-line bg-kumo-base text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default')}>
                {typeLabel(type)}
              </button>;
            })}
          </div>
          {invalid && <p className="m-0 text-xs text-kumo-danger">{t('cp_variantsPickOne')}</p>}
        </fieldset>;
      })}
      {left.length > 0 && <Select aria-label={t('cp_variantsAddExtension')} value="" placeholder={t('cp_variantsAddExtension')} size="sm" className="w-56"
        onChange={(ext) => ext && setRows((current) => [...current, [ext, ['image/webp']]])}
        options={left.map((ext) => ({ value: ext, label: '.' + ext }))} />}
      <ErrorNotice error={error} />
      <FormActions submit={t('save')} onClose={onClose} busy={busy} />
    </form>
  </Modal>;
}
