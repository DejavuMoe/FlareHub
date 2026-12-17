import {
  EDITABLE_BINDING_TYPES, SINGLETON_BINDING_TYPES, VARIABLE_BINDING_TYPES, WORKER_R2_JURISDICTIONS, WorkerBindingInputSchema,
  type BindingResourceSection, type EditableBindingType, type WorkerBindingInput,
} from '@flarehub/shared';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { SensitiveInput } from '@cloudflare/kumo/components/sensitive-input';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowSquareOutIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Trunc, useCanWriteCompute } from '../../components/compute-ui';
import { DataTable } from '../../components/data-table';
import { Panel, RowActions } from '../../components/layout';
import { ErrorNotice, FormActions, Modal, Select, type SelectOption } from '../../components/ui';
import { queryClient } from '../../lib/api';
import { computeKeys, type SafeBinding, type WorkerSettingsDetail } from '../../lib/api-compute';
import { workerBindingApi, workerBindingKeys, type BindingResources } from '../../lib/api-worker-bindings';
import { useFormCheck } from '../../lib/form-check';
import { optimistic } from '../../lib/optimistic';
import { notify } from '../../lib/toast';
import { deleteWithUndo } from '../../lib/undo';
import { splitOf, useReleases } from './worker-versions';

// =======================================================================================
// Shared helpers
// =======================================================================================

const EDITABLE = new Set<string>(EDITABLE_BINDING_TYPES);
export const isVariableBinding = (b: SafeBinding) => VARIABLE_BINDING_TYPES.includes(b.type) || Boolean(b.redacted);
const s = (value: unknown) => (typeof value === 'string' ? value : '');

/** Resources a binding can point at; shared by the table (names for ids) and the dialog (pickers). */
export function useBindingResources(accountId: string, enabled = true) {
  return useQuery({
    queryKey: workerBindingKeys.resources(accountId),
    queryFn: ({ signal }) => workerBindingApi.resources(accountId, signal),
    staleTime: 60_000,
    enabled,
  });
}

/** The gradual deployment in progress, if any, as "#12 at 10% · #11 at 90%". */
function useRollout(accountId: string, name: string) {
  const { active, numberOf, label } = useReleases(accountId, name);
  const split = splitOf(active, numberOf);
  if (!split) return null;
  return [split.canary, split.stable].map((part) => `${label(part.versionId)} · ${part.percentage}%`).join(', ');
}

function RolloutWarning({ rollout }: { rollout: string | null }) {
  const { t } = useTranslation();
  if (!rollout) return null;
  return <Banner variant="alert" size="sm" title={t('wb_rolloutTitle')} description={t('wb_rolloutWarning', { split: rollout })} />;
}

const itemsOf = <T,>(section: BindingResourceSection<T> | undefined): T[] => (section?.available ? section.items : []);

// =======================================================================================
// Table
// =======================================================================================

function BindingTarget({ accountId, binding, resources }: { accountId: string; binding: SafeBinding; resources: BindingResources | undefined }) {
  const { t } = useTranslation();
  const muted = (text: ReactNode) => <span className="text-xs text-kumo-subtle">{text}</span>;
  switch (binding.type) {
    case 'kv_namespace': {
      const ns = itemsOf(resources?.kv).find((item) => item.id === binding.namespace_id);
      return <Trunc mono title={s(binding.namespace_id)}>{ns?.title ?? s(binding.namespace_id)}</Trunc>;
    }
    case 'd1': {
      const id = s(binding.id) || s(binding.database_id);
      return <Trunc mono title={id}>{itemsOf(resources?.d1).find((item) => item.id === id)?.name ?? id}</Trunc>;
    }
    case 'r2_bucket':
      return <span className="flex min-w-0 items-center gap-1.5"><Trunc mono>{s(binding.bucket_name)}</Trunc>
        {binding.jurisdiction ? <Badge variant="outline">{t('wb_jurisdiction_' + s(binding.jurisdiction), { defaultValue: s(binding.jurisdiction) })}</Badge> : null}</span>;
    case 'queue': {
      // The queue page selects by id; a queue FlareHub cannot list is linked by name.
      const queue = itemsOf(resources?.queues).find((item) => item.name === binding.queue_name);
      return <Link to="/queues" search={{ account: accountId, item: queue?.id ?? s(binding.queue_name) }}
        className="inline-flex min-w-0 items-center gap-1 font-mono text-sm text-kumo-link hover:underline" title={t('wb_viewBacklog')}>
        <span className="truncate">{s(binding.queue_name)}</span><ArrowSquareOutIcon size={12} aria-hidden className="shrink-0" />
      </Link>;
    }
    case 'durable_object_namespace': {
      const script = s(binding.script_name);
      const ns = itemsOf(resources?.durableObjects).find((item) => item.className === binding.class_name && (item.scriptName === script || !script));
      return <span className="flex min-w-0 items-center gap-1.5"><Trunc mono>{s(binding.class_name)}</Trunc>
        {muted(script ? t('wb_inWorker', { name: script }) : t('wb_thisWorker'))}
        {ns?.useSqlite ? <Badge variant="outline">SQLite</Badge> : null}</span>;
    }
    case 'service':
      return <span className="flex min-w-0 items-center gap-1.5">
        <Link to="/workers" search={{ account: accountId, item: s(binding.service) }} className="truncate font-mono text-sm text-kumo-link hover:underline">{s(binding.service)}</Link>
        {binding.entrypoint ? muted(t('wb_entrypointValue', { name: s(binding.entrypoint) })) : null}</span>;
    case 'hyperdrive':
      return <Trunc mono title={s(binding.id)}>{itemsOf(resources?.hyperdrive).find((item) => item.id === binding.id)?.name ?? s(binding.id)}</Trunc>;
    case 'vectorize':
      return <Trunc mono>{s(binding.index_name)}</Trunc>;
    case 'analytics_engine':
      return <Trunc mono>{s(binding.dataset)}</Trunc>;
    case 'secrets_store_secret': {
      const secret = itemsOf(resources?.secrets).find((item) => item.storeId === binding.store_id && item.name === binding.secret_name);
      return <span className="flex min-w-0 items-center gap-1.5"><Trunc mono>{s(binding.secret_name)}</Trunc>{secret ? muted(secret.storeName) : null}</span>;
    }
    case 'ai': case 'browser': case 'version_metadata':
      return muted(t('wb_noTarget'));
    default: {
      const keys = ['namespace_id', 'id', 'certificate_id', 'workflow_name', 'class_name', 'namespace', 'pipeline', 'part'];
      const text = keys.filter((k) => typeof binding[k] === 'string' && binding[k]).map((k) => `${k}=${String(binding[k])}`).join(' · ');
      return <Trunc mono>{text || '—'}</Trunc>;
    }
  }
}

/** What the optimistic row shows until Cloudflare answers. */
function toSafeBinding(input: WorkerBindingInput): SafeBinding {
  const v = input as Record<string, unknown>;
  const map: Record<string, Record<string, unknown>> = {
    kv_namespace: { namespace_id: v.namespaceId }, d1: { id: v.databaseId }, r2_bucket: { bucket_name: v.bucketName, ...(v.jurisdiction ? { jurisdiction: v.jurisdiction } : {}) },
    queue: { queue_name: v.queueName }, durable_object_namespace: { class_name: v.className, ...(v.scriptName ? { script_name: v.scriptName } : {}) },
    service: { service: v.service, ...(v.entrypoint ? { entrypoint: v.entrypoint } : {}) }, hyperdrive: { id: v.id }, vectorize: { index_name: v.indexName },
    analytics_engine: { dataset: v.dataset }, secrets_store_secret: { store_id: v.storeId, secret_name: v.secretName }, plain_text: { text: v.text },
  };
  if (input.type === 'secret_text') return { type: 'secret_text', name: input.name, redacted: true };
  if (input.type === 'json') {
    try {
      return { type: 'json', name: input.name, json: JSON.parse(input.json) };
    } catch {
      return { type: 'json', name: input.name };
    }
  }
  return { type: input.type, name: input.name, ...(map[input.type] ?? {}) };
}

export function BindingsPanel({ accountId, name, settings }: { accountId: string; name: string; settings: WorkerSettingsDetail }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteCompute();
  const resources = useBindingResources(accountId);
  const rollout = useRollout(accountId, name);
  const [editing, setEditing] = useState<SafeBinding | 'new' | null>(null);
  const rows = settings.bindings.filter((b) => !isVariableBinding(b));
  const remove = (binding: SafeBinding) => deleteWithUndo<WorkerSettingsDetail>({
    queryKey: workerBindingKeys.settings(accountId, name),
    hide: (data) => ({ ...data, bindings: data.bindings.filter((item) => item.name !== binding.name) }),
    commit: () => workerBindingApi.remove(accountId, name, binding.name),
    message: t('wb_removed', { name: binding.name }),
    invalidate: [computeKeys.worker(accountId, name), computeKeys.workers(accountId)],
  });
  return <Panel title={t('cmp_bindings')} description={t('wb_panelHelp')}
    actions={canWrite && <Button size="sm" icon={PlusIcon} onClick={() => setEditing('new')}>{t('wb_add')}</Button>}>
    {rollout && <div className="px-4 pt-3"><RolloutWarning rollout={rollout} /></div>}
    <DataTable label={t('cmp_bindings')} minWidth="44rem" columns={[
      { header: t('name'), width: '28%' },
      { header: t('cmp_type'), width: '13rem' },
      { header: t('cmp_target') },
      { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
    ]} empty={rows.length ? undefined : t('wb_empty')}>
      {rows.map((binding) => {
        const editable = EDITABLE.has(binding.type);
        return <Table.Row key={binding.type + ':' + binding.name}>
          <Table.Cell><Trunc mono>{binding.name}</Trunc></Table.Cell>
          <Table.Cell>
            <span className="flex items-center gap-1.5">
              <Badge variant="outline">{t('wb_type_' + binding.type, { defaultValue: binding.type })}</Badge>
              {!editable && <span className="text-xs text-kumo-subtle" title={t('wb_readOnlyTypeHelp')}>{t('wb_readOnlyType')}</span>}
            </span>
          </Table.Cell>
          <Table.Cell><BindingTarget accountId={accountId} binding={binding} resources={resources.data} /></Table.Cell>
          <Table.Cell className="text-right">
            <RowActions label={t('wb_actions', { name: binding.name })} actions={canWrite && editable ? [
              { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(binding) },
              { label: t('wb_remove'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(binding) },
            ] : []} />
          </Table.Cell>
        </Table.Row>;
      })}
    </DataTable>
    {editing && <BindingDialog accountId={accountId} name={name} existing={editing === 'new' ? null : editing} bindings={settings.bindings}
      rollout={rollout} onClose={() => setEditing(null)} />}
  </Panel>;
}

// =======================================================================================
// Dialog
// =======================================================================================

type Fields = Record<'namespaceId' | 'databaseId' | 'bucketName' | 'jurisdiction' | 'queueName' | 'className' | 'scriptName' | 'service'
  | 'entrypoint' | 'id' | 'indexName' | 'dataset' | 'storeId' | 'secretName' | 'text' | 'json', string>;

function fieldsOf(binding: SafeBinding | null): Fields {
  const b = binding ?? ({} as SafeBinding);
  return {
    namespaceId: s(b.namespace_id), databaseId: s(b.id) || s(b.database_id), bucketName: s(b.bucket_name), jurisdiction: s(b.jurisdiction),
    queueName: s(b.queue_name), className: s(b.class_name), scriptName: s(b.script_name), service: s(b.service), entrypoint: s(b.entrypoint),
    id: b.type === 'hyperdrive' ? s(b.id) : '', indexName: s(b.index_name), dataset: s(b.dataset), storeId: s(b.store_id), secretName: s(b.secret_name),
    text: b.type === 'plain_text' ? s(b.text) : '', json: b.type === 'json' && b.json !== undefined ? JSON.stringify(b.json, null, 2) : '',
  };
}

/** The request for the chosen type: only that type's fields (the schema is strict). */
function inputOf(type: EditableBindingType, name: string, previousName: string | undefined, f: Fields): WorkerBindingInput {
  const base = { name, ...(previousName ? { previousName } : {}) };
  switch (type) {
    case 'kv_namespace': return { ...base, type, namespaceId: f.namespaceId };
    case 'd1': return { ...base, type, databaseId: f.databaseId };
    case 'r2_bucket': return { ...base, type, bucketName: f.bucketName, ...(f.jurisdiction ? { jurisdiction: f.jurisdiction } : {}) } as WorkerBindingInput;
    case 'queue': return { ...base, type, queueName: f.queueName };
    case 'durable_object_namespace': return { ...base, type, className: f.className, ...(f.scriptName ? { scriptName: f.scriptName } : {}) };
    case 'service': return { ...base, type, service: f.service, ...(f.entrypoint ? { entrypoint: f.entrypoint } : {}) };
    case 'hyperdrive': return { ...base, type, id: f.id };
    case 'vectorize': return { ...base, type, indexName: f.indexName };
    case 'analytics_engine': return { ...base, type, dataset: f.dataset };
    case 'secrets_store_secret': return { ...base, type, storeId: f.storeId, secretName: f.secretName };
    case 'plain_text': return { ...base, type, text: f.text };
    case 'json': return { ...base, type, json: f.json };
    case 'secret_text': return { ...base, type, ...(f.text ? { text: f.text } : {}) };
    default: return { ...base, type };
  }
}

/**
 * A picker over the account's resources; a text field when the product cannot be read or has nothing to offer (an ID
 * from elsewhere still works). A current value that is not in the list stays selectable.
 */
function ResourceField({ label, section, value, onChange, options, error, description, placeholder, disabled }: {
  label: string;
  section: BindingResourceSection<unknown> | undefined;
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  error?: string;
  description?: ReactNode;
  placeholder?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  if (section && (!section.available || !options.length)) {
    const why = !section.available ? t('wb_pickerUnavailable', { message: section.message }) : t('wb_pickerEmpty');
    return <Input label={label} value={value} onChange={(event) => onChange(event.target.value)} spellCheck={false} autoComplete="off"
      placeholder={placeholder} error={error} aria-invalid={error ? true : undefined} disabled={disabled} description={why} />;
  }
  const list = value && !options.some((option) => option.value === value) ? [{ value, label: t('wb_notFound', { value }) }, ...options] : options;
  return <Select label={label} value={value} onChange={onChange} options={list} disabled={disabled || !section}
    placeholder={section ? t('wb_choose') : t('loading')} error={error} description={description} />;
}

const TYPE_ORDER: EditableBindingType[] = [
  'kv_namespace', 'd1', 'r2_bucket', 'queue', 'durable_object_namespace', 'service', 'hyperdrive', 'vectorize', 'ai', 'analytics_engine',
  'secrets_store_secret', 'browser', 'version_metadata', 'plain_text', 'json', 'secret_text',
];

function BindingDialog({ accountId, name, existing, bindings, rollout, onClose }: {
  accountId: string;
  name: string;
  /** Binding being edited; null when adding. */
  existing: SafeBinding | null;
  bindings: SafeBinding[];
  rollout: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const resources = useBindingResources(accountId);
  const r = resources.data;
  const present = new Set(bindings.map((b) => b.type));
  const [type, setType] = useState<EditableBindingType>((existing?.type as EditableBindingType | undefined) ?? 'kv_namespace');
  const [bindingName, setBindingName] = useState(existing?.name ?? '');
  const [f, setF] = useState<Fields>(() => fieldsOf(existing));
  const [customDo, setCustomDo] = useState(false);
  const set = (key: keyof Fields) => (value: string) => setF((prev) => ({ ...prev, [key]: value }));
  const taken = bindings.some((b) => b.name === bindingName.trim() && b.name !== existing?.name);

  const key = workerBindingKeys.settings(accountId, name);
  const save = useMutation(optimistic(key, (data: WorkerSettingsDetail, input: WorkerBindingInput) => {
    const next = toSafeBinding(input);
    const at = data.bindings.findIndex((b) => b.name === (input.previousName ?? input.name));
    const list = at >= 0 && input.previousName ? data.bindings.map((b, index) => (index === at ? next : b)) : [...data.bindings, next];
    return { ...data, bindings: list };
  }, {
    mutationFn: (input: WorkerBindingInput) => workerBindingApi.upsert(accountId, name, input),
    invalidate: [computeKeys.worker(accountId, name, 'versions'), computeKeys.worker(accountId, name, 'deployments'), computeKeys.workers(accountId)],
    // The dialog shows what went wrong next to the fields.
    silent: () => true,
    onSuccess: (result, input) => {
      queryClient.setQueryData(key, result);
      notify.success(t(existing ? 'wb_updated' : 'wb_added', { name: input.name, type: t('wb_type_' + input.type) }), t('wb_deployedHint'));
      onClose();
    },
  }));

  const input = inputOf(type, bindingName, existing?.name, f);
  const check = useFormCheck(WorkerBindingInputSchema, input, save.error, { fields: ['name', ...Object.keys(f), 'type'] });
  const nameError = check.error('name') ?? (taken ? t('cmp_varNameTaken') : undefined);

  const typeOptions = TYPE_ORDER.map((value) => ({
    value,
    label: t('wb_type_' + value),
    // One AI / Browser / version metadata binding is enough; the current one stays selectable while editing it.
    disabled: SINGLETON_BINDING_TYPES.includes(value) && present.has(value) && existing?.type !== value,
  }));
  const workers = itemsOf(r?.workers).map((w) => ({ value: w.name, label: w.name }));
  const doNamespaces = itemsOf(r?.durableObjects);
  const doChoice = customDo ? '__custom' : doNamespaces.find((ns) => ns.className === f.className && ns.scriptName === (f.scriptName || name))?.id ?? (f.className ? '__custom' : '');

  const fields = (() => {
    switch (type) {
      case 'kv_namespace':
        return <ResourceField label={t('wb_kvNamespace')} section={r?.kv} value={f.namespaceId} onChange={set('namespaceId')} error={check.error('namespaceId')}
          options={itemsOf(r?.kv).map((ns) => ({ value: ns.id, label: ns.title }))} placeholder="0f2ac74b498b48028cb68387c421e279" />;
      case 'd1':
        return <ResourceField label={t('wb_d1Database')} section={r?.d1} value={f.databaseId} onChange={set('databaseId')} error={check.error('databaseId')}
          options={itemsOf(r?.d1).map((db) => ({ value: db.id, label: db.name }))} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" />;
      case 'r2_bucket':
        return <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_12rem]">
          {/* FlareHub lists the buckets of the default jurisdiction; a bucket elsewhere is typed. */}
          {f.jurisdiction
            ? <Input label={t('wb_r2Bucket')} value={f.bucketName} onChange={(event) => set('bucketName')(event.target.value)} spellCheck={false} autoComplete="off" {...check.field('bucketName')} />
            : <ResourceField label={t('wb_r2Bucket')} section={r?.r2} value={f.bucketName} onChange={set('bucketName')} error={check.error('bucketName')}
              options={itemsOf(r?.r2).map((bucket) => ({ value: bucket.name, label: bucket.name }))} />}
          <Select label={t('wb_jurisdiction')} value={f.jurisdiction} onChange={set('jurisdiction')} description={t('wb_jurisdictionHelp')}
            options={[{ value: '', label: t('wb_jurisdiction_default') }, ...WORKER_R2_JURISDICTIONS.map((j) => ({ value: j, label: t('wb_jurisdiction_' + j) }))]} />
        </div>;
      case 'queue':
        return <ResourceField label={t('wb_queue')} section={r?.queues} value={f.queueName} onChange={set('queueName')} error={check.error('queueName')}
          options={itemsOf(r?.queues).map((queue) => ({ value: queue.name, label: queue.name }))} description={t('wb_queueHelp')} />;
      case 'durable_object_namespace':
        return <div className="grid gap-4">
          {r?.durableObjects.available && doNamespaces.length > 0 && <Select label={t('wb_doNamespace')} value={doChoice} placeholder={t('wb_choose')}
            onChange={(value) => {
              if (value === '__custom') { setCustomDo(true); return; }
              const ns = doNamespaces.find((item) => item.id === value);
              setCustomDo(false);
              setF((prev) => ({ ...prev, className: ns?.className ?? '', scriptName: ns?.scriptName && ns.scriptName !== name ? ns.scriptName : '' }));
            }}
            options={[...doNamespaces.map((ns) => ({ value: ns.id, label: `${ns.className ?? ns.name} · ${ns.scriptName ?? '—'}` })), { value: '__custom', label: t('wb_doOther') }]} />}
          {(doChoice === '__custom' || !doNamespaces.length || !r?.durableObjects.available) && <div className="grid gap-4 sm:grid-cols-2">
            <Input label={t('wb_className')} value={f.className} onChange={(event) => set('className')(event.target.value)} spellCheck={false} autoComplete="off"
              placeholder="ChatRoom" description={t('wb_classNameHelp')} {...check.field('className')} />
            <Select label={t('wb_doScript')} value={f.scriptName} onChange={set('scriptName')} description={t('wb_doScriptHelp')} error={check.error('scriptName')}
              options={[{ value: '', label: t('wb_thisWorkerOption', { name }) }, ...workers.filter((w) => w.value !== name)]} />
          </div>}
        </div>;
      case 'service':
        return <div className="grid gap-4 sm:grid-cols-2">
          <ResourceField label={t('wb_serviceWorker')} section={r?.workers} value={f.service} onChange={set('service')} error={check.error('service')} options={workers} />
          <Input label={t('wb_entrypoint')} value={f.entrypoint} onChange={(event) => set('entrypoint')(event.target.value)} spellCheck={false} autoComplete="off"
            placeholder={t('wb_entrypointPlaceholder')} description={t('wb_entrypointHelp')} {...check.field('entrypoint')} />
        </div>;
      case 'hyperdrive':
        return <ResourceField label={t('wb_hyperdrive')} section={r?.hyperdrive} value={f.id} onChange={set('id')} error={check.error('id')}
          options={itemsOf(r?.hyperdrive).map((config) => ({ value: config.id, label: config.name }))} />;
      case 'vectorize':
        return <ResourceField label={t('wb_vectorize')} section={r?.vectorize} value={f.indexName} onChange={set('indexName')} error={check.error('indexName')}
          options={itemsOf(r?.vectorize).map((index) => ({ value: index.name, label: index.name }))} />;
      case 'analytics_engine':
        return <Input label={t('wb_dataset')} value={f.dataset} onChange={(event) => set('dataset')(event.target.value)} spellCheck={false} autoComplete="off"
          placeholder="checkout_events" description={t('wb_datasetHelp')} {...check.field('dataset')} />;
      case 'secrets_store_secret': {
        const secrets = itemsOf(r?.secrets);
        const value = f.storeId && f.secretName ? `${f.storeId}/${f.secretName}` : '';
        return <ResourceField label={t('wb_storeSecret')} section={r?.secrets} value={value} error={check.error('storeId') ?? check.error('secretName')}
          onChange={(next) => {
            const at = next.indexOf('/');
            setF((prev) => ({ ...prev, storeId: at > 0 ? next.slice(0, at) : '', secretName: at > 0 ? next.slice(at + 1) : next }));
          }}
          options={secrets.map((secret) => ({ value: `${secret.storeId}/${secret.name}`, label: `${secret.name} · ${secret.storeName}` }))}
          description={t('wb_storeSecretHelp')} placeholder="store-id/SECRET_NAME" />;
      }
      case 'plain_text':
        return <InputArea label={t('value')} className="fh-mono text-xs" rows={3} value={f.text} spellCheck={false}
          onChange={(event) => set('text')(event.target.value)} description={t('cmp_plainHelp')} {...check.field('text')} />;
      case 'json':
        return <InputArea label={t('value')} className="fh-mono min-h-32 text-xs" rows={6} value={f.json} spellCheck={false}
          onChange={(event) => set('json')(event.target.value)} description={t('cmp_jsonHelp')} {...check.field('json')} />;
      case 'secret_text':
        return <SensitiveInput label={t('value')} value={f.text} onValueChange={set('text')} autoComplete="new-password"
          description={existing?.type === 'secret_text' ? t('wb_secretKeepHelp') : t('cmp_secretHelp')} {...check.field('text')} />;
      default:
        return null;
    }
  })();

  return <Modal title={t(existing ? 'wb_editTitle' : 'wb_addTitle', { name: existing?.name ?? name })} description={t('wb_dialogHelp')} size="xl"
    busy={save.isPending} onClose={onClose}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((data) => { if (!taken) save.mutate(data as WorkerBindingInput); })}>
      <RolloutWarning rollout={rollout} />
      <div className="grid gap-4 sm:grid-cols-[14rem_minmax(0,1fr)]">
        <Select label={t('cmp_type')} value={type} onChange={(next) => { setType(next as EditableBindingType); check.reset(); }} options={typeOptions}
          description={t('wb_typeHelp_' + type)} />
        <Input label={t('wb_bindingName')} value={bindingName} required autoComplete="off" spellCheck={false} maxLength={128} placeholder="MY_BINDING"
          onChange={(event) => setBindingName(event.target.value)} error={nameError} aria-invalid={nameError ? true : undefined}
          description={t('wb_bindingNameHelp', { name: bindingName.trim() || 'MY_BINDING' })} />
      </div>
      {fields}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t(existing ? 'wb_saveAndDeploy' : 'wb_addAndDeploy')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}
