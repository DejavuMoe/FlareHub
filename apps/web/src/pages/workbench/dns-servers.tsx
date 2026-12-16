import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PanelError, SkeletonRows } from '../../components/layout';
import { DateValue, ErrorNotice, Modal, Select } from '../../components/ui';
import { Panel, ttlLabel } from '../../components/workbench-ui';
import {
  customNameserversApi, dnsSettingsApi, queryClient,
  type CustomNameserver, type DnsSettingsView as DnsSettingsData, type TransferPeer,
} from '../../lib/api';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';

export const settingsKey = (zoneId: string) => ['zone', zoneId, 'dns-settings'] as const;
const transfersKey = (zoneId: string) => ['zone', zoneId, 'dns-transfers'] as const;

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
const SETS = [1, 2, 3, 4, 5];

/** The account's custom nameservers by set, in set order. */
export function nameserverSets(list: CustomNameserver[]) {
  const sets = new Map<number, CustomNameserver[]>();
  for (const ns of list) sets.set(ns.set, [...(sets.get(ns.set) ?? []), ns]);
  return [...sets].sort(([a], [b]) => a - b);
}

/**
 * The account's custom nameservers: grouped by set, with the glue addresses to register at the registrar. Adding and
 * removing needs DNS write access on the account; removing waits out the undo window before it is sent.
 */
export function CustomNameserversDialog({ zoneId, data, onClose }: { zoneId: string; data: DnsSettingsData; onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [set, setSet] = useState(1);
  const [touched, setTouched] = useState(false);
  const list = data.customNameservers ?? [];
  const sets = nameserverSets(list);
  const canManage = data.canManageNameservers;
  const usedSet = data.settings.nameservers.type === 'custom.account' ? data.settings.nameservers.nsSet ?? 1 : null;
  const cleaned = name.trim().toLowerCase().replace(/\.$/, '');
  const invalid = !HOSTNAME.test(cleaned);

  const add = useMutation({
    mutationFn: () => customNameserversApi.create(data.zone.accountId, { name: cleaned, set }),
    onSuccess: ({ nameserver }) => {
      queryClient.setQueryData<DnsSettingsData>(settingsKey(zoneId), (current) => current && {
        ...current, customNameservers: [...(current.customNameservers ?? []), nameserver],
      });
      notify.success(t('dcns_added', { name: nameserver.name, set: nameserver.set }));
      setName('');
      setTouched(false);
      return queryClient.invalidateQueries({ queryKey: settingsKey(zoneId) });
    },
  });

  function remove(ns: CustomNameserver) {
    deleteWithUndo<DnsSettingsData>({
      queryKey: settingsKey(zoneId),
      hide: (current) => ({ ...current, customNameservers: (current.customNameservers ?? []).filter((item) => item.name !== ns.name) }),
      commit: () => customNameserversApi.remove(data.zone.accountId, ns.name),
      message: t('dcns_removed', { name: ns.name }),
    });
  }

  return <Modal title={t('dcns_title')} description={t('dcns_dialogIntro')} wide busy={add.isPending} onClose={onClose}>
    <div className="grid gap-4">
      {sets.length ? <div className="grid gap-3">
        {sets.map(([number, members]) => <section key={number} className="rounded-lg border border-kumo-line" aria-label={t('dcns_set', { set: number })}>
          <header className="flex items-center gap-2 border-b border-kumo-hairline px-4 py-2">
            <span className="text-sm font-medium">{t('dcns_set', { set: number })}</span>
            {usedSet === number && <Badge variant="info">{t('dcns_inUse')}</Badge>}
          </header>
          <ul className="m-0 grid list-none p-0">
            {members.map((ns) => <li key={ns.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-kumo-hairline px-4 py-2.5 last:border-b-0">
              <span className="fh-mono min-w-0 flex-1 basis-56 truncate text-sm" title={ns.name}>{ns.name}</span>
              <span className="fh-mono text-xs text-kumo-subtle">{ns.addresses.length ? ns.addresses.join(' · ') : t('dcns_noAddresses')}</span>
              {ns.status && <Badge variant={ns.status === 'verified' ? 'success' : 'neutral'}>{t('dcns_status_' + ns.status.toLowerCase(), { defaultValue: ns.status })}</Badge>}
              {canManage && <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('dcns_remove', { name: ns.name })}
                disabled={usedSet === number} data-tip={usedSet === number ? t('dcns_inUseDelete', { set: number }) : undefined}
                onClick={() => remove(ns)} />}
            </li>)}
          </ul>
        </section>)}
      </div> : <EmptyState compact title={t('dcns_empty')} description={canManage ? t('dcns_emptyHint') : undefined} />}

      {canManage ? <form className="grid gap-2" onSubmit={(event: FormEvent) => {
        event.preventDefault();
        setTouched(true);
        if (!invalid) add.mutate();
      }}>
        <div className="flex flex-wrap items-start gap-2">
          <div className="min-w-0 flex-1 basis-64">
            <Input label={t('dcns_name')} value={name} placeholder="ns1.example.com" autoComplete="off" spellCheck={false}
              error={touched && invalid && name.trim() ? t('dcns_invalid') : undefined}
              onChange={(event) => { setName(event.target.value); add.reset(); }} />
          </div>
          <div className="w-28">
            <Select label={t('dcns_setLabel')} value={String(set)} onChange={(value) => setSet(Number(value))}
              options={SETS.map((value) => ({ value: String(value), label: t('dcns_set', { set: value }) }))} />
          </div>
          <Button type="submit" variant="primary" icon={PlusIcon} className="mt-6" loading={add.isPending} disabled={!name.trim()}>{t('dcns_add')}</Button>
        </div>
        <p className="m-0 text-xs text-kumo-subtle">{t('dcns_addHint')}</p>
        <ErrorNotice error={add.error} />
      </form> : <p className="m-0 text-xs text-kumo-subtle">{t('dcns_readOnly')}</p>}

      <div className="flex justify-end">
        <Button onClick={onClose} disabled={add.isPending}>{t('close')}</Button>
      </div>
    </div>
  </Modal>;
}

// =======================================================================================
// Zone transfers (Secondary DNS), read only
// =======================================================================================

function PeerList({ peers }: { peers: TransferPeer[] }) {
  const { t } = useTranslation();
  if (!peers.length) return <p className="m-0 text-xs text-kumo-subtle">{t('dxfr_noPeers')}</p>;
  return <ul className="m-0 grid list-none gap-1.5 p-0">
    {peers.map((peer) => <li key={peer.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <span className="text-sm font-medium">{peer.name ?? t('dxfr_peerUnknown', { id: peer.id.slice(0, 8) })}</span>
      {peer.ip && <span className="fh-mono text-xs text-kumo-subtle">{peer.ip}{peer.port ? `:${peer.port}` : ''}</span>}
      {peer.ixfr && <Badge variant="outline">IXFR</Badge>}
      {peer.tsig && <Badge variant="outline" className="fh-mono">TSIG {peer.tsig.name?.replace(/\.$/, '') ?? '?'}{peer.tsig.algorithm ? ` · ${peer.tsig.algorithm.replace(/\.$/, '')}` : ''}</Badge>}
    </li>)}
  </ul>;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div className="grid gap-0.5">
    <dt className="text-xs text-kumo-subtle">{label}</dt>
    <dd className="m-0 text-sm tabular-nums">{children}</dd>
  </div>;
}

const when = (iso: string | null) => (iso ? Date.parse(iso) : null);

export function TransfersPanel({ zoneId, secondary }: { zoneId: string; secondary: boolean }) {
  const { t } = useTranslation();
  const query = useQuery({ queryKey: transfersKey(zoneId), queryFn: ({ signal }) => dnsSettingsApi.transfers(zoneId, signal) });
  const data = query.data;
  const statusOk = (status: string | null) => Boolean(status && /enabled|active|ok/i.test(status));

  return <Panel title={t('dxfr_title')} description={t('dxfr_description')}>
    {query.isPending ? <SkeletonRows rows={3} columns={2} /> : query.isError ? <PanelError error={query.error} retry={() => void query.refetch()} />
      : data && <>
        {(secondary || data.incoming) && <div className="grid gap-3 border-b border-kumo-hairline p-4">
          <div>
            <div className="text-sm font-medium">{t('dxfr_incoming')}</div>
            <div className="text-xs text-kumo-subtle">{t('dxfr_incomingHelp')}</div>
          </div>
          {data.incoming ? <>
            <PeerList peers={data.incoming.peers} />
            <dl className="m-0 grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Fact label={t('dxfr_refresh')}>{data.incoming.autoRefreshSeconds ? ttlLabel(data.incoming.autoRefreshSeconds, t('auto')) : '—'}</Fact>
              <Fact label={t('dxfr_soaSerial')}>{data.incoming.soaSerial ?? '—'}</Fact>
              <Fact label={t('dxfr_lastChecked')}><DateValue value={when(data.incoming.checkedAt)} /></Fact>
            </dl>
          </> : <p className="m-0 text-sm text-kumo-subtle">{t('dxfr_incomingOff')}</p>}
        </div>}
        <div className="grid gap-3 border-b border-kumo-hairline p-4 last:border-b-0">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="text-sm font-medium">{t('dxfr_outgoing')}</div>
              <div className="text-xs text-kumo-subtle">{t('dxfr_outgoingHelp')}</div>
            </div>
            {data.outgoing?.status && <Badge variant={statusOk(data.outgoing.status) ? 'success' : 'neutral'}>
              {t('dxfr_status_' + data.outgoing.status.toLowerCase(), { defaultValue: data.outgoing.status })}
            </Badge>}
          </div>
          {data.outgoing ? <>
            <PeerList peers={data.outgoing.peers} />
            <dl className="m-0 grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Fact label={t('dxfr_soaSerial')}>{data.outgoing.soaSerial ?? '—'}</Fact>
              <Fact label={t('dxfr_lastTransferred')}><DateValue value={when(data.outgoing.lastTransferredAt)} /></Fact>
              <Fact label={t('dxfr_lastChecked')}><DateValue value={when(data.outgoing.checkedAt)} /></Fact>
            </dl>
          </> : <p className="m-0 text-sm text-kumo-subtle">{t('dxfr_outgoingOff')}</p>}
        </div>
        {data.denied && <p className="m-0 px-4 py-3 text-xs text-kumo-subtle">{t('dxfr_denied')}</p>}
      </>}
  </Panel>;
}
