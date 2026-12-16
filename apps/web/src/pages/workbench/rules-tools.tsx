import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Table } from '@cloudflare/kumo/components/table';
import {
  BroadcastIcon, ChatCenteredTextIcon, FlaskIcon, PlusIcon, ShieldCheckIcon, TrashIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Confirm, DateValue, ErrorNotice, Loading, Select } from '../../components/ui';
import { Panel, Segmented } from '../../components/workbench-ui';
import {
  ACCESS_RULE_MODES, ACCESS_RULE_TARGETS, accessRulesApi, hasCapability, queryClient,
  type AccessRuleInput, type AccessRuleMode, type AccessRuleTarget,
} from '../../lib/api';
import { rulesApi, type DryRunEvaluation, type ProbeResult, type RuleExplanation } from '../../lib/api-rules';
import { notify } from '../../lib/toast';
import { explainAction, explainExpression, langOf, type Lang } from '../../lib/wirefilter';
import { usePrincipal } from '../auth';
import { DataTable, tableColumns } from '../../components/data-table';

function useLang(): Lang {
  const { i18n } = useTranslation();
  return langOf(i18n.resolvedLanguage);
}

// ---- Natural-language summary ------------------------------------------------------------

function explanationText(value: RuleExplanation | undefined, lang: Lang) {
  if (!value) return '';
  return lang === 'zh' ? value.zh || value.en : value.en || value.zh;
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
    queryFn: ({ signal }) => rulesApi.explain(trimmed, signal),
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
    mutationFn: () => rulesApi.dryRun(zoneId, {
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
      <DataTable label={t('dryRunBreakdown')} layout="auto" columns={tableColumns(['#', t('ruleDescription'), t('evalResult'), t('ruleAction'), t('explanation')])} empty={result.evaluations.length ? undefined : t('rulesEmpty')}>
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
  const probe = useMutation({ mutationFn: () => rulesApi.probe(zoneId, { url: url.trim(), method }) });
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
  const rules = useQuery({ queryKey: accessRulesKey(zoneId), queryFn: ({ signal }) => accessRulesApi.list(zoneId, signal), retry: false });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: accessRulesKey(zoneId) });
  const create = useMutation({
    mutationFn: (input: AccessRuleInput) => accessRulesApi.create(zoneId, input),
    onSuccess: () => {
      setPending(null);
      setValue('');
      setNotes('');
      notify.success(t('accessRuleAdded'));
      return invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => accessRulesApi.remove(zoneId, id),
    onSuccess: () => {
      setDeleting(null);
      notify.success(t('accessRuleDeleted'));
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
      {!pending && !deleting && <ErrorNotice error={create.error ?? remove.error} />}
    </div>
    {rules.isPending ? <Loading /> : rules.isError ? <div className="p-3 sm:px-4">
      <ErrorNotice error={rules.error} retry={() => void rules.refetch()} />
    </div> : <DataTable label={t('ipAccessRules')} layout="auto" columns={tableColumns([t('accessMode'), t('accessTarget'), t('value'), t('notes'), t('created'), ''])} empty={list.length ? undefined : t('accessRulesEmpty')}>
      {list.map((rule) => <Table.Row key={rule.id}>
        <Table.Cell><Badge variant={modeVariant(rule.mode)}>{t('mode_' + rule.mode, { defaultValue: rule.mode })}</Badge></Table.Cell>
        <Table.Cell className="text-kumo-subtle">{t('target_' + rule.configuration.target, { defaultValue: rule.configuration.target })}</Table.Cell>
        <Table.Cell className="max-w-64"><span className="block truncate font-mono text-xs" title={targetText(rule.configuration)}>{targetText(rule.configuration)}</span></Table.Cell>
        <Table.Cell className="max-w-64 text-kumo-subtle"><span className="block truncate" title={rule.notes || undefined}>{rule.notes || '—'}</span></Table.Cell>
        <Table.Cell>{rule.created_on ? <DateValue value={Date.parse(rule.created_on)} /> : '—'}</Table.Cell>
        <Table.Cell className="text-right">
          {canWrite && <Button size="sm" variant="ghost" shape="square" icon={TrashIcon} aria-label={t('delete')} title={t('delete')}
            onClick={() => { remove.reset(); setDeleting({ id: rule.id, label: `${t('mode_' + rule.mode, { defaultValue: rule.mode })} · ${targetText(rule.configuration)}` }); }} />}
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
