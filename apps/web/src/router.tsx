import { Banner } from '@cloudflare/kumo/components/banner';
import { Button } from '@cloudflare/kumo/components/button';
import { Link, Navigate, Outlet, createRootRoute, createRoute, createRouter, lazyRouteComponent } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { ErrorNotice, Loading, PageHeading } from './components/ui';
import { AuthPage, useAuth, usePrincipal } from './pages/auth';
import { hasCapability } from './lib/api';
import { plannedPages } from './lib/navigation';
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

function PlannedPage({ label }: { label: string }) {
  const { t } = useTranslation();
  return <PageHeading title={t(label)} description={t('planned')} />;
}

const placeholders = plannedPages.map(({ to, label }) => createRoute({
  getParentRoute: () => authLayout,
  path: to,
  component: () => <PlannedPage label={label} />,
}));

const routeTree = root.addChildren([
  setup, login, authLayout.addChildren([zones, credentials, rbac, audit, security, ...placeholders]),
]);

export const router = createRouter({
  routeTree,
  defaultPendingComponent: Loading,
  defaultErrorComponent: RouteError,
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
