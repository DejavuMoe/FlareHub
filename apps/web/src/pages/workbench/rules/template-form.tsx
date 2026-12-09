import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { FloppyDiskIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Section } from '../../../components/layout';
import { CodeArea, FieldMessage } from '../../../components/rules-ui';
import { ErrorNotice, Modal, Select } from '../../../components/ui';
import { queryClient } from '../../../lib/api';
import {
  RULE_PHASES, ruleTemplatesApi, templatesKey, type RuleTemplate, type RuleTemplateInput, type TemplateRule,
} from '../../../lib/api-rules';
import { notify } from '../../../lib/toast';
import { RuleSummary } from '../rules-tools';
import { blankRule, phaseLabel } from './phases';

export type TemplateFormTarget =
  | { kind: 'create'; phase: string; rule?: Partial<TemplateRule> }
  | { kind: 'edit'; template: RuleTemplate };

const pretty = (value: unknown) => JSON.stringify(value, null, 2);

function templateRuleOf(rule: Partial<TemplateRule> & Record<string, unknown>): TemplateRule {
  return {
    description: typeof rule.description === 'string' ? rule.description : '',
    expression: typeof rule.expression === 'string' ? rule.expression : '',
    action: typeof rule.action === 'string' ? rule.action : '',
    enabled: rule.enabled !== false,
    ...(rule.action_parameters && Object.keys(rule.action_parameters).length ? { action_parameters: rule.action_parameters } : {}),
    ...(rule.ratelimit ? { ratelimit: rule.ratelimit } : {}),
    ...(rule.logging ? { logging: rule.logging } : {}),
  };
}

function parseRule(text: string): { rule: TemplateRule | null; error: string | null } {
  try {
    const value = JSON.parse(text) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { rule: null, error: 'rul_tplRuleObject' };
    const rule = templateRuleOf(value as Record<string, unknown>);
    if (!rule.expression.trim() || !rule.action) return { rule: null, error: 'rul_tplRuleFields' };
    return { rule, error: null };
  } catch {
    return { rule: null, error: 'rul_tplRuleJson' };
  }
}

/**
 * Create / edit a user template: metadata plus the rule it inserts (JSON, prefilled from the rule
 * being saved). Used by "Save as template" and the template library.
 */
export function TemplateFormModal({ target, categories, onClose, onSaved }: {
  target: TemplateFormTarget;
  categories: string[];
  onClose: () => void;
  onSaved?: (template: RuleTemplate) => void;
}) {
  const { t } = useTranslation();
  const existing = target.kind === 'edit' ? target.template : null;
  const initialPhase = existing?.phase ?? (target.kind === 'create' ? target.phase : RULE_PHASES[0]);
  const initialRule = existing?.rule ?? templateRuleOf({ ...blankRule(initialPhase), ...(target.kind === 'create' ? target.rule : {}) } as Record<string, unknown>);
  const [name, setName] = useState(existing?.name ?? (initialRule.description || ''));
  const [description, setDescription] = useState(existing?.description ?? '');
  const [phase, setPhase] = useState(initialPhase);
  const [category, setCategory] = useState(existing?.category ?? '');
  const [tags, setTags] = useState((existing?.tags ?? []).join(', '));
  const [ruleText, setRuleText] = useState(pretty(initialRule));
  const [attempted, setAttempted] = useState(false);
  const parsed = parseRule(ruleText);
  const nameError = attempted && !name.trim() ? t('rul_tplNameRequired') : null;

  const save = useMutation({
    mutationFn: (input: RuleTemplateInput) => existing ? ruleTemplatesApi.update(existing.id, input) : ruleTemplatesApi.create(input),
    onSuccess: (template) => {
      queryClient.setQueryData<RuleTemplate[]>(templatesKey, (list) => {
        const rest = (list ?? []).filter((item) => item.id !== template.id);
        return [...rest, template].sort((a, b) => a.phase.localeCompare(b.phase) || a.name.localeCompare(b.name));
      });
      void queryClient.invalidateQueries({ queryKey: templatesKey });
      notify.success(t(existing ? 'rul_tplUpdated' : 'rul_tplCreated'), template.name);
      onSaved?.(template);
      onClose();
    },
  });

  function changePhase(next: string) {
    // A rule still at the blank default follows the phase; anything the user typed is kept.
    if (ruleText === pretty(templateRuleOf(blankRule(phase) as Record<string, unknown>))) {
      setRuleText(pretty(templateRuleOf(blankRule(next) as Record<string, unknown>)));
    }
    setPhase(next);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAttempted(true);
    if (!name.trim() || !parsed.rule || save.isPending) return;
    save.mutate({
      name: name.trim(),
      description: description.trim(),
      phase,
      category: category.trim(),
      tags: tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
      rule: parsed.rule,
    });
  }

  return <Modal size="xl" busy={save.isPending} onClose={onClose}
    title={t(existing ? 'rul_tplEditTitle' : 'rul_tplSaveTitle')} description={t('rul_tplFormDescription')}>
    <form className="grid gap-6" onSubmit={submit} noValidate>
      <Section title={t('rul_tplSecAbout')}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Input label={t('name')} className="w-full" maxLength={120} required value={name} error={nameError ?? undefined}
            placeholder={t('rul_tplNamePlaceholder')} onChange={(event) => setName(event.target.value)} />
          <Select label={t('rul_phase')} value={phase} onChange={changePhase}
            options={RULE_PHASES.map((value) => ({ value, label: phaseLabel(t, value) }))} />
          <div className="grid content-start gap-1.5">
            <Input label={t('rul_tplCategory')} className="w-full" maxLength={40} value={category}
              placeholder={t('rul_tplCategoryPlaceholder')} onChange={(event) => setCategory(event.target.value)} />
            {categories.length > 0 && <div className="flex flex-wrap gap-1">
              {categories.slice(0, 8).map((item) => <Button key={item} type="button" size="xs" variant={item === category ? 'secondary' : 'ghost'}
                onClick={() => setCategory(item)}>{item}</Button>)}
            </div>}
          </div>
          <Input label={t('rul_tplTags')} className="w-full" value={tags} description={t('rul_tplTagsHint')}
            placeholder="waf, admin" onChange={(event) => setTags(event.target.value)} />
        </div>
        <CodeArea label={t('description')} rows={2} value={description} onChange={setDescription}
          placeholder={t('rul_tplDescriptionPlaceholder')} />
      </Section>
      <Section title={t('rul_tplSecRule')} description={t('rul_tplRuleHint')}>
        <CodeArea label={t('rul_ruleJson')} rows={10} value={ruleText} onChange={setRuleText}
          error={attempted || ruleText !== pretty(initialRule) ? (parsed.error ? t(parsed.error) : null) : null} />
        {parsed.rule && <div className="rounded-lg bg-kumo-elevated px-3 py-2">
          <RuleSummary expression={parsed.rule.expression} action={parsed.rule.action} parameters={parsed.rule.action_parameters} />
        </div>}
      </Section>
      <ErrorNotice error={save.error} />
      <FieldMessage error={attempted && (!name.trim() || !parsed.rule) ? t('rul_fixErrors') : null} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant="primary" icon={FloppyDiskIcon} loading={save.isPending}>{t('rul_tplSave')}</Button>
      </div>
    </form>
  </Modal>;
}
