import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockTossFetch = vi.fn();
vi.mock('../client', () => ({
    tossFetch: (...args: unknown[]) => mockTossFetch(...args),
    TossApiError: class extends Error {
        constructor(
            public code: string,
            message: string,
            public status: number,
        ) {
            super(message);
        }
    },
}));

describe('account', () => {
    beforeEach(() => {
        vi.resetModules();
        mockTossFetch.mockReset();
    });

    it('getHoldings: HoldingsItem을 number로 정규화', async () => {
        mockTossFetch.mockResolvedValueOnce({
            items: [
                {
                    symbol: 'IONQ',
                    name: '아이온큐',
                    marketCountry: 'US',
                    currency: 'USD',
                    quantity: '0.013315',
                    lastPrice: '59.07',
                    averagePurchasePrice: '43.404581',
                    profitLoss: { amount: '0.208585' },
                },
            ],
        });
        const { getHoldings } = await import('../account');
        const holdings = await getHoldings();
        expect(holdings).toEqual([
            {
                symbol: 'IONQ',
                quantity: 0.013315,
                avgPrice: 43.404581,
                currentPrice: 59.07,
                pnl: 0.208585,
                marketCountry: 'US',
                currency: 'USD',
            },
        ]);
        expect(mockTossFetch).toHaveBeenCalledWith('GET', '/api/v1/holdings', { account: true });
    });

    it('getHoldings: 빈 보유 시 빈 배열', async () => {
        mockTossFetch.mockResolvedValueOnce({ items: [] });
        const { getHoldings } = await import('../account');
        expect(await getHoldings()).toEqual([]);
    });

    it('worst: getHoldings items 누락 시 빈 배열', async () => {
        mockTossFetch.mockResolvedValueOnce({});
        const { getHoldings } = await import('../account');
        expect(await getHoldings()).toEqual([]);
    });

    it('worst: getHoldings profitLoss 누락 시 pnl 0', async () => {
        mockTossFetch.mockResolvedValueOnce({
            items: [
                {
                    symbol: 'AAPL',
                    name: 'A',
                    marketCountry: 'US',
                    currency: 'USD',
                    quantity: '1',
                    lastPrice: '2',
                    averagePurchasePrice: '1',
                },
            ],
        });
        const { getHoldings } = await import('../account');
        const h = await getHoldings();
        expect(h[0].pnl).toBe(0);
    });

    it('getBuyingPower: USD 매수가능액 number 반환', async () => {
        mockTossFetch.mockResolvedValueOnce({ currency: 'USD', cashBuyingPower: '1131.38' });
        const { getBuyingPower } = await import('../account');
        expect(await getBuyingPower('USD')).toBe(1131.38);
        expect(mockTossFetch).toHaveBeenCalledWith('GET', '/api/v1/buying-power', {
            account: true,
            query: { currency: 'USD' },
        });
    });

    it('worst: getBuyingPower 값이 비정상이거나 없으면 throw: 0으로 읽으면 한도가 줄어든다', async () => {
        const { getBuyingPower } = await import('../account');
        mockTossFetch.mockResolvedValueOnce({ currency: 'USD', cashBuyingPower: 'abc' });
        await expect(getBuyingPower('USD')).rejects.toThrow('unreadable');
        mockTossFetch.mockResolvedValueOnce({ currency: 'USD' });
        await expect(getBuyingPower('USD')).rejects.toThrow('unreadable');
        mockTossFetch.mockResolvedValueOnce({ currency: 'USD', cashBuyingPower: '-5' });
        await expect(getBuyingPower('USD')).rejects.toThrow('unreadable');
    });

    it('edge: getBuyingPower 명시적 "0"은 정상 값', async () => {
        mockTossFetch.mockResolvedValueOnce({ currency: 'USD', cashBuyingPower: '0' });
        const { getBuyingPower } = await import('../account');
        expect(await getBuyingPower('USD')).toBe(0);
    });

    it('getSellableQuantity: number 반환', async () => {
        mockTossFetch.mockResolvedValueOnce({ sellableQuantity: '100' });
        const { getSellableQuantity } = await import('../account');
        expect(await getSellableQuantity('AAPL')).toBe(100);
        expect(mockTossFetch).toHaveBeenCalledWith('GET', '/api/v1/sellable-quantity', {
            account: true,
            query: { symbol: 'AAPL' },
        });
    });

    it('worst: getSellableQuantity 값 누락 시 null: 0("못 판다")과 구분한다', async () => {
        mockTossFetch.mockResolvedValueOnce({});
        const { getSellableQuantity } = await import('../account');
        // 0을 돌려주면 호출부가 "매도 가능 수량 0"으로 읽어 청산을 조용히 건너뛴다.
        // 읽을 수 없다는 사실은 null로 말해야 가드가 꺼진다(청산 fail-open).
        expect(await getSellableQuantity('AAPL')).toBeNull();
    });

    it('cancelOrder: POST cancel 경로 호출', async () => {
        mockTossFetch.mockResolvedValueOnce({ orderId: 'o1' });
        const { cancelOrder } = await import('../account');
        await cancelOrder('o1');
        expect(mockTossFetch).toHaveBeenCalledWith('POST', '/api/v1/orders/o1/cancel', {
            account: true,
        });
    });

    it.each([
        [
            '처음 보낸 취소에 바로 "이미 취소됐다": 토스 앱에서 거둔 것이다',
            'already-canceled',
            409,
            false,
        ],
        [
            '다시 보낸 끝의 "이미 취소됐다": 앞의 우리 요청이 한 것일 수 있다',
            'already-canceled',
            409,
            true,
        ],
        ['호출 한도에만 걸렸다: 취소되지 않았다', 'rate-limit-exceeded', 429, false],
        [
            '처리 중이라던 것을 다시 보내다 한도에 걸렸다: 취소됐을 수 있다',
            'rate-limit-exceeded',
            429,
            true,
        ],
    ])('worst: 취소의 거절과 모름을 가른다. %s', async (_name, code, status, mayHaveRun) => {
        const { TossApiError } = await import('../client');
        const { UnknownOutcomeError } = await import('../../types');
        const answer = Object.assign(new TossApiError(code, '취소 실패', status), { mayHaveRun });
        mockTossFetch.mockRejectedValueOnce(answer);
        const { cancelOrder } = await import('../account');
        const thrown = await cancelOrder('o1').catch((e: unknown) => e);
        expect(thrown instanceof UnknownOutcomeError).toBe(mayHaveRun);
    });

    it('worst: cancelOrder 에러 전파', async () => {
        mockTossFetch.mockRejectedValueOnce(new Error('cancel failed'));
        const { cancelOrder } = await import('../account');
        await expect(cancelOrder('o1')).rejects.toThrow('cancel failed');
    });

    it('isUsMarketOpen: 미국 동부 날짜를 date로 넘기고, 정규장 세션 있으면 true', async () => {
        mockTossFetch.mockResolvedValueOnce({
            today: { date: '2026-06-11', regularMarket: { start: 'x' } },
        });
        const { isUsMarketOpen } = await import('../account');
        expect(await isUsMarketOpen('2026-06-11')).toBe(true);
        expect(mockTossFetch).toHaveBeenCalledWith('GET', '/api/v1/market-calendar/US', {
            query: { date: '2026-06-11' },
        });
    });

    it('worst: 휴장(regularMarket null)이면 false', async () => {
        mockTossFetch.mockResolvedValueOnce({ today: { date: '2026-06-11', regularMarket: null } });
        const { isUsMarketOpen } = await import('../account');
        expect(await isUsMarketOpen('2026-06-11')).toBe(false);
    });

    it('worst: today.date가 요청 날짜와 다르면 throw (금요일 판단 틱에 토요일을 받는 경우)', async () => {
        mockTossFetch.mockResolvedValueOnce({ today: { date: '2026-10-03', regularMarket: null } });
        const { isUsMarketOpen } = await import('../account');
        await expect(isUsMarketOpen('2026-10-02')).rejects.toThrow(/date mismatch/);
    });

    it('worst: today는 있는데 today.date가 없으면 throw (어느 날의 세션인지 모름 → 조회 실패로 처리)', async () => {
        mockTossFetch.mockResolvedValueOnce({ today: { regularMarket: { start: 'x' } } });
        const { isUsMarketOpen } = await import('../account');
        await expect(isUsMarketOpen('2026-10-02')).rejects.toThrow(/date mismatch/);
    });

    it('worst: today 누락 시 false (보수적)', async () => {
        mockTossFetch.mockResolvedValueOnce({});
        const { isUsMarketOpen } = await import('../account');
        expect(await isUsMarketOpen('2026-06-11')).toBe(false);
    });
});
