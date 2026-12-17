import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import {
  ArrowCounterClockwiseIcon, BroomIcon, CaretDownIcon, CheckIcon, DownloadSimpleIcon, EyeIcon, PaperPlaneTiltIcon, PauseIcon, PencilSimpleIcon,
  PlayIcon, PlusIcon, TrashIcon, TrayIcon, WarningIcon,
} from '@phosphor-icons/react';
import {
  CreateQueueSchema, PushQueueMessageSchema, QUEUE_DEFAULTS, QUEUE_JURISDICTIONS, QUEUE_LIMITS, QueueConsumerSchema, UpdateQueueSettingsSchema,
  type CreateQueueInput, type PushQueueMessageInput, type QueueConsumerInput, type QueueConsumerType, type QueueJurisdiction, type QueueMessageType,
  type UpdateQueueSettingsInput,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, Link } from '@tanstack/react-router';
import type { TFunction } from 'i18next';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DetailList, EmptyState, ListItem, RowActions, SkeletonBlock, SplitView, Stat, TypedConfirm } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, formatBytes, Panel, Segmented } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import { computeApi, computeKeys } from '../lib/api-compute';
import { queueKeys, queuesApi, type Queue, type QueueConsumer, type QueueMessage, type QueueMetrics } from '../lib/api-queues';
import { encodeBucketRef, storageKeys } from '../lib/api-storage';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { deferWithUndo, deleteWithUndo, notifyWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/queues');
const WRITE = 'platform:write' as const;
type QueueList = { queues: Queue[] };

/** The queue list, and the copy of it R2 event notifications pick from. */
const refresh = (accountId: string) => Promise.all([
  queryClient.invalidateQueries({ queryKey: queueKeys.list(accountId) }),
  queryClient.invalidateQueries({ queryKey: storageKeys.r2(accountId, 'queues') }),
]);

/** Replaces one queue in the cached list. */
const patchQueue = (accountId: string, queueId: string, change: (queue: Queue) => Queue) =>
  queryClient.setQueryData<QueueList>(queueKeys.list(accountId), (data) => data && { queues: data.queues.map((queue) => (queue.id === queueId ? change(queue) : queue)) });

const errorText = (error: unknown) => (error instanceof Error ? error.message : undefined);
const toNumber = (text: string) => (text.trim() === '' ? undefined : Number(text));

/** "4 days", "30 seconds": the largest unit that divides the value. */
function duration(t: TFunction, seconds: number) {
  if (seconds && seconds % 86_400 === 0) return t('q_days', { count: seconds / 86_400 });
  if (seconds && seconds % 3_600 === 0) return t('q_hours', { count: seconds / 3_600 });
  if (seconds && seconds % 60 === 0) return t('q_minutes', { count: seconds / 60 });
  return t('q_seconds', { count: seconds });
}

/** How long ago, rounded down to the largest whole unit. */
function age(t: TFunction, iso: string) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (seconds >= 86_400) return t('q_days', { count: Math.floor(seconds / 86_400) });
  if (seconds >= 3_600) return t('q_hours', { count: Math.floor(seconds / 3_600) });
  if (seconds >= 60) return t('q_minutes', { count: Math.floor(seconds / 60) });
  return t('q_seconds', { count: seconds });
}

const RETENTION_PRESETS = [3_600, 43_200, 86_400, 345_600, 604_800, 1_209_600];
const retentionOptions = (t: TFunction, current: number) => [...new Set([...RETENTION_PRESETS, current])].sort((a, b) => a - b)
  .map((value) => ({ value: String(value), label: duration(t, value) + (value === QUEUE_DEFAULTS.retention ? ` · ${t('q_default')}` : '') }));

/** The consumer's Worker, or "HTTP pull". */
const consumerName = (t: TFunction, consumer: QueueConsumer) => (consumer.type === 'worker' ? consumer.scriptName ?? '—' : t('q_httpPull'));

// =======================================================================================
// Create a queue, edit its settings
// =======================================================================================

function DelayField({ value, onChange, error }: { value: string; onChange: (value: string) => void; error?: string }) {
  const { t } = useTranslation();
  return <Input label={t('q_deliveryDelay')} type="number" inputMode="numeric" min={QUEUE_LIMITS.deliveryDelay.min} max={QUEUE_LIMITS.deliveryDelay.max} step={1}
    value={value} onChange={(event) => onChange(event.target.value)} description={t('q_deliveryDelayHint')} error={error} aria-invalid={error ? true : undefined} />;
}

function CreateQueueDialog({ accountId, onClose, onCreated }: { accountId: string; onClose: () => void; onCreated: (queue: Queue) => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const [delay, setDelay] = useState('0');
  const [retention, setRetention] = useState(String(QUEUE_DEFAULTS.retention));
  const [jurisdiction, setJurisdiction] = useState<QueueJurisdiction | ''>('');
  const [advanced, setAdvanced] = useState(false);
  const values: CreateQueueInput = { name, deliveryDelay: toNumber(delay), messageRetentionPeriod: Number(retention), jurisdiction: jurisdiction || undefined };
  const save = useMutation({
    mutationFn: (input: CreateQueueInput) => queuesApi.create(accountId, input),
    onSuccess: async ({ queue }) => {
      queryClient.setQueryData<QueueList>(queueKeys.list(accountId), (data) => data && { queues: [...data.queues, queue] });
      notify.success(t('q_created'), queue.name);
      onCreated(queue);
      await refresh(accountId);
    },
  });
  const check = useFormCheck(CreateQueueSchema, values, save.error);
  return <Modal title={t('q_create')} description={t('q_createHint')} onClose={onClose} busy={save.isPending} dirty={Boolean(name.trim())}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Input label={t('q_name')} value={name} autoFocus autoComplete="off" spellCheck={false} placeholder="order-events" className="fh-mono"
        description={t('q_nameHint')} onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <DelayField value={delay} onChange={setDelay} error={check.error('deliveryDelay')} />
      <Select label={t('q_retention')} value={retention} onChange={setRetention} description={t('q_retentionHint')} error={check.error('messageRetentionPeriod')}
        options={retentionOptions(t, Number(retention))} />
      <Collapsible.Root open={advanced} onOpenChange={setAdvanced} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
          <span className="flex items-center gap-2">{t('q_location')}{jurisdiction && !advanced && <Badge variant="outline">{t('q_jurisdiction_' + jurisdiction)}</Badge>}</span>
          <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (advanced ? 'rotate-180' : '')} />
        </Collapsible.Trigger>
        <Collapsible.Panel className="grid gap-3 pt-3">
          <Select label={t('q_jurisdiction')} value={jurisdiction} onChange={(next) => setJurisdiction(next as QueueJurisdiction | '')}
            description={t('q_jurisdictionHint')}
            options={[{ value: '', label: t('q_jurisdiction_none') }, ...QUEUE_JURISDICTIONS.map((value) => ({ value, label: t('q_jurisdiction_' + value) }))]} />
        </Collapsible.Panel>
      </Collapsible.Root>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('q_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function SettingsDialog({ accountId, queue, onClose }: { accountId: string; queue: Queue; onClose: () => void }) {
  const { t } = useTranslation();
  const [delay, setDelay] = useState(String(queue.settings.deliveryDelay));
  const [retention, setRetention] = useState(String(queue.settings.messageRetentionPeriod));
  const values: UpdateQueueSettingsInput = { deliveryDelay: toNumber(delay), messageRetentionPeriod: Number(retention) };
  const save = useMutation({
    mutationFn: (input: UpdateQueueSettingsInput) => queuesApi.update(accountId, queue.id, input),
    onSuccess: ({ queue: next }) => {
      patchQueue(accountId, queue.id, () => next);
      notify.success(t('saved'), queue.name);
      onClose();
    },
  });
  const check = useFormCheck(UpdateQueueSettingsSchema, values, save.error);
  const dirty = delay !== String(queue.settings.deliveryDelay) || retention !== String(queue.settings.messageRetentionPeriod);
  return <Modal title={t('q_settingsTitle', { name: queue.name })} onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <DelayField value={delay} onChange={setDelay} error={check.error('deliveryDelay')} />
      <Select label={t('q_retention')} value={retention} onChange={setRetention} description={t('q_retentionHint')} error={check.error('messageRetentionPeriod')}
        options={retentionOptions(t, Number(retention))} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// Consumers
// =======================================================================================

function ConsumerDialog({ accountId, queue, queues, consumer, onClose }: {
  accountId: string;
  queue: Queue;
  queues: Queue[];
  consumer?: QueueConsumer;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [type, setType] = useState<QueueConsumerType>(consumer?.type ?? 'worker');
  const [scriptName, setScriptName] = useState(consumer?.scriptName ?? '');
  const [deadLetterQueue, setDeadLetterQueue] = useState(consumer?.deadLetterQueue ?? '');
  const [batchSize, setBatchSize] = useState(String(consumer?.batchSize ?? QUEUE_DEFAULTS.batchSize));
  const [maxRetries, setMaxRetries] = useState(String(consumer?.maxRetries ?? QUEUE_DEFAULTS.maxRetries));
  const [retryDelay, setRetryDelay] = useState(String(consumer?.retryDelay ?? QUEUE_DEFAULTS.retryDelay));
  const [maxWait, setMaxWait] = useState(String((consumer?.maxWaitTimeMs ?? QUEUE_DEFAULTS.maxWaitTimeMs) / 1000));
  const [autoScale, setAutoScale] = useState(consumer ? consumer.maxConcurrency === null : true);
  const [maxConcurrency, setMaxConcurrency] = useState(String(consumer?.maxConcurrency ?? 10));
  const [visibility, setVisibility] = useState(String((consumer?.visibilityTimeoutMs ?? QUEUE_DEFAULTS.visibilityTimeoutMs) / 1000));
  const workers = useQuery({ queryKey: computeKeys.workers(accountId), queryFn: ({ signal }) => computeApi.workers(accountId, signal), enabled: type === 'worker' });
  const seconds = (text: string) => (text.trim() === '' ? undefined : Math.round(Number(text) * 1000));

  const values: QueueConsumerInput = type === 'worker'
    ? {
      type, scriptName, deadLetterQueue, batchSize: toNumber(batchSize), maxRetries: toNumber(maxRetries), retryDelay: toNumber(retryDelay),
      maxWaitTimeMs: seconds(maxWait), maxConcurrency: autoScale ? null : toNumber(maxConcurrency),
    }
    : { type, deadLetterQueue, batchSize: toNumber(batchSize), maxRetries: toNumber(maxRetries), retryDelay: toNumber(retryDelay), visibilityTimeoutMs: seconds(visibility) };
  const save = useMutation({
    mutationFn: (input: QueueConsumerInput) => (consumer
      ? queuesApi.updateConsumer(accountId, queue.id, consumer.id, input)
      : queuesApi.addConsumer(accountId, queue.id, input)),
    onSuccess: async ({ consumer: saved }) => {
      patchQueue(accountId, queue.id, (current) => ({ ...current, consumers: consumer ? current.consumers.map((c) => (c.id === saved.id ? saved : c)) : [...current.consumers, saved] }));
      notify.success(consumer ? t('saved') : t('q_consumerAdded'), consumerName(t, saved));
      onClose();
      await refresh(accountId);
    },
  });
  const check = useFormCheck(QueueConsumerSchema, values, save.error);
  const scripts = workers.data?.scripts ?? [];
  const chosen = scripts.find((script) => script.id === scriptName);
  const number = (label: string, value: string, set: (value: string) => void, path: string, hint: string, limits: { min: number; max: number }, error?: string) =>
    <Input label={label} type="number" inputMode="numeric" min={limits.min} max={limits.max} step={1} value={value} description={hint}
      onChange={(event) => set(event.target.value)} {...(error ? { error, 'aria-invalid': true as const } : check.field(path))} />;
  const secondsRange = (limits: { min: number; max: number }) => t('q_secondsRange', { min: limits.min / 1000, max: limits.max / 1000 });

  return <Modal title={consumer ? t('q_editConsumer') : t('q_addConsumer')} description={t('q_consumerHint', { name: queue.name })} onClose={onClose} busy={save.isPending}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      {!consumer && <div className="grid gap-1.5">
        <span className="text-sm font-medium" aria-hidden>{t('q_consumerType')}</span>
        <Segmented label={t('q_consumerType')} size="base" fullWidth value={type} onChange={setType}
          options={[{ value: 'worker', label: t('q_worker') }, { value: 'http_pull', label: t('q_httpPull') }]} />
        <p className="text-sm text-kumo-subtle">{t('q_consumerTypeHint_' + type)}</p>
      </div>}
      {type === 'worker' && <>
        <Select label={t('q_worker')} value={scriptName} onChange={setScriptName} placeholder={workers.isPending ? t('loading') : t('choose')}
          error={check.error('scriptName')} disabled={!scripts.length}
          options={scripts.map((script) => ({ value: script.id, label: script.id + (script.handlers.includes('queue') ? '' : ` · ${t('q_noQueueHandlerShort')}`) }))} />
        {workers.isError && <ErrorNotice error={workers.error} retry={() => void workers.refetch()} />}
        {workers.isSuccess && !scripts.length && <Banner variant="alert" size="sm" description={t('q_noWorkers')} />}
        {chosen && !chosen.handlers.includes('queue') && <Banner variant="alert" size="sm" description={t('q_noQueueHandler', { name: chosen.id })} />}
      </>}
      <div className="grid gap-4 sm:grid-cols-2">
        {number(t('q_batchSize'), batchSize, setBatchSize, 'batchSize', t('q_batchSizeHint'), QUEUE_LIMITS.batchSize)}
        {number(t('q_maxRetries'), maxRetries, setMaxRetries, 'maxRetries', t('q_maxRetriesHint'), QUEUE_LIMITS.maxRetries)}
        {number(t('q_retryDelay'), retryDelay, setRetryDelay, 'retryDelay', t('q_retryDelayHint'), QUEUE_LIMITS.retryDelay)}
        {type === 'worker'
          ? number(t('q_maxWait'), maxWait, setMaxWait, 'maxWaitTimeMs', t('q_maxWaitHint'), { min: 0, max: QUEUE_LIMITS.maxWaitTimeMs.max / 1000 },
            check.error('maxWaitTimeMs') && secondsRange(QUEUE_LIMITS.maxWaitTimeMs))
          : number(t('q_visibility'), visibility, setVisibility, 'visibilityTimeoutMs', t('q_visibilityHint'),
            { min: QUEUE_LIMITS.visibilityTimeoutMs.min / 1000, max: QUEUE_LIMITS.visibilityTimeoutMs.max / 1000 },
            check.error('visibilityTimeoutMs') && secondsRange(QUEUE_LIMITS.visibilityTimeoutMs))}
      </div>
      {type === 'worker' && <div className="grid gap-2">
        <Switch size="sm" label={t('q_autoScale')} checked={autoScale} onCheckedChange={setAutoScale} />
        {autoScale
          ? <p className="text-sm text-kumo-subtle">{t('q_autoScaleHint')}</p>
          : number(t('q_maxConcurrency'), maxConcurrency, setMaxConcurrency, 'maxConcurrency', t('q_maxConcurrencyHint'), QUEUE_LIMITS.maxConcurrency)}
      </div>}
      <Select label={t('q_deadLetterQueue')} value={deadLetterQueue} onChange={setDeadLetterQueue} description={t('q_deadLetterQueueHint')}
        error={check.error('deadLetterQueue')}
        options={[{ value: '', label: t('q_noDeadLetterQueue') }, ...queues.filter((other) => other.id !== queue.id).map((other) => ({ value: other.name, label: other.name }))]} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={consumer ? t('save') : t('q_addConsumer')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function ConsumerCard({ accountId, consumer, canWrite, onEdit, onRemove }: {
  accountId: string;
  consumer: QueueConsumer;
  canWrite: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const ms = (value: number | null) => (value === null ? '—' : duration(t, value / 1000));
  return <div className="grid gap-3 px-4 py-3">
    <div className="flex items-center gap-2">
      <Badge variant={consumer.type === 'worker' ? 'info' : 'teal'}>{consumer.type === 'worker' ? t('q_worker') : t('q_httpPull')}</Badge>
      {consumer.type === 'worker' && consumer.scriptName
        ? <Link to="/workers" search={{ account: accountId, item: consumer.scriptName }} className="truncate font-mono text-sm text-kumo-link hover:underline">{consumer.scriptName}</Link>
        : <span className="text-sm text-kumo-subtle">{t('q_httpPullHint')}</span>}
      <span className="ml-auto" />
      {canWrite && <RowActions actions={[
        { label: t('edit'), icon: PencilSimpleIcon, onSelect: onEdit },
        { label: t('q_removeConsumer'), icon: TrashIcon, danger: true, separated: true, onSelect: onRemove },
      ]} />}
    </div>
    <DetailList items={[
      [t('q_batchSize'), consumer.batchSize ?? '—'],
      [t('q_maxRetries'), consumer.maxRetries ?? '—'],
      [t('q_retryDelay'), consumer.retryDelay === null ? '—' : duration(t, consumer.retryDelay)],
      consumer.type === 'worker' && [t('q_maxWait'), ms(consumer.maxWaitTimeMs)],
      consumer.type === 'worker' && [t('q_maxConcurrency'), consumer.maxConcurrency ?? t('q_automatic')],
      consumer.type === 'http_pull' && [t('q_visibility'), ms(consumer.visibilityTimeoutMs)],
      [t('q_deadLetterQueue'), consumer.deadLetterQueue ? <code className="font-mono text-xs">{consumer.deadLetterQueue}</code> : <span className="text-kumo-subtle">{t('q_noDeadLetterQueue')}</span>],
      [t('q_added'), <IsoDate value={consumer.createdOn} />],
    ]} />
  </div>;
}

// =======================================================================================
// Messages
// =======================================================================================

function SendDialog({ accountId, queue, onClose }: { accountId: string; queue: Queue; onClose: () => void }) {
  const { t } = useTranslation();
  const [contentType, setContentType] = useState<QueueMessageType>('json');
  const [body, setBody] = useState('{\n  "type": "test",\n  "sentFrom": "FlareHub"\n}');
  const [delay, setDelay] = useState('');
  const values: PushQueueMessageInput = { contentType, body, delaySeconds: toNumber(delay) };
  const send = useMutation({
    mutationFn: (input: PushQueueMessageInput) => queuesApi.send(accountId, queue.id, input),
    onSuccess: ({ metrics }) => {
      if (metrics) patchQueue(accountId, queue.id, (current) => ({ ...current, metrics }));
      notify.success(t('q_sent'), queue.name);
      onClose();
      void refresh(accountId);
    },
  });
  const check = useFormCheck(PushQueueMessageSchema, values, send.error);
  return <Modal title={t('q_sendTitle', { name: queue.name })} description={t('q_sendHint')} onClose={onClose} busy={send.isPending}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => send.mutate(input))}>
      <Segmented label={t('q_messageType')} size="base" value={contentType} onChange={setContentType}
        options={[{ value: 'json', label: 'JSON' }, { value: 'text', label: t('q_text') }]} />
      <InputArea label={t('q_body')} className="fh-mono text-xs leading-5" rows={8} spellCheck={false} value={body} autoFocus
        onChange={(event) => setBody(event.target.value)} {...check.field('body')} />
      <Input label={t('q_messageDelay')} type="number" inputMode="numeric" min={0} max={QUEUE_LIMITS.deliveryDelay.max} step={1} value={delay}
        placeholder={String(queue.settings.deliveryDelay)} description={t('q_messageDelayHint', { delay: duration(t, queue.settings.deliveryDelay) })}
        onChange={(event) => setDelay(event.target.value)} {...check.field('delaySeconds')} />
      <ErrorNotice error={send.error} fields={check.shownAt} />
      <FormActions submit={t('q_send')} onClose={onClose} busy={send.isPending} />
    </form>
  </Modal>;
}

const LEASES = [10_000, 30_000, 60_000, 300_000];

function PullDialog({ accountId, queue, onClose, onPulled }: {
  accountId: string;
  queue: Queue;
  onClose: () => void;
  onPulled: (messages: QueueMessage[], until: number) => void;
}) {
  const { t } = useTranslation();
  const [batchSize, setBatchSize] = useState('5');
  const [lease, setLease] = useState(String(LEASES[1]));
  const pull = useMutation({
    mutationFn: () => queuesApi.pull(accountId, queue.id, Number(batchSize), Number(lease)),
    onSuccess: (result) => {
      onPulled(result.messages, Date.now() + result.visibilityTimeoutMs);
      void refresh(accountId);
    },
  });
  return <Modal title={t('q_pullTitle', { name: queue.name })} onClose={onClose} busy={pull.isPending}>
    <div className="grid gap-4">
      <Banner variant="alert" size="sm" icon={<WarningIcon size={16} aria-hidden />} title={t('q_pullWarningTitle')} description={t('q_pullWarning')} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t('q_pullCount')} value={batchSize} onChange={setBatchSize} options={[1, 5, 10, 25].map((n) => ({ value: String(n), label: String(n) }))} />
        <Select label={t('q_lease')} value={lease} onChange={setLease} description={t('q_leaseHint')}
          options={LEASES.map((value) => ({ value: String(value), label: duration(t, value / 1000) }))} />
      </div>
      <ErrorNotice error={pull.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={pull.isPending}>{t('cancel')}</Button>
        <Button variant="primary" icon={DownloadSimpleIcon} loading={pull.isPending} onClick={() => pull.mutate()}>{t('q_pull')}</Button>
      </div>
    </div>
  </Modal>;
}

function MessageBody({ message }: { message: QueueMessage }) {
  let text = message.body;
  if (message.contentType === 'json') {
    try {
      text = JSON.stringify(JSON.parse(message.body), null, 2);
    } catch {
      // Shown as sent.
    }
  }
  return <pre className="max-h-56 overflow-auto rounded-lg bg-kumo-tint p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-all">{text}</pre>;
}

function MessageCard({ message, maxRetries, actions }: { message: QueueMessage; maxRetries: number | null; actions: ReactNode }) {
  const { t } = useTranslation();
  const exhausted = maxRetries !== null && message.attempts > maxRetries;
  return <li className="grid gap-2 px-4 py-3">
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <IsoDate value={message.timestamp} />
      <Badge variant="neutral">{message.contentType === 'json' ? 'JSON' : message.contentType ?? t('q_text')}</Badge>
      <Badge variant={exhausted ? 'warning' : message.attempts ? 'outline' : 'secondary'}>{t('q_attempts', { count: message.attempts })}</Badge>
      <code className="min-w-0 truncate font-mono text-kumo-subtle" title={message.id}>{message.id}</code>
      <span className="ml-auto flex items-center gap-1.5">{actions}</span>
    </div>
    <MessageBody message={message} />
  </li>;
}

type MessageView = { kind: 'preview'; messages: QueueMessage[] } | { kind: 'pulled'; messages: QueueMessage[]; until: number };

function MessagesPanel({ accountId, queue, canWrite, onSend }: { accountId: string; queue: Queue; canWrite: boolean; onSend: () => void }) {
  const { t, i18n } = useTranslation();
  const [view, setView] = useState<MessageView | null>(null);
  const [count, setCount] = useState('10');
  const [pulling, setPulling] = useState(false);
  const consumer = queue.consumers[0];
  const pullable = queue.consumers.some((c) => c.type === 'http_pull');
  const peek = useMutation({
    mutationFn: () => queuesApi.peek(accountId, queue.id, Number(count)),
    onSuccess: ({ messages }) => setView({ kind: 'preview', messages }),
  });
  const settle = useMutation({
    mutationFn: (input: { acks?: string[]; retries?: Array<{ leaseId: string }> }) => queuesApi.ack(accountId, queue.id, input),
    onSuccess: (result, input) => {
      const done = new Set([...(input.acks ?? []), ...(input.retries ?? []).map((r) => r.leaseId)]);
      setView((current) => current?.kind === 'pulled' ? { ...current, messages: current.messages.filter((m) => !m.leaseId || !done.has(m.leaseId)) } : current);
      if (result.acked) notify.success(t('q_acked', { count: result.acked }));
      if (result.retried) notify.info(t('q_retried', { count: result.retried }));
      if (result.warnings.length) notify.warning(t('q_leaseWarnings', { count: result.warnings.length }), result.warnings[0]);
      void refresh(accountId);
    },
    onError: (error) => notify.error(t('q_ackFailed'), errorText(error)),
  });

  const removePreviewed = (message: QueueMessage) => {
    if (!message.ref || view?.kind !== 'preview') return;
    const before = view.messages;
    setView({ kind: 'preview', messages: before.filter((m) => m.id !== message.id) });
    deferWithUndo({
      message: t('q_messageDeleted'),
      commit: () => queuesApi.removeMessages(accountId, queue.id, [message.ref!]),
      onUndo: () => setView((current) => current?.kind === 'preview' ? { kind: 'preview', messages: before } : current),
      invalidate: [queueKeys.list(accountId)],
    });
  };

  const actions = !canWrite ? undefined : <>
    <Select aria-label={t('q_previewCount')} size="sm" value={count} onChange={setCount} className="w-28"
      options={[10, 25, 50, 100].map((n) => ({ value: String(n), label: t('q_upTo', { count: n }) }))} />
    <Button size="sm" icon={EyeIcon} loading={peek.isPending} onClick={() => peek.mutate()}>{t('q_preview')}</Button>
    {pullable && <Button size="sm" icon={DownloadSimpleIcon} onClick={() => setPulling(true)}>{t('q_pull')}</Button>}
    <Button size="sm" icon={PaperPlaneTiltIcon} onClick={onSend}>{t('q_send')}</Button>
  </>;

  const pulledLeases = view?.kind === 'pulled' ? view.messages.flatMap((m) => (m.leaseId ? [m.leaseId] : [])) : [];
  return <Panel title={t('q_messages')} description={canWrite ? t('q_previewHint') : t('q_messagesNeedWrite')} actions={actions}>
    {peek.isError && <div className="px-4 pb-3"><ErrorNotice error={peek.error} retry={() => peek.mutate()} /></div>}
    {view?.kind === 'pulled' && <div className="mx-4 mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-kumo-warning-tint px-3 py-2 text-sm">
      <WarningIcon size={16} className="flex-none text-kumo-warning" aria-hidden />
      <span className="min-w-0 flex-1">{t('q_leasedUntil', { time: new Date(view.until).toLocaleTimeString(i18n.resolvedLanguage) })}</span>
      {pulledLeases.length > 0 && <>
        <Button size="xs" icon={CheckIcon} loading={settle.isPending} onClick={() => settle.mutate({ acks: pulledLeases })}>{t('q_ackAll')}</Button>
        <Button size="xs" icon={ArrowCounterClockwiseIcon} disabled={settle.isPending} onClick={() => settle.mutate({ retries: pulledLeases.map((leaseId) => ({ leaseId })) })}>{t('q_retryAll')}</Button>
      </>}
    </div>}
    {view && (view.messages.length
      ? <ul className="divide-y divide-kumo-hairline border-t border-kumo-hairline">
        {view.messages.map((message) => <MessageCard key={message.id} message={message} maxRetries={consumer?.maxRetries ?? null}
          actions={view.kind === 'preview'
            ? message.ref && <Button size="xs" variant="ghost" icon={TrashIcon} onClick={() => removePreviewed(message)}>{t('delete')}</Button>
            : message.leaseId && <>
              <Button size="xs" icon={CheckIcon} disabled={settle.isPending} onClick={() => settle.mutate({ acks: [message.leaseId!] })}>{t('q_ack')}</Button>
              <Button size="xs" variant="ghost" icon={ArrowCounterClockwiseIcon} disabled={settle.isPending}
                onClick={() => settle.mutate({ retries: [{ leaseId: message.leaseId! }] })}>{t('q_retry')}</Button>
            </>} />)}
      </ul>
      : <div className="border-t border-kumo-hairline"><EmptyState compact icon={TrayIcon}
        title={view.kind === 'preview' ? t('q_previewEmpty') : t('q_pulledEmpty')}
        description={view.kind === 'preview' && queue.metrics?.backlogCount ? t('q_previewEmptyLeased') : undefined} /></div>)}
    {pulling && <PullDialog accountId={accountId} queue={queue} onClose={() => setPulling(false)}
      onPulled={(messages, until) => { setPulling(false); setView({ kind: 'pulled', messages, until }); }} />}
  </Panel>;
}

// =======================================================================================
// One queue
// =======================================================================================

function Metrics({ metrics, onRetry }: { metrics: QueueMetrics | null; onRetry: () => void }) {
  const { t, i18n } = useTranslation();
  if (!metrics) {
    return <Banner variant="secondary" size="sm" description={t('q_metricsUnavailable')}
      action={<Banner.Action onClick={onRetry}>{t('retry')}</Banner.Action>} />;
  }
  return <div className="grid gap-3 sm:grid-cols-3">
    <Stat label={t('q_backlog')} value={<span className="tabular-nums">{metrics.backlogCount.toLocaleString(i18n.resolvedLanguage)}</span>} hint={t('q_backlogHint')} />
    <Stat label={t('q_backlogSize')} value={formatBytes(metrics.backlogBytes, i18n.resolvedLanguage)} />
    <Stat label={t('q_oldest')} value={metrics.oldestMessageAt ? age(t, metrics.oldestMessageAt) : '—'}
      hint={metrics.oldestMessageAt ? <IsoDate value={metrics.oldestMessageAt} /> : t('q_oldestNone')} />
  </div>;
}

function Producers({ accountId, queue }: { accountId: string; queue: Queue }) {
  const { t } = useTranslation();
  if (!queue.producers.length) return <span className="text-kumo-subtle">{t('q_noProducers')}</span>;
  return <span className="flex flex-wrap gap-1.5">
    {queue.producers.map((producer) => <Link key={producer.type + producer.name}
      to={producer.type === 'worker' ? '/workers' : '/r2'}
      search={{ account: accountId, item: producer.type === 'worker' ? producer.name : encodeBucketRef({ name: producer.name, jurisdiction: 'default' }) }}
      className="inline-flex items-center gap-1 rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs text-kumo-link hover:underline">
      <span className="font-sans text-kumo-subtle">{producer.type === 'worker' ? t('q_worker') : 'R2'}</span>{producer.name}
    </Link>)}
  </span>;
}

function QueueDetail({ accountId, queue, queues, canWrite, onRefresh, onEdit, onPause, onPurge, onDelete, onSend, onAddConsumer, onEditConsumer, onRemoveConsumer }: {
  accountId: string;
  queue: Queue;
  queues: Queue[];
  canWrite: boolean;
  onRefresh: () => void;
  onEdit: () => void;
  onPause: (paused: boolean) => void;
  onPurge: () => void;
  onDelete: () => void;
  onSend: () => void;
  onAddConsumer: () => void;
  onEditConsumer: (consumer: QueueConsumer) => void;
  onRemoveConsumer: (consumer: QueueConsumer) => void;
}) {
  const { t } = useTranslation();
  // The selected queue's backlog is read on its own and more often than the list's.
  const live = useQuery({ queryKey: queueKeys.detail(accountId, queue.id), queryFn: ({ signal }) => queuesApi.get(accountId, queue.id, signal), refetchInterval: 15_000 });
  const metrics = live.data?.queue.metrics ?? queue.metrics;
  const paused = queue.settings.deliveryPaused;
  const backlog = metrics?.backlogCount ?? 0;
  const deadLetterFor = queues.filter((other) => other.consumers.some((c) => c.deadLetterQueue === queue.name)).map((other) => other.name);
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate font-mono">{queue.name}</span>
      {paused && <Badge variant="warning">{t('q_paused')}</Badge>}
      {queue.jurisdiction && <Badge variant="outline">{t('q_jurisdiction_' + queue.jurisdiction)}</Badge>}</span>}
      description={deadLetterFor.length ? t('q_deadLetterFor', { names: deadLetterFor.join(', ') }) : undefined}
      actions={canWrite && <RowActions size="base" actions={[
        { label: t('q_editSettings'), icon: PencilSimpleIcon, onSelect: onEdit },
        { label: paused ? t('q_resume') : t('q_pause'), icon: paused ? PlayIcon : PauseIcon, onSelect: () => onPause(!paused) },
        { label: t('q_purge'), icon: BroomIcon, danger: true, separated: true, disabled: backlog === 0 && metrics !== null, onSelect: onPurge },
        { label: t('q_delete'), icon: TrashIcon, danger: true, onSelect: onDelete },
      ]} />}>
      <div className="grid gap-4 p-4">
        {paused && <Banner variant="alert" size="sm" title={t('q_pausedTitle')} description={t('q_pausedHint')}
          action={canWrite && <Banner.Action onClick={() => onPause(false)}>{t('q_resume')}</Banner.Action>} />}
        <Metrics metrics={metrics} onRetry={() => { onRefresh(); void live.refetch(); }} />
        {!queue.consumers.length && backlog > 0 && <Banner variant="alert" size="sm" description={t('q_noConsumerBacklog', { count: backlog })} />}
      </div>
      <div className="border-t border-kumo-hairline px-4 py-3">
        <DetailList items={[
          [t('q_producers'), <Producers accountId={accountId} queue={queue} />],
          [t('q_deliveryDelay'), queue.settings.deliveryDelay ? duration(t, queue.settings.deliveryDelay) : t('q_immediately')],
          [t('q_retention'), duration(t, queue.settings.messageRetentionPeriod)],
          [t('q_id'), <span className="flex items-center gap-1.5"><code className="truncate font-mono text-xs">{queue.id}</code><CopyButton text={queue.id} size="xs" /></span>],
          [t('q_createdOn'), <IsoDate value={queue.createdOn} />],
          Boolean(queue.modifiedOn) && queue.modifiedOn !== queue.createdOn && [t('q_modifiedOn'), <IsoDate value={queue.modifiedOn} />],
        ]} />
      </div>
    </Panel>

    <Panel title={t('q_consumers')} description={t('q_consumersHint')}
      actions={canWrite && !queue.consumers.length && <Button size="sm" icon={PlusIcon} onClick={onAddConsumer}>{t('q_addConsumer')}</Button>}>
      {queue.consumers.length
        ? <div className="divide-y divide-kumo-hairline border-t border-kumo-hairline">
          {queue.consumers.map((consumer) => <ConsumerCard key={consumer.id} accountId={accountId} consumer={consumer} canWrite={canWrite}
            onEdit={() => onEditConsumer(consumer)} onRemove={() => onRemoveConsumer(consumer)} />)}
        </div>
        : <div className="border-t border-kumo-hairline"><EmptyState compact icon={TrayIcon} title={t('q_noConsumer')} description={t('q_noConsumerHint')} /></div>}
    </Panel>

    <MessagesPanel key={queue.id} accountId={accountId} queue={{ ...queue, metrics }} canWrite={canWrite} onSend={onSend} />
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

type Dialog = { kind: 'settings'; queue: Queue } | { kind: 'consumer'; queue: Queue; consumer?: QueueConsumer } | { kind: 'send'; queue: Queue }
  | { kind: 'purge'; queue: Queue };

function QueuesConsole({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t, i18n } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  // The backlog moves on its own: keep it fresh while the page is open (one metrics call per queue, so not too often).
  const list = useQuery({ queryKey: queueKeys.list(accountId), queryFn: ({ signal }) => queuesApi.list(accountId, signal), refetchInterval: 60_000 });
  const queues = list.data?.queues ?? [];
  // `item` is a queue id; a name works too (links from a Worker's Queue binding).
  const selected = queues.find((queue) => queue.id === search.item || queue.name === search.item) ?? queues[0];
  const select = (queueId: string | undefined) => void navigate({ search: (prev) => ({ account: prev.account, item: queueId }) });
  const close = () => setDialog(null);
  /** The queue with the backlog its detail read last, which is fresher than the list's. */
  const withLiveMetrics = (queue: Queue): Queue =>
    ({ ...queue, metrics: queryClient.getQueryData<{ queue: Queue }>(queueKeys.detail(accountId, queue.id))?.queue.metrics ?? queue.metrics });

  const purge = useMutation({
    mutationFn: (queue: Queue) => queuesApi.purge(accountId, queue.id),
    onSuccess: (_, queue) => {
      patchQueue(accountId, queue.id, (current) => ({ ...current, metrics: { backlogCount: 0, backlogBytes: 0, oldestMessageAt: null } }));
      notify.success(t('q_purged'), queue.name);
      close();
      void refresh(accountId);
    },
  });

  const setPaused = (queue: Queue, paused: boolean, undoable = true) => {
    const before = queue.settings.deliveryPaused;
    patchQueue(accountId, queue.id, (current) => ({ ...current, settings: { ...current.settings, deliveryPaused: paused } }));
    queuesApi.update(accountId, queue.id, { deliveryPaused: paused }).then(({ queue: next }) => {
      patchQueue(accountId, queue.id, () => next);
      if (undoable) notifyWithUndo(t(paused ? 'q_pausedToast' : 'q_resumedToast', { name: queue.name }), () => setPaused(next, before, false));
    }, (error) => {
      patchQueue(accountId, queue.id, (current) => ({ ...current, settings: { ...current.settings, deliveryPaused: before } }));
      notify.error(t('q_pauseFailed', { name: queue.name }), errorText(error));
    });
  };

  const remove = (queue: Queue) => {
    select(queues.find((candidate) => candidate.id !== queue.id)?.id);
    deleteWithUndo<QueueList>({
      queryKey: queueKeys.list(accountId),
      hide: (data) => ({ queues: data.queues.filter((q) => q.id !== queue.id) }),
      message: queue.metrics?.backlogCount ? t('q_deletedWithMessages', { name: queue.name, count: queue.metrics.backlogCount }) : t('ux_deleted', { name: queue.name }),
      commit: () => queuesApi.remove(accountId, queue.id),
      invalidate: [storageKeys.r2(accountId, 'queues')],
    });
  };

  const removeConsumer = (queue: Queue, consumer: QueueConsumer) => deleteWithUndo<QueueList>({
    queryKey: queueKeys.list(accountId),
    hide: (data) => ({ queues: data.queues.map((q) => (q.id === queue.id ? { ...q, consumers: q.consumers.filter((c) => c.id !== consumer.id) } : q)) }),
    message: t('q_consumerRemoved', { name: consumerName(t, consumer), queue: queue.name }),
    commit: () => queuesApi.removeConsumer(accountId, queue.id, consumer.id),
  });

  if (list.isPending) {
    return <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-64 rounded-xl" /><SkeletonBlock className="h-40 rounded-xl" /></SplitView>;
  }
  if (list.isError) return <ErrorNotice error={list.error} retry={() => void list.refetch()} />;

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('q_create')}</Button>;
  const total = queues.reduce((sum, queue) => sum + (queue.metrics?.backlogCount ?? 0), 0);
  return <>
    {!queues.length
      ? <div className="panel"><EmptyState primary icon={TrayIcon} title={t('q_none')} description={t('q_noneHint')} action={createButton} /></div>
      : <SplitView list={<div className="panel overflow-clip">
        <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
          {queues.map((queue) => {
            const backlog = queue.metrics?.backlogCount;
            const consumer = queue.consumers[0];
            return <ListItem key={queue.id} selected={queue.id === selected?.id} onSelect={() => select(queue.id)}
              title={<span className="font-mono">{queue.name}</span>}
              meta={<span className="truncate">
                {backlog === undefined ? t('q_backlogUnknown') : backlog ? t('q_waiting', { count: backlog, formatted: backlog.toLocaleString(i18n.resolvedLanguage) }) : t('q_empty')}
                {' · '}{consumer ? consumerName(t, consumer) : t('q_noConsumerShort')}
              </span>}
              trailing={queue.settings.deliveryPaused ? <Badge variant="warning">{t('q_paused')}</Badge>
                : !consumer && backlog ? <Badge variant="outline">{t('q_noConsumerShort')}</Badge> : undefined} />;
          })}
        </div>
        <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">
          {t('q_count', { count: queues.length })} · {t('q_totalWaiting', { count: total, formatted: total.toLocaleString(i18n.resolvedLanguage) })}
        </div>
      </div>}>
        {selected && <QueueDetail key={selected.id} accountId={accountId} queue={selected} queues={queues} canWrite={canWrite}
          onRefresh={() => void list.refetch()}
          onEdit={() => setDialog({ kind: 'settings', queue: selected })}
          onPause={(paused) => setPaused(selected, paused)}
          onPurge={() => { purge.reset(); setDialog({ kind: 'purge', queue: withLiveMetrics(selected) }); }}
          onDelete={() => remove(withLiveMetrics(selected))}
          onSend={() => setDialog({ kind: 'send', queue: selected })}
          onAddConsumer={() => setDialog({ kind: 'consumer', queue: selected })}
          onEditConsumer={(consumer) => setDialog({ kind: 'consumer', queue: selected, consumer })}
          onRemoveConsumer={(consumer) => removeConsumer(selected, consumer)} />}
      </SplitView>}
    {creating && canWrite && <CreateQueueDialog accountId={accountId} onClose={() => onCreating(false)}
      onCreated={(queue) => { onCreating(false); select(queue.id); }} />}
    {canWrite && dialog?.kind === 'settings' && <SettingsDialog accountId={accountId} queue={dialog.queue} onClose={close} />}
    {canWrite && dialog?.kind === 'consumer' && <ConsumerDialog accountId={accountId} queue={dialog.queue} queues={queues} consumer={dialog.consumer} onClose={close} />}
    {canWrite && dialog?.kind === 'send' && <SendDialog accountId={accountId} queue={dialog.queue} onClose={close} />}
    {canWrite && dialog?.kind === 'purge' && <TypedConfirm title={t('q_purgeTitle', { name: dialog.queue.name })} name={dialog.queue.name}
      description={<p>{dialog.queue.metrics
        ? t('q_purgeHint', { count: dialog.queue.metrics.backlogCount, formatted: dialog.queue.metrics.backlogCount.toLocaleString(i18n.resolvedLanguage) })
        : t('q_purgeHintUnknown')}</p>}
      action={t('q_purge')} busy={purge.isPending} error={purge.error} onClose={close} onConfirm={() => purge.mutate(dialog.queue)} />}
  </>;
}

export function QueuesPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_queues')} description={t('q_pageDescription')} account={search.account} needs={[WRITE]}
    actions={(_, canWrite) => canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('q_create')}</Button>}>
    {(accountId) => <QueuesConsole accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
