import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { MapPinIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { GatewayLocationSchema, type GatewayLocation } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, EmptyState, ListItem, Panel, RowActions, SkeletonBlock, SplitView } from '../../components/layout';
import { IsoDate } from '../../components/platform-ui';
import { ErrorNotice, FormActions, Modal } from '../../components/ui';
import { CopyButton } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import { gatewayApi, gatewayKeys, type LocationList } from '../../lib/api-gateway';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';

const refresh = (accountId: string) => queryClient.invalidateQueries({ queryKey: gatewayKeys.locations(accountId) });
const splitNetworks = (text: string) => text.split(/[\s,]+/).map((value) => value.trim()).filter(Boolean);

function LocationDialog({ accountId, location, first, onClose, onSaved }: {
  accountId: string;
  location?: GatewayLocation;
  /** The account has no location yet: the new one becomes the default. */
  first: boolean;
  onClose: () => void;
  onSaved: (location: GatewayLocation) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(location?.name ?? '');
  const [networks, setNetworks] = useState((location?.networks ?? []).join('\n'));
  const [clientDefault, setClientDefault] = useState(location?.clientDefault ?? first);
  const [ecsSupport, setEcsSupport] = useState(location?.ecsSupport ?? false);
  const values = { name, networks: splitNetworks(networks), clientDefault, ecsSupport };
  const save = useMutation({
    mutationFn: (input: typeof values) => (location ? gatewayApi.updateLocation(accountId, location.id, input) : gatewayApi.createLocation(accountId, input)),
    onSuccess: async ({ location: saved }) => {
      notify.success(t(location ? 'saved' : 'gw_locationCreated'), saved.name);
      onSaved(saved);
      onClose();
      await refresh(accountId);
    },
  });
  const check = useFormCheck(GatewayLocationSchema, values, save.error);
  const dirty = location
    ? name !== location.name || networks !== location.networks.join('\n') || clientDefault !== location.clientDefault || ecsSupport !== location.ecsSupport
    : Boolean(name.trim() || networks.trim());
  // The default cannot simply stop being the default: another location has to take over.
  const lockedDefault = Boolean(location?.clientDefault);
  return <Modal title={location ? t('gw_editLocation') : t('gw_newLocation')} onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Input label={t('gw_locationName')} value={name} autoFocus={!location} autoComplete="off" placeholder={t('gw_locationNamePlaceholder')}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <InputArea label={t('gw_networks')} description={t('gw_networksHint')} className="fh-mono text-xs leading-5" rows={3} spellCheck={false}
        value={networks} placeholder={'203.0.113.0/24\n198.51.100.7'} onChange={(event) => setNetworks(event.target.value)} {...check.field('networks')} />
      <div className="grid gap-1">
        <Switch size="sm" label={t('gw_clientDefault')} checked={clientDefault} disabled={lockedDefault} onCheckedChange={setClientDefault} />
        <span className="pl-11 text-xs text-kumo-subtle">{t(lockedDefault ? 'gw_clientDefaultLocked' : 'gw_clientDefaultHint')}</span>
      </div>
      <div className="grid gap-1">
        <Switch size="sm" label={t('gw_ecsSupport')} checked={ecsSupport} onCheckedChange={setEcsSupport} />
        <span className="pl-11 text-xs text-kumo-subtle">{t('gw_ecsSupportHint')}</span>
      </div>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={location ? t('save') : t('gw_createLocation')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

/** A value to configure on a router or a device, with a copy button. */
function Endpoint({ label, value, hint }: { label: string; value: string | null; hint?: string }) {
  return <div className="grid gap-1">
    <span className="text-xs font-medium text-kumo-subtle">{label}</span>
    {value
      ? <div className="flex min-w-0 items-center gap-2 rounded-lg bg-kumo-tint px-3 py-1.5">
        <code className="min-w-0 flex-1 truncate font-mono text-xs" title={value}>{value}</code>
        <CopyButton text={value} size="xs" />
      </div>
      : <span className="text-sm text-kumo-subtle">—</span>}
    {hint && <span className="text-xs text-kumo-subtle">{hint}</span>}
  </div>;
}

function LocationPanel({ location, canWrite, onEdit, onDelete }: { location: GatewayLocation; canWrite: boolean; onEdit: () => void; onDelete: () => void }) {
  const { t } = useTranslation();
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{location.name}</span>
      {location.clientDefault && <Badge variant="info">{t('gw_default')}</Badge>}</span>}
      description={t(location.clientDefault ? 'gw_defaultHint' : 'gw_locationHint')}
      actions={canWrite && <RowActions size="base" label={t('gw_locationActions', { name: location.name })} actions={[
        { label: t('edit'), icon: PencilSimpleIcon, onSelect: onEdit },
        { label: location.clientDefault ? t('gw_deleteDefault') : t('gw_deleteLocation'), icon: TrashIcon, danger: true, separated: true, disabled: location.clientDefault, onSelect: onDelete },
      ]} />}>
      <div className="grid gap-4 p-4 sm:grid-cols-2">
        <Endpoint label={t('gw_dohUrl')} value={location.dohUrl} hint={t('gw_dohHint')} />
        <Endpoint label={t('gw_dotHost')} value={location.dotHost} hint={t('gw_dotHint')} />
        <Endpoint label={t('gw_ipv4Primary')} value={location.ipv4Destination} />
        <Endpoint label={t('gw_ipv4Backup')} value={location.ipv4DestinationBackup} />
        <Endpoint label={t('gw_ipv6')} value={location.ipv6Destination} hint={t('gw_ipv6Hint')} />
      </div>
    </Panel>
    <Panel title={t('gw_locationDetails')}>
      <div className="px-4 py-3">
        <DetailList items={[
          [t('gw_networks'), location.networks.length
            ? <span className="flex flex-wrap gap-1">{location.networks.map((network) => <code key={network} className="rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs">{network}</code>)}</span>
            : <span className="text-kumo-subtle">{t('gw_noNetworks')}</span>],
          [t('gw_ecsSupport'), t(location.ecsSupport ? 'gw_on' : 'gw_off')],
          [t('gw_created'), <IsoDate value={location.createdAt} />],
          Boolean(location.updatedAt) && location.updatedAt !== location.createdAt && [t('gw_modified'), <IsoDate value={location.updatedAt} />],
        ]} />
      </div>
    </Panel>
  </>;
}

export function LocationsView({ accountId, canWrite, item, onItem }: { accountId: string; canWrite: boolean; item: string | undefined; onItem: (id: string | undefined) => void }) {
  const { t } = useTranslation();
  const key = gatewayKeys.locations(accountId);
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => gatewayApi.locations(accountId, signal) });
  const [dialog, setDialog] = useState<{ location?: GatewayLocation } | null>(null);
  const locations = list.data?.locations ?? [];
  const selected = locations.find((location) => location.id === item) ?? locations[0];

  const remove = (location: GatewayLocation) => {
    onItem(locations.find((other) => other.id !== location.id)?.id);
    deleteWithUndo<LocationList>({
      queryKey: key,
      hide: (data) => ({ locations: data.locations.filter((other) => other.id !== location.id) }),
      message: t('ux_deleted', { name: location.name }),
      commit: () => gatewayApi.removeLocation(accountId, location.id),
    });
  };

  if (list.isPending) return <SplitView list={<SkeletonBlock className="h-48 rounded-xl" />}><SkeletonBlock className="h-56 rounded-xl" /></SplitView>;
  if (list.isError) return <ErrorNotice error={list.error} retry={() => void list.refetch()} />;

  return <>
    {!locations.length
      ? <div className="panel"><EmptyState icon={MapPinIcon} title={t('gw_noLocations')} description={t('gw_noLocationsHint')}
        action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setDialog({})}>{t('gw_newLocation')}</Button>} /></div>
      : <SplitView listWidth="17rem" list={<Panel title={t('gw_locations')} actions={canWrite && <Button size="sm" variant="ghost" shape="square" icon={PlusIcon}
        aria-label={t('gw_newLocation')} title={t('gw_newLocation')} onClick={() => setDialog({})} />}>
        <nav className="fh-list" aria-label={t('gw_locations')}>
          {locations.map((location) => <ListItem key={location.id} selected={location.id === selected?.id} onSelect={() => onItem(location.id)} title={location.name}
            meta={<span className="truncate">{location.networks.length ? location.networks.join(', ') : t('gw_noNetworks')}</span>}
            trailing={location.clientDefault ? <Badge variant="info">{t('gw_default')}</Badge> : undefined} />)}
        </nav>
      </Panel>}>
        {selected && <LocationPanel key={selected.id} location={selected} canWrite={canWrite} onEdit={() => setDialog({ location: selected })} onDelete={() => remove(selected)} />}
      </SplitView>}
    {dialog && canWrite && <LocationDialog accountId={accountId} location={dialog.location} first={!locations.length} onClose={() => setDialog(null)}
      onSaved={(saved) => onItem(saved.id)} />}
  </>;
}
