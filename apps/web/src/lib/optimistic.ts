/**
 * Optimistic updates: the control shows the new state the moment it is used; the request follows. When the
 * request fails that one change comes back and a toast says so; other changes still in flight stay.
 *
 *   const toggle = useMutation(optimistic(rulesKey, (data: Rules, v: { id: string; enabled: boolean }) => ({
 *     ...data, rules: data.rules.map((rule) => rule.id === v.id ? { ...rule, enabled: v.enabled } : rule),
 *   }), {
 *     mutationFn: (v) => api.update(v.id, { enabled: v.enabled }),
 *     onSuccess: () => notify.success(…),
 *   }));
 *
 * The helper owns `onMutate`; the caller's `onError` and `onSettled` run after its own. The query (and
 * `invalidate`) is refetched once every optimistic change to it has settled. See `cache-overlay.ts`.
 */
import type { MutationFunctionContext, QueryKey, UseMutationOptions } from '@tanstack/react-query';
import i18next from 'i18next';
import { ApiError, cacheOverlay } from './api';
import type { OptimisticContext } from './cache-overlay';
import { notify } from './toast';

export function describeError(error: unknown) {
  if (error instanceof ApiError) return error.detail ?? error.code ?? String(error.status);
  return error instanceof Error ? error.message : undefined;
}

type OptimisticOptions<TResult, TVariables> = Omit<UseMutationOptions<TResult, Error, TVariables, OptimisticContext>, 'onMutate'> & {
  /** Queries refetched once the change has settled, besides the one it is drawn over. */
  invalidate?: QueryKey[];
  /** Toast title when the change is taken back. */
  failed?: string;
  /** Errors the caller reports itself (a dialog showing the mutation error), so no toast. */
  silent?: (error: unknown) => boolean;
};

export function optimistic<TData, TVariables, TResult>(
  queryKey: QueryKey,
  update: (data: TData, variables: TVariables) => TData,
  options: OptimisticOptions<TResult, TVariables>,
): UseMutationOptions<TResult, Error, TVariables, OptimisticContext> {
  const { invalidate, failed, silent, onError, onSettled, ...rest } = options;
  const callbacks = cacheOverlay.optimistic(queryKey, update, invalidate);
  return {
    ...rest,
    onMutate: (variables: TVariables) => callbacks.onMutate(variables),
    onError: (error: Error, variables: TVariables, context: OptimisticContext | undefined, mutation: MutationFunctionContext) => {
      if (!silent?.(error)) notify.error(failed ?? i18next.t('ux_changeReverted'), describeError(error));
      return onError?.(error, variables, context, mutation);
    },
    onSettled: (result: TResult | undefined, error: Error | null, variables: TVariables, context: OptimisticContext | undefined, mutation: MutationFunctionContext) => {
      callbacks.onSettled(error, context);
      return onSettled?.(result, error, variables, context, mutation);
    },
  };
}
