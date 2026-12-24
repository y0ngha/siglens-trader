import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManualOrder, OutsideOrders } from '../api';
import { useAccountsFollowOrders } from '../useMyOrders';

const order = (over: Partial<ManualOrder> = {}): ManualOrder =>
    ({ id: 1, status: 'pending', filledQuantity: 0, resolvedAt: null, ...over }) as never;
const outside = (...orders: object[]): OutsideOrders =>
    ({ orders, reserved: [], failed: [] }) as never;

describe('useAccountsFollowOrders', () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());
    const start = (orders?: ManualOrder[], app?: OutsideOrders) => {
        const client = new QueryClient();
        const invalidate = vi.spyOn(client, 'invalidateQueries').mockResolvedValue();
        const wrapper = ({ children }: { children: ReactNode }) => (
            <QueryClientProvider client={client}>{children}</QueryClientProvider>
        );
        const hook = renderHook(
            (props: { orders?: ManualOrder[]; app?: OutsideOrders }) =>
                useAccountsFollowOrders(props.orders, props.app),
            { wrapper, initialProps: { orders, app } },
        );
        const reads = () => invalidate.mock.calls.length;
        const pass = (ms: number) => act(() => vi.advanceTimersByTime(ms));
        return { ...hook, invalidate, reads, pass };
    };

    it('worst: 체결을 보면 계좌를 바로 다시 읽는다. 잔고가 늦을 수 있어 조금 뒤에 한 번 더 읽는다', () => {
        const { rerender, reads, pass, invalidate } = start([order()], outside());
        pass(5000);
        expect(reads()).toBe(0);
        rerender({ orders: [order({ filledQuantity: 2 })], app: outside() });
        // 방금 시작한 조회가 있으면 그것을 쓴다. 계좌마다 증권사를 두 번씩 부르는 조회다.
        expect(invalidate.mock.calls).toEqual([
            [{ queryKey: ['accounts'] }, { cancelRefetch: false }],
        ]);
        pass(2900);
        expect(reads()).toBe(1);
        pass(200);
        expect(reads()).toBe(2);
        pass(10_000);
        expect(reads()).toBe(2);
    });

    it('같은 내용이면 다시 읽지 않는다. 목록은 몇 초마다 새 배열로 온다', () => {
        const { rerender, reads, pass } = start([order(), order({ id: 2 })], outside());
        rerender({ orders: [order({ id: 2 }), order()], app: outside() });
        pass(10_000);
        expect(reads()).toBe(0);
    });

    it('증권사 앱에서 낸 주문이 사라져도 그렇다', () => {
        const app = outside({ broker: 'toss', orderId: 'A', filledQuantity: 0 });
        const { rerender, reads, pass } = start([], app);
        rerender({ orders: [], app: outside() });
        pass(0);
        expect(reads()).toBe(1);
    });

    it('처음 읽은 것은 바뀐 것이 아니다. 아직 못 읽었거나 화면을 떠났으면 하지 않는다', () => {
        const { rerender, unmount, reads, pass } = start();
        rerender({ orders: [order()], app: undefined });
        rerender({ orders: [order()], app: outside() });
        pass(10_000);
        expect(reads()).toBe(0);
        rerender({ orders: [], app: outside() });
        unmount();
        pass(10_000);
        // 바뀐 그때의 한 번뿐이다.
        expect(reads()).toBe(1);
    });
});
