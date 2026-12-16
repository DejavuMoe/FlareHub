import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import {
  BellIcon, CaretDownIcon, CheckIcon, FingerprintIcon, KeyboardIcon, ListIcon, MagnifyingGlassIcon, SealCheckIcon, SignOutIcon,
  WifiSlashIcon, XIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, approvalsQuery, clearSession, findZoneByCfId, inboxQuery, zonesQuery, type Principal } from '../lib/api';
import { goKeyFor } from '../lib/hotkeys';
import { NAV_GROUPS, NAV_ICONS, findNav, type NavItem } from '../lib/navigation';
import { themes, useDensity, useTheme } from '../lib/preferences';
import { notify } from '../lib/toast';
import { flushPendingUndo } from '../lib/undo';
import { BrandWordmark, PoweredByFooter } from './brand-logo';
import { CommandCenter } from './command-palette';
import { GoHud, Hints, ShortcutSheet, useGlobalKeys } from './keyboard';
import { ErrorNotice } from './ui';
import { can } from '../lib/permissions';

function visibleNav(user: Principal) {
  return NAV_GROUPS
    .map((group) => ({ ...group, items: group.items.filter((item) => !item.capability || can(user, item.capability)) }))
    .filter((group) => group.items.length > 0);
}

/** True while the browser reports no connection; announces when it comes back. */
function useOffline() {
  const { t } = useTranslation();
  const [offline, setOffline] = useState(() => !navigator.onLine);
  useEffect(() => {
    const down = () => setOffline(true);
    const up = () => { setOffline(false); notify.success(t('ux_backOnline')); };
    window.addEventListener('offline', down);
    window.addEventListener('online', up);
    return () => {
      window.removeEventListener('offline', down);
      window.removeEventListener('online', up);
    };
  }, [t]);
  return offline;
}


function NavLink({ item, active, badge, onNavigate }: { item: NavItem; active: boolean; badge?: number; onNavigate: () => void }) {
  const { t } = useTranslation();
  const Icon = NAV_ICONS[item.key];
  const goKey = goKeyFor(item.key);
  return <Link to={item.to} search={{} as never} activeOptions={{ exact: true, includeSearch: false }}
    className="fh-nav-item" data-active={active || undefined} onClick={onNavigate}
    aria-keyshortcuts={goKey ? `G ${goKey.toUpperCase()}` : undefined}>
    <Icon weight="regular" aria-hidden />
    <span className="fh-nav-text">{t(item.label)}</span>
    {(badge ?? 0) > 0 && <span className="fh-nav-count" aria-label={t('pendingCount', { count: badge })}>{badge! > 99 ? '99+' : badge}</span>}
    {goKey && <span className="fh-nav-keys" aria-hidden><kbd>G</kbd><kbd>{goKey.toUpperCase()}</kbd></span>}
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
      aria-label={t('inboxLabel', { count: total })}>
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

function UserMenu({ user, onLogout, onShortcuts, busy }: { user: Principal; onLogout: () => void; onShortcuts: () => void; busy: boolean }) {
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
      <DropdownMenu.Item icon={KeyboardIcon} onClick={onShortcuts}>
        <span className="flex-1">{t('ux_shortcuts')}</span><kbd className="ml-4">?</kbd>
      </DropdownMenu.Item>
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
  const [helpOpen, setHelpOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const apple = /Mac|iPhone|iPad/.test(navigator.platform);
  const offline = useOffline();
  const logout = useMutation({
    // Deletes still inside their undo window are sent first: the session they need is about to end.
    mutationFn: async () => {
      await flushPendingUndo();
      return api('/auth/logout', { method: 'POST' });
    },
    onSuccess: () => clearSession(true),
  });
  const openPalette = useCallback(() => { setHelpOpen(false); setSearchOpen(true); }, []);
  const openHelp = useCallback(() => { setSearchOpen(false); setHelpOpen(true); }, []);
  const { goPending } = useGlobalKeys({ user, pathname, openPalette, openHelp, enabled: !searchOpen && !helpOpen });

  const approvals = useQuery(approvalsQuery);
  const inbox = useQuery(inboxQuery);
  const zoneMatch = /^\/zones\/([^/]+)/.exec(pathname);
  const zones = useQuery({ ...zonesQuery, enabled: Boolean(zoneMatch) });
  const pendingApprovals = approvals.data?.approvals.filter((item) => item.status === 'pending').length ?? 0;
  const unread = inbox.data?.notifications.filter((item) => !item.readAt).length ?? 0;
  const zoneId = zoneMatch ? decodeURIComponent(zoneMatch[1]!) : undefined;
  const zone = zoneId ? findZoneByCfId(zones.data?.zones, zoneId) : undefined;
  const zoneName = zoneId ? zone?.name ?? zoneId : undefined;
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
            <button type="button" className="fh-search-trigger w-40 sm:w-72" onClick={openPalette}
              aria-keyshortcuts={apple ? 'Meta+K' : 'Control+K'}>
              <MagnifyingGlassIcon size={15} aria-hidden />
              <span className="truncate">{t('ux_paletteTrigger')}</span>
              <kbd className="hidden sm:inline-flex">{apple ? '⌘K' : 'Ctrl K'}</kbd>
            </button>
            <InboxMenu approvals={pendingApprovals} unread={unread} />
            <UserMenu user={user} busy={logout.isPending} onLogout={() => logout.mutate()} onShortcuts={openHelp} />
          </div>
        </header>
        {offline && <div className="fh-offline" role="status">
          <WifiSlashIcon size={15} aria-hidden />{t('ux_offline')}
        </div>}
        <main id="main" tabIndex={-1} className="fh-page">
          <ErrorNotice error={logout.error} />
          <Outlet />
        </main>
      </div>
      <CommandCenter open={searchOpen} onClose={() => setSearchOpen(false)} user={user} contextZone={zone}
        onShortcuts={openHelp} onLogout={() => logout.mutate()} />
      {helpOpen && <ShortcutSheet user={user} onClose={() => setHelpOpen(false)} />}
      {goPending && <GoHud user={user} />}
      <Hints />
    </div>
  );
}
