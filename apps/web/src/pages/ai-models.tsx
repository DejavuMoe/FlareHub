import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowSquareOutIcon, BrainIcon, FunnelSimpleXIcon } from '@phosphor-icons/react';
import type { AiCatalog, AiModel } from '@flarehub/shared';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ProductUnavailable } from '../components/ai-products-ui';
import { DataTable, tableColumns } from '../components/data-table';
import { DetailList, EmptyState, SearchField, SkeletonBlock, SkeletonRows, Toolbar } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ErrorNotice, Modal, Select } from '../components/ui';
import { CopyButton, JsonView, Panel, Segmented, compactNumber } from '../components/workbench-ui';
import { workersAiApi, workersAiKeys } from '../lib/api-ai-products';

const route = getRouteApi('/_app/ai-models');

type Capability = 'functionCalling' | 'lora';
const CAPABILITIES: Capability[] = ['functionCalling', 'lora'];

function money(value: number, currency: string, locale?: string) {
  return new Intl.NumberFormat(locale, { style: 'currency', currency, maximumSignificantDigits: 4 }).format(value);
}

function Capabilities({ model }: { model: AiModel }) {
  const { t } = useTranslation();
  return <span className="flex flex-wrap gap-1">
    {model.functionCalling && <Badge variant="blue">{t('wai_cap_functionCalling')}</Badge>}
    {model.lora && <Badge variant="purple">{t('wai_cap_lora')}</Badge>}
    {model.beta && <Badge variant="outline">{t('wai_beta')}</Badge>}
    {model.deprecated ? <Badge variant="error">{t('wai_deprecated')}</Badge>
      : model.deprecationDate && <Badge variant="warning">{t('wai_retiring')}</Badge>}
  </span>;
}

// =======================================================================================
// One model
// =======================================================================================

function ModelDialog({ accountId, model, onClose }: { accountId: string; model: AiModel; onClose: () => void }) {
  const { t, i18n } = useTranslation();
  const [part, setPart] = useState<'input' | 'output'>('input');
  const schema = useQuery({ queryKey: workersAiKeys.schema(accountId, model.name), queryFn: ({ signal }) => workersAiApi.schema(accountId, model.name, signal), staleTime: 60 * 60_000 });
  const shown = new Set(['context_window', 'price', 'function_calling', 'lora', 'beta', 'planned_deprecation_date', 'info', 'terms']);
  const others = model.properties.filter((property) => !shown.has(property.id));
  return <Modal title={model.name} size="xl" onClose={onClose}
    description={<span className="flex flex-wrap items-center gap-2">{model.task && <Badge variant="neutral">{model.task.name}</Badge>}<Capabilities model={model} /></span>}>
    <div className="grid gap-4">
      <p className="text-sm text-kumo-default">{model.description}</p>
      <div className="flex items-center gap-2 rounded-lg bg-kumo-tint px-3 py-2">
        <code className="min-w-0 flex-1 truncate font-mono text-xs">{model.name}</code>
        <CopyButton text={model.name} size="xs" label={t('wai_copyName')} />
      </div>
      {model.deprecationDate && <p className={'rounded-lg px-3 py-2 text-sm ' + (model.deprecated ? 'bg-kumo-danger-tint' : 'bg-kumo-warning-tint')}>
        {t(model.deprecated ? 'wai_deprecatedOn' : 'wai_retiresOn', { date: model.deprecationDate })}
      </p>}
      <div className="rounded-lg px-4 py-3 ring ring-kumo-hairline">
        <DetailList items={[
          [t('wai_author'), model.author ?? '—'],
          [t('wai_contextWindow'), model.contextWindow ? t('wai_tokens', { count: model.contextWindow, value: compactNumber(model.contextWindow, i18n.resolvedLanguage) }) : '—'],
          [t('wai_pricing'), model.pricing.length ? <span className="grid gap-0.5">
            {model.pricing.map((price) => <span key={price.unit} className="tabular-nums">{money(price.price, price.currency, i18n.resolvedLanguage)} <span className="text-kumo-subtle">{price.unit}</span></span>)}
          </span> : <span className="text-kumo-subtle">{t('wai_noPrice')}</span>],
          [t('wai_added'), <IsoDate value={model.createdAt?.replace(' ', 'T') ?? null} />],
          ...others.map((property): [string, string] => [property.id, property.value]),
          Boolean(model.infoUrl || model.termsUrl) && [t('wai_links'), <span className="flex flex-wrap gap-3">
            {model.infoUrl && <a href={model.infoUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-kumo-link hover:underline">{t('wai_docs')}<ArrowSquareOutIcon size={12} aria-hidden /></a>}
            {model.termsUrl && <a href={model.termsUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-kumo-link hover:underline">{t('wai_terms')}<ArrowSquareOutIcon size={12} aria-hidden /></a>}
          </span>],
        ]} />
      </div>
      <section className="grid gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">{t('wai_schema')}</h3>
          <Segmented label={t('wai_schema')} value={part} onChange={setPart} options={[{ value: 'input', label: t('wai_input') }, { value: 'output', label: t('wai_output') }]} />
        </div>
        {schema.isPending ? <SkeletonBlock className="h-48 rounded-lg" />
          : schema.isError ? <ErrorNotice error={schema.error} retry={() => void schema.refetch()} />
            : <div className="grid gap-1.5">
              <div className="flex justify-end"><CopyButton text={JSON.stringify(schema.data[part], null, 2)} size="xs" label={t('wai_copySchema')} /></div>
              <JsonView value={schema.data[part]} className="max-h-96 text-xs" />
            </div>}
      </section>
    </div>
  </Modal>;
}

// =======================================================================================
// Catalogue
// =======================================================================================

function Catalog({ accountId, data, includeDeprecated, onIncludeDeprecated }: {
  accountId: string;
  data: Extract<AiCatalog, { available: true }>;
  includeDeprecated: boolean;
  onIncludeDeprecated: (value: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const [task, setTask] = useState('');
  const [author, setAuthor] = useState('');
  const [caps, setCaps] = useState<Capability[]>([]);
  const [hideBeta, setHideBeta] = useState(false);
  const q = search.q ?? '';
  const setQ = (value: string) => void navigate({ search: (prev) => ({ ...prev, q: value || undefined }), replace: true });
  const open = (name: string | undefined) => void navigate({ search: (prev) => ({ ...prev, item: name }) });

  const models = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return data.models.filter((model) =>
      (!task || model.task?.name === task) && (!author || model.author === author)
      && caps.every((cap) => model[cap]) && (!hideBeta || !model.beta)
      && (!needle || model.name.toLowerCase().includes(needle) || model.description.toLowerCase().includes(needle)));
  }, [data.models, q, task, author, caps, hideBeta]);
  const taskCounts = useMemo(() => new Map(data.tasks.map((entry) => [entry.name, data.models.filter((m) => m.task?.name === entry.name).length])), [data]);
  const authors = useMemo(() => [...new Set([...data.authors.map((a) => a.name), ...data.models.map((m) => m.author).filter((a): a is string => Boolean(a))])].sort(), [data]);
  const filtered = Boolean(q || task || author || caps.length || hideBeta);
  const clear = () => { setQ(''); setTask(''); setAuthor(''); setCaps([]); setHideBeta(false); };
  const selected = data.models.find((model) => model.name === search.item);
  const toggle = (cap: Capability) => setCaps(caps.includes(cap) ? caps.filter((c) => c !== cap) : [...caps, cap]);

  return <>
    <Toolbar end={<span className="text-xs text-kumo-subtle tabular-nums">{t('wai_shown', { shown: models.length, total: data.models.length })}</span>}>
      <SearchField value={q} onChange={setQ} label={t('wai_search')} placeholder={t('wai_searchPlaceholder')} />
      <Select aria-label={t('wai_task')} size="sm" className="w-52" value={task} onChange={setTask}
        options={[{ value: '', label: t('wai_allTasks') }, ...data.tasks.filter((entry) => taskCounts.get(entry.name)).map((entry) => ({ value: entry.name, label: `${entry.name} (${taskCounts.get(entry.name)})` }))]} />
      <Select aria-label={t('wai_author')} size="sm" className="w-44" value={author} onChange={setAuthor}
        options={[{ value: '', label: t('wai_allAuthors') }, ...authors.map((name) => ({ value: name, label: name }))]} />
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('wai_capabilities')}>
        {CAPABILITIES.map((cap) => <Button key={cap} size="sm" variant={caps.includes(cap) ? 'primary' : 'secondary'} aria-pressed={caps.includes(cap)}
          onClick={() => toggle(cap)}>{t('wai_cap_' + cap)}</Button>)}
      </div>
      <Switch size="sm" label={t('wai_hideBeta')} checked={hideBeta} onCheckedChange={setHideBeta} />
      <Switch size="sm" label={t('wai_showDeprecated')} checked={includeDeprecated} onCheckedChange={onIncludeDeprecated} />
    </Toolbar>
    <div className="panel overflow-clip">
      <DataTable label={t('nav_aiModels')} minWidth="56rem" columns={tableColumns(
        [t('wai_model'), t('wai_task'), t('wai_contextWindow'), t('wai_pricing'), t('wai_capabilities')],
        ['', '11rem', '7rem', '12rem', '11rem'],
      )} empty={!models.length && <EmptyState compact icon={BrainIcon} title={t('wai_noMatch')} description={t('wai_noMatchHint')}
        action={filtered && <Button size="sm" icon={FunnelSimpleXIcon} onClick={clear}>{t('wai_clearFilters')}</Button>} />}>
        {models.map((model) => <Table.Row key={model.id} data-clickable="" data-disabled={model.deprecated || undefined} onClick={() => open(model.name)}>
          <Table.Cell>
            <button type="button" className="block max-w-full cursor-pointer truncate text-left font-mono text-xs font-medium text-kumo-link hover:underline" title={model.name}
              onClick={(event) => { event.stopPropagation(); open(model.name); }}>{model.name}</button>
            <span className="block truncate text-xs text-kumo-subtle" title={model.description}>{model.description}</span>
          </Table.Cell>
          <Table.Cell><span className="block truncate text-sm">{model.task?.name ?? '—'}</span></Table.Cell>
          <Table.Cell className="tabular-nums">{model.contextWindow ? compactNumber(model.contextWindow, i18n.resolvedLanguage) : '—'}</Table.Cell>
          <Table.Cell>
            {model.pricing.length ? <span className="block truncate text-xs tabular-nums" title={model.pricing.map((p) => `${money(p.price, p.currency, i18n.resolvedLanguage)} ${p.unit}`).join('\n')}>
              {money(model.pricing[0]!.price, model.pricing[0]!.currency, i18n.resolvedLanguage)} <span className="text-kumo-subtle">{model.pricing[0]!.unit}</span>
            </span> : <span className="text-kumo-subtle">—</span>}
          </Table.Cell>
          <Table.Cell><Capabilities model={model} /></Table.Cell>
        </Table.Row>)}
      </DataTable>
    </div>
    {data.finetunes.length > 0 && <Panel title={t('wai_finetunes')} description={t('wai_finetunesHint')}>
      <DataTable label={t('wai_finetunes')} minWidth="40rem" columns={tableColumns([t('name'), t('wai_baseModel'), t('wai_modifiedAt')], ['', '18rem', '11rem'])}>
        {data.finetunes.map((finetune) => <Table.Row key={finetune.id}>
          <Table.Cell><span className="block truncate font-medium">{finetune.name}</span>
            {finetune.description && <span className="block truncate text-xs text-kumo-subtle">{finetune.description}</span>}</Table.Cell>
          <Table.Cell><code className="block truncate font-mono text-xs">{finetune.model}</code></Table.Cell>
          <Table.Cell><IsoDate value={finetune.modifiedAt ?? finetune.createdAt} /></Table.Cell>
        </Table.Row>)}
      </DataTable>
    </Panel>}
    {selected && <ModelDialog accountId={accountId} model={selected} onClose={() => open(undefined)} />}
  </>;
}

function ModelsConsole({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const [includeDeprecated, setIncludeDeprecated] = useState(false);
  const catalog = useQuery({
    queryKey: workersAiKeys.catalog(accountId, includeDeprecated),
    queryFn: ({ signal }) => workersAiApi.catalog(accountId, includeDeprecated, signal),
    staleTime: 10 * 60_000,
    placeholderData: (previous) => previous,
  });
  if (catalog.isPending) return <><SkeletonBlock className="h-10 rounded-lg" /><div className="panel"><SkeletonRows rows={8} columns={5} /></div></>;
  if (catalog.isError) return <ErrorNotice error={catalog.error} retry={() => void catalog.refetch()} />;
  if (!catalog.data.available) return <ProductUnavailable product={t('wai_product')} refusal={catalog.data} icon={BrainIcon} />;
  return <Catalog accountId={accountId} data={catalog.data} includeDeprecated={includeDeprecated} onIncludeDeprecated={setIncludeDeprecated} />;
}

export function AiModelsPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  return <AccountPage title={t('nav_aiModels')} description={t('wai_pageDescription')} account={search.account} needs={[]}>
    {(accountId) => <ModelsConsole accountId={accountId} />}
  </AccountPage>;
}
