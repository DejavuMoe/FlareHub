import { CommandPalette } from '@cloudflare/kumo/components/command-palette';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import {
  BellIcon, BuildingsIcon, CaretDownIcon, CheckIcon, CloudIcon, FingerprintIcon, ListIcon, MagnifyingGlassIcon, SealCheckIcon,
  SignOutIcon, XIcon,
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
  NAV_GROUPS, NAV_ICONS, WORKBENCH_TABS, WORKBENCH_TAB_ICONS, findNav, type NavItem, type WorkbenchTab,
} from '../lib/navigation';
import { themes, useDensity, useTheme } from '../lib/preferences';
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

function visibleNav(user: Principal) {
  return NAV_GROUPS
    .map((group) => ({ ...group, items: group.items.filter((item) => !item.capability || hasCapability(user, item.capability)) }))
    .filter((group) => group.items.length > 0);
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

  const commands: PaletteItem[] = visibleNav(user).flatMap((group) => group.items.map((item): PaletteItem => {
    const Icon = NAV_ICONS[item.key];
    const search = item.key === 'reverseSearch' && current ? { q: current }
      : item.key === 'openapi' && current ? { q: current } : {};
    return {
      id: 'nav:' + item.key, title: t(item.label), description: t(group.label ?? 'navg_overview'), icon: <Icon weight="regular" />,
      href: item.to, go: () => void navigate({ to: item.to, search: search as never }),
    };
  }));
  commands.push({
    id: 'cmd:approvals', title: t('approvalQueue'), description: t('cmdApprovals'), icon: <SealCheckIcon weight="regular" />,
    href: '/integrations/mcp?tab=approvals', go: () => void navigate({ to: '/integrations/mcp', search: { tab: 'approvals' } }),
  });
  const needle = current.toLowerCase();
  const matchingCommands = current
    ? commands.filter((command) => (command.title + ' ' + command.description).toLowerCase().includes(needle))
    : commands;

  const assetItems: PaletteItem[] = (ready ? results.data?.results ?? [] : []).flatMap((item, index): PaletteItem[] => {
    if (item.cfZoneId) {
      const zoneId = item.cfZoneId;
      const ZoneIcon = NAV_ICONS.zones;
      const base: PaletteItem = {
        id: item.type + ':' + item.id, title: item.title, description: item.subtitle,
        icon: item.type === 'zone' ? <ZoneIcon weight="regular" /> : <CloudIcon weight="regular" />,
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
  const OpenapiIcon = NAV_ICONS.openapi;
  const operationItems: PaletteItem[] = (ready ? operations.data?.results ?? [] : []).map((op) => ({
    id: 'op:' + op.operationId, title: `${op.method} ${op.path}`, description: op.summary || op.operationId, icon: <OpenapiIcon weight="regular" />,
    href: '/openapi?' + new URLSearchParams({ op: op.operationId }),
    go: () => void navigate({ to: '/openapi', search: { op: op.operationId, q: current } }),
  }));
  const BlueprintIcon = NAV_ICONS.blueprints;
  const blueprintItems: PaletteItem[] = current ? (blueprints.data?.blueprints ?? [])
    .filter((blueprint) => blueprint.name.toLowerCase().includes(needle)).slice(0, 4)
    .map((blueprint) => ({
      id: 'bp:' + blueprint.id, title: blueprint.name, description: t('nav_blueprints'), icon: <BlueprintIcon weight="regular" />,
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
        {current && (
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

function NavLink({ item, active, badge, onNavigate }: { item: NavItem; active: boolean; badge?: number; onNavigate: () => void }) {
  const { t } = useTranslation();
  const Icon = NAV_ICONS[item.key];
  return <Link to={item.to} search={{} as never} activeOptions={{ exact: true, includeSearch: false }}
    className="fh-nav-item" data-active={active || undefined} onClick={onNavigate}>
    <Icon weight="regular" aria-hidden />
    <span className="fh-nav-text">{t(item.label)}</span>
    {(badge ?? 0) > 0 && <span className="fh-nav-count" aria-label={t('pendingCount', { count: badge })}>{badge! > 99 ? '99+' : badge}</span>}
  </Link>;
}

function Sidebar({ user, pathname, open, onClose, badges }: {
  user: Principal;
  pathname: string;
  open: boolean;
  onClose: () => void;
  badges: Partial<Record<string, number>>;
}) {
  const { t } = useTranslation();
  const active = findNav(pathname)?.item.key;
  return <>
    {open && <div className="fixed inset-0 z-20 bg-black/30 md:hidden" aria-hidden onClick={onClose} />}
    <aside id="navigation" aria-label={t('navigation')}
      className={'fh-sidebar ' + (open ? 'flex' : 'hidden') + ' md:flex'}>
      <div className="fh-sidebar-brand">
        <Link to="/" search={{}} aria-label="FlareHub" className="rounded-md" onClick={onClose}><BrandWordmark /></Link>
        <button type="button" className="fh-icon-button md:hidden" aria-label={t('close')} onClick={onClose}><XIcon aria-hidden /></button>
      </div>
      <nav className="fh-sidebar-nav">
        {visibleNav(user).map((group) => <div key={group.id} className="fh-nav-group">
          {group.label && <span className="fh-nav-label">{t(group.label)}</span>}
          <div className="grid gap-px">
            {group.items.map((item) => <NavLink key={item.key} item={item} active={item.key === active}
              badge={badges[item.key]} onNavigate={onClose} />)}
          </div>
        </div>)}
      </nav>
      <PoweredByFooter className="border-t border-kumo-hairline py-3" />
    </aside>
  </>;
}

function Breadcrumbs({ pathname, zoneName, zoneTab }: { pathname: string; zoneName?: string; zoneTab?: string }) {
  const { t } = useTranslation();
  const nav = findNav(pathname);
  const crumbs: string[] = [];
  if (zoneName) crumbs.push(t('nav_zones'), zoneName, ...(zoneTab ? [t('tab_' + zoneTab)] : []));
  else if (nav) crumbs.push(t(nav.group.label ?? 'navg_overview'), t(nav.item.label));
  if (!crumbs.length) return null;
  return <nav aria-label={t('breadcrumbs')} className="fh-crumbs hidden lg:flex">
    {crumbs.map((crumb, index) => <span key={index} className="contents">
      {index > 0 && <span aria-hidden className="text-kumo-inactive">/</span>}
      <span aria-current={index === crumbs.length - 1 ? 'page' : undefined} className={index === crumbs.length - 1 ? 'max-w-64' : ''}>{crumb}</span>
    </span>)}
  </nav>;
}

function InboxMenu({ approvals, unread }: { approvals: number; unread: number }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const total = approvals + unread;
  return <DropdownMenu>
    <DropdownMenu.Trigger render={(props) => <button {...props} type="button" className="fh-icon-button"
      aria-label={t('inboxLabel', { count: total })} title={t('inboxLabel', { count: total })}>
      <BellIcon aria-hidden />
      {total > 0 && <span className="fh-dot">{total > 99 ? '99+' : total}</span>}
    </button>} />
    <DropdownMenu.Content align="end" className="min-w-64">
      <DropdownMenu.Item icon={SealCheckIcon} onClick={() => void navigate({ to: '/integrations/mcp', search: { tab: 'approvals' } })}>
        <span className="flex-1">{t('approvalQueue')}</span>
        <span className="ml-4 text-xs tabular-nums text-kumo-subtle">{t('pendingCount', { count: approvals })}</span>
      </DropdownMenu.Item>
      <DropdownMenu.Item icon={BellIcon} onClick={() => void navigate({ to: '/notifications' })}>
        <span className="flex-1">{t('notifications')}</span>
        <span className="ml-4 text-xs tabular-nums text-kumo-subtle">{t('unreadCount', { count: unread })}</span>
      </DropdownMenu.Item>
    </DropdownMenu.Content>
  </DropdownMenu>;
}

function UserMenu({ user, onLogout, busy }: { user: Principal; onLogout: () => void; busy: boolean }) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { theme, setTheme } = useTheme();
  const { density, setDensity } = useDensity();
  const name = user.displayName || user.email;
  return <DropdownMenu>
    <DropdownMenu.Trigger render={(props) => <button {...props} type="button" disabled={busy}
      className="fh-icon-button inline-flex w-auto items-center gap-1 px-1.5 [&>svg]:size-3" aria-label={t('profile')}>
      <span className="fh-avatar">{name.slice(0, 1).toUpperCase()}</span>
      <CaretDownIcon size={12} aria-hidden className="text-kumo-subtle" />
    </button>} />
    <DropdownMenu.Content align="end" className="min-w-60">
      <DropdownMenu.Group>
        <DropdownMenu.Label>
          <span className="block truncate font-medium text-kumo-default">{name}</span>
          {user.displayName && <span className="block truncate font-normal text-kumo-subtle">{user.email}</span>}
        </DropdownMenu.Label>
      </DropdownMenu.Group>
      <DropdownMenu.Separator />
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
      <DropdownMenu.Separator />
      <DropdownMenu.RadioGroup value={i18n.resolvedLanguage === 'zh-CN' ? 'zh-CN' : 'en'}
        onValueChange={(value) => void i18n.changeLanguage(String(value))}>
        <DropdownMenu.Label>{t('language')}</DropdownMenu.Label>
        {[['zh-CN', '简体中文'], ['en', 'English']].map(([value, label]) => <DropdownMenu.RadioItem key={value} value={value}>
          {label}
          <DropdownMenu.RadioItemIndicator className="ml-auto"><CheckIcon size={14} aria-hidden /></DropdownMenu.RadioItemIndicator>
        </DropdownMenu.RadioItem>)}
      </DropdownMenu.RadioGroup>
      <DropdownMenu.Separator />
      <DropdownMenu.RadioGroup value={density} onValueChange={(value) => setDensity(value === 'compact' ? 'compact' : 'comfortable')}>
        <DropdownMenu.Label>{t('density')}</DropdownMenu.Label>
        {(['comfortable', 'compact'] as const).map((value) => <DropdownMenu.RadioItem key={value} value={value}>
          {t('density_' + value)}
          <DropdownMenu.RadioItemIndicator className="ml-auto"><CheckIcon size={14} aria-hidden /></DropdownMenu.RadioItemIndicator>
        </DropdownMenu.RadioItem>)}
      </DropdownMenu.RadioGroup>
      <DropdownMenu.Separator />
      <DropdownMenu.Item icon={FingerprintIcon} onClick={() => void navigate({ to: '/settings/security' })}>{t('nav_security')}</DropdownMenu.Item>
      <DropdownMenu.Item icon={SignOutIcon} variant="danger" onClick={onLogout}>{t('logout')}</DropdownMenu.Item>
    </DropdownMenu.Content>
  </DropdownMenu>;
}

export function Shell({ user }: { user: Principal }) {
  const { t } = useTranslation();
  const location = useRouterState({ select: (state) => state.location });
  const pathname = location.pathname;
  const [searchOpen, setSearchOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const apple = /Mac|iPhone|iPad/.test(navigator.platform);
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

  const approvals = useQuery(approvalsQuery);
  const inbox = useQuery(inboxQuery);
  const zoneMatch = /^\/zones\/([^/]+)/.exec(pathname);
  const zones = useQuery({ ...zonesQuery, enabled: Boolean(zoneMatch) });
  const pendingApprovals = approvals.data?.approvals.filter((item) => item.status === 'pending').length ?? 0;
  const unread = inbox.data?.notifications.filter((item) => !item.readAt).length ?? 0;
  const zoneId = zoneMatch ? decodeURIComponent(zoneMatch[1]!) : undefined;
  const zoneName = zoneId ? findZoneByCfId(zones.data?.zones, zoneId)?.name ?? zoneId : undefined;
  const zoneTab = zoneId ? String((location.search as { tab?: string }).tab ?? 'dns') : undefined;

  return (
    <div className="min-h-dvh">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-kumo-base focus:p-3">{t('skip')}</a>
      <Sidebar user={user} pathname={pathname} open={navOpen} onClose={() => setNavOpen(false)}
        badges={{ mcp: pendingApprovals, notifications: unread }} />
      <div className="fh-main">
        <header className="fh-topbar">
          <button type="button" className="fh-icon-button md:hidden" aria-label={t('menu')} aria-controls="navigation"
            aria-expanded={navOpen} onClick={() => setNavOpen(!navOpen)}><ListIcon aria-hidden /></button>
          <Breadcrumbs pathname={pathname} zoneName={zoneName} zoneTab={zoneTab} />
          <div className="ml-auto flex min-w-0 items-center gap-1.5">
            <button type="button" className="fh-search-trigger w-40 sm:w-72" onClick={() => setSearchOpen(true)}
              aria-keyshortcuts={apple ? 'Meta+K' : 'Control+K'}>
              <MagnifyingGlassIcon size={15} aria-hidden />
              <span className="truncate">{t('globalSearch')}</span>
              <kbd className="hidden sm:inline-flex">{apple ? '⌘K' : 'Ctrl K'}</kbd>
            </button>
            <InboxMenu approvals={pendingApprovals} unread={unread} />
            <UserMenu user={user} busy={logout.isPending} onLogout={() => logout.mutate()} />
          </div>
        </header>
        <main id="main" tabIndex={-1} className="fh-page">
          <ErrorNotice error={logout.error} />
          <Outlet />
        </main>
      </div>
      <SearchPalette open={searchOpen} onClose={() => setSearchOpen(false)} user={user} />
    </div>
  );
}
