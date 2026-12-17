import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { listKindForField } from '@flarehub/shared';
import { PlusIcon, XIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Select } from '../../../components/ui';
import { Segmented } from '../../../components/workbench-ui';
import { FieldMessage } from '../../../components/rules-ui';
import { findZoneByCfId, zonesQuery } from '../../../lib/api';
import { listKeys, listsApi, type RuleList } from '../../../lib/api-lists';
import {
  expressionLists, listCompletionAt, listProblems, listSuggestions, type ListChoice, type ListProblem,
} from '../../../lib/expression-lists';
import { can } from '../../../lib/permissions';
import {
  buildExpression, builderFields, fieldDef, langOf, listReferences, operatorsFor, parseExpression,
  type BuilderOperator, type Condition,
} from '../../../lib/wirefilter';
import { usePrincipal } from '../../auth';
import { RuleSummary } from '../rules-tools';
import { usesRegex } from './rule-model';

type Node = NonNullable<ReturnType<typeof parseExpression>>;
type CmpNode = Extract<Node, { kind: 'cmp' }>;
type ValueNode = NonNullable<CmpNode['right']>;

const MAX_EXPRESSION = 4096;

const isListOperator = (operator: BuilderOperator) => operator === 'in_list' || operator === 'not_in_list';

function literal(value: ValueNode): string | null {
  if (value.kind === 'set' || value.kind === 'list') return null;
  return value.value;
}

function conditionOf(node: Node): Condition | null {
  if (node.kind === 'not') {
    const inner = conditionOf(node.item);
    if (!inner) return null;
    if (inner.operator === 'contains') return { ...inner, operator: 'not_contains' };
    if (inner.operator === 'in') return { ...inner, operator: 'not_in' };
    if (inner.operator === 'in_list') return { ...inner, operator: 'not_in_list' };
    if (inner.operator === 'is_true') return { ...inner, operator: 'is_false' };
    return null;
  }
  if (node.kind !== 'cmp') return null;
  const { left, op, right } = node;
  if (left.kind === 'fn') {
    if (op || !['starts_with', 'ends_with'].includes(left.name) || left.args.length !== 2) return null;
    const [field, value] = left.args;
    if (field?.kind !== 'field' || !fieldDef(field.name) || value?.kind !== 'str') return null;
    return { field: field.name, operator: left.name as BuilderOperator, value: value.value };
  }
  const def = fieldDef(left.name);
  if (!def) return null;
  if (!op || !right) return def.type === 'boolean' ? { field: left.name, operator: 'is_true', value: '' } : null;
  const allowed = operatorsFor(left.name);
  if (op === 'in' && right.kind === 'list') {
    return allowed.includes('in_list') ? { field: left.name, operator: 'in_list', value: right.name } : null;
  }
  if (op === 'in') {
    if (right.kind !== 'set' || !allowed.includes('in')) return null;
    const items = right.items.map(literal);
    if (items.some((item) => item === null || /[\s,]/.test(item))) return null;
    return { field: left.name, operator: 'in', value: items.join(' ') };
  }
  if (!allowed.includes(op as BuilderOperator)) return null;
  const value = literal(right);
  if (value === null) return null;
  return { field: left.name, operator: op as BuilderOperator, value };
}

/** Reads an expression back into builder rows, or `null` when it is beyond the builder. */
export function conditionsFromExpression(expression: string, phase?: string): { conditions: Condition[]; combiner: 'and' | 'or' } | null {
  const trimmed = expression.trim();
  if (!trimmed) return { conditions: [emptyCondition(phase)], combiner: 'and' };
  const node = parseExpression(trimmed);
  if (!node) return null;
  const combiner = node.kind === 'or' ? 'or' : 'and';
  const items = node.kind === 'and' || node.kind === 'or' ? node.items : [node];
  const conditions = items.map(conditionOf);
  if (conditions.some((item) => item === null)) return null;
  return { conditions: conditions as Condition[], combiner };
}

/** A new builder row: custom error rules start from the response status, everything else from the URI path. */
export const emptyCondition = (phase?: string): Condition => phase === 'http_custom_errors'
  ? { field: 'http.response.code', operator: 'ge', value: '' }
  : { field: 'http.request.uri.path', operator: 'starts_with', value: '' };

interface AccountLists {
  lists: RuleList[];
  enterprise: boolean;
  /** What an expression can reference: the account's IP / hostname / ASN lists, and the managed lists on Enterprise. */
  choices: ListChoice[];
}

/**
 * The lists of the zone's account (or of the account given), for completion and checks. `null` while loading, and for
 * people who cannot read the account: then the editor simply works without them.
 */
function useAccountLists(zoneId: string | undefined, account?: string): AccountLists | null {
  const user = usePrincipal();
  const zones = useQuery({ ...zonesQuery, enabled: !account });
  const accountId = account ?? findZoneByCfId(zones.data?.zones, zoneId ?? '')?.cfAccountId;
  const allowed = Boolean(accountId) && can(user, 'asset:read', { accountId });
  const overview = useQuery({
    queryKey: listKeys.overview(accountId ?? ''),
    queryFn: ({ signal }) => listsApi.overview(accountId!, signal),
    enabled: allowed,
    staleTime: 60_000,
    retry: false,
  });
  if (!allowed || !overview.data) return null;
  const enterprise = overview.data.plan === 'enterprise';
  return { lists: overview.data.lists, enterprise, choices: expressionLists(overview.data.lists, enterprise) };
}

function useChoiceDetail() {
  const { t } = useTranslation();
  return (choice: ListChoice) => choice.managed ? t('rul_listManaged') : t('ls_itemsCount', { count: choice.items ?? 0 });
}

function ConditionRows({ conditions, combiner, lists, phase, onChange }: {
  conditions: Condition[];
  combiner: 'and' | 'or';
  lists: AccountLists | null;
  phase?: string;
  onChange: (conditions: Condition[], combiner: 'and' | 'or') => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = langOf(i18n.resolvedLanguage);
  const detail = useChoiceDetail();

  function update(index: number, patch: Partial<Condition>) {
    onChange(conditions.map((item, i) => {
      if (i !== index) return item;
      const next = { ...item, ...patch };
      if (patch.field) {
        const ops = operatorsFor(patch.field);
        if (!ops.includes(next.operator)) next.operator = ops[0]!;
      }
      // A list name means nothing to a value operator (and an IP is no list name), and lists differ per field.
      if (isListOperator(next.operator) !== isListOperator(item.operator) || (patch.field && isListOperator(next.operator))) next.value = '';
      return next;
    }), combiner);
  }

  return <div className="grid gap-2">
    {conditions.length > 1 && <Segmented label={t('rul_combiner')} value={combiner} onChange={(value) => onChange(conditions, value)}
      options={[{ value: 'and', label: t('rul_combinerAnd') }, { value: 'or', label: t('rul_combinerOr') }]} />}
    {conditions.map((condition, index) => {
      const def = fieldDef(condition.field);
      const type = def?.type ?? 'string';
      const listOperator = condition.operator === 'in' || condition.operator === 'not_in';
      const kind = listKindForField(condition.field);
      const choices = isListOperator(condition.operator) && lists && kind ? lists.choices.filter((choice) => choice.kind === kind) : [];
      return <div key={index} className="grid items-center gap-2 sm:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)_minmax(0,1.4fr)_2rem]">
        <Select size="sm" aria-label={t('rul_field')} className="w-full" value={condition.field}
          onChange={(value) => update(index, { field: value })}
          options={builderFields(phase).map((item) => ({ value: item.field, label: lang === 'zh' ? item.zh : item.en }))} />
        <Select size="sm" aria-label={t('rul_operator')} className="w-full" value={condition.operator}
          onChange={(value) => update(index, { operator: value as BuilderOperator })}
          options={operatorsFor(condition.field).map((op) => ({ value: op, label: t('rul_op_' + op) }))} />
        {type === 'boolean'
          ? <span className="truncate text-xs text-kumo-subtle">{t('rul_noValueNeeded')}</span>
          : isListOperator(condition.operator) && lists && kind
            ? choices.length
              ? <Select size="sm" aria-label={t('rul_list')} className="w-full" value={condition.value} placeholder={t('rul_listPick')}
                onChange={(value) => update(index, { value })}
                options={choices.map((choice) => ({ value: choice.name, label: `${choice.name} · ${detail(choice)}` }))} />
              : <span className="text-xs text-kumo-subtle">{t('rul_listNone', { kind: t('ls_kind_' + kind) })}</span>
            : <Input size="sm" className="w-full font-mono" aria-label={isListOperator(condition.operator) ? t('rul_list') : t('rul_value')}
              value={condition.value}
              placeholder={isListOperator(condition.operator) ? t('rul_listName') : listOperator ? t('rul_listValuesHint') : def?.placeholder}
              onChange={(event) => update(index, { value: event.target.value })} />}
        <Button size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('rul_removeCondition')}
          disabled={conditions.length === 1} onClick={() => onChange(conditions.filter((_, i) => i !== index), combiner)} />
      </div>;
    })}
    <div>
      <Button size="sm" icon={PlusIcon} onClick={() => onChange([...conditions, emptyCondition(phase)], combiner)}>{t('rul_addCondition')}</Button>
    </div>
  </div>;
}

function useProblemText() {
  const { t } = useTranslation();
  return (problem: ListProblem) => {
    switch (problem.problem) {
      case 'missing': return t('rul_listMissing', { name: problem.name });
      case 'redirect': return t('rul_listRedirect', { name: problem.name });
      case 'managedPlan': return t('rul_listManagedPlan', { name: problem.name });
      case 'wrongField': return t('rul_listWrongField', { name: problem.name, kind: t('ls_kind_' + problem.kind), expected: problem.expected, field: problem.field });
    }
  };
}

/**
 * Rule expression input: a field / operator / value builder for common conditions and a raw
 * Wirefilter editor, plus the natural-language reading of the result. Typing `$` in the editor
 * completes the names of the account's lists; references the account cannot satisfy are flagged.
 */
export function ExpressionField({ zoneId, accountId, phase, value, onChange, regexAllowed, error, action, parameters, label }: {
  zoneId?: string;
  /** The account whose lists the expression may name, when there is no zone. */
  accountId?: string;
  /** The rule's phase: response phases offer the response fields in the builder. */
  phase?: string;
  value: string;
  onChange: (expression: string) => void;
  regexAllowed: boolean;
  error?: string | null;
  action?: string;
  parameters?: unknown;
  label?: string;
}) {
  const { t } = useTranslation();
  const lists = useAccountLists(zoneId, accountId);
  const detail = useChoiceDetail();
  const problemText = useProblemText();
  const initial = conditionsFromExpression(value, phase);
  const [mode, setMode] = useState<'builder' | 'editor'>(() => (initial && !value.trim()) ? 'builder' : 'editor');
  const [rows, setRows] = useState(() => initial ?? { conditions: [emptyCondition(phase)], combiner: 'and' as const });
  const [builderBlocked, setBuilderBlocked] = useState(false);
  /** The builder's "incomplete" hint waits for the first edit instead of greeting an empty form with an error. */
  const [touched, setTouched] = useState(false);
  const regex = !regexAllowed && usesRegex(value);
  const incomplete = mode === 'builder' && buildExpression(rows.conditions, rows.combiner) === null;

  // `$name` completion in the editor: the caret position (null while unfocused), the highlighted choice, and the
  // completion last closed with Escape or a choice, which stays closed until the name changes.
  const textarea = useRef<HTMLTextAreaElement>(null);
  const listboxId = useId();
  const [caret, setCaret] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [closed, setClosed] = useState('');
  const completion = mode === 'editor' && lists && caret !== null ? listCompletionAt(value, caret) : null;
  const completionKey = completion ? `${completion.from}:${completion.query}` : '';
  const suggestions = completion && completionKey !== closed ? listSuggestions(lists!.choices, completion) : [];
  const highlighted = Math.min(active, suggestions.length - 1);
  // The name being typed is not a problem yet.
  const problems = lists
    ? listProblems(listReferences(value), lists.lists, lists.enterprise).filter((problem) => problem.name !== completion?.query)
    : [];

  function switchMode(next: 'builder' | 'editor') {
    if (next === 'builder') {
      const parsed = conditionsFromExpression(value, phase);
      if (!parsed) {
        setBuilderBlocked(true);
        return;
      }
      setRows(parsed);
    }
    setBuilderBlocked(false);
    setMode(next);
  }

  function changeRows(conditions: Condition[], combiner: 'and' | 'or') {
    setRows({ conditions, combiner });
    setTouched(true);
    onChange(buildExpression(conditions, combiner) ?? '');
  }

  function trackCaret(element: HTMLTextAreaElement) {
    setCaret(element.selectionStart === element.selectionEnd ? element.selectionStart : null);
  }

  function choose(choice: ListChoice) {
    if (!completion) return;
    const at = completion.from + 1 + choice.name.length;
    onChange(value.slice(0, completion.from) + '$' + choice.name + value.slice(completion.to));
    setCaret(at);
    setClosed(`${completion.from}:${choice.name}`);
    requestAnimationFrame(() => textarea.current?.setSelectionRange(at, at));
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!suggestions.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((highlighted + (event.key === 'ArrowDown' ? 1 : -1) + suggestions.length) % suggestions.length);
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      choose(suggestions[highlighted]!);
    } else if (event.key === 'Escape') {
      // Close the suggestions, not the dialog around the editor.
      event.preventDefault();
      event.stopPropagation();
      setClosed(completionKey);
    }
  }

  const editorHint = mode === 'builder' ? t('rul_builderHint')
    : lists?.choices.length ? `${t('rul_editorHint')} ${t('rul_listHint')}` : t('rul_editorHint');

  return <div className="grid gap-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs font-medium text-kumo-subtle">{label ?? t('rul_expression')}</span>
      <Segmented label={t('rul_expressionMode')} value={mode} onChange={switchMode}
        options={[{ value: 'builder', label: t('rul_modeBuilder') }, { value: 'editor', label: t('rul_modeEditor') }]} />
    </div>
    {builderBlocked && <Banner variant="alert" size="sm" description={t('rul_builderTooComplex')} />}
    {mode === 'builder' && <ConditionRows conditions={rows.conditions} combiner={rows.combiner} lists={lists} phase={phase} onChange={changeRows} />}
    <div className="grid gap-1">
      <div className="relative">
        <textarea
          ref={textarea}
          className="code-input min-h-28"
          aria-label={t('rul_expression')}
          aria-autocomplete={lists ? 'list' : undefined}
          aria-controls={suggestions.length ? listboxId : undefined}
          aria-activedescendant={suggestions.length ? `${listboxId}-${highlighted}` : undefined}
          spellCheck={false}
          readOnly={mode === 'builder'}
          maxLength={MAX_EXPRESSION}
          value={value}
          placeholder={mode === 'builder' ? t('rul_expressionIncomplete') : 'http.request.uri.path eq "/admin"'}
          onChange={(event) => {
            onChange(event.target.value);
            trackCaret(event.target);
            setActive(0);
          }}
          onSelect={(event) => trackCaret(event.currentTarget)}
          onFocus={(event) => trackCaret(event.currentTarget)}
          onBlur={() => setCaret(null)}
          onKeyDown={onKeyDown}
        />
        {/* biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: an ARIA combobox listbox; focus stays in the input */}
        {suggestions.length > 0 && <ul id={listboxId} role="listbox" aria-label={t('rul_listSuggestions')}
          className="absolute inset-x-0 top-full z-20 mt-1 max-h-64 overflow-auto rounded-lg border border-kumo-line bg-kumo-base p-1 shadow-lg">
          {/* biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole lint/a11y/useFocusableInteractive: options are reached through aria-activedescendant, never focused */}
          {suggestions.map((choice, index) => <li key={choice.name} id={`${listboxId}-${index}`} role="option" aria-selected={index === highlighted}
            className={'flex cursor-pointer items-baseline gap-2 rounded-md px-2 py-1.5 text-sm ' + (index === highlighted ? 'bg-kumo-tint' : '')}
            onMouseDown={(event) => {
              event.preventDefault();
              choose(choice);
            }}
            onMouseMove={() => setActive(index)}>
            <span className="font-mono">${choice.name}</span>
            <span className="shrink-0 text-xs text-kumo-subtle">{t('ls_kind_' + choice.kind)} · {detail(choice)}</span>
            {choice.description && <span className="min-w-0 flex-1 truncate text-right text-xs text-kumo-subtle">{choice.description}</span>}
          </li>)}
        </ul>}
      </div>
      <div className="flex items-start justify-between gap-3 text-xs">
        <span className="text-kumo-subtle">{editorHint}</span>
        <span className="shrink-0 tabular-nums text-kumo-subtle">{value.length} / {MAX_EXPRESSION}</span>
      </div>
      <FieldMessage error={error ?? (touched && incomplete && !value ? t('rul_expressionIncomplete') : null)} />
    </div>
    {regex && <Banner variant="alert" size="sm" description={t('rul_regexNotAllowed')} />}
    {problems.length > 0 && <Banner variant="alert" size="sm" description={problems.length === 1 ? problemText(problems[0]!)
      : <ul className="grid list-disc gap-0.5 pl-4">{problems.map((problem) => <li key={problem.problem + problem.name}>{problemText(problem)}</li>)}</ul>} />}
    {value.trim() && <div className="rounded-lg bg-kumo-elevated px-3 py-2">
      <RuleSummary expression={value} action={action} parameters={parameters} />
    </div>}
  </div>;
}
