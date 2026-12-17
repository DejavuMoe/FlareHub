import { Badge } from '@cloudflare/kumo/components/badge';
import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Collapsible } from '@cloudflare/kumo/components/collapsible';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { ArrowDownIcon, ArrowUpIcon, CaretDownIcon, PlayIcon, PlusIcon, XIcon } from '@phosphor-icons/react';
import {
  LB_CHECK_REGIONS, LB_MONITOR_TYPES, LB_NOTIFY_LEVELS, LB_ORIGIN_STEERING, LB_REGIONS, LB_SAMESITE, LB_SECURE, LB_SESSION_AFFINITIES, LB_STEERING_POLICIES,
  LB_ZERO_DOWNTIME_FAILOVER, LbMonitorSchema, LbPoolSchema, LoadBalancerSchema,
  type LbCheckRegion, type LbMonitorInput, type LbMonitorType, type LbNotifyLevel, type LbOriginSteering, type LbPoolInput, type LbRegion, type LbSessionAffinity,
  type LbSteeringPolicy, type LoadBalancerInput,
} from '@flarehub/shared';
import { useMutation } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { type ReactNode, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ErrorNotice, FormActions, Modal, Select } from '../../../components/ui';
import { Segmented } from '../../../components/workbench-ui';
import { queryClient } from '../../../lib/api';
import { lbApi, lbKeys, type LbMonitor, type LbPool, type LbPreviewResult, type LoadBalancer } from '../../../lib/api-load-balancing';
import { useFormCheck } from '../../../lib/form-check';
import { notify } from '../../../lib/toast';
import { keptSettings, headersText, lbInput, monitorInput, move, numberOrNull, numberOrUndefined, parseHeaders, poolInput, splitList } from './lb-model';
import { ChipSet, ChoiceField, HealthBadge, OriginHealthText } from './lb-ui';

/** Create / edit dialogs of the Load Balancing section: monitors, pools (account) and load balancers (zone). */

const isWeb = (type: LbMonitorType) => type === 'http' || type === 'https';

/** A collapsible group of less used settings; opens by itself when it holds a problem. */
function MoreSettings({ title, badge, open, onOpenChange, children }: { title: string; badge?: ReactNode; open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }) {
  return <Collapsible.Root open={open} onOpenChange={onOpenChange} className="rounded-lg px-3 py-2.5 ring ring-kumo-hairline">
    <Collapsible.Trigger className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md text-left text-sm font-medium">
      <span className="flex items-center gap-2">{title}{!open && badge}</span>
      <CaretDownIcon size={14} aria-hidden className={'text-kumo-subtle transition-transform ' + (open ? 'rotate-180' : '')} />
    </Collapsible.Trigger>
    <Collapsible.Panel className="grid gap-3 pt-3">{children}</Collapsible.Panel>
  </Collapsible.Root>;
}

const refreshAccount = (accountId: string) => queryClient.invalidateQueries({ queryKey: lbKeys.account(accountId) });

// =======================================================================================
// Monitor
// =======================================================================================

export function monitorLabel(t: TFunction, monitor: LbMonitor) {
  const what = isWeb(monitor.type) ? `${monitor.type.toUpperCase()} ${monitor.method || 'GET'} ${monitor.path || '/'}` : `${t('lb_monitorType_' + monitor.type)}${monitor.port ? ` :${monitor.port}` : ''}`;
  return `${what} · ${t('lb_everySeconds', { count: monitor.interval })}`;
}

export function MonitorDialog({ accountId, monitor, onClose, onSaved }: {
  accountId: string;
  monitor?: LbMonitor;
  onClose: () => void;
  onSaved?: (monitor: LbMonitor) => void;
}) {
  const { t } = useTranslation();
  const initial = monitor ? monitorInput(monitor) : undefined;
  const [type, setType] = useState<LbMonitorType>(initial?.type ?? 'https');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [method, setMethod] = useState(initial?.method || 'GET');
  const [path, setPath] = useState(initial?.path ?? '/');
  const [port, setPort] = useState(initial?.port ? String(initial.port) : '');
  const [expectedCodes, setExpectedCodes] = useState(initial?.expectedCodes ?? '200');
  const [expectedBody, setExpectedBody] = useState(initial?.expectedBody ?? '');
  const [interval, setInterval] = useState(String(initial?.interval ?? 60));
  const [timeout, setTimeout] = useState(String(initial?.timeout ?? 5));
  const [retries, setRetries] = useState(String(initial?.retries ?? 2));
  const [consecutiveUp, setConsecutiveUp] = useState(String(initial?.consecutiveUp ?? 1));
  const [consecutiveDown, setConsecutiveDown] = useState(String(initial?.consecutiveDown ?? 1));
  const [followRedirects, setFollowRedirects] = useState(initial?.followRedirects ?? false);
  const [allowInsecure, setAllowInsecure] = useState(initial?.allowInsecure ?? false);
  const [probeZone, setProbeZone] = useState(initial?.probeZone ?? '');
  const [headers, setHeaders] = useState(headersText(initial?.headers ?? []));
  const web = isWeb(type);
  const values = {
    type, description, method: web ? method : '', path, port: numberOrNull(port), expectedCodes, expectedBody,
    interval: numberOrUndefined(interval), timeout: numberOrUndefined(timeout), retries: numberOrUndefined(retries),
    consecutiveUp: numberOrUndefined(consecutiveUp), consecutiveDown: numberOrUndefined(consecutiveDown),
    followRedirects, allowInsecure, probeZone, headers: parseHeaders(headers),
  };
  const [advanced, setAdvanced] = useState(Boolean(initial && (initial.expectedBody || initial.headers?.length || initial.followRedirects || initial.allowInsecure || initial.probeZone)));

  const save = useMutation({
    mutationFn: async (input: LbMonitorInput) => (monitor ? lbApi.updateMonitor(accountId, monitor.id, input) : lbApi.createMonitor(accountId, input)),
    onSuccess: async ({ monitor: saved }) => {
      notify.success(monitor ? t('saved') : t('lb_monitorCreated'), monitorLabel(t, saved));
      onSaved?.(saved);
      onClose();
      await refreshAccount(accountId);
    },
  });
  const check = useFormCheck(LbMonitorSchema, values, save.error);
  const advancedProblem = ['expectedBody', 'headers', 'probeZone'].some((field) => check.error(field));

  const number = (label: string, value: string, set: (next: string) => void, field: string, hint?: string) =>
    <Input label={label} type="number" inputMode="numeric" step={1} value={value} description={hint} onChange={(event) => set(event.target.value)} {...check.field(field)} />;

  return <Modal title={monitor ? t('lb_editMonitor') : t('lb_createMonitor')} description={t('lb_monitorHint')} onClose={onClose} busy={save.isPending} size="xl">
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t('lb_monitorTypeLabel')} value={type} onChange={(next) => setType(next as LbMonitorType)}
          options={LB_MONITOR_TYPES.map((value) => ({ value, label: t('lb_monitorType_' + value) }))} />
        <Input label={t('lb_description')} value={description} placeholder={t('lb_monitorDescriptionPlaceholder')} onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
      </div>
      {web && <div className="grid gap-4 sm:grid-cols-[8rem_minmax(0,1fr)_8rem]">
        <Select label={t('lb_method')} value={method} onChange={setMethod} options={['GET', 'HEAD'].map((value) => ({ value, label: value }))} />
        <Input label={t('lb_path')} className="fh-mono" value={path} spellCheck={false} placeholder="/healthz" onChange={(event) => setPath(event.target.value)} {...check.field('path')} />
        <Input label={t('lb_expectedCodes')} className="fh-mono" value={expectedCodes} placeholder="200" description={t('lb_expectedCodesHint')}
          onChange={(event) => setExpectedCodes(event.target.value)} {...check.field('expectedCodes')} />
      </div>}
      {number(t('lb_port'), port, setPort, 'port', web ? t('lb_portDefault', { port: type === 'https' ? 443 : 80 }) : t('lb_portRequired'))}
      <div className="grid gap-4 sm:grid-cols-3">
        {number(t('lb_interval'), interval, setInterval, 'interval', t('lb_intervalHint'))}
        {number(t('lb_timeout'), timeout, setTimeout, 'timeout', t('lb_secondsHint'))}
        {number(t('lb_retries'), retries, setRetries, 'retries', t('lb_retriesHint'))}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {number(t('lb_consecutiveDown'), consecutiveDown, setConsecutiveDown, 'consecutiveDown', t('lb_consecutiveDownHint'))}
        {number(t('lb_consecutiveUp'), consecutiveUp, setConsecutiveUp, 'consecutiveUp', t('lb_consecutiveUpHint'))}
      </div>
      {web && <MoreSettings title={t('lb_moreHttp')} open={advanced || advancedProblem} onOpenChange={setAdvanced}>
        <InputArea label={t('lb_headers')} className="fh-mono text-xs leading-5" rows={3} spellCheck={false} value={headers} placeholder="Host: www.example.com"
          description={t('lb_headersHint')} onChange={(event) => setHeaders(event.target.value)} {...check.field('headers')} />
        <Input label={t('lb_expectedBody')} value={expectedBody} description={t('lb_expectedBodyHint')} onChange={(event) => setExpectedBody(event.target.value)} {...check.field('expectedBody')} />
        <Input label={t('lb_probeZone')} value={probeZone} spellCheck={false} description={t('lb_probeZoneHint')} onChange={(event) => setProbeZone(event.target.value)} {...check.field('probeZone')} />
        <Switch size="sm" label={t('lb_followRedirects')} checked={followRedirects} onCheckedChange={setFollowRedirects} />
        <Switch size="sm" label={t('lb_allowInsecure')} checked={allowInsecure} onCheckedChange={setAllowInsecure} />
      </MoreSettings>}
      {monitor && <MonitorPreview accountId={accountId} monitorId={monitor.id} values={values} valid={check.valid} />}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={monitor ? t('save') : t('lb_createMonitor')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

/** Tries the form's settings against the pools that use the monitor, without saving them. */
function MonitorPreview({ accountId, monitorId, values, valid }: { accountId: string; monitorId: string; values: object; valid: boolean }) {
  const { t } = useTranslation();
  const run = useMutation({
    mutationFn: async (): Promise<LbPreviewResult & { names: Record<string, string> }> => {
      const started = await lbApi.previewMonitor(accountId, monitorId, values);
      if (!Object.keys(started.pools).length) return { done: true, pools: [], names: started.pools };
      // Cloudflare probes for a few seconds before it has a result.
      for (let attempt = 0; attempt < 8; attempt++) {
        const result = await lbApi.previewResult(accountId, started.previewId);
        if (result.done) return { ...result, names: started.pools };
        await sleep(1500);
      }
      return { done: false, pools: [], names: started.pools };
    },
  });
  const data = run.data;
  return <div className="grid gap-2 rounded-lg bg-kumo-tint px-3 py-2.5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="m-0 text-sm text-kumo-subtle">{t('lb_previewHint')}</p>
      <Button size="sm" icon={PlayIcon} loading={run.isPending} disabled={!valid} onClick={() => run.mutate()}>{t('lb_preview')}</Button>
    </div>
    {run.isError && <ErrorNotice error={run.error} />}
    {data && !data.pools.length && <p className="m-0 text-sm">{data.done ? t('lb_previewNoPools') : t('lb_previewPending')}</p>}
    {data?.pools.map((pool) => <div key={pool.id} className="grid gap-1">
      <span className="flex items-center gap-2 text-sm font-medium">{data.names[pool.id] ?? pool.id}<HealthBadge state={pool.healthy ? 'healthy' : 'unhealthy'} /></span>
      <ul className="m-0 grid list-none gap-0.5 p-0 text-xs">
        {pool.origins.map((origin) => <li key={origin.address} className="flex flex-wrap gap-x-2"><code className="font-mono">{origin.address}</code><OriginHealthText health={origin} /></li>)}
      </ul>
    </div>)}
  </div>;
}

// =======================================================================================
// Pool
// =======================================================================================

interface OriginRow {
  key: number;
  name: string;
  address: string;
  weight: string;
  enabled: boolean;
  port: string;
  hostHeader: string;
  flattenCname?: boolean;
  virtualNetworkId?: string;
}

export function PoolDialog({ accountId, pool, monitors, canCreateMonitor, onClose, onSaved }: {
  accountId: string;
  pool?: LbPool;
  monitors: LbMonitor[];
  canCreateMonitor: boolean;
  onClose: () => void;
  onSaved?: (pool: LbPool) => void;
}) {
  const { t } = useTranslation();
  const initial = pool ? poolInput(pool) : undefined;
  const nextKey = useRef(0);
  const row = (origin?: Partial<OriginRow>): OriginRow => ({
    key: nextKey.current++, name: '', address: '', weight: '1', enabled: true, port: '', hostHeader: '', ...origin,
  });
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);
  const [origins, setOrigins] = useState<OriginRow[]>(() => initial?.origins.map((origin) => row({
    ...origin, weight: String(origin.weight ?? 1), port: origin.port ? String(origin.port) : '', enabled: origin.enabled ?? true, hostHeader: origin.hostHeader ?? '',
  })) ?? [row({ name: 'origin-1' }), row({ name: 'origin-2' })]);
  const [monitorId, setMonitorId] = useState(initial?.monitorId ?? (monitors.length === 1 ? monitors[0]!.id : ''));
  const [minimumOrigins, setMinimumOrigins] = useState(String(initial?.minimumOrigins ?? 1));
  const [originSteering, setOriginSteering] = useState<LbOriginSteering>(initial?.originSteering ?? 'random');
  const [checkRegions, setCheckRegions] = useState<LbCheckRegion[]>(initial?.checkRegions ?? []);
  const [notificationEmail, setNotificationEmail] = useState(initial?.notificationEmail ?? '');
  const [notifyPool, setNotifyPool] = useState<LbNotifyLevel>(initial?.notifyPool ?? 'all');
  const [notifyOrigin, setNotifyOrigin] = useState<LbNotifyLevel>(initial?.notifyOrigin ?? 'all');
  const [creatingMonitor, setCreatingMonitor] = useState(false);
  const [moreMonitors, setMoreMonitors] = useState<LbMonitor[]>([]);
  const allMonitors = [...monitors, ...moreMonitors.filter((extra) => !monitors.some((monitor) => monitor.id === extra.id))];

  const values = {
    name, description, enabled, monitorId: monitorId || null, minimumOrigins: numberOrUndefined(minimumOrigins), originSteering,
    checkRegions: checkRegions.length ? checkRegions : null, notificationEmail, notifyPool, notifyOrigin,
    origins: origins.map(({ key: _key, weight, port, ...origin }) => ({ ...origin, weight: numberOrUndefined(weight), port: numberOrUndefined(port) })),
  };
  const advancedSet = initial && (initial.minimumOrigins !== 1 || initial.originSteering !== 'random' || initial.checkRegions);
  const [advanced, setAdvanced] = useState(Boolean(advancedSet));
  const [notifications, setNotifications] = useState(Boolean(initial && (initial.notificationEmail || initial.notifyPool !== 'all' || initial.notifyOrigin !== 'all')));

  const save = useMutation({
    mutationFn: async (input: LbPoolInput) => (pool ? lbApi.updatePool(accountId, pool.id, input) : lbApi.createPool(accountId, input)),
    onSuccess: async ({ pool: saved }) => {
      notify.success(pool ? t('saved') : t('lb_poolCreated', { name: saved.name }), t('lb_originCount', { count: saved.origins.length }));
      onSaved?.(saved);
      onClose();
      await refreshAccount(accountId);
    },
  });
  const check = useFormCheck(LbPoolSchema, values, save.error);
  const setOrigin = (key: number, patch: Partial<OriginRow>) => setOrigins((rows) => rows.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  const dirty = !pool && origins.some((origin) => origin.address.trim());

  return <Modal title={pool ? t('lb_editPool') : t('lb_createPool')} description={t('lb_poolHint')} onClose={onClose} busy={save.isPending} size="xl" dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('lb_poolName')} value={name} autoFocus={!pool} autoComplete="off" spellCheck={false} placeholder="eu-west" description={t('lb_nameHint')}
          onChange={(event) => setName(event.target.value)} {...check.field('name')} />
        <Input label={t('lb_description')} value={description} placeholder={t('lb_poolDescriptionPlaceholder')} onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
      </div>

      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">{t('lb_origins')}</legend>
        <p className="-mt-1 mb-1 text-sm text-kumo-subtle">{t('lb_originsHint')}</p>
        {origins.map((origin, index) => <div key={origin.key} className="grid gap-2 rounded-lg p-3 ring ring-kumo-hairline">
          <div className="grid gap-2 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto] sm:items-start">
            <Input size="sm" label={t('lb_originName')} value={origin.name} spellCheck={false} onChange={(event) => setOrigin(origin.key, { name: event.target.value })} {...check.field(`origins.${index}.name`)} />
            <Input size="sm" label={t('lb_originAddress')} className="fh-mono" value={origin.address} spellCheck={false} placeholder="203.0.113.10"
              autoFocus={!pool && index === 0 && Boolean(name)} onChange={(event) => setOrigin(origin.key, { address: event.target.value })} {...check.field(`origins.${index}.address`)} />
            <Button size="sm" variant="ghost" shape="square" icon={XIcon} className="sm:mt-6" aria-label={t('lb_removeOrigin', { name: origin.name || index + 1 })}
              disabled={origins.length === 1} onClick={() => setOrigins((rows) => rows.filter((item) => item.key !== origin.key))} />
          </div>
          <div className="grid gap-2 sm:grid-cols-[6rem_6rem_minmax(0,1fr)_auto] sm:items-start">
            <Input size="sm" label={t('lb_weight')} type="number" inputMode="decimal" min={0} max={1} step={0.01} value={origin.weight}
              onChange={(event) => setOrigin(origin.key, { weight: event.target.value })} {...check.field(`origins.${index}.weight`)} />
            <Input size="sm" label={t('lb_port')} type="number" inputMode="numeric" min={0} max={65535} step={1} value={origin.port} placeholder={t('lb_portAuto')}
              onChange={(event) => setOrigin(origin.key, { port: event.target.value })} {...check.field(`origins.${index}.port`)} />
            <Input size="sm" label={t('lb_hostHeader')} className="fh-mono" value={origin.hostHeader} spellCheck={false} placeholder={t('lb_hostHeaderPlaceholder')}
              onChange={(event) => setOrigin(origin.key, { hostHeader: event.target.value })} {...check.field(`origins.${index}.hostHeader`)} />
            <Switch size="sm" className="sm:mt-7" label={t('lb_originEnabled')} checked={origin.enabled} onCheckedChange={(on) => setOrigin(origin.key, { enabled: on })} />
          </div>
        </div>)}
        <div><Button size="sm" icon={PlusIcon} onClick={() => setOrigins((rows) => [...rows, row({ name: `origin-${rows.length + 1}` })])}>{t('lb_addOrigin')}</Button></div>
        {check.error('origins') && !check.error('origins.0') && <p className="m-0 text-sm text-kumo-danger">{check.error('origins')}</p>}
      </fieldset>

      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <Select label={t('lb_monitor')} value={monitorId} onChange={setMonitorId} description={monitorId ? t('lb_monitorPicked') : t('lb_monitorNone')}
          options={[{ value: '', label: t('lb_noMonitor') }, ...allMonitors.map((monitor) => ({ value: monitor.id, label: monitorLabel(t, monitor) }))]} />
        {canCreateMonitor && <Button icon={PlusIcon} className="sm:mb-6" onClick={() => setCreatingMonitor(true)}>{t('lb_newMonitor')}</Button>}
      </div>
      <Switch size="sm" label={t('lb_poolEnabled')} checked={enabled} onCheckedChange={setEnabled} />

      <MoreSettings title={t('lb_poolAdvanced')} open={advanced || Boolean(check.error('minimumOrigins') || check.error('checkRegions'))} onOpenChange={setAdvanced}>
        <div className="grid gap-4 sm:grid-cols-2">
          <Input label={t('lb_minimumOrigins')} type="number" inputMode="numeric" min={1} step={1} value={minimumOrigins} description={t('lb_minimumOriginsHint')}
            onChange={(event) => setMinimumOrigins(event.target.value)} {...check.field('minimumOrigins')} />
          <Select label={t('lb_originSteering')} value={originSteering} onChange={(next) => setOriginSteering(next as LbOriginSteering)}
            description={t('lb_originSteeringHint_' + originSteering)} options={LB_ORIGIN_STEERING.map((value) => ({ value, label: t('lb_originSteering_' + value) }))} />
        </div>
        <ChipSet label={t('lb_checkRegions')} hint={checkRegions.length ? t('lb_checkRegionsHint') : t('lb_checkRegionsAll')} options={LB_CHECK_REGIONS} value={checkRegions}
          onChange={setCheckRegions} optionLabel={(region) => t('lb_region_' + region)} />
      </MoreSettings>

      <MoreSettings title={t('lb_notifications')} open={notifications || Boolean(check.error('notificationEmail'))} onOpenChange={setNotifications}
        badge={notifyPool === 'none' && notifyOrigin === 'none' ? <Badge variant="outline">{t('lb_notifyOff')}</Badge> : undefined}>
        <p className="m-0 text-sm text-kumo-subtle">{t('lb_notificationsHint')}</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Select label={t('lb_notifyPool')} value={notifyPool} onChange={(next) => setNotifyPool(next as LbNotifyLevel)}
            options={LB_NOTIFY_LEVELS.map((value) => ({ value, label: t('lb_notify_' + value) }))} />
          <Select label={t('lb_notifyOrigin')} value={notifyOrigin} onChange={(next) => setNotifyOrigin(next as LbNotifyLevel)}
            options={LB_NOTIFY_LEVELS.map((value) => ({ value, label: t('lb_notify_' + value) }))} />
        </div>
        <Input label={t('lb_notificationEmail')} type="email" value={notificationEmail} description={t('lb_notificationEmailHint')}
          onChange={(event) => setNotificationEmail(event.target.value)} {...check.field('notificationEmail')} />
      </MoreSettings>

      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={pool ? t('save') : t('lb_createPool')} onClose={onClose} busy={save.isPending} />
    </form>
    {creatingMonitor && <MonitorDialog accountId={accountId} onClose={() => setCreatingMonitor(false)}
      onSaved={(saved) => { setMoreMonitors((list) => [...list, saved]); setMonitorId(saved.id); }} />}
  </Modal>;
}

// =======================================================================================
// Load balancer
// =======================================================================================

interface RegionRow {
  key: number;
  region: LbRegion | '';
  pools: string[];
}

/** Steering policies that use region pools. */
const usesRegions = (policy: LbSteeringPolicy) => policy === 'geo' || policy === 'default';

export function LoadBalancerDialog({ zoneId, zoneName, accountId, lb, pools, monitors, canCreatePool, onClose, onSaved }: {
  zoneId: string;
  zoneName: string;
  accountId: string;
  lb?: LoadBalancer;
  /** Pools the load balancer can use: the account's, or those the zone's load balancers use when the account is out of reach. */
  pools: LbPool[];
  monitors: LbMonitor[];
  canCreatePool: boolean;
  onClose: () => void;
  onSaved?: (lb: LoadBalancer) => void;
}) {
  const { t } = useTranslation();
  const initial = lb ? lbInput(lb) : undefined;
  const nextKey = useRef(0);
  const [host, setHost] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [proxied, setProxied] = useState(initial?.proxied ?? true);
  const [ttl, setTtl] = useState(initial?.ttl ? String(initial.ttl) : '30');
  const [steeringPolicy, setSteeringPolicy] = useState<LbSteeringPolicy>(initial?.steeringPolicy ?? 'off');
  const [defaultPools, setDefaultPools] = useState<string[]>(initial?.defaultPools ?? []);
  const [fallbackPool, setFallbackPool] = useState(initial?.fallbackPool ?? '');
  const [sessionAffinity, setSessionAffinity] = useState<LbSessionAffinity>(initial?.sessionAffinity ?? 'none');
  const [sessionTtl, setSessionTtl] = useState(initial?.sessionAffinityTtl ? String(initial.sessionAffinityTtl) : '');
  const attributes = lb?.sessionAffinityAttributes;
  const [samesite, setSamesite] = useState<(typeof LB_SAMESITE)[number]>(attributes?.samesite ?? 'Auto');
  const [secure, setSecure] = useState<(typeof LB_SECURE)[number]>(attributes?.secure ?? 'Auto');
  const [zeroDowntime, setZeroDowntime] = useState<(typeof LB_ZERO_DOWNTIME_FAILOVER)[number]>(attributes?.zeroDowntimeFailover ?? 'none');
  const [drainDuration, setDrainDuration] = useState(attributes?.drainDuration ? String(attributes.drainDuration) : '');
  const [affinityHeaders, setAffinityHeaders] = useState((attributes?.headers ?? []).join(', '));
  const [requireAllHeaders, setRequireAllHeaders] = useState(attributes?.requireAllHeaders ?? false);
  const [failoverAcrossPools, setFailoverAcrossPools] = useState(initial?.failoverAcrossPools ?? false);
  const [regionRows, setRegionRows] = useState<RegionRow[]>(() => Object.entries(initial?.regionPools ?? {})
    .map(([region, ids]) => ({ key: nextKey.current++, region: region as LbRegion, pools: ids ?? [] })));
  const [creatingPool, setCreatingPool] = useState(false);
  const [extraPools, setExtraPools] = useState<LbPool[]>([]);
  const [affinityOpen, setAffinityOpen] = useState(sessionAffinity !== 'none');

  const choices = [...pools, ...extraPools.filter((extra) => !pools.some((pool) => pool.id === extra.id))];
  const poolById = new Map(choices.map((pool) => [pool.id, pool]));
  const poolName = (id: string) => poolById.get(id)?.name ?? id.slice(0, 8);
  const zone = zoneName.toLowerCase();
  const typed = host.trim().toLowerCase();
  // A bare label ("app") is a name in this zone.
  const name = typed && !typed.includes('.') ? `${typed}.${zone}` : typed;
  const inZone = !name || name === zone || name.endsWith(`.${zone}`);
  const fallback = fallbackPool || defaultPools[defaultPools.length - 1] || '';

  const values: LoadBalancerInput = {
    name, description, enabled: initial?.enabled ?? true, proxied, ttl: proxied ? null : numberOrNull(ttl), steeringPolicy, defaultPools, fallbackPool: fallback,
    sessionAffinity, sessionAffinityTtl: sessionAffinity === 'none' ? null : numberOrNull(sessionTtl),
    sessionAffinityAttributes: {
      samesite, secure, zeroDowntimeFailover: zeroDowntime, drainDuration: numberOrNull(drainDuration),
      headers: sessionAffinity === 'header' ? splitList(affinityHeaders) : [], requireAllHeaders,
    },
    failoverAcrossPools,
    regionPools: usesRegions(steeringPolicy)
      ? Object.fromEntries(regionRows.filter((item) => item.region && item.pools.length).map((item) => [item.region, item.pools])) as LoadBalancerInput['regionPools']
      : initial?.regionPools ?? {},
  };

  const save = useMutation({
    mutationFn: async (input: LoadBalancerInput) => (lb ? lbApi.updateLb(zoneId, lb.id, input) : lbApi.createLb(zoneId, input)),
    onSuccess: async ({ loadBalancer }) => {
      notify.success(lb ? t('saved') : t('lb_lbCreated', { name: loadBalancer.name }), lb ? loadBalancer.name : t('lb_lbCreatedHint'));
      onSaved?.(loadBalancer);
      onClose();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: lbKeys.zone(zoneId) }),
        queryClient.invalidateQueries({ queryKey: lbKeys.events(zoneId) }),
      ]);
    },
  });
  const check = useFormCheck(LoadBalancerSchema, values, save.error);
  const nameError = inZone ? check.error('name') : t('fv_notInZone');
  const kept = lb ? keptSettings(lb) : [];
  const remaining = choices.filter((pool) => !defaultPools.includes(pool.id));
  const dirty = !lb && (Boolean(host.trim()) || defaultPools.length > 0);

  const addPool = (id: string) => {
    if (!id || defaultPools.includes(id)) return;
    setDefaultPools((list) => [...list, id]);
  };

  return <Modal title={lb ? t('lb_editLb') : t('lb_createLb')} description={t('lb_lbHint', { zone })} onClose={onClose} busy={save.isPending} size="xl" dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={(event) => {
      if (!inZone) { event.preventDefault(); return; }
      check.submit((input) => save.mutate(input))(event);
    }}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={t('lb_hostname')} className="fh-mono" value={host} autoFocus={!lb} autoComplete="off" spellCheck={false} placeholder={`app.${zone}`}
          description={name && name !== typed ? t('lb_hostnameAs', { name }) : t('lb_hostnameHint', { zone })} onChange={(event) => setHost(event.target.value)}
          {...(nameError ? { error: nameError, 'aria-invalid': true as const } : {})} />
        <Input label={t('lb_description')} value={description} placeholder={t('lb_lbDescriptionPlaceholder')} onChange={(event) => setDescription(event.target.value)} {...check.field('description')} />
      </div>

      <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">{t('lb_defaultPools')}</legend>
        <p className="-mt-1 mb-1 text-sm text-kumo-subtle">{t('lb_defaultPoolsHint')}</p>
        {defaultPools.length > 0 && <ol className="m-0 grid list-none gap-1.5 p-0">
          {defaultPools.map((id, index) => {
            const pool = poolById.get(id);
            return <li key={id} className="flex items-center gap-2 rounded-lg px-3 py-2 ring ring-kumo-hairline">
              <span className="w-5 text-xs text-kumo-subtle tabular-nums">{index + 1}</span>
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{poolName(id)}</span>
              {pool && <span className="hidden text-xs text-kumo-subtle sm:inline">{t('lb_originCount', { count: pool.origins.length })}</span>}
              {pool?.health && <HealthBadge state={pool.health.state} />}
              <Button size="xs" variant="ghost" shape="square" icon={ArrowUpIcon} aria-label={t('lb_moveUp', { name: poolName(id) })} disabled={index === 0}
                onClick={() => setDefaultPools((list) => move(list, index, -1))} />
              <Button size="xs" variant="ghost" shape="square" icon={ArrowDownIcon} aria-label={t('lb_moveDown', { name: poolName(id) })} disabled={index === defaultPools.length - 1}
                onClick={() => setDefaultPools((list) => move(list, index, 1))} />
              <Button size="xs" variant="ghost" shape="square" icon={XIcon} aria-label={t('lb_removePool', { name: poolName(id) })}
                onClick={() => setDefaultPools((list) => list.filter((item) => item !== id))} />
            </li>;
          })}
        </ol>}
        {!choices.length
          ? <Banner variant="default" size="sm" title={t('lb_noPoolsYet')} description={canCreatePool ? t('lb_noPoolsYetHint') : t('lb_noPoolsNoAccess')} />
          : null}
        <div className="flex flex-wrap items-end gap-2">
          {remaining.length > 0 && <Select aria-label={t('lb_addPool')} placeholder={t('lb_addPool')} value="" onChange={addPool} className="min-w-56"
            options={remaining.map((pool) => ({ value: pool.id, label: `${pool.name} · ${t('lb_originCount', { count: pool.origins.length })}` }))} />}
          {canCreatePool && <Button icon={PlusIcon} variant={choices.length ? 'secondary' : 'primary'} onClick={() => setCreatingPool(true)}>{t('lb_newPool')}</Button>}
        </div>
        {check.error('defaultPools') && <p className="m-0 text-sm text-kumo-danger">{check.error('defaultPools')}</p>}
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-2">
        <Select label={t('lb_fallbackPool')} value={fallback} onChange={setFallbackPool} description={t('lb_fallbackPoolHint')} error={check.error('fallbackPool')}
          placeholder={t('lb_pickPoolFirst')} disabled={!choices.length} options={choices.map((pool) => ({ value: pool.id, label: pool.name }))} />
        <Select label={t('lb_steering')} value={steeringPolicy} onChange={(next) => setSteeringPolicy(next as LbSteeringPolicy)}
          description={t('lb_steeringHint_' + steeringPolicy)}
          options={LB_STEERING_POLICIES.filter((value) => value !== 'default' || steeringPolicy === 'default').map((value) => ({ value, label: t('lb_steering_' + value) }))} />
      </div>

      {usesRegions(steeringPolicy) && <fieldset className="grid gap-2">
        <legend className="mb-1 text-sm font-medium">{t('lb_regionPools')}</legend>
        <p className="-mt-1 mb-1 text-sm text-kumo-subtle">{t('lb_regionPoolsHint')}</p>
        {regionRows.map((item) => <div key={item.key} className="grid gap-2 rounded-lg p-3 ring ring-kumo-hairline sm:grid-cols-[12rem_minmax(0,1fr)_auto] sm:items-start">
          <Select aria-label={t('lb_region')} value={item.region} placeholder={t('lb_region')}
            onChange={(next) => setRegionRows((rows) => rows.map((other) => (other.key === item.key ? { ...other, region: next as LbRegion } : other)))}
            options={LB_REGIONS.filter((region) => region === item.region || !regionRows.some((other) => other.region === region))
              .map((region) => ({ value: region, label: `${region} · ${t('lb_region_' + region)}` }))} />
          <div className="flex flex-wrap gap-1.5">
            {choices.map((pool) => {
              const at = item.pools.indexOf(pool.id);
              return <button key={pool.id} type="button" aria-pressed={at >= 0}
                onClick={() => setRegionRows((rows) => rows.map((other) => (other.key === item.key
                  ? { ...other, pools: at >= 0 ? other.pools.filter((id) => id !== pool.id) : [...other.pools, pool.id] } : other)))}
                className={'inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border px-2.5 text-xs transition-colors duration-150 ease-out '
                  + (at >= 0 ? 'border-kumo-brand bg-kumo-info-tint text-kumo-default' : 'border-kumo-line bg-kumo-base text-kumo-subtle hover:bg-kumo-tint hover:text-kumo-default')}>
                {at >= 0 && <span className="tabular-nums">{at + 1}.</span>}{pool.name}
              </button>;
            })}
          </div>
          <Button size="sm" variant="ghost" shape="square" icon={XIcon} aria-label={t('lb_removeRegion', { region: item.region || '…' })}
            onClick={() => setRegionRows((rows) => rows.filter((other) => other.key !== item.key))} />
        </div>)}
        <div><Button size="sm" icon={PlusIcon} disabled={!choices.length || regionRows.length >= LB_REGIONS.length}
          onClick={() => setRegionRows((rows) => [...rows, { key: nextKey.current++, region: '', pools: [] }])}>{t('lb_addRegion')}</Button></div>
      </fieldset>}

      <div className="grid gap-3 sm:grid-cols-2 sm:items-start">
        <div className="grid gap-1">
          <Switch size="sm" label={t('lb_proxied')} checked={proxied} onCheckedChange={setProxied} />
          <p className="m-0 text-sm text-kumo-subtle">{proxied ? t('lb_proxiedHint') : t('lb_dnsOnlyHint')}</p>
        </div>
        {!proxied && <Input label={t('lb_ttl')} type="number" inputMode="numeric" min={30} step={1} value={ttl} description={t('lb_ttlHint')}
          onChange={(event) => setTtl(event.target.value)} {...check.field('ttl')} />}
      </div>
      <div className="grid gap-1">
        <Switch size="sm" label={t('lb_failoverAcrossPools')} checked={failoverAcrossPools} onCheckedChange={setFailoverAcrossPools} />
        <p className="m-0 text-sm text-kumo-subtle">{t('lb_failoverAcrossPoolsHint')}</p>
      </div>

      <MoreSettings title={t('lb_sessionAffinity')} open={affinityOpen || Boolean(check.error('sessionAffinityAttributes') || check.error('sessionAffinityTtl'))} onOpenChange={setAffinityOpen}
        badge={sessionAffinity !== 'none' ? <Badge variant="outline">{t('lb_affinity_' + sessionAffinity)}</Badge> : undefined}>
        <ChoiceField label={t('lb_sessionAffinity')} hint={t('lb_affinityHint_' + sessionAffinity)}>
          <Segmented label={t('lb_sessionAffinity')} size="base" fullWidth value={sessionAffinity} onChange={setSessionAffinity}
            options={LB_SESSION_AFFINITIES.map((value) => ({ value, label: t('lb_affinity_' + value) }))} />
        </ChoiceField>
        {sessionAffinity !== 'none' && <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Input label={t('lb_sessionTtl')} type="number" inputMode="numeric" step={1} value={sessionTtl} placeholder="82800" description={t('lb_sessionTtlHint')}
              onChange={(event) => setSessionTtl(event.target.value)} {...check.field('sessionAffinityTtl')} />
            <Select label={t('lb_zeroDowntime')} value={zeroDowntime} onChange={(next) => setZeroDowntime(next as typeof zeroDowntime)} description={t('lb_zeroDowntimeHint_' + zeroDowntime)}
              options={LB_ZERO_DOWNTIME_FAILOVER.map((value) => ({ value, label: t('lb_zeroDowntime_' + value) }))} />
          </div>
          {sessionAffinity === 'header'
            ? <div className="grid gap-3">
              <Input label={t('lb_affinityHeaders')} className="fh-mono" value={affinityHeaders} spellCheck={false} placeholder="x-session-id" description={t('lb_affinityHeadersHint')}
                onChange={(event) => setAffinityHeaders(event.target.value)} {...check.field('sessionAffinityAttributes')} />
              <Switch size="sm" label={t('lb_requireAllHeaders')} checked={requireAllHeaders} onCheckedChange={setRequireAllHeaders} />
            </div>
            : <div className="grid gap-4 sm:grid-cols-2">
              <Select label={t('lb_samesite')} value={samesite} onChange={(next) => setSamesite(next as typeof samesite)} options={LB_SAMESITE.map((value) => ({ value, label: value }))} />
              <Select label={t('lb_secure')} value={secure} onChange={(next) => setSecure(next as typeof secure)} options={LB_SECURE.map((value) => ({ value, label: value }))} />
            </div>}
          <Input label={t('lb_drainDuration')} type="number" inputMode="numeric" min={0} step={1} value={drainDuration} description={t('lb_drainDurationHint')}
            onChange={(event) => setDrainDuration(event.target.value)} />
        </>}
      </MoreSettings>

      {kept.length > 0 && <p className="m-0 rounded-lg bg-kumo-tint px-3 py-2.5 text-sm text-kumo-subtle">
        {t('lb_keptNote', { settings: kept.map((item) => t('lb_kept_' + item)).join(t('lb_listSeparator')) })}
      </p>}
      <ErrorNotice error={save.error} fields={(path) => check.shownAt(path) || path === 'name'} />
      <FormActions submit={lb ? t('save') : t('lb_createLb')} onClose={onClose} busy={save.isPending} />
    </form>
    {creatingPool && <PoolDialog accountId={accountId} monitors={monitors} canCreateMonitor={canCreatePool} onClose={() => setCreatingPool(false)}
      onSaved={(saved) => {
        setExtraPools((list) => [...list, saved]);
        setDefaultPools((list) => (list.includes(saved.id) ? list : [...list, saved.id]));
      }} />}
  </Modal>;
}
