/**
 * Optimistic updates: the control shows the new state the moment it is used; the request follows. When the
 * request fails the previous state comes back and a toast says so.
 *
 *   const toggle = useMutation({
 *     mutationFn: (v: { id: string; enabled: boolean }) => api.update(v.id, { enabled: v.enabled }),
 *     ...optimistic<{ rules: Rule[] }, { id: string; enabled: boolean }>(key, (data, v) => ({
 *       ...data, rules: data.rules.map((rule) => rule.id === v.id ? { ...rule, enabled: v.enabled } : rule),
 *     })),
 *   });
 */
import type { QueryKey } from '@tanstack/react-query';
import i18next from 'i18next';
import { ApiError, queryClient } from './api';
import { notify } from './toast';

export function describeError(error: unknown) {
  if (error instanceof ApiError) return error.detail ?? error.code ?? String(error.status);
  return error instanceof Error ? error.message : undefined;
}

export function optimistic<TData, TVariables>(
  queryKey: QueryKey,
  update: (data: TData, variables: TVariables) => TData,
  /** `silent`: errors the caller reports itself (a dialog showing the mutation error), so no toast. */
  options: { invalidate?: QueryKey[]; failed?: string; silent?: (error: unknown) => boolean } = {},
) {
  return {
    onMutate: async (variables: TVariables) => {
      await queryClient.cancelQueries({ queryKey });
      const previous = queryClient.getQueryData<TData>(queryKey);
      if (previous !== undefined) queryClient.setQueryData<TData>(queryKey, update(previous, variables));
      return { previous };
    },
    onError: (error: unknown, _variables: TVariables, context: { previous: TData | undefined } | undefined) => {
      if (context?.previous !== undefined) queryClient.setQueryData(queryKey, context.previous);
      if (!options.silent?.(error)) notify.error(options.failed ?? i18next.t('ux_changeReverted'), describeError(error));
    },
    onSettled: () => {
      for (const key of [queryKey, ...(options.invalidate ?? [])]) void queryClient.invalidateQueries({ queryKey: key });
    },
  };
}
