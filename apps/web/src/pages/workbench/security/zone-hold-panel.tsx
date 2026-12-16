import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowsClockwiseIcon, ClockCountdownIcon, HandPalmIcon, LockSimpleIcon, PlayIcon, ShieldCheckIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PanelError, SkeletonRows } from '../../../components/layout';
import { DialogActions } from '../../../components/network-ui';
import { Modal } from '../../../components/ui';
import { Panel, Segmented } from '../../../components/workbench-ui';
import { hasCapability, queryClient } from '../../../lib/api';
import { zoneHoldApi, zoneHoldKey, type ZoneHold, type ZoneHoldView } from '../../../lib/api-security';
import { useCommands } from '../../../lib/commands';
import { hotkey } from '../../../lib/hotkeys';
import { optimistic } from '../../../lib/optimistic';
import { notify } from '../../../lib/toast';
import { notifyWithUndo } from '../../../lib/undo';
import { usePrincipal } from '../../auth';
import { RELEASE_HOURS, holdBadge, predictHold, releaseEnd, undoSteps, type HoldStep } from './protection-model';

const route = getRouteApi('/_app/zones/$zoneId');
const RELEASE_ITEM = 'hold-release';

function runStep(zoneId: string, step: HoldStep) {
  switch (step.op) {
    case 'enable': return zoneHoldApi.enable(zoneId, step.includeSubdomains);
    case 'subdomains': return zoneHoldApi.setSubdomains(zoneId, step.includeSubdomains);
    case 'release': return zoneHoldApi.release(zoneId, step.until);
    case 'remove': return zoneHoldApi.remove(zoneId);
  }
}

/** "in 5 hours" / "5 小时后", in the largest unit that keeps a whole number. */
function relative(iso: string, language: string | undefined, now = Date.now()) {
  const minutes = Math.round((Date.parse(iso) - now) / 60_000);
  const format = new Intl.RelativeTimeFormat(language, { numeric: 'auto' });
  if (Math.abs(minutes) < 60) return format.format(minutes, 'minute');
  if (Math.abs(minutes) < 48 * 60) return format.format(Math.round(minutes / 60), 'hour');
  return format.format(Math.round(minutes / 1440), 'day');
}

/**
 * Zone Hold (Enterprise): keeps the zone's hostname, and optionally its subdomains and custom hostnames, from being
 * added to another account. Every change shows at once and offers Undo; `item=hold-release` opens the release dialog.
 */
export function ZoneHoldPanel({ zoneId }: { zoneId: string }) {
  const { t, i18n } = useTranslation();
  const canManage = hasCapability(usePrincipal(), 'zone:manage');
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const key = zoneHoldKey(zoneId);
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => zoneHoldApi.get(zoneId, signal) });
  const data = query.data;
  // The subdomain choice before the hold exists; afterwards the switch changes the hold itself.
  const [subdomains, setSubdomains] = useState(true);

  const setItem = (next: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'security' as const, item: next }), replace: !next,
  });
  const time = (iso: string) => new Date(iso).toLocaleString(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' });

  type Change = { steps: HoldStep[]; before: ZoneHold; message: string; undo?: boolean };
  const change = useMutation(optimistic(key, (cached: ZoneHoldView, { steps }: Change) => ({ ...cached, hold: predictHold(cached.hold, steps) }), {
    mutationFn: async ({ steps }) => {
      let result: { hold: ZoneHold } | undefined;
      for (const step of steps) result = await runStep(zoneId, step);
      return result!;
    },
    failed: t('hold_failed'),
    onSuccess: (result, vars) => {
      queryClient.setQueryData<ZoneHoldView>(key, (cached) => cached && { ...cached, hold: result.hold });
      if (vars.undo) {
        notify.info(t('ux_undone'));
        return;
      }
      notifyWithUndo(vars.message, () => change.mutate({ steps: undoSteps(result.hold, vars.before), before: result.hold, message: '', undo: true }));
    },
  }));
  const apply = (steps: HoldStep[], message: string) => data && change.mutate({ steps, before: data.hold, message });

  const hold = data?.hold;
  const zoneName = data?.zone.name ?? '';
  const locked = data ? !data.available && data.hold.state === 'off' : false;
  const enable = () => hold && apply([{ op: 'enable', includeSubdomains: hold.state === 'off' ? subdomains : hold.includeSubdomains }],
    t(hold.state === 'released' ? 'hold_resumed' : 'hold_enabled', { zone: zoneName }));
  const remove = () => apply([{ op: 'remove' }], t('hold_removed', { zone: zoneName }));

  useCommands([
    { id: 'hold.refresh', title: t('hold_refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'refresh zone hold 刷新 区域保留', run: () => void query.refetch() },
    canManage && hold?.state === 'on' && { id: 'hold.release', title: t('hold_releaseTitle'), icon: ClockCountdownIcon,
      keywords: 'release zone hold temporarily 临时解除 区域保留', run: () => setItem(RELEASE_ITEM) },
    canManage && hold && hold.state !== 'on' && !locked && { id: 'hold.enable', title: t(hold.state === 'released' ? 'hold_resume' : 'hold_enable'),
      icon: ShieldCheckIcon, keywords: 'enable resume zone hold 启用 恢复 区域保留', run: enable },
  ]);

  return <Panel title={<span className="inline-flex items-center gap-2"><HandPalmIcon size={16} aria-hidden />{t('hold_title')}</span>}
    description={t('hold_description')}
    actions={<Button size="sm" icon={ArrowsClockwiseIcon} loading={query.isFetching && !query.isPending} onClick={() => void query.refetch()} {...hotkey('r')}>
      {t('refresh')}
    </Button>}>
    {query.isPending ? <SkeletonRows rows={2} columns={2} />
      : query.isError ? <PanelError error={query.error} retry={() => void query.refetch()} />
        : data && hold && (locked
          ? <EmptyState compact icon={LockSimpleIcon} title={t('hold_enterpriseTitle')}
            description={t('hold_enterpriseDescription', { zone: zoneName, plan: t(data.zone.plan) })} />
          : <div className="grid gap-4 p-4">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <Badge appearance="dot" variant={holdBadge[hold.state]}>{t('hold_state_' + hold.state)}</Badge>
              <p className="min-w-0 text-sm text-kumo-default">
                {hold.state === 'on' ? t(hold.includeSubdomains ? 'hold_onWithSubdomains' : 'hold_on', { zone: zoneName })
                  : hold.state === 'released' && hold.releasedUntil
                    ? t('hold_releasedUntil', { relative: relative(hold.releasedUntil, i18n.resolvedLanguage), time: time(hold.releasedUntil) })
                    : t('hold_off', { zone: zoneName })}
              </p>
            </div>
            <div className="grid gap-1">
              <Switch label={t('hold_subdomains')} disabled={!canManage}
                checked={hold.state === 'off' ? subdomains : hold.includeSubdomains}
                onCheckedChange={(checked) => {
                  if (hold.state === 'off') setSubdomains(checked);
                  else apply([{ op: 'subdomains', includeSubdomains: checked }], t(checked ? 'hold_subdomainsOn' : 'hold_subdomainsOff', { zone: zoneName }));
                }} />
              <span className="text-xs text-kumo-subtle">{t('hold_subdomainsHint', { zone: zoneName })}</span>
            </div>
            {canManage ? <div className="flex flex-wrap items-center gap-2">
              {hold.state === 'off' && <Button variant="primary" icon={ShieldCheckIcon} onClick={enable}>{t('hold_enable')}</Button>}
              {hold.state === 'released' && <Button variant="primary" icon={PlayIcon} onClick={enable}>{t('hold_resume')}</Button>}
              {hold.state !== 'off' && <Button icon={ClockCountdownIcon} onClick={() => setItem(RELEASE_ITEM)}>
                {t(hold.state === 'released' ? 'hold_changeRelease' : 'hold_release')}
              </Button>}
              {hold.state !== 'off' && <Button variant="ghost" icon={TrashIcon} className="text-kumo-danger" onClick={remove}>{t('hold_remove')}</Button>}
            </div> : <p className="text-xs text-kumo-subtle">{t('hold_readOnly', { cap: t('capZoneManage') })}</p>}
          </div>)}
    {item === RELEASE_ITEM && canManage && hold && hold.state !== 'off' && <ReleaseDialog zone={zoneName} hold={hold}
      onClose={() => setItem(undefined)}
      onRelease={(until) => {
        setItem(undefined);
        apply([{ op: 'release', until }], t('hold_released', { zone: zoneName, time: time(until) }));
      }} />}
  </Panel>;
}

function ReleaseDialog({ zone, hold, onClose, onRelease }: { zone: string; hold: ZoneHold; onClose: () => void; onRelease: (until: string) => void }) {
  const { t, i18n } = useTranslation();
  const [hours, setHours] = useState('24');
  const until = releaseEnd(Number(hours));
  const time = new Date(until).toLocaleString(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short' });

  function submit(event: FormEvent) {
    event.preventDefault();
    // Measured again on submit, so the end is the chosen length from now.
    onRelease(releaseEnd(Number(hours)));
  }

  return <Modal title={t(hold.state === 'released' ? 'hold_changeReleaseTitle' : 'hold_releaseTitle')} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit}>
      <p className="text-sm text-kumo-default">{t('hold_releaseIntro', { zone })}</p>
      <div className="grid gap-2">
        <span className="text-sm font-medium">{t('hold_releaseFor')}</span>
        <Segmented label={t('hold_releaseFor')} value={hours} onChange={setHours} size="base" className="justify-self-start"
          options={RELEASE_HOURS.map((value) => ({ value: String(value), label: t('hold_for_' + value) }))} />
        <span className="text-xs text-kumo-subtle">{t('hold_releaseUntil', { time })}</span>
      </div>
      <DialogActions submit={t('hold_releaseSubmit')} icon={ClockCountdownIcon} onClose={onClose} busy={false} />
    </form>
  </Modal>;
}
