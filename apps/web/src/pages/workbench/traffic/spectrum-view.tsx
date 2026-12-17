import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowsClockwiseIcon, CaretDownIcon, PencilSimpleIcon, PlugsConnectedIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import {
  SPECTRUM_EDGE_CONNECTIVITY, SPECTRUM_ORIGIN_DNS_TYPES, SPECTRUM_ORIGIN_KINDS, SPECTRUM_PROXY_PROTOCOLS, SPECTRUM_TLS_MODES, SPECTRUM_TRAFFIC_TYPES,
  SPECTRUM_TRANSPORTS, SpectrumAppSchema, type SpectrumAppInput, type SpectrumEdgeConnectivity, type SpectrumOriginKind, type SpectrumProxyProtocol,
  type SpectrumTls, type SpectrumTrafficType, type SpectrumTransport,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import type { TFunction } from 'i18next';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ReadOnlyNote, useCan } from '../../../components/access';
import { EmptyState, SkeletonRows } from '../../../components/layout';
import { ErrorNotice, FormActions, Modal, Select } from '../../../components/ui';
import { CopyButton, Segmented } from '../../../components/workbench-ui';
import { findZoneByCfId, queryClient, zonesQuery } from '../../../lib/api';
import { spectrumApi, spectrumKeys, type SpectrumApp, type SpectrumOverview, type SpectrumProtocolPreset } from '../../../lib/api-spectrum';
import { useFormCheck } from '../../../lib/form-check';
import { hotkey, rowAction } from '../../../lib/hotkeys';
import { notify } from '../../../lib/toast';
import { deleteWithUndo } from '../../../lib/undo';
import { ChoiceField, TrafficUnavailable } from './traffic-ui';

const route = getRouteApi('/_app/zones/$zoneId');
const WRITE = 'zone:manage' as const;

/** Where the app sends traffic, in one line. */
function originText(t: TFunction, app: SpectrumApp): string {
  const origin = app.origin;
  if (origin.kind === 'direct') return origin.addresses.map((address) => (address.includes(':') ? `[${address}]` : address) + (origin.ports ? ':' + origin.ports : '')).join(', ');
  if (origin.kind === 'dns') return origin.name + (origin.ports ? ':' + origin.ports : '') + (origin.dnsType ? ` (${origin.dnsType})` : '');
  if (origin.kind === 'worker') return t('spc_originWorker', { name: origin.name ?? '—' });
  return '—';
}

/** Apps FlareHub cannot edit without losing something: Worker origins and BYOIP/static edge addresses. */
const editable = (app: SpectrumApp) => (app.origin.kind === 'direct' || app.origin.kind === 'dns') && app.transport !== null && app.trafficType !== 'worker';

// =======================================================================================
// Create or edit an app
// =======================================================================================

type Draft = {
  dnsName: string; transport: SpectrumTransport; edgePorts: string; trafficType: SpectrumTrafficType; originKind: SpectrumOriginKind;
  originAddresses: string; originName: string; originDnsType: (typeof SPECTRUM_ORIGIN_DNS_TYPES)[number]; originPorts: string;
  edgeConnectivity: SpectrumEdgeConnectivity; tls: SpectrumTls; proxyProtocol: SpectrumProxyProtocol; ipFirewall: boolean; argoSmartRouting: boolean;
};

function draftOf(app: SpectrumApp | undefined, zoneName: string): Draft {
  const origin = app?.origin;
  return {
    dnsName: app?.dnsName ?? (zoneName ? `ssh.${zoneName}` : ''), transport: app?.transport ?? 'tcp', edgePorts: app?.edgePorts ?? '',
    trafficType: app && app.trafficType !== 'worker' ? app.trafficType : 'direct', originKind: origin?.kind === 'dns' ? 'dns' : 'direct',
    originAddresses: origin?.kind === 'direct' ? origin.addresses.join('\n') : '', originName: origin?.kind === 'dns' ? origin.name : '',
    originDnsType: origin?.kind === 'dns' ? (origin.dnsType as Draft['originDnsType']) : '',
    originPorts: (origin?.kind === 'direct' || origin?.kind === 'dns') ? origin.ports ?? app?.edgePorts ?? '' : '',
    edgeConnectivity: app?.edgeIps.type === 'dynamic' ? app.edgeIps.connectivity : 'all', tls: app?.tls ?? 'off', proxyProtocol: app?.proxyProtocol ?? 'off',
    ipFirewall: app?.ipFirewall ?? false, argoSmartRouting: app?.argoSmartRouting ?? false,
  };
}

const ADVANCED_KEYS = ['trafficType', 'edgeConnectivity', 'tls', 'proxyProtocol', 'ipFirewall', 'argoSmartRouting'] as const;

function AppDialog({ zoneId, zoneName, app, presets, onClose }: {
  zoneId: string;
  zoneName: string;
  app?: SpectrumApp;
  presets: SpectrumProtocolPreset[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const initial = draftOf(app, zoneName);
  const [draft, setDraft] = useState(initial);
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const blank = draftOf(undefined, zoneName);
  const usesAdvanced = ADVANCED_KEYS.some((key) => draft[key] !== blank[key]);
  const [advanced, setAdvanced] = useState(usesAdvanced);
  const values: SpectrumAppInput = {
    dnsName: draft.dnsName, transport: draft.transport, edgePorts: draft.edgePorts, trafficType: draft.trafficType, originKind: draft.originKind,
    originAddresses: draft.originKind === 'direct' ? draft.originAddresses.split(/[\s,]+/).filter(Boolean) : [],
    originName: draft.originKind === 'dns' ? draft.originName : '', originDnsType: draft.originDnsType, originPorts: draft.originPorts,
    edgeConnectivity: draft.edgeConnectivity, tls: draft.tls, proxyProtocol: draft.proxyProtocol, ipFirewall: draft.ipFirewall, argoSmartRouting: draft.argoSmartRouting,
  };
  const save = useMutation({
    mutationFn: (input: SpectrumAppInput) => (app ? spectrumApi.update(zoneId, app.id, input) : spectrumApi.create(zoneId, input)),
    onSuccess: async ({ app: saved }) => {
      notify.success(app ? t('saved') : t('spc_created', { name: saved.dnsName }), saved.protocol);
      onClose();
      await queryClient.invalidateQueries({ queryKey: spectrumKeys.overview(zoneId) });
    },
  });
  const check = useFormCheck(SpectrumAppSchema, values, save.error);
  // A preset fills the transport and ports; the origin port follows the edge port unless it was changed.
  const applyPreset = (preset: SpectrumProtocolPreset) => {
    const ports = preset.ports.length > 1 ? `${preset.ports[0]}-${preset.ports[preset.ports.length - 1]}` : String(preset.ports[0] ?? '');
    set({ transport: preset.transport, edgePorts: ports, originPorts: ports, proxyProtocol: 'off', tls: preset.transport === 'udp' ? 'off' : draft.tls });
  };
  const setTransport = (transport: SpectrumTransport) => set(transport === 'udp'
    ? { transport, trafficType: 'direct', tls: 'off', ipFirewall: false, proxyProtocol: draft.proxyProtocol === 'off' ? 'off' : 'simple' }
    : { transport, proxyProtocol: draft.proxyProtocol === 'simple' ? 'off' : draft.proxyProtocol });
  const udp = draft.transport === 'udp';

  return <Modal title={app ? t('spc_editTitle', { name: app.dnsName }) : t('spc_create')} description={t('spc_dialogHint')} size="xl" onClose={onClose}
    busy={save.isPending} dirty={JSON.stringify(draft) !== JSON.stringify(initial)}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      {!app && presets.length > 0 && <div className="grid gap-1.5">
        <span className="text-sm font-medium">{t('spc_presets')}</span>
        <div className="flex flex-wrap gap-1.5">
          {presets.map((preset) => <Button key={preset.name} size="sm" onClick={() => applyPreset(preset)}>
            {preset.description || preset.name} <span className="text-kumo-subtle">{preset.transport.toUpperCase()}/{preset.ports.join(',')}</span>
          </Button>)}
        </div>
      </div>}
      <Input label={t('spc_dnsName')} value={draft.dnsName} autoFocus={!app} autoComplete="off" spellCheck={false} description={t('spc_dnsNameHint')}
        onChange={(event) => set({ dnsName: event.target.value })} {...check.field('dnsName')} />
      <div className="grid gap-4 sm:grid-cols-[auto_minmax(0,1fr)]">
        <ChoiceField label={t('spc_transport')}>
          <Segmented label={t('spc_transport')} size="base" value={draft.transport} onChange={setTransport}
            options={SPECTRUM_TRANSPORTS.map((value) => ({ value, label: value.toUpperCase() }))} />
        </ChoiceField>
        <Input label={t('spc_edgePorts')} value={draft.edgePorts} inputMode="numeric" autoComplete="off" placeholder="22" description={t('spc_portsHint')}
          onChange={(event) => set({ edgePorts: event.target.value, originPorts: draft.originPorts === draft.edgePorts ? event.target.value : draft.originPorts })}
          {...check.field('edgePorts')} />
      </div>
      <ChoiceField label={t('spc_origin')} hint={t('spc_originHint_' + draft.originKind)}>
        <Segmented label={t('spc_origin')} size="base" fullWidth value={draft.originKind} onChange={(originKind) => set({ originKind })}
          options={SPECTRUM_ORIGIN_KINDS.map((value) => ({ value, label: t('spc_origin_' + value) }))} />
      </ChoiceField>
      <div className="grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        {draft.originKind === 'direct'
          ? <InputArea label={t('spc_originAddresses')} className="fh-mono text-xs leading-5" rows={2} spellCheck={false} value={draft.originAddresses}
            placeholder={'192.0.2.10\n2001:db8::10'} description={t('spc_originAddressesHint')} onChange={(event) => set({ originAddresses: event.target.value })}
            {...check.field('originAddresses')} />
          : <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto]">
            <Input label={t('spc_originName')} value={draft.originName} autoComplete="off" spellCheck={false} placeholder={zoneName ? `origin.${zoneName}` : 'origin.example.com'}
              onChange={(event) => set({ originName: event.target.value })} {...check.field('originName')} />
            <Select label={t('spc_originDnsType')} value={draft.originDnsType} onChange={(value) => set({ originDnsType: value as Draft['originDnsType'] })}
              options={SPECTRUM_ORIGIN_DNS_TYPES.map((value) => ({ value, label: value || t('spc_dnsTypeAny') }))} />
          </div>}
        <Input label={t('spc_originPorts')} value={draft.originPorts} inputMode="numeric" autoComplete="off" placeholder={draft.edgePorts || '22'}
          description={t('spc_originPortsHint')} onChange={(event) => set({ originPorts: event.target.value })} {...check.field('originPorts')} />
      </div>
      <Collapsible.Root open={advanced} onOpenChange={setAdvanced} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
          <span className="flex items-center gap-2">{t('spc_advanced')}{usesAdvanced && !advanced && <Badge variant="outline">{t('spc_advancedOn')}</Badge>}</span>
          <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (advanced ? 'rotate-180' : '')} />
        </Collapsible.Trigger>
        <Collapsible.Panel className="grid gap-4 pt-3">
          <div className="grid gap-4 sm:grid-cols-2">
            <Select label={t('spc_tls')} value={draft.tls} disabled={udp} description={t('spc_tlsHint')} onChange={(value) => set({ tls: value as SpectrumTls })}
              options={SPECTRUM_TLS_MODES.map((value) => ({ value, label: t('spc_tls_' + value) }))} error={check.field('tls').error} />
            <Select label={t('spc_proxy')} value={draft.proxyProtocol} description={t('spc_proxyHint')} onChange={(value) => set({ proxyProtocol: value as SpectrumProxyProtocol })}
              options={SPECTRUM_PROXY_PROTOCOLS.filter((value) => value === 'off' || (udp ? value === 'simple' : value !== 'simple'))
                .map((value) => ({ value, label: t('spc_proxy_' + value) }))} error={check.field('proxyProtocol').error} />
            <Select label={t('spc_connectivity')} value={draft.edgeConnectivity} onChange={(value) => set({ edgeConnectivity: value as SpectrumEdgeConnectivity })}
              options={SPECTRUM_EDGE_CONNECTIVITY.map((value) => ({ value, label: t('spc_connectivity_' + value) }))} />
            <Select label={t('spc_trafficType')} value={draft.trafficType} disabled={udp} description={t('spc_trafficTypeHint')}
              onChange={(value) => set({ trafficType: value as SpectrumTrafficType })} error={check.field('trafficType').error}
              options={SPECTRUM_TRAFFIC_TYPES.map((value) => ({ value, label: t('spc_traffic_' + value) }))} />
          </div>
          <Switch size="sm" label={t('spc_ipFirewall')} checked={draft.ipFirewall} disabled={udp} onCheckedChange={(ipFirewall) => set({ ipFirewall })} />
          <p className="-mt-2 m-0 text-sm text-kumo-subtle">{t('spc_ipFirewallHint')}</p>
          <Switch size="sm" label={t('spc_argo')} checked={draft.argoSmartRouting} onCheckedChange={(argoSmartRouting) => set({ argoSmartRouting })} />
          <p className="-mt-2 m-0 text-sm text-kumo-subtle">{t('spc_argoHint')}</p>
        </Collapsible.Panel>
      </Collapsible.Root>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={app ? t('save') : t('spc_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Section
// =======================================================================================

function AppRow({ app, canWrite, onEdit, onDelete, selected }: {
  app: SpectrumApp;
  canWrite: boolean;
  onEdit: () => void;
  onDelete: () => void;
  selected: boolean;
}) {
  const { t } = useTranslation();
  const canEdit = canWrite && editable(app);
  const edgeIps = app.edgeIps.type === 'static' ? app.edgeIps.ips.join(', ') : t('spc_connectivity_' + app.edgeIps.connectivity);
  return <li data-kb-row aria-current={selected || undefined}
    className={'grid gap-2 border-b border-kumo-hairline px-4 py-3 last:border-b-0 ' + (selected ? 'bg-kumo-tint' : '')}>
    <div className="flex flex-wrap items-center gap-2">
      <Badge variant="secondary" className="font-mono">{app.protocol}</Badge>
      <span className="truncate text-sm font-medium">{app.dnsName}</span>
      <CopyButton text={app.dnsName} label={t('spc_copyName')} />
      {app.argoSmartRouting && <Badge variant="info">Argo</Badge>}
      {app.ipFirewall && <Badge variant="outline">{t('spc_ipFirewallShort')}</Badge>}
      <span className="ml-auto flex items-center gap-1">
        {canEdit && <Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={t('spc_edit', { name: app.dnsName })}
          {...rowAction('edit')} onClick={onEdit} />}
        {canWrite && <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('spc_delete', { name: app.dnsName })}
          {...rowAction('delete')} onClick={onDelete} />}
      </span>
    </div>
    <dl className="m-0 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2 xl:grid-cols-4">
      <div className="min-w-0"><dt className="text-xs text-kumo-subtle">{t('spc_origin')}</dt><dd className="m-0 truncate font-mono text-xs">{originText(t, app)}</dd></div>
      <div className="min-w-0"><dt className="text-xs text-kumo-subtle">{t('spc_edgeIps')}</dt><dd className="m-0 truncate">{edgeIps}</dd></div>
      <div className="min-w-0"><dt className="text-xs text-kumo-subtle">{t('spc_tls')}</dt><dd className="m-0">{t('spc_tls_' + app.tls)}</dd></div>
      <div className="min-w-0"><dt className="text-xs text-kumo-subtle">{t('spc_proxy')}</dt><dd className="m-0">{t('spc_proxy_' + app.proxyProtocol)}</dd></div>
    </dl>
    {canWrite && !editable(app) && <p className="m-0 text-xs text-kumo-subtle">{t('spc_notEditable')}</p>}
  </li>;
}

/** Spectrum section of the zone Traffic tab: TCP/UDP apps proxied through Cloudflare. `item` = highlighted app. */
export function SpectrumView({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const canWrite = useCan(WRITE);
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const zones = useQuery(zonesQuery);
  const zoneName = findZoneByCfId(zones.data?.zones, zoneId)?.name ?? '';
  const key = spectrumKeys.overview(zoneId);
  const overview = useQuery({ queryKey: key, queryFn: ({ signal }) => spectrumApi.overview(zoneId, signal) });
  const [dialog, setDialog] = useState<{ app?: SpectrumApp } | null>(null);
  const open = (app?: SpectrumApp) => {
    setDialog({ app });
    if (app) void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'traffic' as const, view: 'spectrum', item: app.id }), replace: true });
  };
  const remove = (app: SpectrumApp) => deleteWithUndo<SpectrumOverview>({
    queryKey: key,
    hide: (data) => (data.available ? { ...data, apps: data.apps.filter((entry) => entry.id !== app.id) } : data),
    message: t('ux_deleted', { name: app.dnsName }),
    commit: () => spectrumApi.remove(zoneId, app.id),
  });

  if (overview.isPending) return <div className="panel"><SkeletonRows rows={3} /></div>;
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  const data = overview.data;
  if (!data.available) return <TrafficUnavailable title={t('spc_unavailable')} hint={t('spc_unavailableHint')} message={data.message} />;

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} {...hotkey('c')} onClick={() => open()}>{t('spc_create')}</Button>;
  return <div className="grid gap-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <ReadOnlyNote needs={WRITE} />
      <div className="ml-auto flex gap-2">
        <Button icon={ArrowsClockwiseIcon} {...hotkey('r')} loading={overview.isFetching} onClick={() => void overview.refetch()}>{t('refresh')}</Button>
        {data.apps.length > 0 && createButton}
      </div>
    </div>
    <div className="panel overflow-clip">
      {!data.apps.length
        ? <EmptyState icon={PlugsConnectedIcon} title={t('spc_none')} description={t('spc_noneHint')} action={createButton} />
        : <>
          <ul className="m-0 list-none p-0">
            {data.apps.map((app) => <AppRow key={app.id} app={app} canWrite={canWrite} selected={app.id === item}
              onEdit={() => open(app)} onDelete={() => remove(app)} />)}
          </ul>
          <div className="border-t border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle tabular-nums">{t('spc_count', { count: data.apps.length })}</div>
        </>}
    </div>
    {dialog && canWrite && <AppDialog zoneId={zoneId} zoneName={zoneName} app={dialog.app} presets={data.presets} onClose={() => setDialog(null)} />}
  </div>;
}
