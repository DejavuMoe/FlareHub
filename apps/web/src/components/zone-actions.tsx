import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import {
  ArrowSquareOutIcon, ArrowsClockwiseIcon, ArrowsDownUpIcon, CheckCircleIcon, PauseIcon, PlayIcon, PlusIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { accountsQuery, refreshAssets, zoneAdminApi, zonesQuery, type Zone, type ZoneDetails } from '../lib/api';
import { optimistic } from '../lib/optimistic';
import { notify } from '../lib/toast';
import { changeWithUndo, notifyWithUndo } from '../lib/undo';
import { RowActions, TypedConfirm, type RowAction } from './layout';
import { ErrorNotice, Modal, Select } from './ui';
import { CopyButton } from './workbench-ui';
import { ChangePlanDialog } from './zone-plan';
import { can } from '../lib/permissions';
import { usePrincipal } from '../pages/auth';

export function dashboardUrl(zone: Pick<Zone, 'cfAccountId' | 'name'>) {
  return `https://dash.cloudflare.com/${encodeURIComponent(zone.cfAccountId)}/${encodeURIComponent(zone.name)}`;
}

/** Name servers the registrar has to point at, with copy buttons. */
export function NameServerList({ servers }: { servers: string[] }) {
  return <ul className="grid gap-1.5">
    {servers.map((server) => <li key={server} className="flex items-center justify-between gap-3 rounded-md bg-kumo-recessed px-3 py-1.5">
      <code className="truncate font-mono text-sm">{server}</code>
      <CopyButton text={server} size="xs" />
    </li>)}
  </ul>;
}

/** "Add a domain" dialog; afterwards shows the assigned name servers. */
export function AddZoneDialog({ onClose, defaultAccount }: { onClose: () => void; defaultAccount?: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const accounts = useQuery(accountsQuery);
  const list = [...new Map((accounts.data?.accounts ?? []).map((item) => [item.cfAccountId, item])).values()];
  const [account, setAccount] = useState(defaultAccount ?? '');
  const [name, setName] = useState('');
  const [type, setType] = useState<'full' | 'partial' | 'secondary'>('full');
  const create = useMutation({
    mutationFn: () => zoneAdminApi.create(account || list[0]!.cfAccountId, { name: name.trim(), type }),
    onSuccess: async ({ zone }) => {
      notify.success(t('zn_added'), zone.name);
      await refreshAssets();
    },
  });
  const created: ZoneDetails | undefined = create.data?.zone;

  function submit(event: FormEvent) {
    event.preventDefault();
    create.mutate();
  }

  if (created) {
    return <Modal title={t('zn_addedTitle', { name: created.name })} onClose={onClose}>
      <div className="grid gap-4">
        <p className="text-sm text-kumo-default">{t('zn_nameServersHint')}</p>
        <NameServerList servers={created.nameServers} />
        {created.originalNameServers.length > 0 && <p className="text-xs text-kumo-subtle">
          {t('zn_replaceCurrent', { servers: created.originalNameServers.join(', ') })}
        </p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t('close')}</Button>
          <Button variant="primary" onClick={() => {
            onClose();
            void navigate({ to: '/zones/$zoneId', params: { zoneId: created.cfZoneId }, search: { tab: 'dns' } });
          }}>{t('zn_openZone')}</Button>
        </div>
      </div>
    </Modal>;
  }

  return <Modal title={t('zn_addTitle')} description={t('zn_addHint')} busy={create.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit}>
      <Select label={t('account')} value={account || list[0]?.cfAccountId || ''} onChange={setAccount}
        options={list.map((item) => ({ value: item.cfAccountId, label: item.name }))} />
      <Input label={t('zn_domain')} placeholder="example.com" required autoComplete="off" spellCheck={false}
        value={name} onChange={(event) => setName(event.target.value)} />
      <Select label={t('zn_setup')} value={type} onChange={(value) => setType(value as typeof type)}
        description={t('zn_setupHint_' + type)}
        options={(['full', 'partial', 'secondary'] as const).map((value) => ({ value, label: t('zn_setup_' + value) }))} />
      <ErrorNotice error={create.error} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose} disabled={create.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant="primary" icon={PlusIcon} loading={create.isPending}
          disabled={!name.trim() || !list.length}>{t('zn_add')}</Button>
      </div>
    </form>
  </Modal>;
}

/**
 * Row / header actions for a zone: open in Cloudflare, change its plan, pause or resume, re-run the activation check, delete.
 * Returns the kebab menu plus the confirmation dialog it owns.
 *
 * Pause and resume do not ask first. Pausing takes the site out of Cloudflare, so the list shows it paused
 * at once but the request waits for the undo window: Undo means nothing ever happened. Resuming is the safe
 * direction and is sent immediately, with Undo running the inverse. Deleting a zone cannot be taken back, so
 * it keeps the typed confirmation, and so does a plan change, which is billed at once.
 */
export function useZoneActions({ onDeleted }: { onDeleted?: () => void } = {}) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const [deleting, setDeleting] = useState<Zone | null>(null);
  const [changingPlan, setChangingPlan] = useState<Zone | null>(null);
  type ZoneList = { zones: Zone[] };
  const withPaused = (zoneId: string, paused: boolean) => (data: ZoneList): ZoneList => ({
    ...data, zones: data.zones.map((item) => item.cfZoneId === zoneId ? { ...item, paused } : item),
  });
  const pauseZone = (zone: Zone) => changeWithUndo<ZoneList>({
    queryKey: zonesQuery.queryKey,
    hide: withPaused(zone.cfZoneId, true),
    commit: () => zoneAdminApi.setPaused(zone.cfZoneId, true),
    message: t('ux_zonePaused', { name: zone.name }),
  });
  const resume = useMutation(optimistic(zonesQuery.queryKey, (data: ZoneList, { zone, paused }: { zone: Zone; paused: boolean }) => withPaused(zone.cfZoneId, paused)(data), {
    mutationFn: ({ zone, paused }) => zoneAdminApi.setPaused(zone.cfZoneId, paused),
    invalidate: [['assets']],
    onSuccess: (_, { zone, paused }) => {
      if (paused) notify.info(t('ux_undone'));
      else notifyWithUndo(t('ux_zoneResumed', { name: zone.name }), () => resume.mutate({ zone, paused: true }));
    },
  }));
  const check = useMutation({
    mutationFn: (zone: Zone) => zoneAdminApi.activationCheck(zone.cfZoneId),
    onSuccess: (_, zone) => notify.info(t('zn_checkQueued'), zone.name),
    onError: (error, zone) => notify.error(t('zn_checkFailed'), error instanceof Error ? error.message : zone.name),
  });
  const remove = useMutation({
    mutationFn: (zone: Zone) => zoneAdminApi.remove(zone.cfZoneId, zone.name),
    onSuccess: async (_, zone) => {
      setDeleting(null);
      notify.success(t('zn_deleted'), zone.name);
      await refreshAssets();
      onDeleted?.();
    },
  });

  const actionsFor = (zone: Zone): Array<RowAction | false> => {
    // Each zone on its own: a binding on one zone or account does not reach the others.
    const canManage = can(user, 'zone:manage', { accountId: zone.cfAccountId, zoneId: zone.cfZoneId });
    return [
      { label: t('openInCloudflare'), icon: ArrowSquareOutIcon, onSelect: () => window.open(dashboardUrl(zone), '_blank', 'noopener,noreferrer') },
      canManage && { label: t('bill_changePlan'), icon: ArrowsDownUpIcon, onSelect: () => setChangingPlan(zone) },
      canManage && zone.status === 'pending' && { label: t('zn_recheck'), icon: CheckCircleIcon, onSelect: () => check.mutate(zone) },
      canManage && (zone.paused
        ? { label: t('zn_resume'), icon: PlayIcon, onSelect: () => resume.mutate({ zone, paused: false }) }
        : { label: t('zn_pause'), icon: PauseIcon, onSelect: () => pauseZone(zone) }),
      canManage && { label: t('zn_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => { remove.reset(); setDeleting(zone); } },
    ];
  };

  /** `size="base"` for the page header, where the menu sits next to 36px buttons. */
  const menu = (zone: Zone, size: 'sm' | 'base' = 'sm') => <RowActions size={size} actions={actionsFor(zone)} />;

  const dialogs = <>{deleting && <TypedConfirm title={t('zn_deleteTitle')} name={deleting.name} action={t('zn_delete')}
    description={<p>{t('zn_deletePrompt', { name: deleting.name })}</p>}
    busy={remove.isPending} error={remove.error} onClose={() => setDeleting(null)} onConfirm={() => remove.mutate(deleting)} />}
    {changingPlan && <ChangePlanDialog zone={changingPlan} onClose={() => setChangingPlan(null)} />}</>;

  return { menu, dialogs, check, changePlan: setChangingPlan };
}

/** Banner for zones that are not active yet: shows the name servers to set and a re-check button. */
export function PendingZoneBanner({ zone, canManage }: { zone: Zone; canManage: boolean }) {
  const { t } = useTranslation();
  const details = useQuery({
    queryKey: ['zones', zone.cfZoneId, 'details'],
    queryFn: ({ signal }) => zoneAdminApi.details(zone.cfZoneId, signal),
    enabled: zone.status === 'pending',
    staleTime: 60_000,
  });
  const recheck = useMutation({
    mutationFn: () => zoneAdminApi.activationCheck(zone.cfZoneId),
    onSuccess: () => notify.info(t('zn_checkQueued'), zone.name),
  });
  if (zone.status !== 'pending') return null;
  return <Banner variant="alert" title={t('zn_pendingTitle')} description={<div className="mt-2 grid gap-3">
    <p>{t('zn_nameServersHint')}</p>
    {details.data ? <div className="max-w-md"><NameServerList servers={details.data.zone.nameServers} /></div>
      : details.isError ? <ErrorNotice error={details.error} /> : <div className="fh-skeleton h-16 max-w-md" />}
    {canManage && <div><Button size="sm" icon={ArrowsClockwiseIcon} loading={recheck.isPending}
      onClick={() => recheck.mutate()}>{t('zn_recheck')}</Button></div>}
    <ErrorNotice error={recheck.error} />
  </div>} />;
}
