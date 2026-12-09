import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import {
  BooksIcon, DownloadSimpleIcon, MagnifyingGlassIcon, PencilSimpleIcon, PlusIcon, TrashIcon, UploadSimpleIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, EmptyState, ListItem, PanelError, SearchField, Section, SkeletonRows } from '../../../components/layout';
import { ActionBadge } from '../../../components/rules-ui';
import { Confirm, DateValue, ErrorNotice, Modal, Select } from '../../../components/ui';
import { JsonView, downloadText } from '../../../components/workbench-ui';
import { queryClient } from '../../../lib/api';
import {
  RULE_PHASES, ruleTemplatesApi, templatesKey, type ImportConflict, type RuleTemplate, type TemplateImportResult,
} from '../../../lib/api-rules';
import { notify } from '../../../lib/toast';
import { RuleSummary } from '../rules-tools';
import { actionLabel, phaseLabel } from './phases';
import { TemplateFormModal, type TemplateFormTarget } from './template-form';

export function useTemplates() {
  return useQuery({ queryKey: templatesKey, queryFn: ({ signal }) => ruleTemplatesApi.list(signal), staleTime: 60_000 });
}

export function templateCategories(templates: RuleTemplate[] | undefined): string[] {
  return [...new Set((templates ?? []).map((item) => item.category).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function exportFileName() {
  return `flarehub-rule-templates-${new Date().toISOString().slice(0, 10)}.json`;
}

/** Reads an export document (`{ templates: [...] }`) or a bare array of templates. */
function templatesFromFile(text: string): unknown[] | null {
  try {
    const value = JSON.parse(text) as unknown;
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object' && Array.isArray((value as { templates?: unknown }).templates)) {
      return (value as { templates: unknown[] }).templates;
    }
    return null;
  } catch {
    return null;
  }
}

function ImportDialog({ items, fileName, onClose }: { items: unknown[]; fileName: string; onClose: () => void }) {
  const { t } = useTranslation();
  const [onConflict, setOnConflict] = useState<ImportConflict>('skip');
  const [result, setResult] = useState<TemplateImportResult | null>(null);
  const run = useMutation({
    mutationFn: () => ruleTemplatesApi.import(items, onConflict),
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: templatesKey });
      notify.success(t('rul_tplImported'), t('rul_tplImportSummary', { created: data.created, updated: data.updated, skipped: data.skipped, invalid: data.invalid }));
      if (data.invalid) setResult(data);
      else onClose();
    },
  });
  const invalid = result?.results.filter((item) => item.status === 'invalid') ?? [];
  return <Modal title={t('rul_tplImportTitle')} description={t('rul_tplImportDescription', { count: items.length, file: fileName })}
    busy={run.isPending} onClose={onClose}>
    <div className="grid gap-4">
      <Select label={t('rul_tplOnConflict')} value={onConflict} onChange={(value) => setOnConflict(value as ImportConflict)}
        description={t('rul_tplConflictHint_' + onConflict)}
        options={(['skip', 'rename', 'overwrite'] as const).map((value) => ({ value, label: t('rul_tplConflict_' + value) }))} />
      <ErrorNotice error={run.error} />
      {invalid.length > 0 && <div className="grid gap-1.5">
        <span className="text-xs font-medium text-kumo-danger">{t('rul_tplInvalidEntries', { count: invalid.length })}</span>
        <ul className="m-0 grid max-h-40 gap-1 overflow-y-auto pl-4 text-xs text-kumo-subtle">
          {invalid.map((item) => <li key={item.index} className="break-words">#{item.index + 1} {item.name && `“${item.name}”`} — {item.error}</li>)}
        </ul>
      </div>}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={run.isPending}>{result ? t('close') : t('cancel')}</Button>
        {!result && <Button variant="primary" icon={UploadSimpleIcon} loading={run.isPending} onClick={() => run.mutate()}>{t('rul_tplImport')}</Button>}
      </div>
    </div>
  </Modal>;
}

/**
 * Template library: searchable list with phase / category filters on the left, preview on the right.
 * "Use template" prefills the rule editor; writers can create, edit, delete, import and export.
 */
export function TemplatePicker({ currentPhase, availablePhases, canWrite, onUse, onClose }: {
  currentPhase: string;
  /** Phases that can be edited on this zone (others are shown but cannot be used). */
  availablePhases: string[];
  canWrite: boolean;
  onUse: (template: RuleTemplate) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const templates = useTemplates();
  const [query, setQuery] = useState('');
  const [phase, setPhase] = useState(currentPhase);
  const [category, setCategory] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [form, setForm] = useState<TemplateFormTarget | null>(null);
  const [deleting, setDeleting] = useState<RuleTemplate | null>(null);
  const [importing, setImporting] = useState<{ items: unknown[]; fileName: string } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const all = useMemo(() => templates.data ?? [], [templates.data]);
  const categories = templateCategories(all);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return all.filter((item) => (!phase || item.phase === phase) && (!category || item.category === category) &&
      (!needle || [item.name, item.description, item.category, item.rule.expression, ...item.tags].some((text) => text.toLowerCase().includes(needle))));
  }, [all, phase, category, query]);
  const selected = visible.find((item) => item.id === selectedId) ?? visible[0] ?? null;

  const remove = useMutation({
    mutationFn: (template: RuleTemplate) => ruleTemplatesApi.remove(template.id),
    onSuccess: (_data, template) => {
      queryClient.setQueryData<RuleTemplate[]>(templatesKey, (list) => (list ?? []).filter((item) => item.id !== template.id));
      notify.success(t('rul_tplDeleted'), template.name);
      setDeleting(null);
    },
  });

  const exportTemplates = useMutation({
    mutationFn: (ids?: string[]) => ruleTemplatesApi.exportAll(ids),
    onSuccess: (doc) => downloadText(exportFileName(), JSON.stringify(doc, null, 2), 'application/json'),
    onError: (error) => notify.error(t('rul_tplExportFailed'), error instanceof Error ? error.message : undefined),
  });

  async function pickFile(file: File | undefined) {
    if (!file) return;
    const items = templatesFromFile(await file.text());
    if (!items?.length) notify.error(t('rul_tplImportInvalidFile'), file.name);
    else setImporting({ items, fileName: file.name });
    if (fileInput.current) fileInput.current.value = '';
  }

  const empty = templates.isSuccess && all.length === 0;
  const writeActions = canWrite && <>
    <Button size="sm" icon={UploadSimpleIcon} onClick={() => fileInput.current?.click()}>{t('rul_tplImport')}</Button>
    <Button size="sm" variant="primary" icon={PlusIcon} onClick={() => setForm({ kind: 'create', phase: phase || currentPhase })}>{t('rul_tplNew')}</Button>
  </>;

  return <Modal size="full" title={t('rul_tplLibrary')} description={t('rul_tplLibraryDescription')} onClose={onClose}>
    <input ref={fileInput} type="file" accept="application/json,.json" className="hidden" aria-hidden tabIndex={-1}
      onChange={(event) => void pickFile(event.target.files?.[0])} />
    {templates.isPending ? <SkeletonRows rows={6} columns={2} />
      : templates.isError ? <PanelError error={templates.error} retry={() => void templates.refetch()} />
        : empty ? <EmptyState icon={BooksIcon} title={t('rul_tplEmptyTitle')} description={t(canWrite ? 'rul_tplEmptyDescription' : 'rul_tplEmptyReadOnly')}
          action={writeActions || undefined} />
          : <div className="grid gap-4">
            <div className="flex flex-wrap items-end gap-2">
              <SearchField value={query} onChange={setQuery} placeholder={t('rul_tplSearch')} className="w-full sm:w-60" />
              <Select size="sm" aria-label={t('rul_phase')} className="w-52" value={phase} onChange={setPhase}
                options={[{ value: '', label: t('rul_allPhases') }, ...RULE_PHASES.map((value) => ({ value, label: phaseLabel(t, value) }))]} />
              <Select size="sm" aria-label={t('rul_tplCategory')} className="w-44" value={category} onChange={setCategory}
                options={[{ value: '', label: t('rul_allCategories') }, ...categories.map((value) => ({ value, label: value }))]} />
              <div className="ml-auto flex flex-wrap gap-2">
                <Button size="sm" icon={DownloadSimpleIcon} loading={exportTemplates.isPending && !exportTemplates.variables}
                  onClick={() => exportTemplates.mutate(undefined)}>{t('rul_tplExportAll')}</Button>
                {writeActions}
              </div>
            </div>
            <div className="grid min-h-[26rem] gap-4 lg:grid-cols-[19rem_minmax(0,1fr)]">
              <div className="panel min-w-0 overflow-hidden">
                {visible.length
                  ? <div className="fh-list max-h-[58dvh] overflow-y-auto">
                    {visible.map((item) => <ListItem key={item.id} selected={item.id === selected?.id} onSelect={() => setSelectedId(item.id)}
                      title={item.name}
                      meta={[phaseLabel(t, item.phase), item.category].filter(Boolean).join(' · ')} />)}
                  </div>
                  : <EmptyState compact icon={MagnifyingGlassIcon} title={t('noMatches')} description={t('rul_tplNoMatch')} />}
              </div>
              {selected && <TemplatePreview template={selected} canWrite={canWrite}
                usable={availablePhases.includes(selected.phase)}
                onUse={() => onUse(selected)}
                onEdit={() => setForm({ kind: 'edit', template: selected })}
                onDelete={() => { remove.reset(); setDeleting(selected); }}
                onExport={() => exportTemplates.mutate([selected.id])} />}
            </div>
          </div>}
    {form && <TemplateFormModal target={form} categories={categories} onClose={() => setForm(null)}
      onSaved={(template) => { setPhase(template.phase); setSelectedId(template.id); }} />}
    {importing && <ImportDialog items={importing.items} fileName={importing.fileName} onClose={() => setImporting(null)} />}
    {deleting && <Confirm title={t('rul_tplDeleteTitle')} description={t('rul_tplDeletePrompt', { name: deleting.name })}
      action={t('delete')} busy={remove.isPending} error={remove.error} onClose={() => setDeleting(null)}
      onConfirm={() => remove.mutate(deleting)} />}
  </Modal>;
}

function TemplatePreview({ template, canWrite, usable, onUse, onEdit, onDelete, onExport }: {
  template: RuleTemplate;
  canWrite: boolean;
  usable: boolean;
  onUse: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onExport: () => void;
}) {
  const { t } = useTranslation();
  const rule = template.rule;
  const params = rule.action_parameters && Object.keys(rule.action_parameters).length ? rule.action_parameters : null;
  return <div className="panel grid min-w-0 content-start gap-5 p-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h3 className="m-0 truncate text-base font-semibold" title={template.name}>{template.name}</h3>
        {template.description && <p className="mt-1 text-sm text-kumo-subtle">{template.description}</p>}
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Badge variant="secondary">{phaseLabel(t, template.phase)}</Badge>
          {template.category && <Badge variant="outline">{template.category}</Badge>}
          {template.tags.map((tag) => <Badge key={tag} variant="neutral">{tag}</Badge>)}
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {canWrite && <Button size="sm" variant="ghost" shape="square" icon={PencilSimpleIcon} aria-label={t('edit')} onClick={onEdit} />}
        <Button size="sm" variant="ghost" shape="square" icon={DownloadSimpleIcon} aria-label={t('rul_tplExportOne')} onClick={onExport} />
        {canWrite && <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('delete')} onClick={onDelete} />}
        {canWrite && <Button size="sm" variant="primary" icon={PlusIcon} disabled={!usable} onClick={onUse}
          title={usable ? undefined : t('rul_tplPhaseUnavailable')}>{t('rul_tplUse')}</Button>}
      </div>
    </div>
    <Section title={t('rul_expression')}>
      <pre className="code-block max-h-48 overflow-auto whitespace-pre-wrap break-words">{rule.expression}</pre>
      <div className="rounded-lg bg-kumo-elevated px-3 py-2">
        <RuleSummary expression={rule.expression} action={rule.action} parameters={rule.action_parameters} />
      </div>
    </Section>
    <DetailList items={[
      [t('rul_colAction'), <ActionBadge action={rule.action} label={actionLabel(t, rule.action, rule.action_parameters)} />],
      [t('rul_ruleName'), rule.description || <span className="text-kumo-subtle">—</span>],
      [t('rul_colEnabled'), rule.enabled ? t('enabled') : t('disabled')],
      [t('rul_tplCreatedBy'), template.createdByName ?? '—'],
      [t('rul_colUpdated'), <DateValue value={template.updatedAt} />],
    ]} />
    {(params || rule.ratelimit) && <Section title={t('rul_parameters')}>
      <JsonView className="max-h-56" value={{ ...(params ? { action_parameters: params } : {}), ...(rule.ratelimit ? { ratelimit: rule.ratelimit } : {}) }} />
    </Section>}
  </div>;
}
