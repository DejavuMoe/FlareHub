import {
  BellIcon, CodeIcon, MagnifyingGlassIcon, PlugsConnectedIcon, StackIcon,
} from '@phosphor-icons/react';

export const WORKBENCH_TABS = ['dns', 'ssl', 'rulesets', 'tweaks', 'analytics', 'snapshots'] as const;
export type WorkbenchTab = (typeof WORKBENCH_TABS)[number];

export function parseWorkbenchTab(value: unknown): WorkbenchTab | undefined {
  return WORKBENCH_TABS.find((tab) => tab === value);
}

/** Cross-account tools (left sidebar "Workspace" group, below Zones). */
export const workspacePages = [
  { to: '/dns/reverse-search', label: 'reverseSearch', icon: MagnifyingGlassIcon },
  { to: '/blueprints', label: 'blueprints', icon: StackIcon },
] as const;

/** Full API browser & AI gateway. */
export const integrationPages = [
  { to: '/openapi', label: 'openapi', icon: CodeIcon },
  { to: '/integrations/mcp', label: 'mcp', icon: PlugsConnectedIcon },
  { to: '/notifications', label: 'notifications', icon: BellIcon },
] as const;
