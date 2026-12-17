/**
 * R2 bucket settings: public access (r2.dev + custom domains), event notifications and general settings.
 */
import { FORMATS, type R2DomainAddInput, type R2NotificationRuleInput } from '@flarehub/shared';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button, LinkButton } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import {
  ArrowSquareOutIcon, BellRingingIcon, FloppyDiskIcon, GlobeIcon, PencilSimpleIcon, PlusIcon, ToggleLeftIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, EmptyState, Panel, PanelError, RowActions, SkeletonBlock, SkeletonRows } from '../../components/layout';
import { IsoDate, ZonePicker } from '../../components/platform-ui';
import { Truncate, useCanWriteStorage, useJurisdictionLabel, useLocationLabel } from '../../components/storage-ui';
import { Confirm, ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { CopyButton, JsonView, SettingRow } from '../../components/workbench-ui';
import { queryClient, type Zone } from '../../lib/api';
import {
  R2_MIN_TLS, R2_NOTIFICATION_ACTIONS, R2_STORAGE_CLASSES, encodeBucketRef, storageApi, storageKeys, type BucketRef, type R2Bucket,
  type R2CustomDomain, type R2NotificationQueue, type R2StorageClass,
} from '../../lib/api-storage';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';
import { Table } from '@cloudflare/kumo/components/table';
import { DataTable } from '../../components/data-table';

function errorText(error: unknown) {
  return error instanceof Error ? error.message : undefined;
}

function DomainStatus({ value, label }: { value: string | null; label: string }) {
  const { t } = useTranslation();
  if (!value) return null;
  const key = value.toLowerCase();
  const variant = key === 'active' ? 'success'
    : key.startsWith('pending') || key === 'initializing' ? 'warning'
      : key === 'error' || key === 'blocked' || key === 'deactivated' ? 'error' : 'neutral';
  return <span className="flex min-w-0 items-center gap-1.5 text-xs">
    <span className="shrink-0 text-kumo-subtle">{label}</span>
    <Badge appearance="dot" variant={variant}>{t('sto_st_' + key, { defaultValue: value })}</Badge>
  </span>;
}

// =======================================================================================
// Public access
// =======================================================================================

function AddDomainDialog({ accountId, bucket, onClose }: { accountId: string; bucket: BucketRef; onClose: () => void }) {
  const { t } = useTranslation();
  const [zone, setZone] = useState<Zone | null>(null);
  const [domain, setDomain] = useState('');
  const [minTls, setMinTls] = useState('1.2');
  const [enabled, setEnabled] = useState(true);
  const [touched, setTouched] = useState(false);
  const host = domain.trim().toLowerCase();
  const domainError = !host ? t('sto_required')
    : !FORMATS.hostname.test(host) ? t('sto_r2DomainInvalid')
      : zone && host !== zone.name && !host.endsWith('.' + zone.name) ? t('sto_r2DomainNotInZone', { zone: zone.name }) : null;
  const add = useMutation({
    mutationFn: () => storageApi.r2AddDomain(accountId, bucket, { domain: host, zoneId: zone!.cfZoneId, enabled, minTls: minTls as R2DomainAddInput['minTls'] }),
    onSuccess: async () => {
      notify.success(t('sto_r2DomainAdded'), host);
      await queryClient.invalidateQueries({ queryKey: storageKeys.r2(accountId, 'bucket', encodeBucketRef(bucket), 'domains') });
      onClose();
    },
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!domainError && zone) add.mutate();
  }
  return <Modal size="xl" title={t('sto_r2AddDomain')} description={t('sto_r2AddDomainHint')} busy={add.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={submit}>
      <div className="grid gap-4 sm:grid-cols-2">
        <ZonePicker accountId={accountId} value={zone?.cfZoneId} onChange={(next) => {
          setZone(next);
          if (!domain || (zone && domain.endsWith('.' + zone.name))) setDomain(next ? `${bucket.name}.${next.name}` : '');
        }} />
        <Input label={t('sto_r2Domain')} value={domain} spellCheck={false} autoComplete="off" placeholder={zone ? `files.${zone.name}` : 'files.example.com'}
          error={touched ? domainError ?? undefined : undefined} description={t('sto_r2DomainHint')}
          onChange={(event) => setDomain(event.target.value)} />
        <Select label={t('sto_r2MinTls')} value={minTls} onChange={setMinTls} description={t('sto_r2MinTlsHint')}
          options={R2_MIN_TLS.map((value) => ({ value, label: `TLS ${value}` }))} />
        <div className="flex items-center pt-6"><Switch label={t('sto_r2DomainEnabled')} checked={enabled} onCheckedChange={setEnabled} /></div>
      </div>
      <ErrorNotice error={add.error} />
      <FormActions submit={t('sto_r2AddDomain')} onClose={onClose} busy={add.isPending} />
    </form>
  </Modal>;
}

function EditDomainDialog({ accountId, bucket, domain, onClose }: { accountId: string; bucket: BucketRef; domain: R2CustomDomain; onClose: () => void }) {
  const { t } = useTranslation();
  const [minTls, setMinTls] = useState(domain.minTls ?? '1.0');
  const update = useMutation({
    mutationFn: () => storageApi.r2UpdateDomain(accountId, bucket, domain.domain, { minTls: minTls as R2DomainAddInput['minTls'] }),
    onSuccess: async () => {
      notify.success(t('sto_r2DomainUpdated'), domain.domain);
      await queryClient.invalidateQueries({ queryKey: storageKeys.r2(accountId, 'bucket', encodeBucketRef(bucket), 'domains') });
      onClose();
    },
  });
  return <Modal title={t('sto_r2EditDomain')} description={domain.domain} busy={update.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={(event) => { event.preventDefault(); update.mutate(); }}>
      <Select label={t('sto_r2MinTls')} value={minTls} onChange={setMinTls} description={t('sto_r2MinTlsHint')}
        options={R2_MIN_TLS.map((value) => ({ value, label: `TLS ${value}` }))} />
      <ErrorNotice error={update.error} />
      <FormActions submit={t('save')} onClose={onClose} busy={update.isPending} />
    </form>
  </Modal>;
}

export function R2AccessTab({ accountId, bucket }: { accountId: string; bucket: BucketRef }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const item = encodeBucketRef(bucket);
  const managedKey = storageKeys.r2(accountId, 'bucket', item, 'managed-domain');
  const managed = useQuery({ queryKey: managedKey, queryFn: ({ signal }) => storageApi.r2ManagedDomain(accountId, bucket, signal) });
  const domains = useQuery({
    queryKey: storageKeys.r2(accountId, 'bucket', item, 'domains'),
    queryFn: ({ signal }) => storageApi.r2Domains(accountId, bucket, signal),
  });
  const [confirmManaged, setConfirmManaged] = useState<boolean | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<R2CustomDomain | null>(null);

  const setManaged = useMutation({
    mutationFn: (enabled: boolean) => storageApi.r2SetManagedDomain(accountId, bucket, enabled),
    onSuccess: (result) => {
      queryClient.setQueryData(managedKey, result);
      setConfirmManaged(null);
      notify.success(t(result.enabled ? 'sto_r2PublicOn' : 'sto_r2PublicOff'), bucket.name);
    },
  });
  const toggleDomain = useMutation({
    mutationFn: (domain: R2CustomDomain) => storageApi.r2UpdateDomain(accountId, bucket, domain.domain, { enabled: !domain.enabled }),
    onSuccess: async (_, domain) => {
      notify.success(t(domain.enabled ? 'sto_r2DomainDisabled' : 'sto_r2DomainEnabledToast'), domain.domain);
      await queryClient.invalidateQueries({ queryKey: storageKeys.r2(accountId, 'bucket', item, 'domains') });
    },
    onError: (error) => notify.error(t('sto_r2DomainUpdateFailed'), errorText(error)),
  });
  const remove = (domain: R2CustomDomain) => deleteWithUndo<{ bucketName: string; domains: R2CustomDomain[] }>({
    queryKey: storageKeys.r2(accountId, 'bucket', item, 'domains'),
    hide: (data) => ({ ...data, domains: data.domains.filter((entry) => entry.domain !== domain.domain) }),
    commit: () => storageApi.r2RemoveDomain(accountId, bucket, domain.domain),
    message: t('sto_r2DomainRemovedNamed', { domain: domain.domain }),
  });

  const url = managed.data?.domain ? `https://${managed.data.domain}` : null;
  const list = domains.data?.domains ?? [];

  return <div className="grid gap-4">
    <Panel title={t('sto_r2Dev')} description={t('sto_r2DevHint')}>
      {managed.isError ? <PanelError error={managed.error} retry={() => void managed.refetch()} /> : <>
        <SettingRow label={t('sto_r2DevAccess')} description={t(managed.data?.enabled ? 'sto_r2DevOnHint' : 'sto_r2DevOffHint')}>
          {managed.isPending ? <SkeletonBlock className="h-5 w-9 rounded-full" />
            : <Switch aria-label={t('sto_r2DevAccess')} checked={setManaged.isPending ? Boolean(setManaged.variables) : managed.data.enabled}
              disabled={!canWrite || setManaged.isPending} onCheckedChange={(on) => { setManaged.reset(); setConfirmManaged(on); }} />}
        </SettingRow>
        <div className="flex min-h-14 min-w-0 items-center gap-2 px-4 py-3">
          {managed.isPending ? <SkeletonBlock className="h-5 w-72" />
            : url && managed.data.enabled ? <>
              <span className="shrink-0 text-sm text-kumo-subtle">{t('sto_r2PublicUrl')}</span>
              <code className="min-w-0 truncate text-xs" title={url}>{url}</code>
              <CopyButton text={url} size="sm" />
              <LinkButton href={url} external size="sm" variant="ghost" icon={ArrowSquareOutIcon}>{t('sto_open')}</LinkButton>
            </>
              : <span className="text-sm text-kumo-subtle">{t('sto_r2DevDisabledNote')}</span>}
        </div>
      </>}
    </Panel>

    <Panel title={t('sto_r2CustomDomains')} description={t('sto_r2CustomDomainsHint')}
      actions={canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setAdding(true)}>{t('sto_r2AddDomain')}</Button>}>
      {domains.isPending ? <SkeletonRows rows={3} columns={4} />
        : domains.isError ? <PanelError error={domains.error} retry={() => void domains.refetch()} />
          : <DataTable label={t('sto_r2CustomDomains')} minWidth="44rem" columns={[
            { header: t('sto_r2Domain') }, { header: t('status'), width: '15rem' }, { header: t('sto_r2MinTls'), width: '7rem' },
            { header: t('sto_r2Access'), width: '7.5rem' }, { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
          ]} empty={list.length ? undefined : <EmptyState compact icon={GlobeIcon} title={t('sto_r2NoDomains')} description={t('sto_r2NoDomainsHint')} />}>
            {list.map((domain) => <Table.Row key={domain.domain}>
              <Table.Cell>
                <div className="grid min-w-0">
                  <Truncate text={domain.domain} className="font-medium" />
                  {domain.zoneName && <Truncate text={domain.zoneName} className="text-xs text-kumo-subtle" />}
                </div>
              </Table.Cell>
              <Table.Cell>
                <div className="grid gap-1">
                  <DomainStatus label={t('sto_r2Ownership')} value={domain.ownershipStatus} />
                  <DomainStatus label={t('sto_r2Ssl')} value={domain.sslStatus} />
                </div>
              </Table.Cell>
              <Table.Cell className="text-xs tabular-nums">{domain.minTls ? `TLS ${domain.minTls}` : '—'}</Table.Cell>
              <Table.Cell><Badge appearance="dot" variant={domain.enabled ? 'success' : 'neutral'}>{t(domain.enabled ? 'sto_enabled' : 'sto_disabled')}</Badge></Table.Cell>
              <Table.Cell className="text-right">
                <RowActions actions={[
                  { label: t('sto_open'), icon: ArrowSquareOutIcon, onSelect: () => window.open(`https://${domain.domain}`, '_blank', 'noopener,noreferrer') },
                  canWrite && { label: t('sto_r2EditDomain'), icon: PencilSimpleIcon, onSelect: () => setEditing(domain) },
                  canWrite && { label: t(domain.enabled ? 'sto_disable' : 'sto_enable'), icon: ToggleLeftIcon, disabled: toggleDomain.isPending,
                    onSelect: () => toggleDomain.mutate(domain) },
                  canWrite && { label: t('sto_r2RemoveDomain'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(domain) },
                ]} />
              </Table.Cell>
            </Table.Row>)}
          </DataTable>}
    </Panel>

    {confirmManaged !== null && <Confirm variant={confirmManaged ? 'primary' : 'destructive'}
      title={t(confirmManaged ? 'sto_r2EnablePublicTitle' : 'sto_r2DisablePublicTitle')}
      description={t(confirmManaged ? 'sto_r2EnablePublicPrompt' : 'sto_r2DisablePublicPrompt', { bucket: bucket.name })}
      action={t(confirmManaged ? 'sto_r2AllowAccess' : 'sto_r2DisallowAccess')} busy={setManaged.isPending} error={setManaged.error}
      onClose={() => setConfirmManaged(null)} onConfirm={() => setManaged.mutate(confirmManaged)} />}
    {adding && <AddDomainDialog accountId={accountId} bucket={bucket} onClose={() => setAdding(false)} />}
    {editing && <EditDomainDialog accountId={accountId} bucket={bucket} domain={editing} onClose={() => setEditing(null)} />}
  </div>;
}

// =======================================================================================
// Event notifications
// =======================================================================================

function AddNotificationDialog({ accountId, bucket, queues, onClose }: {
  accountId: string;
  bucket: BucketRef;
  queues: Array<{ id: string; name: string }>;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [queueId, setQueueId] = useState(queues[0]?.id ?? '');
  const [actions, setActions] = useState<string[]>(['PutObject']);
  const [prefix, setPrefix] = useState('');
  const [suffix, setSuffix] = useState('');
  const [description, setDescription] = useState('');
  const [touched, setTouched] = useState(false);
  const add = useMutation({
    mutationFn: () => storageApi.r2AddNotification(accountId, bucket, queueId, {
      actions: actions as R2NotificationRuleInput['actions'], prefix: prefix || undefined, suffix: suffix || undefined, description: description || undefined,
    }),
    onSuccess: async () => {
      notify.success(t('sto_r2NotificationAdded'), queues.find((queue) => queue.id === queueId)?.name);
      await queryClient.invalidateQueries({ queryKey: storageKeys.r2(accountId, 'bucket', encodeBucketRef(bucket), 'notifications') });
      onClose();
    },
  });
  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (queueId && actions.length) add.mutate();
  }
  return <Modal size="xl" title={t('sto_r2AddNotification')} description={t('sto_r2AddNotificationHint')} busy={add.isPending} onClose={onClose}>
    <form className="grid gap-5" onSubmit={submit}>
      <Select label={t('sto_r2Queue')} value={queueId} onChange={setQueueId} description={t('sto_r2QueueHint')}
        options={queues.map((queue) => ({ value: queue.id, label: queue.name }))} />
      <fieldset className="grid gap-2">
        <legend className="mb-1.5 text-sm font-medium">{t('sto_r2EventTypes')}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {R2_NOTIFICATION_ACTIONS.map((action) => <Checkbox key={action} label={t('sto_r2Event_' + action, { defaultValue: action })}
            checked={actions.includes(action)}
            onCheckedChange={(on) => setActions(on ? [...actions, action] : actions.filter((item) => item !== action))} />)}
        </div>
        {touched && !actions.length && <p className="text-sm text-kumo-danger">{t('sto_r2NeedEventType')}</p>}
      </fieldset>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('sto_r2Prefix')} value={prefix} maxLength={1024} spellCheck={false} placeholder="uploads/" description={t('sto_r2NotifyPrefixHint')}
          onChange={(event) => setPrefix(event.target.value)} />
        <Input label={t('sto_r2Suffix')} value={suffix} maxLength={1024} spellCheck={false} placeholder=".jpg" description={t('sto_r2NotifySuffixHint')}
          onChange={(event) => setSuffix(event.target.value)} />
      </div>
      <Input label={t('sto_description')} value={description} maxLength={256} placeholder={t('sto_optional')} onChange={(event) => setDescription(event.target.value)} />
      <ErrorNotice error={add.error} />
      <FormActions submit={t('sto_r2AddNotification')} onClose={onClose} busy={add.isPending} />
    </form>
  </Modal>;
}

export function R2NotificationsTab({ accountId, bucket }: { accountId: string; bucket: BucketRef }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const notifications = useQuery({
    queryKey: storageKeys.r2(accountId, 'bucket', encodeBucketRef(bucket), 'notifications'),
    queryFn: ({ signal }) => storageApi.r2Notifications(accountId, bucket, signal),
  });
  const queues = useQuery({
    queryKey: storageKeys.r2(accountId, 'queues'),
    queryFn: ({ signal }) => storageApi.queues(accountId, signal),
    retry: false,
    staleTime: 60_000,
  });
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<{ queueId: string; queueName: string } | null>(null);
  const notificationsKey = storageKeys.r2(accountId, 'bucket', encodeBucketRef(bucket), 'notifications');
  // A rule without an id can only be removed with every other rule of its queue: that one is confirmed first.
  const remove = useMutation({
    mutationFn: (target: { queueId: string }) => storageApi.r2DeleteNotification(accountId, bucket, target.queueId),
    onSuccess: async () => {
      setDeleting(null);
      notify.success(t('sto_r2NotificationDeleted'));
      await queryClient.invalidateQueries({ queryKey: notificationsKey });
    },
  });
  const removeRule = (queueId: string, queue: string, ruleId: string) => deleteWithUndo<{ queues: R2NotificationQueue[] }>({
    queryKey: notificationsKey,
    hide: (data) => ({ ...data, queues: data.queues.map((entry) => entry.queueId === queueId
      ? { ...entry, rules: entry.rules.filter((rule) => rule.ruleId !== ruleId) } : entry) }),
    commit: () => storageApi.r2DeleteNotification(accountId, bucket, queueId, [ruleId]),
    message: t('sto_r2NotificationDeletedNamed', { queue }),
  });
  const queueName = (id: string, fallback: string | null) => fallback ?? queues.data?.queues.find((queue) => queue.id === id)?.name ?? id;
  const rows = (notifications.data?.queues ?? []).flatMap((queue) => queue.rules.map((rule) => ({ queue, rule })));
  const queueList = queues.data?.queues ?? [];

  return <Panel title={t('sto_r2Notifications')} description={t('sto_r2NotificationsHint')}
    actions={canWrite && <Button size="sm" variant="primary" icon={PlusIcon} disabled={!queueList.length} loading={queues.isPending}
      onClick={() => setAdding(true)}>{t('sto_r2AddNotification')}</Button>}>
    {canWrite && queues.isSuccess && !queueList.length && <div className="px-4 pt-3"><Banner variant="alert" size="sm" description={t('sto_r2NoQueues')}
      action={<Link to="/queues" search={{ account: accountId }} className="font-medium text-kumo-link hover:underline">{t('sto_r2OpenQueues')}</Link>} /></div>}
    {notifications.isPending ? <SkeletonRows rows={3} columns={4} />
      : notifications.isError ? <PanelError error={notifications.error} retry={() => void notifications.refetch()} />
        : <DataTable label={t('sto_r2Notifications')} minWidth="48rem" columns={[
          { header: t('sto_r2Queue'), width: '20%' }, { header: t('sto_r2EventTypes') }, { header: t('sto_r2Prefix'), width: '14%' },
          { header: t('sto_r2Suffix'), width: '10%' }, { header: t('sto_created'), width: '10rem' }, { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
        ]} empty={rows.length ? undefined : <EmptyState compact icon={BellRingingIcon} title={t('sto_r2NoNotifications')} description={t('sto_r2NoNotificationsHint')} />}>
          {rows.map(({ queue, rule }, index) => <Table.Row key={queue.queueId + (rule.ruleId ?? index)}>
            <Table.Cell><Truncate text={queueName(queue.queueId, queue.queueName)} className="font-medium" />
              {rule.description && <Truncate text={rule.description} className="text-xs text-kumo-subtle" />}</Table.Cell>
            <Table.Cell><div className="flex flex-wrap gap-1">{rule.actions.map((action) => <Badge key={action} variant="secondary">{t('sto_r2Event_' + action, { defaultValue: action })}</Badge>)}</div></Table.Cell>
            <Table.Cell>{rule.prefix ? <Truncate mono text={rule.prefix} /> : <span className="text-kumo-subtle">—</span>}</Table.Cell>
            <Table.Cell>{rule.suffix ? <Truncate mono text={rule.suffix} /> : <span className="text-kumo-subtle">—</span>}</Table.Cell>
            <Table.Cell><IsoDate value={rule.createdAt} /></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions actions={[canWrite && { label: t('delete'), icon: TrashIcon, danger: true,
                onSelect: () => {
                  const name = queueName(queue.queueId, queue.queueName);
                  if (rule.ruleId) removeRule(queue.queueId, name, rule.ruleId);
                  else { remove.reset(); setDeleting({ queueId: queue.queueId, queueName: name }); }
                } }]} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    {adding && <AddNotificationDialog accountId={accountId} bucket={bucket} queues={queueList} onClose={() => setAdding(false)} />}
    {deleting && <Confirm title={t('sto_r2DeleteNotification')}
      description={t('sto_r2DeleteQueueRulesPrompt', { queue: deleting.queueName })}
      action={t('delete')} busy={remove.isPending} error={remove.error} onClose={() => setDeleting(null)} onConfirm={() => remove.mutate(deleting)} />}
  </Panel>;
}

// =======================================================================================
// Settings
// =======================================================================================

/** S3-compatible endpoint for the bucket's jurisdiction. */
export function s3Endpoint(accountId: string, jurisdiction: string | null | undefined) {
  const scope = jurisdiction && jurisdiction !== 'default' ? `.${jurisdiction}` : '';
  return `https://${accountId}${scope}.r2.cloudflarestorage.com`;
}

export function R2SettingsTab({ accountId, bucket, info, onDelete }: { accountId: string; bucket: BucketRef; info: R2Bucket | undefined; onDelete: () => void }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const locationLabel = useLocationLabel();
  const jurisdictionLabel = useJurisdictionLabel();
  const [storageClass, setStorageClass] = useState<string | null>(null);
  const current = info?.storageClass ?? 'Standard';
  const chosen = storageClass ?? current;
  const update = useMutation({
    mutationFn: (value: R2StorageClass) => storageApi.r2UpdateStorageClass(accountId, bucket, value),
    onSuccess: async (result) => {
      setStorageClass(null);
      notify.success(t('sto_r2StorageClassSaved'), t('sto_class_' + (result.bucket.storageClass ?? chosen), { defaultValue: chosen }));
      await queryClient.invalidateQueries({ queryKey: storageKeys.r2(accountId, 'bucket', encodeBucketRef(bucket), 'detail') });
      await queryClient.invalidateQueries({ queryKey: storageKeys.r2(accountId, 'buckets') });
    },
    onError: (error) => notify.error(t('sto_r2StorageClassFailed'), errorText(error)),
  });
  const endpoint = s3Endpoint(accountId, bucket.jurisdiction);
  const binding = `[[r2_buckets]]\nbinding = "BUCKET"\nbucket_name = "${bucket.name}"` + (bucket.jurisdiction !== 'default' ? `\njurisdiction = "${bucket.jurisdiction}"` : '');

  return <div className="grid gap-4">
    <Panel title={t('sto_details')}>
      <div className="px-4 py-3">
        {!info ? <SkeletonBlock className="h-28" /> : <DetailList items={[
          [t('name'), <span className="flex min-w-0 items-center gap-1.5"><span className="truncate">{bucket.name}</span><CopyButton text={bucket.name} size="xs" /></span>],
          [t('sto_jurisdiction'), jurisdictionLabel(bucket.jurisdiction)],
          [t('sto_r2Location'), locationLabel(info.location)],
          [t('sto_created'), <IsoDate value={info.creationDate} />],
          [t('sto_r2S3Endpoint'), <span className="flex min-w-0 items-center gap-1.5"><code className="truncate text-xs">{endpoint}</code><CopyButton text={endpoint} size="xs" /></span>],
        ]} />}
      </div>
    </Panel>
    <Panel title={t('sto_settings')}>
      <SettingRow label={t('sto_r2DefaultStorageClass')} description={t('sto_r2DefaultStorageClassHint')}>
        <Select aria-label={t('sto_r2DefaultStorageClass')} className="w-52" value={chosen} disabled={!canWrite || !info || update.isPending}
          onChange={setStorageClass} options={R2_STORAGE_CLASSES.map((value) => ({ value, label: t('sto_class_' + value) }))} />
        {canWrite && <Button icon={FloppyDiskIcon} loading={update.isPending} disabled={chosen === current}
          onClick={() => update.mutate(chosen as R2StorageClass)}>{t('save')}</Button>}
      </SettingRow>
    </Panel>
    <Panel title={t('sto_r2Binding')} description={t('sto_r2BindingHint')} actions={<CopyButton text={binding} size="sm" />}>
      <div className="p-4"><JsonView value={binding} className="whitespace-pre" /></div>
    </Panel>
    {canWrite && <Panel title={t('sto_dangerZone')}>
      <SettingRow label={t('sto_r2DeleteBucket')} description={t('sto_r2DeleteBucketHint')}>
        <Button variant="destructive" icon={TrashIcon} onClick={onDelete}>{t('sto_r2DeleteBucket')}</Button>
      </SettingRow>
    </Panel>}
  </div>;
}
