import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { PlusIcon, XIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Select } from '../../../components/ui';
import { Segmented } from '../../../components/workbench-ui';
import { FieldMessage } from '../../../components/rules-ui';
import {
  OPERATORS_BY_TYPE, RULE_FIELDS, buildExpression, fieldDef, langOf, parseExpression,
  type BuilderOperator, type Condition,
} from '../../../lib/wirefilter';
import { RuleSummary } from '../rules-tools';
import { usesRegex } from './rule-model';

type Node = NonNullable<ReturnType<typeof parseExpression>>;
type CmpNode = Extract<Node, { kind: 'cmp' }>;
type ValueNode = NonNullable<CmpNode['right']>;

const MAX_EXPRESSION = 4096;

function literal(value: ValueNode): string | null {
  if (value.kind === 'set') return null;
  return value.value;
}

function conditionOf(node: Node): Condition | null {
  if (node.kind === 'not') {
    const inner = conditionOf(node.item);
    if (!inner) return null;
    if (inner.operator === 'contains') return { ...inner, operator: 'not_contains' };
    if (inner.operator === 'in') return { ...inner, operator: 'not_in' };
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
  const allowed = OPERATORS_BY_TYPE[def.type];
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
export function conditionsFromExpression(expression: string): { conditions: Condition[]; combiner: 'and' | 'or' } | null {
  const trimmed = expression.trim();
  if (!trimmed) return { conditions: [emptyCondition()], combiner: 'and' };
  const node = parseExpression(trimmed);
  if (!node) return null;
  const combiner = node.kind === 'or' ? 'or' : 'and';
  const items = node.kind === 'and' || node.kind === 'or' ? node.items : [node];
  const conditions = items.map(conditionOf);
  if (conditions.some((item) => item === null)) return null;
  return { conditions: conditions as Condition[], combiner };
}

export const emptyCondition = (): Condition => ({ field: 'http.request.uri.path', operator: 'starts_with', value: '' });

function ConditionRows({ conditions, combiner, onChange }: {
  conditions: Condition[];
  combiner: 'and' | 'or';
  onChange: (conditions: Condition[], combiner: 'and' | 'or') => void;
}) {
  const { t, i18n } = useTranslation();
  const lang = langOf(i18n.resolvedLanguage);

  function update(index: number, patch: Partial<Condition>) {
    onChange(conditions.map((item, i) => {
      if (i !== index) return item;
      const next = { ...item, ...patch };
      if (patch.field) {
        const ops = OPERATORS_BY_TYPE[fieldDef(patch.field)?.type ?? 'string'];
        if (!ops.includes(next.operator)) next.operator = ops[0]!;
      }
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
      return <div key={index} className="grid items-center gap-2 sm:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)_minmax(0,1.4fr)_2rem]">
        <Select size="sm" aria-label={t('rul_field')} className="w-full" value={condition.field}
          onChange={(value) => update(index, { field: value })}
          options={RULE_FIELDS.map((item) => ({ value: item.field, label: lang === 'zh' ? item.zh : item.en }))} />
        <Select size="sm" aria-label={t('rul_operator')} className="w-full" value={condition.operator}
          onChange={(value) => update(index, { operator: value as BuilderOperator })}
          options={OPERATORS_BY_TYPE[type].map((op) => ({ value: op, label: t('rul_op_' + op) }))} />
        {type === 'boolean'
          ? <span className="truncate text-xs text-kumo-subtle">{t('rul_noValueNeeded')}</span>
          : <Input size="sm" className="w-full font-mono" aria-label={t('rul_value')} value={condition.value}
            placeholder={listOperator ? t('rul_listValuesHint') : def?.placeholder}
            onChange={(event) => update(index, { value: event.target.value })} />}
        <Button size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('rul_removeCondition')}
          disabled={conditions.length === 1} onClick={() => onChange(conditions.filter((_, i) => i !== index), combiner)} />
      </div>;
    })}
    <div>
      <Button size="sm" icon={PlusIcon} onClick={() => onChange([...conditions, emptyCondition()], combiner)}>{t('rul_addCondition')}</Button>
    </div>
  </div>;
}

/**
 * Rule expression input: a field / operator / value builder for common conditions and a raw
 * Wirefilter editor, plus the natural-language reading of the result.
 */
export function ExpressionField({ value, onChange, regexAllowed, error, action, parameters, label }: {
  value: string;
  onChange: (expression: string) => void;
  regexAllowed: boolean;
  error?: string | null;
  action?: string;
  parameters?: unknown;
  label?: string;
}) {
  const { t } = useTranslation();
  const initial = conditionsFromExpression(value);
  const [mode, setMode] = useState<'builder' | 'editor'>(() => (initial && !value.trim()) ? 'builder' : 'editor');
  const [rows, setRows] = useState(() => initial ?? { conditions: [emptyCondition()], combiner: 'and' as const });
  const [builderBlocked, setBuilderBlocked] = useState(false);
  /** The builder's "incomplete" hint waits for the first edit instead of greeting an empty form with an error. */
  const [touched, setTouched] = useState(false);
  const regex = !regexAllowed && usesRegex(value);
  const incomplete = mode === 'builder' && buildExpression(rows.conditions, rows.combiner) === null;

  function switchMode(next: 'builder' | 'editor') {
    if (next === 'builder') {
      const parsed = conditionsFromExpression(value);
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

  return <div className="grid gap-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs font-medium text-kumo-subtle">{label ?? t('rul_expression')}</span>
      <Segmented label={t('rul_expressionMode')} value={mode} onChange={switchMode}
        options={[{ value: 'builder', label: t('rul_modeBuilder') }, { value: 'editor', label: t('rul_modeEditor') }]} />
    </div>
    {builderBlocked && <Banner variant="alert" size="sm" description={t('rul_builderTooComplex')} />}
    {mode === 'builder' && <ConditionRows conditions={rows.conditions} combiner={rows.combiner} onChange={changeRows} />}
    <div className="grid gap-1">
      <textarea
        className="code-input min-h-28"
        aria-label={t('rul_expression')}
        spellCheck={false}
        readOnly={mode === 'builder'}
        maxLength={MAX_EXPRESSION}
        value={value}
        placeholder={mode === 'builder' ? t('rul_expressionIncomplete') : 'http.request.uri.path eq "/admin"'}
        onChange={(event) => onChange(event.target.value)}
      />
      <div className="flex items-start justify-between gap-3 text-xs">
        <span className="text-kumo-subtle">{mode === 'builder' ? t('rul_builderHint') : t('rul_editorHint')}</span>
        <span className="shrink-0 tabular-nums text-kumo-subtle">{value.length} / {MAX_EXPRESSION}</span>
      </div>
      <FieldMessage error={error ?? (touched && incomplete && !value ? t('rul_expressionIncomplete') : null)} />
    </div>
    {regex && <Banner variant="alert" size="sm" description={t('rul_regexNotAllowed')} />}
    {value.trim() && <div className="rounded-lg bg-kumo-elevated px-3 py-2">
      <RuleSummary expression={value} action={action} parameters={parameters} />
    </div>}
  </div>;
}
