import {
  BellIcon, CodeIcon, CubeIcon, GitDiffIcon, MagnifyingGlassIcon, PlugsConnectedIcon, ShareNetworkIcon, StackIcon,
} from '@phosphor-icons/react';

export const WORKBENCH_TABS = ['dns', 'ssl', 'rulesets', 'tweaks', 'analytics', 'snapshots', 'terraform'] as const;
export type WorkbenchTab = (typeof WORKBENCH_TABS)[number];

export function parseWorkbenchTab(value: unknown): WorkbenchTab | undefined {
  return WORKBENCH_TABS.find((tab) => tab === value);
}

/** Cross-account tools (left sidebar "Workspace" group, below Zones). */
export const workspacePages = [
  { to: '/dns/reverse-search', label: 'reverseSearch', icon: MagnifyingGlassIcon },
  { to: '/blueprints', label: 'blueprints', icon: StackIcon },
] as const;

export const DEV_TABS = ['workers', 'pages', 'kv', 'd1', 'r2'] as const;
export type DevTab = (typeof DEV_TABS)[number];
export const NETWORK_TABS = ['tunnels', 'email'] as const;
export type NetworkTab = (typeof NETWORK_TABS)[number];

/** V2 account-level products and configuration governance (left sidebar "Platform" group). */
export const platformPages = [
  { to: '/dev', label: 'devPlatform', icon: CubeIcon },
  { to: '/network', label: 'networkTunnels', icon: ShareNetworkIcon },
  { to: '/drift', label: 'driftDetection', icon: GitDiffIcon },
] as const;

/** Full API browser & AI gateway. */
export const integrationPages = [
  { to: '/openapi', label: 'openapi', icon: CodeIcon },
  { to: '/integrations/mcp', label: 'mcp', icon: PlugsConnectedIcon },
  { to: '/notifications', label: 'notifications', icon: BellIcon },
] as const;
