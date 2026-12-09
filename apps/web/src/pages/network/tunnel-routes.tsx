import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowsClockwiseIcon, CopyIcon, FloppyDiskIcon, PencilSimpleIcon, PlusIcon, TreeStructureIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, Panel, PanelError, RowActions } from '../../components/layout';
import { DialogActions, NetTable, Truncated } from '../../components/network-ui';
import { IsoDate } from '../../components/platform-ui';
import { Confirm, ErrorNotice, Modal, Select } from '../../components/ui';
import { queryClient } from '../../lib/api';
import { netApi, netKeys, type Tunnel, type TunnelRoute, type VirtualNetwork } from '../../lib/api-network';
import { notify } from '../../lib/toast';

const COMMENT_MAX = 100;

/** IPv4 / IPv6 network in CIDR notation (mirrors the server's `isCidr`). */
export function isCidr(value: string): boolean {
  const [address = '', prefix, ...rest] = value.trim().split('/');
  if (rest.length || prefix === undefined || !/^\d{1,3}$/.test(prefix)) return false;
  const bits = Number(prefix);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) {
    return bits <= 32 && address.split('.').every((octet) => Number(octet) <= 255 && String(Number(octet)) === octet);
  }
  if (!address.includes(':') || bits > 128 || !/^[0-9a-f:.]+$/i.test(address)) return false;
  const halves = address.split('::');
  if (halves.length > 2) return false;
  const groups = halves.flatMap((half) => (half ? half.split(':') : []));
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return false;
  return halves.length === 2 ? groups.length < 8 : groups.length === 8;
}

export function PrivateNetworksTab({ accountId, tunnel, canWrite }: { accountId: string; tunnel: Tunnel; canWrite: boolean }) {
  const { t } = useTranslation();
  const routes = useQuery({ queryKey: netKeys.routes(accountId, tunnel.id), queryFn: ({ signal }) => netApi.routes(accountId, tunnel.id, signal) });
  const vnets = useQuery({
    queryKey: netKeys.virtualNetworks(accountId),
    queryFn: ({ signal }) => netApi.virtualNetworks(accountId, signal),
    staleTime: 5 * 60_000,
  });
  const [dialog, setDialog] = useState<{ kind: 'add' } | { kind: 'edit' | 'delete'; route: TunnelRoute } | null>(null);
  const list = [...(routes.data?.routes ?? [])].sort((a, b) => a.network.localeCompare(b.network, undefined, { numeric: true }));
  const vnetName = (route: TunnelRoute) => route.virtualNetworkName
    ?? vnets.data?.virtualNetworks.find((vnet) => vnet.id === route.virtualNetworkId)?.name ?? null;
  const defaultVnet = vnets.data?.virtualNetworks.find((vnet) => vnet.isDefault);

  const remove = useMutation({
    mutationFn: (route: TunnelRoute) => netApi.deleteRoute(accountId, tunnel.id, route.id),
    onSuccess: (_, route) => {
      notify.success(t('net_routeDeleted', { network: route.network }));
      void queryClient.invalidateQueries({ queryKey: netKeys.routes(accountId, tunnel.id) });
      setDialog(null);
    },
  });

  const columns = [
    { header: t('net_cidr'), width: '24%' },
    { header: t('net_virtualNetwork'), width: '22%' },
    { header: t('comment'), width: '30%' },
    { header: t('created'), width: '12rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  return <Panel title={t('net_privateNetworks')} description={t('net_privateNetworksDescription')}
    actions={<>
      <Button size="sm" icon={ArrowsClockwiseIcon} loading={routes.isFetching} onClick={() => void routes.refetch()}>{t('refresh')}</Button>
      {canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'add' })}>{t('net_addRoute')}</Button>}
    </>}>
    {routes.isError ? <PanelError error={routes.error} retry={() => void routes.refetch()} />
      : <NetTable label={t('net_privateNetworks')} columns={columns} loading={routes.isPending}
        empty={!list.length ? <EmptyState compact icon={TreeStructureIcon} title={t('net_noRoutes')} description={t('net_noRoutesHint')}
          action={canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setDialog({ kind: 'add' })}>{t('net_addRoute')}</Button>} /> : undefined}>
        {list.map((route) => {
          const name = vnetName(route);
          const isDefault = route.virtualNetworkId ? route.virtualNetworkId === defaultVnet?.id : true;
          return <Table.Row key={route.id}>
            <Table.Cell><Truncated text={route.network} mono className="font-medium" /></Table.Cell>
            <Table.Cell>
              <span className="flex min-w-0 items-center gap-2">
                <Truncated text={name ?? (route.virtualNetworkId ? route.virtualNetworkId : defaultVnet?.name ?? t('net_defaultVnet'))} />
                {isDefault && <Badge variant="secondary">{t('net_default')}</Badge>}
              </span>
            </Table.Cell>
            <Table.Cell><Truncated text={route.comment} /></Table.Cell>
            <Table.Cell><IsoDate value={route.createdAt} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions label={t('net_routeActions', { network: route.network })} actions={[
                canWrite && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setDialog({ kind: 'edit', route }) },
                { label: t('net_copyCidr'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(route.network) },
                canWrite && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => setDialog({ kind: 'delete', route }) },
              ]} />
            </Table.Cell>
          </Table.Row>;
        })}
      </NetTable>}
    <p className="border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">{t('net_privateNetworksFooter')}</p>

    {(dialog?.kind === 'add' || dialog?.kind === 'edit') && <RouteDialog accountId={accountId} tunnel={tunnel}
      route={dialog.kind === 'edit' ? dialog.route : undefined} vnets={vnets.data?.virtualNetworks ?? []} vnetsLoading={vnets.isPending}
      onClose={() => setDialog(null)} />}
    {dialog?.kind === 'delete' && <Confirm title={t('net_deleteRouteTitle')} action={t('delete')}
      description={t('net_deleteRoutePrompt', { network: dialog.route.network, name: tunnel.name })}
      busy={remove.isPending} error={remove.error} onClose={() => setDialog(null)} onConfirm={() => remove.mutate(dialog.route)} />}
  </Panel>;
}

function RouteDialog({ accountId, tunnel, route, vnets, vnetsLoading, onClose }: {
  accountId: string;
  tunnel: Tunnel;
  route?: TunnelRoute;
  vnets: VirtualNetwork[];
  vnetsLoading: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [network, setNetwork] = useState(route?.network ?? '');
  const [vnet, setVnet] = useState(route?.virtualNetworkId ?? '');
  const [comment, setComment] = useState(route?.comment ?? '');
  const [touched, setTouched] = useState(false);
  const invalid = !isCidr(network);
  const save = useMutation({
    mutationFn: () => {
      // Moving an existing route back to the default network needs the default network's id.
      const vnetId = vnet || (route?.virtualNetworkId ? vnets.find((item) => item.isDefault)?.id : undefined);
      const body = { network: network.trim(), comment: comment.trim(), ...(vnetId ? { virtualNetworkId: vnetId } : {}) };
      return route ? netApi.updateRoute(accountId, tunnel.id, route.id, body) : netApi.createRoute(accountId, tunnel.id, body);
    },
    onSuccess: ({ route: saved }) => {
      notify.success(t(route ? 'net_routeUpdated' : 'net_routeAdded', { network: saved.network }));
      void queryClient.invalidateQueries({ queryKey: netKeys.routes(accountId, tunnel.id) });
      onClose();
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!invalid) save.mutate();
  };
  const options = [
    { value: '', label: t('net_defaultVnetOption') },
    ...vnets.filter((item) => !item.isDefault).map((item) => ({ value: item.id, label: item.name })),
  ];
  // A route on the default network that names it explicitly: show it as the default option.
  const selected = vnets.find((item) => item.id === vnet)?.isDefault ? '' : vnet;

  return <Modal size="xl" title={route ? t('net_editRouteTitle') : t('net_addRouteTitle')} description={t('net_routeDialogDescription', { name: tunnel.name })}
    busy={save.isPending} onClose={onClose}>
    <form className="grid gap-5" onSubmit={submit} noValidate>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('net_cidr')} value={network} placeholder="10.0.0.0/24" className="font-mono" spellCheck={false} autoComplete="off" autoFocus
          description={t('net_cidrHint')} error={touched && invalid ? t('net_errCidr') : undefined} onChange={(event) => setNetwork(event.target.value)} />
        <Select label={t('net_virtualNetwork')} value={selected} onChange={setVnet} options={options}
          placeholder={vnetsLoading ? t('loading') : undefined} description={t('net_virtualNetworkHint')} />
      </div>
      <Input label={t('net_commentOptional')} value={comment} maxLength={COMMENT_MAX} onChange={(event) => setComment(event.target.value)} />
      <ErrorNotice error={save.error} />
      <DialogActions submit={route ? t('save') : t('net_addRoute')} icon={route ? FloppyDiskIcon : PlusIcon} onClose={onClose}
        busy={save.isPending} disabled={touched && invalid} />
    </form>
  </Modal>;
}
