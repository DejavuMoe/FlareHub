import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, CopyIcon, FloppyDiskIcon, ListBulletsIcon, PencilSimpleIcon, PlusIcon, StarIcon, TrashIcon, TreeStructureIcon, WarningIcon,
} from '@phosphor-icons/react';
import { CreateVirtualNetworkSchema, VNET_COMMENT_MAX, VNET_NAME_MAX } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DataTable } from '../../components/data-table';
import { EmptyState, Panel, PanelError, RowActions, SkeletonRows } from '../../components/layout';
import { DialogActions, notifyError, Truncated, useNetworkWrite } from '../../components/network-ui';
import { IsoDate } from '../../components/platform-ui';
import { ErrorNotice, Modal } from '../../components/ui';
import { ApiError, queryClient } from '../../lib/api';
import { netApi, netKeys, type TunnelRoute, type VirtualNetwork } from '../../lib/api-network';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../../lib/undo';

type VnetList = { virtualNetworks: VirtualNetwork[] };

/**
 * Virtual networks of the account: each private network route lives in one, so overlapping IP ranges (two sites
 * both on 192.168.1.0/24) can be routed through different tunnels. Written with the tunnel capability.
 */
export function VirtualNetworksPanel({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t } = useTranslation();
  const canWrite = useNetworkWrite();
  const key = netKeys.virtualNetworks(accountId);
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => netApi.virtualNetworks(accountId, signal) });
  const [dialog, setDialog] = useState<{ kind: 'edit'; vnet: VirtualNetwork } | { kind: 'routes'; vnet: VirtualNetwork; refused?: TunnelRoute[] } | null>(null);
  const vnets = list.data?.virtualNetworks ?? [];
  const close = () => { onCreating(false); setDialog(null); };

  /** Optimistic: the star moves at once and moves back when Cloudflare refuses. Undo makes the old one default again. */
  const makeDefault = (vnet: VirtualNetwork, previous: VirtualNetwork | undefined, quiet = false) => {
    const before = queryClient.getQueryData<VnetList>(key);
    queryClient.setQueryData<VnetList>(key, (data) => data && { virtualNetworks: data.virtualNetworks.map((item) => ({ ...item, isDefault: item.id === vnet.id })) });
    netApi.updateVirtualNetwork(accountId, vnet.id, { isDefault: true }).then(() => {
      if (!quiet && previous) notifyWithUndo(t('zt_vnetMadeDefault', { name: vnet.name }), () => makeDefault(previous, vnet, true));
    }, (error) => {
      queryClient.setQueryData(key, before);
      notifyError(t('zt_vnetDefaultFailed', { name: vnet.name }), error);
    }).finally(() => void queryClient.invalidateQueries({ queryKey: key }));
  };

  const remove = (vnet: VirtualNetwork) => {
    // Cloudflare refuses while routes still use it: say so now instead of an undo toast that ends in an error.
    if (vnet.routeCount > 0) {
      setDialog({ kind: 'routes', vnet, refused: [] });
      return;
    }
    deleteWithUndo<VnetList>({
      queryKey: key,
      hide: (data) => ({ virtualNetworks: data.virtualNetworks.filter((item) => item.id !== vnet.id) }),
      message: t('ux_deleted', { name: vnet.name }),
      commit: () => netApi.deleteVirtualNetwork(accountId, vnet.id),
      // A route added meanwhile (here or elsewhere) keeps it: show which.
      onFailed: (error) => {
        if (error instanceof ApiError && error.code === 'vnet_in_use') setDialog({ kind: 'routes', vnet, refused: (error.details.routes as TunnelRoute[] | undefined) ?? [] });
      },
    });
  };

  const defaultVnet = vnets.find((item) => item.isDefault);
  const columns = [
    { header: t('name'), width: '30%' },
    { header: t('comment') },
    { header: t('zt_vnetRoutes'), width: '8rem' },
    { header: t('created'), width: '12rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  return <Panel title={t('zt_vnetTitle')} description={t('zt_vnetDescription')}
    actions={<Button size="sm" icon={ArrowsClockwiseIcon} loading={list.isFetching} onClick={() => void list.refetch()}>{t('refresh')}</Button>}>
    {list.isPending ? <SkeletonRows rows={3} columns={4} />
      : list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
        : <DataTable label={t('zt_vnetTitle')} columns={columns}
          empty={!vnets.length ? <EmptyState primary icon={TreeStructureIcon} title={t('zt_vnetNone')} description={t('zt_vnetNoneHint')}
            action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('zt_vnetCreate')}</Button>} /> : undefined}>
          {vnets.map((vnet) => <Table.Row key={vnet.id}>
            <Table.Cell>
              <span className="flex min-w-0 items-center gap-2">
                <span className="flex min-w-0 flex-col">
                  <span className="truncate font-medium" title={vnet.name}>{vnet.name}</span>
                  <span className="fh-mono truncate text-xs text-kumo-subtle" title={vnet.id}>{vnet.id}</span>
                </span>
                {vnet.isDefault && <Badge variant="secondary">{t('net_default')}</Badge>}
              </span>
            </Table.Cell>
            <Table.Cell><Truncated text={vnet.comment} /></Table.Cell>
            <Table.Cell className="tabular">
              {vnet.routeCount > 0
                ? <button type="button" className="cursor-pointer text-kumo-link hover:underline" onClick={() => setDialog({ kind: 'routes', vnet })}>
                  {t('zt_vnetRouteCount', { count: vnet.routeCount })}</button>
                : <span className="text-kumo-subtle">{t('zt_vnetUnused')}</span>}
            </Table.Cell>
            <Table.Cell><IsoDate value={vnet.createdAt} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions label={t('zt_vnetActions', { name: vnet.name })} actions={[
                canWrite && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setDialog({ kind: 'edit', vnet }) },
                canWrite && !vnet.isDefault && { label: t('zt_vnetMakeDefault'), icon: StarIcon, onSelect: () => makeDefault(vnet, defaultVnet) },
                vnet.routeCount > 0 && { label: t('zt_vnetShowRoutes'), icon: ListBulletsIcon, onSelect: () => setDialog({ kind: 'routes', vnet }) },
                { label: t('zt_copyId'), icon: CopyIcon, onSelect: () => void navigator.clipboard?.writeText(vnet.id) },
                canWrite && !vnet.isDefault && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(vnet) },
              ]} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    {vnets.length > 0 && <p className="border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">{t('zt_vnetFooter')}</p>}

    {canWrite && (creating || dialog?.kind === 'edit') && <VnetDialog accountId={accountId} vnet={dialog?.kind === 'edit' ? dialog.vnet : undefined}
      first={!vnets.length} onClose={close} />}
    {dialog?.kind === 'routes' && <VnetRoutesDialog accountId={accountId} vnet={dialog.vnet} refused={dialog.refused} onClose={close} />}
  </Panel>;
}

function VnetDialog({ accountId, vnet, first, onClose }: { accountId: string; vnet?: VirtualNetwork; first: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const key = netKeys.virtualNetworks(accountId);
  const [name, setName] = useState(vnet?.name ?? '');
  const [comment, setComment] = useState(vnet?.comment ?? '');
  const [isDefault, setIsDefault] = useState(vnet?.isDefault ?? first);
  const values = { name, comment, isDefault };

  const save = useMutation({
    mutationFn: async (input: { name: string; comment: string; isDefault: boolean }) => {
      if (!vnet) return netApi.createVirtualNetwork(accountId, input);
      const changes = {
        ...(input.name !== vnet.name ? { name: input.name } : {}),
        ...(input.comment !== (vnet.comment ?? '') ? { comment: input.comment } : {}),
        ...(input.isDefault && !vnet.isDefault ? { isDefault: true as const } : {}),
      };
      return netApi.updateVirtualNetwork(accountId, vnet.id, changes);
    },
    // Editing shows the new values at once and puts the old ones back when Cloudflare refuses.
    onMutate: (input) => {
      if (!vnet) return undefined;
      const before = queryClient.getQueryData<VnetList>(key);
      queryClient.setQueryData<VnetList>(key, (data) => data && {
        virtualNetworks: data.virtualNetworks.map((item) => item.id === vnet.id
          ? { ...item, name: input.name, comment: input.comment || null, isDefault: item.isDefault || input.isDefault }
          : input.isDefault ? { ...item, isDefault: false } : item),
      });
      return { before };
    },
    onError: (_error, _input, context) => { if (context?.before) queryClient.setQueryData(key, context.before); },
    onSuccess: ({ virtualNetwork }) => {
      notify.success(t(vnet ? 'zt_vnetSaved' : 'zt_vnetCreated', { name: virtualNetwork.name }));
      onClose();
    },
    onSettled: () => void queryClient.invalidateQueries({ queryKey: key }),
  });
  const check = useFormCheck(CreateVirtualNetworkSchema, values, save.error);
  const dirty = vnet ? name !== vnet.name || comment !== (vnet.comment ?? '') || isDefault !== vnet.isDefault : Boolean(name.trim() || comment.trim());

  return <Modal title={vnet ? t('zt_vnetEdit') : t('zt_vnetCreate')} description={vnet ? undefined : t('zt_vnetCreateHint')}
    busy={save.isPending} dirty={dirty} onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate({ name: input.name, comment: input.comment, isDefault: input.isDefault }))}>
      <Input label={t('name')} value={name} maxLength={VNET_NAME_MAX} autoFocus autoComplete="off" spellCheck={false} placeholder="warehouse"
        description={t('zt_vnetNameHint')} onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <Input label={t('net_commentOptional')} value={comment} maxLength={VNET_COMMENT_MAX} onChange={(event) => setComment(event.target.value)} {...check.field('comment')} />
      {vnet?.isDefault
        ? <p className="text-sm text-kumo-subtle">{t('zt_vnetIsDefaultNote')}</p>
        : <div className="grid gap-1">
          <Switch size="sm" label={t('zt_vnetDefaultSwitch')} checked={isDefault} disabled={first && !vnet} onCheckedChange={setIsDefault} />
          <p className="text-xs text-kumo-subtle">{first && !vnet ? t('zt_vnetFirstIsDefault') : t('zt_vnetDefaultHint')}</p>
        </div>}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <DialogActions submit={vnet ? t('save') : t('zt_vnetCreate')} icon={vnet ? FloppyDiskIcon : PlusIcon} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

/**
 * The routes of a network, each linking to its tunnel. Opened from the route count, and when a delete is refused
 * because routes still use the network (`refused` set).
 */
function VnetRoutesDialog({ accountId, vnet, refused, onClose }: { accountId: string; vnet: VirtualNetwork; refused?: TunnelRoute[]; onClose: () => void }) {
  const { t } = useTranslation();
  const routes = useQuery({
    queryKey: netKeys.virtualNetworkRoutes(accountId, vnet.id),
    queryFn: ({ signal }) => netApi.virtualNetworkRoutes(accountId, vnet.id, signal),
    placeholderData: refused?.length ? { virtualNetwork: vnet, routes: refused } : undefined,
  });
  const list = routes.data?.routes ?? [];
  return <Modal size="xl" title={refused ? t('zt_vnetInUseTitle', { name: vnet.name }) : t('zt_vnetRoutesTitle', { name: vnet.name })} onClose={onClose}>
    <div className="grid gap-4">
      {refused && <p className="flex gap-2 rounded-lg bg-kumo-warning-tint px-3 py-2.5 text-sm text-kumo-default">
        <WarningIcon size={16} className="mt-0.5 flex-none text-kumo-warning" aria-hidden />
        {t('zt_vnetInUseHint', { count: Math.max(list.length, vnet.routeCount) })}
      </p>}
      {routes.isPending ? <SkeletonRows rows={2} columns={3} />
        : routes.isError ? <ErrorNotice error={routes.error} retry={() => void routes.refetch()} />
          : !list.length ? <EmptyState compact icon={TreeStructureIcon} title={t('zt_vnetNoRoutes')} description={t('zt_vnetNoRoutesHint')} />
            : <div className="panel overflow-clip">
              <DataTable label={t('zt_vnetRoutes')} minWidth="32rem" columns={[
                { header: t('net_cidr'), width: '32%' }, { header: t('zt_tunnel'), width: '30%' }, { header: t('comment') },
              ]}>
                {list.map((route) => <Table.Row key={route.id}>
                  <Table.Cell><Truncated text={route.network} mono className="font-medium" /></Table.Cell>
                  <Table.Cell>{route.tunnelId
                    ? <Link to="/tunnels" search={{ account: accountId, item: route.tunnelId, view: 'routes' }} className="block truncate text-kumo-link hover:underline"
                      onClick={onClose}>{route.tunnelName ?? route.tunnelId}</Link>
                    : <span className="text-kumo-subtle">—</span>}</Table.Cell>
                  <Table.Cell><Truncated text={route.comment} /></Table.Cell>
                </Table.Row>)}
              </DataTable>
            </div>}
      <div className="flex justify-end"><Button onClick={onClose}>{t('close')}</Button></div>
    </div>
  </Modal>;
}
