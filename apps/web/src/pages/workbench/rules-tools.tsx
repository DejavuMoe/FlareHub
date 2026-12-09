import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import {
  BroadcastIcon, ChatCenteredTextIcon, FlaskIcon, PlusIcon, ShieldCheckIcon, TrashIcon, XIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Confirm, DataTable, DateValue, ErrorNotice, Loading, Modal, Select } from '../../components/ui';
import { CopyButton, Panel, Segmented, SuccessNote } from '../../components/workbench-ui';
import {
  ACCESS_RULE_MODES, ACCESS_RULE_TARGETS, RULE_TEMPLATE_CATEGORIES, accessRulesApi, hasCapability, queryClient, rulesToolsApi,
  type AccessRuleInput, type AccessRuleMode, type AccessRuleTarget, type DryRunEvaluation, type LocalizedText,
  type ProbeResult, type RuleExplanation, type RuleTemplate, type RulesetRule,
} from '../../lib/api';
import {
  OPERATORS_BY_TYPE, RULE_FIELDS, buildExpression, explainAction, explainExpression, fieldDef, langOf,
  type BuilderOperator, type Condition, type Lang,
} from '../../lib/wirefilter';
import { usePrincipal } from '../auth';
import { isFreePlanTemplate, localized, resolveTemplates, templateRule, templateTitle } from './rule-templates';

function useLang(): Lang {
  const { i18n } = useTranslation();
  return langOf(i18n.resolvedLanguage);
}

// ---- Natural-language summary ------------------------------------------------------------

function explanationText(value: LocalizedText | RuleExplanation | undefined, lang: Lang) {
  if (!value) return '';
  if (typeof value === 'object' && 'clauses' in value) return lang === 'zh' ? value.zh || value.en : value.en || value.zh;
  return localized(value as LocalizedText, lang);
}

/**
 * Plain-language reading of a rule, shown under its expression. Renders the instant client-side explanation
 * first and upgrades to the server's (`POST /api/rules/explain`) when it answers.
 */
export function RuleSummary({ expression, action, parameters, className = '' }: {
  expression: string;
  action?: string;
  parameters?: unknown;
  className?: string;
}) {
  const lang = useLang();
  const { t } = useTranslation();
  const trimmed = expression.trim();
  const server = useQuery({
    queryKey: ['rules', 'explain', trimmed],
    queryFn: ({ signal }) => rulesToolsApi.explain(trimmed, signal),
    enabled: trimmed.length > 0 && trimmed.length <= 4096,
    staleTime: Infinity,
    gcTime: 30 * 60_000,
    retry: false,
  });
  const condition = (server.data ? explanationText(server.data, lang) : '') || explainExpression(trimmed, lang);
  if (!condition) return null;
  const then = explainAction(action, parameters, lang);
  return <p className={'flex items-start gap-1.5 text-xs leading-5 text-kumo-subtle ' + className}>
    <ChatCenteredTextIcon size={14} weight="regular" className="mt-0.5 shrink-0" aria-hidden />
    <span>
      <span className="sr-only">{t('ruleInPlainLanguage')}: </span>
      {then ? t('ruleSentence', { condition, action: then }) : condition}
    </span>
  </p>;
}

// ---- Preset templates --------------------------------------------------------------------

type CategoryFilter = 'all' | (typeof RULE_TEMPLATE_CATEGORIES)[number];

export function TemplatesModal({ currentPhase, availablePhases, onInsert, onClose }: {
  currentPhase: string;
  availablePhases: string[];
  onInsert: (template: RuleTemplate, rule: RulesetRule) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const lang = useLang();
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [phaseOnly, setPhaseOnly] = useState(false);
  const templates = useQuery({
    queryKey: ['rules', 'templates'],
    queryFn: ({ signal }) => rulesToolsApi.templates(signal),
    staleTime: 10 * 60_000,
    retry: false,
  });
  const all = resolveTemplates(templates.data?.templates);
  const visible = all.filter((item) => (category === 'all' || item.category === category) && (!phaseOnly || item.phase === currentPhase));
  const count = (value: CategoryFilter) => all.filter((item) => value === 'all' || item.category === value).length;

  return <Modal title={t('ruleTemplates')} wide onClose={onClose}>
    <div className="grid gap-3">
      <p className="text-sm text-kumo-subtle">{t('ruleTemplatesDescription')}</p>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented label={t('templateCategory')} value={category} onChange={setCategory}
          options={(['all', ...RULE_TEMPLATE_CATEGORIES] as const).map((value) => ({
            value, label: <>{t('tplcat_' + value)} <span className="tabular-nums opacity-60">{count(value)}</span></>,
          }))} />
        <Segmented label={t('templatePhaseFilter')} value={phaseOnly ? 'phase' : 'any'} onChange={(value) => setPhaseOnly(value === 'phase')}
          options={[{ value: 'any', label: t('allPhases') }, { value: 'phase', label: t('currentPhaseOnly') }]} />
      </div>
      {templates.isPending && <Loading />}
      {templates.isError && <p className="text-xs text-kumo-subtle">{t('templatesOffline')}</p>}
      <ul className="scroll-area grid max-h-[60dvh] gap-2 overflow-y-auto pr-1">
        {visible.map((template) => {
          const rule = templateRule(template);
          const supported = availablePhases.includes(template.phase);
          const expression = typeof rule.expression === 'string' ? rule.expression : '';
          return <li key={template.id} className="panel grid gap-2 p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-semibold">{templateTitle(template, lang)}</span>
                  <Badge variant="secondary">{t('tplcat_' + template.category, { defaultValue: template.category })}</Badge>
                  {isFreePlanTemplate(template) && <Badge variant="success">{t('freePlanOk')}</Badge>}
                </div>
                {template.description && <p className="mt-0.5 text-xs text-kumo-subtle">{localized(template.description, lang)}</p>}
              </div>
              <Button size="sm" variant="primary" icon={PlusIcon} disabled={!supported}
                title={supported ? undefined : t('templatePhaseUnavailable')}
                onClick={() => onInsert(template, rule)}>{t('insertTemplate')}</Button>
            </div>
            <code className="block rounded-md bg-kumo-elevated px-2 py-1.5 text-xs break-all">{expression}</code>
            <RuleSummary expression={expression} action={String(rule.action ?? '')} parameters={rule.action_parameters} />
            <span className="text-xs text-kumo-subtle">
              {t('phase')}: {t('phase_' + template.phase, { defaultValue: template.phase })}
              {template.phase === currentPhase && <> · <span className="text-kumo-success">{t('currentPhase')}</span></>}
            </span>
          </li>;
        })}
        {!visible.length && !templates.isPending && <li className="p-4 text-center text-sm text-kumo-subtle">{t('noMatches')}</li>}
      </ul>
    </div>
  </Modal>;
}

// ---- Visual condition builder ------------------------------------------------------------

const PHASE_ACTIONS: Record<string, Array<{ value: string; action: string; parameters?: Record<string, unknown> }>> = {
  http_request_firewall_custom: [
    { value: 'block', action: 'block' },
    { value: 'managed_challenge', action: 'managed_challenge' },
    { value: 'js_challenge', action: 'js_challenge' },
    { value: 'challenge', action: 'challenge' },
    { value: 'skip', action: 'skip', parameters: { ruleset: 'current' } },
    { value: 'log', action: 'log' },
  ],
  http_request_cache_settings: [
    { value: 'cache_on', action: 'set_cache_settings', parameters: { cache: true } },
    { value: 'cache_off', action: 'set_cache_settings', parameters: { cache: false } },
  ],
};

const emptyCondition = (): Condition => ({ field: 'http.request.uri.path', operator: 'starts_with', value: '' });

export function ConditionBuilder({ phase, regexAllowed, onAppend }: {
  phase: string;
  regexAllowed: boolean;
  onAppend: (rule: RulesetRule) => void;
}) {
  const { t } = useTranslation();
  const lang = useLang();
  const [conditions, setConditions] = useState<Condition[]>([emptyCondition()]);
  const [combiner, setCombiner] = useState<'and' | 'or'>('and');
  const actions = PHASE_ACTIONS[phase] ?? [];
  const [actionKey, setActionKey] = useState(actions[0]?.value ?? '');
  const [description, setDescription] = useState('');
  const expression = buildExpression(conditions, combiner);
  const usesRegex = conditions.some((item) => item.operator === 'matches');
  const action = actions.find((item) => item.value === actionKey);

  function update(index: number, patch: Partial<Condition>) {
    setConditions((list) => list.map((item, i) => {
      if (i !== index) return item;
      const next = { ...item, ...patch };
      if (patch.field) {
        const ops = OPERATORS_BY_TYPE[fieldDef(patch.field)?.type ?? 'string'];
        if (!ops.includes(next.operator)) next.operator = ops[0]!;
      }
      return next;
    }));
  }

  return <fieldset className="panel grid gap-3 p-3">
    <legend className="px-1 text-sm font-semibold">{t('conditionBuilder')}</legend>
    <p className="-mt-1 text-xs text-kumo-subtle">{t('conditionBuilderHint')}</p>
    {conditions.length > 1 && <Segmented label={t('combiner')} value={combiner} onChange={setCombiner}
      options={[{ value: 'and', label: t('combinerAnd') }, { value: 'or', label: t('combinerOr') }]} />}
    <div className="grid gap-2">
      {conditions.map((condition, index) => {
        const def = fieldDef(condition.field);
        const type = def?.type ?? 'string';
        const operators = OPERATORS_BY_TYPE[type];
        return <div key={index} className="grid items-end gap-2 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.4fr)_auto]">
          <Select size="sm" aria-label={t('ruleField')} className="w-full" value={condition.field}
            onChange={(value) => update(index, { field: value })}
            options={RULE_FIELDS.map((item) => ({ value: item.field, label: lang === 'zh' ? item.zh : item.en }))} />
          <Select size="sm" aria-label={t('ruleOperator')} className="w-full" value={condition.operator}
            onChange={(value) => update(index, { operator: value as BuilderOperator })}
            options={operators.map((op) => ({ value: op, label: t('op_' + op) }))} />
          {type === 'boolean' ? <span className="self-center text-xs text-kumo-subtle">{t('noValueNeeded')}</span>
            : <Input size="sm" className="w-full font-mono" aria-label={t('ruleValue')} value={condition.value}
              placeholder={condition.operator === 'in' || condition.operator === 'not_in' ? t('listValuesHint') : def?.placeholder}
              onChange={(event) => update(index, { value: event.target.value })} />}
          <Button size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('removeCondition')}
            disabled={conditions.length === 1} onClick={() => setConditions((list) => list.filter((_, i) => i !== index))} />
        </div>;
      })}
    </div>
    <div>
      <Button size="sm" icon={PlusIcon} onClick={() => setConditions((list) => [...list, emptyCondition()])}>{t('addCondition')}</Button>
    </div>
    {usesRegex && !regexAllowed && <Banner variant="alert" size="sm" description={t('builderRegexWarning')} />}
    <div className="grid gap-1.5">
      <span className="text-xs font-medium text-kumo-subtle">{t('generatedExpression')}</span>
      <code className="block min-h-8 rounded-md bg-kumo-elevated px-2 py-1.5 text-xs break-all">
        {expression ?? <span className="text-kumo-subtle">{t('expressionIncomplete')}</span>}
      </code>
      {expression && <RuleSummary expression={expression} action={action?.action} parameters={action?.parameters} />}
    </div>
    <div className="flex flex-wrap items-end gap-2">
      {actions.length > 0 && <Select size="sm" label={t('ruleAction')} className="w-44" value={actionKey} onChange={setActionKey}
        options={actions.map((item) => ({ value: item.value, label: t('act_' + item.value) }))} />}
      <Input size="sm" label={t('ruleDescription')} className="min-w-48 flex-1" value={description} maxLength={500}
        onChange={(event) => setDescription(event.target.value)} />
      <CopyButton text={expression ?? ''} label={t('copyExpression')} />
      {actions.length > 0 && <Button size="sm" variant="primary" icon={PlusIcon} disabled={!expression || !action}
        onClick={() => {
          if (!expression || !action) return;
          onAppend({
            description: description.trim() || (explainExpression(expression, 'en') ?? 'Rule').slice(0, 120),
            expression, action: action.action, ...(action.parameters ? { action_parameters: action.parameters } : {}), enabled: true,
          });
          setConditions([emptyCondition()]);
          setDescription('');
        }}>{t('appendRule')}</Button>}
    </div>
    {!actions.length && <p className="text-xs text-kumo-subtle">{t('builderCopyOnly')}</p>}
  </fieldset>;
}

// ---- Rule tester (dry-run + live probe) --------------------------------------------------

const DRY_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

function actionVariant(action: string | null | undefined): BadgeVariant {
  if (!action) return 'success';
  if (action === 'block') return 'error';
  if (action.includes('challenge')) return 'warning';
  if (action === 'skip' || action === 'log') return 'info';
  return 'secondary';
}

function EvaluationState({ evaluation, skipped }: { evaluation: DryRunEvaluation; skipped: boolean }) {
  const { t } = useTranslation();
  if (skipped) return <Badge variant="secondary">{t('evalSkipped')}</Badge>;
  if (evaluation.error) return <Badge variant="error">{t('evalError')}</Badge>;
  return evaluation.matched ? <Badge variant="success">{t('evalMatched')}</Badge> : <Badge variant="neutral">{t('evalNotMatched')}</Badge>;
}

function DryRunForm({ zoneId, zoneName, phase }: { zoneId: string; zoneName: string; phase: string }) {
  const { t } = useTranslation();
  const lang = useLang();
  const [url, setUrl] = useState(`https://${zoneName}/`);
  const [method, setMethod] = useState('GET');
  const [country, setCountry] = useState('');
  const [ip, setIp] = useState('');
  const [userAgent, setUserAgent] = useState('');
  const run = useMutation({
    mutationFn: () => rulesToolsApi.dryRun(zoneId, {
      phase,
      request: {
        url: url.trim(), method,
        ...(country.trim() ? { country: country.trim().toUpperCase() } : {}),
        ...(ip.trim() ? { ip: ip.trim() } : {}),
        ...(userAgent.trim() ? { userAgent: userAgent.trim() } : {}),
      },
    }),
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    run.mutate();
  }

  const result = run.data;
  const stopIndex = result?.stoppedAtRuleId ? result.evaluations.findIndex((item) => item.ruleId === result.stoppedAtRuleId) : -1;
  return <div className="grid gap-3">
    <form className="grid gap-2" onSubmit={submit}>
      <div className="grid gap-2 sm:grid-cols-[8rem_1fr]">
        <Select size="sm" aria-label={t('method')} className="w-full" value={method} onChange={setMethod}
          options={DRY_METHODS.map((item) => ({ value: item, label: item }))} />
        <Input size="sm" className="w-full font-mono" aria-label={t('testUrl')} placeholder={`https://${zoneName}/path`} type="url"
          required value={url} onChange={(event) => setUrl(event.target.value)} />
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        <Input size="sm" className="w-full font-mono" aria-label={t('testCountry')} placeholder={t('testCountry') + ' · CN'} maxLength={2}
          value={country} onChange={(event) => setCountry(event.target.value)} />
        <Input size="sm" className="w-full font-mono" aria-label={t('testIp')} placeholder={t('testIp') + ' · 203.0.113.7'}
          value={ip} onChange={(event) => setIp(event.target.value)} />
        <Input size="sm" className="w-full" aria-label={t('testUserAgent')} placeholder={t('testUserAgent') + ' · curl/8.0'}
          value={userAgent} onChange={(event) => setUserAgent(event.target.value)} />
      </div>
      <div className="flex justify-end">
        <Button size="sm" type="submit" variant="primary" icon={FlaskIcon} loading={run.isPending}>{t('runDryRun')}</Button>
      </div>
    </form>
    <ErrorNotice error={run.error} />
    {result && <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-kumo-subtle">{t('finalAction')}:</span>
        <Badge variant={actionVariant(result.finalAction)}>{result.finalAction ? t('act_' + result.finalAction, { defaultValue: result.finalAction }) : t('noActionAllowed')}</Badge>
        {result.stoppedAtRuleId && <span className="text-xs text-kumo-subtle">{t('stoppedAtRule')} <code>{result.stoppedAtRuleId}</code></span>}
      </div>
      <DataTable title={t('dryRunBreakdown')} headers={['#', t('ruleDescription'), t('evalResult'), t('ruleAction'), t('explanation')]}
        empty={result.evaluations.length ? undefined : t('rulesEmpty')}>
        {result.evaluations.map((evaluation, index) => {
          const stopped = !!result.stoppedAtRuleId && evaluation.ruleId === result.stoppedAtRuleId;
          // Mirrors the server: disabled rules, and every rule after the terminating one, are skipped.
          const skipped = !evaluation.enabled || (stopIndex >= 0 && index > stopIndex);
          const text = lang === 'zh' ? evaluation.explanationZh || evaluation.explanationEn : evaluation.explanationEn || evaluation.explanationZh;
          return <Table.Row key={evaluation.ruleId + ':' + index} className={stopped ? 'bg-kumo-warning-tint' : undefined}>
            <Table.Cell className="tabular-nums text-kumo-subtle">{index + 1}</Table.Cell>
            <Table.Cell className="max-w-48 break-words">{evaluation.description || <span className="text-kumo-subtle">—</span>}</Table.Cell>
            <Table.Cell><EvaluationState evaluation={evaluation} skipped={skipped} /></Table.Cell>
            <Table.Cell>{evaluation.action ? <Badge variant="outline">{evaluation.action}</Badge> : '—'}</Table.Cell>
            <Table.Cell className="max-w-[26rem]">
              {text && <span className={'text-xs ' + (skipped ? 'text-kumo-subtle' : '')}>{text}</span>}
              {evaluation.error && <div className="mt-0.5 text-xs break-words text-kumo-danger">{evaluation.error}</div>}
            </Table.Cell>
          </Table.Row>;
        })}
      </DataTable>
    </div>}
  </div>;
}

function headerEntries(headers: ProbeResult['headers'] | undefined): Array<[string, string]> {
  if (!headers) return [];
  return Array.isArray(headers) ? headers : Object.entries(headers);
}

function statusVariant(status: number): BadgeVariant {
  if (status >= 500 || status === 0) return 'error';
  if (status >= 400) return 'warning';
  if (status >= 300) return 'info';
  return 'success';
}

function ProbeForm({ zoneId, zoneName }: { zoneId: string; zoneName: string }) {
  const { t } = useTranslation();
  const [url, setUrl] = useState(`https://${zoneName}/`);
  const [method, setMethod] = useState('GET');
  const probe = useMutation({ mutationFn: () => rulesToolsApi.probe(zoneId, { url: url.trim(), method }) });
  const result = probe.data;
  const headers = headerEntries(result?.headers);

  return <div className="grid gap-3">
    <form className="grid gap-2 sm:grid-cols-[8rem_1fr_auto] sm:items-center"
      onSubmit={(event) => { event.preventDefault(); probe.mutate(); }}>
      <Select size="sm" aria-label={t('method')} className="w-full" value={method} onChange={setMethod}
        options={['GET', 'HEAD'].map((item) => ({ value: item, label: item }))} />
      <Input size="sm" className="w-full font-mono" type="url" required aria-label={t('testUrl')} value={url}
        onChange={(event) => setUrl(event.target.value)} />
      <Button size="sm" type="submit" variant="primary" icon={BroadcastIcon} loading={probe.isPending}>{t('runProbe')}</Button>
    </form>
    <p className="text-xs text-kumo-subtle">{t('probeHint', { zone: zoneName })}</p>
    <ErrorNotice error={probe.error} />
    {result && <div className="grid gap-3">
      <dl className="grid gap-2 text-sm sm:grid-cols-3">
        <div className="panel grid gap-1 p-2.5">
          <dt className="text-xs text-kumo-subtle">{t('httpStatus')}</dt>
          <dd className="flex items-center gap-2"><Badge variant={statusVariant(result.status)}>{result.status || '—'}</Badge>
            <span className="truncate text-xs">{result.statusText}</span></dd>
        </div>
        <div className="panel grid gap-1 p-2.5">
          <dt className="text-xs text-kumo-subtle">{t('latency')}</dt>
          <dd className="font-semibold tabular-nums">{Math.round(result.latencyMs)} ms</dd>
        </div>
        <div className="panel grid gap-1 p-2.5">
          <dt className="text-xs text-kumo-subtle"><code>cf-cache-status</code></dt>
          <dd>{result.cfCacheStatus ? <Badge variant={result.cfCacheStatus === 'HIT' ? 'success' : 'secondary'}>{result.cfCacheStatus}</Badge> : '—'}</dd>
        </div>
        <div className="panel grid gap-1 p-2.5 sm:col-span-2">
          <dt className="text-xs text-kumo-subtle"><code>cf-ray</code></dt>
          <dd className="font-mono text-xs break-all">{result.cfRay ?? '—'}</dd>
        </div>
        <div className="panel grid gap-1 p-2.5">
          <dt className="text-xs text-kumo-subtle"><code>server</code></dt>
          <dd className="text-xs break-all">{result.server ?? '—'}</dd>
        </div>
        {result.location && <div className="panel grid gap-1 p-2.5 sm:col-span-3">
          <dt className="text-xs text-kumo-subtle"><code>location</code></dt>
          <dd className="font-mono text-xs break-all">{result.location}</dd>
        </div>}
      </dl>
      {headers.length > 0 && <div className="scroll-area max-h-72 overflow-auto rounded-lg border border-kumo-line">
        <table className="diff-table w-full text-xs">
          <thead><tr><th>{t('responseHeader')}</th><th>{t('value')}</th></tr></thead>
          <tbody>
            {headers.map(([name, value]) => <tr key={name}>
              <td className="font-mono whitespace-nowrap">{name}</td>
              <td className="font-mono break-all">{value}</td>
            </tr>)}
          </tbody>
        </table>
      </div>}
    </div>}
  </div>;
}

export function RuleTester({ zoneId, zoneName, phase, phaseLabel }: { zoneId: string; zoneName: string; phase: string; phaseLabel: string }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<'dry' | 'probe'>('dry');
  return <Panel title={t('ruleTester')} description={mode === 'dry' ? t('dryRunDescription', { phase: phaseLabel }) : t('probeDescription')}
    actions={<Segmented label={t('ruleTester')} value={mode} onChange={setMode}
      options={[
        { value: 'dry', label: <span className="inline-flex items-center gap-1.5"><FlaskIcon size={15} aria-hidden />{t('dryRun')}</span> },
        { value: 'probe', label: <span className="inline-flex items-center gap-1.5"><BroadcastIcon size={15} aria-hidden />{t('liveProbe')}</span> },
      ]} />}>
    <div className="p-3 sm:px-4">
      {mode === 'dry' ? <DryRunForm key={phase} zoneId={zoneId} zoneName={zoneName} phase={phase} />
        : <ProbeForm zoneId={zoneId} zoneName={zoneName} />}
    </div>
  </Panel>;
}

// ---- IP Access Rules ---------------------------------------------------------------------

const accessRulesKey = (zoneId: string) => ['zone', zoneId, 'access-rules'] as const;

const TARGET_PATTERNS: Record<AccessRuleTarget, RegExp> = {
  ip: /^(\d{1,3}\.){3}\d{1,3}$/,
  ip6: /^[0-9a-f:]+$/i,
  ip_range: /^((\d{1,3}\.){3}\d{1,3}\/(16|24)|[0-9a-f:]+\/(32|48|64|128))$/i,
  asn: /^(AS)?\d{1,10}$/i,
  /** ISO 3166-1 alpha-2, or Cloudflare's T1 pseudo-country for Tor exit nodes. */
  country: /^(?:[A-Z]{2}|T1)$/i,
};

function modeVariant(mode: string): BadgeVariant {
  if (mode === 'block') return 'error';
  if (mode === 'whitelist') return 'success';
  return 'warning';
}

function regionLabel(code: string, lang: Lang) {
  if (code.toUpperCase() === 'T1') return lang === 'zh' ? 'Tor 网络' : 'Tor network';
  try {
    return new Intl.DisplayNames([lang === 'zh' ? 'zh-CN' : 'en'], { type: 'region' }).of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

export function AccessRulesPanel({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const lang = useLang();
  const user = usePrincipal();
  const canWrite = hasCapability(user, 'rulesets:write');
  const [mode, setMode] = useState<AccessRuleMode>('block');
  const [target, setTarget] = useState<AccessRuleTarget>('ip');
  const [value, setValue] = useState('');
  const [notes, setNotes] = useState('');
  const [pending, setPending] = useState<AccessRuleInput | null>(null);
  const [deleting, setDeleting] = useState<{ id: string; label: string } | null>(null);
  const [notice, setNotice] = useState('');
  const rules = useQuery({ queryKey: accessRulesKey(zoneId), queryFn: ({ signal }) => accessRulesApi.list(zoneId, signal), retry: false });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: accessRulesKey(zoneId) });
  const create = useMutation({
    mutationFn: (input: AccessRuleInput) => accessRulesApi.create(zoneId, input),
    onSuccess: () => {
      setPending(null);
      setValue('');
      setNotes('');
      setNotice(t('accessRuleAdded'));
      return invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => accessRulesApi.remove(zoneId, id),
    onSuccess: () => {
      setDeleting(null);
      setNotice(t('accessRuleDeleted'));
      return invalidate();
    },
  });
  const trimmed = value.trim();
  const normalized = target === 'country' ? trimmed.toUpperCase() : target === 'asn' ? trimmed.toUpperCase().replace(/^(?!AS)/, 'AS') : trimmed;
  const valid = TARGET_PATTERNS[target].test(trimmed);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!valid) return;
    create.reset();
    setNotice('');
    setPending({ mode, configuration: { target, value: normalized }, ...(notes.trim() ? { notes: notes.trim() } : {}) });
  }

  const targetText = (rule: { target: string; value: string }) => rule.target === 'country'
    ? `${regionLabel(rule.value, lang)} (${rule.value})` : rule.value;
  const list = rules.data ?? [];

  return <Panel className="lg:col-span-2" title={<span className="inline-flex items-center gap-2"><ShieldCheckIcon size={16} aria-hidden />{t('ipAccessRules')}</span>}
    description={t('ipAccessRulesDescription')}>
    {canWrite && <form className="grid gap-2 border-b border-kumo-line p-3 sm:px-4 lg:grid-cols-[10rem_9rem_minmax(0,1fr)_minmax(0,1fr)_auto] lg:items-end" onSubmit={submit}>
      <Select size="sm" label={t('accessMode')} className="w-full" value={mode} onChange={(next) => setMode(next as AccessRuleMode)}
        options={ACCESS_RULE_MODES.map((item) => ({ value: item, label: t('mode_' + item) }))} />
      <Select size="sm" label={t('accessTarget')} className="w-full" value={target} onChange={(next) => setTarget(next as AccessRuleTarget)}
        options={ACCESS_RULE_TARGETS.map((item) => ({ value: item, label: t('target_' + item) }))} />
      <Input size="sm" label={t('value')} className="w-full font-mono" required value={value} placeholder={t('targetHint_' + target)}
        onChange={(event) => setValue(event.target.value)} />
      <Input size="sm" label={t('notesOptional')} className="w-full" maxLength={500} value={notes} onChange={(event) => setNotes(event.target.value)} />
      <Button size="sm" type="submit" variant="primary" icon={PlusIcon} disabled={!valid}>{t('addAccessRule')}</Button>
      {trimmed && !valid && <p className="text-xs text-kumo-danger lg:col-span-5">{t('targetInvalid_' + target)}</p>}
    </form>}
    <div className="grid gap-2 px-3 pt-3 empty:hidden sm:px-4">
      <SuccessNote>{notice}</SuccessNote>
      {!pending && !deleting && <ErrorNotice error={create.error ?? remove.error} />}
    </div>
    {rules.isPending ? <Loading /> : rules.isError ? <div className="p-3 sm:px-4">
      <ErrorNotice error={rules.error} retry={() => void rules.refetch()} />
    </div> : <DataTable title={t('ipAccessRules')}
      headers={[t('accessMode'), t('accessTarget'), t('value'), t('notes'), t('created'), '']}
      empty={list.length ? undefined : t('accessRulesEmpty')}>
      {list.map((rule) => <Table.Row key={rule.id}>
        <Table.Cell><Badge variant={modeVariant(rule.mode)}>{t('mode_' + rule.mode, { defaultValue: rule.mode })}</Badge></Table.Cell>
        <Table.Cell className="text-kumo-subtle">{t('target_' + rule.configuration.target, { defaultValue: rule.configuration.target })}</Table.Cell>
        <Table.Cell className="font-mono text-xs break-all">{targetText(rule.configuration)}</Table.Cell>
        <Table.Cell className="max-w-64 break-words text-kumo-subtle">{rule.notes || '—'}</Table.Cell>
        <Table.Cell>{rule.created_on ? <DateValue value={Date.parse(rule.created_on)} /> : '—'}</Table.Cell>
        <Table.Cell className="text-right">
          {canWrite && <Button size="sm" variant="secondary-destructive" icon={TrashIcon}
            onClick={() => { remove.reset(); setDeleting({ id: rule.id, label: `${t('mode_' + rule.mode, { defaultValue: rule.mode })} · ${targetText(rule.configuration)}` }); }}>
            {t('delete')}
          </Button>}
        </Table.Cell>
      </Table.Row>)}
    </DataTable>}
    {pending && <Confirm
      variant={pending.mode === 'whitelist' ? 'primary' : 'destructive'}
      title={t('confirmAccessRule')}
      description={t('confirmAccessRulePrompt', {
        mode: t('mode_' + pending.mode),
        target: t('target_' + pending.configuration.target),
        value: targetText(pending.configuration),
      })}
      action={t('addAccessRule')}
      busy={create.isPending}
      error={create.error}
      onClose={() => setPending(null)}
      onConfirm={() => create.mutate(pending)}
    />}
    {deleting && <Confirm
      title={t('deleteAccessRule')}
      description={t('deleteAccessRulePrompt', { rule: deleting.label })}
      action={t('delete')}
      busy={remove.isPending}
      error={remove.error}
      onClose={() => setDeleting(null)}
      onConfirm={() => remove.mutate(deleting.id)}
    />}
  </Panel>;
}
