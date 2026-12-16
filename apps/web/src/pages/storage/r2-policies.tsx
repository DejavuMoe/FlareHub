/**
 * R2 bucket policies: CORS (structured editor + raw JSON), object lifecycle rules and bucket lock rules.
 */
import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { TagInput } from '@cloudflare/kumo/components/tag-input';
import {
  ArrowCounterClockwiseIcon, ClockCountdownIcon, FloppyDiskIcon, LockKeyIcon, PencilSimpleIcon, PlusIcon, ShieldCheckIcon, ToggleLeftIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, Panel, PanelError, RowActions, Section, SkeletonRows } from '../../components/layout';
import { CodeField, Truncate, useCanWriteStorage } from '../../components/storage-ui';
import { Confirm, ErrorNotice, FormActions, Modal } from '../../components/ui';
import { UnsavedChangesGuard } from '../../components/unsaved';
import { CopyButton, Segmented } from '../../components/workbench-ui';
import { queryClient } from '../../lib/api';
import {
  R2_CORS_METHODS, encodeBucketRef, storageApi, storageKeys, type BucketRef, type R2AgeOrDate, type R2CorsRule, type R2LifecycleRule,
  type R2LockCondition, type R2LockRule,
} from '../../lib/api-storage';
import { notify } from '../../lib/toast';
import { Table } from '@cloudflare/kumo/components/table';
import { DataTable } from '../../components/data-table';

const DAY = 86400;

function days(seconds: number) {
  return Math.round((seconds / DAY) * 100) / 100;
}

/** `<input type="date">` value ⇄ ISO timestamp (midnight UTC). */
function dateInput(iso: string | undefined) {
  return iso ? iso.slice(0, 10) : '';
}
function isoFromDate(value: string) {
  return value ? new Date(value + 'T00:00:00Z').toISOString() : '';
}
function formatDate(iso: string, locale: string | undefined) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString(locale, { dateStyle: 'medium', timeZone: 'UTC' });
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : undefined;
}

// =======================================================================================
// CORS
// =======================================================================================

interface CorsDraft {
  uid: number;
  id: string;
  origins: string[];
  methods: string[];
  headers: string[];
  exposeHeaders: string[];
  maxAge: string;
}

let corsUid = 0;
function toCorsDraft(rule?: R2CorsRule): CorsDraft {
  return {
    uid: ++corsUid,
    id: rule?.id ?? '',
    origins: rule?.allowed.origins ?? [],
    methods: rule?.allowed.methods ?? ['GET'],
    headers: rule?.allowed.headers ?? [],
    exposeHeaders: rule?.exposeHeaders ?? [],
    maxAge: rule?.maxAgeSeconds != null ? String(rule.maxAgeSeconds) : '',
  };
}
function fromCorsDraft(draft: CorsDraft): R2CorsRule {
  const rule: R2CorsRule = { allowed: { origins: draft.origins, methods: draft.methods } };
  if (draft.id.trim()) rule.id = draft.id.trim();
  if (draft.headers.length) rule.allowed.headers = draft.headers;
  if (draft.exposeHeaders.length) rule.exposeHeaders = draft.exposeHeaders;
  if (draft.maxAge !== '') rule.maxAgeSeconds = Number(draft.maxAge);
  return rule;
}
function corsDraftErrors(draft: CorsDraft) {
  const maxAge = Number(draft.maxAge);
  return {
    origins: draft.origins.length ? null : 'sto_r2CorsNeedOrigin',
    methods: draft.methods.length ? null : 'sto_r2CorsNeedMethod',
    maxAge: draft.maxAge === '' || (Number.isInteger(maxAge) && maxAge >= 0 && maxAge <= DAY) ? null : 'sto_r2CorsMaxAgeInvalid',
  };
}

/** Parses a JSON array of CORS rules (as returned by the API) for the raw editor. */
function parseCorsJson(text: string): { rules?: R2CorsRule[]; error?: string } {
  try {
    const parsed: unknown = JSON.parse(text || '[]');
    const list = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { rules?: unknown }).rules) ? (parsed as { rules: unknown[] }).rules : null);
    if (!list) return { error: 'sto_r2CorsJsonShape' };
    for (const rule of list) {
      const allowed = (rule as R2CorsRule | null)?.allowed;
      if (!allowed || !Array.isArray(allowed.origins) || !Array.isArray(allowed.methods)) return { error: 'sto_r2CorsJsonShape' };
    }
    return { rules: list as R2CorsRule[] };
  } catch {
    return { error: 'sto_jsonInvalid' };
  }
}

function CorsRuleEditor({ draft, index, disabled, onChange, onRemove, showErrors }: {
  draft: CorsDraft;
  index: number;
  disabled: boolean;
  onChange: (draft: CorsDraft) => void;
  onRemove: () => void;
  showErrors: boolean;
}) {
  const { t } = useTranslation();
  const errors = corsDraftErrors(draft);
  const set = (patch: Partial<CorsDraft>) => onChange({ ...draft, ...patch });
  const tagLabels = (name: string) => ({ input: name, removeValue: (value: string) => t('sto_removeValue', { value }) });
  return <div className="grid gap-4 rounded-xl border border-kumo-hairline p-4">
    <div className="flex items-center justify-between gap-2">
      <h4 className="text-sm font-semibold">{t('sto_r2CorsRule', { n: index + 1 })}</h4>
      {!disabled && <Button size="sm" variant="ghost" icon={TrashIcon} onClick={onRemove}>{t('remove')}</Button>}
    </div>
    <TagInput label={t('sto_r2CorsOrigins')} description={t('sto_r2CorsOriginsHint')} value={draft.origins} disabled={disabled} readOnly={disabled}
      placeholder="https://example.com" onValueChange={(origins) => set({ origins })} labels={tagLabels(t('sto_r2CorsOrigins'))}
      error={showErrors && errors.origins ? t(errors.origins) : undefined} />
    <fieldset className="grid gap-2">
      <legend className="mb-1.5 text-sm font-medium">{t('sto_r2CorsMethods')}</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {R2_CORS_METHODS.map((method) => <Checkbox key={method} label={method} checked={draft.methods.includes(method)} disabled={disabled}
          onCheckedChange={(on) => set({ methods: on ? [...draft.methods, method] : draft.methods.filter((item) => item !== method) })} />)}
      </div>
      {showErrors && errors.methods && <p className="text-sm text-kumo-danger">{t(errors.methods)}</p>}
    </fieldset>
    <div className="grid gap-4 md:grid-cols-2">
      <TagInput label={t('sto_r2CorsHeaders')} description={t('sto_r2CorsHeadersHint')} value={draft.headers} disabled={disabled} readOnly={disabled}
        placeholder="Content-Type" onValueChange={(headers) => set({ headers })} labels={tagLabels(t('sto_r2CorsHeaders'))} />
      <TagInput label={t('sto_r2CorsExpose')} description={t('sto_r2CorsExposeHint')} value={draft.exposeHeaders} disabled={disabled} readOnly={disabled}
        placeholder="ETag" onValueChange={(exposeHeaders) => set({ exposeHeaders })} labels={tagLabels(t('sto_r2CorsExpose'))} />
    </div>
    <div className="grid gap-4 md:grid-cols-2">
      <Input label={t('sto_r2CorsMaxAge')} type="number" min={0} max={DAY} step={1} inputMode="numeric" value={draft.maxAge} disabled={disabled}
        placeholder="3600" description={t('sto_r2CorsMaxAgeHint')} error={showErrors && errors.maxAge ? t(errors.maxAge) : undefined}
        onChange={(event) => set({ maxAge: event.target.value })} />
      <Input label={t('sto_r2RuleId')} value={draft.id} disabled={disabled} placeholder={t('sto_optional')} spellCheck={false} maxLength={256}
        description={t('sto_r2CorsIdHint')} onChange={(event) => set({ id: event.target.value })} />
    </div>
  </div>;
}

export function R2CorsTab({ accountId, bucket }: { accountId: string; bucket: BucketRef }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const key = storageKeys.r2(accountId, 'bucket', encodeBucketRef(bucket), 'cors');
  const cors = useQuery({ queryKey: key, queryFn: ({ signal }) => storageApi.r2Cors(accountId, bucket, signal) });
  const [drafts, setDrafts] = useState<CorsDraft[]>([]);
  const [dirty, setDirty] = useState(false);
  const [mode, setMode] = useState<'editor' | 'json'>('editor');
  const [json, setJson] = useState('');
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const [clearing, setClearing] = useState(false);

  const reset = (rules: R2CorsRule[]) => {
    setDrafts(rules.map(toCorsDraft));
    setJson(JSON.stringify(rules, null, 2));
    setDirty(false);
    setJsonError(null);
    setShowErrors(false);
  };
  useEffect(() => { if (cors.data && !dirty) reset(cors.data.rules); }, [cors.data]);

  const save = useMutation({
    mutationFn: (rules: R2CorsRule[]) => storageApi.r2SetCors(accountId, bucket, rules),
    onSuccess: (result) => {
      queryClient.setQueryData(key, result);
      reset(result.rules);
      setClearing(false);
      notify.success(t(result.rules.length ? 'sto_r2CorsSaved' : 'sto_r2CorsRemoved'), bucket.name);
    },
  });

  const update = (next: CorsDraft[]) => { setDrafts(next); setDirty(true); };
  const invalid = drafts.some((draft) => Object.values(corsDraftErrors(draft)).some(Boolean));

  function switchMode(next: 'editor' | 'json') {
    if (next === mode) return;
    if (next === 'json') {
      setJson(JSON.stringify(drafts.map(fromCorsDraft), null, 2));
      setJsonError(null);
    } else {
      const parsed = parseCorsJson(json);
      if (parsed.error) { setJsonError(parsed.error); return; }
      setDrafts(parsed.rules!.map(toCorsDraft));
    }
    setMode(next);
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (mode === 'json') {
      const parsed = parseCorsJson(json);
      if (parsed.error) { setJsonError(parsed.error); return; }
      save.mutate(parsed.rules!);
      return;
    }
    setShowErrors(true);
    if (invalid) return;
    save.mutate(drafts.map(fromCorsDraft));
  }

  if (cors.isPending) return <div className="panel"><SkeletonRows rows={5} columns={3} /></div>;
  if (cors.isError) return <div className="panel"><PanelError error={cors.error} retry={() => void cors.refetch()} /></div>;
  const saved = cors.data.rules;

  return <form onSubmit={submit}>
    <Panel title={t('sto_r2Cors')} description={t('sto_r2CorsHint')}
      actions={<>
        <Segmented label={t('sto_r2CorsMode')} value={mode} onChange={switchMode}
          options={[{ value: 'editor', label: t('sto_editor') }, { value: 'json', label: 'JSON' }]} />
        {mode === 'json' && <CopyButton text={json} size="sm" />}
      </>}>
      <div className="grid gap-4 p-4">
        {mode === 'editor'
          ? <>
            {drafts.map((draft, index) => <CorsRuleEditor key={draft.uid} draft={draft} index={index} disabled={!canWrite} showErrors={showErrors}
              onChange={(next) => update(drafts.map((item) => (item.uid === draft.uid ? next : item)))}
              onRemove={() => update(drafts.filter((item) => item.uid !== draft.uid))} />)}
            {!drafts.length && <EmptyState compact icon={ShieldCheckIcon} title={t('sto_r2NoCors')} description={t('sto_r2NoCorsHint')} />}
            {canWrite && <div><Button type="button" icon={PlusIcon} onClick={() => update([...drafts, toCorsDraft()])}>{t('sto_r2CorsAddRule')}</Button></div>}
          </>
          : <CodeField label={t('sto_r2CorsJson')} description={t('sto_r2CorsJsonHint')} className="min-h-72" value={json} readOnly={!canWrite}
            error={jsonError ? t(jsonError) : null} onChange={(event) => { setJson(event.target.value); setDirty(true); setJsonError(null); }} />}
        <ErrorNotice error={save.error} />
      </div>
      {canWrite && <div className="flex flex-wrap items-center gap-2 border-t border-kumo-hairline px-4 py-3">
        {saved.length > 0 && <Button type="button" variant="ghost" icon={TrashIcon} onClick={() => { save.reset(); setClearing(true); }}>{t('sto_r2CorsRemoveAll')}</Button>}
        <span className="ml-auto text-xs text-kumo-subtle">{dirty ? t('sto_unsavedChanges') : ''}</span>
        <Button type="button" icon={ArrowCounterClockwiseIcon} disabled={!dirty || save.isPending} onClick={() => reset(saved)}>{t('sto_reset')}</Button>
        <Button type="submit" variant="primary" icon={FloppyDiskIcon} loading={save.isPending} disabled={!dirty}>{t('save')}</Button>
      </div>}
    </Panel>
    {clearing && <Confirm title={t('sto_r2CorsRemoveAll')} description={t('sto_r2CorsRemovePrompt', { bucket: bucket.name })}
      action={t('sto_r2CorsRemoveAll')} busy={save.isPending} error={save.error} onClose={() => setClearing(false)} onConfirm={() => save.mutate([])} />}
    <UnsavedChangesGuard dirty={dirty} busy={save.isPending} />
  </form>;
}

// =======================================================================================
// Rule list helpers (lifecycle + lock share the "edit one rule, PUT the whole list" model)
// =======================================================================================

function useRuleList<T extends { id: string; enabled: boolean }>(
  key: readonly unknown[],
  load: (signal: AbortSignal) => Promise<{ rules: T[] }>,
  store: (rules: T[]) => Promise<{ rules: T[] }>,
) {
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => load(signal) });
  const mutation = useMutation({
    mutationFn: (rules: T[]) => store(rules),
    onSuccess: (result) => queryClient.setQueryData(key, result),
  });
  const rules = query.data?.rules ?? [];
  return {
    query,
    mutation,
    rules,
    upsert: (rule: T, previousId?: string) => {
      const index = rules.findIndex((item) => item.id === (previousId ?? rule.id));
      return mutation.mutateAsync(index >= 0 ? rules.map((item, i) => (i === index ? rule : item)) : [...rules, rule]);
    },
    remove: (id: string) => mutation.mutateAsync(rules.filter((item) => item.id !== id)),
    toggle: (id: string) => mutation.mutateAsync(rules.map((item) => (item.id === id ? { ...item, enabled: !item.enabled } : item))),
  };
}

type When = 'none' | 'age' | 'date';

function WhenField({ label, description, when, onWhen, days: dayValue, onDays, date, onDate, allowDate = true, error }: {
  label: string;
  description?: string;
  when: When;
  onWhen: (when: When) => void;
  days: string;
  onDays: (value: string) => void;
  date: string;
  onDate: (value: string) => void;
  allowDate?: boolean;
  error?: string | null;
}) {
  const { t } = useTranslation();
  return <Section title={label} description={description}>
    <div className="grid gap-3 sm:grid-cols-[auto_minmax(0,16rem)] sm:items-start">
      <Segmented label={label} value={when} onChange={onWhen} options={[
        { value: 'none', label: t('sto_off') },
        { value: 'age', label: t('sto_r2AfterDays') },
        ...(allowDate ? [{ value: 'date' as const, label: t('sto_r2OnDate') }] : []),
      ]} />
      <div className="min-h-[2.5rem]">
        {when === 'age' && <Input aria-label={t('sto_r2Days')} type="number" min={1} step={1} inputMode="numeric" value={dayValue}
          placeholder={t('sto_r2Days')} error={error ?? undefined} onChange={(event) => onDays(event.target.value)} />}
        {when === 'date' && <Input aria-label={t('sto_r2Date')} type="date" value={date} error={error ?? undefined}
          onChange={(event) => onDate(event.target.value)} />}
      </div>
    </div>
  </Section>;
}

function whenOf(condition: R2AgeOrDate | undefined): { when: When; days: string; date: string } {
  if (!condition) return { when: 'none', days: '', date: '' };
  return condition.type === 'Age'
    ? { when: 'age', days: String(days(condition.maxAge)), date: '' }
    : { when: 'date', days: '', date: dateInput(condition.date) };
}
function conditionOf(when: When, dayValue: string, date: string): R2AgeOrDate | undefined | 'invalid' {
  if (when === 'none') return undefined;
  if (when === 'age') {
    const n = Number(dayValue);
    return Number.isFinite(n) && n > 0 && n <= 36500 ? { type: 'Age', maxAge: Math.round(n * DAY) } : 'invalid';
  }
  return date ? { type: 'Date', date: isoFromDate(date) } : 'invalid';
}

// =======================================================================================
// Lifecycle
// =======================================================================================

function useConditionLabel() {
  const { t, i18n } = useTranslation();
  return (condition: R2AgeOrDate) => (condition.type === 'Age'
    ? t('sto_r2AfterNDays', { count: days(condition.maxAge) })
    : t('sto_r2OnDateValue', { date: formatDate(condition.date, i18n.resolvedLanguage) }));
}

function LifecycleDialog({ rule, existing, onClose, onSave }: {
  rule: R2LifecycleRule | null;
  existing: string[];
  onClose: () => void;
  onSave: (rule: R2LifecycleRule) => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [id, setId] = useState(rule?.id ?? '');
  const [prefix, setPrefix] = useState(rule?.conditions.prefix ?? '');
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const del = whenOf(rule?.deleteObjectsTransition?.condition);
  const ia = whenOf(rule?.storageClassTransitions?.[0]?.condition);
  const abort = whenOf(rule?.abortMultipartUploadsTransition?.condition);
  const [delWhen, setDelWhen] = useState(del.when);
  const [delDays, setDelDays] = useState(del.days);
  const [delDate, setDelDate] = useState(del.date);
  const [iaWhen, setIaWhen] = useState(ia.when);
  const [iaDays, setIaDays] = useState(ia.days);
  const [iaDate, setIaDate] = useState(ia.date);
  const [abortWhen, setAbortWhen] = useState(abort.when);
  const [abortDays, setAbortDays] = useState(abort.days);
  const [touched, setTouched] = useState(false);
  const save = useMutation({ mutationFn: onSave, onSuccess: onClose });

  const delCondition = conditionOf(delWhen, delDays, delDate);
  const iaCondition = conditionOf(iaWhen, iaDays, iaDate);
  const abortCondition = conditionOf(abortWhen, abortDays, '');
  const idError = !id.trim() ? t('sto_required') : id.trim() !== rule?.id && existing.includes(id.trim()) ? t('sto_r2RuleIdTaken') : null;
  const noAction = !delCondition && !iaCondition && !abortCondition;
  const invalid = Boolean(idError) || noAction || [delCondition, iaCondition, abortCondition].includes('invalid');

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (invalid) return;
    const next: R2LifecycleRule = { id: id.trim(), enabled, conditions: { prefix } };
    if (delCondition && delCondition !== 'invalid') next.deleteObjectsTransition = { condition: delCondition };
    if (iaCondition && iaCondition !== 'invalid') next.storageClassTransitions = [{ condition: iaCondition, storageClass: 'InfrequentAccess' }];
    if (abortCondition && abortCondition !== 'invalid' && abortCondition.type === 'Age') next.abortMultipartUploadsTransition = { condition: abortCondition };
    save.mutate(next);
  }
  const invalidMsg = (condition: unknown) => (touched && condition === 'invalid' ? t('sto_r2ConditionInvalid') : null);

  return <Modal size="xl" title={t(rule ? 'sto_r2EditLifecycle' : 'sto_r2AddLifecycle')} description={t('sto_r2LifecycleHint')} busy={save.isPending} onClose={onClose}>
    <form className="grid gap-6" onSubmit={submit}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('sto_r2RuleName')} value={id} maxLength={256} autoFocus={!rule} spellCheck={false} placeholder="expire-logs"
          error={touched ? idError ?? undefined : undefined} onChange={(event) => setId(event.target.value)} />
        <Input label={t('sto_r2Prefix')} value={prefix} maxLength={1024} spellCheck={false} placeholder="logs/"
          description={t('sto_r2PrefixHint')} onChange={(event) => setPrefix(event.target.value)} />
        <Switch label={t('sto_enabled')} checked={enabled} onCheckedChange={setEnabled} />
      </div>
      <WhenField label={t('sto_r2DeleteObjects')} description={t('sto_r2DeleteObjectsHint')} when={delWhen} onWhen={setDelWhen}
        days={delDays} onDays={setDelDays} date={delDate} onDate={setDelDate} error={invalidMsg(delCondition)} />
      <WhenField label={t('sto_r2TransitionIa')} description={t('sto_r2TransitionIaHint')} when={iaWhen} onWhen={setIaWhen}
        days={iaDays} onDays={setIaDays} date={iaDate} onDate={setIaDate} error={invalidMsg(iaCondition)} />
      <WhenField label={t('sto_r2AbortMultipart')} description={t('sto_r2AbortMultipartHint')} when={abortWhen} onWhen={setAbortWhen}
        days={abortDays} onDays={setAbortDays} date="" onDate={() => undefined} allowDate={false} error={invalidMsg(abortCondition)} />
      {touched && noAction && <p className="text-sm text-kumo-danger">{t('sto_r2LifecycleNeedAction')}</p>}
      <ErrorNotice error={save.error} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

export function R2LifecycleTab({ accountId, bucket }: { accountId: string; bucket: BucketRef }) {
  const { t } = useTranslation();
  const canWrite = useCanWriteStorage();
  const label = useConditionLabel();
  const list = useRuleList<R2LifecycleRule>(
    storageKeys.r2(accountId, 'bucket', encodeBucketRef(bucket), 'lifecycle'),
    (signal) => storageApi.r2Lifecycle(accountId, bucket, signal),
    (rules) => storageApi.r2SetLifecycle(accountId, bucket, rules),
  );
  const [editing, setEditing] = useState<R2LifecycleRule | 'new' | null>(null);
  const [deleting, setDeleting] = useState<R2LifecycleRule | null>(null);

  const summary = (rule: R2LifecycleRule) => [
    rule.deleteObjectsTransition && t('sto_r2SumDelete', { when: label(rule.deleteObjectsTransition.condition) }),
    rule.storageClassTransitions?.[0] && t('sto_r2SumIa', { when: label(rule.storageClassTransitions[0].condition) }),
    rule.abortMultipartUploadsTransition && t('sto_r2SumAbort', { when: label(rule.abortMultipartUploadsTransition.condition) }),
  ].filter(Boolean).join(' · ');

  const toggle = (rule: R2LifecycleRule) => list.toggle(rule.id).then(
    () => notify.success(t(rule.enabled ? 'sto_r2RuleDisabled' : 'sto_r2RuleEnabled'), rule.id),
    (error) => notify.error(t('sto_r2RuleSaveFailed'), errorText(error)),
  );

  return <Panel title={t('sto_r2Lifecycle')} description={t('sto_r2LifecycleHint')}
    actions={canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setEditing('new')}>{t('sto_r2AddRule')}</Button>}>
    {list.query.isPending ? <SkeletonRows rows={4} columns={4} />
      : list.query.isError ? <PanelError error={list.query.error} retry={() => void list.query.refetch()} />
        : <DataTable label={t('sto_r2Lifecycle')} minWidth="44rem" columns={[
          { header: t('sto_r2RuleName'), width: '24%' }, { header: t('sto_r2Prefix'), width: '18%' }, { header: t('sto_r2RuleActions') },
          { header: t('status'), width: '7.5rem' }, { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
        ]} empty={list.rules.length ? undefined : <EmptyState compact icon={ClockCountdownIcon} title={t('sto_r2NoLifecycle')} description={t('sto_r2NoLifecycleHint')} />}>
          {list.rules.map((rule) => <Table.Row key={rule.id}>
            <Table.Cell><Truncate text={rule.id} className="font-medium" /></Table.Cell>
            <Table.Cell>{rule.conditions.prefix ? <Truncate mono text={rule.conditions.prefix} /> : <span className="text-xs text-kumo-subtle">{t('sto_r2WholeBucket')}</span>}</Table.Cell>
            <Table.Cell><Truncate text={summary(rule) || '—'} className="text-xs" /></Table.Cell>
            <Table.Cell><Badge appearance="dot" variant={rule.enabled ? 'success' : 'neutral'}>{t(rule.enabled ? 'sto_enabled' : 'sto_disabled')}</Badge></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions actions={canWrite ? [
                { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(rule) },
                { label: t(rule.enabled ? 'sto_disable' : 'sto_enable'), icon: ToggleLeftIcon, disabled: list.mutation.isPending, onSelect: () => void toggle(rule) },
                { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => { list.mutation.reset(); setDeleting(rule); } },
              ] : []} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    {editing && <LifecycleDialog rule={editing === 'new' ? null : editing} existing={list.rules.map((rule) => rule.id)} onClose={() => setEditing(null)}
      onSave={async (rule) => {
        await list.upsert(rule, editing === 'new' ? undefined : editing.id);
        notify.success(t('sto_r2RuleSaved'), rule.id);
      }} />}
    {deleting && <Confirm title={t('sto_r2DeleteRule')} description={t('sto_r2DeleteRulePrompt', { id: deleting.id })} action={t('delete')}
      busy={list.mutation.isPending} error={list.mutation.error} onClose={() => setDeleting(null)}
      onConfirm={() => void list.remove(deleting.id).then(() => { notify.success(t('sto_r2RuleDeleted'), deleting.id); setDeleting(null); }, () => undefined)} />}
  </Panel>;
}

// =======================================================================================
// Bucket lock
// =======================================================================================

type LockKind = 'age' | 'date' | 'indefinite';

function LockDialog({ rule, existing, onClose, onSave }: {
  rule: R2LockRule | null;
  existing: string[];
  onClose: () => void;
  onSave: (rule: R2LockRule) => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const [id, setId] = useState(rule?.id ?? '');
  const [prefix, setPrefix] = useState(rule?.prefix ?? '');
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const initial = rule?.condition;
  const [kind, setKind] = useState<LockKind>(initial?.type === 'Date' ? 'date' : initial?.type === 'Indefinite' ? 'indefinite' : 'age');
  const [dayValue, setDayValue] = useState(initial?.type === 'Age' ? String(days(initial.maxAgeSeconds)) : '30');
  const [date, setDate] = useState(initial?.type === 'Date' ? dateInput(initial.date) : '');
  const [touched, setTouched] = useState(false);
  const save = useMutation({ mutationFn: onSave, onSuccess: onClose });

  const idError = !id.trim() ? t('sto_required') : id.trim() !== rule?.id && existing.includes(id.trim()) ? t('sto_r2RuleIdTaken') : null;
  const n = Number(dayValue);
  const condition: R2LockCondition | null = kind === 'indefinite' ? { type: 'Indefinite' }
    : kind === 'age' ? (Number.isFinite(n) && n > 0 && n <= 36500 ? { type: 'Age', maxAgeSeconds: Math.round(n * DAY) } : null)
      : (date ? { type: 'Date', date: isoFromDate(date) } : null);

  function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (idError || !condition) return;
    const next: R2LockRule = { id: id.trim(), enabled, condition };
    if (prefix) next.prefix = prefix;
    save.mutate(next);
  }

  return <Modal size="xl" title={t(rule ? 'sto_r2EditLock' : 'sto_r2AddLock')} description={t('sto_r2LockHint')} busy={save.isPending} onClose={onClose}>
    <form className="grid gap-6" onSubmit={submit}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('sto_r2RuleName')} value={id} maxLength={256} autoFocus={!rule} spellCheck={false} placeholder="retain-invoices"
          error={touched ? idError ?? undefined : undefined} onChange={(event) => setId(event.target.value)} />
        <Input label={t('sto_r2Prefix')} value={prefix} maxLength={1024} spellCheck={false} placeholder="invoices/"
          description={t('sto_r2PrefixHint')} onChange={(event) => setPrefix(event.target.value)} />
        <Switch label={t('sto_enabled')} checked={enabled} onCheckedChange={setEnabled} />
      </div>
      <Section title={t('sto_r2Retention')} description={t('sto_r2RetentionHint')}>
        <div className="grid gap-3 sm:grid-cols-[auto_minmax(0,16rem)] sm:items-start">
          <Segmented label={t('sto_r2Retention')} value={kind} onChange={setKind} options={[
            { value: 'age', label: t('sto_r2ForDays') },
            { value: 'date', label: t('sto_r2UntilDate') },
            { value: 'indefinite', label: t('sto_r2Indefinite') },
          ]} />
          <div className="min-h-[2.5rem]">
            {kind === 'age' && <Input aria-label={t('sto_r2Days')} type="number" min={1} step={1} inputMode="numeric" value={dayValue}
              error={touched && !condition ? t('sto_r2ConditionInvalid') : undefined} onChange={(event) => setDayValue(event.target.value)} />}
            {kind === 'date' && <Input aria-label={t('sto_r2Date')} type="date" value={date}
              error={touched && !condition ? t('sto_r2ConditionInvalid') : undefined} onChange={(event) => setDate(event.target.value)} />}
          </div>
        </div>
      </Section>
      {kind === 'indefinite' && <Banner variant="alert" size="sm" description={t('sto_r2IndefiniteWarning')} />}
      <ErrorNotice error={save.error} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

export function R2LockTab({ accountId, bucket }: { accountId: string; bucket: BucketRef }) {
  const { t, i18n } = useTranslation();
  const canWrite = useCanWriteStorage();
  const list = useRuleList<R2LockRule>(
    storageKeys.r2(accountId, 'bucket', encodeBucketRef(bucket), 'lock'),
    (signal) => storageApi.r2Lock(accountId, bucket, signal),
    (rules) => storageApi.r2SetLock(accountId, bucket, rules),
  );
  const [editing, setEditing] = useState<R2LockRule | 'new' | null>(null);
  const [deleting, setDeleting] = useState<R2LockRule | null>(null);
  const retention = (condition: R2LockCondition) => (condition.type === 'Age'
    ? t('sto_r2ForNDays', { count: days(condition.maxAgeSeconds) })
    : condition.type === 'Date' ? t('sto_r2UntilValue', { date: formatDate(condition.date, i18n.resolvedLanguage) }) : t('sto_r2Indefinite'));
  const toggle = (rule: R2LockRule) => list.toggle(rule.id).then(
    () => notify.success(t(rule.enabled ? 'sto_r2RuleDisabled' : 'sto_r2RuleEnabled'), rule.id),
    (error) => notify.error(t('sto_r2RuleSaveFailed'), errorText(error)),
  );

  return <Panel title={t('sto_r2Lock')} description={t('sto_r2LockHint')}
    actions={canWrite && <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setEditing('new')}>{t('sto_r2AddRule')}</Button>}>
    {list.query.isPending ? <SkeletonRows rows={4} columns={4} />
      : list.query.isError ? <PanelError error={list.query.error} retry={() => void list.query.refetch()} />
        : <DataTable label={t('sto_r2Lock')} minWidth="40rem" columns={[
          { header: t('sto_r2RuleName'), width: '28%' }, { header: t('sto_r2Prefix') }, { header: t('sto_r2Retention'), width: '13rem' },
          { header: t('status'), width: '7.5rem' }, { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
        ]} empty={list.rules.length ? undefined : <EmptyState compact icon={LockKeyIcon} title={t('sto_r2NoLock')} description={t('sto_r2NoLockHint')} />}>
          {list.rules.map((rule) => <Table.Row key={rule.id}>
            <Table.Cell><Truncate text={rule.id} className="font-medium" /></Table.Cell>
            <Table.Cell>{rule.prefix ? <Truncate mono text={rule.prefix} /> : <span className="text-xs text-kumo-subtle">{t('sto_r2WholeBucket')}</span>}</Table.Cell>
            <Table.Cell className="text-xs">{retention(rule.condition)}</Table.Cell>
            <Table.Cell><Badge appearance="dot" variant={rule.enabled ? 'success' : 'neutral'}>{t(rule.enabled ? 'sto_enabled' : 'sto_disabled')}</Badge></Table.Cell>
            <Table.Cell className="text-right">
              <RowActions actions={canWrite ? [
                { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setEditing(rule) },
                { label: t(rule.enabled ? 'sto_disable' : 'sto_enable'), icon: ToggleLeftIcon, disabled: list.mutation.isPending, onSelect: () => void toggle(rule) },
                { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => { list.mutation.reset(); setDeleting(rule); } },
              ] : []} />
            </Table.Cell>
          </Table.Row>)}
        </DataTable>}
    {editing && <LockDialog rule={editing === 'new' ? null : editing} existing={list.rules.map((rule) => rule.id)} onClose={() => setEditing(null)}
      onSave={async (rule) => {
        await list.upsert(rule, editing === 'new' ? undefined : editing.id);
        notify.success(t('sto_r2RuleSaved'), rule.id);
      }} />}
    {deleting && <Confirm title={t('sto_r2DeleteRule')} description={t('sto_r2DeleteRulePrompt', { id: deleting.id })} action={t('delete')}
      busy={list.mutation.isPending} error={list.mutation.error} onClose={() => setDeleting(null)}
      onConfirm={() => void list.remove(deleting.id).then(() => { notify.success(t('sto_r2RuleDeleted'), deleting.id); setDeleting(null); }, () => undefined)} />}
  </Panel>;
}
