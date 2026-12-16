import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import {
  ArrowsSplitIcon, CaretLeftIcon, CaretRightIcon, CpuIcon, GithubLogoIcon, GlobeHemisphereWestIcon,
  LightningIcon, LockKeyIcon, PlayIcon, ShareNetworkIcon, ShieldCheckIcon, SquaresFourIcon, TagIcon, TerminalWindowIcon, UsersThreeIcon, type Icon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EmptyState, PageHeader, PanelError, SkeletonBlock, SkeletonRows } from '../components/layout';
import { Confirm, DateValue, ErrorNotice, Select } from '../components/ui';
import { CopyButton, JsonView, MethodBadge, Panel, RiskBadge } from '../components/workbench-ui';
import { notify } from '../lib/toast';
import {
  accountsQuery, credentialsQuery, openapiApi, queryClient, zonesQuery,
  type OpenApiParameter, type OperationDetail,
} from '../lib/api';
import { usePrincipal } from './auth';
import { can } from '../lib/permissions';
import { ReadOnlyHint } from '../components/access';

const route = getRouteApi('/_app/openapi');

/**
 * The eight product categories `GET /api/openapi/meta` groups operations into. Server ids are matched exactly
 * first (including common aliases), then by keyword, so a renamed id still lands in the right bucket.
 */
const OPENAPI_CATEGORIES: Array<{ key: string; icon: Icon; aliases: string[]; match: RegExp }> = [
  { key: 'dns', icon: GlobeHemisphereWestIcon, aliases: ['dns', 'domains', 'domain', 'zones'], match: /dns|domain|zone|registrar/i },
  { key: 'ssl', icon: LockKeyIcon, aliases: ['ssl', 'tls', 'ssl_tls', 'ssl-tls', 'certificates'], match: /ssl|tls|cert/i },
  { key: 'cache', icon: LightningIcon, aliases: ['caching_speed', 'cache', 'speed', 'performance', 'caching'], match: /cach|speed|perf|accel|argo/i },
  { key: 'security', icon: ShieldCheckIcon, aliases: ['security_waf', 'security', 'waf', 'firewall'], match: /secur|waf|firewall|bot|ddos/i },
  { key: 'rules', icon: ArrowsSplitIcon, aliases: ['rules_redirects', 'rules', 'redirects', 'rulesets'], match: /rule|redirect|transform/i },
  { key: 'developer', icon: CpuIcon, aliases: ['dev_platform', 'developer', 'dev', 'developer_platform', 'developer-platform', 'workers'], match: /dev|worker|pages|kv|d1|r2|platform/i },
  { key: 'network', icon: ShareNetworkIcon, aliases: ['network_email', 'network', 'email', 'networking', 'tunnels'], match: /network|email|tunnel|spectrum|magic/i },
  { key: 'account', icon: UsersThreeIcon, aliases: ['account_admin', 'account', 'accounts', 'admin', 'management', 'iam'], match: /account|admin|user|iam|billing|member|manage/i },
];

function categoryDef(id: string) {
  const lower = id.toLowerCase();
  return OPENAPI_CATEGORIES.find((item) => item.aliases.includes(lower)) ?? OPENAPI_CATEGORIES.find((item) => item.match.test(lower));
}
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
  const lines = [`curl -X ${op.method} ${shellQuote(CF_BASE + url)}`, `  -H "Authorization: Bearer $CF_API_TOKEN"`];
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
  const credentials = useQuery({ ...credentialsQuery, enabled: can(user, 'credential:manage') });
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

  if (detail.isPending) return <Panel><div className="grid gap-3 p-4"><SkeletonBlock className="h-8 w-2/3" /><SkeletonBlock className="h-64" /></div></Panel>;
  if (detail.isError || !op) return <Panel><PanelError error={detail.error} retry={() => void detail.refetch()} /></Panel>;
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
  const canExecute = can(user, op.requiredCapability);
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
        {needsZone && <Select label={t('zoneQuickPick')} value={zoneId} placeholder={t('chooseZone')}
          onChange={(next) => {
            setZoneId(next);
            const zone = distinctZones.find((item) => item.cfZoneId === next);
            if (zone && needsAccount && !accountId) setAccountId(zone.cfAccountId);
          }}
          options={distinctZones.map((zone) => ({ value: zone.cfZoneId, label: zone.name }))} />}
        {needsAccount && <Select label={t('accountQuickPick')} value={accountId} placeholder={t('chooseAccount')}
          onChange={setAccountId}
          options={(accounts.data?.accounts ?? []).map((account) => ({ value: account.cfAccountId, label: account.name }))} />}
        {credentials.isSuccess && <Select label={t('credential')} value={credentialId} onChange={setCredentialId}
          options={[
            { value: '', label: t('credentialAuto') },
            ...credentials.data.credentials.map((credential) => ({ value: credential.id, label: credential.name })),
          ]} />}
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
                <Input size="sm" className="w-full font-mono" value={values[parameter.name] ?? ''} placeholder={auto || undefined}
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
  const [category, setCategory] = useState('');
  const [offset, setOffset] = useState(0);

  useEffect(() => {
    const timer = window.setTimeout(() => { setQ(input.trim()); setOffset(0); }, 220);
    return () => window.clearTimeout(timer);
  }, [input]);

  const meta = useQuery({ queryKey: ['openapi', 'meta'], queryFn: ({ signal }) => openapiApi.meta(signal) });
  const results = useQuery({
    queryKey: ['openapi', 'search', q, method, tag, category, offset],
    queryFn: ({ signal }) => openapiApi.search({
      q: q || undefined, method: method || undefined, tag: tag || undefined, category: category || undefined, limit: PAGE, offset,
    }, signal),
    placeholderData: (previous) => previous,
  });
  const sync = useMutation({
    mutationFn: openapiApi.sync,
    onSuccess: (data) => {
      queryClient.setQueryData(['openapi', 'meta'], data.meta);
      notify.success(t('openapiSynced', { count: data.operationCount, ms: data.durationMs }));
      return queryClient.invalidateQueries({ queryKey: ['openapi', 'search'] });
    },
  });
  const tags = useMemo(() => meta.data?.tags ?? [], [meta.data]);
  const categories = useMemo(() => (meta.data?.categories ?? [])
    .map((item) => ({ ...item, def: categoryDef(item.id) }))
    .sort((a, b) => (a.def ? OPENAPI_CATEGORIES.indexOf(a.def) : 99) - (b.def ? OPENAPI_CATEGORIES.indexOf(b.def) : 99)), [meta.data]);
  const total = results.data?.total ?? 0;

  return <>
    <PageHeader title={t('nav_openapi')} meta={<ReadOnlyHint needs={['openapi:execute_write']} />} description={<>
      {t('openapiDescription')}
      <span className="mt-1.5 flex min-h-5 flex-wrap gap-x-4 gap-y-1 text-xs">
        {meta.data && <>
          <span>{t('operationCount')}: <strong className="font-medium text-kumo-default tabular-nums">{meta.data.operationCount.toLocaleString()}</strong></span>
          <span>{t('schemaCommit')}: <code className="font-mono text-kumo-default">{meta.data.schemaCommitSha?.slice(0, 12) ?? t('bundledSnapshot')}</code></span>
          <span>{t('lastSynced')} <DateValue value={meta.data.syncedAt} /></span>
        </>}
      </span>
    </>} actions={can(user, 'system:admin') &&
      <Button icon={GithubLogoIcon} loading={sync.isPending} onClick={() => sync.mutate()}>{t('syncOpenapi')}</Button>} />
    <ErrorNotice error={meta.error ?? sync.error} />
    {categories.length > 0 && <nav aria-label={t('opCategories')} className="flex flex-wrap gap-2">
      {[{ id: '', count: meta.data?.operationCount ?? 0, def: undefined }, ...categories].map((item) => {
        const active = category === item.id;
        const CategoryIcon = item.id ? item.def?.icon ?? TagIcon : SquaresFourIcon;
        return <button key={item.id || 'all'} type="button" aria-pressed={active}
          onClick={() => { setCategory(item.id); setTag(''); setOffset(0); }}
          className={'inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-[0.8125rem] whitespace-nowrap transition-colors duration-150 ease-out '
            + (active ? 'border-kumo-brand bg-kumo-info-tint text-kumo-default'
              : 'border-kumo-line bg-kumo-base text-kumo-subtle hover:border-kumo-hairline hover:bg-kumo-tint hover:text-kumo-default')}>
          <CategoryIcon size={15} weight="regular" aria-hidden />
          {item.id ? (item.def ? t('opcat_' + item.def.key) : item.id) : t('allCategories')}
          <span className="tabular-nums text-xs opacity-70">{item.count.toLocaleString()}</span>
        </button>;
      })}
    </nav>}
    <div className="grid items-start gap-4 xl:grid-cols-[minmax(22rem,28rem)_minmax(0,1fr)]">
      <Panel className="xl:sticky xl:top-[calc(var(--fh-topbar-height)+1rem)]">
        <div className="grid gap-2 border-b border-kumo-hairline p-3">
          <Input type="search" className="w-full" aria-label={t('searchOperations')} placeholder={t('searchOperations')}
            value={input} onChange={(event) => setInput(event.target.value)} />
          <div className="flex gap-2">
            <Select aria-label={t('method')} value={method} size="sm" className="w-32 shrink-0"
              onChange={(next) => { setMethod(next); setOffset(0); }}
              options={[{ value: '', label: t('allMethods') }, ...METHODS.map((item) => ({ value: item, label: item }))]} />
            <Select aria-label={t('tag')} value={tag} size="sm" className="min-w-0 flex-1"
              onChange={(next) => { setTag(next); setOffset(0); }}
              options={[{ value: '', label: t('allTags') }, ...tags.map((item) => ({ value: item.tag, label: `${item.tag} (${item.count})` }))]} />
          </div>
        </div>
        {results.isPending ? <SkeletonRows rows={10} columns={2} /> : results.isError ? <PanelError error={results.error} retry={() => void results.refetch()} /> : <>
          <ul className={'max-h-[calc(100dvh-22rem)] min-h-64 overflow-auto transition-opacity ' + (results.isFetching ? 'opacity-70' : '')}>
            {results.data.results.map((op) => <li key={op.operationId}>
              <button type="button" onClick={() => void navigate({ to: '/openapi', search: { q: q || undefined, op: op.operationId }, replace: true })}
                aria-current={search.op === op.operationId || undefined}
                className={'grid w-full cursor-pointer gap-1 border-b border-kumo-hairline px-3 py-2.5 text-left transition-colors ' + (search.op === op.operationId ? 'bg-kumo-info-tint' : 'hover:bg-kumo-tint')}>
                <span className="flex min-w-0 items-center gap-2">
                  <MethodBadge method={op.method} />
                  <code className="truncate text-xs">{op.path}</code>
                </span>
                <span className="flex items-center justify-between gap-2 text-xs text-kumo-subtle">
                  <span className="truncate">{op.summary}</span>
                  <span className="shrink-0 font-mono">{op.riskLevel}</span>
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
        <EmptyState icon={TerminalWindowIcon} title={t('selectOperation')} />
      </Panel>}
    </div>
  </>;
}
