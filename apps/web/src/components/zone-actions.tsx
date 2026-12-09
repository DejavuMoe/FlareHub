import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import {
  ArrowSquareOutIcon, ArrowsClockwiseIcon, CheckCircleIcon, PauseIcon, PlayIcon, PlusIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { accountsQuery, refreshAssets, zoneAdminApi, type Zone, type ZoneDetails } from '../lib/api';
import { notify } from '../lib/toast';
import { RowActions, TypedConfirm, type RowAction } from './layout';
import { Confirm, ErrorNotice, Modal, Select } from './ui';
import { CopyButton } from './workbench-ui';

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

type Pending = { kind: 'pause' | 'resume' | 'delete'; zone: Zone };

/**
 * Row / header actions for a zone: open in Cloudflare, pause or resume, re-run the activation check, delete.
 * Returns the kebab menu plus the confirmation dialogs it owns.
 */
export function useZoneActions({ canManage, onDeleted }: { canManage: boolean; onDeleted?: () => void }) {
  const { t } = useTranslation();
  const [pending, setPending] = useState<Pending | null>(null);
  const pause = useMutation({
    mutationFn: ({ zone, paused }: { zone: Zone; paused: boolean }) => zoneAdminApi.setPaused(zone.cfZoneId, paused),
    onSuccess: async ({ zone }) => {
      setPending(null);
      notify.success(t(zone.paused ? 'zn_paused' : 'zn_resumed'), zone.name);
      await refreshAssets();
    },
  });
  const check = useMutation({
    mutationFn: (zone: Zone) => zoneAdminApi.activationCheck(zone.cfZoneId),
    onSuccess: (_, zone) => notify.info(t('zn_checkQueued'), zone.name),
    onError: (error, zone) => notify.error(t('zn_checkFailed'), error instanceof Error ? error.message : zone.name),
  });
  const remove = useMutation({
    mutationFn: (zone: Zone) => zoneAdminApi.remove(zone.cfZoneId, zone.name),
    onSuccess: async (_, zone) => {
      setPending(null);
      notify.success(t('zn_deleted'), zone.name);
      await refreshAssets();
      onDeleted?.();
    },
  });

  const actionsFor = (zone: Zone): Array<RowAction | false> => [
    { label: t('openInCloudflare'), icon: ArrowSquareOutIcon, onSelect: () => window.open(dashboardUrl(zone), '_blank', 'noopener,noreferrer') },
    canManage && zone.status === 'pending' && { label: t('zn_recheck'), icon: CheckCircleIcon, onSelect: () => check.mutate(zone) },
    canManage && (zone.paused
      ? { label: t('zn_resume'), icon: PlayIcon, onSelect: () => { pause.reset(); setPending({ kind: 'resume', zone }); } }
      : { label: t('zn_pause'), icon: PauseIcon, onSelect: () => { pause.reset(); setPending({ kind: 'pause', zone }); } }),
    canManage && { label: t('zn_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => { remove.reset(); setPending({ kind: 'delete', zone }); } },
  ];

  const menu = (zone: Zone) => <RowActions actions={actionsFor(zone)} />;

  const dialogs = pending && (pending.kind === 'delete'
    ? <TypedConfirm title={t('zn_deleteTitle')} name={pending.zone.name} action={t('zn_delete')}
      description={<p>{t('zn_deletePrompt', { name: pending.zone.name })}</p>}
      busy={remove.isPending} error={remove.error} onClose={() => setPending(null)} onConfirm={() => remove.mutate(pending.zone)} />
    : <Confirm title={t(pending.kind === 'pause' ? 'zn_pauseTitle' : 'zn_resumeTitle')}
      description={t(pending.kind === 'pause' ? 'zn_pausePrompt' : 'zn_resumePrompt', { name: pending.zone.name })}
      action={t(pending.kind === 'pause' ? 'zn_pause' : 'zn_resume')} variant={pending.kind === 'pause' ? 'destructive' : 'primary'}
      busy={pause.isPending} error={pause.error} onClose={() => setPending(null)}
      onConfirm={() => pause.mutate({ zone: pending.zone, paused: pending.kind === 'pause' })} />);

  return { menu, dialogs, check };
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
