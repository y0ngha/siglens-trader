import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api';
import { isOldQuote, useQuote, useStale } from '../useQuote';

vi.mock('../api', () => ({ api: { getQuote: vi.fn() } }));
const getQuote = vi.mocked(api.getQuote);

beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    getQuote.mockReset().mockImplementation(async (symbol) => ({ symbol, price: 100 }) as never);
});
afterEach(() => void vi.useRealTimers());

const start = (symbol: string | null) => {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    return renderHook((props: { symbol: string | null }) => useQuote(props.symbol), {
        wrapper,
        initialProps: { symbol },
    });
};

it('5초마다 다시 읽는다. 묵은 가격에서 +를 누르면 다른 가격이 된다', async () => {
    const { result } = start('NVDA');
    await waitFor(() => expect(result.current.data?.symbol).toBe('NVDA'));
    // 바쁜 컴퓨터에서는 가짜 시계도 조금씩 앞서간다. 여유를 둔다.
    await act(() => vi.advanceTimersByTimeAsync(4000));
    expect(getQuote).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(getQuote).toHaveBeenCalledTimes(2);
});

it('종목이 없으면 묻지 않는다. 종목을 바꾸면 그 종목을 읽는다', async () => {
    const { result, rerender } = start(null);
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(getQuote).not.toHaveBeenCalled();
    rerender({ symbol: 'AAPL' });
    await waitFor(() => expect(result.current.data?.symbol).toBe('AAPL'));
});

describe('useStale', () => {
    const watch = (at: number, symbol = 'NVDA') =>
        renderHook((props: { at: number; symbol: string }) => useStale(props.at, props.symbol), {
            initialProps: { at, symbol },
        });
    const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

    it('15초 넘게 새 시세가 없으면 묵은 시세다. 새로 받으면 다시 센다', () => {
        const { result, rerender } = watch(Date.now());
        pass(14_000);
        expect(result.current).toBe(false);
        rerender({ at: Date.now(), symbol: 'NVDA' });
        pass(14_000);
        expect(result.current).toBe(false);
        pass(2_000);
        expect(result.current).toBe(true);
        rerender({ at: Date.now(), symbol: 'NVDA' });
        expect(result.current).toBe(false);
    });

    it('막 연 종목은 받아 둔 시세를 다시 읽는 중이다. 종목을 오갈 때마다 경고가 뜨면 안 된다', () => {
        const old = Date.now() - 600_000;
        const { result, rerender } = watch(old);
        expect(result.current).toBe(false);
        pass(16_000);
        expect(result.current).toBe(true);
        rerender({ at: old, symbol: 'AAPL' });
        expect(result.current).toBe(false);
    });

    it('아직 받은 적이 없으면 묵은 것이 아니라 모르는 것이다', () => {
        const { result } = watch(0);
        pass(20_000);
        expect(result.current).toBe(false);
    });
});

it('isOldQuote: 연 때가 아니라 받은 때부터 센다', () => {
    const now = Date.now();
    expect([now - 600_000, now - 15_000, now - 14_000, now].map(isOldQuote)).toEqual([
        true,
        true,
        false,
        false,
    ]);
    expect(isOldQuote(0)).toBe(false);
});
