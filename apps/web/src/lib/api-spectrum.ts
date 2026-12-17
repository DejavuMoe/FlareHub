/** Spectrum API client (/api/zones/:zoneId/spectrum): the zone's TCP/UDP applications and the protocols its plan offers. */
import type { SpectrumApp, SpectrumAppInput, SpectrumOverview, SpectrumProtocolPreset } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { SpectrumApp, SpectrumOverview, SpectrumProtocolPreset };

const base = (zoneId: string) => endpoint('/zones', zoneId) + '/spectrum';

export const spectrumKeys = {
  overview: (zoneId: string) => ['zone', zoneId, 'spectrum'] as const,
};

export const spectrumApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<SpectrumOverview>(base(zoneId), { signal }),
  create: (zoneId: string, input: SpectrumAppInput) => api<{ app: SpectrumApp }>(base(zoneId) + '/apps', { method: 'POST', body: input }),
  update: (zoneId: string, appId: string, input: SpectrumAppInput) =>
    api<{ app: SpectrumApp }>(endpoint(base(zoneId) + '/apps', appId), { method: 'PUT', body: input }),
  remove: (zoneId: string, appId: string) => api<void>(endpoint(base(zoneId) + '/apps', appId), { method: 'DELETE' }),
};
