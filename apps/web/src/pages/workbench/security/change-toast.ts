import type { QueryKey } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { queryClient, snapshotsApi } from '../../../lib/api';
import { describeError } from '../../../lib/optimistic';
import { notify } from '../../../lib/toast';
import { notifyWithUndo } from '../../../lib/undo';

export const zoneSnapshotsKey = (zoneId: string) => ['zone', zoneId, 'snapshots'] as const;

/**
 * A Security tab change made at once: the toast's Undo rolls its snapshot back, then refreshes `refresh`.
 * A save that changed nothing says so instead.
 */
export function notifyChange(t: TFunction, message: string, result: { snapshotId: string | null; changed: boolean }, refresh: QueryKey[]) {
  const snapshotId = result.snapshotId;
  if (!result.changed || !snapshotId) {
    notify.success(result.changed ? message : t('rul_noChanges'));
    return;
  }
  notifyWithUndo(message, () => void snapshotsApi.rollback(snapshotId)
    .then(() => notify.info(t('waf_rolledBack')))
    .catch((error: unknown) => notify.error(t('waf_undoFailed'), describeError(error)))
    .finally(() => {
      for (const queryKey of refresh) void queryClient.invalidateQueries({ queryKey });
    }));
}
