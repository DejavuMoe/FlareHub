import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import {
  HEALTH_CHECK_METHODS, HEALTH_CHECK_REGIONS, HEALTH_CHECK_TYPES, HealthCheckSchema,
  type HealthCheckInput, type HealthCheckRegion, type HealthCheckType, type PlanTier,
} from '@flarehub/shared';
import { ArrowsClockwiseIcon, CaretDownIcon, HeartbeatIcon, PencilSimpleIcon, PlayIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PlanLocked, ReadOnlyNote, useCan } from '../../../components/access';
import { DetailList, EmptyState, ListItem, Panel, PanelError, RowActions, SkeletonBlock, SplitView } from '../../../components/layout';
import { IsoDate } from '../../../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../../../components/ui';
import { Segmented } from '../../../components/workbench-ui';
import { findZoneByCfId, queryClient, zonesQuery } from '../../../lib/api';
import { checksApi, lbKeys, type HealthCheck, type HealthCheckOverview } from '../../../lib/api-load-balancing';
import { useCommands } from '../../../lib/commands';
import { useFormCheck } from '../../../lib/form-check';
import { hotkey } from '../../../lib/hotkeys';
import { optimistic } from '../../../lib/optimistic';
import { notify } from '../../../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../../../lib/undo';
import { checkInput, headersText, numberOrUndefined, parseHeaders, splitList } from './lb-model';
import { ChipSet, HealthBadge } from './lb-ui';

const route = getRouteApi('/_app/zones/$zoneId');
const WRITE = 'dns:write' as const;
const PLAN_TIERS: readonly string[] = ['free', 'pro', 'business', 'enterprise'];

/**
 * Traffic tab, Health Checks section: standalone probes of an origin from a few regions (`item` = the open check).
 * They steer nothing; they report healthy or not, and Cloudflare Notifications can alert on the change.
 */
export function HealthChecksView({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const { item } = route.useSearch();
  const navigate = useNavigate();
  const canWrite = useCan(WRITE);
  const zones = useQuery(zonesQuery);
  const zone = findZoneByCfId(zones.data?.zones, zoneId);
  const key = lbKeys.checks(zoneId);
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => checksApi.list(zoneId, signal) });
  const [dialog, setDialog] = useState<{ check?: HealthCheck } | null>(null);

  const select = (id: string | undefined) => void navigate({
    to: '/zones/$zoneId', params: { zoneId }, search: (prev) => ({ ...prev, tab: 'traffic' as const, item: id }), replace: true,
  });

  const toggle = useMutation(optimistic(key, (cached: HealthCheckOverview, v: { check: HealthCheck; suspended: boolean }) => (cached.available ? {
    ...cached,
    checks: cached.checks.map((check) => (check.id === v.check.id
      ? { ...check, suspended: v.suspended, status: v.suspended ? 'suspended' as const : 'unknown' as const } : check)),
  } : cached), {
    mutationFn: (v) => checksApi.setSuspended(zoneId, v.check.id, v.suspended),
    failed: t('hc_toggleFailed'),
    onSuccess: (_, v) => notifyWithUndo(t(v.suspended ? 'hc_paused' : 'hc_resumed', { name: v.check.name }), () => toggle.mutate({ check: v.check, suspended: !v.suspended })),
  }));

  const data = query.data;
  const checks = data?.available ? data.checks : [];
  const selected = checks.find((check) => check.id === item) ?? checks[0];

  const remove = (check: HealthCheck) => {
    select(checks.find((other) => other.id !== check.id)?.id);
    deleteWithUndo<HealthCheckOverview>({
      queryKey: key,
      hide: (cached) => (cached.available ? { ...cached, checks: cached.checks.filter((other) => other.id !== check.id) } : cached),
      message: t('ux_deleted', { name: check.name }),
      commit: () => checksApi.remove(zoneId, check.id),
    });
  };

  useCommands([
    { id: 'hc.refresh', title: t('hc_refresh'), icon: ArrowsClockwiseIcon, shortcut: 'r', keywords: 'health checks refresh 健康检查 刷新', run: () => void query.refetch() },
    canWrite && data?.available && { id: 'hc.create', title: t('hc_create'), icon: PlusIcon, keywords: 'health check create new probe 健康检查 新建', run: () => setDialog({}) },
  ]);

  if (query.isPending) return <SplitView list={<SkeletonBlock className="h-56 rounded-xl" />}><SkeletonBlock className="h-72 rounded-xl" /></SplitView>;
  if (query.isError) return <Panel title={t('hc_title')}><PanelError error={query.error} retry={() => void query.refetch()} /></Panel>;
  if (!data!.available) {
    const plan = zone && PLAN_TIERS.includes(zone.planId) ? zone.planId as PlanTier : undefined;
    return <Panel title={t('hc_title')}>
      {plan === 'free'
        ? <PlanLocked need="pro" current={plan} description={t('hc_lockedDescription')} />
        : <EmptyState icon={HeartbeatIcon} title={t('hc_unavailable')} description={t('lb_cloudflareSaid', { message: data!.message })} />}
    </Panel>;
  }

  const refresh = <Button size="sm" variant="ghost" shape="square" icon={ArrowsClockwiseIcon} aria-label={t('refresh')} {...hotkey('r')}
    loading={query.isFetching} onClick={() => void query.refetch()} />;
  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setDialog({})}>{t('hc_create')}</Button>;
  const failing = checks.filter((check) => check.status === 'unhealthy').length;
  return <>
    {!selected
      ? <Panel title={t('hc_title')} description={t('hc_description')} actions={refresh}>
        {!canWrite && <ReadOnlyNote needs={WRITE} className="border-b border-kumo-hairline px-4 py-2" />}
        <EmptyState icon={HeartbeatIcon} title={t('hc_none')} description={t('hc_noneHint')} action={createButton} />
      </Panel>
      : <SplitView list={<div className="panel overflow-clip">
        <div className="flex items-center justify-between gap-2 border-b border-kumo-hairline px-3 py-2">
          <span className="text-sm font-medium">{t('hc_title')}</span>
          <span className="flex items-center gap-1">
            {refresh}
            {canWrite && <Button size="sm" variant="ghost" shape="square" icon={PlusIcon} aria-label={t('hc_create')} onClick={() => setDialog({})} />}
          </span>
        </div>
        <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
          {checks.map((check) => <ListItem key={check.id} selected={check.id === selected.id} onSelect={() => select(check.id)} title={check.name}
            meta={<span className="truncate font-mono">{check.type} · {check.address}</span>} trailing={<HealthBadge state={check.status} />} />)}
        </div>
        <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">
          {t('hc_count', { count: checks.length })}{failing > 0 && <span className="text-kumo-danger"> · {t('hc_failingCount', { count: failing })}</span>}
        </div>
      </div>}>
        <CheckDetail key={selected.id} check={selected} canWrite={canWrite} toggling={toggle.isPending}
          onToggle={(running) => toggle.mutate({ check: selected, suspended: !running })} onEdit={() => setDialog({ check: selected })} onDelete={() => remove(selected)} />
      </SplitView>}
    {dialog && canWrite && <HealthCheckDialog zoneId={zoneId} check={dialog.check} onClose={() => setDialog(null)} onSaved={(saved) => select(saved.id)} />}
  </>;
}

function CheckDetail({ check, canWrite, toggling, onToggle, onEdit, onDelete }: {
  check: HealthCheck;
  canWrite: boolean;
  toggling: boolean;
  onToggle: (running: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const web = check.type !== 'TCP';
  const port = check.port || (check.type === 'HTTPS' ? 443 : 80);
  return <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{check.name}</span><HealthBadge state={check.status} /></span>}
    description={check.description || t('hc_detailHint', { address: check.address })}
    actions={<>
      <label className="flex items-center gap-2 text-sm">
        <Switch aria-label={t('hc_runningOf', { name: check.name })} checked={!check.suspended} disabled={!canWrite || toggling} onCheckedChange={onToggle} />
        <span>{t(check.suspended ? 'hc_pausedShort' : 'hc_running')}</span>
      </label>
      {canWrite && <RowActions actions={[
        { label: t('edit'), icon: PencilSimpleIcon, onSelect: onEdit },
        { label: t('hc_delete'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
      ]} />}
    </>}>
    {!canWrite && <ReadOnlyNote needs={WRITE} className="border-b border-kumo-hairline px-4 py-2" />}
    {check.status === 'unhealthy' && <div className="px-4 pt-4">
      <Banner variant="error" title={t('hc_failingTitle')} description={check.failureReason ?? t('hc_failingNoReason')} />
    </div>}
    {check.status === 'unknown' && !check.suspended && <p className="m-0 px-4 pt-4 text-sm text-kumo-subtle">{t('hc_unknownHint')}</p>}
    <div className="px-4 py-3">
      <DetailList items={[
        [t('hc_target'), <code className="font-mono text-sm">{web ? `${check.type.toLowerCase()}://${check.address}:${port}${check.path}` : `${check.address}:${port}`}</code>],
        web && [t('hc_request'), `${check.method} · ${t('hc_expects', { codes: check.expectedCodes.join(', ') || '—' })}`],
        web && check.expectedBody !== '' && [t('lb_expectedBody'), <code className="font-mono text-xs">{check.expectedBody}</code>],
        web && check.headers.length > 0 && [t('lb_headers'), <span className="grid font-mono text-xs">{check.headers.map((header) => <span key={header.name}>{header.name}: {header.value}</span>)}</span>],
        [t('hc_schedule'), t('hc_scheduleValue', { interval: check.interval, timeout: check.timeout, retries: check.retries })],
        [t('hc_thresholds'), t('hc_thresholdsValue', { fails: check.consecutiveFails, successes: check.consecutiveSuccesses })],
        [t('lb_checkRegions'), check.checkRegions?.length
          ? <span className="flex flex-wrap gap-1">{check.checkRegions.map((region) => <span key={region} title={t('lb_region_' + region)}><Badge variant="outline">{region}</Badge></span>)}</span>
          : t('hc_regionsAuto')],
        web && (check.followRedirects || check.allowInsecure) && [t('hc_options'),
          [check.followRedirects && t('lb_followRedirects'), check.allowInsecure && t('lb_allowInsecure')].filter(Boolean).join(t('lb_listSeparator'))],
        [t('lb_created'), <IsoDate value={check.createdOn} />],
        Boolean(check.modifiedOn) && check.modifiedOn !== check.createdOn && [t('lb_modified'), <IsoDate value={check.modifiedOn} />],
      ]} />
    </div>
  </Panel>;
}

// =======================================================================================
// Create / edit
// =======================================================================================

function HealthCheckDialog({ zoneId, check, onClose, onSaved }: { zoneId: string; check?: HealthCheck; onClose: () => void; onSaved?: (check: HealthCheck) => void }) {
  const { t } = useTranslation();
  const initial = check ? checkInput(check) : undefined;
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [address, setAddress] = useState(initial?.address ?? '');
  const [type, setType] = useState<HealthCheckType>(initial?.type ?? 'HTTPS');
  const [port, setPort] = useState(initial?.port ? String(initial.port) : '');
  const [method, setMethod] = useState<string>(initial?.method ?? 'GET');
  const [path, setPath] = useState(initial?.path ?? '/');
  const [codes, setCodes] = useState((initial?.expectedCodes ?? ['200']).join(', '));
  const [interval, setInterval] = useState(String(initial?.interval ?? 60));
  const [timeout, setTimeout] = useState(String(initial?.timeout ?? 5));
  const [retries, setRetries] = useState(String(initial?.retries ?? 2));
  const [fails, setFails] = useState(String(initial?.consecutiveFails ?? 1));
  const [successes, setSuccesses] = useState(String(initial?.consecutiveSuccesses ?? 1));
  const [regions, setRegions] = useState<HealthCheckRegion[]>(initial?.checkRegions ?? []);
  const [headers, setHeaders] = useState(headersText(initial?.headers ?? []));
  const [expectedBody, setExpectedBody] = useState(initial?.expectedBody ?? '');
  const [followRedirects, setFollowRedirects] = useState(initial?.followRedirects ?? false);
  const [allowInsecure, setAllowInsecure] = useState(initial?.allowInsecure ?? false);
  const [more, setMore] = useState(Boolean(initial && (initial.headers?.length || initial.expectedBody || initial.followRedirects || initial.allowInsecure)));
  const web = type !== 'TCP';
  const values: HealthCheckInput = {
    name, description, address, type, checkRegions: regions.length ? regions : null,
    interval: numberOrUndefined(interval), timeout: numberOrUndefined(timeout), retries: numberOrUndefined(retries),
    consecutiveFails: numberOrUndefined(fails), consecutiveSuccesses: numberOrUndefined(successes),
    suspended: initial?.suspended ?? false, port: numberOrUndefined(port) ?? 0,
    method: method as HealthCheckInput['method'], path, expectedCodes: splitList(codes), expectedBody, followRedirects, allowInsecure, headers: parseHeaders(headers),
  };

  const save = useMutation({
    mutationFn: (input: HealthCheckInput) => (check ? checksApi.update(zoneId, check.id, input) : checksApi.create(zoneId, input)),
    onSuccess: async ({ check: saved }) => {
      notify.success(check ? t('saved') : t('hc_created'), check ? saved.name : t('hc_createdHint', { name: saved.name }));
      onSaved?.(saved);
      onClose();
      await queryClient.invalidateQueries({ queryKey: lbKeys.checks(zoneId) });
    },
  });
  const form = useFormCheck(HealthCheckSchema, values, save.error);
  const moreProblem = ['headers', 'expectedBody'].some((field) => form.error(field));
  const number = (label: string, value: string, set: (next: string) => void, field: string, hint?: string) =>
    <Input label={label} type="number" inputMode="numeric" step={1} value={value} description={hint} onChange={(event) => set(event.target.value)} {...form.field(field)} />;

  return <Modal title={check ? t('hc_edit') : t('hc_create')} description={t('hc_dialogHint')} onClose={onClose} busy={save.isPending} size="xl">
    <form className="grid gap-4" noValidate onSubmit={form.submit((input) => save.mutate(input))}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('hc_name')} value={name} spellCheck={false} placeholder="origin-api" description={t('lb_nameHint')} onChange={(event) => setName(event.target.value)} {...form.field('name')} />
        <Input label={t('lb_description')} value={description} placeholder={t('hc_descriptionPlaceholder')} onChange={(event) => setDescription(event.target.value)} {...form.field('description')} />
      </div>
      <div className="grid gap-1.5">
        <span className="text-sm font-medium" aria-hidden>{t('hc_type')}</span>
        <Segmented label={t('hc_type')} value={type} onChange={setType} options={HEALTH_CHECK_TYPES.map((value) => ({ value, label: value }))} />
      </div>
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <Input label={t('hc_address')} className="fh-mono" value={address} spellCheck={false} placeholder="origin.example.com" description={t('hc_addressHint')}
          onChange={(event) => setAddress(event.target.value)} {...form.field('address')} />
        {number(t('lb_port'), port, setPort, 'port', t('lb_portDefault', { port: type === 'HTTPS' ? 443 : 80 }))}
      </div>
      {web && <div className="grid gap-4 sm:grid-cols-[8rem_minmax(0,1fr)_10rem]">
        <Select label={t('lb_method')} value={method} onChange={setMethod} options={HEALTH_CHECK_METHODS.map((value) => ({ value, label: value }))} />
        <Input label={t('lb_path')} className="fh-mono" value={path} spellCheck={false} placeholder="/health" onChange={(event) => setPath(event.target.value)} {...form.field('path')} />
        <Input label={t('lb_expectedCodes')} className="fh-mono" value={codes} placeholder="200, 2xx" description={t('hc_codesHint')}
          onChange={(event) => setCodes(event.target.value)} {...form.field('expectedCodes')} />
      </div>}
      <div className="grid gap-4 sm:grid-cols-3">
        {number(t('lb_interval'), interval, setInterval, 'interval', t('hc_intervalHint'))}
        {number(t('lb_timeout'), timeout, setTimeout, 'timeout', t('lb_secondsHint'))}
        {number(t('lb_retries'), retries, setRetries, 'retries', t('lb_retriesHint'))}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {number(t('hc_consecutiveFails'), fails, setFails, 'consecutiveFails', t('hc_consecutiveFailsHint'))}
        {number(t('hc_consecutiveSuccesses'), successes, setSuccesses, 'consecutiveSuccesses', t('hc_consecutiveSuccessesHint'))}
      </div>
      <ChipSet label={t('lb_checkRegions')} hint={regions.length ? undefined : t('hc_regionsHint')} options={HEALTH_CHECK_REGIONS} value={regions}
        onChange={setRegions} optionLabel={(region) => t('lb_region_' + region)} />
      {web && <Collapsible.Root open={more || moreProblem} onOpenChange={setMore} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
        <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
          {t('lb_moreHttp')}
          <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (more || moreProblem ? 'rotate-180' : '')} />
        </Collapsible.Trigger>
        <Collapsible.Panel className="grid gap-3 pt-3">
          <InputArea label={t('lb_headers')} className="fh-mono text-xs leading-5" rows={3} spellCheck={false} value={headers} placeholder="Host: www.example.com"
            description={t('lb_headersHint')} onChange={(event) => setHeaders(event.target.value)} {...form.field('headers')} />
          <Input label={t('lb_expectedBody')} value={expectedBody} description={t('lb_expectedBodyHint')} onChange={(event) => setExpectedBody(event.target.value)} {...form.field('expectedBody')} />
          <Switch size="sm" label={t('lb_followRedirects')} checked={followRedirects} onCheckedChange={setFollowRedirects} />
          <Switch size="sm" label={t('lb_allowInsecure')} checked={allowInsecure} onCheckedChange={setAllowInsecure} />
        </Collapsible.Panel>
      </Collapsible.Root>}
      <CheckPreview zoneId={zoneId} values={values} valid={form.valid} />
      <ErrorNotice error={save.error} fields={form.shownAt} />
      <FormActions submit={check ? t('save') : t('hc_create')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

/** Runs the form's settings once as a throwaway preview check, reads its verdict, then deletes it. */
function CheckPreview({ zoneId, values, valid }: { zoneId: string; values: HealthCheckInput; valid: boolean }) {
  const { t } = useTranslation();
  const run = useMutation({
    mutationFn: async (): Promise<HealthCheck> => {
      const { check: started } = await checksApi.startPreview(zoneId, values);
      try {
        let latest = started;
        // Cloudflare needs a few seconds of probing before it has a verdict.
        for (let attempt = 0; attempt < 6 && latest.status === 'unknown'; attempt++) {
          await sleep(1500);
          latest = (await checksApi.preview(zoneId, started.id)).check;
        }
        return latest;
      } finally {
        void checksApi.removePreview(zoneId, started.id).catch(() => undefined);
      }
    },
  });
  const result = run.data;
  return <div className="grid gap-2 rounded-lg bg-kumo-tint px-3 py-2.5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="m-0 text-sm text-kumo-subtle">{t('hc_previewHint')}</p>
      <Button size="sm" icon={PlayIcon} loading={run.isPending} disabled={!valid} onClick={() => run.mutate()}>{t('hc_preview')}</Button>
    </div>
    {run.isError && <ErrorNotice error={run.error} />}
    {result && <p className="m-0 flex flex-wrap items-center gap-2 text-sm">
      <HealthBadge state={result.status} />
      {result.status === 'unhealthy' ? <span className="text-kumo-danger">{result.failureReason ?? t('hc_failingNoReason')}</span>
        : result.status === 'unknown' ? <span className="text-kumo-subtle">{t('hc_previewPending')}</span>
          : <span className="text-kumo-subtle">{t('hc_previewHealthy')}</span>}
    </p>}
  </div>;
}
