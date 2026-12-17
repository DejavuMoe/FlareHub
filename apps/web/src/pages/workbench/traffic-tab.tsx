import { getRouteApi, useNavigate } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Segmented } from '../../components/workbench-ui';
import { HealthChecksView } from './traffic/health-checks-view';
import { LoadBalancingView } from './traffic/load-balancing-view';
import { SpectrumView } from './traffic/spectrum-view';
import { WaitingRoomView } from './traffic/waiting-room-view';
import { ZarazView } from './traffic/zaraz-view';

const route = getRouteApi('/_app/zones/$zoneId');

const TRAFFIC_VIEWS = ['load-balancing', 'health-checks', 'waiting-room', 'spectrum', 'zaraz'] as const;
type TrafficView = (typeof TRAFFIC_VIEWS)[number];

const VIEW_PANELS: Record<TrafficView, (props: { zoneId: string }) => ReactNode> = {
  'load-balancing': LoadBalancingView,
  'health-checks': HealthChecksView,
  'waiting-room': WaitingRoomView,
  spectrum: SpectrumView,
  zaraz: ZarazView,
};

/** Zone "Traffic" tab. `view` = section; each section is its own component under ./traffic/. */
export function TrafficTab({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = useNavigate();
  const view: TrafficView = TRAFFIC_VIEWS.find((value) => value === search.view) ?? TRAFFIC_VIEWS[0];
  // Each section keeps its own place: the other section's open item and filters do not carry over.
  const setView = (next: TrafficView) => void navigate({
    to: '/zones/$zoneId', params: { zoneId },
    search: (prev) => ({ ...prev, tab: 'traffic' as const, view: next === TRAFFIC_VIEWS[0] ? undefined : next, item: undefined, q: undefined, status: undefined, range: undefined, sort: undefined }),
    replace: true,
  });
  const Panel = VIEW_PANELS[view];
  return <div className="grid gap-4">
    <Segmented label={t('tab_traffic')} value={view} onChange={setView} size="base" className="justify-self-start"
      options={TRAFFIC_VIEWS.map((value) => ({ value, label: t('trf_view_' + value) }))} />
    <Panel zoneId={zoneId} />
  </div>;
}
