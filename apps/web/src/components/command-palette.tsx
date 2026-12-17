/**
 * Command palette (Ctrl/⌘+K): search, navigation and actions in one field.
 *
 * What it offers depends on where the user is and what they type:
 * - intents parsed from the text — an IP address becomes a cross-account reverse lookup, "a www 203.0.113.10"
 *   becomes a prefilled DNS record on the current zone, "purge shop.example" opens that zone's cache tools;
 * - actions the current page registered through `useCommands`, with their single-key shortcuts;
 * - zones, DNS records and accounts found by the server-side asset search;
 * - recently opened zones, blueprints, API operations, destinations and preferences.
 */
import { CommandPalette } from '@cloudflare/kumo/components/command-palette';
import {
  ArrowBendDownRightIcon, BuildingsIcon, ClockCounterClockwiseIcon, CloudIcon, KeyboardIcon, LightningIcon, MoonIcon, PlusCircleIcon, RowsIcon,
  SealCheckIcon, SignOutIcon, SunIcon, TranslateIcon,
} from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { loadEnglish } from '../i18n';
import {
  api, blueprintsApi, openapiApi, zonesQuery, type Principal, type Zone,
} from '../lib/api';
import type { AssetSearchResponse } from '@flarehub/shared';
import { usePageCommands, useRecentZones } from '../lib/commands';
import { goKeyFor } from '../lib/hotkeys';
import { encodeQuickRecord, parseIntents, type Intent, type ZoneVerb } from '../lib/intents';
import { NAV_GROUPS, NAV_ICONS, WORKBENCH_TABS, WORKBENCH_TAB_ICONS, type WorkbenchTab } from '../lib/navigation';
import { useDensity, useTheme } from '../lib/preferences';
import { ErrorNotice } from './ui';
import { can } from '../lib/permissions';
import { accountSearch } from '../lib/account-context';

type PaletteItem = {
  id: string;
  title: string;
  description?: string;
  icon: ReactNode;
  /** Right-aligned key hint: "C", "G Z". */
  keys?: string;
  /** Destination for "open in new tab"; actions have none. */
  href?: string;
  run: () => void;
  /** Keep the palette open after running (examples that fill the input). */
  stay?: boolean;
};

type PaletteGroup = { id: string; label: string; items: PaletteItem[] };

const VERB_TAB: Record<ZoneVerb, WorkbenchTab> = {
  purge: 'ssl', ssl: 'ssl', terraform: 'terraform', snapshots: 'snapshots', analytics: 'analytics', rules: 'rulesets', dns: 'dns', settings: 'settings',
};

const icon = (Icon: typeof CloudIcon) => <Icon size={17} weight="regular" aria-hidden />;

function matches(needle: string, ...haystack: Array<string | undefined>) {
  const text = haystack.filter(Boolean).join(' ').toLowerCase();
  return needle.split(/\s+/).every((word) => text.includes(word));
}

export function CommandCenter({ open, onClose, user, contextZone, contextAccount, onShortcuts, onLogout }: {
  open: boolean;
  onClose: () => void;
  user: Principal;
  /** The zone of the page the palette was opened on. */
  contextZone?: Zone;
  /** The account the person is working in; account pages open in it. */
  contextAccount?: string;
  onShortcuts: () => void;
  onLogout: () => void;
}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { theme, setTheme } = useTheme();
  const { density, setDensity } = useDensity();
  const pageCommands = usePageCommands();
  const recent = useRecentZones();
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const current = input.trim();
  const needle = current.toLowerCase();
  const canOpenapi = can(user, 'openapi:read');

  useEffect(() => {
    if (!open || !current) return;
    const timer = window.setTimeout(() => setQuery(current), 180);
    return () => window.clearTimeout(timer);
  }, [current, open]);

  // Commands also match their English names ("dns", "workers") when the interface is in another language.
  useEffect(() => {
    if (open) void loadEnglish();
  }, [open]);

  const zones = useQuery({ ...zonesQuery, enabled: open });
  const zoneList = zones.data?.zones ?? [];
  const enabled = open && query.length > 0 && query === current;
  const results = useQuery({
    queryKey: ['assets', 'search', query],
    queryFn: ({ signal }) => api<AssetSearchResponse>('/assets/search?' + new URLSearchParams({ q: query }), { signal }),
    enabled,
  });
  const operations = useQuery({
    queryKey: ['openapi', 'palette', query],
    queryFn: ({ signal }) => openapiApi.search({ q: query, limit: 5 }, signal),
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

  const openZone = (zoneId: string, search: Record<string, string | undefined>) =>
    void navigate({ to: '/zones/$zoneId', params: { zoneId }, search: search as never });
  const zoneHref = (zoneId: string, tab: string) => `/zones/${encodeURIComponent(zoneId)}?tab=${tab}`;

  /* ---- Intents ---- */
  const intentItem = (intent: Intent): PaletteItem => {
    if (intent.kind === 'reverse') {
      return {
        id: 'intent:reverse:' + intent.value, title: t('ux_intentReverse', { value: intent.value }), description: t('ux_intentReverseHint'),
        icon: icon(NAV_ICONS.reverseSearch), href: '/dns/reverse-search?' + new URLSearchParams({ q: intent.value }),
        run: () => void navigate({ to: '/dns/reverse-search', search: { q: intent.value } }),
      };
    }
    if (intent.kind === 'record') {
      const { record, zone } = intent;
      return {
        id: 'intent:record:' + zone.cfZoneId, icon: icon(PlusCircleIcon),
        title: t('ux_intentRecord', { type: record.type, name: record.name, content: record.content }),
        description: zone.name + (record.proxied ? ' · ' + t('proxied') : ''),
        run: () => openZone(zone.cfZoneId, { tab: 'dns', add: encodeQuickRecord(record) }),
      };
    }
    if (intent.kind === 'host') {
      return {
        id: 'intent:host:' + intent.hostname, icon: icon(WORKBENCH_TAB_ICONS.dns),
        title: t('ux_intentHost', { hostname: intent.hostname }), description: intent.zone.name,
        href: zoneHref(intent.zone.cfZoneId, 'dns'), run: () => openZone(intent.zone.cfZoneId, { tab: 'dns', q: intent.hostname }),
      };
    }
    const tab = VERB_TAB[intent.verb];
    return {
      id: `intent:zone:${intent.zone.cfZoneId}:${intent.verb}`, icon: icon(intent.verb === 'purge' ? LightningIcon : WORKBENCH_TAB_ICONS[tab]),
      title: intent.verb === 'purge' ? t('ux_intentPurge', { zone: intent.zone.name }) : `${intent.zone.name} › ${t('tab_' + tab)}`,
      description: t('cmdZoneTab'), href: zoneHref(intent.zone.cfZoneId, tab),
      run: () => openZone(intent.zone.cfZoneId, { tab, view: intent.verb === 'purge' ? 'cache' : undefined }),
    };
  };
  const intents = parseIntents(current, zoneList, contextZone).map(intentItem);

  /* ---- Page actions ---- */
  const pageItems: PaletteItem[] = pageCommands
    .filter((command) => !current || matches(needle, command.title, command.subtitle, command.keywords))
    .map((command) => ({
      id: 'page:' + command.id, title: command.title, description: command.subtitle,
      icon: command.icon ? icon(command.icon as typeof CloudIcon) : icon(ArrowBendDownRightIcon),
      keys: command.shortcut?.toUpperCase(), run: command.run,
    }));

  /* ---- Assets ---- */
  const assetItems: PaletteItem[] = (ready ? results.data?.results ?? [] : []).flatMap((item, index): PaletteItem[] => {
    if (item.cfZoneId) {
      const zoneId = item.cfZoneId;
      const base: PaletteItem = {
        id: item.type + ':' + item.id, title: item.title, description: item.subtitle,
        icon: icon(item.type === 'zone' ? NAV_ICONS.zones : CloudIcon), href: zoneHref(zoneId, 'dns'),
        run: () => openZone(zoneId, { tab: 'dns', q: item.type === 'dns' ? item.title : undefined }),
      };
      if (item.type !== 'zone' || index > 0) return [base];
      return [base, ...WORKBENCH_TABS.filter((tab) => tab !== 'dns').map((tab): PaletteItem => ({
        id: `zone-tab:${zoneId}:${tab}`, title: `${item.title} › ${t('tab_' + tab)}`, description: t('cmdZoneTab'),
        icon: icon(WORKBENCH_TAB_ICONS[tab]), href: zoneHref(zoneId, tab), run: () => openZone(zoneId, { tab }),
      }))];
    }
    const account = item.cfAccountId ?? '';
    return [{
      id: item.type + ':' + item.id, title: item.title, description: item.subtitle, icon: icon(BuildingsIcon),
      href: '/?' + new URLSearchParams({ account }), run: () => void navigate({ to: '/', search: { account } }),
    }];
  });

  /* ---- Recently opened ---- */
  const recentItems: PaletteItem[] = recent
    .filter((item) => item.zoneId !== contextZone?.cfZoneId && (!current || matches(needle, item.name)))
    .filter((item) => !assetItems.some((asset) => asset.id === 'zone:' + item.zoneId || asset.title === item.name))
    .slice(0, current ? 3 : 5)
    .map((item) => ({
      id: 'recent:' + item.zoneId, title: item.name, description: t('ux_recentZone'), icon: icon(ClockCounterClockwiseIcon),
      href: zoneHref(item.zoneId, 'dns'), run: () => openZone(item.zoneId, { tab: 'dns' }),
    }));

  /* ---- Destinations ---- */
  const navItems: PaletteItem[] = NAV_GROUPS.flatMap((group) => group.items
    .filter((item) => !item.capability || can(user, item.capability))
    .filter((item) => !current || matches(needle, t(item.label), t(item.label, { lng: 'en' }), item.key, t(group.label ?? 'navg_overview')))
    .map((item): PaletteItem => {
      const key = goKeyFor(item.key);
      const search = item.key === 'reverseSearch' && current ? { q: current } : item.key === 'openapi' && current ? { q: current }
        : accountSearch(item.to, contextAccount);
      const query = new URLSearchParams(search).toString();
      return {
        id: 'nav:' + item.key, title: t(item.label), description: t(group.label ?? 'navg_overview'), icon: icon(NAV_ICONS[item.key]),
        keys: key ? 'G ' + key.toUpperCase() : undefined, href: item.to + (query ? '?' + query : ''),
        run: () => void navigate({ to: item.to, search: search as never }),
      };
    }));
  if (!current || matches(needle, t('approvalQueue'), 'approvals')) {
    navItems.push({
      id: 'nav:approvals', title: t('approvalQueue'), description: t('cmdApprovals'), icon: icon(SealCheckIcon),
      href: '/integrations/mcp?tab=approvals', run: () => void navigate({ to: '/integrations/mcp', search: { tab: 'approvals' } }),
    });
  }

  /* ---- Blueprints and API operations ---- */
  const blueprintItems: PaletteItem[] = current ? (blueprints.data?.blueprints ?? [])
    .filter((blueprint) => matches(needle, blueprint.name)).slice(0, 4)
    .map((blueprint) => ({
      id: 'bp:' + blueprint.id, title: blueprint.name, description: t('nav_blueprints'), icon: icon(NAV_ICONS.blueprints),
      href: '/blueprints?' + new URLSearchParams({ id: blueprint.id }), run: () => void navigate({ to: '/blueprints', search: { id: blueprint.id } }),
    })) : [];
  const operationItems: PaletteItem[] = (ready ? operations.data?.results ?? [] : []).map((op) => ({
    id: 'op:' + op.operationId, title: `${op.method} ${op.path}`, description: op.summary || op.operationId, icon: icon(NAV_ICONS.openapi),
    href: '/openapi?' + new URLSearchParams({ op: op.operationId }), run: () => void navigate({ to: '/openapi', search: { op: op.operationId, q: current } }),
  }));

  /* ---- Preferences ---- */
  const dark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const chinese = i18n.resolvedLanguage === 'zh-CN';
  const preferenceItems: PaletteItem[] = ([
    { id: 'pref:theme', title: t(dark ? 'ux_cmdThemeLight' : 'ux_cmdThemeDark'), icon: icon(dark ? SunIcon : MoonIcon), keywords: 'theme dark light 主题 深色 浅色', run: () => setTheme(dark ? 'light' : 'dark') },
    { id: 'pref:language', title: chinese ? 'Switch to English' : '切换到简体中文', icon: icon(TranslateIcon), keywords: 'language 语言 english 中文', run: () => void i18n.changeLanguage(chinese ? 'en' : 'zh-CN') },
    { id: 'pref:density', title: t(density === 'compact' ? 'ux_cmdDensityComfortable' : 'ux_cmdDensityCompact'), icon: icon(RowsIcon), keywords: 'density compact 密度 紧凑', run: () => setDensity(density === 'compact' ? 'comfortable' : 'compact') },
    { id: 'pref:shortcuts', title: t('ux_shortcuts'), icon: icon(KeyboardIcon), keys: '?', keywords: 'keyboard shortcuts help 快捷键 帮助', run: onShortcuts },
    { id: 'pref:logout', title: t('logout'), icon: icon(SignOutIcon), keywords: 'sign out logout 退出', run: onLogout },
  ] satisfies Array<PaletteItem & { keywords: string }>)
    .filter((item) => !current || matches(needle, item.title, item.keywords))
    .map(({ keywords: _keywords, ...item }) => ({ ...item, description: t('ux_pgPreferences') }));

  /* ---- Examples: teach the intents by letting the user run one ---- */
  const sample = contextZone ?? zoneList.find((zone) => zone.cfZoneId === recent[0]?.zoneId) ?? zoneList[0];
  const exampleItems: PaletteItem[] = current ? [] : [
    { text: '203.0.113.10', hint: t('ux_exampleReverse') },
    ...(sample ? [
      { text: contextZone ? 'a www 203.0.113.10 proxied' : `a www.${sample.name} 203.0.113.10`, hint: t('ux_exampleRecord') },
      { text: contextZone ? 'purge' : `purge ${sample.name}`, hint: t('ux_examplePurge') },
    ] : []),
  ].map((example, index) => ({
    id: 'example:' + index, title: example.text, description: example.hint, icon: icon(KeyboardIcon), stay: true, run: () => setInput(example.text),
  }));

  const groups: PaletteGroup[] = [
    { id: 'intents', label: t('ux_pgSuggested'), items: intents },
    { id: 'page', label: contextZone ? t('ux_pgPageZone', { zone: contextZone.name }) : t('ux_pgPage'), items: pageItems },
    { id: 'assets', label: t('ux_pgAssets'), items: assetItems },
    { id: 'recent', label: t('ux_pgRecent'), items: recentItems },
    { id: 'blueprints', label: t('nav_blueprints'), items: blueprintItems },
    { id: 'nav', label: t('ux_pgGo'), items: navItems },
    { id: 'operations', label: t('nav_openapi'), items: operationItems },
    { id: 'preferences', label: t('ux_pgPreferences'), items: preferenceItems },
    { id: 'examples', label: t('ux_pgExamples'), items: exampleItems },
  ].filter((group) => group.items.length > 0);
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);
  const loading = !!current && (!ready || results.isPending);

  function close() {
    setInput('');
    setQuery('');
    onClose();
  }

  function select(item: PaletteItem, newTab: boolean) {
    if (item.stay) { item.run(); return; }
    if (newTab && item.href) window.open(item.href, '_blank', 'noopener,noreferrer');
    else item.run();
    close();
  }

  return <CommandPalette.Root<PaletteGroup, PaletteItem>
    open={open}
    onOpenChange={(value) => { if (!value) close(); }}
    items={groups}
    value={input}
    onValueChange={setInput}
    itemToStringValue={(item) => ('title' in item ? (item as unknown as PaletteItem).title : item.label)}
    filter={() => true}
    getSelectableItems={(list) => list.flatMap((group) => group.items)}
    onSelect={(item, { newTab }) => select(item, newTab)}
  >
    <CommandPalette.Input autoFocus maxLength={200} aria-label={t('ux_palette')} placeholder={t('ux_palettePlaceholder')} />
    <CommandPalette.List>
      <CommandPalette.Results>
        {(group: PaletteGroup) => <CommandPalette.Group key={group.id} items={group.items}>
          <CommandPalette.GroupLabel>{group.label}</CommandPalette.GroupLabel>
          <CommandPalette.Items>
            {(item: PaletteItem) => <CommandPalette.Item key={item.id} value={item}
              onClick={(event) => select(item, event.metaKey || event.ctrlKey)}
              className="fh-palette-item group">
              <span className="fh-palette-icon">{item.icon}</span>
              <span className="fh-palette-title">{item.title}</span>
              {item.description && <span className="fh-palette-description">{item.description}</span>}
              {item.keys && <span className="fh-palette-keys">{item.keys.split(' ').map((key, index) => <kbd key={index}>{key}</kbd>)}</span>}
            </CommandPalette.Item>}
          </CommandPalette.Items>
        </CommandPalette.Group>}
      </CommandPalette.Results>
      {current && (loading
        ? !total && <CommandPalette.Loading>{t('loading')}</CommandPalette.Loading>
        : results.isError
          ? <ErrorNotice error={results.error} retry={() => void results.refetch()} />
          : !total && <CommandPalette.Empty>{t('ux_paletteEmpty', { query: current })}</CommandPalette.Empty>)}
    </CommandPalette.List>
    <CommandPalette.Footer>
      <span><kbd>↑</kbd> <kbd>↓</kbd> {t('searchNavigate')}</span>
      <span><kbd>↵</kbd> {t('ux_paletteRun')}</span>
      <span className="hidden sm:inline"><kbd>{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'}</kbd> <kbd>↵</kbd> {t('ux_paletteNewTab')}</span>
      <span><kbd>Esc</kbd> {t('searchClose')}</span>
    </CommandPalette.Footer>
  </CommandPalette.Root>;
}
