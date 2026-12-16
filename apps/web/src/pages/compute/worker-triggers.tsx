import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowSquareOutIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { CRON_PRESETS, CronPreview, Trunc, nextCronRuns, parseCron, useCanWriteCompute, useCronDescription } from '../../components/compute-ui';
import { Panel, PanelError, RowActions, SkeletonRows } from '../../components/layout';
import { ToneBadge } from '../../components/platform-ui';
import { Confirm, ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { CopyButton, SettingRow } from '../../components/workbench-ui';
import { ApiError, queryClient, zonesQuery, type Zone } from '../../lib/api';
import {
  computeApi, computeKeys, invalidateWorker, type ComputeWorker, type WorkerDomain, type ZoneWorkerRoute,
} from '../../lib/api-compute';
import { notify } from '../../lib/toast';
import { DataTable } from '../../components/data-table';

/** The account's zones (deduplicated across credentials). */
function useAccountZones(accountId: string) {
  const zones = useQuery(zonesQuery);
  const list = useMemo(() => {
    const seen = new Map<string, Zone>();
    for (const zone of zones.data?.zones ?? []) if (zone.cfAccountId === accountId && !seen.has(zone.cfZoneId)) seen.set(zone.cfZoneId, zone);
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [zones.data, accountId]);
  return { zones, list };
}

/** Host part of a route pattern without wildcards (`*.example.com/api/*` → `example.com`). */
function patternHost(pattern: string) {
  return (pattern.split('/')[0] ?? '').replace(/^\*\.?/, '').toLowerCase();
}

/** Zone a hostname or route pattern belongs to (longest matching zone name). */
function zoneFor(host: string, zones: Zone[]) {
  const h = host.toLowerCase();
  return zones.filter((zone) => h === zone.name || h.endsWith('.' + zone.name)).sort((a, b) => b.name.length - a.name.length)[0];
}

// =======================================================================================
// workers.dev
// =======================================================================================

function WorkersDevPanel({ accountId, name, accountSubdomain }: { accountId: string; name: string; accountSubdomain: string | null }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const key = computeKeys.worker(accountId, name, 'subdomain');
  const subdomain = useQuery({ queryKey: key, queryFn: ({ signal }) => computeApi.subdomain(accountId, name, signal) });
  const toggle = useMutation({
    mutationFn: (input: { enabled: boolean; previewsEnabled?: boolean }) => computeApi.setSubdomain(accountId, name, input),
    onSuccess: (result, input) => {
      queryClient.setQueryData(key, result);
      notify.success(input.previewsEnabled !== undefined
        ? t(result.previewsEnabled ? 'cmp_previewsEnabled' : 'cmp_previewsDisabled')
        : t(result.enabled ? 'cmp_workersDevEnabled' : 'cmp_workersDevDisabled'));
    },
    onError: (error) => notify.error(t('cmp_updateFailed'), error instanceof ApiError ? error.detail : undefined),
  });
  const url = accountSubdomain ? `https://${name}.${accountSubdomain}.workers.dev` : null;
  const enabled = subdomain.data?.enabled ?? false;
  return <Panel title="workers.dev" description={t('cmp_workersDevHelp')}>
    {subdomain.isError ? <PanelError error={subdomain.error} retry={() => void subdomain.refetch()} /> : <>
      <SettingRow label={t('cmp_workersDevRoute')} description={url
        ? <span className="fh-mono break-all">{url}</span> : t('cmp_noAccountSubdomain')}>
        {url && enabled && <>
          <CopyButton text={url} />
          <LinkButton href={url} external size="sm" icon={ArrowSquareOutIcon}>{t('cmp_visit')}</LinkButton>
        </>}
        <Switch aria-label={t('cmp_workersDevRoute')} checked={enabled} disabled={!canWrite || !url || subdomain.isPending || toggle.isPending}
          transitioning={toggle.isPending} onCheckedChange={(checked) => toggle.mutate({ enabled: checked })} />
      </SettingRow>
      <SettingRow label={t('cmp_previewUrls')} description={t('cmp_previewUrlsHelp')}>
        <Switch aria-label={t('cmp_previewUrls')} checked={subdomain.data?.previewsEnabled ?? false}
          disabled={!canWrite || !url || !enabled || subdomain.isPending || toggle.isPending}
          onCheckedChange={(checked) => toggle.mutate({ enabled: true, previewsEnabled: checked })} />
      </SettingRow>
    </>}
  </Panel>;
}

// =======================================================================================
// Custom domains
// =======================================================================================

function AddDomainDialog({ accountId, name, zones, onClose }: { accountId: string; name: string; zones: Zone[]; onClose: () => void }) {
  const { t } = useTranslation();
  const [zoneId, setZoneId] = useState(zones[0]?.cfZoneId ?? '');
  const [hostname, setHostname] = useState('');
  const zone = zones.find((z) => z.cfZoneId === zoneId);
  const host = hostname.trim().toLowerCase();
  const outside = host !== '' && zone && host !== zone.name && !host.endsWith('.' + zone.name);
  const attach = useMutation({
    mutationFn: () => computeApi.attachDomain(accountId, name, { hostname: host, zoneId }),
    onSuccess: () => {
      void invalidateWorker(accountId, name, 'domains');
      notify.success(t('cmp_domainAttached', { hostname: host }));
      onClose();
    },
  });
  return <Modal title={t('cmp_addCustomDomain')} description={t('cmp_addCustomDomainHelp')} busy={attach.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); if (host && zone && !outside) attach.mutate(); }}>
      <Select label={t('zone')} value={zoneId} onChange={setZoneId} placeholder={t('choose')}
        options={zones.map((z) => ({ value: z.cfZoneId, label: z.name }))} />
      <Input label={t('hostname')} value={hostname} required autoComplete="off" spellCheck={false} maxLength={253}
        placeholder={zone ? `api.${zone.name}` : 'api.example.com'} onChange={(event) => setHostname(event.target.value)}
        description={t('cmp_domainHostnameHelp')} error={outside ? t('cmp_hostOutsideZone', { zone: zone?.name }) : undefined} />
      <ErrorNotice error={attach.error} />
      <FormActions submit={t('cmp_addCustomDomain')} onClose={onClose} busy={attach.isPending} />
    </form>
  </Modal>;
}

function DomainsPanel({ accountId, name, zones }: { accountId: string; name: string; zones: Zone[] }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<WorkerDomain | null>(null);
  const domains = useQuery({
    queryKey: computeKeys.worker(accountId, name, 'domains'),
    queryFn: ({ signal }) => computeApi.workerDomains(accountId, name, signal),
  });
  const detach = useMutation({
    mutationFn: (domain: WorkerDomain) => computeApi.detachDomain(accountId, name, domain.id),
    onSuccess: (_result, domain) => {
      void invalidateWorker(accountId, name, 'domains');
      notify.success(t('cmp_domainDetached', { hostname: domain.hostname }));
      setRemoving(null);
    },
  });
  const list = domains.data?.domains ?? [];
  return <Panel title={t('cmp_customDomains')} description={t('cmp_customDomainsHelp')}
    actions={canWrite && <Button size="sm" icon={PlusIcon} disabled={!zones.length} onClick={() => setAdding(true)}>{t('cmp_addCustomDomain')}</Button>}>
    {domains.isPending ? <SkeletonRows rows={2} columns={3} />
      : domains.isError ? <PanelError error={domains.error} retry={() => void domains.refetch()} />
        : <DataTable label={t('cmp_customDomains')} minWidth="36rem" columns={[
          { header: t('hostname') },
          { header: t('zone'), width: '30%' },
          { header: t('status'), width: '8rem' },
          { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
        ]} empty={list.length ? undefined : t('cmp_noCustomDomains')}>
          {list.map((domain) => <Table.Row key={domain.id}>
            <Table.Cell><Trunc mono>{domain.hostname}</Trunc></Table.Cell>
            <Table.Cell><Trunc>{domain.zoneName ?? domain.zoneId ?? '—'}</Trunc></Table.Cell>
            <Table.Cell><ToneBadge value={domain.enabled === false ? 'disabled' : 'active'} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions actions={[
                { label: t('cmp_open'), icon: ArrowSquareOutIcon, onSelect: () => window.open(`https://${domain.hostname}`, '_blank', 'noopener') },
                canWrite && { label: t('remove'), icon: TrashIcon, danger: true, separated: true, onSelect: () => { detach.reset(); setRemoving(domain); } },
              ]} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    {adding && <AddDomainDialog accountId={accountId} name={name} zones={zones} onClose={() => setAdding(false)} />}
    {removing && <Confirm title={t('cmp_removeDomainTitle', { hostname: removing.hostname })} description={t('cmp_removeDomainDescription')}
      action={t('remove')} busy={detach.isPending} error={detach.error} onClose={() => setRemoving(null)} onConfirm={() => detach.mutate(removing)} />}
  </Panel>;
}

// =======================================================================================
// Routes
// =======================================================================================

function RouteDialog({ zone, name, route, workers, onClose }: {
  zone: Zone;
  name: string;
  /** Route being edited; null when adding. */
  route: ZoneWorkerRoute | null;
  workers: ComputeWorker[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [pattern, setPattern] = useState(route?.pattern ?? '');
  const [script, setScript] = useState(route ? route.script ?? '' : name);
  const trimmed = pattern.trim();
  const host = patternHost(trimmed);
  const outside = trimmed !== '' && host !== '' && host !== zone.name && !host.endsWith('.' + zone.name);
  const spaces = /\s/.test(trimmed);
  const save = useMutation({
    mutationFn: () => {
      const input = { pattern: trimmed, script: script || null };
      return route ? computeApi.updateRoute(zone.cfZoneId, route.id, input) : computeApi.createRoute(zone.cfZoneId, input);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: computeKeys.zoneRoutes(zone.cfZoneId) });
      void queryClient.invalidateQueries({ queryKey: computeKeys.workers(zone.cfAccountId) });
      notify.success(t(route ? 'cmp_routeUpdated' : 'cmp_routeAdded', { pattern: trimmed }));
      onClose();
    },
  });
  const options = [
    { value: name, label: name },
    { value: '', label: t('cmp_routeNoWorker') },
    ...workers.filter((w) => w.id !== name).map((w) => ({ value: w.id, label: w.id })),
  ];
  return <Modal title={t(route ? 'cmp_editRoute' : 'cmp_addRoute')} description={t('cmp_routeDialogHelp', { zone: zone.name })}
    busy={save.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); if (trimmed && !outside && !spaces) save.mutate(); }}>
      <Input label={t('cmp_routePattern')} value={pattern} required autoFocus autoComplete="off" spellCheck={false} maxLength={1024}
        placeholder={`${zone.name}/*`} onChange={(event) => setPattern(event.target.value)} className="fh-mono"
        description={t('cmp_routePatternHelp')}
        error={spaces ? t('cmp_routeNoSpaces') : outside ? t('cmp_hostOutsideZone', { zone: zone.name }) : undefined} />
      <Select label={t('cmp_routeWorker')} value={script} onChange={setScript} options={options} description={t('cmp_routeWorkerHelp')} />
      <ErrorNotice error={save.error} />
      <FormActions submit={t(route ? 'save' : 'cmp_addRoute')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function RoutesPanel({ accountId, name, script, zones, workers }: {
  accountId: string;
  name: string;
  script: ComputeWorker | undefined;
  zones: Zone[];
  workers: ComputeWorker[];
}) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  // Zones where the Workers list reports routes for this script (pattern → zone by host).
  const detected = useMemo(() => {
    const counts = new Map<string, number>();
    for (const route of script?.routes ?? []) {
      const zone = zoneFor(patternHost(route.pattern), zones);
      if (zone) counts.set(zone.cfZoneId, (counts.get(zone.cfZoneId) ?? 0) + 1);
    }
    return counts;
  }, [script, zones]);
  const [zoneId, setZoneId] = useState<string>(() => [...detected.keys()][0] ?? zones[0]?.cfZoneId ?? '');
  const zone = zones.find((z) => z.cfZoneId === zoneId) ?? zones[0];
  const [editing, setEditing] = useState<ZoneWorkerRoute | 'new' | null>(null);
  const [removing, setRemoving] = useState<ZoneWorkerRoute | null>(null);
  const routes = useQuery({
    queryKey: computeKeys.zoneRoutes(zone?.cfZoneId ?? ''),
    queryFn: ({ signal }) => computeApi.zoneRoutes(zone!.cfZoneId, signal),
    enabled: Boolean(zone),
  });
  const remove = useMutation({
    mutationFn: (route: ZoneWorkerRoute) => computeApi.deleteRoute(zone!.cfZoneId, route.id),
    onSuccess: (_result, route) => {
      void queryClient.invalidateQueries({ queryKey: computeKeys.zoneRoutes(zone!.cfZoneId) });
      void queryClient.invalidateQueries({ queryKey: computeKeys.workers(accountId) });
      notify.success(t('cmp_routeDeleted', { pattern: route.pattern }));
      setRemoving(null);
    },
  });
  const all = routes.data?.routes ?? [];
  const mine = all.filter((route) => route.script === name);
  return <Panel title={t('cmp_routes')} description={t('cmp_routesHelp')}
    actions={<>
      {zones.length > 0 && <Select aria-label={t('zone')} size="sm" className="w-56 max-w-full" value={zone?.cfZoneId ?? ''} onChange={setZoneId}
        options={zones.map((z) => ({ value: z.cfZoneId, label: z.name + (detected.get(z.cfZoneId) ? ` (${detected.get(z.cfZoneId)})` : '') }))} />}
      {canWrite && zone && <Button size="sm" icon={PlusIcon} onClick={() => setEditing('new')}>{t('cmp_addRoute')}</Button>}
    </>}>
    {!zone ? <p className="p-4 text-sm text-kumo-subtle">{t('cmp_noZonesForRoutes')}</p>
      : routes.isPending ? <SkeletonRows rows={2} columns={2} />
        : routes.isError ? <PanelError error={routes.error} retry={() => void routes.refetch()} />
          : <>
            <DataTable label={t('cmp_routes')} minWidth="32rem" columns={[
              { header: t('cmp_routePattern') },
              { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
            ]} empty={mine.length ? undefined : t('cmp_noRoutesInZone', { zone: zone.name })}>
              {mine.map((route) => <Table.Row key={route.id}>
                <Table.Cell><Trunc mono>{route.pattern}</Trunc></Table.Cell>
                <Table.Cell className="text-right">
                  <RowActions actions={canWrite ? [
                    { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(route) },
                    { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => { remove.reset(); setRemoving(route); } },
                  ] : []} />
                </Table.Cell>
              </Table.Row>)}
            </DataTable>
            {all.length > mine.length && <p className="border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">
              {t('cmp_otherRoutesInZone', { count: all.length - mine.length })}</p>}
          </>}
    {editing && zone && <RouteDialog zone={zone} name={name} route={editing === 'new' ? null : editing} workers={workers} onClose={() => setEditing(null)} />}
    {removing && <Confirm title={t('cmp_deleteRouteTitle')} description={t('cmp_deleteRouteDescription', { pattern: removing.pattern })}
      action={t('delete')} busy={remove.isPending} error={remove.error} onClose={() => setRemoving(null)} onConfirm={() => remove.mutate(removing)} />}
  </Panel>;
}

// =======================================================================================
// Cron Triggers
// =======================================================================================

function CronDialog({ initial, onClose, onSave, busy, error }: {
  initial: string;
  onClose: () => void;
  onSave: (cron: string) => void;
  busy: boolean;
  error: unknown;
}) {
  const { t } = useTranslation();
  const describe = useCronDescription();
  const [cron, setCron] = useState(initial);
  const normalized = cron.trim().replace(/\s+/g, ' ');
  const valid = Boolean(parseCron(normalized)) && normalized.split(' ').every((field) => /^[0-9A-Za-z*/,\-?#LW]+$/.test(field));
  return <Modal title={t(initial ? 'cmp_editCron' : 'cmp_addCron')} description={t('cmp_cronDialogHelp')} size="xl" busy={busy} onClose={onClose}>
    <form className="grid gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); if (valid) onSave(normalized); }}>
      <div className="grid gap-4 md:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
        <Select label={t('cmp_cronPreset')} value={(CRON_PRESETS as readonly string[]).includes(normalized) ? normalized : ''} placeholder={t('cmp_cronCustomPreset')}
          onChange={(value) => value && setCron(value)}
          options={CRON_PRESETS.map((preset) => ({ value: preset, label: describe(preset) }))} />
        <Input label={t('cmp_cronExpression')} value={cron} required autoFocus autoComplete="off" spellCheck={false} maxLength={100}
          className="fh-mono" placeholder="*/30 * * * *" onChange={(event) => setCron(event.target.value)}
          description={t('cmp_cronFieldsHelp')} error={normalized && !valid ? t('cmp_cronInvalid') : undefined} />
      </div>
      <CronPreview expr={normalized} />
      <ErrorNotice error={error} />
      <FormActions submit={t('save')} onClose={onClose} busy={busy} />
    </form>
  </Modal>;
}

function CronPanel({ accountId, name }: { accountId: string; name: string }) {
  const { t, i18n } = useTranslation();
  const canWrite = useCanWriteCompute();
  const describe = useCronDescription();
  const key = computeKeys.worker(accountId, name, 'schedules');
  const schedules = useQuery({ queryKey: key, queryFn: ({ signal }) => computeApi.schedules(accountId, name, signal) });
  const [editing, setEditing] = useState<{ index: number; cron: string } | null>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const crons = (schedules.data?.schedules ?? []).map((s) => s.cron);
  const save = useMutation({
    mutationFn: (next: string[]) => computeApi.putSchedules(accountId, name, next),
    onSuccess: (result) => {
      queryClient.setQueryData(key, result);
      notify.success(t('cmp_cronSaved'));
      setEditing(null);
      setRemoving(null);
    },
  });
  const format = new Intl.DateTimeFormat(i18n.resolvedLanguage, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
  return <Panel title={t('cmp_cronTriggers')} description={t('cmp_cronTriggersHelp')}
    actions={canWrite && <Button size="sm" icon={PlusIcon} disabled={schedules.isPending} onClick={() => { save.reset(); setEditing({ index: -1, cron: '' }); }}>{t('cmp_addCron')}</Button>}>
    {schedules.isPending ? <SkeletonRows rows={2} columns={3} />
      : schedules.isError ? <PanelError error={schedules.error} retry={() => void schedules.refetch()} />
        : <DataTable label={t('cmp_cronTriggers')} minWidth="40rem" columns={[
          { header: t('cmp_cronExpression'), width: '11rem' },
          { header: t('cmp_cronSchedule') },
          { header: t('cmp_cronNextRun'), width: '13rem' },
          { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
        ]} empty={crons.length ? undefined : t('cmp_noCron')}>
          {crons.map((cron, index) => {
            const next = nextCronRuns(cron, 1)?.[0];
            return <Table.Row key={cron}>
              <Table.Cell><Trunc mono>{cron}</Trunc></Table.Cell>
              <Table.Cell><Trunc>{describe(cron)}</Trunc></Table.Cell>
              <Table.Cell><span className="tabular whitespace-nowrap text-kumo-subtle">{next ? format.format(next) + ' UTC' : '—'}</span></Table.Cell>
              <Table.Cell className="text-right">
                <RowActions actions={canWrite ? [
                  { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => { save.reset(); setEditing({ index, cron }); } },
                  { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => { save.reset(); setRemoving(index); } },
                ] : []} />
              </Table.Cell>
            </Table.Row>;
          })}
        </DataTable>}
    {editing && <CronDialog initial={editing.cron} busy={save.isPending} error={save.error} onClose={() => setEditing(null)}
      onSave={(cron) => save.mutate(editing.index < 0 ? [...crons, cron] : crons.map((c, i) => (i === editing.index ? cron : c)))} />}
    {removing !== null && <Confirm title={t('cmp_deleteCronTitle')} description={t('cmp_deleteCronDescription', { cron: crons[removing] ?? '' })}
      action={t('delete')} busy={save.isPending} error={save.error} onClose={() => setRemoving(null)}
      onConfirm={() => save.mutate(crons.filter((_, i) => i !== removing))} />}
  </Panel>;
}

// =======================================================================================
// Tab
// =======================================================================================

export function WorkerTriggersTab({ accountId, name, script, accountSubdomain, workers }: {
  accountId: string;
  name: string;
  script: ComputeWorker | undefined;
  accountSubdomain: string | null;
  workers?: ComputeWorker[];
}) {
  const { t } = useTranslation();
  const { zones, list } = useAccountZones(accountId);
  return <div className="grid gap-4">
    {zones.isError && <Banner variant="error" size="sm" description={t('cmp_zonesLoadFailed')} />}
    <WorkersDevPanel accountId={accountId} name={name} accountSubdomain={accountSubdomain} />
    <DomainsPanel accountId={accountId} name={name} zones={list} />
    {zones.isPending ? <Panel title={t('cmp_routes')}><SkeletonRows rows={2} columns={2} /></Panel>
      : <RoutesPanel accountId={accountId} name={name} script={script} zones={list} workers={workers ?? []} />}
    <CronPanel accountId={accountId} name={name} />
    {script && script.handlers.length > 0 && !script.handlers.includes('scheduled') && <p className="text-xs text-kumo-subtle">
      <Badge variant="outline" className="mr-1.5">scheduled</Badge>{t('cmp_noScheduledHandler')}</p>}
  </div>;
}
