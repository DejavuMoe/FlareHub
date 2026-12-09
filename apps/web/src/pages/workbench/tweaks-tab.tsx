import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { ArrowsClockwiseIcon, BroomIcon, CheckCircleIcon, LightningIcon, WarningCircleIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Confirm, ErrorNotice, Loading } from '../../components/ui';
import { AvailabilityBadge, Panel, PlanBadge, SuccessNote, formatValue } from '../../components/workbench-ui';
import { cacheApi, hasCapability, queryClient, tweaksApi, type TweakAudit, type TweakValue } from '../../lib/api';
import { usePrincipal } from '../auth';

const tweaksKey = (zoneId: string) => ['zone', zoneId, 'tweaks'] as const;
const HIGHLIGHT = new Set(['enable_js', 'ech', 'tiered_cache', 'leaked_credential_check']);
const CATEGORY_ORDER = ['bot', 'security', 'cache', 'protocol', 'html'];

function blocked(tweak: TweakAudit) {
  return tweak.availability === 'pro_required' || tweak.availability === 'enterprise_required';
}

function TweakCard({ tweak, canWrite, busy, onApply }: {
  tweak: TweakAudit;
  canWrite: boolean;
  busy: boolean;
  onApply: (tweak: TweakAudit, value: TweakValue) => void;
}) {
  const { t } = useTranslation();
  const title = t('tweak_' + tweak.id, { defaultValue: tweak.title });
  const description = t('tweakDesc_' + tweak.id, { defaultValue: tweak.description });
  const highlight = HIGHLIGHT.has(tweak.id);
  const options: TweakValue[] = typeof tweak.recommended === 'boolean' ? [true, false]
    : tweak.recommended === 'on' || tweak.recommended === 'off' ? ['on', 'off'] : [];
  const alternative = options.find((option) => option !== tweak.current && option !== tweak.recommended);

  return <article className={'panel grid gap-3 p-4 ' + (highlight ? 'ring-1 ring-kumo-brand/40' : '')}>
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 flex-1 basis-56">
        <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
          {tweak.compliant === true ? <CheckCircleIcon className="text-kumo-success" weight="fill" aria-label={t('compliant')} />
            : tweak.compliant === false ? <WarningCircleIcon className="text-kumo-warning" weight="fill" aria-label={t('notCompliant')} />
              : <WarningCircleIcon className="text-kumo-subtle" aria-label={t('unknown')} />}
          {title}
          {highlight && <Badge variant="beta">{t('hiddenSwitch')}</Badge>}
        </h3>
        <p className="mt-1 text-xs leading-relaxed text-kumo-subtle">{description}</p>
      </div>
      <AvailabilityBadge value={tweak.availability} />
    </div>
    <dl className="grid grid-cols-2 gap-2 text-xs">
      <div><dt className="text-kumo-subtle">{t('currentValue')}</dt><dd><code>{formatValue(tweak.current)}</code></dd></div>
      <div><dt className="text-kumo-subtle">{t('recommendedValue')}</dt><dd><code>{formatValue(tweak.recommended)}</code></dd></div>
    </dl>
    <code className="block truncate text-[0.7rem] text-kumo-subtle" title={tweak.api}>{tweak.api}</code>
    {tweak.error && <p className="text-xs text-kumo-danger">{tweak.error}</p>}
    {tweak.purgeRecommended && <p className="flex items-center gap-1 text-xs text-kumo-subtle"><BroomIcon aria-hidden />{t('purgeAfterApply')}</p>}
    {canWrite && <div className="flex flex-wrap gap-2">
      {tweak.recommended !== null && tweak.compliant !== true && <Button size="sm" variant="primary" icon={LightningIcon}
        disabled={busy} onClick={() => onApply(tweak, tweak.recommended!)}>
        {blocked(tweak) ? t('forceApply') : t('applyRecommended')}
      </Button>}
      {alternative !== undefined && <Button size="sm" disabled={busy} onClick={() => onApply(tweak, alternative)}>
        {t('setValue', { value: formatValue(alternative) })}
      </Button>}
    </div>}
  </article>;
}

export function TweaksTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'tweaks:write');
  const canPurge = hasCapability(user, 'cache:purge');
  const [notice, setNotice] = useState('');
  const [purgeSuggested, setPurgeSuggested] = useState(false);
  const [forcing, setForcing] = useState<{ tweak: TweakAudit; value: TweakValue } | null>(null);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const tweaks = useQuery({ queryKey: tweaksKey(zoneId), queryFn: ({ signal }) => tweaksApi.list(zoneId, signal) });
  const apply = useMutation({
    mutationFn: ({ tweak, value, force }: { tweak: TweakAudit; value: TweakValue; force?: boolean }) =>
      tweaksApi.apply(zoneId, tweak.id, { value, force }),
    onMutate: () => { setNotice(''); setPurgeSuggested(false); },
    onSuccess: (result) => {
      setForcing(null);
      setNotice((result.changed ? t('tweakApplied', { value: formatValue(result.after) }) : t('noChange')) +
        (result.snapshotId ? ' · ' + t('snapshotRef', { id: result.snapshotId }) : ''));
      setPurgeSuggested(result.purgeRecommended);
    },
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: tweaksKey(zoneId) }),
      queryClient.invalidateQueries({ queryKey: ['zone', zoneId, 'snapshots'] }),
    ]),
  });
  const purge = useMutation({
    mutationFn: () => cacheApi.purge(zoneId, { purge_everything: true }),
    onSuccess: () => { setConfirmPurge(false); setPurgeSuggested(false); setNotice(t('purgedEverything')); },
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
        <PlanBadge id={zone.plan} />
        <Button size="sm" icon={ArrowsClockwiseIcon} loading={tweaks.isFetching} onClick={() => void tweaks.refetch()}>{t('refresh')}</Button>
      </>}
    >
      <div className="grid grid-cols-3 gap-3 p-3 sm:px-4">
        {([['tweaksTotal', summary.total], ['tweaksCompliant', summary.compliant], ['tweaksActionable', summary.actionable]] as const).map(([label, value]) =>
          <div key={label}>
            <div className="text-xs text-kumo-subtle">{t(label)}</div>
            <div className="text-2xl font-semibold tabular-nums">{value}</div>
          </div>)}
      </div>
      <div className="flex flex-wrap gap-2 border-t border-kumo-line p-3 text-xs sm:px-4">
        <span className="text-kumo-subtle">{t('planMatrix')}:</span>
        {(['available', 'api_only', 'pro_required', 'enterprise_required'] as const).map((value) => <AvailabilityBadge key={value} value={value} />)}
      </div>
    </Panel>
    <SuccessNote>{notice}</SuccessNote>
    {!forcing && !confirmPurge && <ErrorNotice error={apply.error ?? purge.error} />}
    {purgeSuggested && <Banner
      variant="alert"
      title={t('purgeRecommendedTitle')}
      description={t('purgeRecommendedDescription')}
      action={canPurge && <Button size="sm" icon={BroomIcon} onClick={() => { purge.reset(); setConfirmPurge(true); }}>{t('purgeEverything')}</Button>}
    />}
    {groups.map(([category, items]) => <section key={category} className="grid gap-2">
      <h2 className="text-sm font-semibold text-kumo-subtle">{t('cat_' + category, { defaultValue: category })}</h2>
      <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
        {items.map((tweak) => <TweakCard key={tweak.id} tweak={tweak} canWrite={canWrite}
          busy={apply.isPending} onApply={onApply} />)}
      </div>
    </section>)}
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
