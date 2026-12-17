import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { ArrowRightIcon, ArrowsClockwiseIcon, BroomIcon, CheckCircleIcon, LightningIcon, WarningCircleIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Confirm, ErrorNotice, Loading } from '../../components/ui';
import { Stat } from '../../components/layout';
import { AvailabilityBadge, Panel, PlanBadge, formatValue } from '../../components/workbench-ui';
import { ApiError, cacheApi, tweaksApi, type TweakAudit, type TweakValue } from '../../lib/api';
import { optimistic } from '../../lib/optimistic';
import { notify } from '../../lib/toast';
import { notifyWithUndo } from '../../lib/undo';
import { useCan } from '../../components/access';
import { RulePacksPanel } from './rule-packs-panel';

const tweaksKey = (zoneId: string) => ['zone', zoneId, 'tweaks'] as const;
type TweakList = Awaited<ReturnType<typeof tweaksApi.list>>;
const HIGHLIGHT = new Set(['enable_js', 'ech', 'tiered_cache', 'leaked_credential_check']);
const CATEGORY_ORDER = ['bot', 'security', 'cache', 'protocol', 'html'];

function blocked(tweak: TweakAudit) {
  return tweak.availability === 'pro_required' || tweak.availability === 'enterprise_required';
}

/**
 * One tweak per row: what it is on the left, where it stands (current → recommended) and the one useful
 * action on the right. Rows share a grid, so values and buttons line up down the whole list.
 */
function TweakRow({ tweak, canWrite, busy, onApply }: {
  tweak: TweakAudit;
  canWrite: boolean;
  busy: boolean;
  onApply: (tweak: TweakAudit, value: TweakValue) => void;
}) {
  const { t } = useTranslation();
  const title = t('tweak_' + tweak.id, { defaultValue: tweak.title });
  const description = t('tweakDesc_' + tweak.id, { defaultValue: tweak.description });
  const options: TweakValue[] = typeof tweak.recommended === 'boolean' ? [true, false]
    : tweak.recommended === 'on' || tweak.recommended === 'off' ? ['on', 'off'] : [];
  const alternative = options.find((option) => option !== tweak.current && option !== tweak.recommended);
  const actionable = tweak.recommended !== null && tweak.compliant !== true;

  return <li className="grid gap-x-8 gap-y-3 px-4 py-3.5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center">
    <div className="flex min-w-0 gap-3">
      <span className="mt-0.5 shrink-0 text-base">
        {tweak.compliant === true ? <CheckCircleIcon className="text-kumo-success" weight="fill" aria-label={t('compliant')} />
          : tweak.compliant === false ? <WarningCircleIcon className="text-kumo-warning" weight="fill" aria-label={t('notCompliant')} />
            : <WarningCircleIcon className="text-kumo-subtle" aria-label={t('unknown')} />}
      </span>
      <div className="min-w-0">
        <h3 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-medium">
          {title}
          {HIGHLIGHT.has(tweak.id) && <Badge variant="beta">{t('hiddenSwitch')}</Badge>}
          <AvailabilityBadge value={tweak.availability} />
        </h3>
        <p className="mt-1 max-w-[76ch] text-xs leading-relaxed text-kumo-subtle">{description}</p>
        <code className="mt-1.5 block truncate text-[0.7rem] text-kumo-inactive" title={tweak.api}>{tweak.api}</code>
        {tweak.error && <p className="mt-1 text-xs text-kumo-danger">{tweak.error}</p>}
        {tweak.purgeRecommended && actionable && <p className="mt-1 flex items-center gap-1 text-xs text-kumo-subtle"><BroomIcon aria-hidden />{t('purgeAfterApply')}</p>}
      </div>
    </div>
    <div className="flex flex-wrap items-center gap-3 pl-7 lg:justify-end lg:pl-0">
      <span className="fh-tweak-values" role="group" aria-label={t('currentValue') + ' ' + formatValue(tweak.current) + (actionable ? ', ' + t('recommendedValue') + ' ' + formatValue(tweak.recommended) : '')}>
        <code data-tip={t('currentValue')}>{formatValue(tweak.current)}</code>
        {actionable && <>
          <ArrowRightIcon aria-hidden className="text-kumo-inactive" />
          <code data-tip={t('recommendedValue')} data-recommended>{formatValue(tweak.recommended)}</code>
        </>}
      </span>
      {canWrite && <span className="flex w-40 justify-end">
        {actionable ? <Button size="sm" variant="primary" icon={LightningIcon} disabled={busy} onClick={() => onApply(tweak, tweak.recommended!)}>
          {blocked(tweak) ? t('forceApply') : t('applyRecommended')}
        </Button> : alternative !== undefined ? <Button size="sm" disabled={busy} onClick={() => onApply(tweak, alternative)}>
          {t('setValue', { value: formatValue(alternative) })}
        </Button> : null}
      </span>}
    </div>
  </li>;
}

export function TweaksTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan('tweaks:write');
  const canPurge = useCan('cache:purge');
  const [purgeSuggested, setPurgeSuggested] = useState(false);
  const [forcing, setForcing] = useState<{ tweak: TweakAudit; value: TweakValue } | null>(null);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const tweaks = useQuery({ queryKey: tweaksKey(zoneId), queryFn: ({ signal }) => tweaksApi.list(zoneId, signal) });
  type ApplyInput = { tweak: TweakAudit; value: TweakValue; force?: boolean; undo?: boolean };
  const apply = useMutation(optimistic(tweaksKey(zoneId), (data: TweakList, { tweak, value }: ApplyInput) => ({
    ...data,
    tweaks: data.tweaks.map((item) => item.id === tweak.id
      ? { ...item, current: value, compliant: item.recommended === null ? item.compliant : value === item.recommended } : item),
  }), {
    mutationFn: ({ tweak, value, force }) => tweaksApi.apply(zoneId, tweak.id, { value, force }),
    // The Security tab's leaked credentials panel shows the same switch.
    invalidate: [['zone', zoneId, 'snapshots'], ['zone', zoneId, 'leaked-credentials']],
    silent: (error) => error instanceof ApiError && error.status === 422,
    onSuccess: (result, { tweak, undo, force }) => {
      setForcing(null);
      setPurgeSuggested(result.purgeRecommended);
      if (!result.changed) return notify.info(t('noChange'));
      const message = t('tweakApplied', { value: formatValue(result.after) });
      // The previous value is one click away for a few seconds; every write also left a snapshot.
      if (undo || tweak.current === null) notify.success(undo ? t('ux_restored') : message);
      else notifyWithUndo(message, () => apply.mutate({ tweak: { ...tweak, current: result.after as TweakValue }, value: tweak.current as TweakValue, force, undo: true }));
      if (result.purgeRecommended) notify.warning(t('purgeRecommendedTitle'), t('purgeRecommendedDescription'));
    },
  }));
  const purge = useMutation({
    mutationFn: () => cacheApi.purge(zoneId, { purge_everything: true }),
    onSuccess: () => { setConfirmPurge(false); setPurgeSuggested(false); notify.success(t('purgedEverything')); },
  });

  function onApply(tweak: TweakAudit, value: TweakValue) {
    if (blocked(tweak)) setForcing({ tweak, value });
    else apply.mutate({ tweak, value });
  }

  if (tweaks.isPending) return <Loading />;
  if (tweaks.isError) return <ErrorNotice error={tweaks.error} retry={() => void tweaks.refetch()} />;
  const { summary, zone } = tweaks.data;
  const groups = [...new Set([...CATEGORY_ORDER, ...tweaks.data.tweaks.map((tweak) => tweak.category)])]
    .map((category) => [category, tweaks.data.tweaks.filter((tweak) => tweak.category === category)] as const)
    .filter(([, items]) => items.length);

  return <div className="grid gap-4">
    <Panel
      title={t('powerTweaksAudit')}
      description={t('powerTweaksAuditDescription')}
      actions={<>
        {purgeSuggested && canPurge && <Button size="sm" variant="primary" icon={BroomIcon}
          onClick={() => { purge.reset(); setConfirmPurge(true); }}>{t('purgeEverything')}</Button>}
        <PlanBadge id={zone.plan} />
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={tweaks.isFetching} onClick={() => void tweaks.refetch()}>{t('refresh')}</Button>
      </>}
    >
      <div className="grid grid-cols-3 gap-3 p-3 sm:px-4">
        {([['tweaksTotal', summary.total], ['tweaksCompliant', summary.compliant], ['tweaksActionable', summary.actionable]] as const).map(([label, value]) =>
          <Stat key={label} label={t(label)} value={value} />)}
      </div>
      <div className="flex flex-wrap gap-2 border-t border-kumo-line p-3 text-xs sm:px-4">
        <span className="text-kumo-subtle">{t('planMatrix')}:</span>
        {(['available', 'api_only', 'pro_required', 'enterprise_required'] as const).map((value) => <AvailabilityBadge key={value} value={value} />)}
      </div>
    </Panel>
    <RulePacksPanel zoneId={zoneId} plan={zone.plan} />
    {groups.map(([category, items]) => <Panel key={category} title={t('cat_' + category, { defaultValue: category })}>
      <ul className="divide-y divide-kumo-line">
        {items.map((tweak) => <TweakRow key={tweak.id} tweak={tweak} canWrite={canWrite} busy={apply.isPending} onApply={onApply} />)}
      </ul>
    </Panel>)}
    {confirmPurge && <Confirm
      title={t('purgeEverything')}
      description={t('purgeEverythingPrompt')}
      action={t('purgeEverything')}
      busy={purge.isPending}
      error={purge.error}
      onClose={() => setConfirmPurge(false)}
      onConfirm={() => purge.mutate()}
    />}
    {forcing && <Confirm
      title={t('forceApplyTitle')}
      description={t('forceApplyPrompt', { name: t('tweak_' + forcing.tweak.id, { defaultValue: forcing.tweak.title }) })}
      action={t('forceApply')}
      busy={apply.isPending}
      error={apply.error}
      onClose={() => setForcing(null)}
      onConfirm={() => apply.mutate({ ...forcing, force: true })}
    />}
  </div>;
}
