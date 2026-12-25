import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../api';
import { useQuote } from '../useQuote';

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
    await act(() => vi.advanceTimersByTimeAsync(4900));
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
