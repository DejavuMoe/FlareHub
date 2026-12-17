import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowsClockwiseIcon, LockKeyIcon, PaperPlaneTiltIcon, PlusIcon, ProhibitIcon, StopCircleIcon, WrenchIcon,
} from '@phosphor-icons/react';
import { CreateSendingSubdomainSchema, type SendingDnsStatus, type SendingRecordState } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { DataTable } from '../../components/data-table';
import { DetailList, EmptyState, ListItem, RowActions, SkeletonBlock, SplitView } from '../../components/layout';
import { BadgeSlot, CopyIconButton, DotBadge, notifyError, Truncated } from '../../components/network-ui';
import { IsoDate } from '../../components/platform-ui';
import { ErrorNotice, Modal } from '../../components/ui';
import { useDebounced } from '../../components/storage-ui';
import { Panel, SettingRow } from '../../components/workbench-ui';
import { queryClient, type Zone } from '../../lib/api';
import {
  sendingApi, sendingKeys, type EmailSendingOverview, type SendingDns, type SendingDnsIssue, type SendingDnsRecord, type SendingSubdomainView,
} from '../../lib/api-email-sending';
import { useFormCheck } from '../../lib/form-check';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';

const route = getRouteApi('/_app/email-routing');

const statusVariants: Record<SendingDnsStatus, 'success' | 'warning' | 'error' | 'neutral'> = {
  ready: 'success', unlocked: 'warning', misconfigured: 'error', unconfigured: 'neutral',
};
const recordVariants: Record<SendingRecordState, 'success' | 'warning' | 'error'> = { present: 'success', conflict: 'warning', missing: 'error' };

/** Cloudflare's verdict on a subdomain's records. */
export function SendingStatusBadge({ dns }: { dns: SendingDns | null }) {
  const { t } = useTranslation();
  if (!dns?.status) return <DotBadge variant="neutral">{t('es_status_unknown')}</DotBadge>;
  return <DotBadge variant={statusVariants[dns.status]}>{t(`es_status_${dns.status}`)}</DotBadge>;
}

/** Full name for what the user typed: a bare label (`mail`) is taken as a subdomain of the zone. */
export function sendingName(input: string, zone: string) {
  const value = input.trim().toLowerCase().replace(/\.$/, '');
  if (!value) return '';
  return value.includes('.') ? value : `${value}.${zone}`;
}

/** The name is the zone or below it (a wildcard counts by its base). */
export function inZone(name: string, zone: string) {
  const host = name.startsWith('*.') ? name.slice(2) : name;
  return host === zone || host.endsWith(`.${zone}`);
}

type Overview = EmailSendingOverview;

function patchSubdomain(zoneId: string, tag: string, change: (sub: SendingSubdomainView) => SendingSubdomainView) {
  queryClient.setQueryData<Overview>(sendingKeys.overview(zoneId), (data) => data?.available
    ? { ...data, subdomains: data.subdomains.map((sub) => (sub.tag === tag ? change(sub) : sub)) } : data);
}

// =======================================================================================
// Required DNS records
// =======================================================================================

function issueText(t: TFunction, issue: SendingDnsIssue) {
  return t(`es_issue_${issue.code.replace('.', '_')}`, {
    defaultValue: issue.code, name: issue.record?.name ?? '', subdomain: issue.conflictingSubdomain ?? '',
  });
}

export function RecordsTable({ records, label }: { records: SendingDnsRecord[]; label: string }) {
  const { t } = useTranslation();
  const columns = [
    { header: t('net_recordType'), width: '4.5rem' },
    { header: t('net_recordName'), width: '30%' },
    { header: t('net_recordValue') },
    { header: t('priority'), width: '5.5rem', className: 'text-right' },
    { header: t('status'), width: '8rem' },
  ];
  return <DataTable label={label} columns={columns} minWidth="46rem">
    {records.map((record, index) => <Table.Row key={`${record.type}-${record.name}-${index}`}>
      <Table.Cell><span className="fh-mono text-xs font-medium">{record.type}</span></Table.Cell>
      <Table.Cell>
        <span className="flex min-w-0 items-center gap-1">
          <Truncated text={record.name} mono className="min-w-0" />
          <CopyIconButton text={record.name} label={t('es_copyName', { name: record.name })} />
        </span>
      </Table.Cell>
      <Table.Cell>
        <span className="flex min-w-0 items-center gap-1">
          <Truncated text={record.content} mono className="min-w-0" />
          <CopyIconButton text={record.content} label={t('es_copyValue', { type: record.type })} />
        </span>
        {record.state === 'conflict' && record.current.length > 0 && <span className="block truncate text-xs text-kumo-subtle"
          title={record.current.map((item) => item.content).join(', ')}>{t('net_currentValue', { value: record.current.map((item) => item.content).join(', ') })}</span>}
      </Table.Cell>
      <Table.Cell className="tabular text-right">{record.priority ?? '—'}</Table.Cell>
      <Table.Cell><BadgeSlot><DotBadge variant={recordVariants[record.state]}>{t(`es_record_${record.state}`)}</DotBadge></BadgeSlot></Table.Cell>
    </Table.Row>)}
  </DataTable>;
}

function IssueBanners({ issues }: { issues: SendingDnsIssue[] }) {
  const { t } = useTranslation();
  // Missing records already show in the table; the banner carries what the table cannot say.
  const others = issues.filter((issue) => !issue.code.endsWith('.missing'));
  if (!others.length) return null;
  return <div className="grid gap-2 border-t border-kumo-hairline p-4">
    <Banner variant="alert" size="sm" description={<>
      <strong className="block font-medium">{t('es_issuesTitle')}</strong>
      {[...new Set(others.map((issue) => issueText(t, issue)))].join(' · ')}
    </>} />
  </div>;
}

function DnsPanel({ zone, sub, canWrite, checkedAt, refreshing, onRecheck }: {
  zone: Zone;
  sub: SendingSubdomainView;
  canWrite: boolean;
  checkedAt: string | null;
  refreshing: boolean;
  onRecheck: () => void;
}) {
  const { t } = useTranslation();
  const zoneId = zone.cfZoneId;
  const records = sub.dns?.records ?? [];
  const missing = records.filter((record) => record.state === 'missing').length;
  const conflicts = records.filter((record) => record.state === 'conflict').length;
  const add = useMutation({
    mutationFn: () => sendingApi.addMissing(zoneId, sub.tag),
    onSuccess: (result) => {
      patchSubdomain(zoneId, sub.tag, (current) => ({ ...current, dns: result.dns }));
      notify.success(t('es_recordsAdded', { count: result.created, name: sub.name }), result.snapshotId ? t('es_recordsAddedHint') : undefined);
    },
    onError: (error) => notifyError(t('es_recordsAddFailed'), error),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: sendingKeys.overview(zoneId) }),
  });
  const repair = useMutation({
    mutationFn: () => sendingApi.repair(zoneId, sub.tag),
    onSuccess: (result) => {
      patchSubdomain(zoneId, sub.tag, (current) => ({ ...current, dns: result.dns }));
      notify.success(t('es_repaired', { name: sub.name }));
    },
    onError: (error) => notifyError(t('es_repairFailed'), error),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: sendingKeys.overview(zoneId) }),
  });

  return <Panel title={t('es_dnsTitle')}
    description={<>{t('es_dnsDescription')}{checkedAt && <> {t('es_dnsCheckedAt')} <IsoDate value={checkedAt} /></>}</>}
    actions={<>
      <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('net_recheckDns')} title={t('net_recheckDns')}
        loading={refreshing} onClick={onRecheck} />
      {canWrite && missing > 0 && <Button size="sm" variant="primary" icon={PlusIcon} loading={add.isPending} onClick={() => add.mutate()}>
        {t('es_addMissing', { count: missing })}
      </Button>}
      {canWrite && !missing && !conflicts && sub.dns?.status === 'unlocked' && <Button size="sm" icon={LockKeyIcon} loading={repair.isPending} onClick={() => repair.mutate()}>
        {t('es_lockRecords')}
      </Button>}
      {canWrite && sub.dns?.status && sub.dns.status !== 'ready' && (missing > 0 || sub.dns.status !== 'unlocked') && <RowActions label={t('net_dnsMoreActions')} actions={[
        { label: t('es_repairWithCloudflare'), icon: WrenchIcon, disabled: repair.isPending, onSelect: () => repair.mutate() },
      ]} />}
    </>}>
    {!sub.dns ? <div className="p-4"><ErrorNotice error={new Error(sub.dnsError ?? t('es_dnsUnreadable'))} retry={onRecheck} /></div>
      : <>
        <RecordsTable records={records} label={t('es_dnsTitle')} />
        {missing > 0 && <p className="border-t border-kumo-hairline px-4 py-3 text-sm text-kumo-subtle">
          {canWrite ? t('es_missingHint', { count: missing }) : t('es_missingHintReadOnly', { count: missing })}
        </p>}
        {sub.dns.status === 'unlocked' && !missing && <p className="border-t border-kumo-hairline px-4 py-3 text-sm text-kumo-subtle">{t('es_unlockedHint')}</p>}
        <IssueBanners issues={sub.dns.issues} />
      </>}
  </Panel>;
}

// =======================================================================================
// One subdomain
// =======================================================================================

function SubdomainDetail({ zone, sub, canWrite, checkedAt, refreshing, onRecheck, onStop }: {
  zone: Zone;
  sub: SendingSubdomainView;
  canWrite: boolean;
  checkedAt: string | null;
  refreshing: boolean;
  onRecheck: () => void;
  onStop: () => void;
}) {
  const { t } = useTranslation();
  const zoneId = zone.cfZoneId;
  const complaints = useQuery({
    queryKey: sendingKeys.complaints(zoneId, sub.tag),
    queryFn: ({ signal }) => sendingApi.complaints(zoneId, sub.tag, signal),
    retry: 1,
  });
  // Switches flip at once and flip back if Cloudflare refuses.
  const toggle = useMutation({
    mutationFn: (change: { previewEnabled?: boolean; dropSuppressedRecipients?: boolean }) => sendingApi.update(zoneId, sub.tag, change),
    onMutate: (change) => {
      const before = queryClient.getQueryData<Overview>(sendingKeys.overview(zoneId));
      patchSubdomain(zoneId, sub.tag, (current) => ({ ...current, ...change }));
      return { before };
    },
    onError: (error, _change, context) => {
      if (context?.before) queryClient.setQueryData(sendingKeys.overview(zoneId), context.before);
      notifyError(t('es_settingFailed'), error);
    },
    onSuccess: (result) => patchSubdomain(zoneId, sub.tag, (current) => ({ ...current, ...result.subdomain })),
  });

  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{sub.name}</span><SendingStatusBadge dns={sub.dns} /></span>}
      description={t(`es_statusHint_${sub.dns?.status ?? 'unknown'}`)}
      actions={canWrite && <RowActions label={t('es_subdomainActions', { name: sub.name })} actions={[
        { label: t('es_stop'), icon: StopCircleIcon, danger: true, onSelect: onStop },
      ]} />}>
      <div className="px-4 py-3">
        <DetailList items={[
          [t('es_returnPath'), sub.returnPathDomain ? <span className="fh-mono text-xs">{sub.returnPathDomain}</span> : null],
          [t('es_dkimSelector'), sub.dkimSelector ? <span className="fh-mono text-xs">{sub.dkimSelector}</span> : null],
          [t('es_complaints'), complaints.isPending ? <span className="fh-skeleton inline-block h-4 w-8 align-middle" />
            : complaints.isError ? <span className="text-kumo-subtle">{t('es_complaintsUnavailable')}</span>
              : <span className="tabular">{t('es_complaintsValue', { count: complaints.data.complaints })}</span>],
          [t('created'), <IsoDate value={sub.createdOn} />],
        ]} />
      </div>
      <div className="border-t border-kumo-hairline">
        <SettingRow label={t('es_previewEnabled')} description={t('es_previewEnabledHint')}>
          <Switch aria-label={t('es_previewEnabled')} checked={sub.previewEnabled} disabled={!canWrite || toggle.isPending}
            onCheckedChange={(value) => toggle.mutate({ previewEnabled: value })} />
        </SettingRow>
        <SettingRow label={t('es_dropSuppressed')} description={t('es_dropSuppressedHint')}>
          <Switch aria-label={t('es_dropSuppressed')} checked={sub.dropSuppressedRecipients} disabled={!canWrite || toggle.isPending}
            onCheckedChange={(value) => toggle.mutate({ dropSuppressedRecipients: value })} />
        </SettingRow>
      </div>
    </Panel>
    <DnsPanel zone={zone} sub={sub} canWrite={canWrite} checkedAt={checkedAt} refreshing={refreshing} onRecheck={onRecheck} />
  </>;
}

// =======================================================================================
// Add a subdomain
// =======================================================================================

function AddSubdomainDialog({ zone, existing, onClose, onCreated }: {
  zone: Zone;
  existing: string[];
  onClose: () => void;
  onCreated: (tag: string) => void;
}) {
  const { t } = useTranslation();
  const zoneId = zone.cfZoneId;
  const [input, setInput] = useState('');
  const name = sendingName(input, zone.name);
  const values = { name };
  const create = useMutation({
    mutationFn: (value: string) => sendingApi.create(zoneId, value),
    onSuccess: async ({ subdomain }) => {
      notify.success(t('es_created', { name: subdomain.name }), t('es_createdHint'));
      await queryClient.invalidateQueries({ queryKey: sendingKeys.overview(zoneId) });
      onCreated(subdomain.tag);
    },
  });
  const check = useFormCheck(CreateSendingSubdomainSchema, values, create.error);
  const valid = CreateSendingSubdomainSchema.safeParse(values).success;
  const debounced = useDebounced(valid ? name : '', 400);
  const duplicate = existing.includes(name);
  const outside = valid && !inZone(name, zone.name);
  const preview = useQuery({
    queryKey: sendingKeys.preview(zoneId, debounced),
    queryFn: ({ signal }) => sendingApi.preview(zoneId, debounced, signal),
    enabled: Boolean(debounced) && !duplicate && inZone(debounced, zone.name),
    retry: false,
    staleTime: 30_000,
  });
  const shown = preview.data && debounced === name ? preview.data : null;
  const blocking = shown?.issues.filter((issue) => !issue.code.endsWith('.missing')) ?? [];

  return <Modal title={t('es_addTitle')} description={t('es_addDescription', { zone: zone.name })} busy={create.isPending} dirty={Boolean(input.trim())} size="xl" onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((body) => create.mutate(body.name))}>
      <Input label={t('es_name')} value={input} autoFocus autoComplete="off" spellCheck={false} placeholder={`mail.${zone.name}`}
        description={name && name !== input.trim().toLowerCase() ? t('es_nameExpanded', { name }) : t('es_nameHint', { zone: zone.name })}
        onChange={(event) => setInput(event.target.value)} {...check.field('name')}
        {...(duplicate ? { error: t('es_nameTaken', { name }) } : outside ? { error: t('fv_notInZone') } : {})} />
      {debounced && !duplicate && !outside && <div className="grid gap-2">
        <span className="text-sm font-medium">{t('es_previewTitle')}</span>
        {preview.isError ? <ErrorNotice error={preview.error} />
          : !shown ? <SkeletonBlock className="h-40 rounded-lg" />
            : <>
              <p className="text-sm text-kumo-subtle">{t('es_previewHint')}</p>
              <div className="overflow-hidden rounded-lg ring ring-kumo-hairline"><RecordsTable records={shown.records} label={t('es_previewTitle')} /></div>
              {blocking.length > 0 && <Banner variant="alert" size="sm" description={<>
                <strong className="block font-medium">{t('es_previewConflicts')}</strong>
                {[...new Set(blocking.map((issue) => issueText(t, issue)))].join(' · ')}
              </>} />}
            </>}
      </div>}
      <ErrorNotice error={create.error} fields={check.shownAt} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose} disabled={create.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant="primary" icon={PaperPlaneTiltIcon} loading={create.isPending} disabled={duplicate || outside}>{t('es_add')}</Button>
      </div>
    </form>
  </Modal>;
}

// =======================================================================================
// Tab
// =======================================================================================

export function useSendingOverview(zoneId: string) {
  return useQuery({ queryKey: sendingKeys.overview(zoneId), queryFn: ({ signal }) => sendingApi.overview(zoneId, false, signal) });
}

/** Sending subdomains of the zone: each with the records it needs, compared with the zone's DNS. */
export function EmailSendingTab({ zone, canWrite }: { zone: Zone; canWrite: boolean }) {
  const { t } = useTranslation();
  const zoneId = zone.cfZoneId;
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const overview = useSendingOverview(zoneId);
  const [adding, setAdding] = useState(false);
  const recheck = useMutation({
    mutationFn: () => sendingApi.overview(zoneId, true),
    onSuccess: (data) => queryClient.setQueryData(sendingKeys.overview(zoneId), data),
    onError: (error) => notifyError(t('es_recheckFailed'), error),
  });
  const data = overview.data;
  const subdomains = data?.available ? data.subdomains : [];
  const selected = subdomains.find((sub) => sub.tag === search.item) ?? subdomains[0];
  const select = (tag: string | undefined) => void navigate({ search: (prev) => ({ ...prev, item: tag }), replace: true });

  const stop = (sub: SendingSubdomainView) => {
    select(subdomains.find((candidate) => candidate.tag !== sub.tag)?.tag);
    deleteWithUndo<Overview>({
      queryKey: sendingKeys.overview(zoneId),
      hide: (current) => (current.available ? { ...current, subdomains: current.subdomains.filter((item) => item.tag !== sub.tag) } : current),
      message: t('es_stopped', { name: sub.name }),
      commit: () => sendingApi.remove(zoneId, sub.tag),
    });
  };

  if (overview.isPending) {
    return <SplitView list={<SkeletonBlock className="h-48 rounded-xl" />}><SkeletonBlock className="h-56 rounded-xl" /><SkeletonBlock className="h-64 rounded-xl" /></SplitView>;
  }
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  if (!data!.available) {
    return <div className="panel"><EmptyState icon={ProhibitIcon} title={t('es_unavailable')} description={<>{t('es_unavailableHint')}<span className="mt-1 block text-xs">{data!.message}</span></>} /></div>;
  }

  const addButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setAdding(true)}>{t('es_add')}</Button>;
  return <>
    {!subdomains.length
      ? <div className="panel"><EmptyState primary icon={PaperPlaneTiltIcon} title={t('es_none', { zone: zone.name })} description={t('es_noneHint')} action={addButton} /></div>
      : <SplitView list={<div className="panel overflow-clip">
        <div className="fh-list max-h-[calc(100dvh-16rem)] overflow-y-auto">
          {subdomains.map((sub) => <ListItem key={sub.tag} selected={sub.tag === selected?.tag} onSelect={() => select(sub.tag)}
            title={sub.name} meta={<span className="truncate">{t(`es_listMeta_${sub.dns?.status ?? 'unknown'}`, {
              count: sub.dns?.records.filter((record) => record.state !== 'present').length ?? 0,
            })}</span>}
            trailing={<SendingStatusBadge dns={sub.dns} />} />)}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle">
          <span className="tabular-nums">{t('es_count', { count: subdomains.length })}</span>
          {canWrite && <Button size="xs" variant="ghost" icon={PlusIcon} onClick={() => setAdding(true)}>{t('es_add')}</Button>}
        </div>
      </div>}>
        {selected && <SubdomainDetail key={selected.tag} zone={zone} sub={selected} canWrite={canWrite} checkedAt={data!.dnsCheckedAt}
          refreshing={recheck.isPending} onRecheck={() => recheck.mutate()} onStop={() => stop(selected)} />}
      </SplitView>}
    {adding && canWrite && <AddSubdomainDialog zone={zone} existing={subdomains.map((sub) => sub.name)} onClose={() => setAdding(false)}
      onCreated={(tag) => { setAdding(false); select(tag); }} />}
  </>;
}
