import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input, Textarea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { CheckIcon, FloppyDiskIcon, PlusIcon, XIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, SearchField } from '../../components/layout';
import { ErrorNotice, Modal, Select } from '../../components/ui';
import { Segmented } from '../../components/workbench-ui';
import { blueprintsApi, queryClient, type Blueprint, type BlueprintInput, type BlueprintValue } from '../../lib/api';
import { notify } from '../../lib/toast';
import {
  CATALOG_GROUPS, buildCatalog, entryDescription, entryLabel, entryValueError, formatDuration, optionLabel, resolveEntry,
  type CatalogEntry, type CatalogGroup,
} from './catalog';
import { PlanNeedBadge } from '../../components/access';

export const blueprintsKey = ['blueprints', 'list'] as const;
export const targetsQuery = {
  queryKey: ['blueprints', 'targets'] as const,
  queryFn: ({ signal }: { signal: AbortSignal }) => blueprintsApi.targets(signal),
  staleTime: 5 * 60_000,
};

/** Shared catalogue for the page and the editor. */
export function useCatalog() {
  const targets = useQuery(targetsQuery);
  const catalog = useMemo(() => buildCatalog(targets.data?.tweaks ?? []), [targets.data]);
  return { catalog, targets };
}

export function PlanTag({ entry }: { entry: CatalogEntry | undefined }) {
  const { t } = useTranslation();
  if (!entry) return null;
  if (entry.minPlan !== 'free') return <PlanNeedBadge need={entry.minPlan} />;
  if (entry.apiOnly) return <Badge variant="outline">{t('bp_apiOnly')}</Badge>;
  return null;
}

export type Draft = { key: number; target: string; value: BlueprintValue; jsonText?: string; jsonError?: boolean };

const HSTS_AGES = [0, 2592000, 5184000, 7776000, 10368000, 12960000, 15552000, 31536000];

type Hsts = { enabled?: boolean; max_age?: number; include_subdomains?: boolean; preload?: boolean; nosniff?: boolean };

function HstsEditor({ value, onChange }: { value: BlueprintValue; onChange: (value: BlueprintValue) => void }) {
  const { t } = useTranslation();
  const hsts: Hsts = (value as { strict_transport_security?: Hsts })?.strict_transport_security ?? {};
  const set = (patch: Partial<Hsts>) => onChange({ strict_transport_security: { ...hsts, ...patch } });
  return <div className="grid gap-2">
    <Switch size="sm" label={t('bp_hsts_enabled')} checked={Boolean(hsts.enabled)} onCheckedChange={(enabled) => set({ enabled })} />
    <Select size="sm" className="w-full" aria-label={t('bp_hsts_maxAge')} value={String(hsts.max_age ?? 0)}
      disabled={!hsts.enabled} onChange={(age) => set({ max_age: Number(age) })}
      options={HSTS_AGES.map((age) => ({ value: String(age), label: age ? formatDuration(age, t) : t('bp_off') }))} />
    <Checkbox label={t('bp_hsts_subdomains')} checked={Boolean(hsts.include_subdomains)} disabled={!hsts.enabled}
      onCheckedChange={(checked) => set({ include_subdomains: Boolean(checked) })} />
    <Checkbox label={t('bp_hsts_preload')} checked={Boolean(hsts.preload)} disabled={!hsts.enabled}
      onCheckedChange={(checked) => set({ preload: Boolean(checked) })} />
    <Checkbox label={t('bp_hsts_nosniff')} checked={Boolean(hsts.nosniff)}
      onCheckedChange={(checked) => set({ nosniff: Boolean(checked) })} />
  </div>;
}

/** Rough rendered width of a label in Latin-character units (CJK and other wide glyphs count as two). */
function visualWidth(text: string) {
  let width = 0;
  for (const char of text) width += (char.codePointAt(0) ?? 0) >= 0x2e80 ? 2 : 1;
  return width;
}

/** Typed control for one blueprint value: segmented / select / number / text / JSON, chosen from the catalogue spec. */
export function ValueControl({ entry, draft, label, onChange }: {
  entry: CatalogEntry | undefined;
  draft: Draft;
  label: string;
  onChange: (patch: Partial<Draft>) => void;
}) {
  const { t, i18n } = useTranslation();
  const exists = (key: string) => i18n.exists(key);
  const spec = entry?.spec;
  const id = entry?.id ?? '';

  if (!spec || spec.kind === 'json') {
    if (id === 'security_header') return <HstsEditor value={draft.value} onChange={(value) => onChange({ value })} />;
    const text = draft.jsonText ?? JSON.stringify(draft.value, null, 2);
    return <div className="grid gap-1">
      <Textarea aria-label={label} className="font-mono text-xs" rows={5} value={text} spellCheck={false}
        onChange={(event) => {
          const next = event.target.value;
          try {
            onChange({ jsonText: next, value: JSON.parse(next) as BlueprintValue, jsonError: false });
          } catch {
            onChange({ jsonText: next, jsonError: true });
          }
        }} />
      {draft.jsonError && <span className="text-xs text-kumo-danger">{t('bp_invalidJson')}</span>}
    </div>;
  }

  const choices: ReadonlyArray<string | number | boolean> | null =
    spec.kind === 'toggle' ? ['on', 'off']
      : spec.kind === 'enum' || spec.kind === 'choice' ? spec.options
        : spec.kind === 'integer' && spec.presets ? spec.presets
          : null;
  if (choices) {
    const options = choices.map((choice) => ({ value: String(choice), label: optionLabel(id, choice, t, exists) }));
    const pick = (raw: string) => onChange({ value: choices.find((choice) => String(choice) === raw) as BlueprintValue });
    // Segmented only when every label fits its third of the column (CJK glyphs count double).
    const compact = options.length <= 3 && options.every((option) => visualWidth(option.label) <= 10);
    return compact
      ? <Segmented fullWidth label={label} value={String(draft.value)} options={options} onChange={pick} />
      : <Select size="sm" className="w-full" aria-label={label} value={String(draft.value)} options={options} onChange={pick} />;
  }
  if (spec.kind === 'integer') {
    return <Input size="sm" type="number" aria-label={label} min={spec.min} max={spec.max} step={1}
      value={Number.isFinite(draft.value as number) ? String(draft.value) : ''}
      onChange={(event) => onChange({ value: event.target.value === '' ? Number.NaN : Number(event.target.value) })} />;
  }
  return <Input size="sm" aria-label={label} placeholder={spec.kind === 'string' ? spec.placeholder : undefined}
    value={String(draft.value ?? '')} onChange={(event) => onChange({ value: event.target.value })} />;
}

function CatalogBrowser({ catalog, added, onAdd }: {
  catalog: CatalogEntry[];
  added: Set<string>;
  onAdd: (entry: CatalogEntry) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<CatalogGroup | ''>('');
  const needle = query.trim().toLowerCase();
  const groups = CATALOG_GROUPS
    .filter((name) => !group || name === group)
    .map((name) => [name, catalog.filter((entry) => entry.group === name && (!needle
      || entry.id.toLowerCase().includes(needle)
      || entryLabel(entry, entry.target, t).toLowerCase().includes(needle)))] as const)
    .filter(([, entries]) => entries.length);

  return <section aria-label={t('bp_catalog')} className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-kumo-line">
    <div className="grid gap-2 border-b border-kumo-hairline bg-kumo-elevated p-3">
      <div>
        <h3 className="fh-section-title">{t('bp_catalog')}</h3>
        <p className="mt-0.5 text-xs text-kumo-subtle">{t('bp_catalogHint')}</p>
      </div>
      <SearchField className="w-full" value={query} onChange={setQuery} placeholder={t('bp_catalogSearch')} />
      <Select size="sm" className="w-full" aria-label={t('bp_category')} value={group}
        onChange={(value) => setGroup(value as CatalogGroup | '')}
        options={[{ value: '', label: t('bp_allCategories') },
          ...CATALOG_GROUPS.map((name) => ({ value: name, label: t(name === 'tweaks' ? 'bp_groupTweaks' : 'zsc_' + name) }))]} />
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto">
      {groups.map(([name, entries]) => <div key={name}>
        <div className="sticky top-0 z-[1] border-b border-kumo-hairline bg-kumo-base/95 px-3 py-1.5 text-[0.6875rem] font-semibold tracking-wide text-kumo-subtle uppercase backdrop-blur">
          {t(name === 'tweaks' ? 'bp_groupTweaks' : 'zsc_' + name)}
        </div>
        {entries.map((entry) => {
          const isAdded = added.has(entry.target);
          const label = entryLabel(entry, entry.target, t);
          return <button key={entry.target} type="button" disabled={isAdded} onClick={() => onAdd(entry)}
            title={entryDescription(entry, t)}
            className="flex w-full cursor-pointer items-center gap-3 border-b border-kumo-hairline px-3 py-2 text-left last:border-b-0 hover:bg-kumo-tint disabled:cursor-default disabled:hover:bg-transparent">
            <span className="grid min-w-0 flex-1">
              <span className="truncate text-sm text-kumo-default">{label}</span>
              <span className="truncate font-mono text-[0.6875rem] text-kumo-subtle">{entry.id}</span>
            </span>
            <PlanTag entry={entry} />
            <span className={'grid size-6 shrink-0 place-items-center rounded-md ' + (isAdded ? 'text-kumo-success' : 'text-kumo-subtle')}
              >
              {isAdded ? <CheckIcon size={15} aria-hidden /> : <PlusIcon size={15} aria-hidden />}
              <span className="sr-only">{isAdded ? t('bp_added') : t('bp_add')}</span>
            </span>
          </button>;
        })}
      </div>)}
      {!groups.length && <p className="p-4 text-sm text-kumo-subtle">{t('noMatches')}</p>}
    </div>
  </section>;
}

/**
 * Create / edit / duplicate / import a blueprint. Settings are picked from the full catalogue (right) and edited with
 * typed controls (left), so nobody has to guess a setting id or its accepted values.
 */
export function BlueprintEditor({ blueprint, initial, onClose, onSaved }: {
  /** Set when editing an existing blueprint. */
  blueprint?: Blueprint;
  /** Prefill for create / duplicate / import. */
  initial?: BlueprintInput;
  onClose: () => void;
  onSaved: (blueprint: Blueprint) => void;
}) {
  const { t } = useTranslation();
  const { catalog } = useCatalog();
  const seed = blueprint ?? initial;
  const nextKey = useRef(0);
  const [name, setName] = useState(seed?.name ?? '');
  const [description, setDescription] = useState(seed?.description ?? '');
  const [items, setItems] = useState<Draft[]>(() => (seed?.items ?? []).map((item) => ({
    key: nextKey.current++, target: item.target, value: item.value,
  })));
  const [showErrors, setShowErrors] = useState(false);
  // Items are added and set by clicking, which the dialog cannot notice by itself.
  const contents = JSON.stringify([name, description, items.map(({ target, value }) => [target, value])]);
  const [pristine] = useState(contents);

  const save = useMutation({
    mutationFn: (input: BlueprintInput) => blueprint ? blueprintsApi.update(blueprint.id, input) : blueprintsApi.create(input),
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: blueprintsKey });
      notify.success(t(blueprint ? 'bp_saved' : 'bp_created'), result.blueprint.name);
      onSaved(result.blueprint);
    },
  });

  const added = new Set(items.map((item) => item.target));
  const errors = new Map(items.map((item) => [item.key,
    item.jsonError ? t('bp_invalidJson') : entryValueError(resolveEntry(item.target, catalog), item.value)]));
  const hasErrors = [...errors.values()].some(Boolean);

  function update(key: number, patch: Partial<Draft>) {
    setItems((current) => current.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (hasErrors || !items.length) { setShowErrors(true); return; }
    save.mutate({
      name: name.trim(),
      description: description.trim() || undefined,
      items: items.map(({ target, value }) => ({ target, value })),
    });
  }

  return <Modal size="full" title={t(blueprint ? 'bp_editorEdit' : 'bp_editorCreate')} busy={save.isPending} onClose={onClose}
    dirty={contents !== pristine}>
    <form className="grid gap-5" onSubmit={submit}>
      <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)]">
        <Input label={t('bp_name')} placeholder={t('bp_namePlaceholder')} required minLength={2} maxLength={100}
          value={name} onChange={(event) => setName(event.target.value)} />
        <Input label={t('bp_descriptionLabel')} maxLength={500} value={description}
          onChange={(event) => setDescription(event.target.value)} />
      </div>
      <div className="grid gap-4 lg:h-[min(34rem,58dvh)] lg:grid-cols-[minmax(0,1fr)_21rem]">
        <section aria-label={t('bp_items')} className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-kumo-line">
          <div className="flex items-center justify-between gap-2 border-b border-kumo-hairline bg-kumo-elevated px-3 py-2.5">
            <h3 className="fh-section-title">{t('bp_items')}</h3>
            <span className="text-xs text-kumo-subtle tabular-nums">{t('bp_settingsCount', { count: items.length })}</span>
          </div>
          <div className="min-h-48 flex-1 overflow-y-auto">
            {items.length === 0 && <EmptyState compact title={t('bp_itemsEmpty')} />}
            {items.map((item) => {
              const entry = resolveEntry(item.target, catalog);
              const label = entryLabel(entry, item.target, t);
              const error = showErrors ? errors.get(item.key) : item.jsonError ? t('bp_invalidJson') : null;
              return <div key={item.key}
                className="grid gap-3 border-b border-kumo-hairline px-3 py-3 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_15rem_2rem] sm:items-start">
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium text-kumo-default">{label}</span>
                    <PlanTag entry={entry} />
                  </div>
                  <code className="block truncate font-mono text-[0.6875rem] text-kumo-subtle">{entry ? entry.id : item.target}</code>
                  {entry
                    ? <p className="mt-1 line-clamp-2 text-xs text-kumo-subtle">{entryDescription(entry, t)}</p>
                    : <p className="mt-1 text-xs text-kumo-danger">{t('bp_unknownTarget')}</p>}
                </div>
                <div className="grid min-w-0 gap-1">
                  <ValueControl entry={entry} draft={item} label={label} onChange={(patch) => update(item.key, patch)} />
                  {error && !item.jsonError && <span className="text-xs text-kumo-danger">{error}</span>}
                </div>
                <Button type="button" size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('bp_remove', { name: label })}
                  onClick={() => setItems((current) => current.filter((other) => other.key !== item.key))} />
              </div>;
            })}
          </div>
        </section>
        <CatalogBrowser catalog={catalog} added={added}
          onAdd={(entry) => setItems((current) => current.some((item) => item.target === entry.target) ? current
            : [...current, { key: nextKey.current++, target: entry.target, value: entry.defaultValue }])} />
      </div>
      {showErrors && hasErrors && <p className="text-sm text-kumo-danger">{t('bp_fixErrors')}</p>}
      <ErrorNotice error={save.error} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant="primary" icon={FloppyDiskIcon} loading={save.isPending}
          disabled={!items.length || name.trim().length < 2}>{t(blueprint ? 'bp_save' : 'bp_create')}</Button>
      </div>
    </form>
  </Modal>;
}
