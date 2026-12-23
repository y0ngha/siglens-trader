import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { isLiveOrder } from '@/lib/trade';

const REFRESH_MS = 10_000;
/** 대기 주문이 있으면 더 자주 읽는다. 체결이 바로 보여야 한다. */
const LIVE_REFRESH_MS = 4000;
export const FIRST_PAGE = 30;

/** 내 수동 주문. 매매 화면(차트의 주문선, 매도 가능 수량)과 아래 목록이 같은 캐시를 쓴다. */
export function useManualOrders(limit = FIRST_PAGE) {
    return useQuery({
        queryKey: ['manual-orders', limit] as const,
        queryFn: ({ queryKey: [, qLimit], signal }) => api.getManualOrders(qLimit, signal),
        refetchInterval: (query) =>
            query.state.data?.some(isLiveOrder) ? LIVE_REFRESH_MS : REFRESH_MS,
        placeholderData: keepPreviousData,
    });
}
export function useConditions() {
    return useQuery({
        queryKey: ['conditions'],
        queryFn: ({ signal }) => api.getConditions(signal),
        // 증권사에 걸려 있으면 대기 주문과 같다.
        refetchInterval: (query) =>
            query.state.data?.some((c) => c.state === 'placed' || c.state === 'checking')
                ? LIVE_REFRESH_MS
                : REFRESH_MS,
    });
}
