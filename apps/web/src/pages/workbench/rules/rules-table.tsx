import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import {
  ArrowDownIcon, ArrowLineDownIcon, ArrowLineUpIcon, ArrowUpIcon, BookmarkSimpleIcon, CopySimpleIcon, PencilSimpleIcon,
  TrashIcon, WarningIcon,
} from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { ClampedCode, RowActions } from '../../../components/layout';
import { ActionBadge } from '../../../components/rules-ui';
import { DateValue } from '../../../components/ui';
import type { RulesetRule } from '../../../lib/api-rules';
import { actionLabel } from './phases';
import { usesRegex } from './rule-model';

export type RuleRowAction = 'edit' | 'duplicate' | 'top' | 'up' | 'down' | 'bottom' | 'template' | 'delete';

/**
 * Rules of one phase with a fixed column plan: order, enabled, name, expression (2 lines, full text in
 * the title / on expand), action, last updated, actions menu. Explanations live in the rule editor.
 */
export function RulesTable({ rows, total, regexAllowed, canWrite, busyRuleId, onOpen, onToggle, onAction }: {
  /** Visible rules with their position in the phase (the list may be filtered). */
  rows: Array<{ rule: RulesetRule; index: number }>;
  total: number;
  regexAllowed: boolean;
  canWrite: boolean;
  /** Rule whose write is in flight (its switch and menu are disabled). */
  busyRuleId: string | null;
  onOpen: (rule: RulesetRule) => void;
  onToggle: (rule: RulesetRule, enabled: boolean) => void;
  onAction: (action: RuleRowAction, rule: RulesetRule, index: number) => void;
}) {
  const { t } = useTranslation();
  const last = total - 1;
  return <div className="overflow-x-auto">
    <Table layout="fixed" className="data-table min-w-[52rem] text-sm" aria-label={t('rul_rulesTable')}>
      <colgroup>
        <col className="w-14" />
        <col className="w-[4.5rem]" />
        <col className="w-[22%]" />
        <col />
        <col className="w-36" />
        <col className="w-40" />
        <col className="w-14" />
      </colgroup>
      <Table.Header>
        <Table.Row>
          <Table.Head>#</Table.Head>
          <Table.Head>{t('rul_colEnabled')}</Table.Head>
          <Table.Head>{t('rul_colName')}</Table.Head>
          <Table.Head>{t('rul_colExpression')}</Table.Head>
          <Table.Head>{t('rul_colAction')}</Table.Head>
          <Table.Head>{t('rul_colUpdated')}</Table.Head>
          <Table.Head><span className="sr-only">{t('moreActions')}</span></Table.Head>
        </Table.Row>
      </Table.Header>
      <Table.Body>
        {rows.map(({ rule, index }) => {
          const id = rule.id ?? String(index);
          const expression = typeof rule.expression === 'string' ? rule.expression : '';
          const description = typeof rule.description === 'string' ? rule.description.trim() : '';
          const busy = busyRuleId === rule.id;
          const regex = !regexAllowed && usesRegex(expression);
          const label = actionLabel(t, rule.action, rule.action_parameters);
          return <Table.Row key={id} data-clickable="" className="cursor-pointer" onClick={() => onOpen(rule)}>
            <Table.Cell className="tabular-nums text-kumo-subtle">
              <span className="inline-flex items-center gap-1">
                {index + 1}
                {regex && <span className="inline-flex text-kumo-warning" title={t('rul_regexRuleWarning')}>
                  <WarningIcon size={14} aria-hidden />
                  <span className="sr-only">{t('rul_regexRuleWarning')}</span>
                </span>}
              </span>
            </Table.Cell>
            <Table.Cell onClick={(event) => event.stopPropagation()}>
              <Switch size="sm" aria-label={t('rul_toggleRule', { name: description || `#${index + 1}` })}
                checked={rule.enabled !== false} disabled={!canWrite || busy || !rule.id}
                onCheckedChange={(enabled) => onToggle(rule, enabled)} />
            </Table.Cell>
            <Table.Cell>
              <span className={'block truncate ' + (description ? 'font-medium' : 'text-kumo-subtle')} title={description || undefined}>
                {description || t('rul_untitled')}
              </span>
            </Table.Cell>
            <Table.Cell>
              <ClampedCode text={expression} lines={2} />
            </Table.Cell>
            <Table.Cell><ActionBadge action={rule.action} label={label} /></Table.Cell>
            <Table.Cell>{rule.last_updated ? <DateValue value={Date.parse(rule.last_updated)} /> : <span className="text-kumo-subtle">—</span>}</Table.Cell>
            <Table.Cell className="text-right" onClick={(event) => event.stopPropagation()}>
              <RowActions label={t('rul_ruleActions', { name: description || `#${index + 1}` })} actions={[
                { label: canWrite ? t('edit') : t('rul_view'), icon: PencilSimpleIcon, onSelect: () => onAction('edit', rule, index) },
                canWrite && { label: t('rul_duplicate'), icon: CopySimpleIcon, onSelect: () => onAction('duplicate', rule, index), disabled: busy || !rule.id },
                canWrite && { label: t('rul_moveTop'), icon: ArrowLineUpIcon, onSelect: () => onAction('top', rule, index), disabled: busy || index === 0, separated: true },
                canWrite && { label: t('rul_moveUp'), icon: ArrowUpIcon, onSelect: () => onAction('up', rule, index), disabled: busy || index === 0 },
                canWrite && { label: t('rul_moveDown'), icon: ArrowDownIcon, onSelect: () => onAction('down', rule, index), disabled: busy || index === last },
                canWrite && { label: t('rul_moveBottom'), icon: ArrowLineDownIcon, onSelect: () => onAction('bottom', rule, index), disabled: busy || index === last },
                canWrite && { label: t('rul_saveAsTemplate'), icon: BookmarkSimpleIcon, onSelect: () => onAction('template', rule, index), separated: true },
                canWrite && { label: t('delete'), icon: TrashIcon, danger: true, onSelect: () => onAction('delete', rule, index), disabled: busy || !rule.id, separated: true },
              ]} />
            </Table.Cell>
          </Table.Row>;
        })}
      </Table.Body>
    </Table>
  </div>;
}
