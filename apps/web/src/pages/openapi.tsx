import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { ArrowsClockwiseIcon, CaretLeftIcon, CaretRightIcon, GithubLogoIcon, PlayIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Confirm, DateValue, ErrorNotice, Loading, PageHeading } from '../components/ui';
import { CopyButton, JsonView, MethodBadge, Panel, RiskBadge, SuccessNote } from '../components/workbench-ui';
import {
  accountsQuery, credentialsQuery, hasCapability, openapiApi, queryClient, zonesQuery,
  type OpenApiParameter, type OperationDetail,
} from '../lib/api';
import { usePrincipal } from './auth';

const route = getRouteApi('/_app/openapi');
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const PAGE = 25;
const CF_BASE = 'https://api.cloudflare.com/client/v4';

function shellQuote(value: string) {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function buildCurl(op: OperationDetail, path: Record<string, string>, query: Record<string, string>, body: string) {
  let url = op.path.replace(/\{([^}]+)\}/g, (_, name: string) => encodeURIComponent(path[name] || `{${name}}`));
  const search = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== '')).toString();
  if (search) url += '?' + search;
  const lines = [`curl -X ${op.method} ${shellQuote(CF_BASE + url)}`, `  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN"`];
  if (op.method !== 'GET' && body.trim()) {
    lines.push(`  -H 'Content-Type: application/json'`, `  --data ${shellQuote(body.trim())}`);
  }
  return lines.join(' \\\n');
}

function schemaHint(parameter: OpenApiParameter) {
  const schema = parameter.schema as { type?: string; enum?: unknown[]; example?: unknown } | undefined;
  if (schema?.enum?.length) return schema.enum.slice(0, 6).map(String).join(' | ');
  return schema?.type ?? '';
}

function exampleBody(requestBody: unknown): string {
  const content = (requestBody as { content?: Record<string, { schema?: { example?: unknown; properties?: Record<string, { example?: unknown; type?: string }> } }> } | null)?.content;
  const schema = content?.['application/json']?.schema;
  if (!schema) return '';
  if (schema.example !== undefined) return JSON.stringify(schema.example, null, 2);
  if (schema.properties) {
    const sample: Record<string, unknown> = {};
    for (const [key, prop] of Object.entries(schema.properties).slice(0, 12)) {
      sample[key] = prop.example ?? (prop.type === 'boolean' ? false : prop.type === 'number' || prop.type === 'integer' ? 0 : prop.type === 'array' ? [] : prop.type === 'object' ? {} : '');
    }
    return JSON.stringify(sample, null, 2);
  }
  return '{}';
}

function Inspector({ operationId }: { operationId: string }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  const detail = useQuery({ queryKey: ['openapi', 'operation', operationId], queryFn: ({ signal }) => openapiApi.operation(operationId, signal) });
  const zones = useQuery(zonesQuery);
  const accounts = useQuery(accountsQuery);
  const credentials = useQuery({ ...credentialsQuery, enabled: hasCapability(user, 'credential:manage') });
  const [pathValues, setPathValues] = useState<Record<string, string>>({});
  const [queryValues, setQueryValues] = useState<Record<string, string>>({});
  const [zoneId, setZoneId] = useState('');
  const [accountId, setAccountId] = useState('');
  const [credentialId, setCredentialId] = useState('');
  const [body, setBody] = useState('');
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);
  const op = detail.data?.operation;

  useEffect(() => {
    if (op) setBody(op.method === 'GET' ? '' : exampleBody(op.requestBody));
  }, [op]);

  const execute = useMutation({
    mutationFn: () => {
      let parsedBody: unknown;
      if (op!.method !== 'GET' && body.trim()) parsedBody = JSON.parse(body);
      const path = Object.fromEntries(Object.entries(pathValues).filter(([, value]) => value.trim() !== ''));
      const query = Object.fromEntries(Object.entries(queryValues).filter(([, value]) => value.trim() !== ''));
      return openapiApi.execute({
        operationId,
        params: { path, query },
        zoneId: zoneId || undefined,
        accountId: accountId || undefined,
        credentialId: credentialId || undefined,
        body: parsedBody,
        reason: reason.trim() || undefined,
      });
    },
    onSettled: () => setConfirming(false),
  });

  if (detail.isPending) return <Panel><Loading /></Panel>;
  if (detail.isError || !op) return <Panel><div className="p-4"><ErrorNotice error={detail.error} retry={() => void detail.refetch()} /></div></Panel>;
  const pathParams = op.parameters.filter((parameter) => parameter.in === 'path');
  const queryParams = op.parameters.filter((parameter) => parameter.in === 'query');
  const needsZone = pathParams.some((parameter) => parameter.name === 'zone_id');
  const needsAccount = pathParams.some((parameter) => parameter.name === 'account_id');
  const effectivePath: Record<string, string> = { ...pathValues, ...(zoneId && !pathValues.zone_id ? { zone_id: zoneId } : {}), ...(accountId && !pathValues.account_id ? { account_id: accountId } : {}) };
  let bodyError = '';
  if (op.method !== 'GET' && body.trim()) {
    try { JSON.parse(body); } catch (error) { bodyError = (error as Error).message; }
  }
  // Always build locally: the snippet must double-quote the Authorization header so the token variable expands.
  const curl = buildCurl(op, effectivePath, queryValues, body);
  const upperMethod = op.method.toUpperCase();
  const risky = ['DELETE', 'PUT', 'PATCH'].includes(upperMethod);
  const mutating = risky || upperMethod === 'POST';
  const canExecute = hasCapability(user, op.requiredCapability);
  const distinctZones = [...new Map((zones.data?.zones ?? []).map((zone) => [zone.cfZoneId, zone])).values()];

  return <Panel
    title={<span className="flex flex-wrap items-center gap-2"><MethodBadge method={op.method} /><code className="text-sm break-all">{op.path}</code></span>}
    description={op.summary}
    actions={<RiskBadge level={op.riskLevel} />}
  >
    <div className="grid gap-4 p-3 sm:p-4">
      {op.description && <p className="max-h-32 overflow-auto text-sm whitespace-pre-line text-kumo-subtle">{op.description}</p>}
      <div className="flex flex-wrap gap-2 text-xs">
        <Badge variant="outline">{op.tag}</Badge>
        <code className="text-kumo-subtle">{op.operationId}</code>
        <Badge variant="secondary">{t('requires')}: {op.requiredCapability}</Badge>
        {op.permissions.map((permission) => <Badge key={permission} variant="secondary">{permission}</Badge>)}
      </div>
      {risky && <Banner variant="alert" size="sm" description={t('riskyMethodWarning', { method: op.method })} />}
      <div className="grid gap-3 sm:grid-cols-2">
        {needsZone && <label className="grid gap-1.5 text-sm">
          <span className="font-medium">{t('zoneQuickPick')}</span>
          <select className="native-select" value={zoneId} onChange={(event) => {
            setZoneId(event.target.value);
            const zone = distinctZones.find((item) => item.cfZoneId === event.target.value);
            if (zone && needsAccount && !accountId) setAccountId(zone.cfAccountId);
          }}>
            <option value="">{t('chooseZone')}</option>
            {distinctZones.map((zone) => <option key={zone.cfZoneId} value={zone.cfZoneId}>{zone.name}</option>)}
          </select>
        </label>}
        {needsAccount && <label className="grid gap-1.5 text-sm">
          <span className="font-medium">{t('accountQuickPick')}</span>
          <select className="native-select" value={accountId} onChange={(event) => setAccountId(event.target.value)}>
            <option value="">{t('chooseAccount')}</option>
            {(accounts.data?.accounts ?? []).map((account) => <option key={account.cfAccountId} value={account.cfAccountId}>{account.name}</option>)}
          </select>
        </label>}
        {credentials.isSuccess && <label className="grid gap-1.5 text-sm">
          <span className="font-medium">{t('credential')}</span>
          <select className="native-select" value={credentialId} onChange={(event) => setCredentialId(event.target.value)}>
            <option value="">{t('credentialAuto')}</option>
            {credentials.data.credentials.map((credential) => <option key={credential.id} value={credential.id}>{credential.name}</option>)}
          </select>
        </label>}
      </div>
      {[['pathParams', pathParams, pathValues, setPathValues] as const, ['queryParams', queryParams, queryValues, setQueryValues] as const].map(
        ([label, params, values, setValues]) => params.length > 0 && <fieldset key={label} className="grid gap-2">
          <legend className="mb-1 text-sm font-medium">{t(label)}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {params.map((parameter) => {
              const auto = parameter.name === 'zone_id' ? zoneId : parameter.name === 'account_id' ? accountId : '';
              return <label key={parameter.name} className="grid gap-1 text-xs">
                <span><code className="font-semibold">{parameter.name}</code>{parameter.required && <span className="text-kumo-danger"> *</span>}
                  <span className="ml-1.5 text-kumo-subtle">{schemaHint(parameter)}</span></span>
                <input className="inline-input" value={values[parameter.name] ?? ''} placeholder={auto || undefined}
                  title={parameter.description} onChange={(event) => setValues({ ...values, [parameter.name]: event.target.value })} />
              </label>;
            })}
          </div>
        </fieldset>,
      )}
      {op.method !== 'GET' && <label className="grid gap-1.5 text-sm">
        <span className="font-medium">{t('requestBody')}</span>
        <textarea className="code-input min-h-40" spellCheck={false} value={body} onChange={(event) => setBody(event.target.value)} />
        {bodyError && <span className="text-xs text-kumo-danger">{t('invalidJson')}: {bodyError}</span>}
      </label>}
      {op.method !== 'GET' && <Input label={t('reasonOptional')} value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />}
      <div className="flex flex-wrap justify-end gap-2">
        <CopyButton text={curl} label={t('copyCurl')} size="base" />
        <Button variant={risky ? 'destructive' : 'primary'} icon={PlayIcon} loading={execute.isPending}
          disabled={!!bodyError || !canExecute}
          onClick={() => { if (mutating) { execute.reset(); setConfirming(true); } else execute.mutate(); }}>{t('execute')}</Button>
      </div>
      {!canExecute && <p className="text-right text-xs text-kumo-subtle">{t('executeForbidden', { capability: op.requiredCapability })}</p>}
      {!confirming && <ErrorNotice error={execute.error} />}
      {confirming && <Confirm
        title={t('executeConfirmTitle', { method: upperMethod })}
        description={t(upperMethod === 'DELETE' ? 'executeConfirmDelete' : 'executeConfirmPrompt', {
          method: upperMethod,
          path: op.path.replace(/\{([^}]+)\}/g, (_, name: string) => effectivePath[name] || `{${name}}`),
        })}
        action={t('executeConfirmAction', { method: upperMethod })}
        busy={execute.isPending}
        error={execute.error}
        onClose={() => setConfirming(false)}
        onConfirm={() => execute.mutate()}
      />}
      {execute.data && <div className="grid gap-2">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant={execute.data.ok ? 'success' : 'error'}>HTTP {execute.data.status || '—'}</Badge>
          <span className="text-kumo-subtle">{execute.data.durationMs} ms</span>
          {execute.data.snapshotId && <span className="text-xs">{t('snapshotRef', { id: execute.data.snapshotId })}</span>}
          {execute.data.snapshotError && <span className="text-xs text-kumo-warning">{execute.data.snapshotError}</span>}
        </div>
        <JsonView value={execute.data.ok ? { result: execute.data.result, result_info: execute.data.resultInfo, messages: execute.data.messages } : { errors: execute.data.errors }} />
      </div>}
      <details className="text-sm">
        <summary className="cursor-pointer text-kumo-subtle">{t('curlPreview')}</summary>
        <JsonView value={curl} className="mt-2" />
      </details>
    </div>
  </Panel>;
}

export function OpenApiPage() {
  const { t } = useTranslation();
  const user = usePrincipal();
  const navigate = useNavigate();
  const search = route.useSearch();
  const [input, setInput] = useState(search.q ?? '');
  const [q, setQ] = useState(search.q ?? '');
  const [method, setMethod] = useState('');
  const [tag, setTag] = useState('');
  const [offset, setOffset] = useState(0);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => { setQ(input.trim()); setOffset(0); }, 220);
    return () => window.clearTimeout(timer);
  }, [input]);

  const meta = useQuery({ queryKey: ['openapi', 'meta'], queryFn: ({ signal }) => openapiApi.meta(signal) });
  const results = useQuery({
    queryKey: ['openapi', 'search', q, method, tag, offset],
    queryFn: ({ signal }) => openapiApi.search({ q: q || undefined, method: method || undefined, tag: tag || undefined, limit: PAGE, offset }, signal),
    placeholderData: (previous) => previous,
  });
  const sync = useMutation({
    mutationFn: openapiApi.sync,
    onMutate: () => setNotice(''),
    onSuccess: (data) => {
      queryClient.setQueryData(['openapi', 'meta'], data.meta);
      setNotice(t('openapiSynced', { count: data.operationCount, ms: data.durationMs }));
      return queryClient.invalidateQueries({ queryKey: ['openapi', 'search'] });
    },
  });
  const tags = useMemo(() => meta.data?.tags ?? [], [meta.data]);
  const total = results.data?.total ?? 0;

  return <>
    <PageHeading title={t('openapi')} description={t('openapiDescription')} actions={hasCapability(user, 'system:admin') &&
      <Button icon={GithubLogoIcon} loading={sync.isPending} onClick={() => sync.mutate()}>{t('syncOpenapi')}</Button>} />
    {meta.data && <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-kumo-subtle">
      <span>{t('operationCount')}: <strong className="text-kumo-default tabular-nums">{meta.data.operationCount.toLocaleString()}</strong></span>
      <span>{t('schemaCommit')}: <code className="text-xs text-kumo-default">{meta.data.schemaCommitSha?.slice(0, 12) ?? t('bundledSnapshot')}</code></span>
      <span>{t('source')}: {meta.data.source}</span>
      <span>{t('lastSynced')} <DateValue value={meta.data.syncedAt} /></span>
    </div>}
    <SuccessNote>{notice}</SuccessNote>
    <ErrorNotice error={meta.error ?? sync.error} />
    <div className="grid items-start gap-4 xl:grid-cols-[minmax(22rem,30rem)_1fr]">
      <Panel>
        <div className="grid gap-2 border-b border-kumo-line p-3">
          <Input type="search" className="w-full" aria-label={t('searchOperations')} placeholder={t('searchOperations')}
            value={input} onChange={(event) => setInput(event.target.value)} />
          <div className="flex gap-2">
            <select className="native-select" aria-label={t('method')} value={method} onChange={(event) => { setMethod(event.target.value); setOffset(0); }}>
              <option value="">{t('allMethods')}</option>
              {METHODS.map((item) => <option key={item}>{item}</option>)}
            </select>
            <select className="native-select" aria-label={t('tag')} value={tag} onChange={(event) => { setTag(event.target.value); setOffset(0); }}>
              <option value="">{t('allTags')}</option>
              {tags.map((item) => <option key={item.tag} value={item.tag}>{item.tag} ({item.count})</option>)}
            </select>
          </div>
        </div>
        {results.isPending ? <Loading /> : results.isError ? <div className="p-3"><ErrorNotice error={results.error} retry={() => void results.refetch()} /></div> : <>
          <ul className={'max-h-[65vh] overflow-auto ' + (results.isFetching ? 'opacity-70' : '')}>
            {results.data.results.map((op) => <li key={op.operationId}>
              <button type="button" onClick={() => void navigate({ to: '/openapi', search: { q: q || undefined, op: op.operationId }, replace: true })}
                className={'grid w-full gap-1 border-b border-kumo-line px-3 py-2 text-left ' + (search.op === op.operationId ? 'bg-kumo-info-tint' : 'hover:bg-kumo-tint')}>
                <span className="flex min-w-0 items-center gap-2">
                  <MethodBadge method={op.method} />
                  <code className="truncate text-xs">{op.path}</code>
                </span>
                <span className="flex items-center justify-between gap-2 text-xs text-kumo-subtle">
                  <span className="truncate">{op.summary}</span>
                  <span className="shrink-0">{op.riskLevel}</span>
                </span>
              </button>
            </li>)}
            {!results.data.results.length && <li className="p-4 text-sm text-kumo-subtle">{t('noMatches')}</li>}
          </ul>
          <nav className="flex items-center justify-between gap-2 p-2 text-sm" aria-label={t('pagination')}>
            <span className="text-kumo-subtle">{total ? `${offset + 1}–${Math.min(offset + PAGE, total)} / ${total}` : '0'}</span>
            <span className="flex gap-1">
              <Button size="sm" shape="square" icon={CaretLeftIcon} aria-label={t('previous')} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} />
              <Button size="sm" shape="square" icon={CaretRightIcon} aria-label={t('next')} disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)} />
            </span>
          </nav>
        </>}
      </Panel>
      {search.op ? <Inspector key={search.op} operationId={search.op} /> : <Panel>
        <div className="grid place-items-center gap-2 p-10 text-center text-sm text-kumo-subtle">
          <ArrowsClockwiseIcon size={28} aria-hidden />
          {t('selectOperation')}
        </div>
      </Panel>}
    </div>
  </>;
}
