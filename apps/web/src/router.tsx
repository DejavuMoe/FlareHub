import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Link, Navigate, Outlet, createRootRoute, createRoute, createRouter, lazyRouteComponent, redirect } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { ErrorNotice, Loading } from './components/ui';
import { AuthPage, useAuth, usePrincipal } from './pages/auth';
import { hasCapability } from './lib/api';
import {
  DEV_TABS, NETWORK_TABS, parseResourceSearch, parseWorkbenchTab, type DevTab, type NetworkTab, type ResourceSearch, type WorkbenchTab,
} from './lib/navigation';
import type { Capability } from '@flarehub/shared';
import { Suspense, lazy, type ReactNode } from 'react';

function NotFound() {
  const { t } = useTranslation();
  return <main className="grid gap-3 p-6">
    <h1 className="text-xl font-semibold">{t('notFound')}</h1>
    <Link to="/" search={{}} className="text-kumo-link underline">{t('backToZones')}</Link>
  </main>;
}

function RouteError({ reset }: { reset: () => void }) {
  const { t } = useTranslation();
  return <main className="mx-auto max-w-lg p-6">
    <Banner role="alert" variant="error" description={t('serverError')}
      action={<Button size="sm" onClick={reset}>{t('retry')}</Button>} />
  </main>;
}

const root = createRootRoute({ component: Outlet, notFoundComponent: NotFound });
const Shell = lazy(() => import('./components/shell').then((module) => ({ default: module.Shell })));

function ProtectedShell() {
  const auth = useAuth();
  if (auth.isPending) return <Loading />;
  if (auth.isError) return <main className="mx-auto max-w-lg p-6">
    <ErrorNotice error={auth.error} retry={() => void auth.refetch()} />
  </main>;
  if (auth.data.needsBootstrap) return <Navigate to="/setup" replace />;
  if (!auth.data.authenticated || !auth.data.user) return <Navigate to="/login" replace />;
  return <Suspense fallback={<Loading />}>
    <Shell user={auth.data.user} key={auth.data.user.userId} />
  </Suspense>;
}

function Require({ capability, children }: { capability: Capability; children: ReactNode }) {
  const { t } = useTranslation();
  const user = usePrincipal();
  if (!hasCapability(user, capability)) return <Banner variant="error" description={t('forbidden')} />;
  return children;
}

const authLayout = createRoute({ getParentRoute: () => root, id: '_app', component: ProtectedShell });
const CredentialsPage = lazyRouteComponent(() => import('./pages/credentials'), 'CredentialsPage');
const RbacPage = lazyRouteComponent(() => import('./pages/rbac'), 'RbacPage');
const zones = createRoute({
  getParentRoute: () => authLayout,
  path: '/',
  validateSearch: (search: Record<string, unknown>): { zone?: string; account?: string } => ({
    zone: typeof search.zone === 'string' ? search.zone : undefined,
    account: typeof search.account === 'string' ? search.account : undefined,
  }),
  component: lazyRouteComponent(() => import('./pages/zones'), 'ZonesPage'),
});
const credentials = createRoute({
  getParentRoute: () => authLayout,
  path: '/credentials',
  component: () => <Require capability="credential:manage"><CredentialsPage /></Require>,
});
const rbac = createRoute({
  getParentRoute: () => authLayout,
  path: '/rbac',
  component: () => <Require capability="system:admin"><RbacPage /></Require>,
});
const audit = createRoute({
  getParentRoute: () => authLayout,
  path: '/audit',
  component: lazyRouteComponent(() => import('./pages/audit'), 'AuditPage'),
});
const security = createRoute({
  getParentRoute: () => authLayout,
  path: '/settings/security',
  component: lazyRouteComponent(() => import('./pages/security'), 'SecurityPage'),
});
const setup = createRoute({ getParentRoute: () => root, path: '/setup', component: () => <AuthPage setup /> });
const login = createRoute({ getParentRoute: () => root, path: '/login', component: AuthPage });

const str = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

const zoneWorkbench = createRoute({
  getParentRoute: () => authLayout,
  path: '/zones/$zoneId',
  validateSearch: (search: Record<string, unknown>): { tab?: WorkbenchTab; view?: string; item?: string } => ({
    tab: parseWorkbenchTab(search.tab), view: str(search.view), item: str(search.item),
  }),
  component: lazyRouteComponent(() => import('./pages/zone-workbench'), 'ZoneWorkbenchPage'),
});
const reverseSearch = createRoute({
  getParentRoute: () => authLayout,
  path: '/dns/reverse-search',
  validateSearch: (search: Record<string, unknown>): { q?: string; mode?: 'exact' | 'contains' } => ({
    q: str(search.q),
    mode: search.mode === 'exact' || search.mode === 'contains' ? search.mode : undefined,
  }),
  component: lazyRouteComponent(() => import('./pages/dns-reverse-search'), 'DnsReverseSearchPage'),
});
const blueprints = createRoute({
  getParentRoute: () => authLayout,
  path: '/blueprints',
  validateSearch: (search: Record<string, unknown>): { id?: string; job?: string } => ({ id: str(search.id), job: str(search.job) }),
  component: lazyRouteComponent(() => import('./pages/blueprints'), 'BlueprintsPage'),
});
const OpenApiPage = lazyRouteComponent(() => import('./pages/openapi'), 'OpenApiPage');
const openapi = createRoute({
  getParentRoute: () => authLayout,
  path: '/openapi',
  validateSearch: (search: Record<string, unknown>): { q?: string; op?: string } => ({ q: str(search.q), op: str(search.op) }),
  component: () => <Require capability="openapi:read"><OpenApiPage /></Require>,
});
/** Not `/mcp`: the server reserves `/mcp` and `/mcp/*` for the MCP gateway itself. */
const mcp = createRoute({
  getParentRoute: () => authLayout,
  path: '/integrations/mcp',
  validateSearch: (search: Record<string, unknown>): { tab?: 'tokens' | 'approvals'; approval?: string } => ({
    tab: search.tab === 'approvals' || search.tab === 'tokens' ? search.tab : undefined,
    approval: str(search.approval),
  }),
  component: lazyRouteComponent(() => import('./pages/mcp'), 'McpPage'),
});
/** Deep link used by approval notifications (`/approvals/:id`). */
const approvalLink = createRoute({
  getParentRoute: () => authLayout,
  path: '/approvals/$approvalId',
  beforeLoad: ({ params }) => {
    throw redirect({ to: '/integrations/mcp', search: { tab: 'approvals', approval: params.approvalId }, replace: true });
  },
});
const notifications = createRoute({
  getParentRoute: () => authLayout,
  path: '/notifications',
  component: lazyRouteComponent(() => import('./pages/notifications'), 'NotificationsPage'),
});
// Account-level products: one page each (search: account, item, view, q).
const resourceSearch = (search: Record<string, unknown>): ResourceSearch => parseResourceSearch(search);
const workers = createRoute({
  getParentRoute: () => authLayout,
  path: '/workers',
  validateSearch: resourceSearch,
  component: lazyRouteComponent(() => import('./pages/workers'), 'WorkersPage'),
});
const pagesProjects = createRoute({
  getParentRoute: () => authLayout,
  path: '/pages',
  validateSearch: resourceSearch,
  component: lazyRouteComponent(() => import('./pages/pages-projects'), 'PagesPage'),
});
const kv = createRoute({
  getParentRoute: () => authLayout,
  path: '/kv',
  validateSearch: resourceSearch,
  component: lazyRouteComponent(() => import('./pages/kv'), 'KvPage'),
});
const d1 = createRoute({
  getParentRoute: () => authLayout,
  path: '/d1',
  validateSearch: resourceSearch,
  component: lazyRouteComponent(() => import('./pages/d1'), 'D1Page'),
});
const r2 = createRoute({
  getParentRoute: () => authLayout,
  path: '/r2',
  validateSearch: resourceSearch,
  component: lazyRouteComponent(() => import('./pages/r2'), 'R2Page'),
});
const tunnels = createRoute({
  getParentRoute: () => authLayout,
  path: '/tunnels',
  validateSearch: resourceSearch,
  component: lazyRouteComponent(() => import('./pages/tunnels'), 'TunnelsPage'),
});
const emailRouting = createRoute({
  getParentRoute: () => authLayout,
  path: '/email-routing',
  validateSearch: (search: Record<string, unknown>): { zone?: string; view?: string; item?: string } => ({
    zone: str(search.zone), view: str(search.view), item: str(search.item),
  }),
  component: lazyRouteComponent(() => import('./pages/email-routing'), 'EmailRoutingPage'),
});
// V2: Developer Platform, Network & Tunnels, Drift detection
const devPlatform = createRoute({
  getParentRoute: () => authLayout,
  path: '/dev',
  validateSearch: (search: Record<string, unknown>): { account?: string; tab?: DevTab } => ({
    account: str(search.account),
    tab: DEV_TABS.find((tab) => tab === search.tab),
  }),
  component: lazyRouteComponent(() => import('./pages/dev-platform'), 'DevPlatformPage'),
});
const network = createRoute({
  getParentRoute: () => authLayout,
  path: '/network',
  validateSearch: (search: Record<string, unknown>): { account?: string; zone?: string; tab?: NetworkTab } => ({
    account: str(search.account),
    zone: str(search.zone),
    tab: NETWORK_TABS.find((tab) => tab === search.tab),
  }),
  component: lazyRouteComponent(() => import('./pages/network'), 'NetworkPage'),
});
const drift = createRoute({
  getParentRoute: () => authLayout,
  path: '/drift',
  component: lazyRouteComponent(() => import('./pages/drift'), 'DriftPage'),
});
/** V0 placeholder paths now live elsewhere. */
const legacy = ([
  ['/dns', '/dns/reverse-search'], ['/rulesets', '/'], ['/power-tweaks', '/blueprints'], ['/zones', '/'],
] as const).map(([from, to]) => createRoute({
  getParentRoute: () => authLayout,
  path: from,
  beforeLoad: () => {
    throw redirect({ to, replace: true });
  },
}));

const routeTree = root.addChildren([
  setup, login, authLayout.addChildren([
    zones, credentials, rbac, audit, security, zoneWorkbench, reverseSearch, blueprints, openapi, mcp, approvalLink,
    notifications, workers, pagesProjects, kv, d1, r2, tunnels, emailRouting, devPlatform, network, drift, ...legacy,
  ]),
]);

export const router = createRouter({
  routeTree,
  defaultPendingComponent: Loading,
  defaultErrorComponent: RouteError,
  // Show the pending UI only for slow transitions, and keep it long enough not to flash.
  defaultPendingMs: 400,
  defaultPendingMinMs: 300,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
