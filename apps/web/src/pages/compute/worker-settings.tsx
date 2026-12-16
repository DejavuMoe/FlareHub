import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { TagInput } from '@cloudflare/kumo/components/tag-input';
import { FloppyDiskIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { CompatDateField, CompatFlagsField, Trunc, useCanWriteCompute, VarTypeBadge, VarValue } from '../../components/compute-ui';
import { Panel, PanelError, RowActions, SkeletonBlock, SkeletonRows } from '../../components/layout';
import { Confirm, ErrorNotice, FormActions, Modal, Select } from '../../components/ui';
import { UnsavedChangesGuard } from '../../components/unsaved';
import { SettingRow } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import {
  computeApi, computeKeys, invalidateWorker, type ComputeWorker, type SafeBinding, type UsageModel, type WorkerSettingsDetail,
  type WorkerSettingsPatch,
} from '../../lib/api-compute';
import { notify } from '../../lib/toast';
import { DataTable } from '../../components/data-table';

const VAR_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
type VarKind = 'plain_text' | 'json' | 'secret_text';

const isVarBinding = (b: SafeBinding) => b.type === 'plain_text' || b.type === 'json' || Boolean(b.redacted);

function useSettingsMutation<T>(accountId: string, name: string, fn: (input: T) => Promise<unknown>, success: string, onDone?: () => void) {
  return useMutation({
    mutationFn: fn,
    onSuccess: (result) => {
      if (result && typeof result === 'object' && 'scriptName' in result) {
        queryClient.setQueryData(computeKeys.worker(accountId, name, 'settings'), result);
      }
      void invalidateWorker(accountId, name);
      void queryClient.invalidateQueries({ queryKey: computeKeys.workers(accountId) });
      notify.success(success);
      onDone?.();
    },
  });
}

// =======================================================================================
// Variables & secrets
// =======================================================================================

function VariableDialog({ accountId, name, existing, taken, onClose }: {
  accountId: string;
  name: string;
  /** Binding being edited; null when adding. */
  existing: SafeBinding | null;
  taken: string[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const initialKind: VarKind = existing ? (existing.redacted ? 'secret_text' : (existing.type as VarKind)) : 'plain_text';
  const [kind, setKind] = useState<VarKind>(initialKind);
  const [varName, setVarName] = useState(existing?.name ?? '');
  const initialValue = existing && !existing.redacted
    ? existing.type === 'json' ? JSON.stringify(existing.json, null, 2) : String(existing.text ?? '') : '';
  const [value, setValue] = useState(initialValue);
  const trimmed = varName.trim();
  const nameError = trimmed && !VAR_NAME.test(trimmed) ? t('cmp_varNameInvalid')
    : !existing && taken.includes(trimmed) ? t('cmp_varNameTaken') : undefined;
  let jsonError: string | undefined;
  if (kind === 'json' && value.trim()) {
    try { JSON.parse(value); } catch { jsonError = t('cmp_jsonInvalid'); }
  }
  const save = useSettingsMutation(accountId, name, async () => {
    if (kind === 'secret_text') return computeApi.putSecret(accountId, name, { name: trimmed, value });
    return computeApi.putVar(accountId, name, trimmed, { type: kind, value });
  }, t(existing ? 'cmp_varUpdated' : 'cmp_varAdded', { name: trimmed }), onClose);
  // Switching between a variable and a secret would need a delete + create; keep the family fixed when editing.
  const kindOptions = [
    { value: 'plain_text', label: t('cmp_typePlain'), disabled: Boolean(existing?.redacted) },
    { value: 'json', label: 'JSON', disabled: Boolean(existing?.redacted) },
    { value: 'secret_text', label: t('cmp_typeSecret'), disabled: Boolean(existing && !existing.redacted) },
  ];
  const invalid = !trimmed || Boolean(nameError) || Boolean(jsonError) || (kind === 'secret_text' && !value) || (kind === 'json' && !value.trim());
  return <Modal title={t(existing ? 'cmp_editVariable' : 'cmp_addVariable')} description={t('cmp_variableDialogHelp')} size="xl"
    busy={save.isPending} onClose={onClose}>
    <form className="grid gap-4" onSubmit={(event: FormEvent) => { event.preventDefault(); if (!invalid) save.mutate(undefined); }}>
      <div className="grid gap-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
        <Select label={t('cmp_type')} value={kind} onChange={(next) => setKind(next as VarKind)} options={kindOptions} />
        <Input label={t('name')} value={varName} required disabled={Boolean(existing)} autoComplete="off" spellCheck={false} maxLength={128}
          placeholder="API_HOST" onChange={(event) => setVarName(event.target.value)} error={nameError}
          description={t('cmp_varNameHelp')} />
      </div>
      {kind === 'secret_text'
        ? <SensitiveInput label={t('value')} value={value} onValueChange={setValue} autoComplete="new-password"
          description={existing ? t('cmp_secretReplaceHelp') : t('cmp_secretHelp')} />
        : kind === 'json'
          ? <InputArea label={t('value')} className="fh-mono min-h-40 text-xs" rows={8} value={value} spellCheck={false}
            onChange={(event) => setValue(event.target.value)} error={jsonError} description={t('cmp_jsonHelp')} />
          : <InputArea label={t('value')} className="fh-mono text-xs" rows={3} value={value} spellCheck={false}
            onChange={(event) => setValue(event.target.value)} description={t('cmp_plainHelp')} />}
      <ErrorNotice error={save.error} />
      <FormActions submit={t(existing ? 'save' : 'cmp_addVariable')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function VariablesPanel({ accountId, name, settings }: { accountId: string; name: string; settings: WorkerSettingsDetail }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [editing, setEditing] = useState<SafeBinding | 'new' | null>(null);
  const [deleting, setDeleting] = useState<SafeBinding | null>(null);
  const rows = settings.bindings.filter(isVarBinding);
  const remove = useSettingsMutation(accountId, name, (binding: SafeBinding) => binding.redacted
    ? computeApi.deleteSecret(accountId, name, binding.name)
    : computeApi.deleteVar(accountId, name, binding.name), t('cmp_varDeleted', { name: deleting?.name ?? '' }), () => setDeleting(null));
  return <Panel title={t('cmp_varsAndSecrets')} description={t('cmp_varsAndSecretsHelp')}
    actions={canWrite && <Button size="sm" icon={PlusIcon} onClick={() => setEditing('new')}>{t('cmp_addVariable')}</Button>}>
    <DataTable label={t('cmp_varsAndSecrets')} minWidth="40rem" columns={[
      { header: t('name'), width: '30%' },
      { header: t('cmp_type'), width: '8.5rem' },
      { header: t('value') },
      { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
    ]} empty={rows.length ? undefined : t('cmp_noVariables')}>
      {rows.map((binding) => <Table.Row key={binding.name}>
        <Table.Cell><Trunc mono>{binding.name}</Trunc></Table.Cell>
        <Table.Cell><VarTypeBadge type={binding.type} /></Table.Cell>
        <Table.Cell><VarValue secret={Boolean(binding.redacted)} value={binding.type === 'json' ? binding.json : binding.text} /></Table.Cell>
        <Table.Cell className="text-right">
          <RowActions actions={canWrite ? [
            binding.type !== 'secret_key' && { label: t(binding.redacted ? 'cmp_rotateSecret' : 'edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(binding) },
            { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => { remove.reset(); setDeleting(binding); } },
          ] : []} />
        </Table.Cell>
      </Table.Row>)}
    </DataTable>
    {editing && <VariableDialog accountId={accountId} name={name} existing={editing === 'new' ? null : editing}
      taken={settings.bindings.map((b) => b.name)} onClose={() => setEditing(null)} />}
    {deleting && <Confirm title={t('cmp_deleteVariableTitle', { name: deleting.name })}
      description={t(deleting.redacted ? 'cmp_deleteSecretDescription' : 'cmp_deleteVariableDescription')}
      action={t('delete')} busy={remove.isPending} error={remove.error} onClose={() => setDeleting(null)} onConfirm={() => remove.mutate(deleting)} />}
  </Panel>;
}

function bindingTarget(binding: SafeBinding): string {
  const keys = ['namespace_id', 'id', 'database_id', 'bucket_name', 'service', 'queue_name', 'index_name', 'class_name', 'dataset', 'workflow_name', 'namespace', 'certificate_id', 'pipeline'];
  const parts = keys.filter((k) => typeof binding[k] === 'string' && binding[k]).map((k) => `${k}=${String(binding[k])}`);
  return parts.join(' · ');
}

function BindingsPanel({ settings }: { settings: WorkerSettingsDetail }) {
  const { t } = useTranslation();
  const rows = settings.bindings.filter((b) => !isVarBinding(b));
  return <Panel title={t('cmp_bindings')} description={t('cmp_bindingsHelp')}>
    <DataTable label={t('cmp_bindings')} minWidth="40rem" columns={[
      { header: t('name'), width: '30%' },
      { header: t('cmp_type'), width: '14rem' },
      { header: t('cmp_target') },
    ]} empty={rows.length ? undefined : t('cmp_noBindings')}>
      {rows.map((binding) => <Table.Row key={binding.type + ':' + binding.name}>
        <Table.Cell><Trunc mono>{binding.name}</Trunc></Table.Cell>
        <Table.Cell><Badge variant="outline">{binding.type}</Badge></Table.Cell>
        <Table.Cell><Trunc mono>{bindingTarget(binding) || '—'}</Trunc></Table.Cell>
      </Table.Row>)}
    </DataTable>
  </Panel>;
}

// =======================================================================================
// Runtime & observability
// =======================================================================================

function RuntimePanel({ accountId, name, settings }: { accountId: string; name: string; settings: WorkerSettingsDetail }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const [date, setDate] = useState(settings.compatibilityDate ?? '');
  const [flags, setFlags] = useState<string[]>(settings.compatibilityFlags);
  const [usage, setUsage] = useState(settings.usageModel ?? 'standard');
  const patch: WorkerSettingsPatch = {};
  if (date && date !== (settings.compatibilityDate ?? '')) patch.compatibilityDate = date;
  if (flags.join(',') !== settings.compatibilityFlags.join(',')) patch.compatibilityFlags = flags;
  if (usage !== (settings.usageModel ?? 'standard')) patch.usageModel = usage as UsageModel;
  const dirty = Object.keys(patch).length > 0;
  const save = useSettingsMutation(accountId, name, () => computeApi.updateSettings(accountId, name, patch), t('cmp_runtimeSaved'));
  return <Panel title={t('cmp_runtime')} description={t('cmp_runtimeHelp')}>
    <form className="grid gap-5 p-4" onSubmit={(event: FormEvent) => { event.preventDefault(); if (dirty) save.mutate(undefined); }}>
      <div className="grid gap-5 lg:grid-cols-2">
        <CompatDateField value={date} onChange={setDate} disabled={!canWrite} />
        <Select label={t('cmp_usageModel')} value={usage} onChange={setUsage} disabled={!canWrite}
          description={t('cmp_usageModelHelp')}
          options={(['standard', 'bundled', 'unbound'] as const).map((model) => ({ value: model, label: t('cmp_usage_' + model) }))} />
      </div>
      <CompatFlagsField value={flags} onChange={setFlags} disabled={!canWrite} />
      <ErrorNotice error={save.error} />
      {canWrite && <div className="flex items-center justify-end gap-2">
        <Button type="button" disabled={!dirty || save.isPending} onClick={() => {
          setDate(settings.compatibilityDate ?? ''); setFlags(settings.compatibilityFlags); setUsage(settings.usageModel ?? 'standard');
        }}>{t('cmp_discard')}</Button>
        <Button type="submit" variant="primary" icon={FloppyDiskIcon} loading={save.isPending} disabled={!dirty}>{t('cmp_saveAndDeploy')}</Button>
      </div>}
    </form>
    <UnsavedChangesGuard dirty={dirty} busy={save.isPending} />
  </Panel>;
}

function observabilityOf(settings: WorkerSettingsDetail) {
  const o = (settings.observability && typeof settings.observability === 'object' ? settings.observability : {}) as Record<string, unknown>;
  const rate = typeof o.head_sampling_rate === 'number' ? o.head_sampling_rate : 1;
  return { enabled: o.enabled === true, percent: String(Math.round(rate * 1000) / 10) };
}

function tailConsumersOf(settings: WorkerSettingsDetail): string[] {
  return (Array.isArray(settings.tailConsumers) ? settings.tailConsumers : [])
    .map((c) => (c && typeof c === 'object' ? (c as Record<string, unknown>).service : null))
    .filter((s): s is string => typeof s === 'string');
}

function ObservabilityPanel({ accountId, name, settings, workers }: {
  accountId: string;
  name: string;
  settings: WorkerSettingsDetail;
  workers: ComputeWorker[];
}) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const initial = observabilityOf(settings);
  const [logs, setLogs] = useState(initial.enabled);
  const [percent, setPercent] = useState(initial.percent);
  const [logpush, setLogpush] = useState(settings.logpush === true);
  const [tails, setTails] = useState<string[]>(tailConsumersOf(settings));
  const known = new Set(workers.map((w) => w.id).filter((id) => id !== name));
  const rate = Number(percent);
  const rateInvalid = !Number.isFinite(rate) || rate < 0 || rate > 100;
  const patch: WorkerSettingsPatch = {};
  if (logs !== initial.enabled || (logs && percent !== initial.percent)) {
    patch.observability = { enabled: logs, ...(logs && !rateInvalid ? { headSamplingRate: rate / 100 } : {}) };
  }
  if (logpush !== (settings.logpush === true)) patch.logpush = logpush;
  if (tails.join(',') !== tailConsumersOf(settings).join(',')) patch.tailConsumers = tails;
  const dirty = Object.keys(patch).length > 0;
  const save = useSettingsMutation(accountId, name, () => computeApi.updateSettings(accountId, name, patch), t('cmp_observabilitySaved'));
  return <Panel title={t('cmp_observability')} description={t('cmp_observabilityHelp')}>
    <form onSubmit={(event: FormEvent) => { event.preventDefault(); if (dirty && !rateInvalid) save.mutate(undefined); }}>
      <SettingRow label={t('cmp_workersLogs')} description={t('cmp_workersLogsHelp')}>
        <Switch aria-label={t('cmp_workersLogs')} checked={logs} disabled={!canWrite} onCheckedChange={setLogs} />
      </SettingRow>
      <SettingRow label={t('cmp_samplingRate')} description={t('cmp_samplingRateHelp')}>
        <div className="w-32">
          <Input type="number" size="sm" min={0} max={100} step={0.1} value={percent} disabled={!canWrite || !logs} aria-label={t('cmp_samplingRate')}
            onChange={(event) => setPercent(event.target.value)} error={rateInvalid ? t('cmp_samplingRateInvalid') : undefined} />
        </div>
        <span className="text-sm text-kumo-subtle">%</span>
      </SettingRow>
      <SettingRow label={t('cmp_logpush')} description={t('cmp_logpushHelp')}>
        <Switch aria-label={t('cmp_logpush')} checked={logpush} disabled={!canWrite} onCheckedChange={setLogpush} />
      </SettingRow>
      <div className="border-b border-kumo-hairline px-4 py-3.5 last:border-b-0">
        <TagInput label={t('cmp_tailConsumers')} description={t('cmp_tailConsumersHelp')} value={tails} onValueChange={setTails}
          disabled={!canWrite} readOnly={!canWrite} placeholder={t('cmp_tailConsumersPlaceholder')}
          validateValue={(value) => known.has(value)}
          labels={{ input: t('cmp_tailConsumers'), removeValue: (value) => t('cmp_removeFlag', { flag: value }), invalidValue: (value) => t('cmp_unknownWorker', { name: value }) }} />
      </div>
      {(save.error != null || canWrite) && <div className="grid gap-3 p-4">
        <ErrorNotice error={save.error} />
        {canWrite && <div className="flex justify-end">
          <Button type="submit" variant="primary" icon={FloppyDiskIcon} loading={save.isPending} disabled={!dirty || rateInvalid}>{t('save')}</Button>
        </div>}
      </div>}
    </form>
    <UnsavedChangesGuard dirty={dirty} busy={save.isPending} />
  </Panel>;
}

// =======================================================================================
// Tab
// =======================================================================================

export function WorkerSettingsTab({ accountId, name, workers }: { accountId: string; name: string; workers: ComputeWorker[] }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const settings = useQuery({
    queryKey: computeKeys.worker(accountId, name, 'settings'),
    queryFn: ({ signal }) => computeApi.settings(accountId, name, signal),
  });
  if (settings.isPending) {
    return <div className="grid gap-4">
      <Panel title={t('cmp_varsAndSecrets')}><SkeletonRows rows={3} columns={3} /></Panel>
      <Panel title={t('cmp_runtime')}><div className="p-4"><SkeletonBlock className="h-40" /></div></Panel>
    </div>;
  }
  if (settings.isError) return <Panel title={t('cmp_tabSettings')}><PanelError error={settings.error} retry={() => void settings.refetch()} /></Panel>;
  const data = settings.data;
  // Forms re-initialise when the saved settings change (not on background refetches with equal data).
  const stamp = JSON.stringify([data.compatibilityDate, data.compatibilityFlags, data.usageModel, data.logpush, data.observability, data.tailConsumers]);
  return <div className="grid gap-4">
    {!canWrite && <Banner variant="default" size="sm" description={t('cmp_readOnlyNotice')} />}
    <VariablesPanel accountId={accountId} name={name} settings={data} />
    <BindingsPanel settings={data} />
    <div className="grid gap-4 xl:grid-cols-2">
      <RuntimePanel key={'r' + stamp} accountId={accountId} name={name} settings={data} />
      <ObservabilityPanel key={'o' + stamp} accountId={accountId} name={name} settings={data} workers={workers} />
    </div>
  </div>;
}
