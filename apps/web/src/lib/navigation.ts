import { CloudIcon, CodeIcon, PlugsConnectedIcon, ShieldCheckIcon, WrenchIcon } from '@phosphor-icons/react';

export const plannedPages = [
  { to: '/dns', label: 'dns', icon: CloudIcon },
  { to: '/rulesets', label: 'rulesets', icon: ShieldCheckIcon },
  { to: '/power-tweaks', label: 'tweaks', icon: WrenchIcon },
  { to: '/openapi', label: 'openapi', icon: CodeIcon },
  { to: '/integrations/mcp', label: 'mcp', icon: PlugsConnectedIcon },
] as const;
