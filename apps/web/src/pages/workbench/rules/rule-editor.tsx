import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { BookmarkSimpleIcon, FloppyDiskIcon, RocketLaunchIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { DetailList, Section } from '../../../components/layout';
import { ActionBadge } from '../../../components/rules-ui';
import { DateValue, ErrorNotice, Modal, Select } from '../../../components/ui';
import { CopyButton, JsonView } from '../../../components/workbench-ui';
import { ApiError, type PlanId } from '../../../lib/api';
import {
  rulesApi, type PhaseState, type RuleInput, type RuleOperationResult, type RulePosition, type RulesetIssue, type RulesetRule,
} from '../../../lib/api-rules';
import { templateRuleFrom } from '../rule-templates';
import { RuleSummary } from '../rules-tools';
import { ActionParams, RateLimitFields } from './action-params';
import { ExpressionField } from './expression-field';
import { actionLabel, blankRule, phaseActions, phaseDescription, phaseLabel } from './phases';
import {
  displayRule, draftFromRule, ruleFromDraft, usesRegex, validateDraft, withAction, type RuleDraft,
} from './rule-model';
import { TemplateFormModal } from './template-form';
import { templateCategories, useTemplates } from './template-picker';

export type EditorTarget =
  | { kind: 'create'; seed?: RulesetRule }
  | { kind: 'edit'; rule: RulesetRule };

/** Where a rule is saved: the zone's phase entry point unless an editor is given another (an account ruleset). */
export interface RuleStore {
  create: (input: { rule: RuleInput; position?: RulePosition }) => Promise<RuleOperationResult>;
  update: (ruleId: string, input: { rule?: Partial<RuleInput> }) => Promise<RuleOperationResult>;
}

/** 422 plan issues, else nothing (the error banner shows the message). */
function issuesOf(error: unknown): RulesetIssue[] {
  return error instanceof ApiError && Array.isArray(error.details.issues) ? (error.details.issues as RulesetIssue[]) : [];
}

/**
 * Structured rule editor (create / edit) for one phase: name, expression (builder or Wirefilter),
 * action limited to the phase, and the action's parameters; live preview on the right. Saves to the zone's phase
 * (`zoneId`) or, with `store` and `accountId`, to a ruleset of the account.
 */
export function RuleEditor({ zoneId, accountId, store, title, createLabel, phase, plan, regexAllowed, target, onClose, onSaved }: {
  zoneId?: string;
  /** The account whose lists expressions may name, when there is no zone. */
  accountId?: string;
  store?: RuleStore;
  /** The dialog title in place of "New rule · <phase>". */
  title?: string;
  /** The create button's label in place of "Deploy" (a rule saved to a ruleset is not deployed yet). */
  createLabel?: string;
  phase: PhaseState;
  plan: PlanId;
  regexAllowed: boolean;
  target: EditorTarget;
  onClose: () => void;
  onSaved: (result: RuleOperationResult, created: boolean) => void;
}) {
  const { t } = useTranslation();
  const phaseKey = phase.phase;
  const editing = target.kind === 'edit' ? target.rule : null;
  const [draft, setDraft] = useState<RuleDraft>(() =>
    draftFromRule(editing ?? (target.kind === 'create' && target.seed ? { ...blankRule(phaseKey), ...target.seed } : blankRule(phaseKey)), phaseKey));
  const [placeAt, setPlaceAt] = useState<'last' | 'first'>('last');
  const [attempted, setAttempted] = useState(false);
  const [templateRule, setTemplateRule] = useState<RuleInput | null>(null);
  const templates = useTemplates();
  const actions = phaseActions(phaseKey);
  const actionOptions = (draft.action && !actions.includes(draft.action) ? [draft.action, ...actions] : actions)
    .map((value) => ({ value, label: t('rul_act_' + value, { defaultValue: value }) }));
  const rule = useMemo(() => ruleFromDraft(draft, phaseKey), [draft, phaseKey]);
  // Conditions picked in the builder are not typed, so the dialog cannot notice them by itself.
  const [pristine] = useState(() => JSON.stringify(rule));
  const errors = validateDraft(draft, phaseKey);
  const valid = Object.keys(errors).length === 0;
  const error = (field: string) => (attempted && errors[field] ? t(errors[field]!) : null);
  const duplicate = phase.rules.findIndex((other) => other.id !== editing?.id && typeof other.expression === 'string' &&
    other.expression.trim() === draft.expression.trim() && draft.expression.trim() !== '');
  const atQuota = !editing && phase.used !== null && phase.used >= phase.limit;

  const destination = store ?? {
    create: (input) => rulesApi.createRule(zoneId!, phaseKey, input),
    update: (ruleId, input) => rulesApi.updateRule(zoneId!, phaseKey, ruleId, input),
  } satisfies RuleStore;
  const save = useMutation({
    mutationFn: () => editing?.id
      ? destination.update(editing.id, { rule })
      : destination.create({ rule: displayRule(rule), ...(placeAt === 'first' && phase.rules.length ? { position: { index: 1 } } : {}) }),
    onSuccess: (result) => onSaved(result, !editing),
  });
  const issues = issuesOf(save.error);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAttempted(true);
    if (!valid || save.isPending) return;
    save.mutate();
  }

  return <Modal size="full" busy={save.isPending} onClose={onClose} dirty={JSON.stringify(rule) !== pristine}
    title={title ?? t(editing ? 'rul_editRuleTitle' : 'rul_newRuleTitle', { phase: phaseLabel(t, phaseKey, phase.label) })}
    description={phaseDescription(t, phaseKey)}>
    <form className="grid gap-6" onSubmit={submit} noValidate>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="grid min-w-0 content-start gap-7">
          <Section title={t('rul_secRule')}>
            <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
              <Input label={t('rul_ruleName')} className="w-full" maxLength={500} value={draft.description}
                placeholder={t('rul_ruleNamePlaceholder')} description={t('rul_ruleNameHint')}
                onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
              <div className="grid gap-1.5 sm:pt-0.5">
                <span className="text-sm font-medium">{t('rul_colEnabled')}</span>
                <Switch aria-label={t('rul_colEnabled')} checked={draft.enabled} onCheckedChange={(enabled) => setDraft({ ...draft, enabled })} />
              </div>
            </div>
            {!editing && phase.rules.length > 0 && <div className="max-w-xs">
              <Select label={t('rul_placeAt')} value={placeAt} onChange={(value) => setPlaceAt(value as 'first' | 'last')}
                options={[{ value: 'last', label: t('rul_placeLast') }, { value: 'first', label: t('rul_placeFirst') }]} />
            </div>}
          </Section>

          <Section title={t('rul_secWhen')} description={t('rul_secWhenHint')}>
            <ExpressionField zoneId={zoneId} accountId={accountId} phase={phaseKey} value={draft.expression} regexAllowed={regexAllowed} error={error('expression')}
              action={draft.action} parameters={rule.action_parameters}
              onChange={(expression) => setDraft((current) => ({ ...current, expression }))} />
          </Section>

          {phaseKey === 'http_ratelimit' && <Section title={t('rul_secRate')} description={t('rul_secRateHint')}>
            <RateLimitFields phase={phaseKey} plan={plan} draft={draft} onChange={setDraft} error={error} />
          </Section>}

          <Section title={t('rul_secThen')}>
            {actionOptions.length > 1
              ? <div className="max-w-sm">
                <Select label={t('rul_action')} value={draft.action} description={t('rul_actDesc_' + draft.action, { defaultValue: '' }) || undefined}
                  onChange={(action) => setDraft(withAction(draft, phaseKey, action))} options={actionOptions} />
              </div>
              : <p className="m-0 text-sm">
                <span className="text-kumo-subtle">{t('rul_action')}: </span>
                <span className="font-medium">{actionLabel(t, draft.action)}</span>
              </p>}
            <ActionParams phase={phaseKey} plan={plan} zoneId={zoneId} draft={draft} onChange={setDraft} error={error} />
          </Section>
        </div>

        <aside className="grid min-w-0 content-start gap-4 lg:sticky lg:top-0 lg:self-start">
          <Section title={t('rul_preview')}>
            <div className="grid gap-3 rounded-lg border border-kumo-hairline p-3">
              <div className="flex min-w-0 items-center justify-between gap-2">
                <span className="truncate text-sm font-medium" title={draft.description || undefined}>{draft.description || t('rul_untitled')}</span>
                <ActionBadge action={draft.action} label={actionLabel(t, draft.action, rule.action_parameters)} />
              </div>
              {draft.expression.trim()
                ? <RuleSummary expression={draft.expression} action={draft.action} parameters={rule.action_parameters} />
                : <p className="m-0 text-xs text-kumo-subtle">{t('rul_previewEmpty')}</p>}
              {!draft.enabled && <p className="m-0 text-xs text-kumo-subtle">{t('rul_previewDisabled')}</p>}
            </div>
            {!regexAllowed && usesRegex(draft.expression) && <Banner variant="alert" size="sm" description={t('rul_regexNotAllowed')} />}
            {duplicate >= 0 && <Banner variant="alert" size="sm" description={t('rul_duplicateExpression', { index: duplicate + 1 })} />}
            {atQuota && <Banner variant="error" size="sm" description={t('rul_quotaReached', { limit: phase.limit })} />}
            <div className="grid gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-kumo-subtle">{t('rul_ruleJson')}</span>
                <CopyButton size="xs" text={JSON.stringify(displayRule(rule), null, 2)} />
              </div>
              <JsonView value={displayRule(rule)} className="max-h-72 text-[0.7rem]" />
            </div>
          </Section>
        </aside>
      </div>

      {(save.error || issues.length > 0) && <div className="grid gap-2">
        <ErrorNotice error={save.error} />
        {issues.length > 1 && <ul className="m-0 list-disc pl-5 text-xs text-kumo-danger">
          {issues.map((issue, index) => <li key={index}>{issue.message}</li>)}
        </ul>}
      </div>}
      {attempted && !valid && <p role="alert" className="m-0 text-xs text-kumo-danger">{t('rul_fixErrors')}</p>}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-kumo-hairline pt-4">
        <Button type="button" variant="ghost" icon={BookmarkSimpleIcon} disabled={!draft.expression.trim()}
          onClick={() => setTemplateRule(displayRule(rule))}>{t('rul_saveAsTemplate')}</Button>
        <div className="flex gap-2">
          <Button type="button" onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
          <Button type="submit" variant="primary" icon={editing || createLabel ? FloppyDiskIcon : RocketLaunchIcon} loading={save.isPending} disabled={atQuota}>
            {editing ? t('rul_saveRule') : createLabel ?? t('rul_deployRule')}
          </Button>
        </div>
      </div>
    </form>
    {templateRule && <TemplateFormModal target={{ kind: 'create', phase: phaseKey, rule: templateRuleFrom(templateRule) }}
      categories={templateCategories(templates.data)} onClose={() => setTemplateRule(null)} />}
  </Modal>;
}

/** Read-only view of a rule for users without `rulesets:write`. */
export function RuleDetail({ phase, rule, index, onClose }: { phase: PhaseState; rule: RulesetRule; index: number; onClose: () => void }) {
  const { t } = useTranslation();
  const expression = typeof rule.expression === 'string' ? rule.expression : '';
  const params = rule.action_parameters && Object.keys(rule.action_parameters).length ? rule.action_parameters : null;
  return <Modal size="xl" title={(typeof rule.description === 'string' && rule.description) || t('rul_untitled')}
    description={phaseLabel(t, phase.phase, phase.label)} onClose={onClose}>
    <div className="grid gap-5">
      <DetailList items={[
        [t('rul_order'), <span className="tabular-nums">#{index + 1}</span>],
        [t('rul_colEnabled'), rule.enabled === false ? t('disabled') : t('enabled')],
        [t('rul_colAction'), <ActionBadge action={rule.action} label={actionLabel(t, rule.action, rule.action_parameters)} />],
        [t('rul_colUpdated'), rule.last_updated ? <DateValue value={Date.parse(rule.last_updated)} /> : null],
        rule.id ? [t('rul_ruleId'), <code className="text-xs">{rule.id}</code>] : null,
      ]} />
      <Section title={t('rul_expression')}>
        <pre className="code-block max-h-64 overflow-auto whitespace-pre-wrap break-words">{expression}</pre>
        {expression && <div className="rounded-lg bg-kumo-elevated px-3 py-2">
          <RuleSummary expression={expression} action={rule.action} parameters={rule.action_parameters} />
        </div>}
      </Section>
      {(params || rule.ratelimit) && <Section title={t('rul_parameters')}>
        <JsonView value={{ ...(params ? { action_parameters: params } : {}), ...(rule.ratelimit ? { ratelimit: rule.ratelimit } : {}) }} />
      </Section>}
      <div className="flex justify-end">
        <Button onClick={onClose}>{t('close')}</Button>
      </div>
    </div>
  </Modal>;
}
