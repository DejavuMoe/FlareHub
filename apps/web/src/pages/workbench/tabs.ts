import type { ComponentType } from 'react';
import type { WorkbenchTab } from '../../lib/navigation';

type TabPanel = ComponentType<{ zoneId: string }>;

/**
 * Each workbench tab is its own chunk. The zone route starts loading the tab it opens on together with the page
 * itself rather than after it, and hovering a tab loads that one before it is clicked. `import()` is cached, so
 * calling a loader again costs nothing.
 */
export const tabLoaders: Record<WorkbenchTab, () => Promise<{ default: TabPanel }>> = {
  dns: () => import('./dns-tab').then((m) => ({ default: m.DnsTab })),
  ssl: () => import('./ssl-cache-tab').then((m) => ({ default: m.SslCacheTab })),
  settings: () => import('./settings-tab').then((m) => ({ default: m.SettingsTab })),
  rulesets: () => import('./rulesets-tab').then((m) => ({ default: m.RulesetsTab })),
  security: () => import('./security-tab').then((m) => ({ default: m.SecurityTab })),
  traffic: () => import('./traffic-tab').then((m) => ({ default: m.TrafficTab })),
  tweaks: () => import('./tweaks-tab').then((m) => ({ default: m.TweaksTab })),
  analytics: () => import('./analytics-tab').then((m) => ({ default: m.AnalyticsTab })),
  snapshots: () => import('./snapshots-tab').then((m) => ({ default: m.SnapshotsTab })),
  terraform: () => import('./terraform-tab').then((m) => ({ default: m.TerraformTab })),
};

/** Starts loading a tab's code. A failure is left for the tab itself to report when it renders. */
export function preloadTab(tab: WorkbenchTab) {
  tabLoaders[tab]().catch(() => undefined);
}
