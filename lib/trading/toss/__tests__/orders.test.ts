import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockTossFetch = vi.fn();
class FakeTossApiError extends Error {
    constructor(
        public code: string,
        msg: string,
        public status: number,
    ) {
        super(msg);
    }
}
vi.mock('../client', () => ({
    tossFetch: (...args: unknown[]) => mockTossFetch(...args),
    TossApiError: FakeTossApiError,
}));

vi.stubGlobal('crypto', { randomUUID: () => 'uuid-fixed-0000-0000-000000000000' });

/** 앞서 보낸 같은 요청이 처리됐을 수 있는 채로 받은 답. */
const again = { mayHaveRun: true };

describe('orders', () => {
    beforeEach(() => {
        vi.resetModules();
        mockTossFetch.mockReset();
    });

    it('worst: 빈 심볼 → Invalid symbol', async () => {
        const { executeBuyOrder } = await import('../orders');
        await expect(executeBuyOrder('', 10)).rejects.toThrow('Invalid symbol');
    });
    it('worst: 수량 0 → 양의 정수', async () => {
        const { executeBuyOrder } = await import('../orders');
        await expect(executeBuyOrder('AAPL', 0)).rejects.toThrow('positive integer');
    });
    it('worst: 소수 수량 거부', async () => {
        const { executeSellOrder } = await import('../orders');
        await expect(executeSellOrder('AAPL', 2.5)).rejects.toThrow('positive integer');
    });

    it('issueOrder: BUY/MARKET, quantity string, clientOrderId 전송', async () => {
        mockTossFetch
            .mockResolvedValueOnce({ orderId: 'o1', clientOrderId: 'co1' })
            .mockResolvedValueOnce({
                orderId: 'o1',
                status: 'FILLED',
                execution: { filledQuantity: '10', averageFilledPrice: '70000' },
            });
        const { executeBuyOrder } = await import('../orders');
        await executeBuyOrder('005930', 10, 'co1');
        const [method, path, opts] = mockTossFetch.mock.calls[0];
        expect(method).toBe('POST');
        expect(path).toBe('/api/v1/orders');
        expect(opts.account).toBe(true);
        expect(opts.body).toEqual({
            clientOrderId: 'co1',
            symbol: '005930',
            side: 'BUY',
            orderType: 'MARKET',
            quantity: '10',
        });
    });

    it('매도에는 1억 원이 넘는 주문의 확인을 싣는다. 큰 포지션의 손절이 거절되면 안 된다. 매수에는 싣지 않는다', async () => {
        mockTossFetch.mockResolvedValue({ orderId: 'o1', status: 'FILLED' });
        const { executeBuyOrder, executeSellOrder } = await import('../orders');
        await executeSellOrder('AAPL', 1000, 'co1');
        await executeBuyOrder('AAPL', 1000, 'co2');
        const sent = mockTossFetch.mock.calls.filter(([method]) => method === 'POST');
        expect(sent.map(([, , opts]) => opts.body.confirmHighValueOrder)).toEqual([
            true,
            undefined,
        ]);
    });

    it('clientOrderId 미전달 시 randomUUID 사용', async () => {
        mockTossFetch.mockResolvedValueOnce({ orderId: 'o1' }).mockResolvedValueOnce({
            orderId: 'o1',
            status: 'FILLED',
            execution: { filledQuantity: '5', averageFilledPrice: '100' },
        });
        const { executeBuyOrder } = await import('../orders');
        const outcome = await executeBuyOrder('AAPL', 5);
        expect(outcome.clientOrderId).toBe('uuid-fixed-0000-0000-000000000000');
    });

    it('FILLED 즉시 → status filled + 체결가/수량', async () => {
        mockTossFetch.mockResolvedValueOnce({ orderId: 'o1' }).mockResolvedValueOnce({
            orderId: 'o1',
            status: 'FILLED',
            execution: { filledQuantity: '10', averageFilledPrice: '292.18' },
        });
        const { executeBuyOrder } = await import('../orders');
        const outcome = await executeBuyOrder('AAPL', 10, 'c1');
        expect(outcome).toMatchObject({
            orderId: 'o1',
            status: 'filled',
            filledQuantity: 10,
            avgFilledPrice: 292.18,
        });
    });

    it('worst: 끝까지 PENDING이면 status pending', async () => {
        mockTossFetch.mockResolvedValueOnce({ orderId: 'o1' }).mockResolvedValue({
            orderId: 'o1',
            status: 'PENDING',
            execution: { filledQuantity: '0', averageFilledPrice: null },
        });
        const { executeBuyOrder } = await import('../orders');
        vi.useFakeTimers();
        const p = executeBuyOrder('AAPL', 10, 'c1');
        await vi.runAllTimersAsync();
        const outcome = await p;
        vi.useRealTimers();
        expect(outcome.status).toBe('pending');
        // 1 issueOrder + 3 getOrder polls
        expect(mockTossFetch).toHaveBeenCalledTimes(4);
    });

    it('PARTIAL_FILLED → status partial + 체결분', async () => {
        mockTossFetch.mockResolvedValueOnce({ orderId: 'o1' }).mockResolvedValueOnce({
            orderId: 'o1',
            status: 'PARTIAL_FILLED',
            execution: { filledQuantity: '3', averageFilledPrice: '50' },
        });
        const { executeBuyOrder } = await import('../orders');
        const outcome = await executeBuyOrder('AAPL', 10, 'c1');
        expect(outcome.status).toBe('partial');
        expect(outcome.filledQuantity).toBe(3);
        // 1 issueOrder + 1 poll (early return proves the loop exits immediately)
        expect(mockTossFetch).toHaveBeenCalledTimes(2);
    });

    it('REJECTED 폴링 → status rejected', async () => {
        mockTossFetch.mockResolvedValueOnce({ orderId: 'o1' }).mockResolvedValueOnce({
            orderId: 'o1',
            status: 'REJECTED',
            execution: { filledQuantity: '0', averageFilledPrice: null },
        });
        const { executeBuyOrder } = await import('../orders');
        const outcome = await executeBuyOrder('AAPL', 10, 'c1');
        expect(outcome.status).toBe('rejected');
    });

    it('CANCELED 폴링 → status canceled', async () => {
        mockTossFetch.mockResolvedValueOnce({ orderId: 'o1' }).mockResolvedValueOnce({
            orderId: 'o1',
            status: 'CANCELED',
            execution: { filledQuantity: '0', averageFilledPrice: null },
        });
        const { executeBuyOrder } = await import('../orders');
        const outcome = await executeBuyOrder('AAPL', 10, 'c1');
        expect(outcome.status).toBe('canceled');
    });

    it('worst: 부분 체결 후 CANCELED → partial(미확정)로 남겨 reconcile이 needs_review로 넘기게 한다', async () => {
        mockTossFetch.mockResolvedValueOnce({ orderId: 'o1' }).mockResolvedValueOnce({
            orderId: 'o1',
            status: 'CANCELED',
            execution: { filledQuantity: '4', averageFilledPrice: '101.5' },
        });
        const { executeSellOrder } = await import('../orders');
        const outcome = await executeSellOrder('AAPL', 10, 'c1');
        expect(outcome).toMatchObject({
            orderId: 'o1',
            status: 'partial',
            filledQuantity: 4,
            avgFilledPrice: 101.5,
        });
    });

    it('worst: 422 insufficient-buying-power → rejected(rejectReason=code)', async () => {
        mockTossFetch.mockRejectedValueOnce(
            new FakeTossApiError('insufficient-buying-power', '부족', 422),
        );
        const { executeBuyOrder } = await import('../orders');
        const outcome = await executeBuyOrder('AAPL', 10, 'c1');
        expect(outcome.status).toBe('rejected');
        expect(outcome.rejectReason).toBe('insufficient-buying-power');
    });

    it('worst: 500 시스템 오류는 throw 전파', async () => {
        mockTossFetch.mockRejectedValueOnce(new FakeTossApiError('internal-error', 'fail', 500));
        const { executeBuyOrder } = await import('../orders');
        await expect(executeBuyOrder('AAPL', 10, 'c1')).rejects.toThrow();
    });

    it('worst: 비-TossApiError(네트워크) throw 전파', async () => {
        mockTossFetch.mockRejectedValueOnce(new TypeError('network'));
        const { executeBuyOrder } = await import('../orders');
        await expect(executeBuyOrder('AAPL', 10, 'c1')).rejects.toThrow('network');
    });

    it('executeSellOrder: side SELL 전송', async () => {
        mockTossFetch.mockResolvedValueOnce({ orderId: 'o2' }).mockResolvedValueOnce({
            orderId: 'o2',
            status: 'FILLED',
            execution: { filledQuantity: '4', averageFilledPrice: '10' },
        });
        const { executeSellOrder } = await import('../orders');
        await executeSellOrder('AAPL', 4, 'c2');
        expect(mockTossFetch.mock.calls[0][2].body.side).toBe('SELL');
    });

    it('getOrder: Order를 OrderDetail로 정규화', async () => {
        mockTossFetch.mockResolvedValueOnce({
            orderId: 'o1',
            status: 'FILLED',
            canceledAt: null,
            execution: { filledQuantity: '10', averageFilledPrice: '70000' },
        });
        const { getOrder } = await import('../orders');
        const detail = await getOrder('o1');
        expect(detail).toEqual({
            orderId: 'o1',
            status: 'FILLED',
            filledQuantity: 10,
            avgFilledPrice: 70000,
            canceledAt: null,
        });
    });

    it('worst: getOrder execution 누락 시 filledQuantity 0, avgFilledPrice null', async () => {
        mockTossFetch.mockResolvedValueOnce({ orderId: 'o1', status: 'PENDING', canceledAt: null });
        const { getOrder } = await import('../orders');
        const detail = await getOrder('o1');
        expect(detail.filledQuantity).toBe(0);
        expect(detail.avgFilledPrice).toBeNull();
    });

    // Fix 1: 일시적/모호한 4xx는 rejected로 삼키지 않고 rethrow
    it('worst: 401 Unauthorized → executeBuyOrder는 throw (rejected 아님)', async () => {
        mockTossFetch.mockRejectedValueOnce(
            new FakeTossApiError('unauthorized', 'Unauthorized', 401),
        );
        const { executeBuyOrder } = await import('../orders');
        await expect(executeBuyOrder('AAPL', 10, 'c1')).rejects.toThrow();
    });

    it('worst: 403 Forbidden → executeBuyOrder는 throw (rejected 아님)', async () => {
        mockTossFetch.mockRejectedValueOnce(new FakeTossApiError('forbidden', 'Forbidden', 403));
        const { executeBuyOrder } = await import('../orders');
        await expect(executeBuyOrder('AAPL', 10, 'c1')).rejects.toThrow();
    });

    it('worst: 429 → rejected. 나간 적이 없는 것을 "모른다"고 하면 손절이 몇 분을 기다린다', async () => {
        mockTossFetch.mockRejectedValueOnce(
            new FakeTossApiError('rate-limit-exceeded', 'Too Many Requests', 429),
        );
        const { executeSellOrder } = await import('../orders');
        expect(await executeSellOrder('AAPL', 10, 'c1')).toEqual({
            orderId: '',
            clientOrderId: 'c1',
            status: 'rejected',
            rejectReason: 'rate-limited',
        });
    });

    it('worst: 앞서 보낸 것이 접수됐을 수 있으면 429여도 거절이 아니다. 거절로 닫으면 같은 손절이 한 번 더 나간다', async () => {
        const answer = new FakeTossApiError('rate-limit-exceeded', 'Too Many Requests', 429);
        mockTossFetch.mockRejectedValueOnce(Object.assign(answer, again));
        const { executeSellOrder } = await import('../orders');
        await expect(executeSellOrder('AAPL', 10, 'c1')).rejects.toThrow('Too Many Requests');
    });

    it('worst: 409 idempotency-key-conflict → executeBuyOrder는 throw (rejected 아님)', async () => {
        mockTossFetch.mockRejectedValueOnce(
            new FakeTossApiError('idempotency-key-conflict', '충돌', 409),
        );
        const { executeBuyOrder } = await import('../orders');
        await expect(executeBuyOrder('AAPL', 10, 'c1')).rejects.toThrow();
    });

    it('400 invalid-request → rejected outcome (진짜 비즈니스 거부)', async () => {
        mockTossFetch.mockRejectedValueOnce(
            new FakeTossApiError('invalid-request', '잘못된 요청', 400),
        );
        const { executeBuyOrder } = await import('../orders');
        const outcome = await executeBuyOrder('AAPL', 10, 'c1');
        expect(outcome.status).toBe('rejected');
        expect(outcome.rejectReason).toBe('invalid-request');
    });

    // Fix 2: getOrder 폴링 실패 시 orderId 보존하여 pending 반환
    it('worst: issueOrder 성공 후 getOrder throw → orderId 보존한 pending 반환 (throw 아님)', async () => {
        mockTossFetch
            .mockResolvedValueOnce({ orderId: 'o1' })
            .mockRejectedValueOnce(new FakeTossApiError('internal-error', 'poll fail', 500));
        const { executeBuyOrder } = await import('../orders');
        const outcome = await executeBuyOrder('AAPL', 10, 'c1');
        expect(outcome.status).toBe('pending');
        expect(outcome.orderId).toBe('o1');
        expect(outcome.clientOrderId).toBe('c1');
    });

    // Fix 4: clientOrderId 길이/형식 검증
    it('worst: clientOrderId 37자 → rejects /clientOrderId/', async () => {
        const { executeBuyOrder } = await import('../orders');
        await expect(executeBuyOrder('AAPL', 1, 'x'.repeat(37))).rejects.toThrow(/clientOrderId/);
    });

    describe('지정가', () => {
        const pending = {
            orderId: 'o1',
            status: 'PENDING',
            execution: { filledQuantity: '0', averageFilledPrice: null },
        };

        it('orderType LIMIT과 센트 단위 가격을 보낸다. 대기하면 한 번만 보고 pending', async () => {
            mockTossFetch.mockResolvedValueOnce({ orderId: 'o1' }).mockResolvedValueOnce(pending);
            const { executeBuyOrder } = await import('../orders');
            const out = await executeBuyOrder('AAPL', 10, 'c1', 185.555);
            expect(mockTossFetch.mock.calls[0]![2].body).toEqual({
                clientOrderId: 'c1',
                symbol: 'AAPL',
                side: 'BUY',
                orderType: 'LIMIT',
                quantity: '10',
                price: '185.56',
            });
            expect(out).toMatchObject({ orderId: 'o1', status: 'pending', filledQuantity: 0 });
            expect(mockTossFetch).toHaveBeenCalledTimes(2);
        });

        it('시장가에는 가격을 넣지 않는다 (토스는 400을 준다)', async () => {
            mockTossFetch.mockResolvedValueOnce({ orderId: 'o1' }).mockResolvedValueOnce({
                ...pending,
                status: 'FILLED',
                execution: { filledQuantity: '1', averageFilledPrice: '10' },
            });
            const { executeSellOrder } = await import('../orders');
            await executeSellOrder('AAPL', 1, 'c1');
            expect(mockTossFetch.mock.calls[0]![2].body).not.toHaveProperty('price');
        });

        it('worst: 가격이 0이거나 숫자가 아니면 주문을 내기 전에 throw', async () => {
            const { executeBuyOrder } = await import('../orders');
            for (const price of [0, -1, Number.NaN]) {
                await expect(executeBuyOrder('AAPL', 1, 'c1', price)).rejects.toThrow('positive');
            }
            expect(mockTossFetch).not.toHaveBeenCalled();
        });
    });

    describe('modifyOrder', () => {
        it('가격만 보낸다 (미국 주식은 수량을 보내면 400). 새 주문의 id를 준다', async () => {
            mockTossFetch.mockResolvedValueOnce({ orderId: 'o2' });
            const { modifyOrder } = await import('../orders');
            expect(await modifyOrder('o1', 0.51239, 'BUY')).toEqual({ orderId: 'o2' });
            expect(mockTossFetch).toHaveBeenCalledWith('POST', '/api/v1/orders/o1/modify', {
                account: true,
                body: { orderType: 'LIMIT', price: '0.5124' },
            });
        });

        it('worst: 매도면 큰 금액임을 확인했다고 싣는다. 없으면 1억 원이 넘는 매도의 정정이 거절된다', async () => {
            mockTossFetch.mockResolvedValueOnce({ orderId: 'o2' });
            const { modifyOrder } = await import('../orders');
            await modifyOrder('o1', 10, 'SELL');
            expect(mockTossFetch.mock.lastCall![2]).toMatchObject({
                body: { orderType: 'LIMIT', price: '10.00', confirmHighValueOrder: true },
            });
        });

        it('worst: 응답에 id가 없으면 빈 문자열, 거절은 throw', async () => {
            const { modifyOrder } = await import('../orders');
            mockTossFetch.mockResolvedValueOnce({});
            expect(await modifyOrder('o1', 10, 'BUY')).toEqual({ orderId: '' });
            mockTossFetch.mockRejectedValueOnce(
                new FakeTossApiError('already-filled', '이미 체결된 주문입니다.', 409),
            );
            await expect(modifyOrder('o1', 10, 'BUY')).rejects.toThrow('이미 체결된 주문입니다.');
        });

        it.each([
            ['409 이미 체결', () => new FakeTossApiError('already-filled', 'x', 409), false],
            // 처음 보낸 요청에 바로 온 "이미 정정됨"은 우리가 한 것이 아니다. 다시 보낸 끝의 것은 앞 요청이 한 것일 수 있다.
            ['409 이미 정정됨', () => new FakeTossApiError('already-modified', 'x', 409), false],
            [
                '다시 보낸 뒤의 409 이미 정정됨',
                () => Object.assign(new FakeTossApiError('already-modified', 'x', 409), again),
                true,
            ],
            [
                '다시 보낸 뒤의 409 이미 체결',
                () => Object.assign(new FakeTossApiError('already-filled', 'x', 409), again),
                false,
            ],
            ['429 호출 한도', () => new FakeTossApiError('rate-limited', 'x', 429), false],
            ['500', () => new FakeTossApiError('http-500', 'x', 500), true],
            ['408', () => new FakeTossApiError('timeout', 'x', 408), true],
            ['처리 중', () => new FakeTossApiError('request-in-progress', 'x', 409), true],
            ['시간 초과', () => new DOMException('timed out', 'TimeoutError'), true],
            ['읽을 수 없는 응답', () => 'bad json', true],
        ])(
            'worst: %s: 거절과 "됐는지 모른다"를 가른다. 모르는 것을 거절이라 하면 두 주문이 된다',
            async (_name, error, unknown) => {
                const { modifyOrder } = await import('../orders');
                const { UnknownOutcomeError } = await import('../../types');
                mockTossFetch.mockRejectedValueOnce(error());
                const thrown = await modifyOrder('o1', 10, 'BUY').catch((e: unknown) => e);
                expect(thrown instanceof UnknownOutcomeError).toBe(unknown);
            },
        );
    });

    describe('getOrderbook', () => {
        it('가까운 가격부터 정렬한다: 매도는 싼 순, 매수는 비싼 순', async () => {
            // 스펙 예시의 매도 호가는 비싼 순으로 온다.
            mockTossFetch.mockResolvedValueOnce({
                asks: [
                    { price: '185.75', volume: '250' },
                    { price: '185.70', volume: '410' },
                ],
                bids: [
                    { price: '185.60', volume: '320' },
                    { price: '185.65', volume: '180' },
                ],
            });
            const { getOrderbook } = await import('../orders');
            expect(await getOrderbook('AAPL')).toEqual({
                asks: [
                    { price: 185.7, quantity: 410 },
                    { price: 185.75, quantity: 250 },
                ],
                bids: [
                    { price: 185.65, quantity: 180 },
                    { price: 185.6, quantity: 320 },
                ],
            });
            expect(mockTossFetch).toHaveBeenCalledWith('GET', '/api/v1/orderbook', {
                query: { symbol: 'AAPL' },
            });
        });

        it('worst: 목록이 없거나 가격을 못 읽는 줄은 뺀다', async () => {
            const { getOrderbook } = await import('../orders');
            mockTossFetch.mockResolvedValueOnce({});
            expect(await getOrderbook('AAPL')).toEqual({ asks: [], bids: [] });
            mockTossFetch.mockResolvedValueOnce({
                asks: [{ price: 'x', volume: '1' }, { price: '0', volume: '1' }, { price: '5' }],
            });
            expect(await getOrderbook('AAPL')).toEqual({
                asks: [{ price: 5, quantity: 0 }],
                bids: [],
            });
        });
    });

    describe('getExtendedPrice', () => {
        const session = {
            kind: 'day' as const,
            start: Date.parse('2026-12-23T01:00:00Z'),
            end: Date.parse('2026-12-23T09:00:00Z'),
        };
        const ask = async (rows: unknown) => {
            mockTossFetch.mockResolvedValueOnce(rows);
            const { getExtendedPrice } = await import('../orders');
            return getExtendedPrice('nvda', session);
        };
        const row = (over: Record<string, unknown> = {}) => ({
            symbol: 'NVDA',
            timestamp: '2026-12-23T10:19:00.000+09:00',
            lastPrice: '135.20',
            currency: 'USD',
            ...over,
        });

        it('그 장에서 난 체결이면 가격과 시각을 준다. 거래량은 모른다', async () => {
            expect(await ask([row({ symbol: 'NVDL' }), row()])).toEqual({
                price: 135.2,
                volume: null,
                at: Date.parse('2026-12-23T01:19:00Z'),
            });
            expect(mockTossFetch).toHaveBeenCalledWith('GET', '/api/v1/prices', {
                query: { symbols: 'NVDA' },
            });
        });

        it.each([
            ['앞 장(애프터장)의 체결', [row({ timestamp: '2026-12-23T09:59:59.000+09:00' })]],
            ['시각이 없다', [row({ timestamp: null })]],
            ['시각을 못 읽는다', [row({ timestamp: 'x' })]],
            ['가격이 0', [row({ lastPrice: '0' })]],
            ['다른 종목만 왔다', [row({ symbol: 'AMD' })]],
            ['빈 목록', []],
            ['목록이 아니다', {}],
        ])('worst: %s: null. 묵은 가격을 지금 가격이라고 하지 않는다', async (_name, rows) => {
            expect(await ask(rows)).toBeNull();
        });

        it('조회 실패는 던진다', async () => {
            mockTossFetch.mockRejectedValueOnce(new Error('403'));
            const { getExtendedPrice } = await import('../orders');
            await expect(getExtendedPrice('NVDA', session)).rejects.toThrow('403');
        });

        // 초당 15번까지다. 종목마다 따로 물으면 예약이 많을 때 뒤쪽 종목은 매 분 답을 받지 못한다.
        it('함께 묻는 종목은 한 번에 묻고, 토스에 없는 종목만 null이다', async () => {
            const symbols = Array.from({ length: 40 }, (_, i) => `S${i}`);
            mockTossFetch.mockImplementation(async (_m, _p, { query }) =>
                (query.symbols as string)
                    .split(',')
                    .filter((symbol) => symbol !== 'S7')
                    .map((symbol) => ({
                        symbol,
                        lastPrice: String(Number(symbol.slice(1)) + 1),
                        timestamp: new Date(session.start + 1000).toISOString(),
                    })),
            );
            const { getExtendedPrice } = await import('../orders');
            const quotes = await Promise.all(symbols.map((s) => getExtendedPrice(s, session)));
            expect(mockTossFetch).toHaveBeenCalledTimes(1);
            expect(quotes.map((q) => q?.price ?? null)).toEqual(
                symbols.map((_, i) => (i === 7 ? null : i + 1)),
            );
        });

        it('worst: 앞의 답을 돌려쓰지 않는다. 손절은 두 번 읽어 둘 다 맞을 때만 나간다', async () => {
            const reply = (lastPrice: string) => [
                { symbol: 'NVDA', lastPrice, timestamp: new Date(session.start).toISOString() },
            ];
            mockTossFetch
                .mockRejectedValueOnce(new Error('503'))
                .mockResolvedValueOnce(reply('100'))
                .mockResolvedValueOnce(reply('101'));
            const { getExtendedPrice } = await import('../orders');
            await expect(getExtendedPrice('NVDA', session)).rejects.toThrow('503');
            expect((await getExtendedPrice('NVDA', session))?.price).toBe(100);
            expect((await getExtendedPrice('NVDA', session))?.price).toBe(101);
        });
    });

    describe('getRegularQuote', () => {
        // 2026-12-25에 받은 SQQQ의 답 그대로다. 24일은 조기 마감했다.
        const candle = (
            [day, openPrice, highPrice, lowPrice, closePrice, volume]: string[],
            over = {},
        ) => ({
            timestamp: `${day}T14:00:00.000+09:00`,
            openPrice,
            highPrice,
            lowPrice,
            closePrice,
            volume,
            currency: 'USD',
            ...over,
        });
        const candles = [
            candle(['2026-12-24', '38.391', '38.48', '37.634', '38.09', '18229655']),
            candle(['2026-12-23', '40.29', '40.57', '38.545', '38.64', '38013015']),
            candle(['2026-12-22', '40.59', '41.78', '40.59', '40.77', '46558426']),
        ];
        const lastTrade = (timestamp: string | null, lastPrice = '38.23') => [
            { symbol: 'SQQQ', timestamp, lastPrice, currency: 'USD' },
        ];
        /** 경로마다의 답. 함수면 부른다(던지게 할 때). */
        const answer = (byPath: Record<string, unknown>) =>
            mockTossFetch.mockImplementation(async (_method: string, path: string) => {
                const body = byPath[path];
                return typeof body === 'function' ? body() : body;
            });
        const ask = async (now: string) => {
            vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
            const { getRegularQuote } = await import('../orders');
            return getRegularQuote('sqqq').finally(() => vi.useRealTimers());
        };
        const PRICES = '/api/v1/prices';
        const CANDLES = '/api/v1/candles';

        it('닫혀 있으면 마지막 정규장의 것이다. 시간외 체결을 섞지 않고 묻지도 않는다', async () => {
            answer({ [CANDLES]: { candles, nextBefore: null } });
            expect(await ask('2026-12-25T05:37:00Z')).toEqual({
                price: 38.09,
                previousClose: 38.64,
                open: 38.391,
                dayHigh: 38.48,
                dayLow: 37.634,
                volume: 18229655,
                at: Date.parse('2026-12-24T18:00:00Z'),
            });
            expect(mockTossFetch.mock.calls).toEqual([
                ['GET', CANDLES, { query: { symbol: 'SQQQ', interval: '1d', count: '5' } }],
            ]);
        });

        it('장중이면 마지막 체결의 가격과 시각이다', async () => {
            answer({
                [CANDLES]: { candles },
                [PRICES]: lastTrade('2026-12-25T00:10:05.000+09:00', '38.30'),
            });
            expect(await ask('2026-12-24T15:10:06Z')).toMatchObject({
                price: 38.3,
                previousClose: 38.64,
                open: 38.391,
                at: Date.parse('2026-12-24T15:10:05Z'),
            });
        });

        it.each([
            ['개장 직전 프리장의 체결', '2026-12-24T23:29:59.000+09:00'],
            ['체결이 없다', null],
        ])(
            '개장했는데 오늘 정규장의 것이 아니면(%s) 어제 종가를 어제 시각으로 준다',
            async (_name, timestamp) => {
                answer({ [CANDLES]: { candles }, [PRICES]: lastTrade(timestamp) });
                expect(await ask('2026-12-24T14:30:05Z')).toMatchObject({
                    price: 38.64,
                    previousClose: 40.77,
                    at: Date.parse('2026-12-23T21:00:00Z'),
                });
            },
        );

        it('서머타임에도 봉의 날짜는 그 거래일이다', async () => {
            const summer = (day: string, close: string) => ({
                ...candle([day, '9', '11', '8', close, '5']),
                timestamp: `${day}T13:00:00.000+09:00`,
            });
            answer({
                [CANDLES]: { candles: [summer('2026-07-15', '10'), summer('2026-07-14', '9.5')] },
            });
            expect(await ask('2026-07-16T05:00:00Z')).toMatchObject({
                price: 10,
                previousClose: 9.5,
                at: Date.parse('2026-07-15T20:00:00Z'),
            });
        });

        it('토스에 없는 종목이면 null이다', async () => {
            answer({
                [CANDLES]: () => {
                    throw new FakeTossApiError('stock-not-found', '종목 없음', 404);
                },
            });
            expect(await ask('2026-12-25T05:37:00Z')).toBeNull();
        });

        it('worst: 조회 실패는 던진다. 장중에 체결만 못 읽었을 때도 봉의 값으로 때우지 않는다', async () => {
            const down = () => {
                throw new FakeTossApiError('rate-limited', '한도', 429);
            };
            answer({ [CANDLES]: down });
            await expect(ask('2026-12-25T05:37:00Z')).rejects.toThrow('한도');
            answer({ [CANDLES]: { candles }, [PRICES]: down });
            await expect(ask('2026-12-24T15:10:06Z')).rejects.toThrow('한도');
        });

        it('worst: 모양이 깨진 답은 못 읽은 것이다', async () => {
            const broken = [
                {},
                { candles: [] },
                { candles: [candle(['x', '1', '1', '1', '1', '1'])] },
                { candles: [candle(['2026-12-24', '1', '1', '1', '0', '1'])] },
                null,
            ];
            for (const page of broken) {
                answer({ [CANDLES]: page });
                expect(await ask('2026-12-25T05:37:00Z')).toBeNull();
            }
        });
    });

    describe('getStockName', () => {
        const ask = async (rows: unknown) => {
            mockTossFetch.mockResolvedValueOnce(rows);
            const { getStockName } = await import('../orders');
            return getStockName('msft');
        };
        const row = (name?: string, englishName?: string, symbol = 'MSFT') => ({
            symbol,
            name,
            englishName,
        });
        it('한글 이름이다. ETF처럼 그 자리에 종목 코드가 오면 영문 이름이다', async () => {
            expect(await ask([row('마이크로소프트', 'Microsoft')])).toBe('마이크로소프트');
            expect(await ask([row('MSFT', ' PROSHARES ULTRAPRO ')])).toBe('PROSHARES ULTRAPRO');
        });
        it('모르면 null', async () => {
            for (const rows of [
                [],
                {},
                null,
                [row('MSFT', 'msft')],
                [row('엔비디아', '', 'NVDA')],
            ]) {
                expect(await ask(rows)).toBeNull();
            }
        });
        it('조회 실패는 던지고, 토스에 없는 종목이면 null이다', async () => {
            const { getStockName } = await import('../orders');
            mockTossFetch.mockRejectedValueOnce(new FakeTossApiError('x', '점검', 503));
            await expect(getStockName('MSFT')).rejects.toThrow('점검');
            mockTossFetch.mockRejectedValueOnce(new FakeTossApiError('x', '없음', 404));
            expect(await getStockName('MSFT')).toBeNull();
        });
    });

    describe('listOpenOrders', () => {
        const raw = (o: Record<string, unknown> = {}) => ({
            orderId: 'o1',
            symbol: 'ARM',
            side: 'SELL',
            quantity: '2',
            orderType: 'LIMIT',
            timeInForce: 'DAY',
            price: '101.5',
            currency: 'USD',
            status: 'PENDING',
            orderedAt: '2026-12-24T09:19:46.000+09:00',
            ...o,
        });

        it('종목을 정하지 않고 걸려 있는 주문을 모두 묻는다. 국내 주식과 몇 주인지 모르는 것은 뺀다', async () => {
            mockTossFetch.mockResolvedValueOnce({
                orders: [
                    raw(),
                    raw({
                        orderId: 'o2',
                        side: 'BUY',
                        orderType: 'MARKET',
                        price: null,
                        quantity: '5',
                        orderedAt: 'garbage',
                        execution: { filledQuantity: '2' },
                    }),
                    raw({ orderId: 'o3', timeInForce: 'CLS' }),
                    raw({ orderId: 'kr', symbol: '005930', currency: 'KRW' }),
                    raw({ orderId: 'amount', quantity: null }),
                ],
            });
            const { listOpenOrders } = await import('../orders');
            expect(await listOpenOrders()).toEqual([
                {
                    orderId: 'o1',
                    symbol: 'ARM',
                    side: 'SELL',
                    type: 'limit',
                    quantity: 2,
                    filledQuantity: 0,
                    limitPrice: 101.5,
                    orderedAt: new Date('2026-12-24T00:19:46.000Z'),
                },
                {
                    orderId: 'o2',
                    symbol: 'ARM',
                    side: 'BUY',
                    type: 'market',
                    quantity: 5,
                    filledQuantity: 2,
                    limitPrice: null,
                    orderedAt: null,
                },
                expect.objectContaining({ orderId: 'o3', type: 'LOC', limitPrice: 101.5 }),
            ]);
            expect(mockTossFetch.mock.calls[0]![2]).toEqual({
                account: true,
                query: { status: 'OPEN' },
            });
        });

        it('없으면 빈 목록, 조회 실패는 throw. 예약주문은 토스가 주지 않는다', async () => {
            const { listOpenOrders, listReservedOrders } = await import('../orders');
            mockTossFetch.mockResolvedValueOnce({});
            expect(await listOpenOrders()).toEqual([]);
            mockTossFetch.mockRejectedValueOnce(new Error('timeout'));
            await expect(listOpenOrders()).rejects.toThrow('timeout');
            expect(await listReservedOrders()).toEqual([]);
        });
    });

    describe('listBrokerOrders', () => {
        const raw = (o: Record<string, unknown> = {}) => ({
            orderId: 'b1',
            symbol: 'ARM',
            side: 'SELL',
            quantity: '2',
            status: 'FILLED',
            orderedAt: '2026-10-17T03:27:13.000+09:00',
            ...o,
        });

        it('OPEN + CLOSED pages, KST date range, normalized', async () => {
            mockTossFetch
                .mockResolvedValueOnce({
                    orders: [raw({ orderId: 'open1', status: 'PENDING', price: '101.5' })],
                })
                .mockResolvedValueOnce({
                    orders: [
                        raw({
                            execution: {
                                filledQuantity: '1.5',
                                averageFilledPrice: '101.2',
                                filledAt: '2026-10-17T03:30:00.000+09:00',
                            },
                        }),
                    ],
                    hasNext: true,
                    nextCursor: 'c1',
                })
                .mockResolvedValueOnce({
                    orders: [raw({ orderId: 'b2', orderedAt: 'garbage' })],
                    hasNext: false,
                });
            const { listBrokerOrders } = await import('../orders');
            const out = await listBrokerOrders('ARM', '2026-10-17', '2026-10-17');
            expect(out.map((o) => o.orderId)).toEqual(['open1', 'b1']); // unparseable time dropped
            // 체결을 못 읽었으면 체결이 없는 것으로 본다.
            expect(out[0]).toMatchObject({
                limitPrice: 101.5,
                filledQuantity: 0,
                avgFilledPrice: null,
                filledAt: null,
            });
            expect(out[1]).toMatchObject({
                quantity: 2,
                limitPrice: null,
                side: 'SELL',
                filledQuantity: 1.5,
                avgFilledPrice: 101.2,
                filledAt: new Date('2026-10-16T18:30:00.000Z'),
            });
            expect(out[1]!.orderedAt.toISOString()).toBe('2026-10-16T18:27:13.000Z');
            expect(mockTossFetch.mock.calls[0]![2].query).toEqual({
                status: 'OPEN',
                symbol: 'ARM',
            });
            expect(mockTossFetch.mock.calls[1]![2].query).toMatchObject({
                status: 'CLOSED',
                from: '2026-10-17',
                to: '2026-10-17',
                limit: '100',
            });
            expect(mockTossFetch.mock.calls[2]![2].query).toMatchObject({ cursor: 'c1' });
        });

        it('worst: 두 목록을 읽는 사이에 끝난 주문은 한 번만 센다. 나중에 읽은 쪽이 맞다', async () => {
            const filled = (quantity: string) => ({ execution: { filledQuantity: quantity } });
            mockTossFetch
                .mockResolvedValueOnce({
                    orders: [
                        raw({ status: 'PARTIAL_FILLED', ...filled('6') }),
                        raw({ orderId: 'b2', ...filled('3') }),
                    ],
                })
                .mockResolvedValueOnce({
                    orders: [raw(filled('10')), raw({ orderId: 'b2', ...filled('3') })],
                    hasNext: false,
                });
            const { listBrokerOrders } = await import('../orders');
            const out = await listBrokerOrders('ARM', '2026-10-17', '2026-10-17');
            expect(out.map((o) => [o.orderId, o.status, o.filledQuantity])).toEqual([
                ['b1', 'FILLED', 10],
                ['b2', 'FILLED', 3],
            ]);
        });

        it('worst: a list that never ends is a failure, not "no order"', async () => {
            mockTossFetch.mockResolvedValue({ orders: [], hasNext: true, nextCursor: 'again' });
            const { listBrokerOrders } = await import('../orders');
            await expect(listBrokerOrders('ARM', '2026-10-17', '2026-10-17')).rejects.toThrow(
                'too many pages',
            );
        });

        it('worst: broker error propagates', async () => {
            mockTossFetch.mockRejectedValueOnce(new Error('503'));
            const { listBrokerOrders } = await import('../orders');
            await expect(listBrokerOrders('ARM', '2026-10-17', '2026-10-17')).rejects.toThrow(
                '503',
            );
        });
    });
});
