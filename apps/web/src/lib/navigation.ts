import {
  BellIcon, ChartLineIcon, ClockCounterClockwiseIcon, CpuIcon, FileCodeIcon, FingerprintIcon, GearSixIcon, GitDiffIcon,
  GlobeHemisphereWestIcon, GlobeSimpleIcon, KeyIcon, ListChecksIcon, LockKeyIcon, MagnifyingGlassIcon, RobotIcon,
  ShareNetworkIcon, ShieldCheckIcon, SlidersHorizontalIcon, StackIcon, TerminalWindowIcon, UsersThreeIcon,
  type Icon,
} from '@phosphor-icons/react';

export const WORKBENCH_TABS = ['dns', 'ssl', 'settings', 'rulesets', 'tweaks', 'analytics', 'snapshots', 'terraform'] as const;
export type WorkbenchTab = (typeof WORKBENCH_TABS)[number];

export function parseWorkbenchTab(value: unknown): WorkbenchTab | undefined {
  return WORKBENCH_TABS.find((tab) => tab === value);
}

/**
 * One semantic icon per destination, shared by the sidebar, the command palette and page chrome.
 * Rendered with `weight="regular"`: 16px in navigation, 15px inside buttons.
 */
export const NAV_ICONS = {
  zones: GlobeSimpleIcon,
  reverseSearch: MagnifyingGlassIcon,
  blueprints: StackIcon,
  devPlatform: CpuIcon,
  networkTunnels: ShareNetworkIcon,
  driftDetection: GitDiffIcon,
  openapi: TerminalWindowIcon,
  mcp: RobotIcon,
  notifications: BellIcon,
  credentials: KeyIcon,
  rbac: UsersThreeIcon,
  audit: ListChecksIcon,
  security: FingerprintIcon,
} satisfies Record<string, Icon>;

export const WORKBENCH_TAB_ICONS: Record<WorkbenchTab, Icon> = {
  dns: GlobeHemisphereWestIcon,
  ssl: LockKeyIcon,
  settings: GearSixIcon,
  rulesets: ShieldCheckIcon,
  tweaks: SlidersHorizontalIcon,
  analytics: ChartLineIcon,
  snapshots: ClockCounterClockwiseIcon,
  terraform: FileCodeIcon,
};

/** Cross-account tools (left sidebar "Workspace" group, below Zones). */
export const workspacePages = [
  { to: '/dns/reverse-search', label: 'reverseSearch', icon: NAV_ICONS.reverseSearch },
  { to: '/blueprints', label: 'blueprints', icon: NAV_ICONS.blueprints },
] as const;

/** Generic search params shared by resource pages: selected account, selected item, sub-view and a filter. */
export interface ResourceSearch {
  account?: string;
  item?: string;
  view?: string;
  q?: string;
}

export function parseResourceSearch(search: Record<string, unknown>): ResourceSearch {
  const str = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  return { account: str(search.account), item: str(search.item), view: str(search.view), q: str(search.q) };
}

export const DEV_TABS = ['workers', 'pages', 'kv', 'd1', 'r2'] as const;
export type DevTab = (typeof DEV_TABS)[number];
export const NETWORK_TABS = ['tunnels', 'email'] as const;
export type NetworkTab = (typeof NETWORK_TABS)[number];

/** V2 account-level products and configuration governance (left sidebar "Platform" group). */
export const platformPages = [
  { to: '/dev', label: 'devPlatform', icon: NAV_ICONS.devPlatform },
  { to: '/network', label: 'networkTunnels', icon: NAV_ICONS.networkTunnels },
  { to: '/drift', label: 'driftDetection', icon: NAV_ICONS.driftDetection },
] as const;

/** Full API browser & AI gateway. */
export const integrationPages = [
  { to: '/openapi', label: 'openapi', icon: NAV_ICONS.openapi },
  { to: '/integrations/mcp', label: 'mcp', icon: NAV_ICONS.mcp },
  { to: '/notifications', label: 'notifications', icon: NAV_ICONS.notifications },
] as const;
