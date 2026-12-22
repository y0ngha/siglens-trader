import { beforeEach, describe, expect, it, vi } from 'vitest';
import { currentBroker } from '../../lib/broker-context';

const m = vi.hoisted(() => ({
    auth: vi.fn(),
    sessionOpen: vi.fn(),
    quote: vi.fn(),
    config: vi.fn(),
    openPositions: vi.fn(),
    positionBySymbol: vi.fn(),
    claimed: vi.fn(),
    cash: vi.fn(),
    holdings: vi.fn(),
    sellable: vi.fn(),
    buy: vi.fn(),
    sell: vi.fn(),
    getOrder: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    recent: vi.fn(),
    unresolved: vi.fn(),
}));

vi.mock('../_lib/db', () => ({ getDb: () => ({ fake: 'db' }) }));
vi.mock('../_lib/auth', () => ({ isAuthenticated: () => m.auth() }));
vi.mock('@y0ngha/siglens-core', async (orig) => ({
    ...(await orig<object>()),
    isEtRegularSessionOpen: () => m.sessionOpen(),
}));
vi.mock('../../lib/data/live-price', () => ({
    fetchLivePriceDetail: (...a: unknown[]) => m.quote(...a),
}));
vi.mock('../../lib/db/queries', () => ({
    getConfigValue: (...a: unknown[]) => m.config(...a),
    getOpenPositions: (...a: unknown[]) => m.openPositions(...a),
    getOpenPositionBySymbol: (...a: unknown[]) => m.positionBySymbol(...a),
    getBotClaimedBuyQuantities: (...a: unknown[]) => m.claimed(...a),
}));
vi.mock('../../lib/db/manual-orders', () => ({
    insertManualOrder: (...a: unknown[]) => m.insert(...a),
    updateManualOrder: (...a: unknown[]) => m.update(...a),
    getRecentManualOrders: (...a: unknown[]) => m.recent(...a),
    getUnresolvedManualOrders: (...a: unknown[]) => m.unresolved(...a),
}));
vi.mock('../../lib/trading/account', () => ({
    getBuyingPower: (...a: unknown[]) => m.cash(...a),
    getHoldings: (...a: unknown[]) => m.holdings(...a),
    getSellableQuantity: (...a: unknown[]) => m.sellable(...a),
}));
vi.mock('../../lib/trading/orders', () => ({
    executeBuyOrder: (...a: unknown[]) => m.buy(...a),
    executeSellOrder: (...a: unknown[]) => m.sell(...a),
    getOrder: (...a: unknown[]) => m.getOrder(...a),
}));

import { GET as quoteGET } from '../quote';
import { GET as accountsGET } from '../accounts';
import { GET as ordersGET, POST as ordersPOST } from '../orders';
import { manualStatusFromDetail } from '../_lib/manual-orders';

const get = (path: string) => new Request(`http://localhost${path}`);
const order = (body: unknown) =>
    ordersPOST(
        new Request('http://localhost/api/orders', {
            method: 'POST',
            body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
    );
const us = (symbol: string, quantity: number, extra = {}) => ({
    symbol,
    quantity,
    avgPrice: 100,
    currentPrice: 110,
    pnl: 0,
    marketCountry: 'US',
    currency: 'USD',
    ...extra,
});

beforeEach(() => {
    vi.resetAllMocks();
    process.env.BROKER = 'toss,meritz';
    m.auth.mockResolvedValue(true);
    m.sessionOpen.mockReturnValue(true);
    m.config.mockResolvedValue('auto');
    m.openPositions.mockResolvedValue([]);
    m.positionBySymbol.mockResolvedValue(undefined);
    m.claimed.mockResolvedValue(new Map());
    m.cash.mockResolvedValue(1000);
    m.holdings.mockResolvedValue([]);
    m.sellable.mockResolvedValue(10);
    m.insert.mockImplementation(async (_db, p) => ({ id: 7, status: 'submitted', ...p }));
    m.update.mockImplementation(async (_db, id, u) => ({ id, ...u }));
    m.recent.mockResolvedValue([]);
    m.unresolved.mockResolvedValue([]);
    m.buy.mockResolvedValue({ status: 'filled', orderId: 'b-1', avgFilledPrice: 50 });
    m.sell.mockResolvedValue({ status: 'filled', orderId: 's-1', avgFilledPrice: 51 });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('GET /api/quote', () => {
    it('403 / 405 / 400', async () => {
        m.auth.mockResolvedValueOnce(false);
        expect((await quoteGET(get('/api/quote?symbol=AAPL'))).status).toBe(403);
        expect(
            (await quoteGET(new Request('http://localhost/api/quote', { method: 'POST' }))).status,
        ).toBe(405);
        expect((await quoteGET(get('/api/quote'))).status).toBe(400);
        expect((await quoteGET(get('/api/quote?symbol=a%20b;'))).status).toBe(400);
    });

    it('현재가와 전일 대비(금액·%)를 돌려준다', async () => {
        m.quote.mockResolvedValue({ source: 'fmp_quote', price: 102, previousClose: 100 });
        const body = await (await quoteGET(get('/api/quote?symbol=aapl'))).json();
        expect(body).toEqual({
            symbol: 'AAPL',
            price: 102,
            previousClose: 100,
            change: 2,
            changePct: 2,
        });
        expect(m.quote).toHaveBeenCalledWith('AAPL', { log: false });
    });

    it('worst: 가격을 못 읽으면 null이다 — 0으로 채우지 않는다', async () => {
        m.quote.mockResolvedValue({ source: 'fmp_quote', price: null, reason: 'empty_response' });
        expect(await (await quoteGET(get('/api/quote?symbol=AAPL'))).json()).toMatchObject({
            price: null,
            change: null,
            changePct: null,
        });
    });

    it('edge: 전일 종가가 없으면 가격만 준다', async () => {
        m.quote.mockResolvedValue({ source: 'fmp_quote', price: 102, previousClose: null });
        expect(await (await quoteGET(get('/api/quote?symbol=AAPL'))).json()).toMatchObject({
            price: 102,
            previousClose: null,
            change: null,
            changePct: null,
        });
    });
});

describe('GET /api/accounts', () => {
    it('403 / 405', async () => {
        m.auth.mockResolvedValueOnce(false);
        expect((await accountsGET(get('/api/accounts'))).status).toBe(403);
        expect(
            (await accountsGET(new Request('http://localhost/api/accounts', { method: 'POST' })))
                .status,
        ).toBe(405);
    });

    it('계좌마다 그 계좌의 컨텍스트에서 현금·보유를 읽고, 보유를 봇 몫과 수동 몫으로 가른다', async () => {
        m.cash.mockImplementation(async () => (currentBroker() === 'toss' ? 1000 : 2000));
        m.holdings.mockImplementation(async () =>
            currentBroker() === 'toss'
                ? [us('AAPL', 13), us('005930', 5, { marketCountry: 'KR', currency: 'KRW' })]
                : [us('NVDA', 2.5)],
        );
        // 봇 몫 = 열린 포지션 8주 + 아직 포지션이 되지 않은 봇 매수 2주.
        m.openPositions.mockImplementation(async () =>
            currentBroker() === 'toss' ? [{ symbol: 'AAPL', quantity: 8 }] : [],
        );
        m.claimed.mockImplementation(async () =>
            currentBroker() === 'toss' ? new Map([['AAPL', 2]]) : new Map(),
        );
        const body = await (await accountsGET(get('/api/accounts'))).json();
        expect(body).toEqual([
            {
                broker: 'toss',
                cash: 1000,
                error: null,
                holdings: [
                    {
                        symbol: 'AAPL',
                        quantity: 13,
                        avgPrice: 100,
                        currentPrice: 110,
                        botQuantity: 10,
                        manualQuantity: 3,
                    },
                ],
            },
            {
                broker: 'meritz',
                cash: 2000,
                error: null,
                holdings: [
                    expect.objectContaining({ symbol: 'NVDA', botQuantity: 0, manualQuantity: 2 }),
                ],
            },
        ]);
    });

    it('dry_run에서는 봇 포지션이 모의라 봇 몫이 0이다', async () => {
        m.config.mockResolvedValue(null);
        m.holdings.mockResolvedValue([us('AAPL', 13)]);
        const body = await (await accountsGET(get('/api/accounts'))).json();
        expect(m.openPositions).not.toHaveBeenCalled();
        expect(body[0].holdings[0]).toMatchObject({ botQuantity: 0, manualQuantity: 13 });
    });

    it('worst: 한 계좌의 조회 실패는 그 계좌의 error — 현금 0·빈 보유로 채우지 않고 다른 계좌는 그대로', async () => {
        m.cash.mockImplementation(async () => {
            if (currentBroker() === 'toss') throw new Error('IP address not allowed');
            return 2000;
        });
        const body = await (await accountsGET(get('/api/accounts'))).json();
        expect(body[0]).toMatchObject({
            broker: 'toss',
            cash: null,
            error: 'IP address not allowed',
        });
        expect(body[1]).toMatchObject({ broker: 'meritz', cash: 2000, error: null });
    });

    it('worst: 봇 포지션을 못 읽으면 보유를 내지 않는다 — 봇의 주식이 수동 몫으로 보이면 안 된다', async () => {
        m.holdings.mockResolvedValue([us('AAPL', 13)]);
        m.openPositions.mockRejectedValue('db down');
        const body = await (await accountsGET(get('/api/accounts'))).json();
        expect(body[0]).toMatchObject({ holdings: null, error: 'db down', cash: 1000 });
    });
});

describe('POST /api/orders', () => {
    const buy = { broker: 'meritz', symbol: 'aapl', side: 'buy', quantity: 2 };

    it('403 / 405', async () => {
        m.auth.mockResolvedValueOnce(false);
        expect((await order(buy)).status).toBe(403);
        expect(
            (await ordersGET(new Request('http://localhost/api/orders', { method: 'DELETE' })))
                .status,
        ).toBe(405);
    });

    it.each([
        ['JSON이 아님', 'not json'],
        ['설정에 없는 계좌', { ...buy, broker: 'paper' }],
        ['계좌 없음', { ...buy, broker: undefined }],
        ['종목 형식', { ...buy, symbol: 'AAPL; DROP' }],
        ['종목 없음', { ...buy, symbol: 5 }],
        ['side', { ...buy, side: 'short' }],
        ['수량 0', { ...buy, quantity: 0 }],
        ['소수 수량', { ...buy, quantity: 1.5 }],
        ['문자열 수량', { ...buy, quantity: '2' }],
        ['너무 큰 수량', { ...buy, quantity: 100_001 }],
    ])('400: %s — 주문을 내지 않는다', async (_name, body) => {
        expect((await order(body)).status).toBe(400);
        expect(m.insert).not.toHaveBeenCalled();
        expect(m.buy).not.toHaveBeenCalled();
    });

    it('정규장이 아니면 409 — 시장가 주문을 내지 않는다', async () => {
        m.sessionOpen.mockReturnValue(false);
        expect((await order(buy)).status).toBe(409);
        expect(m.buy).not.toHaveBeenCalled();
    });

    it('매수: 고른 계좌의 컨텍스트에서 장부에 적고 주문을 낸 뒤 결과를 적는다', async () => {
        let orderedIn: string | undefined;
        m.buy.mockImplementation(async () => {
            orderedIn = currentBroker();
            return { status: 'filled', orderId: 'b-1', avgFilledPrice: 50 };
        });
        const res = await order(buy);
        expect(res.status).toBe(200);
        expect(orderedIn).toBe('meritz');
        const inserted = m.insert.mock.calls[0][1];
        expect(inserted).toMatchObject({ symbol: 'AAPL', side: 'buy', quantity: 2 });
        expect(m.buy).toHaveBeenCalledWith('AAPL', 2, inserted.clientOrderId);
        expect(m.update).toHaveBeenCalledWith(
            expect.anything(),
            7,
            expect.objectContaining({
                status: 'filled',
                filledQuantity: 2,
                filledPrice: 50,
                brokerOrderId: 'b-1',
                resolvedAt: expect.any(Date),
            }),
        );
        expect((await res.json()).order).toMatchObject({ id: 7, status: 'filled' });
        // 봇의 설정은 보지 않는다 — 매수는 trading_mode·킬 스위치와 무관하다.
        expect(m.config).not.toHaveBeenCalled();
    });

    it('미체결(pending)은 결말을 닫지 않는다 — 조회 때 브로커에 다시 묻는다', async () => {
        m.buy.mockResolvedValue({ status: 'pending', orderId: 'b-2', avgFilledPrice: null });
        await order(buy);
        const update = m.update.mock.calls[0][2];
        expect(update).toMatchObject({ status: 'pending', brokerOrderId: 'b-2' });
        expect(update.resolvedAt).toBeUndefined();
        expect(update.filledQuantity).toBeUndefined();
    });

    it('worst: 결말이 안 났는데 주문 번호도 없으면 "처리 중"으로 두지 않는다 — 다시 물을 길이 없다', async () => {
        m.buy.mockResolvedValue({ status: 'pending', orderId: '', avgFilledPrice: null });
        const res = await order(buy);
        expect(res.status).toBe(502);
        expect((await res.json()).error).toContain('증권사 앱');
        expect(m.update.mock.calls[0][2]).toMatchObject({
            status: 'error',
            rejectReason: 'no-order-id',
        });
    });

    it('edge: "체결"인데 체결 수량이 0이면 닫지 않는다 — 0주 체결로 적으면 수동 몫에서 영영 빠진다', async () => {
        m.buy.mockResolvedValue({
            status: 'filled',
            orderId: 'b-9',
            avgFilledPrice: null,
            filledQuantity: 0,
        });
        expect((await order(buy)).status).toBe(200);
        const update = m.update.mock.calls[0][2];
        expect(update).toMatchObject({ status: 'pending', brokerOrderId: 'b-9' });
        expect(update.resolvedAt).toBeUndefined();
    });

    it('worst: 주문이 나간 뒤 기록에 실패하면 "주문은 나갔다"고 알린다 — 다시 누르면 두 번째 주문이다', async () => {
        m.update.mockRejectedValue(new Error('db down'));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const res = await order(buy);
        expect(res.status).toBe(502);
        const body = await res.json();
        expect(body.error).toContain('주문은 나갔습니다(filled)');
        expect(body.error).toContain('다시 누르지 말고');
        expect(m.buy).toHaveBeenCalledTimes(1);
    });

    it('일부 체결은 체결된 수량만 적는다', async () => {
        m.buy.mockResolvedValue({
            status: 'partial',
            orderId: 'b-3',
            avgFilledPrice: 50,
            filledQuantity: 1,
        });
        await order(buy);
        expect(m.update.mock.calls[0][2]).toMatchObject({ status: 'partial', filledQuantity: 1 });
    });

    it('거절은 사유와 함께 닫는다(id 없는 거절 포함)', async () => {
        m.buy.mockResolvedValue({
            status: 'rejected',
            orderId: '',
            avgFilledPrice: null,
            rejectReason: 'insufficient-cash',
        });
        const res = await order(buy);
        expect(res.status).toBe(200);
        const update = m.update.mock.calls[0][2];
        expect(update).toMatchObject({ status: 'rejected', rejectReason: 'insufficient-cash' });
        expect(update.brokerOrderId).toBeUndefined();
        expect(update.filledQuantity).toBeUndefined();
    });

    it('worst: 주문 호출이 던지면 거절이 아니라 "확인 필요"다 — 502, 장부는 error', async () => {
        m.buy.mockRejectedValue(new Error('timeout'));
        const res = await order(buy);
        expect(res.status).toBe(502);
        expect(m.update).toHaveBeenCalledWith(
            expect.anything(),
            7,
            expect.objectContaining({ status: 'error', rejectReason: 'timeout' }),
        );
        expect((await res.json()).error).toContain('증권사 앱');
    });

    it('worst: 그 뒤 장부 갱신까지 실패해도 502로 알린다', async () => {
        m.buy.mockRejectedValue('boom');
        m.update.mockRejectedValue(new Error('db down'));
        const res = await order(buy);
        expect(res.status).toBe(502);
        expect((await res.json()).order).toMatchObject({ id: 7, status: 'submitted' });
    });

    describe('매도 — 봇의 주식은 팔지 않는다', () => {
        const sell = { broker: 'toss', symbol: 'AAPL', side: 'sell', quantity: 3 };

        it('매도 가능 수량에서 봇 포지션을 뺀 만큼만 받는다', async () => {
            m.sellable.mockResolvedValue(13);
            m.positionBySymbol.mockResolvedValue({ quantity: 10 });
            expect((await order(sell)).status).toBe(200);
            expect(m.sell).toHaveBeenCalledWith('AAPL', 3, expect.any(String));

            const res = await order({ ...sell, quantity: 4 });
            expect(res.status).toBe(409);
            const body = await res.json();
            expect(body.manualSellable).toBe(3);
            expect(body.error).toContain('봇이 운용 중인 10주 제외');
            expect(m.sell).toHaveBeenCalledTimes(1);
        });

        it('아직 포지션이 되지 않은 봇 매수(미체결·확인 필요)도 봇 몫이다', async () => {
            m.sellable.mockResolvedValue(13);
            m.positionBySymbol.mockResolvedValue({ quantity: 6 });
            m.claimed.mockResolvedValue(new Map([['AAPL', 4]]));
            const res = await order({ ...sell, quantity: 4 });
            expect(res.status).toBe(409);
            const body = await res.json();
            expect(body.manualSellable).toBe(3);
            expect(body.error).toContain('봇이 운용 중인 10주 제외');
            expect(m.sell).not.toHaveBeenCalled();
        });

        it('worst: 같은 종목의 매도 둘이 동시에 와도 한 줄로 선다 — 둘 다 같은 수량을 보고 나가지 않는다', async () => {
            // 계좌에 수동 5주. 첫 매도가 체결되면 매도 가능 수량이 0이 된다.
            let held = 5;
            m.sellable.mockImplementation(async () => held);
            m.sell.mockImplementation(async (_s: string, qty: number) => {
                await new Promise((r) => setTimeout(r, 20));
                held -= qty;
                return { status: 'filled', orderId: 's-1', avgFilledPrice: 51 };
            });
            const [a, b] = await Promise.all([
                order({ ...sell, quantity: 5 }),
                order({ ...sell, quantity: 5 }),
            ]);
            expect([a.status, b.status].sort()).toEqual([200, 409]);
            expect(m.sell).toHaveBeenCalledTimes(1);
        });

        it('봇 포지션이 없으면 매도 가능 수량 전부(소수 주는 내린다)', async () => {
            m.sellable.mockResolvedValue(3.7);
            expect((await order(sell)).status).toBe(200);
            const res = await order({ ...sell, quantity: 4 });
            expect(res.status).toBe(409);
            expect((await res.json()).error).not.toContain('봇');
        });

        it('dry_run이면 봇 포지션이 모의라 빼지 않는다', async () => {
            m.config.mockResolvedValue(null);
            m.sellable.mockResolvedValue(3);
            m.positionBySymbol.mockResolvedValue({ quantity: 10 });
            expect((await order(sell)).status).toBe(200);
            expect(m.positionBySymbol).not.toHaveBeenCalled();
        });

        it.each([
            ['매도 가능 수량 조회 실패', () => m.sellable.mockRejectedValue(new Error('toss 503'))],
            ['매도 가능 수량을 못 읽음(null)', () => m.sellable.mockResolvedValue(null)],
            ['봇 포지션 조회 실패', () => m.positionBySymbol.mockRejectedValue('db down')],
            ['봇 미체결 매수 조회 실패', () => m.claimed.mockRejectedValue('db down')],
        ])('worst: %s → 502, 주문을 내지 않는다', async (_name, arrange) => {
            arrange();
            const res = await order(sell);
            expect(res.status).toBe(502);
            expect(m.insert).not.toHaveBeenCalled();
            expect(m.sell).not.toHaveBeenCalled();
        });
    });
});

describe('GET /api/orders', () => {
    it('결말이 안 난 주문을 그 주문의 계좌로 다시 물은 뒤 목록을 준다', async () => {
        let askedIn: string | undefined;
        m.unresolved.mockResolvedValue([
            { id: 1, broker: 'meritz', brokerOrderId: 'mz-1' },
            { id: 2, broker: 'toss', brokerOrderId: null },
        ]);
        m.getOrder.mockImplementation(async () => {
            askedIn = currentBroker();
            return { status: 'FILLED', filledQuantity: 2, avgFilledPrice: 50 };
        });
        m.recent.mockResolvedValue([{ id: 1, status: 'filled' }]);

        const res = await ordersGET(get('/api/orders'));
        expect(await res.json()).toEqual([{ id: 1, status: 'filled' }]);
        expect(askedIn).toBe('meritz');
        expect(m.getOrder).toHaveBeenCalledTimes(1);
        expect(m.update).toHaveBeenCalledWith(
            expect.anything(),
            1,
            expect.objectContaining({ status: 'filled', filledQuantity: 2, filledPrice: 50 }),
        );
    });

    it('worst: 브로커 재조회가 실패해도(한 건이든 전체든) 목록은 준다', async () => {
        m.unresolved.mockResolvedValue([{ id: 1, broker: 'toss', brokerOrderId: 't-1' }]);
        m.getOrder.mockRejectedValue('toss down');
        expect((await ordersGET(get('/api/orders'))).status).toBe(200);
        expect(m.update).not.toHaveBeenCalled();

        m.unresolved.mockRejectedValue(new Error('db down'));
        expect((await ordersGET(get('/api/orders'))).status).toBe(200);
    });
});

describe('manualStatusFromDetail', () => {
    const detail = (status: string, filledQuantity = 0) =>
        ({ status, filledQuantity, avgFilledPrice: filledQuantity ? 50 : null }) as never;

    it.each([
        ['FILLED', 2, 'filled', true],
        // 체결 수량을 못 읽은 "체결"은 닫지 않는다.
        ['FILLED', 0, 'pending', false],
        ['REJECTED', 0, 'rejected', true],
        ['CANCELED', 0, 'canceled', true],
        // 일부 체결 뒤 취소: 체결분이 있으므로 취소로 닫지 않는다.
        ['CANCELED', 1, 'partial', true],
        ['PARTIAL_FILLED', 1, 'partial', false],
        ['PENDING', 0, 'pending', false],
    ])('%s (체결 %i주) → %s', (status, filled, expected, terminal) => {
        const out = manualStatusFromDetail(detail(status, filled));
        expect(out.status).toBe(expected);
        expect(out.filledQuantity).toBe(filled);
        expect(out.resolvedAt instanceof Date).toBe(terminal);
    });
});
