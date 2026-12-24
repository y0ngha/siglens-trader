import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { api } from '../api';

const mockFetch = vi.fn();

beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
});

function mockOk(data: unknown) {
    mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(data),
        text: () => Promise.resolve(JSON.stringify(data)),
    });
}

function mockError(status: number, body = 'error') {
    mockFetch.mockResolvedValueOnce({
        ok: false,
        status,
        text: () => Promise.resolve(body),
    });
}

describe('api', () => {
    describe('getStatus', () => {
        it('returns status response on success', async () => {
            const data = {
                running: true,
                tradingMode: 'DRY_RUN',
                activePositions: 2,
                todayTrades: 5,
            };
            mockOk(data);

            const result = await api.getStatus();

            expect(result).toEqual(data);
            expect(mockFetch).toHaveBeenCalledWith(
                '/api/status',
                expect.objectContaining({
                    headers: { 'Content-Type': 'application/json' },
                }),
            );
        });

        it('throws on error response', async () => {
            mockError(500, 'Internal Server Error');

            await expect(api.getStatus()).rejects.toThrow('API 500: Internal Server Error');
        });
    });

    describe('getPositions', () => {
        it('returns positions array on success', async () => {
            const data = [
                {
                    id: 1,
                    symbol: 'AAPL',
                    side: 'long',
                    quantity: 10,
                    avgPrice: '150.00',
                    openedAt: '2025-01-01',
                    status: 'open',
                },
            ];
            mockOk(data);

            const result = await api.getPositions();

            expect(result).toEqual(data);
            expect(mockFetch).toHaveBeenCalledWith('/api/positions', expect.anything());
        });
    });

    describe('getTrades', () => {
        it('returns trades array on success', async () => {
            const data = [
                {
                    id: 1,
                    symbol: 'TSLA',
                    side: 'buy',
                    orderType: 'market',
                    quantity: 5,
                    price: '200.00',
                    executedAt: '2025-01-01',
                    reason: null,
                    mode: 'DRY_RUN',
                },
            ];
            mockOk(data);

            const result = await api.getTrades();

            expect(result).toEqual(data);
            expect(mockFetch).toHaveBeenCalledWith('/api/trades', expect.anything());
        });
    });

    describe('getAnalysis', () => {
        it('fetches with symbol param when provided', async () => {
            mockOk([{ id: 1 }]);

            await api.getAnalysis('AAPL');

            expect(mockFetch).toHaveBeenCalledWith('/api/analysis?symbol=AAPL', expect.anything());
        });

        it('fetches without symbol param when not provided', async () => {
            mockOk([]);

            await api.getAnalysis();

            expect(mockFetch).toHaveBeenCalledWith('/api/analysis', expect.anything());
        });
    });

    describe('getConfig', () => {
        it('returns config on success', async () => {
            const data = { tradingMode: 'AUTO', watchlist: [] };
            mockOk(data);

            const result = await api.getConfig();

            expect(result).toEqual(data);
            expect(mockFetch).toHaveBeenCalledWith('/api/config', expect.anything());
        });
    });

    describe('updateConfig', () => {
        it('sends POST with JSON body', async () => {
            mockOk({ success: true });
            const body = { type: 'general', tradingMode: 'AUTO' };

            await api.updateConfig(body);

            expect(mockFetch).toHaveBeenCalledWith(
                '/api/config',
                expect.objectContaining({
                    method: 'POST',
                    body: JSON.stringify(body),
                    headers: { 'Content-Type': 'application/json' },
                }),
            );
        });
    });

    describe('getPending', () => {
        it('returns pending orders on success', async () => {
            const data = [
                {
                    id: 1,
                    symbol: 'AAPL',
                    side: 'buy',
                    quantity: 10,
                    priceLimit: null,
                    analysisSummary: null,
                    signalScore: null,
                    createdAt: '2025-01-01',
                    expiresAt: '2025-01-02',
                    status: 'pending',
                },
            ];
            mockOk(data);

            const result = await api.getPending();

            expect(result).toEqual(data);
            expect(mockFetch).toHaveBeenCalledWith('/api/pending', expect.anything());
        });
    });

    describe('approveOrder', () => {
        it('sends POST with approve action', async () => {
            mockOk({ success: true });

            await api.approveOrder(42);

            expect(mockFetch).toHaveBeenCalledWith(
                '/api/approve/42',
                expect.objectContaining({
                    method: 'POST',
                    body: JSON.stringify({ action: 'approve' }),
                }),
            );
        });
    });

    describe('rejectOrder', () => {
        it('sends POST with reject action', async () => {
            mockOk({ success: true });

            await api.rejectOrder(7);

            expect(mockFetch).toHaveBeenCalledWith(
                '/api/approve/7',
                expect.objectContaining({
                    method: 'POST',
                    body: JSON.stringify({ action: 'reject' }),
                }),
            );
        });
    });

    describe('dismissAlert', () => {
        it('sends POST with dismiss action and trade id', async () => {
            mockOk({ success: true });

            await api.dismissAlert(42);

            expect(mockFetch).toHaveBeenCalledWith(
                '/api/trades',
                expect.objectContaining({
                    method: 'POST',
                    body: JSON.stringify({ action: 'dismiss', id: 42 }),
                    headers: { 'Content-Type': 'application/json' },
                }),
            );
        });
    });

    describe('매매 화면의 요청 주소', () => {
        const urlOf = async (call: Promise<unknown>) => {
            await call;
            return mockFetch.mock.lastCall![0] as string;
        };
        const bodyOf = () => JSON.parse(mockFetch.mock.lastCall![1].body as string);
        beforeEach(() => {
            mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({}) });
        });

        it('시세는 시간외 시세를 먼저 물을 계좌를 같이 보낸다', async () => {
            expect(await urlOf(api.getQuote('BRK.B', 'toss'))).toBe(
                '/api/quote?symbol=BRK.B&broker=toss',
            );
            expect(await urlOf(api.getQuote('AAPL'))).toBe('/api/quote?symbol=AAPL');
            expect(await urlOf(api.getOrderbook('AAPL', 'meritz'))).toBe(
                '/api/orderbook?symbol=AAPL&broker=meritz',
            );
        });

        it('시간외까지 볼 때만 extended를 붙인다', async () => {
            expect(await urlOf(api.getChart('AAPL', '1Hour'))).toBe(
                '/api/chart?symbol=AAPL&timeframe=1Hour',
            );
            expect(await urlOf(api.getChart('AAPL', '1Hour', true))).toBe(
                '/api/chart?symbol=AAPL&timeframe=1Hour&extended=1',
            );
            expect(await urlOf(api.getAnalysisStatus('AAPL', 'technical', '1Day', true))).toBe(
                '/api/analysis/trigger?symbol=AAPL&type=technical&timeframe=1Day&extended=1',
            );
            expect(await urlOf(api.getAnalysisStatus('AAPL', 'news', '1Day'))).toBe(
                '/api/analysis/trigger?symbol=AAPL&type=news&timeframe=1Day',
            );
            await api.triggerAnalysis({
                symbol: 'AAPL',
                type: 'technical',
                timeframe: '1Day',
                extended: true,
            });
            expect(bodyOf()).toMatchObject({ extended: true });
        });

        it('주문, 정정, 취소, 예약은 고른 값을 그대로 싣는다', async () => {
            const order = { broker: 'toss', symbol: 'AAPL', side: 'buy', quantity: 1 } as const;
            expect(await urlOf(api.placeOrder({ ...order, requestId: 'r' }))).toBe('/api/orders');
            expect(bodyOf()).toEqual({ ...order, requestId: 'r' });
            await api.cancelOrder(3);
            expect(bodyOf()).toEqual({ action: 'cancel', id: 3 });
            await api.amendOrder(3, { limitPrice: 9, quantity: 2, remaining: 5 });
            expect(bodyOf()).toEqual({
                action: 'amend',
                id: 3,
                limitPrice: 9,
                quantity: 2,
                remaining: 5,
            });
            expect(await urlOf(api.createCondition({ ...order, condition: 'at_open' }))).toBe(
                '/api/conditions',
            );
            await api.cancelCondition(4);
            expect(bodyOf()).toEqual({ action: 'cancel', id: 4 });
            await api.amendCondition(4, { triggerPct: -3 });
            expect(bodyOf()).toEqual({ action: 'amend', id: 4, triggerPct: -3 });
            const outside = { broker: 'meritz', orderId: '20261224-1' };
            expect(await urlOf(api.cancelOutsideOrder(outside))).toBe('/api/open-orders');
            expect(bodyOf()).toEqual({ action: 'cancel', ...outside });
            await api.amendOutsideOrder(outside, 99.5);
            expect(bodyOf()).toEqual({ action: 'amend', ...outside, limitPrice: 99.5 });
        });

        it('목록과 조회', async () => {
            expect(await urlOf(api.getManualOrders(30))).toBe('/api/orders?limit=30');
            expect(await urlOf(api.getConditions())).toBe('/api/conditions');
            expect(await urlOf(api.getOutsideOrders())).toBe('/api/open-orders');
            expect(await urlOf(api.getAccounts())).toBe('/api/accounts');
            expect(await urlOf(api.getNews('MARKET'))).toBe('/api/news?symbol=MARKET');
            expect(await urlOf(api.getMoves('AAPL'))).toBe('/api/moves?symbol=AAPL');
            expect(await urlOf(api.searchTickers('a b'))).toBe('/api/search?q=a%20b');
            await api.closePosition(5, 101.5);
            expect(bodyOf()).toEqual({ price: 101.5 });
            await api.closePosition(5);
            expect(bodyOf()).toEqual({});
            expect(await urlOf(api.previewHoldingsSync('meritz'))).toBe(
                '/api/positions/sync?broker=meritz',
            );
            expect(await urlOf(api.applyHoldingsSync('h'))).toBe('/api/positions/sync');
        });
    });

    describe('getCronRuns', () => {
        it('builds URL with no filters', async () => {
            mockOk({ runs: [] });

            await api.getCronRuns();

            expect(mockFetch).toHaveBeenCalledWith('/api/cron-runs', expect.anything());
        });

        it('passes type and status filters without double-encoding', async () => {
            mockOk({ runs: [] });

            await api.getCronRuns({ type: 'execute', status: 'completed' });

            const url = mockFetch.mock.calls[0][0] as string;
            expect(url).toContain('type=execute');
            expect(url).toContain('status=completed');
        });

        it('single-encodes ISO date values (no double-encoding)', async () => {
            mockOk({ runs: [] });

            await api.getCronRuns({
                from: '2026-06-12T13:00:00.000Z',
                to: '2026-06-12T21:00:00.000Z',
            });

            const url = mockFetch.mock.calls[0][0] as string;
            // URLSearchParams encodes `:` as `%3A` once — NOT `%253A`
            expect(url).toContain('from=2026-06-12T13%3A00%3A00.000Z');
            expect(url).toContain('to=2026-06-12T21%3A00%3A00.000Z');
            expect(url).not.toContain('%253A');
        });

        it('omits undefined filter keys', async () => {
            mockOk({ runs: [] });

            await api.getCronRuns({ type: 'technical' });

            const url = mockFetch.mock.calls[0][0] as string;
            expect(url).toContain('type=technical');
            expect(url).not.toContain('status=');
            expect(url).not.toContain('from=');
            expect(url).not.toContain('to=');
        });
    });

    describe('error handling', () => {
        it('throws with status code for non-ok responses', async () => {
            mockError(403, 'Forbidden');

            await expect(api.getPositions()).rejects.toThrow('API 403: Forbidden');
        });

        it('throws with status code 404', async () => {
            mockError(404, 'Not Found');

            await expect(api.getConfig()).rejects.toThrow('API 404: Not Found');
        });
    });
});
