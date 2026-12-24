import { useEffect, useRef } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type ManualOrder, type OutsideOrders } from '@/lib/api';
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
/** 증권사 앱에서 낸 미체결 주문과 예약주문. 이 앱의 장부에는 없어 증권사에 물어 온다. */
export function useOutsideOrders() {
    return useQuery({
        queryKey: ['open-orders'],
        queryFn: ({ signal }) => api.getOutsideOrders(signal),
        refetchInterval: (query) =>
            query.state.data?.orders.length ? LIVE_REFRESH_MS : REFRESH_MS,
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

/** 증권사의 잔고는 체결이나 취소보다 조금 늦게 바뀔 수 있다. 몇 초 뒤에 또 읽는다. */
const FOLLOW_MS = [0, 1500, 4000];
/**
 * 주문이 체결되거나 끝난 것을 보면 계좌를 다시 읽는다. 계좌는 주문보다 드물게 읽어, 그러지 않으면 대기에서 사라진 주문이 한동안 보유에도
 * 없다.
 */
export function useAccountsFollowOrders(
    orders: ManualOrder[] | undefined,
    outside: OutsideOrders | undefined,
) {
    const client = useQueryClient();
    const now =
        orders &&
        outside &&
        [
            ...orders.map((o) => `${o.id} ${o.filledQuantity} ${o.resolvedAt != null}`),
            ...outside.orders.map((o) => `${o.broker} ${o.orderId} ${o.filledQuantity}`),
        ]
            .sort()
            .join();
    const seen = useRef(now);
    useEffect(() => {
        const before = seen.current;
        if (now === undefined || before === now) return;
        seen.current = now;
        // 처음 읽은 것은 바뀐 것이 아니다.
        if (before === undefined) return;
        const timers = FOLLOW_MS.map((ms) =>
            setTimeout(() => void client.invalidateQueries({ queryKey: ['accounts'] }), ms),
        );
        return () => timers.forEach(clearTimeout);
    }, [client, now]);
}
