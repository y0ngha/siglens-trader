import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockFmpGet = vi.fn();
vi.mock('../fmp-http', () => ({
    fmpGet: (...args: unknown[]) => mockFmpGet(...args),
}));

import { fetchAftermarketTrade, fetchLivePrice, fetchLivePriceDetail } from '../live-price';

describe('fetchLivePrice', () => {
    beforeEach(() => {
        mockFmpGet.mockReset();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('returns price from first quote on success', async () => {
        mockFmpGet.mockResolvedValue([{ symbol: 'AAPL', price: 185.5 }]);

        const result = await fetchLivePrice('AAPL');

        expect(result).toBe(185.5);
        expect(mockFmpGet).toHaveBeenCalledWith('quote', { symbol: 'AAPL' });
    });

    it('carries the session open/high/low and quote time only when readable', async () => {
        mockFmpGet.mockResolvedValueOnce([
            {
                symbol: 'NVDA',
                price: 100,
                previousClose: 98.5,
                open: 99,
                dayHigh: 101,
                dayLow: 97,
                timestamp: 1_797_956_337,
            },
        ]);
        expect(await fetchLivePriceDetail('NVDA')).toEqual({
            source: 'fmp_quote',
            price: 100,
            previousClose: 98.5,
            open: 99,
            dayHigh: 101,
            dayLow: 97,
            at: 1_797_956_337_000,
        });
        mockFmpGet.mockResolvedValueOnce([
            { symbol: 'NVDA', price: 100, open: 0, dayHigh: null, dayLow: 'x', timestamp: -1 },
        ]);
        expect(await fetchLivePriceDetail('NVDA')).toEqual({
            source: 'fmp_quote',
            price: 100,
            previousClose: null,
        });
    });

    it('carries previousClose when finite positive, null otherwise', async () => {
        mockFmpGet.mockResolvedValueOnce([{ symbol: 'NVDA', price: 100, previousClose: 98.5 }]);
        expect((await fetchLivePriceDetail('NVDA')).previousClose).toBe(98.5);
        mockFmpGet.mockResolvedValueOnce([{ symbol: 'NVDA', price: 100, previousClose: 0 }]);
        expect((await fetchLivePriceDetail('NVDA')).previousClose).toBeNull();
        mockFmpGet.mockResolvedValueOnce([{ symbol: 'NVDA', price: 100 }]);
        expect((await fetchLivePriceDetail('NVDA')).previousClose).toBeNull();
    });

    it('다른 심볼의 시세가 오면 거절한다. A의 가격으로 B를 손절할 수 없다', async () => {
        mockFmpGet.mockResolvedValue([{ symbol: 'MSFT', price: 400 }]);

        expect(await fetchLivePrice('AAPL')).toBeNull();
    });

    it('심볼 필드가 없으면 그대로 쓴다. 응답 형태 변화에 fail-open', async () => {
        mockFmpGet.mockResolvedValue([{ price: 185.5 }]);

        expect(await fetchLivePrice('AAPL')).toBe(185.5);
    });

    it('returns null when response array is empty', async () => {
        mockFmpGet.mockResolvedValue([]);

        const result = await fetchLivePrice('AAPL');

        expect(result).toBeNull();
    });

    it('returns null when price is not a number', async () => {
        mockFmpGet.mockResolvedValue([{ symbol: 'AAPL', price: 'N/A' }]);

        const result = await fetchLivePrice('AAPL');

        expect(result).toBeNull();
    });

    it('returns null when price is NaN', async () => {
        mockFmpGet.mockResolvedValue([{ symbol: 'AAPL', price: NaN }]);

        const result = await fetchLivePrice('AAPL');

        expect(result).toBeNull();
    });

    it('returns null when price is Infinity', async () => {
        mockFmpGet.mockResolvedValue([{ symbol: 'AAPL', price: Infinity }]);

        const result = await fetchLivePrice('AAPL');

        expect(result).toBeNull();
    });

    it('returns null when price is zero', async () => {
        mockFmpGet.mockResolvedValue([{ symbol: 'AAPL', price: 0 }]);

        const result = await fetchLivePrice('AAPL');

        expect(result).toBeNull();
    });

    it('returns null when price is negative', async () => {
        mockFmpGet.mockResolvedValue([{ symbol: 'AAPL', price: -10 }]);

        const result = await fetchLivePrice('AAPL');

        expect(result).toBeNull();
    });

    it('returns null on network error', async () => {
        mockFmpGet.mockRejectedValue(new Error('FMP quote 500'));

        const result = await fetchLivePrice('AAPL');

        expect(result).toBeNull();
    });

    it('returns null when quote object is missing price field', async () => {
        mockFmpGet.mockResolvedValue([{ symbol: 'AAPL' }]);

        const result = await fetchLivePrice('AAPL');

        expect(result).toBeNull();
    });

    it('returns diagnostic detail for request failures', async () => {
        mockFmpGet.mockRejectedValue(new Error('FMP quote 500'));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        const result = await fetchLivePriceDetail('AAPL');

        expect(result).toEqual({
            source: 'fmp_quote',
            price: null,
            reason: 'request_failed',
            error: 'FMP quote 500',
        });
        expect(warn).toHaveBeenCalledWith(
            '[live-price] price unavailable',
            expect.objectContaining({ symbol: 'AAPL', reason: 'request_failed' }),
        );
    });

    it('can suppress diagnostic warning logs', async () => {
        mockFmpGet.mockResolvedValue([]);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

        const result = await fetchLivePriceDetail('AAPL', { log: false });

        expect(result.reason).toBe('empty_response');
        expect(warn).not.toHaveBeenCalled();
    });
});

describe('fetchAftermarketTrade', () => {
    const session = { kind: 'after' as const, start: 1_000, end: 2_000 };
    const ask = (rows: unknown) => {
        mockFmpGet.mockResolvedValueOnce(rows);
        return fetchAftermarketTrade('laes', session);
    };

    it('그 장에서 난 마지막 체결의 가격과 시각을 준다', async () => {
        expect(
            await ask([{ symbol: 'LAES', price: 2.66, tradeSize: 400, timestamp: 1_500 }]),
        ).toEqual({ price: 2.66, volume: null, at: 1_500 });
        expect(mockFmpGet).toHaveBeenLastCalledWith('aftermarket-trade', { symbol: 'laes' });
    });

    it.each([
        ['앞 장의 체결', [{ symbol: 'LAES', price: 2.66, timestamp: 999 }]],
        ['다른 종목', [{ symbol: 'LAE', price: 2.66, timestamp: 1_500 }]],
        ['가격을 못 읽음', [{ symbol: 'LAES', price: 0, timestamp: 1_500 }]],
        ['시각이 없음', [{ symbol: 'LAES', price: 2.66 }]],
        ['체결 없음', []],
        ['목록이 아님', { message: 'x' }],
    ])('worst: %s: null', async (_name, rows) => {
        expect(await ask(rows)).toBeNull();
    });

    it('조회 실패는 던진다. 체결이 없는 것과 다르다', async () => {
        mockFmpGet.mockRejectedValueOnce(new Error('429'));
        await expect(fetchAftermarketTrade('LAES', session)).rejects.toThrow('429');
    });
});
