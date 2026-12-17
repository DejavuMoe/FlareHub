import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowLeftIcon, ArrowRightIcon, CaretDownIcon, CheckCircleIcon, LockSimpleIcon, PencilSimpleIcon, PlusIcon, ShieldCheckIcon, TrashIcon, TrayArrowUpIcon,
  WarningCircleIcon,
} from '@phosphor-icons/react';
import {
  CreateLogpushJobSchema, datasetsFor, LOGPUSH_OUTPUT_TYPES, LOGPUSH_TIMESTAMP_FORMATS, logpushFailing, needsOwnershipChallenge, UpdateLogpushJobSchema,
  type Capability, type CreateLogpushJobInput, type PlanTier, type UpdateLogpushJobInput,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { PlanLocked, ReadOnlyNote, useCan } from '../components/access';
import { DataTable, type TableColumn } from '../components/data-table';
import { EmptyState, PanelError, RowActions, SearchField, SkeletonBlock } from '../components/layout';
import { ErrorNotice, Modal, Select } from '../components/ui';
import { CopyButton, Panel } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import { logpushApi, logpushKeys, type LogpushDestinationCheck, type LogpushJob, type LogpushJobList, type LogpushOwner } from '../lib/api-logpush';
import { useFormCheck } from '../lib/form-check';
import { optimistic } from '../lib/optimistic';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';

/**
 * Logpush jobs of a zone (Analytics → Logs) or of an account (the Logpush page). Destinations come from the server
 * redacted; a job is edited without ever seeing its stored destination, which a new one replaces.
 */

/** Write capability per scope (see the server's routes/logpush.ts). */
export const LOGPUSH_WRITE: Record<LogpushOwner['scope'], Capability> = { zone: 'zone:manage', account: 'credential:manage' };

/** Fields a new job starts with, for the datasets most jobs push. */
const RECOMMENDED: Record<string, string[]> = {
  http_requests: ['ClientIP', 'ClientRequestHost', 'ClientRequestMethod', 'ClientRequestURI', 'EdgeResponseStatus', 'EdgeStartTimestamp', 'RayID'],
  firewall_events: ['Action', 'ClientIP', 'ClientRequestHost', 'ClientRequestPath', 'Datetime', 'RayID', 'Source'],
  audit_logs: ['ActionType', 'ActionResult', 'ActorEmail', 'ActorIP', 'ResourceType', 'ResourceID', 'When'],
  workers_trace_events: ['ScriptName', 'Outcome', 'EventType', 'EventTimestampMs', 'Exceptions', 'Logs'],
};

function useAgo() {
  const { i18n } = useTranslation();
  return (iso: string | null) => {
    if (!iso) return '';
    const seconds = Math.round((Date.parse(iso) - Date.now()) / 1000);
    const format = new Intl.RelativeTimeFormat(i18n.resolvedLanguage, { numeric: 'auto' });
    const abs = Math.abs(seconds);
    if (abs < 60) return format.format(seconds, 'second');
    if (abs < 3600) return format.format(Math.round(seconds / 60), 'minute');
    if (abs < 86400) return format.format(Math.round(seconds / 3600), 'hour');
    return format.format(Math.round(seconds / 86400), 'day');
  };
}

function Health({ job }: { job: LogpushJob }) {
  const { t } = useTranslation();
  const ago = useAgo();
  const [variant, label, when]: [BadgeVariant, string, string] = !job.enabled ? ['neutral', t('lp_health_disabled'), job.lastComplete ? t('lp_lastPush', { when: ago(job.lastComplete) }) : '']
    : logpushFailing(job) ? ['error', t('lp_health_failing'), t('lp_failingSince', { when: ago(job.lastError) })]
      : job.lastComplete ? ['success', t('lp_health_ok'), t('lp_lastPush', { when: ago(job.lastComplete) })]
        : ['info', t('lp_health_waiting'), t('lp_waitingHint')];
  return <div className="grid gap-0.5">
    <span><Badge appearance="dot" variant={variant}>{label}</Badge></span>
    {when && <span className="truncate text-xs text-kumo-subtle" title={(job.lastError ?? job.lastComplete) ?? undefined}>{when}</span>}
  </div>;
}

function batchText(t: TFunction, job: LogpushJob): string {
  const parts = [
    job.maxUploadIntervalSeconds ? t('lp_batchSeconds', { count: job.maxUploadIntervalSeconds }) : '',
    job.maxUploadBytes ? t('lp_batchMb', { count: Math.round(job.maxUploadBytes / 1_000_000) }) : '',
    job.maxUploadRecords ? t('lp_batchRecords', { count: job.maxUploadRecords }) : '',
  ].filter(Boolean);
  if (parts.length) return parts.join(' · ');
  return job.frequency === 'low' ? t('lp_frequency_low') : t('lp_batchDefault');
}

// =======================================================================================
// Create or edit a job
// =======================================================================================

type Step = 'dataset' | 'fields' | 'destination';
const STEPS: Step[] = ['dataset', 'fields', 'destination'];

const numberOrUndefined = (text: string) => (text.trim() === '' ? undefined : Number(text));

function FieldPicker({ owner, dataset, selected, onChange, prefill }: {
  owner: LogpushOwner;
  dataset: string;
  selected: string[];
  onChange: (fields: string[]) => void;
  /** Pick the recommended fields once they load (a new job). */
  prefill: boolean;
}) {
  const { t } = useTranslation();
  const [filter, setFilter] = useState('');
  const fields = useQuery({ queryKey: logpushKeys.fields(owner, dataset), queryFn: ({ signal }) => logpushApi.fields(owner, dataset, signal), staleTime: 10 * 60_000 });
  const all = fields.data?.fields ?? [];
  useEffect(() => {
    if (!prefill || !all.length || selected.length) return;
    const names = all.map((field) => field.name);
    const recommended = (RECOMMENDED[dataset] ?? []).filter((name) => names.includes(name));
    onChange(recommended.length ? recommended : names.length <= 12 ? names : names.slice(0, 10));
  }, [prefill, all, selected.length, dataset, onChange]);
  const needle = filter.trim().toLowerCase();
  const shown = all.filter((field) => !needle || field.name.toLowerCase().includes(needle) || field.description.toLowerCase().includes(needle));
  const unknown = selected.filter((name) => all.length && !all.some((field) => field.name === name));

  if (fields.isPending) return <SkeletonBlock className="h-64 rounded-lg" />;
  if (fields.isError) return <ErrorNotice error={fields.error} retry={() => void fields.refetch()} />;
  return <div className="grid gap-2">
    <div className="flex flex-wrap items-center gap-2">
      <SearchField value={filter} onChange={setFilter} placeholder={t('lp_fieldSearch')} className="w-full sm:w-60" />
      <span className="ms-auto flex items-center gap-1 text-xs text-kumo-subtle tabular-nums">
        {t('lp_fieldCount', { selected: selected.length, total: all.length })}
        <Button size="xs" variant="ghost" onClick={() => onChange([...new Set([...selected, ...shown.map((field) => field.name)])])}>{t('lp_selectAll')}</Button>
        <Button size="xs" variant="ghost" onClick={() => onChange(selected.filter((name) => !shown.some((field) => field.name === name)))}>{t('lp_selectNone')}</Button>
      </span>
    </div>
    <div className="grid max-h-72 gap-x-4 gap-y-2 overflow-y-auto rounded-lg p-3 ring ring-kumo-hairline sm:grid-cols-2" role="group" aria-label={t('lp_fields')}>
      {shown.map((field) => <div key={field.name} className="grid gap-0.5">
        <Checkbox label={<span className="font-mono text-xs">{field.name}</span>} checked={selected.includes(field.name)}
          onCheckedChange={(value) => onChange(value === true ? [...selected, field.name] : selected.filter((name) => name !== field.name))} />
        {field.description && <span className="ps-6 text-xs text-kumo-subtle">{field.description}</span>}
      </div>)}
      {!shown.length && <p className="m-0 text-sm text-kumo-subtle">{t('lp_fieldNoMatch')}</p>}
    </div>
    {unknown.length > 0 && <p className="m-0 text-xs text-kumo-warning">{t('lp_fieldsUnknown', { fields: unknown.join(', ') })}</p>}
  </div>;
}

/** The destination, checked with Cloudflare, and the ownership challenge when the destination needs one. */
function DestinationField({ owner, value, onChange, error, verified, onVerified, optional }: {
  owner: LogpushOwner;
  value: string;
  onChange: (value: string) => void;
  error?: string;
  verified: string | null;
  onVerified: (token: string | null) => void;
  optional?: boolean;
}) {
  const { t } = useTranslation();
  const [check, setCheck] = useState<LogpushDestinationCheck | null>(null);
  const [challenge, setChallenge] = useState<{ filename: string | null; message: string | null } | null>(null);
  const [token, setToken] = useState('');
  const needsChallenge = Boolean(value.trim()) && needsOwnershipChallenge(value.trim());
  const checking = useMutation({ mutationFn: () => logpushApi.checkDestination(owner, value.trim()), onSuccess: setCheck });
  const requesting = useMutation({ mutationFn: () => logpushApi.requestOwnership(owner, value.trim()), onSuccess: setChallenge });
  const validating = useMutation({
    mutationFn: () => logpushApi.validateOwnership(owner, value.trim(), token.trim()),
    onSuccess: (result) => onVerified(result.valid ? token.trim() : null),
  });

  function change(next: string) {
    onChange(next);
    setCheck(null);
    setChallenge(null);
    setToken('');
    onVerified(null);
    checking.reset();
    requesting.reset();
    validating.reset();
  }

  return <div className="grid gap-3">
    <InputArea label={optional ? t('lp_destinationReplace') : t('lp_destination')} className="fh-mono text-xs leading-5" rows={2} spellCheck={false} autoComplete="off"
      value={value} placeholder="r2://bucket/logs/{DATE}?account-id=…&access-key-id=…&secret-access-key=…"
      description={optional ? t('lp_destinationReplaceHint') : t('lp_destinationHint')} onChange={(event) => change(event.target.value)} error={error} />
    {value.trim() && <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" icon={CheckCircleIcon} loading={checking.isPending} onClick={() => checking.mutate()}>{t('lp_check')}</Button>
      {check && (check.valid
        ? <span className="flex items-center gap-1 text-sm text-kumo-success"><CheckCircleIcon size={16} weight="fill" aria-hidden />{t('lp_checkOk')}</span>
        : <span className="flex items-center gap-1 text-sm text-kumo-danger"><WarningCircleIcon size={16} weight="fill" aria-hidden />{check.message || t('lp_checkBad')}</span>)}
      {checking.isError && <ErrorNotice error={checking.error} />}
    </div>}
    {check?.exists && <Banner size="sm" variant="alert" description={t('lp_destinationExists')} />}
    {needsChallenge && <div className="grid gap-3 rounded-lg p-3 ring ring-kumo-hairline">
      <div className="flex items-start gap-2">
        <ShieldCheckIcon size={18} className="mt-0.5 shrink-0 text-kumo-subtle" aria-hidden />
        <div className="grid gap-0.5">
          <span className="text-sm font-medium">{t('lp_ownershipTitle')}</span>
          <span className="text-xs text-kumo-subtle">{t('lp_ownershipHint')}</span>
        </div>
      </div>
      {verified
        ? <span className="flex items-center gap-1 text-sm text-kumo-success"><CheckCircleIcon size={16} weight="fill" aria-hidden />{t('lp_ownershipVerified')}</span>
        : <>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" loading={requesting.isPending} onClick={() => requesting.mutate()}>{challenge ? t('lp_ownershipAgain') : t('lp_ownershipRequest')}</Button>
            {challenge?.filename && <span className="flex min-w-0 items-center gap-1 text-sm">{t('lp_ownershipFile')}
              <code className="truncate font-mono text-xs">{challenge.filename}</code><CopyButton text={challenge.filename} size="xs" /></span>}
          </div>
          {challenge?.message && <p className="m-0 text-xs break-all text-kumo-subtle">{challenge.message}</p>}
          {requesting.isError && <ErrorNotice error={requesting.error} />}
          {challenge && <div className="flex flex-wrap items-start gap-2">
            <Input size="sm" className="min-w-0 flex-1 font-mono" aria-label={t('lp_ownershipToken')} placeholder={t('lp_ownershipToken')} value={token} autoComplete="off" spellCheck={false}
              onChange={(event) => { setToken(event.target.value); validating.reset(); }} />
            <Button size="sm" variant="primary" disabled={!token.trim()} loading={validating.isPending} onClick={() => validating.mutate()}>{t('lp_ownershipVerify')}</Button>
          </div>}
          {validating.data && !validating.data.valid && <p className="m-0 text-sm text-kumo-danger">{t('lp_ownershipWrong')}</p>}
          {validating.isError && <ErrorNotice error={validating.error} />}
        </>}
    </div>}
  </div>;
}

function JobDialog({ owner, job, onClose }: { owner: LogpushOwner; job?: LogpushJob; onClose: () => void }) {
  const { t } = useTranslation();
  const datasets = datasetsFor(owner.scope);
  const [step, setStep] = useState<Step>(job ? 'fields' : 'dataset');
  const [dataset, setDataset] = useState<string>(job?.dataset ?? datasets[0]!);
  const [name, setName] = useState(job?.name ?? '');
  const [fields, setFields] = useState<string[]>(job?.fields ?? []);
  const [destination, setDestination] = useState('');
  const [verified, setVerified] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [filter, setFilter] = useState(job?.filter ?? '');
  const [outputType, setOutputType] = useState(job?.outputType ?? '');
  const [timestampFormat, setTimestampFormat] = useState(job?.timestampFormat ?? '');
  const [sampleRate, setSampleRate] = useState(job?.sampleRate != null ? String(job.sampleRate) : '');
  const [maxSeconds, setMaxSeconds] = useState(job?.maxUploadIntervalSeconds ? String(job.maxUploadIntervalSeconds) : '');
  const [maxMb, setMaxMb] = useState(job?.maxUploadBytes ? String(job.maxUploadBytes / 1_000_000) : '');
  const [maxRecords, setMaxRecords] = useState(job?.maxUploadRecords ? String(job.maxUploadRecords) : '');
  const [advanced, setAdvanced] = useState(Boolean(job?.filter || job?.sampleRate || job?.maxUploadBytes || job?.maxUploadRecords));
  const pickFields = useMemo(() => setFields, []);

  const options = {
    ...(filter.trim() ? { filter: filter.trim() } : {}),
    ...(outputType ? { outputType: outputType as 'ndjson' | 'csv' } : {}),
    ...(timestampFormat ? { timestampFormat: timestampFormat as CreateLogpushJobInput['timestampFormat'] } : {}),
    ...(sampleRate.trim() ? { sampleRate: Number(sampleRate) } : {}),
    ...(maxSeconds.trim() ? { maxUploadIntervalSeconds: numberOrUndefined(maxSeconds) } : {}),
    ...(maxMb.trim() ? { maxUploadBytes: Math.round(Number(maxMb) * 1_000_000) } : {}),
    ...(maxRecords.trim() ? { maxUploadRecords: numberOrUndefined(maxRecords) } : {}),
  };
  const createValues: CreateLogpushJobInput = {
    dataset: dataset as CreateLogpushJobInput['dataset'], destination, fields, enabled,
    ...(name.trim() ? { name } : {}), ...(verified ? { ownershipChallenge: verified } : {}), ...options,
  };
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const editValues: UpdateLogpushJobInput = job ? {
    ...(name.trim() !== (job.name ?? '') ? { name: name.trim() } : {}),
    ...(!same([...fields].sort(), [...job.fields].sort()) ? { fields } : {}),
    ...(destination.trim() ? { destination, ...(verified ? { ownershipChallenge: verified } : {}) } : {}),
    ...(filter.trim() !== (job.filter ?? '') ? { filter: filter.trim() } : {}),
    ...(outputType && outputType !== job.outputType ? { outputType: outputType as 'ndjson' | 'csv' } : {}),
    ...(timestampFormat && timestampFormat !== job.timestampFormat ? { timestampFormat: timestampFormat as CreateLogpushJobInput['timestampFormat'] } : {}),
    ...(sampleRate.trim() && Number(sampleRate) !== job.sampleRate ? { sampleRate: Number(sampleRate) } : {}),
    ...(numberOrUndefined(maxSeconds) !== undefined && numberOrUndefined(maxSeconds) !== job.maxUploadIntervalSeconds ? { maxUploadIntervalSeconds: numberOrUndefined(maxSeconds) } : {}),
    ...(maxMb.trim() && Math.round(Number(maxMb) * 1_000_000) !== job.maxUploadBytes ? { maxUploadBytes: Math.round(Number(maxMb) * 1_000_000) } : {}),
    ...(numberOrUndefined(maxRecords) !== undefined && numberOrUndefined(maxRecords) !== job.maxUploadRecords ? { maxUploadRecords: numberOrUndefined(maxRecords) } : {}),
  } : {};

  const save = useMutation({
    mutationFn: async () => (job ? (await logpushApi.update(owner, job.id, editValues)).job : (await logpushApi.create(owner, createValues)).job),
    onSuccess: async (saved) => {
      notify.success(job ? t('saved') : t('lp_created', { name: saved.name ?? saved.dataset }), job ? (saved.name ?? saved.dataset) : t('lp_createdHint'));
      onClose();
      await queryClient.invalidateQueries({ queryKey: logpushKeys.jobs(owner) });
    },
  });
  const createCheck = useFormCheck(CreateLogpushJobSchema, createValues, job ? undefined : save.error);
  const editCheck = useFormCheck(UpdateLogpushJobSchema, editValues, job ? save.error : undefined, {
    fields: ['name', 'fields', 'destination', 'ownershipChallenge', 'filter', 'outputType', 'timestampFormat', 'sampleRate', 'maxUploadBytes', 'maxUploadIntervalSeconds', 'maxUploadRecords'],
  });
  const check = job ? editCheck : createCheck;
  const challengeMissing = Boolean(destination.trim()) && needsOwnershipChallenge(destination.trim()) && !verified;
  const dirty = job ? Object.keys(editValues).length > 0 : Boolean(destination.trim() || name.trim());
  const at = STEPS.indexOf(step);
  const canNext = step === 'dataset' ? Boolean(dataset) : step === 'fields' ? fields.length > 0 : true;

  function submit(event: { preventDefault: () => void }) {
    event.preventDefault();
    if (step !== 'destination') { if (canNext) setStep(STEPS[at + 1]!); return; }
    if (challengeMissing) return;
    if (job && !Object.keys(editValues).length) { onClose(); return; }
    check.submit(() => save.mutate())(event);
  }

  return <Modal size="xl" title={job ? t('lp_editTitle', { name: job.name ?? `#${job.id}` }) : t('lp_createTitle')}
    description={t(owner.scope === 'zone' ? 'lp_createHintZone' : 'lp_createHintAccount')} onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={submit}>
      <ol className="m-0 grid list-none grid-cols-3 gap-2 p-0" aria-label={t('lp_steps')}>
        {STEPS.map((item, index) => <li key={item}>
          <button type="button" disabled={(job && item === 'dataset') || (index > at && !(index === at + 1 && canNext))}
            aria-current={item === step ? 'step' : undefined} onClick={() => setStep(item)}
            className={'flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm ring ring-kumo-hairline enabled:cursor-pointer disabled:opacity-60 '
              + (item === step ? 'bg-kumo-tint font-medium' : '')}>
            <span className={'grid size-5 shrink-0 place-items-center rounded-full text-xs tabular-nums ' + (index < at ? 'bg-kumo-success text-white' : 'bg-kumo-fill')}>{index + 1}</span>
            <span className="truncate">{t('lp_step_' + item)}</span>
          </button>
        </li>)}
      </ol>

      {step === 'dataset' && <div className="grid gap-4">
        <Select label={t('lp_dataset')} value={dataset} onChange={(value) => { setDataset(value); setFields([]); }} description={t('lp_datasetHint')}
          options={datasets.map((value) => ({ value, label: `${t('lp_ds_' + value, { defaultValue: value })} · ${value}` }))} />
        <Input label={t('lp_name')} value={name} autoComplete="off" spellCheck={false} placeholder={`${dataset.replaceAll('_', '-')}-to-r2`}
          description={t('lp_nameHint')} onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      </div>}

      {step === 'fields' && <div className="grid gap-2">
        <p className="m-0 text-sm text-kumo-subtle">{t('lp_fieldsHint', { dataset: t('lp_ds_' + dataset, { defaultValue: dataset }) })}</p>
        <FieldPicker owner={owner} dataset={dataset} selected={fields} onChange={pickFields} prefill={!job} />
        {check.error('fields') && <p className="m-0 text-sm text-kumo-danger">{check.error('fields')}</p>}
      </div>}

      {step === 'destination' && <div className="grid gap-4">
        {job && <div className="grid gap-1">
          <span className="text-sm font-medium">{t('lp_destinationCurrent')}</span>
          <code className="rounded-lg bg-kumo-tint px-3 py-2 font-mono text-xs break-all">{job.destination}</code>
        </div>}
        <DestinationField owner={owner} value={destination} onChange={setDestination} error={check.error('destination')}
          verified={verified} onVerified={setVerified} optional={Boolean(job)} />
        {challengeMissing && <p className="m-0 text-sm text-kumo-warning">{t('lp_ownershipNeeded')}</p>}
        <Collapsible.Root open={advanced} onOpenChange={setAdvanced} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
          <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
            {t('lp_advanced')}
            <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (advanced ? 'rotate-180' : '')} />
          </Collapsible.Trigger>
          <Collapsible.Panel className="grid gap-4 pt-3">
            <InputArea label={t('lp_filter')} className="fh-mono text-xs leading-5" rows={3} spellCheck={false} value={filter}
              placeholder='{"where":{"key":"EdgeResponseStatus","operator":"geq","value":500}}' description={t('lp_filterHint')}
              onChange={(event) => setFilter(event.target.value)} error={check.error('filter')} />
            <div className="grid gap-4 sm:grid-cols-3">
              <Select label={t('lp_outputType')} value={outputType} onChange={setOutputType}
                options={[{ value: '', label: t('lp_default') }, ...LOGPUSH_OUTPUT_TYPES.map((value) => ({ value, label: value.toUpperCase() }))]} />
              <Select label={t('lp_timestamps')} value={timestampFormat} onChange={setTimestampFormat}
                options={[{ value: '', label: t('lp_default') }, ...LOGPUSH_TIMESTAMP_FORMATS.map((value) => ({ value, label: value }))]} />
              <Input label={t('lp_sampleRate')} inputMode="decimal" value={sampleRate} placeholder="1" description={t('lp_sampleRateHint')}
                onChange={(event) => setSampleRate(event.target.value)} {...check.field('sampleRate')} />
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <Input label={t('lp_maxSeconds')} inputMode="numeric" value={maxSeconds} placeholder="30–300" onChange={(event) => setMaxSeconds(event.target.value)} {...check.field('maxUploadIntervalSeconds')} />
              <Input label={t('lp_maxMb')} inputMode="decimal" value={maxMb} placeholder="5–1000" onChange={(event) => setMaxMb(event.target.value)} {...check.field('maxUploadBytes')} />
              <Input label={t('lp_maxRecords')} inputMode="numeric" value={maxRecords} placeholder="1000–1000000" onChange={(event) => setMaxRecords(event.target.value)} {...check.field('maxUploadRecords')} />
            </div>
            <p className="m-0 -mt-2 text-xs text-kumo-subtle">{t('lp_batchHint')}</p>
          </Collapsible.Panel>
        </Collapsible.Root>
        {!job && <Switch size="sm" label={t('lp_enableNow')} checked={enabled} onCheckedChange={setEnabled} />}
        <ErrorNotice error={save.error} fields={check.shownAt} />
      </div>}

      <div className="flex items-center justify-between gap-2">
        <Button icon={ArrowLeftIcon} variant="ghost" disabled={at === 0 || (job && at === 1) || save.isPending} onClick={() => setStep(STEPS[at - 1]!)}>{t('lp_back')}</Button>
        <span className="flex gap-2">
          <Button onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
          {step === 'destination'
            ? <Button type="submit" variant="primary" loading={save.isPending} disabled={challengeMissing || (!job && !destination.trim())}>{job ? t('save') : t('lp_create')}</Button>
            : <Button type="submit" variant="primary" icon={ArrowRightIcon} disabled={!canNext}>{t('lp_next')}</Button>}
        </span>
      </div>
    </form>
  </Modal>;
}

// =======================================================================================
// The list
// =======================================================================================

/** Logpush jobs of a zone or an account. `plan` (zones) explains an unavailable list with the plan it needs. */
export function LogpushJobsPanel({ owner, plan, creating, onCreating }: {
  owner: LogpushOwner;
  plan?: PlanTier | null;
  /** The page header's create button, when the page has one. */
  creating?: boolean;
  onCreating?: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const write = LOGPUSH_WRITE[owner.scope];
  const canWrite = useCan(write);
  const key = logpushKeys.jobs(owner);
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => logpushApi.list(owner, signal) });
  const [dialog, setDialog] = useState<{ job?: LogpushJob } | null>(null);
  const open = creating && list.data?.available ? {} : dialog;
  const close = () => { onCreating?.(false); setDialog(null); };
  const toggle = useMutation(optimistic(key, (data: LogpushJobList, v: { job: LogpushJob; enabled: boolean }) => (data.available ? {
    ...data, jobs: data.jobs.map((job) => (job.id === v.job.id ? { ...job, enabled: v.enabled } : job)),
  } : data), {
    mutationFn: (v) => logpushApi.update(owner, v.job.id, { enabled: v.enabled }),
    onSuccess: (_, v) => notify.success(v.enabled ? t('lp_enabled', { name: v.job.name ?? v.job.dataset }) : t('lp_disabled', { name: v.job.name ?? v.job.dataset })),
  }));
  const remove = (job: LogpushJob) => deleteWithUndo<LogpushJobList>({
    queryKey: key,
    hide: (data) => (data.available ? { ...data, jobs: data.jobs.filter((item) => item.id !== job.id) } : data),
    message: t('ux_deleted', { name: job.name ?? `${job.dataset} #${job.id}` }),
    commit: () => logpushApi.remove(owner, job.id),
  });

  const data = list.data;
  const jobs = data?.available ? data.jobs : [];
  const failing = jobs.filter((job) => job.enabled && logpushFailing(job));
  const createButton = canWrite && data?.available ? <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setDialog({})}>{t('lp_create')}</Button> : null;
  const columns: TableColumn[] = [
    { header: t('lp_job') },
    { header: t('lp_destination') },
    { header: t('status'), width: '11rem' },
    { header: t('lp_batch'), width: '10rem' },
    { header: t('enabled'), width: '6rem' },
    { header: <span className="sr-only">{t('moreActions')}</span>, width: '3.5rem' },
  ];

  return <Panel title={<span className="inline-flex items-center gap-2"><TrayArrowUpIcon size={16} aria-hidden />{t('lp_title')}</span>}
    description={t(owner.scope === 'zone' ? 'lp_descriptionZone' : 'lp_descriptionAccount')}
    actions={!onCreating && jobs.length > 0 ? createButton : null}>
    {list.isError ? <PanelError error={list.error} retry={() => void list.refetch()} />
      : data && !data.available
        ? (owner.scope === 'zone' && plan && plan !== 'enterprise'
          ? <PlanLocked need="enterprise" current={plan} title={t('lp_planTitle')} description={t('lp_planDescription')} />
          : <EmptyState compact icon={LockSimpleIcon} title={t('lp_unavailable')} description={<>{t('lp_unavailableHint')}<span className="mt-2 block font-mono text-xs">{data.reason}</span></>} />)
        : <>
          {failing.length > 0 && <div className="px-4 pb-3"><Banner size="sm" variant="error" title={t('lp_failingTitle', { count: failing.length })}
            description={t('lp_failingHint')} /></div>}
          <DataTable label={t('lp_title')} columns={columns} loading={list.isPending} minWidth="56rem"
            empty={!list.isPending && jobs.length === 0 && <EmptyState compact icon={TrayArrowUpIcon} title={t('lp_none')}
              description={t(owner.scope === 'zone' ? 'lp_noneHintZone' : 'lp_noneHintAccount')} action={onCreating ? null : createButton} />}>
            {jobs.map((job) => <Table.Row key={job.id}>
              <Table.Cell>
                <div className="grid min-w-0 gap-0.5">
                  <span className="truncate font-medium">{job.name ?? `#${job.id}`}</span>
                  <span className="truncate text-xs text-kumo-subtle">{t('lp_ds_' + job.dataset, { defaultValue: job.dataset })} · {t('lp_fieldsN', { count: job.fields.length })}</span>
                  {job.errorMessage && logpushFailing(job) && <span className="text-xs break-words text-kumo-danger">{job.errorMessage}</span>}
                </div>
              </Table.Cell>
              <Table.Cell>
                <div className="flex min-w-0 items-center gap-2">
                  {job.destinationType && <Badge variant="outline">{t('lp_dest_' + job.destinationType)}</Badge>}
                  <code className="min-w-0 truncate font-mono text-xs" title={job.destination}>{job.destination}</code>
                </div>
              </Table.Cell>
              <Table.Cell><Health job={job} /></Table.Cell>
              <Table.Cell><span className="text-xs text-kumo-subtle">{batchText(t, job)}</span></Table.Cell>
              <Table.Cell><Switch aria-label={t('lp_toggle', { name: job.name ?? job.dataset })} checked={job.enabled} disabled={!canWrite}
                onCheckedChange={(enabled) => toggle.mutate({ job, enabled })} /></Table.Cell>
              <Table.Cell><RowActions actions={[
                canWrite && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setDialog({ job }) },
                canWrite && { label: t('lp_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(job) },
              ]} /></Table.Cell>
            </Table.Row>)}
          </DataTable>
          <ReadOnlyNote needs={write} className="px-4 py-3" />
        </>}
    {open && canWrite && <JobDialog owner={owner} job={open.job} onClose={close} />}
  </Panel>;
}
