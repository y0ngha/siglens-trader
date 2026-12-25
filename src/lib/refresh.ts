import type { QueryClient } from '@tanstack/react-query';
import type { ConditionalOrder, ManualOrder, OutsideOrder, OutsideOrders } from '@/lib/api';
import { isLiveOrder } from '@/lib/trade';

/** 내가 바꾼 것이 보일 수 있는 조회 모두. 시세, 차트, 뉴스는 내가 무엇을 누르든 그대로다. */
const MINE = [
    'manual-orders',
    'conditions',
    'open-orders',
    'accounts',
    'positions',
    'status',
    'trades',
    'pending',
    'config',
] as const;
export type Mine = (typeof MINE)[number];
/** 사고팔거나, 걸고 고치고 취소하면 바뀌는 것. */
export const TRADING: readonly Mine[] = ['manual-orders', 'conditions', 'open-orders', 'accounts'];

/**
 * 무엇을 바꾼 뒤에 부른다. `now`는 바로 다시 읽고, 나머지는 묵은 것으로 적어 그 화면을 열 때 다시 읽게 한다. 적어 두지 않으면 방금 보던
 * 화면으로 돌아갔을 때 다음 차례(길면 1분)까지 바꾸기 전의 것이 보인다.
 */
export const refreshMine = (client: QueryClient, now: readonly Mine[]): Promise<unknown> =>
    Promise.all(
        MINE.map((key) =>
            client.invalidateQueries({
                queryKey: [key],
                refetchType: now.includes(key) ? 'active' : 'none',
            }),
        ),
    );

/**
 * 아래의 `put…`과 `drop…`은 서버가 답한 결과를 목록에 바로 넣는다. 다시 읽기만 기다리면 안 된다: 목록을 주기 전에 서버가 걸려 있는 주문을
 * 증권사에 하나씩 물어 몇 초가 걸리기도 하고, 그동안 "취소했습니다"라는 말 옆에 그 주문이 그대로 남는다. 넣은 뒤에 다시 읽은 것이 늘 이긴다.
 */

/** `replaced`의 자리에 `next`를 놓는다. 없던 것이면 맨 앞이다. 끝난 것은 되살리지 않는다: 그사이 다시 읽은 목록이 더 새것이다. */
function put<T extends { id: number; resolvedAt: string | null }>(
    list: T[],
    next: T,
    replaced: number,
    merge = (known: T): T => ({ ...known, ...next }),
): T[] {
    const known = list.find((o) => o.id === next.id);
    if (known?.resolvedAt && !next.resolvedAt) return list;
    const isHere = (o: T) => o.id === next.id || o.id === replaced;
    const at = Math.max(list.findIndex(isHere), 0);
    const rest = list.filter((o) => !isHere(o));
    return [...rest.slice(0, at), known ? merge(known) : next, ...rest.slice(at)];
}

/**
 * 목록이 이미 아는 주문이면, 끝났다는 답만 그대로 받는다. 살아 있다는 답은 더 옛것일 수 있다: 답이 끊긴 사이 목록이 먼저 체결을 알았으면
 * 되돌리면 안 된다. 수량과 앞 주문까지의 체결(`chainFilled`)이 한 순간의 것이고 목록보다 옛것이 아닐 때만 쓴다. 이 둘이 어긋난 줄을 보고
 * 수량을 고치면 그만큼을 더 사거나 판다.
 */
const mergeOrder =
    (next: ManualOrder) =>
    (known: ManualOrder): ManualOrder =>
        next.resolvedAt != null || (next.chainFilled ?? -1) >= (known.chainFilled ?? 0)
            ? { ...known, ...next }
            : known;

const changeOrders = (client: QueryClient, change: (list: ManualOrder[]) => ManualOrder[]) =>
    client.setQueriesData<ManualOrder[]>(
        { queryKey: ['manual-orders'] },
        (list) => list && change(list),
    );

/** 새로 냈거나 달라진 주문. 정정해 번호가 바뀌었으면 `replaced`가 앞 주문의 id다. */
export const putOrder = (client: QueryClient, order: ManualOrder, replaced = order.id) =>
    changeOrders(client, (list) => put(list, order, replaced, mergeOrder(order)));

/** 끝났는데 목록에는 남지 않는 주문(예약이 걸어 둔 지정가가 체결 없이 끝난 것). */
export const dropOrder = (client: QueryClient, id: number) =>
    changeOrders(client, (list) => list.filter((o) => o.id !== id));

/** 새로 걸었거나 고친 예약. */
export const putReservation = (client: QueryClient, reservation: ConditionalOrder) =>
    client.setQueryData<ConditionalOrder[]>(
        ['conditions'],
        (list) => list && put(list, reservation, reservation.id),
    );

/** 취소가 확정된 예약. 증권사에 걸어 둔 주문도 같이 지운다: 예약만 지우면 그 주문이 따로 한 줄로 나타난다. */
export function dropReservation(client: QueryClient, reservation: ConditionalOrder) {
    putReservation(client, { ...reservation, state: null });
    changeOrders(client, (list) =>
        list.filter((o) => o.conditionId !== reservation.id || !isLiveOrder(o)),
    );
}

/** 증권사 앱에서 낸 주문 가운데 취소가 확정된 것. */
export const dropOutside = (
    client: QueryClient,
    { broker, orderId }: Pick<OutsideOrder, 'broker' | 'orderId'>,
) =>
    client.setQueryData<OutsideOrders>(
        ['open-orders'],
        (data) =>
            data && {
                ...data,
                orders: data.orders.filter((o) => o.broker !== broker || o.orderId !== orderId),
            },
    );
