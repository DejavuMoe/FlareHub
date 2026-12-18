import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import {
  BellIcon, CaretDownIcon, CheckIcon, FingerprintIcon, KeyboardIcon, ListIcon, MagnifyingGlassIcon, SealCheckIcon, SignOutIcon,
  WifiSlashIcon, XIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { accountSearch, useContextAccount, useOpenZone } from '../lib/account-context';
import type { LogoutResult } from '@flarehub/shared';
import { api, approvalsQuery, clearSession, inboxQuery, type Principal } from '../lib/api';
import { useLiveEvents } from '../lib/live-events';
import { goKeyFor } from '../lib/hotkeys';
import { onStorageUserChange, readUserItem, writeUserItem } from '../lib/user-storage';
import { AccountMenu, useAccountMenuShown } from './account-menu';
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


function NavLink({ item, active, badge, account, onNavigate }: {
  item: NavItem;
  active: boolean;
  badge?: number;
  /** The context account, carried to account pages. */
  account: string | undefined;
  onNavigate: () => void;
}) {
  const { t } = useTranslation();
  const Icon = NAV_ICONS[item.key];
  const goKey = goKeyFor(item.key);
  return <Link to={item.to} search={accountSearch(item.to, account) as never} activeOptions={{ exact: true, includeSearch: false }}
    className="fh-nav-item" data-active={active || undefined} onClick={onNavigate}
    aria-keyshortcuts={goKey ? `G ${goKey.toUpperCase()}` : undefined}>
    <Icon weight="regular" aria-hidden />
    <span className="fh-nav-text">{t(item.label)}</span>
    {(badge ?? 0) > 0 && <span className="fh-nav-count"><span aria-hidden="true">{badge! > 99 ? '99+' : badge}</span><span className="sr-only">{t('pendingCount', { count: badge })}</span></span>}
    {goKey && <span className="fh-nav-keys" aria-hidden><kbd>G</kbd><kbd>{goKey.toUpperCase()}</kbd></span>}
  </Link>;
}

const COLLAPSED_KEY = 'nav.collapsed';
const readCollapsed = () => new Set((readUserItem(COLLAPSED_KEY) ?? '').split(',').filter(Boolean));

/**
 * Which sidebar groups are folded, per signed-in user. A group that holds the page being opened unfolds, so the
 * current page is always visible in the sidebar.
 */
function useCollapsedGroups(activeGroup: string | undefined) {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  useEffect(() => onStorageUserChange(() => setCollapsed(readCollapsed())), []);
  const save = (next: Set<string>) => {
    setCollapsed(next);
    writeUserItem(COLLAPSED_KEY, [...next].join(','));
  };
  // Only when the page moves to another group: folding the current group by hand stays folded.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a move to another group unfolds it; a manual fold stays
  useEffect(() => {
    if (activeGroup && collapsed.has(activeGroup)) save(new Set([...collapsed].filter((id) => id !== activeGroup)));
  }, [activeGroup]);
  const toggle = (id: string) => save(collapsed.has(id) ? new Set([...collapsed].filter((item) => item !== id)) : new Set([...collapsed, id]));
  return [collapsed, toggle] as const;
}

function Sidebar({ user, pathname, open, onClose, badges, account }: {
  user: Principal;
  pathname: string;
  open: boolean;
  onClose: () => void;
  badges: Partial<Record<string, number>>;
  account: string | undefined;
}) {
  const { t } = useTranslation();
  const current = findNav(pathname);
  const active = current?.item.key;
  const [collapsed, toggle] = useCollapsedGroups(current?.group.id);
  return <>
    {open && <div className="fixed inset-0 z-20 bg-black/30 md:hidden" aria-hidden onClick={onClose} />}
    <aside id="navigation" aria-label={t('navigation')}
      className={'fh-sidebar ' + (open ? 'flex' : 'hidden') + ' md:flex'}>
      <div className="fh-sidebar-brand">
        <Link to="/" search={{}} aria-label="FlareHub" className="rounded-md" onClick={onClose}><BrandWordmark /></Link>
        <button type="button" className="fh-icon-button md:hidden" aria-label={t('close')} onClick={onClose}><XIcon aria-hidden /></button>
      </div>
      <nav className="fh-sidebar-nav">
        {visibleNav(user).map((group) => {
          // The first group has no heading and does not fold.
          const folded = Boolean(group.label) && collapsed.has(group.id);
          // A folded group still shows what waits inside it (pending approvals, unread notifications).
          const hidden = folded ? group.items.reduce((sum, item) => sum + (badges[item.key] ?? 0), 0) : 0;
          return <div key={group.id} className="fh-nav-group">
            {group.label && <button type="button" className="fh-nav-label fh-nav-toggle" aria-expanded={!folded}
              aria-controls={'nav-group-' + group.id} onClick={() => toggle(group.id)}>
              <span className="min-w-0 flex-1 truncate">{t(group.label)}</span>
              {hidden > 0 && <span className="fh-nav-count"><span aria-hidden="true">{hidden > 99 ? '99+' : hidden}</span><span className="sr-only">{t('pendingCount', { count: hidden })}</span></span>}
              <CaretDownIcon size={11} aria-hidden className="fh-nav-caret" />
            </button>}
            <div id={'nav-group-' + group.id} className="fh-nav-items" data-collapsed={folded || undefined} inert={folded}>
              <div className="grid gap-px">
                {group.items.map((item) => <NavLink key={item.key} item={item} active={item.key === active}
                  badge={badges[item.key]} account={account} onNavigate={onClose} />)}
              </div>
            </div>
          </div>;
        })}
      </nav>
      <PoweredByFooter className="border-t border-kumo-hairline py-3" />
    </aside>
  </>;
}

function Breadcrumbs({ pathname, zoneName, zoneTab, afterAccount }: {
  pathname: string;
  zoneName?: string;
  zoneTab?: string;
  /** The account menu sits before the first crumb. */
  afterAccount: boolean;
}) {
  const { t } = useTranslation();
  const nav = findNav(pathname);
  const crumbs: string[] = [];
  if (zoneName) crumbs.push(t('nav_zones'), zoneName, ...(zoneTab ? [t('tab_' + zoneTab)] : []));
  else if (nav) crumbs.push(t(nav.group.label ?? 'navg_overview'), t(nav.item.label));
  if (!crumbs.length) return null;
  return <nav aria-label={t('breadcrumbs')} className="fh-crumbs hidden lg:flex">
    {crumbs.map((crumb, index) => <span key={index} className="contents">
      {(index > 0 || afterAccount) && <span aria-hidden className="text-kumo-inactive">/</span>}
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
      return api<LogoutResult>('/auth/logout', { method: 'POST' });
    },
    onSuccess: (result) => {
      clearSession(true);
      // Behind Cloudflare Access the Access session ends too; otherwise the next page load signs straight back in.
      // Signed in through OIDC, the provider's session ends as well and it sends the browser back to /login.
      if (result.accessLogout?.startsWith('/')) window.location.assign(result.accessLogout);
      else if (result.oidcLogout && /^https?:\/\//.test(result.oidcLogout)) window.location.assign(result.oidcLogout);
    },
  });
  const openPalette = useCallback(() => { setHelpOpen(false); setSearchOpen(true); }, []);
  const openHelp = useCallback(() => { setSearchOpen(false); setHelpOpen(true); }, []);
  const account = useContextAccount();
  const { goPending } = useGlobalKeys({ user, pathname, account, openPalette, openHelp, enabled: !searchOpen && !helpOpen });

  useLiveEvents();
  const approvals = useQuery(approvalsQuery);
  const inbox = useQuery(inboxQuery);
  const { zoneId, zone } = useOpenZone();
  const accountShown = useAccountMenuShown();
  const pendingApprovals = approvals.data?.approvals.filter((item) => item.status === 'pending').length ?? 0;
  const unread = inbox.data?.notifications.filter((item) => !item.readAt).length ?? 0;
  const zoneName = zoneId ? zone?.name ?? zoneId : undefined;
  const zoneTab = zoneId ? String((location.search as { tab?: string }).tab ?? 'dns') : undefined;

  return (
    <div className="min-h-dvh">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-kumo-base focus:p-3">{t('skip')}</a>
      <Sidebar user={user} pathname={pathname} open={navOpen} onClose={() => setNavOpen(false)}
        badges={{ mcp: pendingApprovals, notifications: unread }} account={account} />
      <div className="fh-main">
        <header className="fh-topbar">
          <button type="button" className="fh-icon-button md:hidden" aria-label={t('menu')} aria-controls="navigation"
            aria-expanded={navOpen} onClick={() => setNavOpen(!navOpen)}><ListIcon aria-hidden /></button>
          <div className="flex min-w-0 items-center gap-1.5">
            <AccountMenu user={user} />
            <Breadcrumbs pathname={pathname} zoneName={zoneName} zoneTab={zoneTab} afterAccount={accountShown} />
          </div>
          <div className="ml-auto flex min-w-0 items-center gap-1.5">
            {/* On a phone the bar also holds the menu button and the account: the search shrinks to its icon. */}
            <button type="button" className="fh-search-trigger sm:w-72" onClick={openPalette}
              aria-keyshortcuts={apple ? 'Meta+K' : 'Control+K'}>
              <MagnifyingGlassIcon size={15} aria-hidden />
              <span className="sr-only truncate sm:not-sr-only">{t('ux_paletteTrigger')}</span>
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
      <CommandCenter open={searchOpen} onClose={() => setSearchOpen(false)} user={user} contextZone={zone} contextAccount={account}
        onShortcuts={openHelp} onLogout={() => logout.mutate()} />
      {helpOpen && <ShortcutSheet user={user} onClose={() => setHelpOpen(false)} />}
      {goPending && <GoHud user={user} />}
      <Hints />
    </div>
  );
}
