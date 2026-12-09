import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowRightIcon, PlayIcon, PlusIcon, TrashIcon, XIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Confirm, DataTable, DateValue, ErrorNotice, FormActions, Loading, Modal, PageHeading } from '../components/ui';
import { AvailabilityBadge, JobStatusBadge, Panel, PlanBadge, formatValue } from '../components/workbench-ui';
import {
  ApiError, blueprintsApi, hasCapability, queryClient, zonesQuery,
  type Blueprint, type BlueprintDryRun, type BlueprintValue, type ZoneDryRun,
} from '../lib/api';
import { usePrincipal } from './auth';

const route = getRouteApi('/_app/blueprints');
const blueprintsKey = ['blueprints', 'list'] as const;

/** Power Tweaks registry targets and their accepted values (server: POWER_TWEAKS). */
const TARGETS: Array<{ id: string; values: BlueprintValue[] }> = [
  { id: 'enable_js', values: [false, true] },
  { id: 'ech', values: ['on', 'off'] },
  { id: 'tiered_cache', values: ['on', 'off'] },
  { id: 'leaked_credential_check', values: [true, false] },
  { id: 'http3', values: ['on', 'off'] },
  { id: '0rtt', values: ['on', 'off'] },
  { id: 'early_hints', values: ['on', 'off'] },
  { id: 'brotli', values: ['on', 'off'] },
  { id: 'email_obfuscation', values: ['off', 'on'] },
  { id: 'rocket_loader', values: ['off', 'on'] },
  { id: 'mirage', values: ['off', 'on'] },
];
const CUSTOM = '__setting__';

type ItemDraft = { target: string; setting: string; value: string };

function parseValue(text: string): BlueprintValue {
  const trimmed = text.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as Record<string, unknown>;
  return trimmed;
}

function CreateDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (blueprint: Blueprint) => void }) {
  const { t } = useTranslation();
  const [items, setItems] = useState<ItemDraft[]>([{ target: 'enable_js', setting: '', value: 'false' }]);
  const create = useMutation({
    mutationFn: (form: FormData) => {
      let parsed: Array<{ target: string; value: BlueprintValue }>;
      try {
        parsed = items.map((item) => ({
          target: item.target === CUSTOM ? 'setting:' + item.setting.trim() : item.target,
          value: parseValue(item.value),
        }));
      } catch {
        throw new ApiError(400);
      }
      return blueprintsApi.create({
        name: String(form.get('name') ?? '').trim(),
        description: String(form.get('description') ?? '').trim() || undefined,
        items: parsed,
      });
    },
    onSuccess: async ({ blueprint }) => {
      await queryClient.invalidateQueries({ queryKey: blueprintsKey });
      onCreated(blueprint);
    },
  });
  const update = (index: number, patch: Partial<ItemDraft>) =>
    setItems(items.map((item, i) => (i === index ? { ...item, ...patch } : item)));

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    create.mutate(new FormData(event.currentTarget));
  }

  return <Modal title={t('createBlueprint')} wide busy={create.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit}>
      <Input label={t('name')} name="name" required minLength={2} maxLength={100} />
      <Input label={t('descriptionOptional')} name="description" maxLength={500} />
      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">{t('blueprintItems')}</legend>
        {items.map((item, index) => {
          const known = TARGETS.find((target) => target.id === item.target);
          return <div key={index} className="flex flex-wrap items-center gap-2">
            <select className="native-select max-w-64" aria-label={t('target')} value={item.target}
              onChange={(event) => {
                const next = TARGETS.find((target) => target.id === event.target.value);
                update(index, { target: event.target.value, value: next ? String(next.values[0]) : '' });
              }}>
              {TARGETS.map((target) => <option key={target.id} value={target.id}>{t('tweak_' + target.id, { defaultValue: target.id })}</option>)}
              <option value={CUSTOM}>{t('customSetting')}</option>
            </select>
            {item.target === CUSTOM && <input className="inline-input max-w-48" aria-label={t('settingId')} placeholder="always_online"
              required pattern="[a-z0-9_]+" value={item.setting} onChange={(event) => update(index, { setting: event.target.value })} />}
            {known ? <select className="native-select w-auto" aria-label={t('value')} value={item.value}
              onChange={(event) => update(index, { value: event.target.value })}>
              {known.values.map((value) => <option key={String(value)} value={String(value)}>{String(value)}</option>)}
            </select> : <input className="inline-input max-w-48" aria-label={t('value')} placeholder="on" required value={item.value}
              onChange={(event) => update(index, { value: event.target.value })} />}
            <Button size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('remove')} disabled={items.length === 1}
              onClick={() => setItems(items.filter((_, i) => i !== index))} />
          </div>;
        })}
        <Button size="sm" className="w-fit" icon={PlusIcon} disabled={items.length >= 50}
          onClick={() => setItems([...items, { target: 'http3', setting: '', value: 'on' }])}>{t('addItem')}</Button>
      </fieldset>
      <ErrorNotice error={create.error} />
      <FormActions submit={t('createBlueprint')} onClose={onClose} busy={create.isPending} />
    </form>
  </Modal>;
}

function DryRunTable({ result }: { result: BlueprintDryRun }) {
  const { t } = useTranslation();
  return <div className="grid gap-3">
    <div className="flex flex-wrap gap-4 text-sm">
      <span>{t('zones')}: <strong>{result.summary.zones}</strong></span>
      <span>{t('accounts')}: <strong>{result.summary.accounts}</strong></span>
      <span className="text-kumo-info">{t('pendingChanges')}: <strong>{result.summary.changes}</strong></span>
      <span className="text-kumo-danger">{t('errors')}: <strong>{result.summary.errors}</strong></span>
    </div>
    {result.zones.map((zone) => 'error' in zone
      ? <Banner key={zone.cfZoneId} variant="error" size="sm" title={zone.cfZoneId} description={zone.error} />
      : <ZoneDiff key={zone.cfZoneId} zone={zone} />)}
  </div>;
}

function ZoneDiff({ zone }: { zone: ZoneDryRun }) {
  const { t } = useTranslation();
  return <div className="overflow-hidden rounded-lg border border-kumo-line">
    <div className="flex flex-wrap items-center gap-2 border-b border-kumo-line bg-kumo-elevated px-3 py-2 text-sm">
      <strong>{zone.zoneName}</strong><PlanBadge id={zone.plan} />
      <span className="ml-auto text-xs text-kumo-subtle">{t('changeCount', { count: zone.changes })}</span>
    </div>
    <table className="diff-table w-full text-sm">
      <thead><tr><th>{t('target')}</th><th>{t('before')}</th><th /><th>{t('after')}</th><th>{t('status')}</th></tr></thead>
      <tbody>
        {zone.items.map((item) => <tr key={item.target} className={item.action === 'change' ? 'diff-modified' : item.action === 'error' ? 'diff-removed' : 'diff-unchanged'}>
          <td>
            <div>{t('tweak_' + item.target, { defaultValue: item.title })}</div>
            <AvailabilityBadge value={item.availability} />
          </td>
          <td><code className="text-xs">{formatValue(item.before)}</code></td>
          <td><ArrowRightIcon aria-hidden /></td>
          <td><code className="text-xs">{formatValue(item.after)}</code></td>
          <td>
            <JobStatusBadge value={item.action} />
            {item.reason && <div className="mt-1 text-xs text-kumo-subtle">{item.reason}</div>}
          </td>
        </tr>)}
      </tbody>
    </table>
  </div>;
}

function JobTracker({ jobId }: { jobId: string }) {
  const { t } = useTranslation();
  const job = useQuery({
    queryKey: ['bulk-jobs', jobId],
    queryFn: ({ signal }) => blueprintsApi.job(jobId, signal),
    refetchInterval: (query) => (['queued', 'running'].includes(query.state.data?.job.status ?? 'queued') ? 1500 : false),
  });
  if (job.isPending) return <Loading />;
  if (job.isError) return <ErrorNotice error={job.error} retry={() => void job.refetch()} />;
  const { job: info, items } = job.data;
  const done = info.okItems + info.failedItems + info.skippedItems;
  const byZone = new Map<string, typeof items>();
  for (const item of items) byZone.set(item.zoneName, [...(byZone.get(item.zoneName) ?? []), item]);

  return <Panel title={t('bulkJob')} description={<code className="text-xs">{info.id}</code>} actions={<JobStatusBadge value={info.status} />}>
    <div className="grid gap-2 p-3 sm:px-4">
      <div className="h-2 overflow-hidden rounded-full bg-kumo-line" role="progressbar" aria-valuemin={0}
        aria-valuemax={info.totalItems} aria-valuenow={done} aria-label={t('progress')}>
        <div className="h-full bg-kumo-brand transition-all" style={{ width: (info.totalItems ? (done / info.totalItems) * 100 : 0) + '%' }} />
      </div>
      <div className="flex flex-wrap gap-4 text-sm">
        <span>{done} / {info.totalItems}</span>
        <span className="text-kumo-success">{t('st_ok')}: {info.okItems}</span>
        <span className="text-kumo-warning">{t('st_skipped')}: {info.skippedItems}</span>
        <span className="text-kumo-danger">{t('st_failed')}: {info.failedItems}</span>
      </div>
    </div>
    <DataTable title={t('bulkJob')} headers={[t('zone'), t('target'), t('after'), t('status'), t('updatedAt')]}>
      {[...byZone].flatMap(([zoneName, zoneItems]) => zoneItems.map((item, index) => <Table.Row key={item.id}>
        <Table.Cell className="font-medium">{index === 0 ? zoneName : ''}</Table.Cell>
        <Table.Cell>{t('tweak_' + item.target, { defaultValue: item.target })}</Table.Cell>
        <Table.Cell><code className="text-xs">{formatValue(item.after)}</code></Table.Cell>
        <Table.Cell>
          <JobStatusBadge value={item.status} />
          {item.error && <div className="mt-1 max-w-72 text-xs break-words text-kumo-danger">{item.error}</div>}
        </Table.Cell>
        <Table.Cell><DateValue value={item.updatedAt} /></Table.Cell>
      </Table.Row>))}
    </DataTable>
  </Panel>;
}

export function BlueprintsPage() {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canCreate = hasCapability(user, 'tweaks:write');
  const canApply = hasCapability(user, 'bulk:execute');
  const navigate = useNavigate();
  const { id: selectedId, job: jobId } = route.useSearch();
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<Blueprint | null>(null);
  const [zoneIds, setZoneIds] = useState<Set<string>>(new Set());
  const [zoneFilter, setZoneFilter] = useState('');
  const [confirmApply, setConfirmApply] = useState(false);
  const list = useQuery({ queryKey: blueprintsKey, queryFn: ({ signal }) => blueprintsApi.list(signal) });
  const zones = useQuery(zonesQuery);
  const blueprints = list.data?.blueprints ?? [];
  const selected = blueprints.find((item) => item.id === selectedId) ?? blueprints[0];
  const select = (search: { id?: string; job?: string }) => void navigate({ to: '/blueprints', search, replace: true });

  const dryRun = useMutation({ mutationFn: () => blueprintsApi.dryRun(selected!.id, [...zoneIds]) });
  const apply = useMutation({
    mutationFn: () => blueprintsApi.apply(selected!.id, [...zoneIds]),
    onSuccess: ({ jobId: id }) => { setConfirmApply(false); select({ id: selected?.id, job: id }); },
  });
  const remove = useMutation({
    mutationFn: (blueprint: Blueprint) => blueprintsApi.remove(blueprint.id),
    onSuccess: async () => {
      setDeleting(null);
      select({});
      await queryClient.invalidateQueries({ queryKey: blueprintsKey });
    },
  });

  const distinctZones = useMemo(() => {
    const seen = new Map<string, NonNullable<typeof zones.data>['zones'][number]>();
    for (const zone of zones.data?.zones ?? []) if (!seen.has(zone.cfZoneId)) seen.set(zone.cfZoneId, zone);
    return [...seen.values()];
  }, [zones.data]);
  const grouped = useMemo(() => {
    const needle = zoneFilter.trim().toLowerCase();
    const map = new Map<string, typeof distinctZones>();
    for (const zone of distinctZones) {
      if (needle && !zone.name.toLowerCase().includes(needle)) continue;
      const account = zone.accountName ?? zone.cfAccountId;
      map.set(account, [...(map.get(account) ?? []), zone]);
    }
    return [...map];
  }, [distinctZones, zoneFilter]);

  function toggleZones(ids: string[], checked: boolean) {
    dryRun.reset();
    setZoneIds((current) => {
      const next = new Set(current);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  return <>
    <PageHeading title={t('blueprints')} description={t('blueprintsDescription')}
      actions={canCreate && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('createBlueprint')}</Button>} />
    {list.isPending ? <Loading /> : list.isError ? <ErrorNotice error={list.error} retry={() => void list.refetch()} />
      : <div className="grid items-start gap-4 lg:grid-cols-[20rem_1fr]">
        <Panel title={t('blueprintLibrary')}>
          <ul className="grid gap-1 p-2">
            {blueprints.map((blueprint) => <li key={blueprint.id}>
              <button type="button" onClick={() => { dryRun.reset(); select({ id: blueprint.id }); }}
                className={'grid w-full gap-1 rounded-lg px-3 py-2 text-left text-sm ' + (blueprint.id === selected?.id ? 'bg-kumo-info-tint' : 'hover:bg-kumo-tint')}>
                <span className="flex items-center gap-2 font-medium">
                  {blueprint.name}
                  <Badge variant={blueprint.isBuiltin ? 'info' : 'secondary'}>{t(blueprint.isBuiltin ? 'builtin' : 'custom')}</Badge>
                </span>
                <span className="text-xs text-kumo-subtle">{t('itemCount', { count: blueprint.items.length })}</span>
              </button>
            </li>)}
            {!blueprints.length && <li className="p-3 text-sm text-kumo-subtle">{t('blueprintsEmpty')}</li>}
          </ul>
        </Panel>
        {selected && <div className="grid gap-4">
          <Panel title={selected.name} description={selected.description}
            actions={!selected.isBuiltin && canCreate && <Button size="sm" variant="secondary-destructive" icon={TrashIcon}
              onClick={() => { remove.reset(); setDeleting(selected); }}>{t('delete')}</Button>}>
            <DataTable title={selected.name} headers={[t('target'), t('value'), t('apiEndpoint')]}>
              {selected.items.map((item) => <Table.Row key={item.target}>
                <Table.Cell>{t('tweak_' + item.target, { defaultValue: item.title })}</Table.Cell>
                <Table.Cell><code className="text-xs">{formatValue(item.value)}</code></Table.Cell>
                <Table.Cell><code className="text-xs text-kumo-subtle">{item.api ?? '—'}</code></Table.Cell>
              </Table.Row>)}
            </DataTable>
          </Panel>
          <Panel title={t('targetZones')} description={t('targetZonesDescription')}
            actions={<span className="text-sm text-kumo-subtle">{t('selectedCount', { count: zoneIds.size })}</span>}>
            <div className="grid gap-3 p-3 sm:px-4">
              <Input type="search" className="w-full sm:max-w-72" aria-label={t('searchZones')} placeholder={t('searchZones')}
                value={zoneFilter} onChange={(event) => setZoneFilter(event.target.value)} />
              {zones.isPending ? <Loading /> : zones.isError ? <ErrorNotice error={zones.error} /> : <div className="grid max-h-80 gap-3 overflow-auto">
                {grouped.map(([account, accountZones]) => {
                  const ids = accountZones.map((zone) => zone.cfZoneId);
                  const all = ids.every((id) => zoneIds.has(id));
                  return <fieldset key={account} className="grid gap-1.5">
                    <legend className="mb-1"><Checkbox label={account} checked={all} indeterminate={!all && ids.some((id) => zoneIds.has(id))}
                      onCheckedChange={(checked) => toggleZones(ids, Boolean(checked))} /></legend>
                    <div className="grid gap-1.5 pl-6 sm:grid-cols-2 xl:grid-cols-3">
                      {accountZones.map((zone) => <Checkbox key={zone.cfZoneId} label={zone.name} checked={zoneIds.has(zone.cfZoneId)}
                        onCheckedChange={(checked) => toggleZones([zone.cfZoneId], Boolean(checked))} />)}
                    </div>
                  </fieldset>;
                })}
                {!grouped.length && <p className="text-sm text-kumo-subtle">{t('noMatches')}</p>}
              </div>}
              <div className="flex flex-wrap justify-end gap-2">
                <Button disabled={!zoneIds.size} loading={dryRun.isPending} onClick={() => dryRun.mutate()}>{t('dryRunDiff')}</Button>
                {canApply && <Button variant="primary" icon={PlayIcon} disabled={!zoneIds.size || !dryRun.data}
                  onClick={() => { apply.reset(); setConfirmApply(true); }}>{t('runBulkJob')}</Button>}
              </div>
              {canApply && !dryRun.data && zoneIds.size > 0 && <p className="text-right text-xs text-kumo-subtle">{t('dryRunFirst')}</p>}
              <ErrorNotice error={dryRun.error ?? (confirmApply ? null : apply.error)} />
              {dryRun.data && <DryRunTable result={dryRun.data} />}
            </div>
          </Panel>
          {jobId && <JobTracker key={jobId} jobId={jobId} />}
        </div>}
      </div>}
    {creating && <CreateDialog onClose={() => setCreating(false)} onCreated={(blueprint) => { setCreating(false); select({ id: blueprint.id }); }} />}
    {deleting && <Confirm title={t('deleteBlueprint')} description={t('deleteBlueprintPrompt', { name: deleting.name })}
      action={t('delete')} busy={remove.isPending} error={remove.error}
      onClose={() => setDeleting(null)} onConfirm={() => remove.mutate(deleting)} />}
    {confirmApply && selected && <Confirm title={t('runBulkJob')}
      description={t('runBulkJobPrompt', { name: selected.name, count: zoneIds.size, changes: dryRun.data?.summary.changes ?? 0 })}
      action={t('runBulkJob')} busy={apply.isPending} error={apply.error}
      onClose={() => setConfirmApply(false)} onConfirm={() => apply.mutate()} />}
  </>;
}
