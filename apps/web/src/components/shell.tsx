import { Button } from '@cloudflare/kumo/components/button';
import { CommandPalette } from '@cloudflare/kumo/components/command-palette';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import {
  ArrowSquareOutIcon, CaretDownIcon, CloudIcon, GlobeHemisphereWestIcon,
  KeyIcon, ListBulletsIcon, ListIcon, MagnifyingGlassIcon, RowsIcon,
  ShieldCheckIcon, SignOutIcon, SlidersHorizontalIcon, SunIcon, UsersThreeIcon,
} from '@phosphor-icons/react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, clearSession, hasCapability, type AssetMatch, type Principal } from '../lib/api';
import { plannedPages } from '../lib/navigation';
import { themes, useDensity, useTheme } from '../lib/preferences';
import { LanguageButton } from '../pages/auth';
import { Brand, ErrorNotice } from './ui';

function SearchPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const current = input.trim();

  useEffect(() => {
    if (!open || !current) return;
    const timer = window.setTimeout(() => setQuery(current), 180);
    return () => window.clearTimeout(timer);
  }, [current, open]);

  const results = useQuery({
    queryKey: ['assets', 'search', query],
    queryFn: ({ signal }) => api<{ results: AssetMatch[] }>(
      '/assets/search?' + new URLSearchParams({ q: query }), { signal },
    ),
    enabled: open && query.length > 0 && query === current,
  });
  const ready = !!current && query === current;
  const items = ready ? results.data?.results ?? [] : [];

  function close() {
    setInput('');
    setQuery('');
    onClose();
  }

  function select(item: AssetMatch, newTab: boolean) {
    const search = item.cfZoneId ? { zone: item.cfZoneId } : { account: item.cfAccountId ?? '' };
    if (newTab) {
      window.open('/?' + new URLSearchParams(Object.entries(search)), '_blank', 'noopener,noreferrer');
    } else {
      void navigate({ to: '/', search });
    }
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
      onSelect={(item, { newTab }) => select(item, newTab)}
    >
      <CommandPalette.Input autoFocus maxLength={200} aria-label={t('globalSearch')} placeholder={t('globalSearchPlaceholder')} />
      <CommandPalette.List>
        <CommandPalette.Results>
          {(item: AssetMatch) => <CommandPalette.ResultItem
            key={item.type + ':' + item.id}
            value={item}
            title={item.title}
            description={item.subtitle}
            icon={item.type === 'zone' ? <GlobeHemisphereWestIcon /> : <CloudIcon />}
            onClick={(event) => select(item, event.metaKey || event.ctrlKey)}
          />}
        </CommandPalette.Results>
        {!current ? <p className="p-4 text-sm text-kumo-subtle">{t('searchHint')}</p> : (
          !ready || results.isPending
            ? <CommandPalette.Loading>{t('loading')}</CommandPalette.Loading>
            : results.isError
              ? <ErrorNotice error={results.error} retry={() => void results.refetch()} />
              : <CommandPalette.Empty>{t('noMatches')}</CommandPalette.Empty>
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
    { to: '/credentials', label: 'credentials', icon: KeyIcon, show: hasCapability(user, 'credential:manage') },
    { to: '/rbac', label: 'rbac', icon: UsersThreeIcon, show: hasCapability(user, 'system:admin') },
    { to: '/audit', label: 'audit', icon: ListBulletsIcon, show: true },
    { to: '/settings/security', label: 'security', icon: ShieldCheckIcon, show: true },
  ] as const;
  const links = [...adminLinks, ...plannedPages];
  const current = links.find((link) => link.to === pathname);
  const closeNav = () => setNavOpen(false);

  return (
    <div className="min-h-dvh bg-kumo-elevated">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-kumo-base focus:p-3">{t('skip')}</a>
      <aside
        id="navigation"
        className={(navOpen ? 'block' : 'hidden') + ' fixed inset-y-0 left-0 z-30 w-60 overflow-y-auto border-r border-kumo-line bg-kumo-base md:block'}
      >
        <div className="flex h-16 items-center justify-between gap-2 border-b border-kumo-line px-5">
          <Link to="/" search={{}} aria-label="FlareHub" onClick={closeNav}><Brand /></Link>
          <Button className="md:hidden" variant="ghost" onClick={closeNav}>{t('close')}</Button>
        </div>
        <nav aria-label={t('navigation')} className="grid gap-5 p-3 text-kumo-default">
          <div>
            <p className="px-3 pt-2 pb-1 text-xs font-medium text-kumo-subtle">{t('workspace')}</p>
            <Link to="/" search={{}} activeOptions={{ exact: true, includeSearch: false }} className="nav-link" onClick={closeNav}>
              <GlobeHemisphereWestIcon size={17} aria-hidden />{t('zones')}
            </Link>
          </div>
          <div>
            <p className="px-3 pb-1 text-xs font-medium text-kumo-subtle">{t('governance')}</p>
            {adminLinks.filter((link) => link.show).map(({ to, label, icon: Icon }) => (
              <Link key={to} to={to} className="nav-link" onClick={closeNav}>
                <Icon size={17} aria-hidden />{t(label)}
              </Link>
            ))}
          </div>
          {([['siteTools', plannedPages.slice(0, 3)], ['integrations', plannedPages.slice(3)]] as const).map(
            ([title, pages]) => <div key={title}>
              <p className="px-3 pb-1 text-xs font-medium text-kumo-subtle">{t(title)}</p>
              {pages.map(({ to, label, icon: Icon }) => (
                <Link key={to} to={to} className="nav-link" onClick={closeNav}>
                  <Icon size={17} aria-hidden />{t(label)}
                </Link>
              ))}
            </div>,
          )}
        </nav>
      </aside>
      <div className="md:pl-60">
        <header className="sticky top-0 z-20 flex min-h-16 flex-wrap items-center gap-2 border-b border-kumo-line bg-kumo-base px-3 py-2 sm:px-5">
          <Button
            className="md:hidden" variant="ghost" shape="square" icon={ListIcon}
            aria-label={t('menu')} aria-controls="navigation" aria-expanded={navOpen} onClick={() => setNavOpen(!navOpen)}
          />
          <span className="mr-3 hidden items-center gap-2 text-sm font-medium lg:flex">
            <span className="text-kumo-subtle">{t('workspace')}</span>
            <span className="text-kumo-subtle" aria-hidden>/</span>{t(current?.label ?? 'zones')}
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
              variant="ghost" shape="square" icon={density === 'compact' ? RowsIcon : SlidersHorizontalIcon}
              aria-label={t('compact')} aria-pressed={density === 'compact'} title={t('compact')}
              onClick={() => setDensity(density === 'compact' ? 'comfortable' : 'compact')}
            />
            <LanguageButton />
            <DropdownMenu>
              <DropdownMenu.Trigger render={(props) => (
                <Button {...props} variant="ghost" shape="square" icon={SunIcon} aria-label={t('theme')} />
              )} />
              <DropdownMenu.Content>
                <DropdownMenu.RadioGroup value={theme} onValueChange={(value) => {
                  const next = themes.find((item) => item === value);
                  if (next) setTheme(next);
                }}>
                  <DropdownMenu.Label>{t('theme')}</DropdownMenu.Label>
                  {themes.map((value) => <DropdownMenu.RadioItem key={value} value={value}>
                    <DropdownMenu.RadioItemIndicator>✓</DropdownMenu.RadioItemIndicator>{t(value)}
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
                <DropdownMenu.Item icon={ArrowSquareOutIcon} onClick={() => void navigate({ to: '/settings/security' })}>
                  {t('security')}
                </DropdownMenu.Item>
                <DropdownMenu.Item icon={SignOutIcon} onClick={() => logout.mutate()}>{t('logout')}</DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu>
          </div>
        </header>
        <main id="main" tabIndex={-1} className="mx-auto grid max-w-[93rem] gap-5 p-4 sm:p-6 lg:p-8">
          <ErrorNotice error={logout.error} />
          <Outlet />
        </main>
      </div>
      <SearchPalette open={searchOpen} onClose={() => setSearchOpen(false)} />
    </div>
  );
}
