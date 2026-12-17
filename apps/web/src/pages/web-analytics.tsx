import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { ArrowSquareOutIcon, ChartLineUpIcon, PencilSimpleIcon, PlusIcon, TrashIcon } from '@phosphor-icons/react';
import { CreateRumSiteSchema, RumRuleSchema } from '@flarehub/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, getRouteApi } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DataTable } from '../components/data-table';
import { DetailList, EmptyState, ListItem, Panel, RowActions, SkeletonBlock, SplitView } from '../components/layout';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { CopyButton, Segmented, SettingRow } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import { webAnalyticsApi, webAnalyticsKeys, type RumRule, type RumSite, type WebAnalyticsOverview } from '../lib/api-web-analytics';
import { useFormCheck } from '../lib/form-check';
import { notify } from '../lib/toast';
import { deleteWithUndo, notifyWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/web-analytics');
const WRITE = 'tweaks:write' as const;

const refresh = (accountId: string) => queryClient.invalidateQueries({ queryKey: webAnalyticsKeys.overview(accountId) });

/** Writes one cached site (an optimistic change) and returns the previous overview to put back. */
function setSite(accountId: string, siteTag: string, update: (site: RumSite) => RumSite) {
  const key = webAnalyticsKeys.overview(accountId);
  const previous = queryClient.getQueryData<WebAnalyticsOverview>(key);
  if (previous) {
    queryClient.setQueryData<WebAnalyticsOverview>(key, {
      ...previous, sites: previous.sites.map((site) => (site.siteTag === siteTag ? update(site) : site)),
    });
  }
  return previous;
}

const restore = (accountId: string, previous: WebAnalyticsOverview | undefined) => {
  if (previous) queryClient.setQueryData(webAnalyticsKeys.overview(accountId), previous);
};

/** How a site is measured, in a few words: for the list and the detail header. */
function useSiteState() {
  const { t } = useTranslation();
  return (site: RumSite) => (!site.autoInstall ? t('wa_manual') : site.enabled ? t('wa_injected') : t('wa_injectionOff'));
}

// =======================================================================================
// Add a site
// =======================================================================================

type SiteKind = 'zone' | 'host';

function CreateSiteDialog({ accountId, overview, onClose, onCreated }: {
  accountId: string;
  overview: WebAnalyticsOverview;
  onClose: () => void;
  onCreated: (site: RumSite) => void;
}) {
  const { t } = useTranslation();
  const free = overview.zones.filter((zone) => !zone.siteTag).sort((a, b) => a.name.localeCompare(b.name));
  const [kind, setKind] = useState<SiteKind>(free.length ? 'zone' : 'host');
  const [zoneTag, setZoneTag] = useState(free.length === 1 ? free[0]!.tag : '');
  const [host, setHost] = useState('');
  const values = kind === 'zone' ? { kind, zoneTag } : { kind, host };

  const save = useMutation({
    mutationFn: async (input: typeof values) => (await webAnalyticsApi.createSite(accountId, input)).site,
    onSuccess: async (site) => {
      notify.success(t('wa_created'), site.name);
      onCreated(site);
      await refresh(accountId);
    },
  });
  const check = useFormCheck(CreateRumSiteSchema, values, save.error);
  const dirty = kind === 'zone' ? Boolean(zoneTag) && free.length !== 1 : Boolean(host.trim());

  return <Modal title={t('wa_create')} onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Segmented label={t('wa_kind')} size="base" fullWidth value={kind} onChange={(next) => { setKind(next); save.reset(); }}
        options={[{ value: 'zone', label: t('wa_kind_zone') }, { value: 'host', label: t('wa_kind_host') }]} />
      {kind === 'zone'
        ? free.length
          ? <Select label={t('wa_zone')} value={zoneTag} onChange={setZoneTag} placeholder={t('choose')} description={t('wa_zoneHint')}
            options={free.map((zone) => ({ value: zone.tag, label: zone.name }))} {...check.field('zoneTag')} />
          : <p className="rounded-lg border border-kumo-hairline px-3 py-2.5 text-sm text-kumo-subtle">
            {overview.zones.length ? t('wa_allZonesMeasured') : t('wa_noZones')}
          </p>
        : <Input label={t('wa_host')} value={host} placeholder="www.example.org" autoFocus spellCheck={false} autoComplete="off"
          description={t('wa_hostHint')} onChange={(event) => setHost(event.target.value)} {...check.field('host')} />}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      {kind === 'zone' && !free.length
        ? <div className="flex justify-end"><Button onClick={onClose}>{t('close')}</Button></div>
        : <FormActions submit={t('wa_create')} onClose={onClose} busy={save.isPending} />}
    </form>
  </Modal>;
}

// =======================================================================================
// Rules
// =======================================================================================

const splitPaths = (text: string) => text.split(/[\n,]/).map((path) => path.trim()).filter(Boolean);

function RuleDialog({ accountId, site, rule, onClose }: { accountId: string; site: RumSite; rule?: RumRule; onClose: () => void }) {
  const { t } = useTranslation();
  const [host, setHost] = useState(rule?.host ?? site.name);
  const [paths, setPaths] = useState((rule?.paths ?? ['*']).join('\n'));
  const [inclusive, setInclusive] = useState(rule?.inclusive ?? true);
  const values = { host, paths: splitPaths(paths), inclusive, isPaused: rule?.isPaused ?? false };

  const save = useMutation({
    mutationFn: async (input: typeof values) => (rule
      ? await webAnalyticsApi.updateRule(accountId, site.siteTag, rule.id, input)
      : await webAnalyticsApi.createRule(accountId, site.siteTag, input)).rule,
    onSuccess: async () => {
      notify.success(rule ? t('saved') : t('wa_ruleCreated'), site.name);
      onClose();
      await refresh(accountId);
    },
  });
  const check = useFormCheck(RumRuleSchema, values, save.error);
  const dirty = rule
    ? host !== rule.host || paths !== rule.paths.join('\n') || inclusive !== rule.inclusive
    : host !== site.name || paths !== '*' || !inclusive;

  return <Modal title={rule ? t('wa_editRule') : t('wa_addRule')} onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={check.submit((input) => save.mutate(input))}>
      <Segmented label={t('wa_ruleAction')} size="base" fullWidth value={inclusive ? 'include' : 'exclude'}
        onChange={(next) => setInclusive(next === 'include')}
        options={[{ value: 'include', label: t('wa_include') }, { value: 'exclude', label: t('wa_exclude') }]} />
      <Input label={t('wa_host')} value={host} spellCheck={false} autoComplete="off" description={t('wa_ruleHostHint')}
        onChange={(event) => setHost(event.target.value)} {...check.field('host')} />
      <InputArea label={t('wa_paths')} className="fh-mono text-xs leading-5" rows={4} spellCheck={false} value={paths}
        description={t('wa_pathsHint')} onChange={(event) => setPaths(event.target.value)} {...check.field('paths')} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={rule ? t('save') : t('wa_addRule')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function RulesPanel({ accountId, site, canWrite }: { accountId: string; site: RumSite; canWrite: boolean }) {
  const { t } = useTranslation();
  const [dialog, setDialog] = useState<{ rule?: RumRule } | null>(null);
  /** A rule in messages: its host and first path, `…` when it has more. */
  const describe = (rule: RumRule) => `${rule.host}${rule.paths[0] && rule.paths[0] !== '*' ? rule.paths[0] : ''}${rule.paths.length > 1 ? ' …' : ''}`;

  const pause = useMutation({
    mutationFn: ({ rule, isPaused }: { rule: RumRule; isPaused: boolean }) =>
      webAnalyticsApi.updateRule(accountId, site.siteTag, rule.id, { host: rule.host, paths: rule.paths, inclusive: rule.inclusive, isPaused }),
    onMutate: ({ rule, isPaused }) => ({
      previous: setSite(accountId, site.siteTag, (current) => ({
        ...current, rules: current.rules.map((r) => (r.id === rule.id ? { ...r, isPaused } : r)),
      })),
    }),
    onSuccess: (_, { rule, isPaused }) => notifyWithUndo(t(isPaused ? 'wa_rulePaused' : 'wa_ruleResumed', { name: describe(rule) }),
      () => pause.mutate({ rule: { ...rule, isPaused }, isPaused: !isPaused })),
    onError: (error, _, context) => {
      restore(accountId, context?.previous);
      notify.error(t('wa_saveFailed'), error instanceof Error ? error.message : undefined);
    },
    onSettled: () => refresh(accountId),
  });

  const remove = (rule: RumRule) => deleteWithUndo<WebAnalyticsOverview>({
    queryKey: webAnalyticsKeys.overview(accountId),
    hide: (data) => ({
      ...data, sites: data.sites.map((s) => (s.siteTag === site.siteTag ? { ...s, rules: s.rules.filter((r) => r.id !== rule.id) } : s)),
    }),
    message: t('ux_deleted', { name: describe(rule) }),
    commit: () => webAnalyticsApi.removeRule(accountId, site.siteTag, rule.id),
  });

  const add = canWrite && <Button size="sm" icon={PlusIcon} onClick={() => setDialog({})}>{t('wa_addRule')}</Button>;
  const columns = [
    { header: t('wa_ruleAction'), width: '6.5rem' },
    { header: t('wa_host'), width: '32%' },
    { header: t('wa_paths') },
    { header: t('wa_ruleOn'), width: '6rem' },
    { header: <span className="sr-only">{t('actions')}</span>, width: '3.5rem' },
  ];

  return <Panel title={t('wa_rules')} description={t('wa_rulesHint')} actions={site.rules.length > 0 && add}>
    {!site.rules.length
      ? <EmptyState compact icon={ChartLineUpIcon} title={t('wa_noRules')} description={t('wa_noRulesHint')} action={add} />
      : <DataTable label={t('wa_rules')} columns={columns}>
        {site.rules.map((rule) => <Table.Row key={rule.id} data-disabled={rule.isPaused || undefined}>
          <Table.Cell><Badge variant={rule.inclusive ? 'success' : 'neutral'}>{rule.inclusive ? t('wa_include') : t('wa_exclude')}</Badge></Table.Cell>
          <Table.Cell><span className="block truncate font-mono text-sm" title={rule.host}>{rule.host}</span></Table.Cell>
          <Table.Cell>
            <span className="flex flex-wrap gap-1">
              {rule.paths.map((path) => <code key={path} className="rounded bg-kumo-tint px-1.5 py-0.5 font-mono text-xs">{path === '*' ? t('wa_allPaths') : path}</code>)}
            </span>
          </Table.Cell>
          <Table.Cell>
            <Switch size="sm" aria-label={t('wa_toggleRule', { name: describe(rule) })} checked={!rule.isPaused}
              disabled={!canWrite || (pause.isPending && pause.variables?.rule.id === rule.id)}
              onCheckedChange={(on) => pause.mutate({ rule, isPaused: !on })} />
          </Table.Cell>
          <Table.Cell className="text-right">
            <RowActions actions={[
              canWrite && { label: t('edit'), icon: PencilSimpleIcon, onSelect: () => setDialog({ rule }) },
              canWrite && { label: t('delete'), icon: TrashIcon, danger: true, separated: true, onSelect: () => remove(rule) },
            ]} />
          </Table.Cell>
        </Table.Row>)}
      </DataTable>}
    {dialog && <RuleDialog accountId={accountId} site={site} rule={dialog.rule} onClose={() => setDialog(null)} />}
  </Panel>;
}

// =======================================================================================
// One site
// =======================================================================================

type SiteChange = Partial<Pick<RumSite, 'enabled' | 'lite' | 'autoInstall'>>;

function SiteDetail({ accountId, site, canWrite, onDelete }: { accountId: string; site: RumSite; canWrite: boolean; onDelete: () => void }) {
  const { t } = useTranslation();
  const state = useSiteState();
  const [showSnippet, setShowSnippet] = useState(false);

  const change = useMutation({
    mutationFn: (patch: SiteChange) => webAnalyticsApi.updateSite(accountId, site.siteTag, patch),
    onMutate: (patch) => ({ previous: setSite(accountId, site.siteTag, (current) => ({ ...current, ...patch })), before: site }),
    onSuccess: (_, patch, context) => {
      const key = 'enabled' in patch ? (patch.enabled ? 'wa_injectionOnToast' : 'wa_injectionOffToast')
        : 'lite' in patch ? (patch.lite ? 'wa_liteOnToast' : 'wa_liteOffToast')
          : patch.autoInstall ? 'wa_autoToast' : 'wa_manualToast';
      const undo = Object.fromEntries(Object.keys(patch).map((name) => [name, context.before[name as keyof SiteChange]])) as SiteChange;
      notifyWithUndo(t(key, { name: site.name }), () => change.mutate(undo));
    },
    onError: (error, _, context) => {
      restore(accountId, context?.previous);
      notify.error(t('wa_saveFailed'), error instanceof Error ? error.message : undefined);
    },
    onSettled: () => refresh(accountId),
  });

  const busy = change.isPending;
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{site.name}</span>
      <Badge variant={!site.autoInstall ? 'outline' : site.enabled ? 'success' : 'neutral'}>{state(site)}</Badge></span>}
      description={site.autoInstall ? t('wa_autoHint') : site.zoneTag ? t('wa_manualZoneHint') : t('wa_manualHint')}
      actions={<>
        {site.zoneTag && <Link to="/zones/$zoneId" params={{ zoneId: site.zoneTag }} search={{ tab: 'analytics' }}
          className="inline-flex items-center gap-1 text-sm text-kumo-link hover:underline">
          {t('wa_openZone')}<ArrowSquareOutIcon size={14} aria-hidden />
        </Link>}
        {canWrite && <RowActions actions={[{ label: t('wa_delete'), icon: TrashIcon, danger: true, onSelect: onDelete }]} />}
      </>}>
      {site.zoneTag && <SettingRow label={t('wa_install')} description={site.autoInstall ? t('wa_installAutoHint') : t('wa_installManualHint')}>
        <Segmented label={t('wa_install')} value={site.autoInstall ? 'auto' : 'manual'} disabled={!canWrite || busy}
          onChange={(next) => change.mutate({ autoInstall: next === 'auto' })}
          options={[{ value: 'auto', label: t('wa_install_auto') }, { value: 'manual', label: t('wa_install_manual') }]} />
      </SettingRow>}
      {site.autoInstall && <>
        <SettingRow label={t('wa_injection')} description={t('wa_injectionHint')}>
          <Switch aria-label={t('wa_injection')} checked={site.enabled} disabled={!canWrite || busy}
            onCheckedChange={(enabled) => change.mutate({ enabled })} />
        </SettingRow>
        <SettingRow label={t('wa_lite')} description={t('wa_liteHint')}>
          <Switch aria-label={t('wa_lite')} checked={site.lite} disabled={!canWrite || busy || !site.enabled}
            onCheckedChange={(lite) => change.mutate({ lite })} />
        </SettingRow>
      </>}
      <div className="border-t border-kumo-hairline px-4 py-3">
        <DetailList items={[
          [t('wa_siteTag'), <span className="font-mono text-xs">{site.siteTag}</span>],
          [t('wa_createdAt'), site.created ? <IsoDate value={site.created} /> : '—'],
        ]} />
      </div>
    </Panel>

    <Panel title={t('wa_snippet')} description={site.autoInstall ? t('wa_snippetAutoHint') : t('wa_snippetHint')}
      actions={(showSnippet || !site.autoInstall) && site.snippet ? <CopyButton text={site.snippet} label={t('wa_copySnippet')} />
        : site.autoInstall && <Button size="sm" onClick={() => setShowSnippet(true)}>{t('wa_showSnippet')}</Button>}>
      {(showSnippet || !site.autoInstall) && <div className="px-4 pb-4">
        {site.snippet
          ? <pre className="overflow-x-auto rounded-lg bg-kumo-tint p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-all">{site.snippet}</pre>
          : <p className="text-sm text-kumo-subtle">{t('wa_noSnippet')}</p>}
      </div>}
    </Panel>

    {site.autoInstall && site.rulesetId && <RulesPanel accountId={accountId} site={site} canWrite={canWrite} />}
  </>;
}

// =======================================================================================
// Page
// =======================================================================================

function WebAnalyticsConsole({ accountId, creating, onCreating }: { accountId: string; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const state = useSiteState();
  const overview = useQuery({ queryKey: webAnalyticsKeys.overview(accountId), queryFn: ({ signal }) => webAnalyticsApi.overview(accountId, signal) });
  const sites = useMemo(() => [...(overview.data?.sites ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [overview.data]);
  const selected = sites.find((site) => site.siteTag === search.item) ?? sites[0];
  const select = (siteTag: string | undefined) => void navigate({ search: (prev) => ({ account: prev.account, item: siteTag }) });

  const remove = (site: RumSite) => {
    const next = sites.find((candidate) => candidate.siteTag !== site.siteTag);
    select(next?.siteTag);
    deleteWithUndo<WebAnalyticsOverview>({
      queryKey: webAnalyticsKeys.overview(accountId),
      hide: (data) => ({
        sites: data.sites.filter((s) => s.siteTag !== site.siteTag),
        zones: data.zones.map((zone) => (zone.siteTag === site.siteTag ? { ...zone, siteTag: null } : zone)),
      }),
      message: t('ux_deleted', { name: site.name }),
      commit: () => webAnalyticsApi.removeSite(accountId, site.siteTag),
    });
  };

  if (overview.isPending) {
    return <SplitView list={<SkeletonBlock className="h-72 rounded-xl" />}><SkeletonBlock className="h-56 rounded-xl" /><SkeletonBlock className="h-40 rounded-xl" /></SplitView>;
  }
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;

  const createButton = canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('wa_create')}</Button>;
  return <>
    {!sites.length
      ? <div className="panel"><EmptyState primary icon={ChartLineUpIcon} title={t('wa_none')} description={t('wa_noneHint')} action={createButton} /></div>
      : <SplitView list={<div className="panel overflow-clip">
        <div className="fh-list max-h-[calc(100dvh-14rem)] overflow-y-auto">
          {sites.map((site) => <ListItem key={site.siteTag} selected={site.siteTag === selected?.siteTag} onSelect={() => select(site.siteTag)}
            title={site.name}
            meta={<span className="truncate">{state(site)}{site.autoInstall && site.rules.length > 0 && ' · ' + t('wa_ruleCount', { count: site.rules.length })}</span>}
            trailing={site.lite && site.autoInstall && site.enabled ? <Badge variant="outline">{t('wa_liteBadge')}</Badge> : undefined} />)}
        </div>
        <div className="border-t border-kumo-hairline px-3 py-2 text-xs text-kumo-subtle tabular-nums">{t('wa_siteCount', { count: sites.length })}</div>
      </div>}>
        {selected && <SiteDetail key={selected.siteTag} accountId={accountId} site={selected} canWrite={canWrite} onDelete={() => remove(selected)} />}
      </SplitView>}
    {creating && canWrite && <CreateSiteDialog accountId={accountId} overview={overview.data} onClose={() => onCreating(false)}
      onCreated={(site) => { onCreating(false); select(site.siteTag); }} />}
  </>;
}

export function WebAnalyticsPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const [creating, setCreating] = useState(false);
  return <AccountPage title={t('nav_webAnalytics')} description={t('wa_pageDescription')} account={search.account} needs={[WRITE]}
    actions={(_, canWrite) => canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => setCreating(true)}>{t('wa_create')}</Button>}>
    {(accountId) => <WebAnalyticsConsole accountId={accountId} creating={creating} onCreating={setCreating} />}
  </AccountPage>;
}
