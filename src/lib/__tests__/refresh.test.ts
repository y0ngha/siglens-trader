import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConditionalOrder, ManualOrder, OutsideOrders } from '../api';
import {
    dropOutside,
    dropReservation,
    putOrder,
    putReservation,
    refreshMine,
    TRADING,
} from '../refresh';

const order = (id: number, over: Partial<ManualOrder> = {}): ManualOrder =>
    ({ id, status: 'pending', quantity: 5, filledQuantity: 0, resolvedAt: null, ...over }) as never;
const reservation = (id: number, over: Partial<ConditionalOrder> = {}): ConditionalOrder =>
    ({ id, status: 'active', state: 'placed', quantity: 3, resolvedAt: null, ...over }) as never;
const ENDED = { status: 'canceled', resolvedAt: '2026-12-22T15:01:00Z' };

let client: QueryClient;
beforeEach(() => {
    client = new QueryClient();
});
const orders = (limit = 30) => client.getQueryData<ManualOrder[]>(['manual-orders', limit]);
const seed = (...list: ManualOrder[]) => client.setQueryData(['manual-orders', 30], list);

describe('putOrder', () => {
    it('새 주문은 맨 앞에 넣는다. 읽어 둔 목록 모두에 넣고, 아직 읽지 않은 것은 만들지 않는다', () => {
        seed(order(1));
        client.setQueryData(['manual-orders', 200], [order(1), order(0, ENDED)]);
        putOrder(client, order(2));
        expect(orders()?.map((o) => o.id)).toEqual([2, 1]);
        expect(orders(200)?.map((o) => o.id)).toEqual([2, 1, 0]);
        const empty = new QueryClient();
        putOrder(empty, order(2));
        expect(empty.getQueriesData({ queryKey: ['manual-orders'] })).toEqual([]);
    });

    it('달라진 주문은 그 자리에서 바꾼다. 답에 없는 것(앞 주문까지의 체결)은 알던 대로 둔다', () => {
        seed(order(3), order(2, { chainFilled: 4 }), order(1));
        putOrder(client, order(2, ENDED));
        expect(orders()?.map((o) => o.id)).toEqual([3, 2, 1]);
        expect(orders()?.[1]).toMatchObject({ ...ENDED, chainFilled: 4 });
    });

    it('정정해 번호가 바뀌었으면 앞 주문의 자리에 놓는다. 그사이 목록이 새 주문을 이미 알아도 한 줄이다', () => {
        seed(order(3), order(1));
        putOrder(client, order(4, { limitPrice: '96' }), 1);
        expect(orders()?.map((o) => o.id)).toEqual([3, 4]);
        seed(order(4), order(3), order(1));
        putOrder(client, order(4), 1);
        expect(orders()?.map((o) => o.id)).toEqual([4, 3]);
    });

    it('worst: 답이 끊긴 사이 목록이 먼저 안 체결을 되돌리지 않는다. 수량과 체결이 어긋난 줄을 고치면 더 산다', () => {
        const known = order(1, { quantity: 10, filledQuantity: 3, chainFilled: 3 });
        seed(known);
        // 취소의 오류에 실린, 취소하기 전에 읽은 주문.
        putOrder(client, order(1, { quantity: 10, filledQuantity: 0 }));
        expect(orders()).toEqual([known]);
        // 정정의 답도 목록이 더 새것이면 버린다.
        const amended = order(2, { quantity: 7, chainFilled: 3, amending: false });
        seed(amended);
        putOrder(client, order(2, { quantity: 10, chainFilled: 0, amending: true }), 1);
        expect(orders()).toEqual([amended]);
        // 더 새것이면 수량과 체결을 함께 받는다.
        putOrder(client, order(2, { quantity: 5, chainFilled: 5, amending: false }), 1);
        expect(orders()).toEqual([expect.objectContaining({ quantity: 5, chainFilled: 5 })]);
    });

    it('worst: 늦게 온 답이 이미 끝난 주문을 되살리지 않는다', () => {
        seed(order(1, { status: 'filled', filledQuantity: 5, resolvedAt: ENDED.resolvedAt }));
        putOrder(client, order(1));
        expect(orders()?.[0]).toMatchObject({ status: 'filled', filledQuantity: 5 });
    });
});

describe('putReservation, dropReservation', () => {
    it('건 것은 넣고, 취소된 것은 증권사에 걸어 둔 주문까지 지운다. 이미 끝난 주문은 내역에 남는다', () => {
        client.setQueryData(['conditions'], [reservation(1)]);
        putReservation(client, reservation(2));
        const read = () => client.getQueryData<ConditionalOrder[]>(['conditions'])!;
        expect(read().map((r) => r.id)).toEqual([2, 1]);
        const mine = { conditionId: 1 };
        seed(
            order(9, mine),
            order(8, { conditionId: 2 }),
            order(7, { ...mine, ...ENDED }),
            order(6),
        );
        dropReservation(client, reservation(1, ENDED));
        expect(read()[1]).toMatchObject({ id: 1, status: 'canceled', state: null });
        expect(orders()?.map((o) => o.id)).toEqual([8, 7, 6]);
    });
});

describe('dropOutside', () => {
    it('그 계좌의 그 번호만 지운다. 못 읽은 증권사가 있다는 것은 남긴다', () => {
        const list = [
            { broker: 'toss', orderId: 'A' },
            { broker: 'meritz', orderId: 'A' },
        ];
        client.setQueryData(['open-orders'], { orders: list, reserved: [], failed: ['toss'] });
        dropOutside(client, { broker: 'toss', orderId: 'A' });
        expect(client.getQueryData<OutsideOrders>(['open-orders'])).toEqual({
            orders: [list[1]],
            reserved: [],
            failed: ['toss'],
        });
        const empty = new QueryClient();
        dropOutside(empty, { broker: 'toss', orderId: 'A' });
        expect(empty.getQueryData(['open-orders'])).toBeUndefined();
    });
});

describe('refreshMine', () => {
    it('고른 것은 바로 다시 읽고, 나머지는 묵은 것으로 적는다. 시세와 차트는 건드리지 않는다', async () => {
        const reads = { accounts: vi.fn(), status: vi.fn(), quote: vi.fn() };
        const stops = Object.entries(reads).map(([key, read]) =>
            new QueryObserver(client, {
                queryKey: [key],
                queryFn: async () => (read(), key),
                staleTime: Infinity,
            }).subscribe(() => {}),
        );
        client.setQueryData(['positions'], []);
        await vi.waitFor(() => expect(client.getQueryData(['quote'])).toBe('quote'));
        await refreshMine(client, TRADING);
        expect(reads.accounts).toHaveBeenCalledTimes(2);
        expect(reads.status).toHaveBeenCalledTimes(1);
        expect(reads.quote).toHaveBeenCalledTimes(1);
        const isOld = (key: string) => client.getQueryState([key])?.isInvalidated;
        // 지금 보고 있지 않은 화면의 것도 그렇다. 열 때 다시 읽는다.
        expect([isOld('status'), isOld('positions'), isOld('quote')]).toEqual([true, true, false]);
        stops.forEach((stop) => stop());
    });
});
