/** Zaraz API client (/api/zones/:zoneId/zaraz), read-only: the published configuration, the history and version diffs. */
import type { ZarazChange, ZarazDiff, ZarazHistoryEntry, ZarazOverview, ZarazTool, ZarazTrigger } from '@flarehub/shared';
import { api, endpoint } from './api';

export type { ZarazChange, ZarazDiff, ZarazHistoryEntry, ZarazOverview, ZarazTool, ZarazTrigger };

const base = (zoneId: string) => endpoint('/zones', zoneId) + '/zaraz';

export const zarazKeys = {
  overview: (zoneId: string) => ['zone', zoneId, 'zaraz'] as const,
  diff: (zoneId: string, from: number, to: number) => ['zone', zoneId, 'zaraz', 'diff', from, to] as const,
};

export const zarazApi = {
  overview: (zoneId: string, signal?: AbortSignal) => api<ZarazOverview>(base(zoneId), { signal }),
  diff: (zoneId: string, from: number, to: number, signal?: AbortSignal) => api<ZarazDiff>(`${base(zoneId)}/diff?from=${from}&to=${to}`, { signal }),
};
