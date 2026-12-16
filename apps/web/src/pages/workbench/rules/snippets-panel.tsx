import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowDownIcon, ArrowUpIcon, ArrowsClockwiseIcon, CodeIcon, EyeIcon, LinkBreakIcon, PencilSimpleIcon, PlusIcon, TrashIcon, WarningIcon,
} from '@phosphor-icons/react';
import {
  CreateSnippetSchema, SNIPPET_MAX_BYTES, SNIPPET_RUNTIME, SNIPPET_TEMPLATE, snippetBytes, type CreateSnippetInput,
} from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { z } from 'zod';
import { useCan } from '../../../components/access';
import { ClampedCode, EmptyState, ListItem, Panel, RowActions, Section, SkeletonBlock, SkeletonRows, Toolbar } from '../../../components/layout';
import { FieldMessage, QuotaBar, QuotaCount } from '../../../components/rules-ui';
import { DateValue, ErrorNotice, FormActions, Modal, Select } from '../../../components/ui';
import { formatBytes } from '../../../components/workbench-ui';
import { queryClient, type PlanId } from '../../../lib/api';
import {
  ruleInputs, snippetKeys, snippetsApi, type SnippetCode, type SnippetModule, type SnippetRule, type SnippetsOverview,
} from '../../../lib/api-snippets';
import { useFormCheck } from '../../../lib/form-check';
import { optimistic } from '../../../lib/optimistic';
import { notify } from '../../../lib/toast';
import { deleteWithUndo, notifyWithUndo, serverData } from '../../../lib/undo';
import { ExpressionField } from './expression-field';

/** `item` that opens the create dialog. Snippet names are `[a-z0-9_]`, so no snippet can be called this. */
export const NEW_SNIPPET = 'new-snippet';

/** Module a new snippet starts with. */
const FIRST_MODULE = 'snippet.js';

export function useSnippetsOverview(zoneId: string, plan: PlanId) {
  return useQuery({
    queryKey: snippetKeys.overview(zoneId),
    queryFn: ({ signal }) => snippetsApi.overview(zoneId, signal),
    // Free zones have no snippets; the panel says so without asking.
    enabled: plan !== 'free',
  });
}

/** Entry of the rules tab's phase list, with the zone's snippet quota. */
export function SnippetsListItem({ zoneId, plan, selected, onSelect }: { zoneId: string; plan: PlanId; selected: boolean; onSelect: () => void }) {
  const { t } = useTranslation();
  const overview = useSnippetsOverview(zoneId, plan);
  const data = overview.data;
  return <ListItem selected={selected} onSelect={onSelect} title={t('snp_title')}
    trailing={plan === 'free'
      ? <span className="text-xs text-kumo-subtle">{t('snp_needsPlan')}</span>
      : overview.isError
        ? <span className="inline-flex text-kumo-warning"><WarningIcon size={14} aria-hidden /><span className="sr-only">{t('error')}</span></span>
        : <QuotaCount used={data ? data.snippets.length : null} limit={data?.limit ?? 0} />}
    meta={data && <span className="mt-1 block pr-1"><QuotaBar used={data.snippets.length} limit={data.limit} label={t('snp_quota')} /></span>} />;
}

/** Rules are matched by id; Cloudflare gives every rule one, the fallback is for safety. */
const sameRule = (a: SnippetRule, b: SnippetRule) =>
  a.id && b.id ? a.id === b.id : a.snippet_name === b.snippet_name && a.expression === b.expression;

/** The rules as the server last sent them (pending deletes still in), for writes that replace the whole list. */
async function serverRules(zoneId: string) {
  return (serverData<SnippetsOverview>(snippetKeys.overview(zoneId)) ?? await snippetsApi.overview(zoneId)).rules;
}

function moveRule(rules: SnippetRule[], rule: SnippetRule, by: -1 | 1) {
  const from = rules.findIndex((other) => sameRule(other, rule));
  const to = from + by;
  if (from < 0 || to < 0 || to >= rules.length) return rules;
  const next = [...rules];
  [next[from], next[to]] = [next[to]!, next[from]!];
  return next;
}

const latest = (...dates: Array<string | null | undefined>) =>
  Math.max(...dates.map((date) => (date ? Date.parse(date) : NaN)).filter((value) => !Number.isNaN(value)), -Infinity);

interface RulesChange {
  apply: (rules: SnippetRule[]) => SnippetRule[];
  done?: () => void;
}

type Row = { rule: SnippetRule; index: number; name: string } | { rule: null; index: -1; name: string };

/**
 * Snippets of a zone, shown in the rules tab (`view=snippets`): the ordered snippet rules and the snippets that
 * have none, with code editing, enabling, reordering and deleting. `item` = snippet name or {@link NEW_SNIPPET}.
 */
export function SnippetsPanel({ zoneId, plan, regexAllowed, item, onItem }: {
  zoneId: string;
  plan: PlanId;
  regexAllowed: boolean;
  item: string | undefined;
  onItem: (item: string | undefined) => void;
}) {
  const { t, i18n } = useTranslation();
  const canWrite = useCan('rulesets:write');
  const overview = useSnippetsOverview(zoneId, plan);
  const key = snippetKeys.overview(zoneId);

  const write = useMutation(optimistic(key, (data: SnippetsOverview, change: RulesChange) => ({ ...data, rules: change.apply(data.rules) }), {
    mutationFn: async (change: RulesChange) => snippetsApi.rules(zoneId, ruleInputs(change.apply(await serverRules(zoneId)))),
    failed: t('snp_saveFailed'),
    onSuccess: (_, change) => change.done?.(),
  }));

  const toggle = (rule: SnippetRule, enabled: boolean) => write.mutate({
    apply: (rules) => rules.map((other) => (sameRule(other, rule) ? { ...other, enabled } : other)),
    done: () => notifyWithUndo(t(enabled ? 'snp_ruleEnabled' : 'snp_ruleDisabled', { name: rule.snippet_name }),
      () => toggle({ ...rule, enabled }, !enabled)),
  });

  const move = (rule: SnippetRule, index: number, by: -1 | 1) => write.mutate({
    apply: (rules) => moveRule(rules, rule, by),
    done: () => notifyWithUndo(t('snp_moved', { name: rule.snippet_name, position: index + by + 1 }), () => move(rule, index + by, by === 1 ? -1 : 1)),
  });

  const removeRule = (rule: SnippetRule) => deleteWithUndo<SnippetsOverview>({
    queryKey: key,
    hide: (data) => ({ ...data, rules: data.rules.filter((other) => !sameRule(other, rule)) }),
    commit: async () => snippetsApi.rules(zoneId, ruleInputs((await serverRules(zoneId)).filter((other) => !sameRule(other, rule)))),
    message: t('snp_ruleRemoved', { name: rule.snippet_name }),
  });

  const remove = (name: string) => deleteWithUndo<SnippetsOverview>({
    queryKey: key,
    hide: (data) => ({
      ...data,
      snippets: data.snippets.filter((snippet) => snippet.name !== name),
      rules: data.rules.filter((rule) => rule.snippet_name !== name),
    }),
    // The server takes the snippet's rules out first; Cloudflare refuses to delete a snippet a rule still runs.
    commit: () => snippetsApi.remove(zoneId, name),
    message: t('ux_deleted', { name }),
  });

  const data = overview.data;
  const atQuota = Boolean(data && data.snippets.length >= data.limit);
  // With nothing listed yet the empty state carries the create button.
  const empty = Boolean(data && !data.snippets.length && !data.rules.length);
  const createButton = canWrite && plan !== 'free' && <Button size="sm" variant="primary" icon={PlusIcon} disabled={!data || atQuota}
    title={atQuota && data ? t('snp_quotaReached', { limit: data.limit }) : undefined} onClick={() => onItem(NEW_SNIPPET)}>{t('snp_create')}</Button>;

  const frame = (children: ReactNode) => <Panel title={t('snp_title')} description={t('snp_description')} actions={<>
    {plan !== 'free' && <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} title={t('refresh')}
      loading={overview.isFetching} onClick={() => void overview.refetch()} />}
    {!empty && createButton}
  </>}>{children}</Panel>;

  if (plan === 'free') return frame(<EmptyState icon={CodeIcon} title={t('snp_planTitle')} description={t('snp_planDescription')} />);
  if (overview.isPending) return frame(<SkeletonRows rows={4} columns={5} />);
  if (overview.isError) return frame(<div className="p-4"><ErrorNotice error={overview.error} retry={() => void overview.refetch()} /></div>);
  const snippets = data!.snippets;
  const rules = data!.rules;

  const ruled = new Set(rules.map((rule) => rule.snippet_name));
  const rows: Row[] = [
    ...rules.map((rule, index) => ({ rule, index, name: rule.snippet_name })),
    ...snippets.filter((snippet) => !ruled.has(snippet.name)).map((snippet) => ({ rule: null, index: -1 as const, name: snippet.name })),
  ];
  const modified = new Map(snippets.map((snippet) => [snippet.name, snippet.modified_on ?? snippet.created_on]));
  const busy = write.isPending;
  const open = (name: string) => onItem(name);
  const editing = item && item !== NEW_SNIPPET && snippets.some((snippet) => snippet.name === item) ? item : null;

  return <>
    {frame(<>
      <Toolbar end={<span className="inline-flex items-center gap-2">
        <span className="text-xs text-kumo-subtle">{t('snp_quota')}</span>
        <span className="w-24"><QuotaBar used={snippets.length} limit={data!.limit} label={t('snp_quota')} /></span>
        <QuotaCount used={snippets.length} limit={data!.limit} />
      </span>}>
        <span className="text-xs text-kumo-subtle">{t('snp_limits', {
          cpu: SNIPPET_RUNTIME.cpuMs, memory: SNIPPET_RUNTIME.memoryMb, size: formatBytes(data!.maxBytes, i18n.resolvedLanguage), subrequests: data!.subrequests,
        })}</span>
      </Toolbar>
      {rows.length === 0
        ? <EmptyState icon={CodeIcon} title={t('snp_emptyTitle')} description={t(canWrite ? 'snp_emptyDescription' : 'snp_emptyReadOnly')}
          action={createButton && !atQuota && <Button variant="primary" icon={PlusIcon} onClick={() => onItem(NEW_SNIPPET)}>{t('snp_create')}</Button>} />
        : <div className="overflow-x-auto">
          <Table layout="fixed" className="data-table min-w-[48rem] text-sm" aria-label={t('snp_table')}>
            <colgroup>
              <col className="w-14" />
              <col className="w-[5.5rem]" />
              <col className="w-[26%]" />
              <col />
              <col className="w-40" />
              <col className="w-14" />
            </colgroup>
            <Table.Header>
              <Table.Row>
                <Table.Head>#</Table.Head>
                <Table.Head>{t('rul_colEnabled')}</Table.Head>
                <Table.Head>{t('snp_colSnippet')}</Table.Head>
                <Table.Head>{t('snp_colRule')}</Table.Head>
                <Table.Head>{t('rul_colUpdated')}</Table.Head>
                <Table.Head><span className="sr-only">{t('moreActions')}</span></Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              {rows.map((row) => {
                const { rule, index, name } = row;
                const updated = latest(rule?.last_updated, modified.get(name));
                return <Table.Row key={rule ? rule.id ?? `${name}#${index}` : name} data-clickable="" className="cursor-pointer"
                  data-disabled={rule && !rule.enabled ? '' : undefined} onClick={() => open(name)}>
                  <Table.Cell className="tabular-nums text-kumo-subtle">{rule ? index + 1 : '—'}</Table.Cell>
                  <Table.Cell onClick={(event) => event.stopPropagation()}>
                    {rule
                      ? <Switch size="sm" aria-label={t('snp_toggle', { name })} checked={rule.enabled} disabled={!canWrite || busy}
                        onCheckedChange={(enabled) => toggle(rule, enabled)} />
                      : <Badge variant="outline">{t('snp_noRule')}</Badge>}
                  </Table.Cell>
                  <Table.Cell>
                    <span className="block truncate font-mono text-sm font-medium" title={name}>{name}</span>
                    {rule?.description && <span className="block truncate text-xs text-kumo-subtle" title={rule.description}>{rule.description}</span>}
                  </Table.Cell>
                  <Table.Cell>
                    {rule ? <ClampedCode text={rule.expression} lines={2} /> : <span className="text-xs text-kumo-subtle">{t('snp_noRuleHint')}</span>}
                  </Table.Cell>
                  <Table.Cell>{Number.isFinite(updated) ? <DateValue value={updated} /> : <span className="text-kumo-subtle">—</span>}</Table.Cell>
                  <Table.Cell className="text-right" onClick={(event) => event.stopPropagation()}>
                    <RowActions label={t('snp_actions', { name })} actions={[
                      canWrite && !rule && { label: t('snp_addRule'), icon: PlusIcon, onSelect: () => open(name) },
                      { label: canWrite ? t('snp_edit') : t('snp_view'), icon: canWrite ? PencilSimpleIcon : EyeIcon, onSelect: () => open(name) },
                      canWrite && rule && rules.length > 1 && { label: t('rul_moveUp'), icon: ArrowUpIcon, separated: true,
                        disabled: busy || index === 0, onSelect: () => move(rule, index, -1) },
                      canWrite && rule && rules.length > 1 && { label: t('rul_moveDown'), icon: ArrowDownIcon,
                        disabled: busy || index === rules.length - 1, onSelect: () => move(rule, index, 1) },
                      canWrite && rule && { label: t('snp_removeRule'), icon: LinkBreakIcon, separated: true, disabled: busy, onSelect: () => removeRule(rule) },
                      canWrite && { label: t('snp_delete'), icon: TrashIcon, danger: true, separated: !rule, disabled: busy, onSelect: () => remove(name) },
                    ]} />
                  </Table.Cell>
                </Table.Row>;
              })}
            </Table.Body>
          </Table>
        </div>}
    </>)}
    {item === NEW_SNIPPET && canWrite && !atQuota && <SnippetForm zoneId={zoneId} overview={data!} regexAllowed={regexAllowed} onClose={() => onItem(undefined)} />}
    {editing && <SnippetEditor key={editing} zoneId={zoneId} name={editing} overview={data!} regexAllowed={regexAllowed}
      readOnly={!canWrite} onClose={() => onItem(undefined)} />}
  </>;
}

/** Loads a snippet's code, then shows the form (or the code read-only for people who cannot change rules). */
function SnippetEditor({ zoneId, name, overview, regexAllowed, readOnly, onClose }: {
  zoneId: string;
  name: string;
  overview: SnippetsOverview;
  regexAllowed: boolean;
  readOnly: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const code = useQuery({ queryKey: snippetKeys.code(zoneId, name), queryFn: ({ signal }) => snippetsApi.code(zoneId, name, signal) });
  if (code.data) return <SnippetForm zoneId={zoneId} code={code.data} overview={overview} regexAllowed={regexAllowed} readOnly={readOnly} onClose={onClose} />;
  return <Modal size="full" title={t(readOnly ? 'snp_viewTitle' : 'snp_editTitle', { name })} onClose={onClose}>
    {code.isError ? <ErrorNotice error={code.error} retry={() => void code.refetch()} /> : <SkeletonBlock className="h-[28rem]" />}
  </Modal>;
}

interface RuleDraft {
  expression: string;
  description: string;
  enabled: boolean;
}

/** Create a snippet (no `code`) or change one: its code and the rule that runs it. */
function SnippetForm({ zoneId, code, overview, regexAllowed, readOnly = false, onClose }: {
  zoneId: string;
  code?: SnippetCode;
  overview: SnippetsOverview;
  regexAllowed: boolean;
  readOnly?: boolean;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const existing = code?.name;
  const ownRules = existing ? overview.rules.filter((rule) => rule.snippet_name === existing) : [];
  const initialRule: RuleDraft = { expression: ownRules[0]?.expression ?? '', description: ownRules[0]?.description ?? '', enabled: ownRules[0]?.enabled ?? true };
  const mainModule = code?.mainModule ?? FIRST_MODULE;
  const initialModules: SnippetModule[] = code?.modules ?? [{ name: FIRST_MODULE, content: SNIPPET_TEMPLATE }];

  const [name, setName] = useState('');
  const [modules, setModules] = useState(initialModules);
  const [current, setCurrent] = useState(mainModule);
  const [hasRule, setHasRule] = useState(existing ? ownRules.length > 0 : true);
  const [rule, setRule] = useState(initialRule);

  const values: CreateSnippetInput = { name: existing ?? name, modules, mainModule, ...(hasRule ? { rule } : {}) };
  const codeChanged = JSON.stringify(modules) !== JSON.stringify(initialModules);
  const ruleChanged = hasRule !== ownRules.length > 0 || (hasRule && JSON.stringify(rule) !== JSON.stringify(initialRule));
  const dirty = Boolean(name.trim()) || codeChanged || ruleChanged;

  const save = useMutation({
    mutationFn: async (input: z.output<typeof CreateSnippetSchema>): Promise<'created' | 'saved' | 'unchanged'> => {
      if (!existing) {
        await snippetsApi.create(zoneId, input);
        return 'created';
      }
      if (codeChanged) await snippetsApi.save(zoneId, existing, { modules: input.modules, mainModule: input.mainModule });
      if (ruleChanged) {
        const rules = await serverRules(zoneId);
        const at = rules.findIndex((other) => other.snippet_name === existing);
        const next = input.rule
          ? at >= 0
            ? rules.map((other, index) => (index === at ? { ...other, ...input.rule } : other))
            : [...rules, { id: null, snippet_name: existing, last_updated: null, ...input.rule }]
          : rules.filter((_, index) => index !== at);
        await snippetsApi.rules(zoneId, ruleInputs(next));
      }
      return codeChanged || ruleChanged ? 'saved' : 'unchanged';
    },
    onSuccess: (outcome) => {
      notify.success(t(outcome === 'created' ? 'snp_created' : outcome === 'saved' ? 'snp_saved' : 'rul_noChanges'), existing ?? name.trim());
      onClose();
      void queryClient.invalidateQueries({ queryKey: snippetKeys.all(zoneId) });
    },
    // A code upload that worked before the rules failed is still saved: show it.
    onError: () => void queryClient.invalidateQueries({ queryKey: snippetKeys.all(zoneId) }),
  });
  const check = useFormCheck(CreateSnippetSchema, values, save.error, { fields: ['name', 'modules', 'mainModule', 'rule'] });

  const codeError = check.error('modules') ?? check.error('mainModule');
  const bytes = snippetBytes(modules);
  const module = modules.find((entry) => entry.name === current) ?? modules[0]!;
  const fmt = (value: number) => formatBytes(value, i18n.resolvedLanguage);
  const limits: Array<[string, string]> = [
    [t('snp_limitCpu'), `${SNIPPET_RUNTIME.cpuMs} ms`],
    [t('snp_limitMemory'), `${SNIPPET_RUNTIME.memoryMb} MB`],
    [t('snp_limitSubrequests'), String(overview.subrequests)],
    [t('snp_limitSnippets'), `${overview.snippets.length} / ${overview.limit}`],
  ];

  const title = existing ? t(readOnly ? 'snp_viewTitle' : 'snp_editTitle', { name: existing }) : t('snp_createTitle');
  return <Modal size="full" title={title} description={t('snp_editorDescription')} busy={save.isPending} dirty={!readOnly && dirty} onClose={onClose}>
    <form className="grid gap-6" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_19rem]">
        <div className="grid min-w-0 content-start gap-7">
          {!existing && <div className="max-w-md">
            <Input label={t('snp_name')} className="w-full font-mono" maxLength={50} autoComplete="off" spellCheck={false} autoFocus
              value={name} placeholder="security_headers" description={t('snp_nameHint')}
              onChange={(event) => setName(event.target.value)} {...check.field('name')} />
          </div>}

          <Section title={t('snp_secCode')} description={t('snp_codeHint', { max: fmt(SNIPPET_MAX_BYTES) })}
            actions={modules.length > 1 && <div className="w-60">
              <Select aria-label={t('snp_module')} size="sm" value={module.name} onChange={setCurrent}
                options={modules.map((entry) => ({ value: entry.name, label: entry.name + (entry.name === mainModule ? ` (${t('snp_mainModule')})` : '') }))} />
            </div>}>
            <textarea aria-label={t('snp_codeLabel', { module: module.name })} className="code-input min-h-[24rem] text-xs leading-5" wrap="off"
              spellCheck={false} autoComplete="off" readOnly={readOnly} value={module.content} aria-invalid={codeError ? true : undefined}
              onChange={(event) => setModules(modules.map((entry) => (entry.name === module.name ? { ...entry, content: event.target.value } : entry)))} />
            <FieldMessage error={codeError} />
          </Section>

          <Section title={t('snp_secRule')} description={t('snp_secRuleHint')}>
            {readOnly
              ? ownRules[0]
                ? <div className="grid gap-2">
                  {ownRules[0].description && <p className="m-0 text-sm">{ownRules[0].description}</p>}
                  <ClampedCode text={ownRules[0].expression} lines={6} />
                  {!ownRules[0].enabled && <p className="m-0 text-xs text-kumo-subtle">{t('snp_ruleOff')}</p>}
                </div>
                : <p className="m-0 text-sm text-kumo-subtle">{t('snp_noRuleHint')}</p>
              : <>
                <Checkbox label={t('snp_hasRule')} checked={hasRule} onCheckedChange={(on) => setHasRule(on === true)} />
                {hasRule
                  ? <>
                    <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
                      <Input label={t('snp_ruleDescription')} className="w-full" maxLength={500} value={rule.description}
                        placeholder={t('snp_ruleDescriptionPlaceholder')} onChange={(event) => setRule({ ...rule, description: event.target.value })}
                        {...check.field('rule.description')} />
                      <div className="grid gap-1.5 sm:pt-0.5">
                        <span className="text-sm font-medium">{t('rul_colEnabled')}</span>
                        <Switch aria-label={t('rul_colEnabled')} checked={rule.enabled} onCheckedChange={(enabled) => setRule({ ...rule, enabled })} />
                      </div>
                    </div>
                    <ExpressionField zoneId={zoneId} value={rule.expression} regexAllowed={regexAllowed} error={check.error('rule.expression')}
                      onChange={(expression) => setRule((draft) => ({ ...draft, expression }))} />
                  </>
                  : <p className="m-0 text-xs text-kumo-subtle">{t('snp_hasRuleOff')}</p>}
              </>}
            {ownRules.length > 1 && <p className="m-0 text-xs text-kumo-subtle">{t('snp_otherRules', { count: ownRules.length - 1 })}</p>}
          </Section>
        </div>

        <aside className="grid min-w-0 content-start gap-4 lg:sticky lg:top-0 lg:self-start">
          <Section title={t('snp_runtime')}>
            <div className="grid gap-1.5">
              <div className="flex items-baseline justify-between gap-2 text-sm">
                <span>{t('snp_size')}</span>
                <span className={'tabular-nums ' + (bytes > SNIPPET_MAX_BYTES ? 'text-kumo-danger' : 'text-kumo-subtle')}>{fmt(bytes)} / {fmt(SNIPPET_MAX_BYTES)}</span>
              </div>
              <QuotaBar used={bytes} limit={SNIPPET_MAX_BYTES} label={t('snp_size')} />
            </div>
            <dl className="m-0 grid gap-1.5 text-sm">
              {limits.map(([label, value]) => <div key={label} className="flex items-baseline justify-between gap-2">
                <dt>{label}</dt>
                <dd className="m-0 tabular-nums text-kumo-subtle">{value}</dd>
              </div>)}
            </dl>
          </Section>
        </aside>
      </div>
      {!readOnly && <ErrorNotice error={save.error} fields={check.shownAt} />}
      {readOnly
        ? <div className="flex justify-end"><Button onClick={onClose}>{t('close')}</Button></div>
        : <FormActions submit={existing ? t('save') : t('snp_create')} onClose={onClose} busy={save.isPending} />}
    </form>
  </Modal>;
}
