import { useMutation, useQueryClient } from '@tanstack/react-query';
import { refreshMine, type Mine } from '@/lib/refresh';

/**
 * Optimistic mutation helper.
 *
 * Applies `updater` to the cached query data immediately (before the request
 * resolves) so the UI reacts instantly, then rolls back on error and
 * re-syncs with the server on settle. This is the shared pattern for every
 * setting in the dashboard (watchlist, switches, alert dismiss, …) so they all
 * feel instant instead of waiting on a refetch. Not for orders: a row that
 * vanishes before the broker answers has to come back when it is refused.
 *
 * Say how it went in the `onSuccess`/`onError` given here, not in the ones given
 * to `.mutate(vars, { ... })`: those run for the latest call only, so a switch
 * that failed while the next one was being pressed would revert in silence.
 */
export function useOptimisticMutation<TVars, TCache, TData = unknown>({
    mutationFn,
    queryKey,
    also = [],
    updater,
    onSuccess,
    onError,
}: {
    mutationFn: (vars: TVars) => Promise<TData>;
    queryKey: [Mine];
    /** 같은 화면에서 이것과 함께 바뀌는 조회. */
    also?: readonly Mine[];
    updater: (previous: TCache | undefined, vars: TVars) => TCache | undefined;
    onSuccess?: (data: TData, vars: TVars) => void;
    onError?: (error: Error, vars: TVars) => void;
}) {
    const queryClient = useQueryClient();
    return useMutation<TData, Error, TVars, { previous: TCache | undefined }>({
        mutationFn,
        onMutate: async (vars) => {
            // Cancel in-flight refetches so they don't clobber the optimistic value.
            await queryClient.cancelQueries({ queryKey });
            const previous = queryClient.getQueryData<TCache>(queryKey);
            queryClient.setQueryData<TCache>(queryKey, (old) => updater(old, vars));
            return { previous };
        },
        onError: (error, vars, context) => {
            // Roll back to the snapshot captured in onMutate.
            queryClient.setQueryData<TCache>(queryKey, context?.previous);
            onError?.(error, vars);
        },
        onSuccess,
        onSettled: () => refreshMine(queryClient, [...queryKey, ...also]),
    });
}
