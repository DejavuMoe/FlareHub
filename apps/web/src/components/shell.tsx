import { Button } from '@cloudflare/kumo/components/button';
import { CommandPalette } from '@cloudflare/kumo/components/command-palette';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import {
  ArrowsInLineVerticalIcon, ArrowsOutLineVerticalIcon, BellIcon, BuildingsIcon, CaretDownIcon, CheckIcon, CloudIcon, FingerprintIcon,
  ListIcon, MagnifyingGlassIcon, MoonIcon, SealCheckIcon, SignOutIcon, SunIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  api, approvalsQuery, blueprintsApi, clearSession, findZoneByCfId, hasCapability, inboxQuery, openapiApi, zonesQuery,
  type AssetMatch, type Principal,
} from '../lib/api';
import {
  NAV_ICONS, WORKBENCH_TABS, WORKBENCH_TAB_ICONS, integrationPages, platformPages, workspacePages, type WorkbenchTab,
} from '../lib/navigation';
import { themes, useDensity, useTheme } from '../lib/preferences';
import { LanguageButton } from '../pages/auth';
import { BrandWordmark, PoweredByFooter } from './brand-logo';
import { ErrorNotice } from './ui';

type PaletteItem = {
  id: string;
  title: string;
  description: string;
  icon: ReactNode;
  href: string;
  go: () => void;
};

const TAB_ICONS = Object.fromEntries(WORKBENCH_TABS.map((tab) => {
  const Icon = WORKBENCH_TAB_ICONS[tab];
  return [tab, <Icon size={16} weight="regular" aria-hidden />];
})) as Record<WorkbenchTab, ReactNode>;

/** Palette icon for a navigation destination: same glyph as the sidebar. */
function navIcon(key: keyof typeof NAV_ICONS) {
  const Icon = NAV_ICONS[key];
  return <Icon weight="regular" />;
}

function SearchPalette({ open, onClose, user }: { open: boolean; onClose: () => void; user: Principal }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const current = input.trim();
  const canOpenapi = hasCapability(user, 'openapi:read');

  useEffect(() => {
    if (!open || !current) return;
    const timer = window.setTimeout(() => setQuery(current), 180);
    return () => window.clearTimeout(timer);
  }, [current, open]);

  const enabled = open && query.length > 0 && query === current;
  const results = useQuery({
    queryKey: ['assets', 'search', query],
    queryFn: ({ signal }) => api<{ results: AssetMatch[] }>(
      '/assets/search?' + new URLSearchParams({ q: query }), { signal },
    ),
    enabled,
  });
  const operations = useQuery({
    queryKey: ['openapi', 'palette', query],
    queryFn: ({ signal }) => openapiApi.search({ q: query, limit: 6 }, signal),
    enabled: enabled && canOpenapi && query.length >= 2,
    retry: false,
  });
  const blueprints = useQuery({
    queryKey: ['blueprints', 'list'],
    queryFn: ({ signal }) => blueprintsApi.list(signal),
    enabled: open,
    staleTime: 60_000,
    retry: false,
  });
  const ready = !!current && query === current;

  const commands: PaletteItem[] = [
    { id: 'cmd:zones', title: t('zones'), description: t('cmdZones'), icon: navIcon('zones'), href: '/', go: () => void navigate({ to: '/', search: {} }) },
    { id: 'cmd:reverse', title: t('reverseSearch'), description: t('cmdReverse'), icon: navIcon('reverseSearch'), href: '/dns/reverse-search',
      go: () => void navigate({ to: '/dns/reverse-search', search: current ? { q: current } : {} }) },
    { id: 'cmd:blueprints', title: t('blueprints'), description: t('cmdBlueprints'), icon: navIcon('blueprints'), href: '/blueprints', go: () => void navigate({ to: '/blueprints', search: {} }) },
    { id: 'cmd:dev', title: t('devPlatform'), description: t('cmdDevPlatform'), icon: navIcon('devPlatform'), href: '/dev', go: () => void navigate({ to: '/dev', search: {} }) },
    { id: 'cmd:network', title: t('networkTunnels'), description: t('cmdNetwork'), icon: navIcon('networkTunnels'), href: '/network', go: () => void navigate({ to: '/network', search: {} }) },
    { id: 'cmd:drift', title: t('driftDetection'), description: t('cmdDrift'), icon: navIcon('driftDetection'), href: '/drift', go: () => void navigate({ to: '/drift' }) },
    ...(canOpenapi ? [{ id: 'cmd:openapi', title: t('openapi'), description: t('cmdOpenapi'), icon: navIcon('openapi'), href: '/openapi',
      go: () => void navigate({ to: '/openapi', search: current ? { q: current } : {} }) }] : []),
    { id: 'cmd:approvals', title: t('approvalQueue'), description: t('cmdApprovals'), icon: <SealCheckIcon weight="regular" />, href: '/integrations/mcp?tab=approvals',
      go: () => void navigate({ to: '/integrations/mcp', search: { tab: 'approvals' } }) },
    { id: 'cmd:mcp', title: t('mcpTokens'), description: t('cmdMcp'), icon: navIcon('mcp'), href: '/integrations/mcp', go: () => void navigate({ to: '/integrations/mcp', search: {} }) },
    { id: 'cmd:notifications', title: t('notifications'), description: t('cmdNotifications'), icon: navIcon('notifications'), href: '/notifications', go: () => void navigate({ to: '/notifications' }) },
    { id: 'cmd:audit', title: t('audit'), description: t('cmdAudit'), icon: navIcon('audit'), href: '/audit', go: () => void navigate({ to: '/audit' }) },
  ];
  const needle = current.toLowerCase();
  const matchingCommands = current
    ? commands.filter((command) => (command.title + ' ' + command.description).toLowerCase().includes(needle))
    : commands;

  const assetItems: PaletteItem[] = (ready ? results.data?.results ?? [] : []).flatMap((item, index): PaletteItem[] => {
    if (item.cfZoneId) {
      const zoneId = item.cfZoneId;
      const base: PaletteItem = {
        id: item.type + ':' + item.id, title: item.title, description: item.subtitle,
        icon: item.type === 'zone' ? navIcon('zones') : <CloudIcon weight="regular" />,
        href: `/zones/${encodeURIComponent(zoneId)}?tab=dns`,
        go: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab: 'dns' } }),
      };
      if (item.type !== 'zone' || index > 1) return [base];
      return [base, ...WORKBENCH_TABS.filter((tab) => tab !== 'dns').map((tab): PaletteItem => ({
        id: `zone-tab:${zoneId}:${tab}`, title: `${item.title} › ${t('tab_' + tab)}`, description: t('cmdZoneTab'),
        icon: TAB_ICONS[tab], href: `/zones/${encodeURIComponent(zoneId)}?tab=${tab}`,
        go: () => void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: { tab } }),
      }))];
    }
    const account = item.cfAccountId ?? '';
    return [{
      id: item.type + ':' + item.id, title: item.title, description: item.subtitle, icon: <BuildingsIcon weight="regular" />,
      href: '/?' + new URLSearchParams({ account }), go: () => void navigate({ to: '/', search: { account } }),
    }];
  });
  const operationItems: PaletteItem[] = (ready ? operations.data?.results ?? [] : []).map((op) => ({
    id: 'op:' + op.operationId, title: `${op.method} ${op.path}`, description: op.summary || op.operationId, icon: navIcon('openapi'),
    href: '/openapi?' + new URLSearchParams({ op: op.operationId }),
    go: () => void navigate({ to: '/openapi', search: { op: op.operationId, q: current } }),
  }));
  const blueprintItems: PaletteItem[] = current ? (blueprints.data?.blueprints ?? [])
    .filter((blueprint) => blueprint.name.toLowerCase().includes(needle)).slice(0, 4)
    .map((blueprint) => ({
      id: 'bp:' + blueprint.id, title: blueprint.name, description: t('blueprints'), icon: navIcon('blueprints'),
      href: '/blueprints?' + new URLSearchParams({ id: blueprint.id }),
      go: () => void navigate({ to: '/blueprints', search: { id: blueprint.id } }),
    })) : [];
  const items = [...assetItems, ...blueprintItems, ...operationItems, ...matchingCommands];
  const loading = !!current && (!ready || results.isPending);

  function close() {
    setInput('');
    setQuery('');
    onClose();
  }

  function select(item: PaletteItem, newTab: boolean) {
    if (newTab) window.open(item.href, '_blank', 'noopener,noreferrer');
    else item.go();
    close();
  }

  return (
    <CommandPalette.Root
      open={open}
      onOpenChange={(value) => { if (!value) close(); }}
      items={items}
      value={input}
      onValueChange={setInput}
      itemToStringValue={(item) => item.title}
      filter={() => true}
      onSelect={(item, { newTab }) => select(item, newTab)}
    >
      <CommandPalette.Input autoFocus maxLength={200} aria-label={t('globalSearch')} placeholder={t('globalSearchPlaceholder')} />
      <CommandPalette.List>
        <CommandPalette.Results>
          {(item: PaletteItem) => <CommandPalette.ResultItem
            key={item.id}
            value={item}
            title={item.title}
            description={item.description}
            icon={item.icon}
            onClick={(event) => select(item, event.metaKey || event.ctrlKey)}
          />}
        </CommandPalette.Results>
        {!current ? <p className="p-4 text-sm text-kumo-subtle">{t('searchHint')}</p> : (
          loading
            ? <CommandPalette.Loading>{t('loading')}</CommandPalette.Loading>
            : results.isError
              ? <ErrorNotice error={results.error} retry={() => void results.refetch()} />
              : !items.length && <CommandPalette.Empty>{t('noMatches')}</CommandPalette.Empty>
        )}
      </CommandPalette.List>
      <CommandPalette.Footer>
        <span><kbd>↑</kbd> <kbd>↓</kbd> {t('searchNavigate')}</span>
        <span><kbd>↵</kbd> {t('searchOpen')}</span>
        <span><kbd>Esc</kbd> {t('searchClose')}</span>
      </CommandPalette.Footer>
    </CommandPalette.Root>
  );
}

export function Shell({ user }: { user: Principal }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const { density, setDensity } = useDensity();
  const { theme, setTheme } = useTheme();
  const [searchOpen, setSearchOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const apple = /Mac|iPhone|iPad/.test(navigator.platform);
  const dark = theme === 'dark' || (theme === 'system' && typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches);
  const logout = useMutation({
    mutationFn: () => api('/auth/logout', { method: 'POST' }),
    onSuccess: clearSession,
  });

  useEffect(() => {
    function openSearch(event: KeyboardEvent) {
      if (event.key.toLowerCase() === 'k' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setSearchOpen(true);
      }
    }
    window.addEventListener('keydown', openSearch);
    return () => window.removeEventListener('keydown', openSearch);
  }, []);

  const adminLinks = [
    { to: '/credentials', label: 'credentials', icon: NAV_ICONS.credentials, show: hasCapability(user, 'credential:manage') },
    { to: '/rbac', label: 'rbac', icon: NAV_ICONS.rbac, show: hasCapability(user, 'system:admin') },
    { to: '/audit', label: 'audit', icon: NAV_ICONS.audit, show: true },
    { to: '/settings/security', label: 'security', icon: NAV_ICONS.security, show: true },
  ] as const;
  const integrationLinks = integrationPages.filter((page) => page.to !== '/openapi' || hasCapability(user, 'openapi:read'));
  const links = [...adminLinks, ...workspacePages, ...platformPages, ...integrationLinks];
  const current = links.find((link) => link.to === pathname);
  const closeNav = () => setNavOpen(false);
  const approvals = useQuery(approvalsQuery);
  const inbox = useQuery(inboxQuery);
  const zones = useQuery({ ...zonesQuery, enabled: pathname.startsWith('/zones/') });
  const pendingApprovals = approvals.data?.approvals.filter((item) => item.status === 'pending').length ?? 0;
  const unread = inbox.data?.notifications.filter((item) => !item.readAt).length ?? 0;
  const zoneMatch = /^\/zones\/([^/]+)/.exec(pathname);
  const zoneId = zoneMatch ? decodeURIComponent(zoneMatch[1]!) : undefined;
  const zoneName = zoneId ? findZoneByCfId(zones.data?.zones, zoneId)?.name ?? zoneId : undefined;
  const badges: Record<string, number> = { '/integrations/mcp': pendingApprovals, '/notifications': unread };

  return (
    <div className="min-h-dvh bg-kumo-elevated">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-kumo-base focus:p-3">{t('skip')}</a>
      <aside
        id="navigation"
        className={(navOpen ? 'block' : 'hidden') + ' fixed inset-y-0 left-0 z-30 w-60 overflow-y-auto border-r border-kumo-hairline bg-kumo-base md:block'}
      >
        <div className="flex h-16 items-center justify-between gap-2 border-b border-kumo-hairline px-5">
          <Link to="/" search={{}} aria-label="FlareHub" className="rounded-lg" onClick={closeNav}><BrandWordmark size={28} /></Link>
          <Button className="md:hidden" variant="ghost" onClick={closeNav}>{t('close')}</Button>
        </div>
        <nav aria-label={t('navigation')} className="grid gap-4 px-2.5 py-3">
          <div>
            <p className="nav-section pt-1">{t('workspace')}</p>
            <Link to="/" search={{}} activeOptions={{ exact: true, includeSearch: false }} className="nav-link" onClick={closeNav}>
              <NAV_ICONS.zones size={16} weight="regular" aria-hidden />{t('zones')}
            </Link>
            {workspacePages.map(({ to, label, icon: Icon }) => (
              <Link key={to} to={to} className="nav-link" onClick={closeNav}>
                <Icon size={16} weight="regular" aria-hidden />{t(label)}
              </Link>
            ))}
          </div>
          <div>
            <p className="nav-section">{t('platformGroup')}</p>
            {platformPages.map(({ to, label, icon: Icon }) => (
              <Link key={to} to={to} className="nav-link" onClick={closeNav}>
                <Icon size={16} weight="regular" aria-hidden />{t(label)}
              </Link>
            ))}
          </div>
          {zoneId && <div>
            <p className="nav-section">{t('siteWorkbench')}</p>
            <Link to="/zones/$zoneId" params={{ zoneId }} search={{ tab: 'dns' }} activeOptions={{ includeSearch: false }}
              className="nav-link nav-parent" title={zoneName} onClick={closeNav}>
              <NAV_ICONS.zones size={16} weight="regular" aria-hidden /><span className="truncate">{zoneName}</span>
            </Link>
            <div role="group" aria-label={t('siteWorkbench') + ' · ' + zoneName} className="nav-sub ml-3 space-y-0.5 border-l border-kumo-line pl-3">
              {WORKBENCH_TABS.map((tab) => (
                <Link key={tab} to="/zones/$zoneId" params={{ zoneId }} search={{ tab }}
                  activeOptions={{ includeSearch: true }} className="nav-link" onClick={closeNav}>
                  {TAB_ICONS[tab]}{t('tab_' + tab)}
                </Link>
              ))}
            </div>
          </div>}
          <div>
            <p className="nav-section">{t('integrations')}</p>
            {integrationLinks.map(({ to, label, icon: Icon }) => (
              <Link key={to} to={to} className="nav-link" onClick={closeNav}>
                <Icon size={16} weight="regular" aria-hidden />{t(label)}
                {(badges[to] ?? 0) > 0 && <span className="nav-badge" aria-label={t('pendingCount', { count: badges[to] })}>{badges[to]}</span>}
              </Link>
            ))}
          </div>
          <div>
            <p className="nav-section">{t('governance')}</p>
            {adminLinks.filter((link) => link.show).map(({ to, label, icon: Icon }) => (
              <Link key={to} to={to} className="nav-link" onClick={closeNav}>
                <Icon size={16} weight="regular" aria-hidden />{t(label)}
              </Link>
            ))}
          </div>
        </nav>
      </aside>
      <div className="flex min-h-dvh flex-col md:pl-60">
        <header className="sticky top-0 z-20 flex min-h-16 flex-wrap items-center gap-2 border-b border-kumo-hairline bg-kumo-base px-3 py-2 sm:px-5">
          <Button
            className="md:hidden" variant="ghost" shape="square" icon={ListIcon}
            aria-label={t('menu')} aria-controls="navigation" aria-expanded={navOpen} onClick={() => setNavOpen(!navOpen)}
          />
          <span className="mr-3 hidden items-center gap-2 text-sm font-medium lg:flex">
            <span className="text-kumo-subtle">{t('workspace')}</span>
            <span className="text-kumo-subtle" aria-hidden>/</span>
            {zoneName ? <span className="max-w-56 truncate">{zoneName}</span> : t(current?.label ?? 'zones')}
          </span>
          <Button
            className="min-w-0 grow justify-between sm:max-w-64"
            onClick={() => setSearchOpen(true)}
            icon={MagnifyingGlassIcon}
            aria-keyshortcuts={apple ? 'Meta+K' : 'Control+K'}
          >
            <span className="hidden flex-1 text-left text-sm sm:block">{t('globalSearch')}</span>
            <span className="sr-only sm:hidden">{t('globalSearch')}</span>
            <kbd>{apple ? '⌘ K' : 'Ctrl K'}</kbd>
          </Button>
          <div className="ml-auto flex items-center gap-1">
            <Button
              variant="ghost" shape="square" icon={SealCheckIcon} className="relative"
              aria-label={t('pendingApprovals', { count: pendingApprovals })} title={t('pendingApprovals', { count: pendingApprovals })}
              onClick={() => void navigate({ to: '/integrations/mcp', search: { tab: 'approvals' } })}
            >
              {pendingApprovals > 0 && <span className="topbar-badge">{pendingApprovals > 99 ? '99+' : pendingApprovals}</span>}
            </Button>
            <Button
              variant="ghost" shape="square" icon={BellIcon} className="relative"
              aria-label={t('unreadNotifications', { count: unread })} title={t('unreadNotifications', { count: unread })}
              onClick={() => void navigate({ to: '/notifications' })}
            >
              {unread > 0 && <span className="topbar-badge">{unread > 99 ? '99+' : unread}</span>}
            </Button>
            <Button
              variant="ghost" shape="square" icon={density === 'compact' ? ArrowsOutLineVerticalIcon : ArrowsInLineVerticalIcon}
              aria-label={t('compact')} aria-pressed={density === 'compact'} title={t('compact')}
              onClick={() => setDensity(density === 'compact' ? 'comfortable' : 'compact')}
            />
            <LanguageButton />
            <DropdownMenu>
              <DropdownMenu.Trigger render={(props) => (
                <Button {...props} variant="ghost" shape="square" icon={dark ? MoonIcon : SunIcon} aria-label={t('theme')} />
              )} />
              <DropdownMenu.Content>
                <DropdownMenu.RadioGroup value={theme} onValueChange={(value) => {
                  const next = themes.find((item) => item === value);
                  if (next) setTheme(next);
                }}>
                  <DropdownMenu.Label>{t('theme')}</DropdownMenu.Label>
                  {themes.map((value) => <DropdownMenu.RadioItem key={value} value={value}>
                    {t(value)}
                    <DropdownMenu.RadioItemIndicator className="ml-auto"><CheckIcon size={14} aria-hidden /></DropdownMenu.RadioItemIndicator>
                  </DropdownMenu.RadioItem>)}
                </DropdownMenu.RadioGroup>
              </DropdownMenu.Content>
            </DropdownMenu>
            <DropdownMenu>
              <DropdownMenu.Trigger render={(props) => (
                <Button {...props} variant="ghost" aria-label={t('profile')} loading={logout.isPending}>
                  <span className="grid size-6 place-items-center rounded-full bg-kumo-info-tint text-xs font-semibold text-kumo-info">
                    {(user.displayName || user.email).slice(0, 1).toUpperCase()}
                  </span>
                  <CaretDownIcon size={12} aria-hidden />
                </Button>
              )} />
              <DropdownMenu.Content>
                <DropdownMenu.Group>
                  <DropdownMenu.Label>
                    {user.displayName || user.email}
                    {user.displayName && <span className="block font-normal text-kumo-subtle">{user.email}</span>}
                  </DropdownMenu.Label>
                </DropdownMenu.Group>
                <DropdownMenu.Separator />
                <DropdownMenu.Item icon={FingerprintIcon} onClick={() => void navigate({ to: '/settings/security' })}>
                  {t('security')}
                </DropdownMenu.Item>
                <DropdownMenu.Separator />
                <DropdownMenu.Item icon={SignOutIcon} variant="danger" onClick={() => logout.mutate()}>{t('logout')}</DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu>
          </div>
        </header>
        <main id="main" tabIndex={-1} className="mx-auto grid w-full max-w-[93rem] flex-1 content-start gap-5 p-4 sm:p-6 lg:p-8">
          <ErrorNotice error={logout.error} />
          <Outlet />
        </main>
        <PoweredByFooter className="border-t border-kumo-hairline" />
      </div>
      <SearchPalette open={searchOpen} onClose={() => setSearchOpen(false)} user={user} />
    </div>
  );
}
