import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { EyeIcon, LightningIcon, PencilSimpleIcon, PlusIcon, RobotIcon, ShieldWarningIcon, TrashIcon } from '@phosphor-icons/react';
import {
  AI_GATEWAY_LOG_LIMIT, AI_GATEWAY_LOGS_PAGE, AI_GATEWAY_PROVIDERS, AI_GATEWAY_RATE_LIMIT_TECHNIQUES, AI_GATEWAY_LOG_STRATEGIES, CreateAiGatewaySchema,
  UpdateAiGatewaySchema, type AiGateway, type AiGatewayBodyPart, type AiGatewayList, type AiGatewayLog, type AiGatewayLogStrategy, type CreateAiGatewayInput,
} from '@flarehub/shared';
import { keepPreviousData, useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ReadOnlyNote, useCan } from '../components/access';
import { ProductUnavailable, formatDuration, prettyJson } from '../components/ai-products-ui';
import { DataTable, PageFooter, tableColumns } from '../components/data-table';
import { DetailList, EmptyState, ListItem, PanelError, RowActions, SearchField, SkeletonBlock, SkeletonRows, SplitView } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, JsonView, Panel, Segmented, compactNumber } from '../components/workbench-ui';
import { aiGatewayApi, aiGatewayKeys, type LogFilters } from '../lib/api-ai-products';
import { queryClient } from '../lib/api';
import { useFormCheck, type FormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/ai-gateway');
const WRITE = 'platform:write' as const;
const RANGES = ['1h', '24h', '7d', 'all'] as const;
type Range = (typeof RANGES)[number];
const RANGE_MS: Record<Exclude<Range, 'all'>, number> = { '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000 };

const refresh = (accountId: string) => queryClient.invalidateQueries({ queryKey: aiGatewayKeys.list(accountId), exact: true });

function useSummary() {
  const { t } = useTranslation();
  return {
    cache: (gateway: AiGateway) => (gateway.cacheTtl > 0 ? t('aig_cacheFor', { duration: formatDuration(gateway.cacheTtl * 1000) }) : t('aig_off')),
    rate: (gateway: AiGateway) => (gateway.rateLimitingLimit > 0
      ? t('aig_rateValue', { limit: gateway.rateLimitingLimit, duration: formatDuration(gateway.rateLimitingInterval * 1000), technique: t('aig_technique_' + gateway.rateLimitingTechnique) })
      : t('aig_off')),
  };
}

// =======================================================================================
// Create or edit a gateway
// =======================================================================================

function NumberField({ label, value, onChange, error, description, suffix }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: { error?: string; 'aria-invalid'?: true };
  description?: ReactNode;
  suffix?: string;
}) {
  return <Input label={label} inputMode="numeric" value={value} autoComplete="off" description={description} placeholder={suffix}
    onChange={(event) => onChange(event.target.value.replace(/[^\d]/g, ''))} {...error} />;
}

function GatewayDialog({ accountId, gateway, onClose, onSaved }: {
  accountId: string;
  gateway?: AiGateway;
  onClose: () => void;
  onSaved: (gateway: AiGateway) => void;
}) {
  const { t } = useTranslation();
  const [id, setId] = useState('');
  const [cacheOn, setCacheOn] = useState((gateway?.cacheTtl ?? 0) > 0);
  const [ttl, setTtl] = useState(String(gateway?.cacheTtl || 300));
  const [invalidate, setInvalidate] = useState(gateway?.cacheInvalidateOnUpdate ?? false);
  const [rateOn, setRateOn] = useState((gateway?.rateLimitingLimit ?? 0) > 0);
  const [limit, setLimit] = useState(String(gateway?.rateLimitingLimit || 100));
  const [interval, setIntervalValue] = useState(String(gateway?.rateLimitingInterval || 60));
  const [technique, setTechnique] = useState<'fixed' | 'sliding'>(gateway?.rateLimitingTechnique ?? 'fixed');
  const [logs, setLogs] = useState(gateway?.collectLogs ?? true);
  const [logLimit, setLogLimit] = useState(gateway?.logManagement ? String(gateway.logManagement) : '');
  const [strategy, setStrategy] = useState<AiGatewayLogStrategy>(gateway?.logManagementStrategy ?? 'DELETE_OLDEST');
  const [auth, setAuth] = useState(gateway ? gateway.authentication : true);
  const authLocked = !gateway || gateway.authentication;

  const settings = {
    cacheTtl: cacheOn ? Number(ttl || Number.NaN) : 0,
    cacheInvalidateOnUpdate: invalidate,
    collectLogs: logs,
    rateLimitingLimit: rateOn ? Number(limit || Number.NaN) : 0,
    rateLimitingInterval: rateOn ? Number(interval || Number.NaN) : 0,
    rateLimitingTechnique: technique,
    authentication: auth,
    logManagement: logs && logLimit ? Number(logLimit) : null,
    logManagementStrategy: logs && logLimit ? strategy : null,
  };
  const values: CreateAiGatewayInput = { id, ...settings };
  const save = useMutation({
    mutationFn: async (input: CreateAiGatewayInput) => {
      if (gateway) {
        const { id: _id, ...rest } = input;
        return (await aiGatewayApi.update(accountId, gateway.id, rest)).gateway;
      }
      return (await aiGatewayApi.create(accountId, input)).gateway;
    },
    onSuccess: async (saved) => {
      notify.success(gateway ? t('saved') : t('aig_created'), saved.id);
      queryClient.setQueryData<AiGatewayList>(aiGatewayKeys.list(accountId), (data) => (data?.available
        ? { ...data, gateways: [...data.gateways.filter((g) => g.id !== saved.id), saved].sort((a, b) => a.id.localeCompare(b.id)) } : data));
      onSaved(saved);
      await refresh(accountId);
    },
  });
  // One form, two schemas: the id (and authentication being on) are only required when creating.
  const createCheck = useFormCheck(CreateAiGatewaySchema, values, save.error);
  const updateCheck = useFormCheck(UpdateAiGatewaySchema, settings, save.error);
  const check: Pick<FormCheck<unknown>, 'field' | 'error' | 'shownAt'> = gateway ? updateCheck : createCheck;
  const submit = gateway ? updateCheck.submit((input) => save.mutate({ ...input, id: gateway.id })) : createCheck.submit((input) => save.mutate(input));
  const dirty = !gateway ? Boolean(id) : JSON.stringify(settings) !== JSON.stringify({
    cacheTtl: gateway.cacheTtl, cacheInvalidateOnUpdate: gateway.cacheInvalidateOnUpdate, collectLogs: gateway.collectLogs, rateLimitingLimit: gateway.rateLimitingLimit,
    rateLimitingInterval: gateway.rateLimitingInterval, rateLimitingTechnique: gateway.rateLimitingTechnique, authentication: gateway.authentication,
    logManagement: gateway.logManagement, logManagementStrategy: gateway.logManagementStrategy,
  });

  return <Modal title={gateway ? t('aig_editTitle', { id: gateway.id }) : t('aig_create')} onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={submit}>
      {!gateway && <Input label={t('aig_id')} value={id} autoFocus autoComplete="off" spellCheck={false} placeholder="storefront-assistant"
        description={t('aig_idHint')} onChange={(event) => setId(event.target.value.toLowerCase())} {...check.field('id')} />}

      <fieldset className="grid gap-3 rounded-lg px-3 py-3 ring ring-kumo-hairline">
        <Switch size="sm" label={t('aig_caching')} checked={cacheOn} onCheckedChange={setCacheOn} />
        <p className="-mt-2 text-sm text-kumo-subtle">{t('aig_cachingHint')}</p>
        {cacheOn && <>
          <NumberField label={t('aig_cacheTtl')} value={ttl} onChange={setTtl} suffix="300" description={t('aig_cacheTtlHint', { duration: formatDuration(Number(ttl || 0) * 1000) })} error={check.field('cacheTtl')} />
          <Switch size="sm" label={t('aig_invalidate')} checked={invalidate} onCheckedChange={setInvalidate} />
        </>}
      </fieldset>

      <fieldset className="grid gap-3 rounded-lg px-3 py-3 ring ring-kumo-hairline">
        <Switch size="sm" label={t('aig_rateLimiting')} checked={rateOn} onCheckedChange={setRateOn} />
        <p className="-mt-2 text-sm text-kumo-subtle">{t('aig_rateLimitingHint')}</p>
        {rateOn && <>
          <div className="grid gap-3 sm:grid-cols-2">
            <NumberField label={t('aig_rateLimit')} value={limit} onChange={setLimit} suffix="100" error={check.field('rateLimitingLimit')} />
            <NumberField label={t('aig_rateInterval')} value={interval} onChange={setIntervalValue} suffix="60" error={check.field('rateLimitingInterval')} />
          </div>
          <Segmented label={t('aig_technique')} size="base" fullWidth value={technique} onChange={setTechnique}
            options={AI_GATEWAY_RATE_LIMIT_TECHNIQUES.map((value) => ({ value, label: t('aig_technique_' + value) }))} />
          <p className="-mt-1 text-sm text-kumo-subtle">{t('aig_techniqueHint_' + technique)}</p>
        </>}
      </fieldset>

      <fieldset className="grid gap-3 rounded-lg px-3 py-3 ring ring-kumo-hairline">
        <Switch size="sm" label={t('aig_logs')} checked={logs} onCheckedChange={setLogs} />
        <p className="-mt-2 text-sm text-kumo-subtle">{t('aig_logsHint')}</p>
        {logs && <>
          <NumberField label={t('aig_logLimit')} value={logLimit} onChange={setLogLimit} suffix={t('aig_logLimitDefault')}
            description={t('aig_logLimitHint', { min: compactNumber(AI_GATEWAY_LOG_LIMIT.min), max: compactNumber(AI_GATEWAY_LOG_LIMIT.max) })} error={check.field('logManagement')} />
          {logLimit && <Segmented label={t('aig_logStrategy')} size="base" fullWidth value={strategy} onChange={setStrategy}
            options={AI_GATEWAY_LOG_STRATEGIES.map((value) => ({ value, label: t('aig_strategy_' + value) }))} />}
        </>}
      </fieldset>

      <div className="grid gap-1.5">
        <Switch size="sm" label={t('aig_authentication')} checked={auth} disabled={authLocked} onCheckedChange={setAuth} />
        <p className="text-sm text-kumo-subtle">{!gateway ? t('aig_authRequiredNew') : gateway.authentication ? t('aig_authLocked') : t('aig_authOneWay')}</p>
        {check.error('authentication') && <p className="text-sm text-kumo-danger">{check.error('authentication')}</p>}
      </div>
      {gateway && gateway.extras.length > 0 && <p className="rounded-lg bg-kumo-tint px-3 py-2 text-sm text-kumo-subtle">
        {t('aig_extrasKept', { list: gateway.extras.map((extra) => t('aig_extra_' + extra)).join(', ') })}
      </p>}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={gateway ? t('save') : t('aig_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

// =======================================================================================
// One log
// =======================================================================================

function BodySection({ accountId, gatewayId, log, part, canWrite }: { accountId: string; gatewayId: string; log: AiGatewayLog; part: AiGatewayBodyPart; canWrite: boolean }) {
  const { t } = useTranslation();
  const load = useMutation({ mutationFn: () => aiGatewayApi.body(accountId, gatewayId, log.id, part) });
  const size = part === 'request' ? log.requestSize : log.responseSize;
  return <section className="grid min-w-0 content-start gap-1.5">
    <div className="flex items-center justify-between gap-2">
      <h3 className="text-sm font-medium">{t('aig_body_' + part)}{size ? <span className="ml-1.5 font-normal text-kumo-subtle">{t('aig_bytes', { count: size })}</span> : null}</h3>
      {load.data && <CopyButton text={prettyJson(load.data.body)} size="xs" />}
    </div>
    {!log.payloadStored ? <p className="rounded-lg bg-kumo-tint px-3 py-2 text-sm text-kumo-subtle">{t('aig_bodyNotStored')}</p>
      : load.data ? <>
        <JsonView value={prettyJson(load.data.body)} className="max-h-72 text-xs" />
        {load.data.truncated && <p className="text-xs text-kumo-subtle">{t('aig_bodyTruncated')}</p>}
      </>
        : canWrite ? <div className="grid justify-items-start gap-1.5 rounded-lg bg-kumo-tint px-3 py-3">
          <Button size="sm" icon={EyeIcon} loading={load.isPending} onClick={() => load.mutate()}>{t('aig_showBody')}</Button>
          <span className="text-xs text-kumo-subtle">{t('aig_bodySensitive')}</span>
          {load.isError && <ErrorNotice error={load.error} />}
        </div>
          : <ReadOnlyNote needs={WRITE} />}
  </section>;
}

function LogDialog({ accountId, gatewayId, logId, canWrite, onClose }: { accountId: string; gatewayId: string; logId: string; canWrite: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const detail = useQuery({ queryKey: aiGatewayKeys.log(accountId, gatewayId, logId), queryFn: ({ signal }) => aiGatewayApi.log(accountId, gatewayId, logId, signal) });
  const log = detail.data?.log;
  return <Modal title={t('aig_logTitle')} size="xl" onClose={onClose}
    description={<span className="flex min-w-0 items-center gap-2"><code className="truncate font-mono text-xs">{logId}</code><CopyButton text={logId} size="xs" /></span>}>
    {detail.isPending ? <SkeletonBlock className="h-64 rounded-lg" />
      : detail.isError ? <ErrorNotice error={detail.error} retry={() => void detail.refetch()} />
        : log && <div className="grid gap-4">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge log={log} />
            {log.cached && <Badge variant="info">{t('aig_cached')}</Badge>}
            <span className="text-sm text-kumo-subtle"><IsoDate value={log.createdAt} /></span>
          </div>
          <div className="rounded-lg px-4 py-3 ring ring-kumo-hairline">
            <DetailList items={[
              [t('aig_provider'), t('aig_provider_' + log.provider, { defaultValue: log.provider })],
              [t('aig_model'), <code className="font-mono text-xs">{log.model}</code>],
              [t('aig_path'), <code className="font-mono text-xs">{log.path}</code>],
              [t('aig_duration'), formatDuration(log.durationMs)],
              [t('aig_tokens'), t('aig_tokensValue', { input: log.tokensIn ?? '—', output: log.tokensOut ?? '—' })],
              [t('aig_cost'), log.cost === null ? '—' : `$${log.cost.toFixed(6)}`],
              Boolean(log.metadata) && [t('aig_metadata'), <code className="font-mono text-xs break-all">{log.metadata}</code>],
              Boolean(log.responseContentType) && [t('aig_contentType'), <code className="font-mono text-xs">{log.responseContentType}</code>],
            ]} />
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <BodySection accountId={accountId} gatewayId={gatewayId} log={log} part="request" canWrite={canWrite} />
            <BodySection accountId={accountId} gatewayId={gatewayId} log={log} part="response" canWrite={canWrite} />
          </div>
        </div>}
  </Modal>;
}

function StatusBadge({ log }: { log: AiGatewayLog }) {
  const { t } = useTranslation();
  return <Badge appearance="dot" variant={log.success ? 'success' : 'error'}>{log.statusCode ?? (log.success ? t('aig_success') : t('aig_error'))}</Badge>;
}

// =======================================================================================
// Logs of a gateway
// =======================================================================================

function LogsPanel({ accountId, gateway, canWrite }: { accountId: string; gateway: AiGateway; canWrite: boolean }) {
  const { t, i18n } = useTranslation();
  const [provider, setProvider] = useState('');
  const [outcome, setOutcome] = useState<'all' | 'success' | 'error'>('all');
  const [cache, setCache] = useState('');
  const [range, setRange] = useState<Range>('24h');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const filters: Omit<LogFilters, 'since'> & { range: Range } = {
    provider: provider || undefined, success: outcome === 'all' ? undefined : outcome === 'success', cached: cache ? cache === 'cached' : undefined,
    search: search.trim() || undefined, page, range,
  };
  const logs = useQuery({
    queryKey: aiGatewayKeys.logs(accountId, gateway.id, filters as unknown as LogFilters),
    queryFn: ({ signal }) => {
      const { range: chosen, ...rest } = filters;
      return aiGatewayApi.logs(accountId, gateway.id, { ...rest, since: chosen === 'all' ? undefined : new Date(Date.now() - RANGE_MS[chosen]).toISOString() }, signal);
    },
    placeholderData: keepPreviousData,
  });
  const reset = <T,>(set: (value: T) => void) => (value: T) => { set(value); setPage(1); };
  const filtered = Boolean(provider || outcome !== 'all' || cache || search.trim() || range !== 'all');
  const rows = logs.data?.logs ?? [];

  return <Panel title={t('aig_logsTitle')} description={gateway.collectLogs ? t('aig_logsPanelHint') : t('aig_logsOffHint')}>
    <div className="flex flex-wrap items-center gap-2 p-4 pb-3">
      <SearchField value={search} onChange={reset(setSearch)} label={t('aig_searchLogs')} placeholder={t('aig_searchLogsPlaceholder')} className="w-full sm:w-56" />
      <Select aria-label={t('aig_provider')} size="sm" className="w-40" value={provider} onChange={reset(setProvider)}
        options={[{ value: '', label: t('aig_allProviders') }, ...AI_GATEWAY_PROVIDERS.map((value) => ({ value, label: t('aig_provider_' + value, { defaultValue: value }) }))]} />
      <Segmented label={t('aig_outcome')} value={outcome} onChange={reset(setOutcome)}
        options={[{ value: 'all', label: t('all') }, { value: 'success', label: t('aig_success') }, { value: 'error', label: t('aig_errors') }]} />
      <Select aria-label={t('aig_cache')} size="sm" className="w-36" value={cache} onChange={reset(setCache)}
        options={[{ value: '', label: t('aig_anyCache') }, { value: 'cached', label: t('aig_cached') }, { value: 'uncached', label: t('aig_uncached') }]} />
      <Segmented label={t('aig_range')} value={range} onChange={reset(setRange)} options={RANGES.map((value) => ({ value, label: t('aig_range_' + value) }))} />
    </div>
    {logs.isPending ? <SkeletonRows rows={6} columns={6} />
      : logs.isError ? <PanelError error={logs.error} retry={() => void logs.refetch()} />
        : <>
          <DataTable label={t('aig_logsTitle')} minWidth="56rem" columns={tableColumns(
            [t('aig_time'), t('aig_model'), t('status'), t('aig_tokens'), t('aig_duration'), t('aig_cost')],
            ['11rem', '', '6rem', '8rem', '6.5rem', '6.5rem'],
          )} empty={!rows.length && <EmptyState compact icon={RobotIcon} title={filtered ? t('aig_noLogsMatch') : t('aig_noLogs')}
            description={filtered ? t('aig_noLogsMatchHint') : gateway.collectLogs ? t('aig_noLogsHint') : t('aig_logsOffHint')}
            action={filtered && range !== 'all' && <Button size="sm" onClick={() => reset(setRange)('all')}>{t('aig_widenRange')}</Button>} />}>
            {rows.map((log) => <Table.Row key={log.id} data-clickable="" onClick={() => setOpen(log.id)}>
              <Table.Cell>
                <button type="button" className="block max-w-full cursor-pointer truncate text-left text-kumo-link hover:underline"
                  onClick={(event) => { event.stopPropagation(); setOpen(log.id); }}><IsoDate value={log.createdAt} /></button>
              </Table.Cell>
              <Table.Cell>
                <span className="block truncate font-mono text-xs" title={log.model}>{log.model}</span>
                <span className="block truncate text-xs text-kumo-subtle">{t('aig_provider_' + log.provider, { defaultValue: log.provider })}</span>
              </Table.Cell>
              <Table.Cell><span className="flex items-center gap-1"><StatusBadge log={log} />{log.cached && <LightningIcon size={14} className="text-kumo-brand" aria-label={t('aig_cached')} />}</span></Table.Cell>
              <Table.Cell className="tabular-nums text-xs">{log.tokensIn === null ? '—' : `${compactNumber(log.tokensIn, i18n.resolvedLanguage)} / ${compactNumber(log.tokensOut ?? 0, i18n.resolvedLanguage)}`}</Table.Cell>
              <Table.Cell className="tabular-nums">{formatDuration(log.durationMs)}</Table.Cell>
              <Table.Cell className="tabular-nums text-xs">{log.cost ? `$${log.cost.toFixed(5)}` : '—'}</Table.Cell>
            </Table.Row>)}
          </DataTable>
          <PageFooter page={page} perPage={logs.data.perPage || AI_GATEWAY_LOGS_PAGE} totalCount={logs.data.totalCount} onPage={setPage} />
        </>}
    {open && <LogDialog accountId={accountId} gatewayId={gateway.id} logId={open} canWrite={canWrite} onClose={() => setOpen(null)} />}
  </Panel>;
}

// =======================================================================================
// One gateway
// =======================================================================================

function EndpointPanel({ accountId, gateway }: { accountId: string; gateway: AiGateway }) {
  const { t } = useTranslation();
  const [provider, setProvider] = useState<string>('openai');
  const url = useQuery({ queryKey: aiGatewayKeys.url(accountId, gateway.id, provider), queryFn: ({ signal }) => aiGatewayApi.url(accountId, gateway.id, provider, signal), staleTime: Number.POSITIVE_INFINITY });
  return <Panel title={t('aig_endpoint')} description={t('aig_endpointHint')}
    actions={<Select aria-label={t('aig_provider')} size="sm" className="w-44" value={provider} onChange={setProvider}
      options={AI_GATEWAY_PROVIDERS.map((value) => ({ value, label: t('aig_provider_' + value, { defaultValue: value }) }))} />}>
    <div className="grid gap-2 p-4">
      {url.isPending ? <SkeletonBlock className="h-9 rounded-lg" />
        : url.isError ? <ErrorNotice error={url.error} retry={() => void url.refetch()} />
          : <div className="flex items-center gap-2 rounded-lg bg-kumo-tint px-3 py-2">
            <code className="min-w-0 flex-1 truncate font-mono text-xs" title={url.data.url}>{url.data.url}</code>
            <CopyButton text={url.data.url} size="xs" />
          </div>}
      {gateway.authentication && <p className="text-sm text-kumo-subtle">{t('aig_authHeaderHint')}</p>}
    </div>
  </Panel>;
}

function GatewayDetail({ accountId, gateway, canWrite, onEdit, onDelete }: { accountId: string; gateway: AiGateway; canWrite: boolean; onEdit: () => void; onDelete: () => void }) {
  const { t } = useTranslation();
  const summary = useSummary();
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{gateway.id}</span>
      {gateway.isDefault && <Badge variant="neutral">{t('aig_default')}</Badge>}</span>}
      description={t('aig_detailHint')}
      actions={canWrite && <RowActions actions={[
        { label: t('edit'), icon: PencilSimpleIcon, onSelect: onEdit },
        { label: t('aig_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
      ]} />}>
      <div className="grid gap-3 p-4">
        {!gateway.authentication && <p className="flex gap-2 rounded-lg bg-kumo-warning-tint px-3 py-2.5 text-sm">
          <ShieldWarningIcon size={16} className="mt-0.5 flex-none text-kumo-warning" aria-hidden />{t('aig_noAuthWarning')}
        </p>}
        <DetailList items={[
          [t('aig_caching'), <span>{summary.cache(gateway)}{gateway.cacheTtl > 0 && gateway.cacheInvalidateOnUpdate && <span className="text-kumo-subtle"> · {t('aig_invalidateShort')}</span>}</span>],
          [t('aig_rateLimiting'), summary.rate(gateway)],
          [t('aig_logs'), gateway.collectLogs
            ? (gateway.logManagement ? t('aig_logsKeep', { limit: compactNumber(gateway.logManagement), strategy: t('aig_strategy_' + (gateway.logManagementStrategy ?? 'DELETE_OLDEST')) }) : t('aig_on'))
            : t('aig_off')],
          [t('aig_authentication'), gateway.authentication ? t('aig_authOn') : t('aig_authOff')],
          gateway.extras.length > 0 && [t('aig_extras'), <span className="flex flex-wrap gap-1">{gateway.extras.map((extra) => <Badge key={extra} variant="outline">{t('aig_extra_' + extra)}</Badge>)}</span>],
          [t('created'), <IsoDate value={gateway.createdAt} />],
          gateway.modifiedAt !== gateway.createdAt && [t('modified'), <IsoDate value={gateway.modifiedAt} />],
        ]} />
      </div>
    </Panel>
    <EndpointPanel accountId={accountId} gateway={gateway} />
    <LogsPanel key={gateway.id} accountId={accountId} gateway={gateway} canWrite={canWrite} />
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

function GatewayConsole({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const summary = useSummary();
  const [editing, setEditing] = useState<AiGateway | null>(null);
  const list = useQuery({ queryKey: aiGatewayKeys.list(accountId), queryFn: ({ signal }) => aiGatewayApi.list(accountId, signal) });
  const gateways = list.data?.gateways ?? [];
  const selected = gateways.find((gateway) => gateway.id === search.item) ?? gateways[0];
  const select = (id: string | undefined) => void navigate({ search: (prev) => ({ account: prev.account, item: id }) });
  const remove = (gateway: AiGateway) => {
    select(gateways.find((candidate) => candidate.id !== gateway.id)?.id);
    deleteWithUndo<AiGatewayList>({
      queryKey: aiGatewayKeys.list(accountId),
      hide: (data) => (data.available ? { ...data, gateways: data.gateways.filter((g) => g.id !== gateway.id) } : data),
      message: t('ux_deleted', { name: gateway.id }),
      commit: () => aiGatewayApi.remove(accountId, gateway.id),
    });
  };

  if (list.isPending) {
    return <SplitView list={<SkeletonBlock className="h-64 rounded-xl" />}><SkeletonBlock className="h-48 rounded-xl" /><SkeletonBlock className="h-72 rounded-xl" /></SplitView>;
  }
  if (list.isError) return <ErrorNotice error={list.error} retry={() => void list.refetch()} />;
  if (!list.data.available) return <ProductUnavailable product={t('nav_aiGateway')} refusal={list.data} icon={RobotIcon} />;

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('aig_create')}</Button>;
  return <>
    {!gateways.length
      ? <div className="panel"><EmptyState primary icon={RobotIcon} title={t('aig_none')} description={t('aig_noneHint')} action={createButton} /></div>
      : <SplitView list={<div className="panel overflow-clip">
        <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
          {gateways.map((gateway) => <ListItem key={gateway.id} selected={gateway.id === selected?.id} onSelect={() => select(gateway.id)}
            title={gateway.id}
            meta={<span className="truncate">{t('aig_listMeta', { cache: summary.cache(gateway), rate: summary.rate(gateway) })}</span>}
            trailing={!gateway.authentication ? <Badge variant="warning">{t('aig_noAuth')}</Badge> : undefined} />)}
        </div>
        <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('aig_count', { count: gateways.length })}</div>
      </div>}>
        {selected && <GatewayDetail key={selected.id} accountId={accountId} gateway={selected} canWrite={canWrite}
          onEdit={() => setEditing(selected)} onDelete={() => remove(selected)} />}
      </SplitView>}
    {canWrite && (creating || editing) && <GatewayDialog accountId={accountId} gateway={editing ?? undefined}
      onClose={() => { onCreating(false); setEditing(null); }}
      onSaved={(saved) => { onCreating(false); setEditing(null); select(saved.id); }} />}
  </>;
}

export function AiGatewayPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_aiGateway')} description={t('aig_pageDescription')} account={search.account} needs={[WRITE]}
    actions={(_, canWrite) => canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('aig_create')}</Button>}>
    {(accountId) => <GatewayConsole accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
