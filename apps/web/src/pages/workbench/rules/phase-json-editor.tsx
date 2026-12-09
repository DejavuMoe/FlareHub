import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { FloppyDiskIcon } from '@phosphor-icons/react';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CodeArea } from '../../../components/rules-ui';
import { ErrorNotice, Modal } from '../../../components/ui';
import { ApiError } from '../../../lib/api';
import { rulesApi, writableRule, type PhasePutResult, type PhaseState, type RulesetIssue, type RulesetRule } from '../../../lib/api-rules';
import { phaseLabel } from './phases';
import { usesRegex } from './rule-model';

/**
 * Advanced mode: edit the whole phase as a JSON array of rules (replaces the entry point ruleset in
 * one snapshot-tracked write). Rule ids are reassigned by Cloudflare on this path.
 */
export function PhaseJsonEditor({ zoneId, phase, regexAllowed, onClose, onSaved }: {
  zoneId: string;
  phase: PhaseState;
  regexAllowed: boolean;
  onClose: () => void;
  onSaved: (result: PhasePutResult) => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState(() => JSON.stringify(phase.rules.map((rule) => writableRule(rule)), null, 2));
  const [description, setDescription] = useState(phase.description ?? '');
  let parsed: RulesetRule[] | null = null;
  let parseError = '';
  try {
    const value = JSON.parse(text) as unknown;
    if (!Array.isArray(value) || value.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) parseError = t('rul_jsonMustBeArray');
    else parsed = value as RulesetRule[];
  } catch (error) {
    parseError = t('rul_jsonInvalid', { message: (error as Error).message });
  }
  const regexRules = (parsed ?? []).filter((rule) => typeof rule.expression === 'string' && usesRegex(rule.expression)).length;
  const overQuota = parsed !== null && parsed.length > phase.limit;
  const save = useMutation({
    mutationFn: () => rulesApi.putPhase(zoneId, phase.phase, { rules: parsed ?? [], ...(description.trim() ? { description: description.trim() } : {}) }),
    onSuccess: onSaved,
  });
  const issues = save.error instanceof ApiError && Array.isArray(save.error.details.issues) ? save.error.details.issues as RulesetIssue[] : [];

  return <Modal size="full" title={t('rul_jsonTitle', { phase: phaseLabel(t, phase.phase, phase.label) })}
    description={t('rul_jsonDescription')} busy={save.isPending} onClose={onClose}>
    <div className="grid gap-4">
      <CodeArea label={t('rul_jsonRules')} rows={18} value={text} onChange={(value) => { setText(value); save.reset(); }}
        error={parseError || null} description={t('rul_jsonCount', { count: parsed?.length ?? 0, limit: phase.limit })} />
      <Input label={t('rul_rulesetDescription')} className="w-full" maxLength={500} value={description}
        onChange={(event) => setDescription(event.target.value)} />
      {overQuota && <Banner variant="error" size="sm" description={t('rul_jsonOverQuota', { count: parsed!.length, limit: phase.limit })} />}
      {!regexAllowed && regexRules > 0 && <Banner variant="alert" size="sm" description={t('rul_jsonRegex', { count: regexRules })} />}
      <ErrorNotice error={save.error} />
      {issues.length > 1 && <ul className="m-0 list-disc pl-5 text-xs text-kumo-danger">
        {issues.map((issue, index) => <li key={index}>{issue.ruleIndex !== undefined && `#${issue.ruleIndex + 1} `}{issue.message}</li>)}
      </ul>}
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
        <Button variant="primary" icon={FloppyDiskIcon} loading={save.isPending} disabled={!parsed || overQuota} onClick={() => save.mutate()}>
          {t('rul_jsonSave')}
        </Button>
      </div>
    </div>
  </Modal>;
}
