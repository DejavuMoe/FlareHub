import { Banner } from '@cloudflare/kumo/components/banner';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import { Button } from '@cloudflare/kumo/components/button';
import { ArrowSquareOutIcon, ArrowsDownUpIcon, CopyIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { Suspense, lazy, useEffect, type ComponentType, type LazyExoticComponent } from 'react';
import { useTranslation } from 'react-i18next';
import type { Capability } from '@flarehub/shared';
import { PermissionScope, ReadOnlyHint } from '../components/access';
import { PageHeader, SkeletonBlock } from '../components/layout';
import { ErrorNotice, StatusBadge } from '../components/ui';
import { CopyButton, PlanBadge } from '../components/workbench-ui';
import { PendingZoneBanner, dashboardUrl, useZoneActions } from '../components/zone-actions';
import { findZoneByCfId, zonesQuery } from '../lib/api';
import { can } from '../lib/permissions';
import { trackRecentZone, useCommands } from '../lib/commands';
import { notify } from '../lib/toast';
import { usePrincipal } from './auth';
import { WORKBENCH_TABS, WORKBENCH_TAB_ICONS, zoneTransitionName, type WorkbenchTab } from '../lib/navigation';
import { preloadTab, tabLoaders } from './workbench/tabs';

const route = getRouteApi('/_app/zones/$zoneId');

/**
 * Permissions each tab changes things with; the header marks the tab read-only (or partly) when the user lacks
 * them on this zone. Panels that need something else say so themselves (`ReadOnlyNote`).
 */
const TAB_WRITES: Record<WorkbenchTab, readonly Capability[]> = {
  dns: ['dns:write'],
  ssl: ['ssl:write', 'cache:purge'],
  settings: ['tweaks:write', 'ssl:write'],
  rulesets: ['rulesets:write'],
  security: ['rulesets:write', 'tweaks:write'],
  traffic: ['dns:write', 'zone:manage'],
  tweaks: ['tweaks:write', 'cache:purge'],
  analytics: ['tweaks:write'],
  // Rollback needs what changes the snapshot's resource; rows the user cannot roll back offer no rollback.
  snapshots: ['dns:write', 'ssl:write', 'cache:purge', 'rulesets:write', 'tweaks:write'],
  terraform: [],
};

const panels = Object.fromEntries(WORKBENCH_TABS.map((tab) => [tab, lazy(tabLoaders[tab])])) as
  Record<WorkbenchTab, LazyExoticComponent<ComponentType<{ zoneId: string }>>>;

export function ZoneWorkbenchPage() {
  const { t } = useTranslation();
  const user = usePrincipal();
  const { zoneId } = route.useParams();
  const { tab = 'dns' } = route.useSearch();
  const navigate = useNavigate();
  const zones = useQuery(zonesQuery);
  const zone = findZoneByCfId(zones.data?.zones, zoneId);
  const scope = { accountId: zone?.cfAccountId, zoneId };
  const canManage = can(user, 'zone:manage', scope);
  const { menu, dialogs, changePlan } = useZoneActions({ onDeleted: () => void navigate({ to: '/', search: {} }) });
  const Panel = panels[tab];
  const zoneName = zone?.name;

  // Feeds "recently opened" on the zones page and in the command palette.
  useEffect(() => {
    if (zoneName) trackRecentZone(zoneId, zoneName);
  }, [zoneId, zoneName]);

  useCommands([
    ...WORKBENCH_TABS.filter((item) => item !== tab).map((item) => ({
      id: 'zone.tab.' + item, title: t('ux_openTab', { tab: t('tab_' + item) }), icon: WORKBENCH_TAB_ICONS[item],
      shortcut: WORKBENCH_TABS.indexOf(item) < 9 ? String(WORKBENCH_TABS.indexOf(item) + 1) : undefined, keywords: item,
      run: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: item }, replace: true }),
    })),
    { id: 'zone.security.events', title: t('fw_openEvents'), icon: WORKBENCH_TAB_ICONS.security, keywords: 'security events waf firewall blocked 安全事件 拦截 日志',
      run: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'security', view: 'events' }, replace: true }) },
    { id: 'zone.security.leaked', title: t('lc_open'), icon: WORKBENCH_TAB_ICONS.security,
      keywords: 'leaked credentials password breach login detection 凭据 泄露 密码 撞库 登录',
      // The panel scrolls itself into view once the tab has loaded; the router must not scroll back to the top.
      run: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'security', item: 'credentials' }, replace: true, resetScroll: false }) },
    { id: 'zone.security.client', title: t('cs_open'), icon: WORKBENCH_TAB_ICONS.security,
      keywords: 'page shield client side security scripts magecart skimming cookies csp 客户端 脚本 篡改 Cookie 内容安全策略',
      run: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'security', view: 'client' }, replace: true }) },
    { id: 'zone.security.api', title: t('as_open'), icon: WORKBENCH_TAB_ICONS.security,
      keywords: 'api shield endpoints schema validation discovery openapi API 端点 接口 校验 发现',
      run: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'security', view: 'api' }, replace: true }) },
    { id: 'zone.security.tools', title: t('fw_openTools'), icon: WORKBENCH_TAB_ICONS.security, keywords: 'ip access rules block allow asn country firewall IP 访问规则 封禁 放行 白名单',
      run: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'security', view: 'tools' }, replace: true }) },
    { id: 'zone.security.ua', title: t('ua_open'), icon: WORKBENCH_TAB_ICONS.security, keywords: 'user agent blocking ua bot crawler User-Agent 封禁 爬虫',
      run: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'security', view: 'tools', tool: 'ua' }, replace: true }) },
    { id: 'zone.security.lockdown', title: t('zl_open'), icon: WORKBENCH_TAB_ICONS.security, keywords: 'zone lockdown allowlist admin staging 区域锁定 锁定 后台',
      run: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'security', view: 'tools', tool: 'lockdown' }, replace: true }) },
    { id: 'zone.security.securitytxt', title: t('stx_open'), icon: WORKBENCH_TAB_ICONS.security, keywords: 'security.txt vulnerability disclosure contact researcher rfc 9116 漏洞 披露',
      run: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'security', view: 'tools', tool: 'securitytxt' }, replace: true }) },
    { id: 'zone.security.hold', title: t('hold_open'), icon: WORKBENCH_TAB_ICONS.security, keywords: 'zone hold enterprise protect hostname subdomain 区域保留 保护 子域名',
      run: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'security', view: 'tools', tool: 'hold' }, replace: true }) },
    { id: 'zone.copyId', title: t('ux_copyZoneId'), icon: CopyIcon, keywords: 'copy id zone 复制',
      run: () => void navigator.clipboard.writeText(zoneId).then(() => notify.success(t('ux_copied', { name: zoneId }))) },
    zone && canManage && { id: 'zone.plan', title: t('bill_changePlan'), icon: ArrowsDownUpIcon, keywords: 'plan upgrade downgrade subscription pro business 套餐 升级 降级 订阅',
      run: () => changePlan(zone) },
    zone && { id: 'zone.dashboard', title: t('openInCloudflare'), icon: ArrowSquareOutIcon, keywords: 'dashboard cloudflare 官方',
      run: () => window.open(dashboardUrl(zone), '_blank', 'noopener,noreferrer') },
  ]);

  return <PermissionScope {...scope}>
    <PageHeader
      back={{ label: t('backToZones'), to: '/', search: {} }}
      title={<span className="inline-block" style={{ viewTransitionName: zoneTransitionName(zoneId) }}>{zone?.name ?? zoneId}</span>}
      meta={zone && <>
        {canManage
          ? <button type="button" className="cursor-pointer rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-kumo-brand"
            title={t('bill_changePlan')} aria-label={t('bill_changePlanOf', { plan: zone.planName })} onClick={() => changePlan(zone)}>
            <PlanBadge id={zone.planId} name={zone.planName} />
          </button>
          : <PlanBadge id={zone.planId} name={zone.planName} />}
        <StatusBadge kind="zone" value={zone.paused ? 'paused' : zone.status} />
        <ReadOnlyHint needs={TAB_WRITES[tab]} />
      </>}
      description={<span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
        {zone && <span>{zone.accountName ?? zone.cfAccountId}</span>}
        {zone && <span aria-hidden className="text-kumo-inactive">·</span>}
        <code className="font-mono text-xs">{zoneId}</code>
        <CopyButton text={zoneId} size="xs" />
      </span>}
      actions={zone && <>
        <Button icon={ArrowSquareOutIcon} onClick={() => window.open(dashboardUrl(zone), '_blank', 'noopener,noreferrer')}>
          {t('openInCloudflare')}
        </Button>
        {menu(zone, 'base')}
      </>}
    />
    {zones.isError && <ErrorNotice error={zones.error} retry={() => void zones.refetch()} />}
    {zones.isSuccess && !zone && <Banner variant="alert" size="sm" description={t('zoneNotCached')} />}
    {zone && <PendingZoneBanner zone={zone} canManage={canManage} />}
    <Tabs
      variant="underline"
      value={tab}
      onValueChange={(value) => {
        const next = WORKBENCH_TABS.find((item) => item === value);
        if (next) void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: next }, replace: true });
      }}
      tabs={WORKBENCH_TABS.map((value) => ({
        value, label: <span onPointerEnter={() => preloadTab(value)}>{t('tab_' + value)}</span>,
      }))}
    />
    <div role="tabpanel" aria-label={t('tab_' + tab)} className="grid min-h-[60dvh] content-start gap-4">
      <Suspense fallback={<SkeletonBlock className="h-96" />}>
        <Panel key={zoneId} zoneId={zoneId} />
      </Suspense>
    </div>
    {dialogs}
  </PermissionScope>;
}
