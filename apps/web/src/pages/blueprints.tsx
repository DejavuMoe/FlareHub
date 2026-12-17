import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Textarea } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowRightIcon, CopySimpleIcon, DownloadSimpleIcon, EyeIcon, PencilSimpleIcon, PlayIcon, PlusIcon, StackIcon, TrashIcon,
  UploadSimpleIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useMemo, useRef, useState } from 'react';
import { isLive } from '../lib/live-state';
import { useTranslation } from 'react-i18next';
import {
  EmptyState, ListItem, PageHeader, Panel, RowActions, SearchField, SkeletonBlock, SkeletonRows, SplitView,
} from '../components/layout';
import { Confirm, DateValue, ErrorNotice, Modal } from '../components/ui';
import { AvailabilityBadge, JobStatusBadge, PlanBadge, downloadText } from '../components/workbench-ui';
import {
  blueprintsApi, zonesQuery,
  type Blueprint, type BlueprintDryRun, type BlueprintInput, type BlueprintValue, type ZoneDryRun,
} from '../lib/api';
import { hotkey } from '../lib/hotkeys';
import { useSearchText } from '../lib/search-state';
import { deleteWithUndo } from '../lib/undo';
import { usePrincipal } from './auth';
import { entryLabel, resolveEntry, valueSummary, type CatalogEntry } from './blueprint/catalog';
import { BlueprintEditor, PlanTag, blueprintsKey, useCatalog } from './blueprint/editor';
import { DataTable, tableColumns } from '../components/data-table';
import { can } from '../lib/permissions';
import { ReadOnlyHint } from '../components/access';

const route = getRouteApi('/_app/blueprints');

type EditorState = { blueprint?: Blueprint; initial?: BlueprintInput };

function useLabels(catalog: CatalogEntry[]) {
  const { t, i18n } = useTranslation();
  const exists = (key: string) => i18n.exists(key);
  return {
    label: (target: string) => entryLabel(resolveEntry(target, catalog), target, t),
    value: (target: string, value: unknown) => valueSummary(resolveEntry(target, catalog), value, t, exists),
  };
}

/** Parses an exported blueprint file (`{ name, description, items }`, optionally wrapped in `{ blueprint }`). */
function parseBlueprintFile(text: string): BlueprintInput | null {
  try {
    const raw = JSON.parse(text) as { blueprint?: unknown } & Record<string, unknown>;
    const data = (raw.blueprint && typeof raw.blueprint === 'object' ? raw.blueprint : raw) as Record<string, unknown>;
    if (typeof data.name !== 'string' || !Array.isArray(data.items)) return null;
    const items = data.items.flatMap((item) => {
      const entry = item as { target?: unknown; value?: unknown };
      return typeof entry.target === 'string' && entry.value !== undefined
        ? [{ target: entry.target, value: entry.value as BlueprintValue }] : [];
    });
    return items.length ? { name: data.name, description: typeof data.description === 'string' ? data.description : '', items } : null;
  } catch {
    return null;
  }
}

function ImportDialog({ onClose, onReview }: { onClose: () => void; onReview: (input: BlueprintInput) => void }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const [invalid, setInvalid] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  return <Modal size="xl" title={t('bp_importTitle')} description={t('bp_importHint')} onClose={onClose}>
    <form className="grid gap-4" onSubmit={(event) => {
      event.preventDefault();
      const parsed = parseBlueprintFile(text);
      if (parsed) onReview(parsed);
      else setInvalid(true);
    }}>
      <Textarea aria-label={t('bp_importTitle')} rows={12} className="font-mono text-xs" spellCheck={false} value={text}
        placeholder={'{\n  "name": "HTTPS everywhere",\n  "items": [{ "target": "setting:always_use_https", "value": "on" }]\n}'}
        onChange={(event) => { setText(event.target.value); setInvalid(false); }} />
      {invalid && <p className="text-sm text-kumo-danger">{t('bp_importInvalid')}</p>}
      <input ref={file} type="file" accept="application/json,.json" className="sr-only" tabIndex={-1} aria-hidden
        onChange={async (event) => {
          const picked = event.target.files?.[0];
          if (picked) { setText(await picked.text()); setInvalid(false); }
          event.target.value = '';
        }} />
      <div className="flex flex-wrap justify-between gap-2">
        <Button type="button" icon={UploadSimpleIcon} onClick={() => file.current?.click()}>{t('bp_importFile')}</Button>
        <div className="flex gap-2">
          <Button type="button" onClick={onClose}>{t('cancel')}</Button>
          <Button type="submit" variant="primary" icon={ArrowRightIcon} disabled={!text.trim()}>{t('bp_importContinue')}</Button>
        </div>
      </div>
    </form>
  </Modal>;
}

function DryRunResults({ result, labels }: { result: BlueprintDryRun; labels: ReturnType<typeof useLabels> }) {
  const { t } = useTranslation();
  return <div className="grid gap-3">
    <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm tabular-nums">
      <span>{t('zones')}: <strong>{result.summary.zones}</strong></span>
      <span>{t('accounts')}: <strong>{result.summary.accounts}</strong></span>
      <span className="text-kumo-info">{t('pendingChanges')}: <strong>{result.summary.changes}</strong></span>
      <span className="text-kumo-danger">{t('errors')}: <strong>{result.summary.errors}</strong></span>
    </div>
    {result.zones.map((zone) => 'error' in zone
      ? <Banner key={zone.cfZoneId} variant="error" size="sm" title={zone.cfZoneId} description={zone.error} />
      : <ZoneDiff key={zone.cfZoneId} zone={zone} labels={labels} />)}
  </div>;
}

function ZoneDiff({ zone, labels }: { zone: ZoneDryRun; labels: ReturnType<typeof useLabels> }) {
  const { t } = useTranslation();
  return <div className="overflow-hidden rounded-lg border border-kumo-line">
    <div className="flex flex-wrap items-center gap-2 border-b border-kumo-line bg-kumo-elevated px-3 py-2 text-sm">
      <strong>{zone.zoneName}</strong><PlanBadge id={zone.plan} />
      <span className="ml-auto text-xs text-kumo-subtle tabular-nums">{t('changeCount', { count: zone.changes })}</span>
    </div>
    <table className="diff-table w-full table-fixed text-sm">
      <colgroup><col /><col className="w-[22%]" /><col className="w-8" /><col className="w-[22%]" /><col className="w-32" /></colgroup>
      <thead><tr><th>{t('bp_colSetting')}</th><th>{t('before')}</th><th /><th>{t('after')}</th><th>{t('status')}</th></tr></thead>
      <tbody>
        {zone.items.map((item) => <tr key={item.target}
          className={item.action === 'change' ? 'diff-modified' : item.action === 'error' ? 'diff-removed' : 'diff-unchanged'}>
          <td>
            <div className="truncate" title={labels.label(item.target)}>{labels.label(item.target)}</div>
            {item.availability !== 'available' && <AvailabilityBadge value={item.availability} />}
          </td>
          <td><span className="block truncate" title={labels.value(item.target, item.before)}>{labels.value(item.target, item.before)}</span></td>
          <td><ArrowRightIcon aria-hidden /></td>
          <td><span className="block truncate" title={labels.value(item.target, item.after)}>{labels.value(item.target, item.after)}</span></td>
          <td>
            <JobStatusBadge value={item.action} />
            {item.reason && <div className="mt-1 line-clamp-2 text-xs text-kumo-subtle" title={item.reason}>{item.reason}</div>}
          </td>
        </tr>)}
      </tbody>
    </table>
  </div>;
}

function JobTracker({ jobId, labels }: { jobId: string; labels: ReturnType<typeof useLabels> }) {
  const { t } = useTranslation();
  const job = useQuery({
    queryKey: ['bulk-jobs', jobId],
    queryFn: ({ signal }) => blueprintsApi.job(jobId, signal),
    refetchInterval: (query) => (!isLive() && ['queued', 'running'].includes(query.state.data?.job.status ?? 'queued') ? 1500 : false),
  });
  if (job.isPending) return <Panel title={t('bulkJob')}><SkeletonRows rows={4} columns={5} /></Panel>;
  if (job.isError) return <ErrorNotice error={job.error} retry={() => void job.refetch()} />;
  const { job: info, items } = job.data;
  const done = info.okItems + info.failedItems + info.skippedItems;
  const byZone = new Map<string, typeof items>();
  for (const item of items) byZone.set(item.zoneName, [...(byZone.get(item.zoneName) ?? []), item]);

  return <Panel title={t('bulkJob')} description={<code className="text-xs">{info.id}</code>} actions={<JobStatusBadge value={info.status} />}>
    <div className="grid gap-2 p-4">
      <div className="h-2 overflow-hidden rounded-full bg-kumo-line" role="progressbar" aria-valuemin={0}
        aria-valuemax={info.totalItems} aria-valuenow={done} aria-label={t('progress')}>
        <div className="h-full bg-kumo-brand transition-[width]" style={{ width: (info.totalItems ? (done / info.totalItems) * 100 : 0) + '%' }} />
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm tabular-nums">
        <span>{done} / {info.totalItems}</span>
        <span className="text-kumo-success">{t('st_ok')}: {info.okItems}</span>
        <span className="text-kumo-warning">{t('st_skipped')}: {info.skippedItems}</span>
        <span className="text-kumo-danger">{t('st_failed')}: {info.failedItems}</span>
      </div>
    </div>
    <DataTable label={t('bulkJob')} layout="auto" columns={tableColumns([t('zone'), t('bp_colSetting'), t('after'), t('status'), t('updatedAt')])}>
      {[...byZone].flatMap(([zoneName, zoneItems]) => zoneItems.map((item, index) => <Table.Row key={item.id}>
        <Table.Cell className="font-medium">{index === 0 ? zoneName : ''}</Table.Cell>
        <Table.Cell><span className="block max-w-64 truncate">{labels.label(item.target)}</span></Table.Cell>
        <Table.Cell><span className="block max-w-48 truncate">{labels.value(item.target, item.after)}</span></Table.Cell>
        <Table.Cell>
          <JobStatusBadge value={item.status} />
          {item.error && <div className="mt-1 line-clamp-2 max-w-72 text-xs text-kumo-danger" title={item.error}>{item.error}</div>}
        </Table.Cell>
        <Table.Cell><DateValue value={item.updatedAt} /></Table.Cell>
      </Table.Row>))}
    </DataTable>
  </Panel>;
}

function Rollout({ blueprint, canApply, labels, onJob }: {
  blueprint: Blueprint;
  canApply: boolean;
  labels: ReturnType<typeof useLabels>;
  onJob: (jobId: string) => void;
}) {
  const { t } = useTranslation();
  const zones = useQuery(zonesQuery);
  const [zoneIds, setZoneIds] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState(false);
  const dryRun = useMutation({ mutationFn: () => blueprintsApi.dryRun(blueprint.id, [...zoneIds]) });
  const apply = useMutation({
    mutationFn: () => blueprintsApi.apply(blueprint.id, [...zoneIds]),
    onSuccess: ({ jobId }) => { setConfirm(false); onJob(jobId); },
  });

  const grouped = useMemo(() => {
    const seen = new Set<string>();
    const needle = filter.trim().toLowerCase();
    const map = new Map<string, Array<{ id: string; name: string }>>();
    for (const zone of zones.data?.zones ?? []) {
      if (seen.has(zone.cfZoneId)) continue;
      seen.add(zone.cfZoneId);
      if (needle && !zone.name.toLowerCase().includes(needle)) continue;
      const account = zone.accountName ?? zone.cfAccountId;
      map.set(account, [...(map.get(account) ?? []), { id: zone.cfZoneId, name: zone.name }]);
    }
    return [...map];
  }, [zones.data, filter]);

  function toggle(ids: string[], checked: boolean) {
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

  return <Panel title={t('bp_rollout')} description={t('bp_rolloutHint')}
    actions={<span className="text-sm text-kumo-subtle tabular-nums">{t('bp_zonesSelected', { count: zoneIds.size })}</span>}>
    <div className="grid gap-4 p-4">
      <SearchField value={filter} onChange={setFilter} placeholder={t('bp_filterZones')} className="w-full sm:w-72" />
      {zones.isPending ? <SkeletonBlock className="h-40" /> : zones.isError ? <ErrorNotice error={zones.error} /> : <div className="-mx-1.5 grid max-h-72 gap-4 overflow-y-auto px-1.5 py-1">
        {/* The inset keeps checkbox borders and focus rings inside the scroll container instead of clipped by it. */}
        {grouped.map(([account, accountZones]) => {
          const ids = accountZones.map((zone) => zone.id);
          const all = ids.every((id) => zoneIds.has(id));
          return <fieldset key={account} className="grid gap-2">
            <legend className="mb-1.5"><Checkbox label={<span className="font-medium">{account}</span>} checked={all}
              indeterminate={!all && ids.some((id) => zoneIds.has(id))} onCheckedChange={(checked) => toggle(ids, Boolean(checked))} /></legend>
            <div className="grid gap-x-4 gap-y-2 pl-6 sm:grid-cols-2 xl:grid-cols-3">
              {accountZones.map((zone) => <Checkbox key={zone.id} label={<span className="truncate">{zone.name}</span>}
                checked={zoneIds.has(zone.id)} onCheckedChange={(checked) => toggle([zone.id], Boolean(checked))} />)}
            </div>
          </fieldset>;
        })}
        {!grouped.length && <p className="text-sm text-kumo-subtle">{t('bp_noZones')}</p>}
      </div>}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-kumo-hairline pt-4">
        {canApply && !dryRun.data && zoneIds.size > 0 && <span className="mr-auto text-xs text-kumo-subtle">{t('bp_previewFirst')}</span>}
        <Button icon={EyeIcon} disabled={!zoneIds.size} loading={dryRun.isPending}
          data-tip={zoneIds.size ? undefined : t('bp_selectZonesFirst')} onClick={() => dryRun.mutate()}>{t('bp_preview')}</Button>
        {canApply && <Button variant="primary" icon={PlayIcon} disabled={!zoneIds.size || !dryRun.data}
          data-tip={!zoneIds.size ? t('bp_selectZonesFirst') : !dryRun.data ? t('bp_previewFirst') : undefined}
          onClick={() => { apply.reset(); setConfirm(true); }}>{t('bp_run')}</Button>}
      </div>
      <ErrorNotice error={dryRun.error} />
      {dryRun.data && <DryRunResults result={dryRun.data} labels={labels} />}
    </div>
    {confirm && <Confirm title={t('bp_run')}
      description={t('bp_runPrompt', { name: blueprint.name, count: zoneIds.size, changes: dryRun.data?.summary.changes ?? 0 })}
      action={t('bp_run')} variant="primary" busy={apply.isPending} error={apply.error}
      onClose={() => setConfirm(false)} onConfirm={() => apply.mutate()} />}
  </Panel>;
}

function BlueprintDetail({ blueprint, canModify, canCreate, labels, onEdit, onDuplicate, onDelete }: {
  blueprint: Blueprint;
  canModify: boolean;
  canCreate: boolean;
  labels: ReturnType<typeof useLabels>;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const { catalog } = useCatalog();
  const exportJson = () => {
    const slug = blueprint.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'blueprint';
    downloadText(`${slug}.blueprint.json`, JSON.stringify({
      name: blueprint.name, description: blueprint.description,
      items: blueprint.items.map(({ target, value }) => ({ target, value })),
    }, null, 2), 'application/json');
  };
  return <Panel title={blueprint.name} description={blueprint.description || undefined}
    actions={<>
      {canModify && <Button size="sm" icon={PencilSimpleIcon} onClick={onEdit}>{t('bp_edit')}</Button>}
      <RowActions actions={[
        canCreate && { label: t('bp_duplicate'), icon: CopySimpleIcon, onSelect: onDuplicate },
        { label: t('bp_export'), icon: DownloadSimpleIcon, onSelect: exportJson },
        canModify && { label: t('bp_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
      ]} />
    </>}>
    <table className="data-table w-full table-fixed">
      <colgroup><col /><col className="w-[34%]" /><col className="w-32" /></colgroup>
      <thead><tr><th>{t('bp_colSetting')}</th><th>{t('bp_colValue')}</th><th>{t('bp_colPlan')}</th></tr></thead>
      <tbody>
        {blueprint.items.map((item) => {
          const entry = resolveEntry(item.target, catalog);
          const value = labels.value(item.target, item.value);
          return <tr key={item.target}>
            <td>
              <span className="block truncate text-kumo-default" title={labels.label(item.target)}>{labels.label(item.target)}</span>
              <code className="block truncate font-mono text-[0.6875rem] text-kumo-subtle">{entry?.id ?? item.target}</code>
            </td>
            <td><span className="block truncate" title={value}>{value}</span></td>
            <td><PlanTag entry={entry} /></td>
          </tr>;
        })}
      </tbody>
    </table>
    {!canModify && canCreate && <p className="border-t border-kumo-hairline px-4 py-2.5 text-xs text-kumo-subtle">{t('bp_readOnly')}</p>}
  </Panel>;
}

export function BlueprintsPage() {
  const { t } = useTranslation();
  const user = usePrincipal();
  const canCreate = can(user, 'tweaks:write');
  const canApply = can(user, 'bulk:execute');
  const isAdmin = can(user, 'system:admin');
  const navigate = useNavigate();
  const { id: selectedId, job: jobId } = route.useSearch();
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [importing, setImporting] = useState(false);
  const [filter, setFilter] = useSearchText();
  const list = useQuery({ queryKey: blueprintsKey, queryFn: ({ signal }) => blueprintsApi.list(signal) });
  const { catalog } = useCatalog();
  const labels = useLabels(catalog);
  const blueprints = list.data?.blueprints ?? [];
  const selected = blueprints.find((item) => item.id === selectedId) ?? blueprints[0];
  // Picking a blueprint keeps the list filter.
  const select = (search: { id?: string; job?: string }) => void navigate({ to: '/blueprints', search: (previous) => ({ q: previous.q, ...search }), replace: true });
  const needle = filter.trim().toLowerCase();
  const visible = needle ? blueprints.filter((item) => item.name.toLowerCase().includes(needle)) : blueprints;

  const remove = (blueprint: Blueprint) => {
    select({});
    deleteWithUndo<{ blueprints: Blueprint[] }>({
      queryKey: blueprintsKey,
      hide: (data) => ({ ...data, blueprints: data.blueprints.filter((item) => item.id !== blueprint.id) }),
      commit: () => blueprintsApi.remove(blueprint.id),
      message: t('ux_deleted', { name: blueprint.name }),
      onUndo: () => select({ id: blueprint.id }),
    });
  };

  const createActions = canCreate && <>
    <Button icon={UploadSimpleIcon} {...hotkey('i')} onClick={() => setImporting(true)}>{t('bp_import')}</Button>
    <Button variant="primary" icon={PlusIcon} {...hotkey('c')} onClick={() => setEditor({})}>{t('bp_new')}</Button>
  </>;

  return <>
    <PageHeader title={t('nav_blueprints')} description={t('bp_description')} primaryAction={createActions}
      meta={<ReadOnlyHint needs={['tweaks:write', 'bulk:execute']} />} />
    {list.isPending ? <SplitView list={<SkeletonBlock className="h-64" />}><SkeletonBlock className="h-80" /></SplitView>
      : list.isError ? <ErrorNotice error={list.error} retry={() => void list.refetch()} />
        : !blueprints.length ? <div className="panel">
          <EmptyState primary icon={StackIcon} title={t('bp_emptyTitle')} description={t('bp_emptyBody')} action={createActions} />
        </div>
          : <SplitView list={<div className="panel overflow-clip">
            <div className="border-b border-kumo-hairline p-2.5">
              <SearchField className="w-full" value={filter} onChange={setFilter} placeholder={t('bp_search')} />
            </div>
            <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto p-1.5">
              {visible.map((blueprint) => <ListItem key={blueprint.id} selected={blueprint.id === selected?.id}
                onSelect={() => select({ id: blueprint.id })} title={blueprint.name}
                meta={<>{t('bp_settingsCount', { count: blueprint.items.length })} · <DateValue value={blueprint.updatedAt} /></>} />)}
              {!visible.length && <p className="p-3 text-sm text-kumo-subtle">{t('noMatches')}</p>}
            </div>
          </div>}>
            {selected && <>
              <BlueprintDetail blueprint={selected} labels={labels} canCreate={canCreate}
                canModify={canCreate && (selected.createdBy === user.userId || isAdmin)}
                onEdit={() => setEditor({ blueprint: selected })}
                onDuplicate={() => setEditor({ initial: {
                  name: t('bp_copySuffix', { name: selected.name }).slice(0, 100),
                  description: selected.description,
                  items: selected.items.map(({ target, value }) => ({ target, value })),
                } })}
                onDelete={() => remove(selected)} />
              <Rollout key={selected.id} blueprint={selected} canApply={canApply} labels={labels}
                onJob={(id) => select({ id: selected.id, job: id })} />
              {jobId && <JobTracker key={jobId} jobId={jobId} labels={labels} />}
            </>}
          </SplitView>}
    {editor && <BlueprintEditor blueprint={editor.blueprint} initial={editor.initial} onClose={() => setEditor(null)}
      onSaved={(blueprint) => { setEditor(null); select({ id: blueprint.id }); }} />}
    {importing && <ImportDialog onClose={() => setImporting(false)}
      onReview={(initial) => { setImporting(false); setEditor({ initial }); }} />}
  </>;
}
