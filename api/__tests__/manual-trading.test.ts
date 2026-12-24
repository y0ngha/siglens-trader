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
    claimedIds: vi.fn(),
    botOrders: vi.fn(),
    hasExits: vi.fn(),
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
    getManual: vi.fn(),
    listed: vi.fn(),
    cancel: vi.fn(),
    modify: vi.fn(),
    resting: vi.fn(),
    cancelExits: vi.fn(),
    byRequest: vi.fn(),
    session: vi.fn(),
    extended: vi.fn(),
    note: vi.fn(),
    list: vi.fn(),
    knownIds: vi.fn(),
    reservation: vi.fn(),
}));

vi.mock('../_lib/db', () => ({ getDb: () => ({ fake: 'db' }) }));
vi.mock('../_lib/auth', () => ({ isAuthenticated: () => m.auth() }));
vi.mock('@y0ngha/siglens-core', async (orig) => ({
    ...(await orig<object>()),
    isEtRegularSessionOpen: () => m.sessionOpen(),
}));
vi.mock('../../lib/market-session', async (orig) => ({
    ...(await orig<object>()),
    sessionAt: () => m.session(),
}));
vi.mock('../_lib/extended-price', () => ({
    extendedPrice: (...a: unknown[]) => m.extended(...a),
}));
vi.mock('../../lib/data/live-price', () => ({
    fetchLivePriceDetail: (...a: unknown[]) => m.quote(...a),
}));
// 분할은 실제 DB로 따로 본다(`api/__tests__/stock-splits.integration.test.ts`).
vi.mock('../_lib/stock-splits', () => ({ isAwaitingSplit: async () => false }));
vi.mock('../../lib/db/queries', () => ({
    getConfigValue: (...a: unknown[]) => m.config(...a),
    getOpenPositions: (...a: unknown[]) => m.openPositions(...a),
    getOpenPositionBySymbol: (...a: unknown[]) => m.positionBySymbol(...a),
    getBotClaimedBuyQuantities: (...a: unknown[]) => m.claimed(...a),
    getBotClaimedBuyOrderIds: (...a: unknown[]) => m.claimedIds(...a),
    getPendingSubmittedOrders: (...a: unknown[]) => m.botOrders(...a),
    hasUnbookedBotSell: async (_db: unknown, symbol: string) =>
        ((await m.botOrders()) as Array<{ symbol: string; side: string }>).some(
            (o) => o.symbol === symbol && o.side === 'sell',
        ),
    getTrackedTossOrderIds: async () => new Set(),
}));
vi.mock('../../lib/db/manual-orders', () => ({
    NOT_ACCEPTED: 'not-accepted',
    REPLACEMENT_UNKNOWN: 'replacement-unknown',
    chainFilled: async (_db: unknown, o: { filledQuantity: number }) => o.filledQuantity,
    getListedOrder: (...a: unknown[]) => m.listed(...a),
    originalIdOf: (o: { clientOrderId?: string }) =>
        o.clientOrderId?.startsWith('amend-') ? 7 : null,
    noteCancel: async (...a: unknown[]) =>
        (await m.note(...a)) ?? { rejectReason: null, cancelRequestedAt: null },
    getManualBrokerOrderIds: (...a: unknown[]) => m.knownIds(...a),
    insertManualOrder: (...a: unknown[]) => m.insert(...a),
    // 실제 장부처럼 undefined인 칸은 건드리지 않는다.
    updateManualOrder: (db: unknown, id: number, u: object) =>
        m.update(
            db,
            id,
            Object.fromEntries(Object.entries(u).filter(([, value]) => value !== undefined)),
        ),
    getRecentManualOrders: (...a: unknown[]) => m.recent(...a),
    getUnresolvedManualOrders: (...a: unknown[]) => m.unresolved(...a),
    getManualOrder: (...a: unknown[]) => m.getManual(...a),
    getManualOrderByRequest: (...a: unknown[]) => m.byRequest(...a),
    isLiveManualOrder: (o: { status: string; resolvedAt: unknown }) =>
        o.resolvedAt == null && ['submitted', 'pending', 'partial'].includes(o.status),
    replacementKey: (id: number) => `amend-${id}-x`,
    getLiveManualOrders: (...a: unknown[]) => m.resting(...a),
}));
vi.mock('../../lib/db/conditional-orders', () => ({
    cancelPriceExits: (...a: unknown[]) => m.cancelExits(...a),
    hasPriceExits: (...a: unknown[]) => m.hasExits(...a),
    getConditionalOrder: (...a: unknown[]) => m.reservation(...a),
    getConditionalOrderByRequest: async () => undefined,
}));
vi.mock('../../lib/sleep', () => ({ sleep: async () => {} }));
vi.mock('../../lib/trading/account', () => ({
    getBuyingPower: (...a: unknown[]) => m.cash(...a),
    getHoldings: (...a: unknown[]) => m.holdings(...a),
    getSellableQuantity: (...a: unknown[]) => m.sellable(...a),
    cancelOrder: (...a: unknown[]) => m.cancel(...a),
}));
vi.mock('../../lib/trading/orders', () => ({
    executeBuyOrder: (...a: unknown[]) => m.buy(...a),
    executeSellOrder: (...a: unknown[]) => m.sell(...a),
    getOrder: (...a: unknown[]) => m.getOrder(...a),
    modifyOrder: (...a: unknown[]) => m.modify(...a),
    listBrokerOrders: (...a: unknown[]) => m.list(...a),
}));

import { GET as quoteGET } from '../quote';
import { GET as accountsGET } from '../accounts';
import { GET as ordersGET, POST as ordersPOST } from '../orders';
import { manualStatusFromDetail, refreshManualOrders } from '../_lib/manual-orders';
import { UnknownOutcomeError } from '../../lib/trading/types';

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

/** 앱이 취소하는 까닭과, 그것을 낸 시각. */
const because = (rejectReason: string) => ({ rejectReason, cancelRequestedAt: expect.any(Date) });

beforeEach(() => {
    vi.resetAllMocks();
    process.env.BROKER = 'toss,meritz';
    m.auth.mockResolvedValue(true);
    m.sessionOpen.mockReturnValue(true);
    m.session.mockReturnValue({ kind: 'regular' });
    m.config.mockResolvedValue('auto');
    m.openPositions.mockResolvedValue([]);
    m.positionBySymbol.mockResolvedValue(undefined);
    m.claimed.mockResolvedValue(new Map());
    m.claimedIds.mockResolvedValue([]);
    m.botOrders.mockResolvedValue([]);
    m.hasExits.mockResolvedValue(false);
    m.extended.mockResolvedValue(null);
    m.cash.mockResolvedValue(1000);
    m.holdings.mockResolvedValue([]);
    m.sellable.mockResolvedValue(10);
    m.insert.mockImplementation(async (_db, p) => ({
        id: 7,
        status: 'submitted',
        broker: currentBroker(),
        ...p,
    }));
    m.update.mockImplementation(async (_db, id, u) => ({ id, ...u }));
    m.recent.mockResolvedValue([]);
    m.listed.mockResolvedValue(undefined);
    m.unresolved.mockResolvedValue([]);
    m.resting.mockResolvedValue([]);
    m.cancel.mockResolvedValue(undefined);
    m.list.mockResolvedValue([]);
    m.knownIds.mockResolvedValue(new Set());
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

    it('현재가와 전일 대비(금액, %)를 돌려준다', async () => {
        m.quote.mockResolvedValue({ source: 'fmp_quote', price: 102, previousClose: 100 });
        const body = await (await quoteGET(get('/api/quote?symbol=aapl'))).json();
        expect(body).toEqual({
            symbol: 'AAPL',
            name: null,
            price: 102,
            previousClose: 100,
            change: 2,
            changePct: 2,
            open: null,
            dayHigh: null,
            dayLow: null,
            volume: null,
            waiting: false,
            marketOpen: true,
            session: 'regular',
            opensAt: expect.any(String),
            closesAt: expect.any(String),
            monthUntil: expect.any(String),
            extended: null,
            extendedFailed: false,
        });
        expect(m.quote).toHaveBeenCalledWith('AAPL', { log: false });
        expect(m.extended).not.toHaveBeenCalled();
    });

    it.each([
        [
            '장중: 오늘 마감과 내일 개장',
            '2026-12-22T17:00:00Z',
            '2026-12-23T14:30',
            '2026-12-22T21:00',
            '2027-01-21T21:00',
        ],
        [
            '한국 저녁: 오늘 밤의 장',
            '2026-12-23T10:00:00Z',
            '2026-12-23T14:30',
            '2026-12-23T21:00',
            '2027-01-22T21:00',
        ],
        [
            // 30일 뒤가 토요일이면 그다음 장까지다.
            '조기 마감과 성탄절 휴장',
            '2026-12-24T16:00:00Z',
            '2026-12-28T14:30',
            '2026-12-24T18:00',
            '2027-01-25T21:00',
        ],
    ])(
        '다음 개장과 마감, 30일 예약의 끝을 시각으로 준다: %s',
        async (_name, now, opensAt, closesAt, monthUntil) => {
            vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
            m.quote.mockResolvedValue({ source: 'fmp_quote', price: 102, previousClose: 100 });
            const body = await (await quoteGET(get('/api/quote?symbol=AAPL'))).json();
            expect(body).toMatchObject({
                opensAt: `${opensAt}:00.000Z`,
                closesAt: `${closesAt}:00.000Z`,
                monthUntil: `${monthUntil}:00.000Z`,
            });
            vi.useRealTimers();
        },
    );

    describe('장이 열렸는데 FMP가 아직 어제 시세를 줄 때', () => {
        const openedAt = Date.parse('2026-12-22T14:30:00Z');
        const ask = async (at: number) => {
            vi.useFakeTimers({ toFake: ['Date'], now: openedAt + 20_000 });
            m.quote.mockResolvedValue({
                source: 'fmp_quote',
                price: 2.62,
                previousClose: 2.95,
                open: 2.82,
                dayHigh: 2.9,
                dayLow: 2.6,
                volume: 37_000_000,
                at,
            });
            try {
                return (await quoteGET(get('/api/quote?symbol=LAES'))).json();
            } finally {
                vi.useRealTimers();
            }
        };
        const yesterday = Date.parse('2026-12-21T21:00:00Z');

        it('증권사에 오늘 장의 체결을 물어 그것을 준다. 등락은 어제 종가 대비고, 어제의 고가와 거래량은 싣지 않는다', async () => {
            m.extended.mockResolvedValue({
                price: 3.05,
                volume: null,
                at: openedAt,
                source: 'toss',
            });
            const body = await ask(yesterday);
            expect(body).toMatchObject({
                price: 3.05,
                previousClose: 2.62,
                waiting: false,
                open: null,
                dayHigh: null,
                volume: null,
                extended: null,
            });
            expect(body.changePct).toBeCloseTo(16.41, 1);
            expect(m.extended.mock.calls[0][2]).toEqual({
                kind: 'regular',
                start: openedAt,
                end: Date.parse('2026-12-22T21:00:00Z'),
            });
        });

        it('worst: 증권사도 모르면 어제 종가라고 알린다. 등락을 지어내지 않는다', async () => {
            for (const answer of [() => null, () => Promise.reject(new Error('403'))]) {
                m.extended.mockImplementation(async () => answer());
                expect(await ask(yesterday)).toMatchObject({
                    price: 2.62,
                    waiting: true,
                    change: null,
                    changePct: null,
                });
            }
        });

        it('오늘의 체결이면 묻지 않는다', async () => {
            expect(await ask(openedAt)).toMatchObject({ previousClose: 2.95, waiting: false });
            expect(m.extended).not.toHaveBeenCalled();
        });
    });

    describe('정규장 밖', () => {
        const after = { kind: 'after', start: 1, end: 2 };
        const ask = async (query = '') =>
            (await quoteGET(get(`/api/quote?symbol=AAPL${query}`))).json();
        beforeEach(() => {
            m.session.mockReturnValue(after);
            m.quote.mockResolvedValue({
                source: 'fmp_quote',
                price: 200,
                previousClose: 160,
                name: 'Apple Inc.',
                volume: 5_000,
            });
        });

        it('지금 거래되는 가격을 정규장 종가와 섞지 않고 따로 싣는다. 등락은 종가 대비다', async () => {
            m.extended.mockResolvedValue({ price: 205, volume: 70, at: 1, source: 'fmp' });
            expect(await ask('&broker=meritz')).toMatchObject({
                name: 'Apple Inc.',
                price: 200,
                changePct: 25,
                volume: 5_000,
                session: 'after',
                // 한산한 종목은 몇 시간 전 체결일 수 있어 시각을 같이 준다.
                extended: {
                    price: 205,
                    change: 5,
                    changePct: 2.5,
                    volume: 70,
                    at: 1,
                    source: 'fmp',
                },
                extendedFailed: false,
            });
            expect(m.extended).toHaveBeenCalledWith('AAPL', 'meritz', after);
            await ask();
            expect(m.extended).toHaveBeenLastCalledWith('AAPL', 'toss', after);
        });

        it('체결이 없는 것과 못 읽은 것을 가른다', async () => {
            m.extended.mockResolvedValue(null);
            expect(await ask()).toMatchObject({ extended: null, extendedFailed: false });
            m.extended.mockRejectedValue(new Error('403'));
            expect(await ask()).toMatchObject({
                price: 200,
                extended: null,
                extendedFailed: true,
            });
        });

        it('worst: 정규장 종가를 못 읽었으면 시간외 가격만 준다. 등락은 모른다', async () => {
            m.quote.mockResolvedValue({ source: 'fmp_quote', price: null });
            m.extended.mockResolvedValue({ price: 205, volume: null, at: 1, source: 'toss' });
            expect(await ask()).toMatchObject({
                price: null,
                extended: { price: 205, change: null, changePct: null },
            });
        });

        it('설정에 없는 계좌는 400', async () => {
            expect((await quoteGET(get('/api/quote?symbol=AAPL&broker=kiwoom'))).status).toBe(400);
        });
    });

    it('시가는 오늘 장의 것이 확실할 때만 준다. 고가와 저가는 있는 대로', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const quote = {
            source: 'fmp_quote',
            price: 102,
            previousClose: 100,
            open: 101,
            dayHigh: 103,
            dayLow: 99,
            at: Date.parse('2026-12-22T15:00:00Z'),
        };
        m.quote.mockResolvedValue(quote);
        const at = async (iso: string) => {
            vi.setSystemTime(new Date(iso));
            return (await quoteGET(get('/api/quote?symbol=AAPL'))).json();
        };
        expect(await at('2026-12-22T15:00:00Z')).toMatchObject({
            open: 101,
            dayHigh: 103,
            dayLow: 99,
        });
        // 개장 직후(09:30 ~ 09:34 ET)에는 어제 시가가 남아 있을 수 있다.
        expect(await at('2026-12-22T14:34:00Z')).toMatchObject({ open: null });
        // 다음 날 개장 전: 어제 장의 시가다.
        expect(await at('2026-12-23T13:00:00Z')).toMatchObject({ open: null });
        vi.useRealTimers();
    });

    it('worst: 가격을 못 읽으면 null이다. 0으로 채우지 않는다', async () => {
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

    it('계좌마다 그 계좌의 컨텍스트에서 현금, 보유를 읽고, 보유를 봇 몫과 수동 몫으로 가른다', async () => {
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
                        // 그 가운데 아직 포지션에 오르지 않은 것.
                        botUnbooked: 2,
                        manualQuantity: 3,
                        // 결과를 모르는 봇 매수가 섞여 있어 내 몫의 평단을 셀 수 없다.
                        manualAvgPrice: null,
                    },
                ],
            },
            {
                broker: 'meritz',
                cash: 2000,
                error: null,
                holdings: [
                    expect.objectContaining({
                        symbol: 'NVDA',
                        botQuantity: 0,
                        botUnbooked: 0,
                        manualQuantity: 2,
                    }),
                ],
            },
        ]);
    });

    it.each([
        ['봇이 $100에 산 10주와 내가 $50에 산 5주', 15, 1250 / 15, [10, '100'], 50],
        ['봇의 것이 없으면 증권사 평단 그대로다', 5, 50, null, 50],
        ['증권사 평단을 못 읽었다', 15, 0, [10, '100'], null],
        ['장부와 맞지 않아 음수가 된다', 15, 60, [10, '100'], null],
        ['모두 봇의 것이다', 10, 100, [10, '100'], null],
    ] as const)('내 몫의 평단: %s', async (_name, quantity, avgPrice, bot, expected) => {
        m.holdings.mockResolvedValue([us('AAPL', quantity, { avgPrice })]);
        m.openPositions.mockResolvedValue(
            bot ? [{ symbol: 'AAPL', quantity: bot[0], avgPrice: bot[1] }] : [],
        );
        m.claimed.mockResolvedValue(new Map());
        const [{ holdings }] = await (await accountsGET(get('/api/accounts'))).json();
        const mine = holdings[0].manualAvgPrice;
        expect(mine == null ? null : Number(mine.toFixed(6))).toBe(expected);
    });

    it.each([
        ['보유가 봇의 매수보다 늦게 따라온다', 3, 8, 2, 0],
        ['산 것만 있고 아직 포지션이 없다', 2, 0, 2, 2],
        ['모두 포지션에 올랐다', 8, 8, 0, 0],
    ])('결과를 확인하는 중인 봇 매수: %s', async (_name, quantity, booked, claimed, expected) => {
        m.holdings.mockResolvedValue([us('AAPL', quantity)]);
        m.openPositions.mockResolvedValue(
            booked ? [{ symbol: 'AAPL', quantity: booked, avgPrice: '100' }] : [],
        );
        m.claimed.mockResolvedValue(new Map(claimed ? [['AAPL', claimed]] : []));
        const [{ holdings }] = await (await accountsGET(get('/api/accounts'))).json();
        expect(holdings[0].botUnbooked).toBe(expected);
    });

    it('dry_run에서는 봇 포지션이 모의라 봇 몫이 0이다', async () => {
        m.config.mockResolvedValue(null);
        m.holdings.mockResolvedValue([us('AAPL', 13)]);
        const body = await (await accountsGET(get('/api/accounts'))).json();
        expect(m.openPositions).not.toHaveBeenCalled();
        expect(body[0].holdings[0]).toMatchObject({ botQuantity: 0, manualQuantity: 13 });
    });

    it('worst: 한 계좌의 조회 실패는 그 계좌의 error: 현금 0, 빈 보유로 채우지 않고 다른 계좌는 그대로', async () => {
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

    it('worst: 봇 포지션을 못 읽으면 보유를 내지 않는다. 봇의 주식이 수동 몫으로 보이면 안 된다', async () => {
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
    ])('400: %s: 주문을 내지 않는다', async (_name, body) => {
        expect((await order(body)).status).toBe(400);
        expect(m.insert).not.toHaveBeenCalled();
        expect(m.buy).not.toHaveBeenCalled();
    });

    it('정규장이 아니면 409: 시장가 주문을 내지 않는다', async () => {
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
        expect(m.buy).toHaveBeenCalledWith('AAPL', 2, inserted.clientOrderId, undefined);
        expect(inserted.limitPrice).toBeUndefined();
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

    describe('내기 직전에 같은 종목의 걸린 주문을 다시 묻는다', () => {
        const resting = [1, 2].map((id) => ({ id, broker: 'toss', brokerOrderId: `r-${id}` }));
        const buy = { broker: 'toss', symbol: 'AAPL', side: 'buy', quantity: 1 };

        it('그 체결을 먼저 적고 낸다. 수동 몫은 체결된 순서로 센다', async () => {
            m.resting.mockResolvedValue(resting);
            m.getOrder.mockResolvedValue({ status: 'FILLED', filledQuantity: 3 });
            m.buy.mockImplementation(async () => {
                expect(m.update.mock.calls.map(([, id]) => id)).toEqual([1, 2]);
                return { status: 'filled', orderId: 'b-1' };
            });
            expect((await order(buy)).status).toBe(200);
            expect(m.buy).toHaveBeenCalledTimes(1);
        });

        it.each([
            ['장부를 못 읽었다', () => m.resting.mockRejectedValue(new Error('db blip'))],
            [
                '조회가 실패했다',
                () => {
                    m.resting.mockResolvedValue(resting);
                    m.getOrder.mockRejectedValue(new Error('toss 503'));
                },
            ],
        ])('worst: %s: 주문은 낸다. 손절이 조회 실패에 막히면 안 된다', async (_name, arrange) => {
            arrange();
            expect((await order(buy)).status).toBe(200);
            expect(m.buy).toHaveBeenCalledTimes(1);
        });

        it('worst: 조회가 멈추면 3초만 기다리고 낸다', async () => {
            vi.useFakeTimers();
            m.resting.mockResolvedValue(resting);
            m.getOrder.mockImplementation(() => new Promise(() => {}));
            const res = order(buy);
            await vi.advanceTimersByTimeAsync(2900);
            expect(m.buy).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(200);
            expect((await res).status).toBe(200);
            vi.useRealTimers();
        });

        it('worst: 주문을 적지 못하면 내지 않고, 주문이 없는 502로 답한다. 예약은 그것을 보고 다시 시도한다', async () => {
            m.insert.mockRejectedValue(new Error('db blip'));
            const res = await order(buy);
            expect(res.status).toBe(502);
            const body = await res.json();
            expect(body.error).toBe('주문을 기록하지 못해 내지 않았습니다: db blip');
            expect(body.order).toBeUndefined();
            expect(m.buy).not.toHaveBeenCalled();
        });
    });

    it('미체결(pending)은 결말을 닫지 않는다. 조회 때 브로커에 다시 묻는다', async () => {
        m.buy.mockResolvedValue({ status: 'pending', orderId: 'b-2', avgFilledPrice: null });
        await order(buy);
        const update = m.update.mock.calls[0][2];
        expect(update).toMatchObject({ status: 'pending', brokerOrderId: 'b-2' });
        expect(update.resolvedAt).toBeUndefined();
        expect(update.filledQuantity).toBeUndefined();
    });

    it('worst: 결말이 안 났는데 주문 번호도 없으면 "처리 중"으로 두지 않는다. 다시 물을 길이 없다', async () => {
        m.buy.mockResolvedValue({ status: 'pending', orderId: '', avgFilledPrice: null });
        const res = await order(buy);
        expect(res.status).toBe(502);
        expect((await res.json()).error).toContain('증권사 앱');
        expect(m.update.mock.calls[0][2]).toMatchObject({
            status: 'error',
            rejectReason: 'no-order-id',
        });
    });

    it('edge: "체결"인데 체결 수량이 0이면 닫지 않는다. 0주 체결로 적으면 수동 몫에서 영영 빠진다', async () => {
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

    it('worst: 주문이 나간 뒤 기록에 실패하면 "주문은 나갔다"고 알린다. 다시 누르면 두 번째 주문이다', async () => {
        m.update.mockRejectedValue(new Error('db down'));
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const res = await order(buy);
        expect(res.status).toBe(502);
        const body = await res.json();
        expect(body.error).toContain('주문은 나갔지만');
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

    it('worst: 주문 호출이 던지면 거절이 아니라 "확인 필요"다. 502, 장부는 error', async () => {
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

    describe('요청 번호: 응답을 받지 못해 다시 눌러도 두 번 사지 않는다', () => {
        const requestId = 'a0a0a0a0-0000-4000-8000-00000000000a';

        it('처음이면 그 번호로 적고 낸다', async () => {
            expect((await order({ ...buy, requestId })).status).toBe(200);
            expect(m.byRequest).toHaveBeenCalledWith(expect.anything(), requestId);
            expect(m.insert.mock.calls[0][1].clientOrderId).toBe(requestId);
            expect(m.buy.mock.calls[0][2]).toBe(requestId);
        });

        it('이미 낸 번호면 새로 내지 않고 그 주문을 돌려준다', async () => {
            const first = { ...buy, id: 3, symbol: 'AAPL', status: 'filled' };
            m.byRequest.mockResolvedValue(first);
            const res = await order({ ...buy, requestId });
            expect(res.status).toBe(200);
            // 화면이 새 주문의 성공으로 읽지 않게 따로 알린다.
            expect(await res.json()).toEqual({ order: first, duplicate: true });
            expect(m.insert).not.toHaveBeenCalled();
            expect(m.buy).not.toHaveBeenCalled();
        });

        it('worst: 그 주문의 결말을 모르면 "냈다"고 하지 않는다. 처음 답과 같이 앱에서 확인하라고 한다', async () => {
            m.byRequest.mockResolvedValue({ ...buy, id: 3, symbol: 'AAPL', status: 'error' });
            const res = await order({ ...buy, requestId });
            expect(res.status).toBe(502);
            const body = await res.json();
            expect(body.error).toContain('다시 누르지 말고 증권사 앱에서');
            expect(body.order).toMatchObject({ id: 3 });
            expect(m.buy).not.toHaveBeenCalled();
        });

        it.each([{ quantity: buy.quantity + 1 }, { side: 'sell' }, { symbol: 'MSFT' }])(
            'worst: 같은 번호에 다른 주문(%j)이면 409. 앞의 주문을 이번 것인 양 돌려주지 않는다',
            async (over) => {
                m.byRequest.mockResolvedValue({ ...buy, id: 3, symbol: 'AAPL', status: 'filled' });
                expect((await order({ ...buy, ...over, requestId })).status).toBe(409);
                expect(m.insert).not.toHaveBeenCalled();
            },
        );

        it.each(['', 'x', 7, `${requestId}0`])('번호의 모양이 다르면(%j) 400', async (bad) => {
            expect((await order({ ...buy, requestId: bad })).status).toBe(400);
            expect(m.buy).not.toHaveBeenCalled();
        });
    });

    describe('매도: 봇의 주식은 팔지 않는다', () => {
        const sell = { broker: 'toss', symbol: 'AAPL', side: 'sell', quantity: 3 };

        it('매도 가능 수량에서 봇 포지션을 뺀 만큼만 받는다', async () => {
            m.sellable.mockResolvedValue(13);
            m.positionBySymbol.mockResolvedValue({ quantity: 10 });
            expect((await order(sell)).status).toBe(200);
            expect(m.sell).toHaveBeenCalledWith('AAPL', 3, expect.any(String), undefined);

            const res = await order({ ...sell, quantity: 4 });
            expect(res.status).toBe(409);
            const body = await res.json();
            expect(body.manualSellable).toBe(3);
            expect(body.error).toContain('봇 10주 제외');
            expect(m.sell).toHaveBeenCalledTimes(1);
        });

        it('아직 포지션이 되지 않은 봇 매수(미체결, 확인 필요)도 봇 몫이다', async () => {
            m.sellable.mockResolvedValue(13);
            m.positionBySymbol.mockResolvedValue({ quantity: 6 });
            m.claimed.mockResolvedValue(new Map([['AAPL', 4]]));
            const res = await order({ ...sell, quantity: 4 });
            expect(res.status).toBe(409);
            const body = await res.json();
            expect(body.manualSellable).toBe(3);
            expect(body.error).toContain('봇 10주 제외');
            expect(m.sell).not.toHaveBeenCalled();
        });

        it('worst: 같은 종목의 매도 둘이 동시에 와도 한 줄로 선다. 둘 다 같은 수량을 보고 나가지 않는다', async () => {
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

        it('예약 매도(upTo): 걸어 둔 뒤 일부를 먼저 팔았으면 남은 만큼만 판다. 봇의 주식은 여전히 팔지 않는다', async () => {
            const { submitManualOrder } = await import('../orders');
            const reserved = (quantity: number) =>
                submitManualOrder({} as never, {
                    broker: 'toss',
                    symbol: 'AAPL',
                    side: 'sell',
                    quantity,
                    upTo: true,
                });
            m.sellable.mockResolvedValue(13);
            m.positionBySymbol.mockResolvedValue({ quantity: 10 });
            expect((await reserved(100)).status).toBe(200);
            expect(m.sell).toHaveBeenLastCalledWith('AAPL', 3, expect.any(String), undefined);
            // 장부에도 실제로 낸 수량을 적는다.
            expect(m.insert).toHaveBeenLastCalledWith(
                expect.anything(),
                expect.objectContaining({ quantity: 3 }),
            );
            // 팔 수 있는 것보다 적게 걸었으면 건 만큼만.
            await reserved(2);
            expect(m.sell).toHaveBeenLastCalledWith('AAPL', 2, expect.any(String), undefined);
            // 남은 것이 모두 봇의 주식이면 아무것도 팔지 않는다.
            m.sellable.mockResolvedValue(10);
            const res = await reserved(100);
            expect(res.status).toBe(409);
            expect((await res.json()).manualSellable).toBe(0);
            expect(m.sell).toHaveBeenCalledTimes(2);
        });

        describe('예약 매도(upTo)는 걸어 둔 내 지정가가 막지 못한다', () => {
            const fire = async (quantity = 3) => {
                const { submitManualOrder } = await import('../orders');
                return submitManualOrder({} as never, {
                    broker: 'toss',
                    symbol: 'AAPL',
                    side: 'sell',
                    quantity,
                    upTo: true,
                    conditionId: 9,
                });
            };
            /** 이 주문에 담지 못해 예약에 남은 수량. */
            const left = () => m.insert.mock.calls.at(-1)![1].fires.left;
            const resting = (id: number, side: 'buy' | 'sell', conditionId?: number) => ({
                id,
                side,
                symbol: 'AAPL',
                broker: 'toss',
                status: 'pending',
                quantity: 3,
                filledQuantity: 0,
                limitPrice: '200' as string | null,
                brokerOrderId: `b-${id}`,
                conditionId: conditionId ?? null,
                resolvedAt: null,
            });
            const OPPOSITE = 'opposite-pending-order-exists';
            beforeEach(() => {
                // 주문에 묶여 있어도 보유에는 있다.
                m.holdings.mockResolvedValue([us('AAPL', 3)]);
                m.getOrder.mockResolvedValue({ status: 'CANCELED', filledQuantity: 0 });
                m.update.mockImplementation(async (_db, id, u) => ({
                    id,
                    quantity: 3,
                    resolvedAt: null,
                    ...u,
                }));
            });

            it('worst: 기다리는 시장가 매도는 거두지 않는다. 거두고 다시 내도 빨라지지 않고, 손절 둘이 서로 거두며 돈다', async () => {
                m.resting.mockResolvedValue([{ ...resting(1, 'sell'), limitPrice: null }]);
                m.sellable.mockResolvedValue(0);
                expect((await fire()).status).toBe(502);
                expect(m.cancel).not.toHaveBeenCalled();
            });

            it('지정가 매도가 주식을 묶고 있으면 그 주문을 취소하고 판다. 매수 주문은 두고 간다', async () => {
                m.resting.mockResolvedValue([resting(1, 'sell'), resting(2, 'buy')]);
                // 처음에는 묶여서 0주, 취소하면 풀린다.
                m.sellable.mockResolvedValueOnce(0).mockResolvedValue(3);
                expect((await fire()).status).toBe(200);
                expect(m.cancel.mock.calls).toEqual([['b-1']]);
                // 까닭은 취소를 내기 전에 적는다.
                expect(m.note).toHaveBeenCalledWith({}, 1, because('canceled-for-exit'));
                expect(m.note.mock.invocationCallOrder[0]).toBeLessThan(
                    m.cancel.mock.invocationCallOrder[0],
                );
                expect(m.sell).toHaveBeenCalledWith('AAPL', 3, expect.any(String), undefined);
            });

            it('팔 주식이 모자라지 않으면 걸어 둔 매도를 건드리지 않는다', async () => {
                m.resting.mockResolvedValue([resting(1, 'sell')]);
                m.sellable.mockResolvedValue(3);
                expect((await fire()).status).toBe(200);
                expect(m.cancel).not.toHaveBeenCalled();
            });

            it('취소가 확정된 뒤 풀린 주식이 늦게 보여도 기다렸다가 판다', async () => {
                m.resting.mockResolvedValue([resting(1, 'sell')]);
                m.sellable
                    .mockResolvedValueOnce(0)
                    .mockResolvedValueOnce(0)
                    .mockResolvedValueOnce(0)
                    .mockResolvedValue(3);
                expect((await fire()).status).toBe(200);
                expect(m.sell).toHaveBeenCalledWith('AAPL', 3, expect.any(String), undefined);
            });

            it.each([
                ['취소했는데도 풀리지 않는다', () => {}],
                [
                    '취소가 확정되지 않는다',
                    () => m.getOrder.mockResolvedValue({ status: 'PENDING', filledQuantity: 0 }),
                ],
                [
                    '취소도 조회도 실패했다',
                    () => {
                        m.cancel.mockRejectedValue(new Error('down'));
                        m.getOrder.mockRejectedValue(new Error('down'));
                    },
                ],
                ['장부를 못 읽었다', () => m.resting.mockRejectedValue(new Error('db down'))],
            ])(
                'worst: %s: 주문이 없는 502다. 409면 감시가 손절을 실패로 끝내고 다시 보지 않는다',
                async (_name, arrange) => {
                    m.resting.mockResolvedValue([resting(1, 'sell')]);
                    m.sellable.mockResolvedValue(0);
                    arrange();
                    const res = await fire();
                    expect(res.status).toBe(502);
                    const body = await res.json();
                    expect(body.order).toBeUndefined();
                    expect(body.error).toBe('다른 주문이 주식을 묶고 있습니다.');
                    expect(m.sell).not.toHaveBeenCalled();
                },
            );

            it('worst: 일부만 풀렸으면 그만큼 바로 팔고, 몇 주가 남았는지 예약에 적는다. 남은 것은 예약이 계속 지킨다', async () => {
                m.resting.mockResolvedValue([resting(1, 'sell'), resting(2, 'sell')]);
                m.holdings.mockResolvedValue([us('AAPL', 6)]);
                m.sellable.mockResolvedValueOnce(0).mockResolvedValue(3);
                m.getOrder.mockImplementation(async (id) => ({
                    status: id === 'b-1' ? 'CANCELED' : 'PENDING',
                    filledQuantity: 0,
                }));
                expect((await fire(6)).status).toBe(200);
                expect(left()).toBe(3);
                expect(m.sell).toHaveBeenCalledWith('AAPL', 3, expect.any(String), undefined);
            });

            it('worst: 앱이 모르는 주문이 묶고 있어도 같다. 취소할 것이 없어도 가진 만큼은 남은 것으로 센다', async () => {
                m.holdings.mockResolvedValue([us('AAPL', 10)]);
                m.sellable.mockResolvedValue(4);
                await fire(10);
                expect(left()).toBe(6);
                expect(m.sell).toHaveBeenCalledWith('AAPL', 4, expect.any(String), undefined);
                m.sellable.mockResolvedValue(0);
                expect((await fire(10)).status).toBe(502);
                expect(m.cancel).not.toHaveBeenCalled();
            });

            it('worst: 몇 주를 가졌는지 셀 수 없어도 지금 팔 수 있는 것은 판다. 나머지는 남은 것으로 둔다', async () => {
                m.sellable.mockResolvedValue(4);
                m.holdings.mockRejectedValue(new Error('down'));
                await fire(10);
                expect(left()).toBe(6);
                expect(m.sell).toHaveBeenCalledWith('AAPL', 4, expect.any(String), undefined);
            });

            it('가진 것보다 많이 건 예약이면 가진 것을 다 팔고 끝난다', async () => {
                m.sellable.mockResolvedValue(3);
                await fire(10);
                expect(left()).toBe(0);
            });

            it('취소하는 중이면 직접 낸 매도에는 풀린 만큼이라도 팔지 않고 잠시 뒤에 하라고 한다', async () => {
                m.resting.mockResolvedValue([resting(2, 'sell', 9)]);
                m.sellable.mockResolvedValue(1);
                m.getOrder.mockResolvedValue({ status: 'PENDING', filledQuantity: 0 });
                const res = await order(sell);
                expect(res.status).toBe(502);
                expect((await res.json()).error).toContain('먼저 걸어 둔 매도를 취소하는 중입니다');
                expect(m.sell).not.toHaveBeenCalled();
            });

            it('걸어 둔 매도가 그사이 체결됐으면 남은 것만 판다', async () => {
                m.resting.mockResolvedValue([resting(1, 'sell')]);
                m.holdings.mockResolvedValue([us('AAPL', 2)]);
                m.sellable.mockResolvedValue(2);
                m.cancel.mockRejectedValue(new Error('이미 체결된 주문입니다.'));
                m.getOrder.mockResolvedValue({ status: 'FILLED', filledQuantity: 3 });
                expect((await fire(5)).status).toBe(200);
                expect(m.sell).toHaveBeenCalledWith('AAPL', 2, expect.any(String), undefined);
            });

            it('걸어 둔 매수 때문에 증권사가 거절하면 그 매수를 취소하고 다시 낸다', async () => {
                m.resting.mockResolvedValue([resting(2, 'buy')]);
                m.sell.mockResolvedValueOnce({ status: 'rejected', rejectReason: OPPOSITE });
                const res = await fire();
                expect((await res.json()).order.status).toBe('filled');
                expect(m.cancel.mock.calls).toEqual([['b-2']]);
                expect(m.sell).toHaveBeenCalledTimes(2);
                // 거절된 주문의 멱등 키를 다시 쓰면 같은 거절이 돌아온다.
                expect(m.sell.mock.calls[1][2]).not.toBe(m.sell.mock.calls[0][2]);
            });

            it('직접 낸 주문은 예약이 건 것만 치운다. 그것은 앱이 다시 건다', async () => {
                m.resting.mockResolvedValue([resting(1, 'sell'), resting(2, 'sell', 9)]);
                m.sellable.mockResolvedValueOnce(0).mockResolvedValue(3);
                expect((await order({ ...sell, quantity: 3 })).status).toBe(200);
                expect(m.cancel.mock.calls).toEqual([['b-2']]);
                expect(m.note).toHaveBeenCalledWith(
                    expect.anything(),
                    2,
                    because('canceled-for-order'),
                );
            });

            it('직접 낸 매수가 익절 때문에 거절되면 익절을 치우고 다시 산다', async () => {
                m.resting.mockResolvedValue([resting(1, 'sell'), resting(2, 'sell', 9)]);
                m.buy.mockResolvedValueOnce({ status: 'rejected', rejectReason: OPPOSITE });
                const res = await order({ ...sell, side: 'buy' });
                expect((await res.json()).order.status).toBe('filled');
                expect(m.cancel.mock.calls).toEqual([['b-2']]);
            });

            it('직접 낸 매도는 남의 주문을 취소하지 않고 이유를 보여준다', async () => {
                m.resting.mockResolvedValue([resting(1, 'sell'), resting(2, 'buy')]);
                m.sell.mockResolvedValue({ status: 'rejected', rejectReason: OPPOSITE });
                expect((await (await order(sell)).json()).order).toMatchObject({
                    status: 'rejected',
                    rejectReason: OPPOSITE,
                });
                m.sellable.mockResolvedValue(0);
                expect((await order(sell)).status).toBe(409);
                expect(m.cancel).not.toHaveBeenCalled();
            });
        });

        describe('봇의 매도가 나가 있는 동안', () => {
            // NVDA 봇 3주와 내 2주. 봇의 3주 매도가 접수돼 증권사는 2주만 팔 수 있다고 하는데 장부의 봇 포지션은 아직 3주다.
            beforeEach(() => {
                m.hasExits.mockResolvedValue(true);
                m.sellable.mockResolvedValue(2);
                m.positionBySymbol.mockResolvedValue({ quantity: 3 });
                m.botOrders.mockResolvedValue([
                    { symbol: 'AAPL', side: 'sell', status: 'pending' },
                ]);
            });

            it('worst: 두 번 빼서 "팔 주식이 없다"고 하지 않는다. 주문이 없는 502라 손절은 다음 틱이 다시 본다', async () => {
                const { submitManualOrder } = await import('../orders');
                const res = await submitManualOrder({} as never, {
                    broker: 'toss',
                    symbol: 'AAPL',
                    side: 'sell',
                    quantity: 2,
                    upTo: true,
                });
                expect(res.status).toBe(502);
                const body = await res.json();
                expect(body.error).toContain('봇의 매도가 끝나지 않았습니다');
                expect(body).not.toHaveProperty('order');
                expect(m.sell).not.toHaveBeenCalled();
            });

            it('그래도 충분하면 판다. 다른 종목의 매도나 봇의 매수는 상관없다', async () => {
                m.sellable.mockResolvedValue(5);
                expect((await order({ ...sell, quantity: 2 })).status).toBe(200);
                m.sellable.mockResolvedValue(2);
                m.botOrders.mockResolvedValue([
                    { symbol: 'MSFT', side: 'sell' },
                    { symbol: 'AAPL', side: 'buy' },
                ]);
                expect((await order({ ...sell, quantity: 2 })).status).toBe(409);
            });

            it('worst: 내 주식이 남았는지 셀 수 없으니 손절을 지우지 않는다', async () => {
                // 봇 3주와 내 4주. 봇의 3주는 증권사에서 이미 팔렸고 장부에는 아직 있다. 내 2주를 팔면 2주가 남는데, 장부의
                // 봇 몫 3주를 빼면 하나도 없는 것으로 보인다.
                const sellTwo = async () => {
                    m.sellable.mockResolvedValueOnce(7).mockResolvedValue(2);
                    m.holdings.mockResolvedValue([us('AAPL', 2)]);
                    expect((await order({ ...sell, quantity: 2 })).status).toBe(200);
                };
                await sellTwo();
                expect(m.holdings).toHaveBeenCalled();
                expect(m.cancelExits).not.toHaveBeenCalled();
                // 봇의 매도가 없으면 남은 2주는 봇의 것이다.
                m.botOrders.mockResolvedValue([]);
                await sellTwo();
                expect(m.cancelExits).toHaveBeenCalledTimes(1);
            });
        });

        describe('다시 살 때 옛 손절, 익절을 먼저 치운다', () => {
            const buyIt = () => order({ ...sell, side: 'buy' });
            const soldAt = new Date(Date.now() - 60 * 60_000);
            const soldInApp = (over = {}) => ({
                orderId: 't-5',
                side: 'SELL',
                quantity: 3,
                filledQuantity: 3,
                orderedAt: soldAt,
                filledAt: null,
                ...over,
            });
            beforeEach(() => {
                m.hasExits.mockResolvedValue(true);
                m.sellable.mockResolvedValue(0);
                m.list.mockResolvedValue([soldInApp()]);
            });
            it('worst: 증권사 앱에서 다 판 뒤 다시 사면 옛 손절이 1분 안에 새 주식을 판다. 주문을 내기 전에 취소한다', async () => {
                m.holdings.mockResolvedValue([]);
                expect((await buyIt()).status).toBe(200);
                expect(m.cancelExits.mock.calls.map((c) => c.slice(1, 3))).toEqual([
                    ['toss', 'AAPL'],
                ]);
                expect(m.cancelExits.mock.invocationCallOrder[0]).toBeLessThan(
                    m.buy.mock.invocationCallOrder[0],
                );
                // 판 뒤에 건 것은 옛것이 아니다.
                expect(m.cancelExits.mock.calls[0][4]).toEqual(soldAt);
                // 방금 건 것도 옛것이 아니다. 산 주식이 보유에 아직 안 보일 수 있다.
                m.list.mockResolvedValue([
                    soldInApp(),
                    soldInApp({ filledAt: new Date() }),
                    soldInApp({ side: 'BUY', orderedAt: new Date() }),
                ]);
                await buyIt();
                const placedBefore = m.cancelExits.mock.calls[1][4] as Date;
                expect(Date.now() - placedBefore.getTime()).toBeGreaterThanOrEqual(10 * 60_000);
                expect(m.hasExits.mock.calls[1][3]).toEqual(placedBefore);
            });

            it.each([
                ['판 기록이 없다', () => m.list.mockResolvedValue([])],
                [
                    '산 기록과 체결되지 않은 매도뿐이다',
                    () =>
                        m.list.mockResolvedValue([
                            soldInApp({ side: 'BUY' }),
                            soldInApp({ filledQuantity: 0 }),
                        ]),
                ],
                [
                    '보유가 잠깐 비어 왔다',
                    () => m.holdings.mockResolvedValueOnce([]).mockResolvedValue([us('AAPL', 5)]),
                ],
            ])(
                'worst: %s: 아직 없는 주식에 미리 건 손절일 수 있다. 지우지 않는다',
                async (_name, arrange) => {
                    m.holdings.mockResolvedValue([]);
                    arrange();
                    expect((await buyIt()).status).toBe(200);
                    expect(m.cancelExits).not.toHaveBeenCalled();
                },
            );

            it('내 주식이 있으면 그대로 둔다. 걸어 둔 것이 없으면 증권사에 묻지도 않는다', async () => {
                m.holdings.mockResolvedValue([us('AAPL', 5)]);
                await buyIt();
                m.hasExits.mockResolvedValue(false);
                m.holdings.mockClear();
                await buyIt();
                expect(m.cancelExits).not.toHaveBeenCalled();
                expect(m.holdings).not.toHaveBeenCalled();
            });

            it.each([
                ['보유를 읽지 못했다', () => m.holdings.mockRejectedValue(new Error('toss 503'))],
                ['주문 목록을 읽지 못했다', () => m.list.mockRejectedValue(new Error('down'))],
            ])(
                'worst: %s: 사지 않는다. 옛 손절이 남아 있으면 산 주식을 곧바로 판다',
                async (_name, arrange) => {
                    m.holdings.mockResolvedValue([]);
                    arrange();
                    const res = await buyIt();
                    expect(res.status).toBe(502);
                    // 주문이 실려 있지 않아야 예약의 매수가 다음 분에 다시 본다.
                    expect(await res.json()).toEqual({
                        error: expect.stringContaining('사지 않았습니다'),
                    });
                    expect(m.buy).not.toHaveBeenCalled();
                    expect(m.cancelExits).not.toHaveBeenCalled();
                },
            );

            it('worst: 답이 늦다: 확인이 끝나기 전에 사면 늦은 답이 새 주식을 보고 옛 손절을 남긴다. 사지 않는다', async () => {
                vi.useFakeTimers({ shouldAdvanceTime: true });
                let answer = (_rows: unknown[]) => {};
                m.holdings.mockReturnValue(new Promise((resolve) => (answer = resolve)));
                const buying = buyIt();
                await vi.advanceTimersByTimeAsync(9_000);
                expect(m.buy).not.toHaveBeenCalled();
                await vi.advanceTimersByTimeAsync(1_500);
                expect((await buying).status).toBe(502);
                expect(m.buy).not.toHaveBeenCalled();
                answer([]);
            });

            it('결말을 모르는 봇의 매도가 있어 셀 수 없는 것은 다시 물어도 같다. 매수를 며칠씩 막지 않는다', async () => {
                m.botOrders.mockResolvedValue([{ symbol: 'AAPL', side: 'sell' }]);
                expect((await buyIt()).status).toBe(200);
                expect(m.cancelExits).not.toHaveBeenCalled();
            });
        });

        describe('다 팔았으면 남은 손절, 익절 예약을 취소한다', () => {
            /** 팔기 전과 뒤의 매도 가능 수량. 뒤의 것은 따로 주지 않으면 보유 수량과 같다. */
            let sellable: { before: number; after: number | null };
            let sold = false;
            const left = (quantity: number, after: number | null = quantity, before = 10) => {
                m.holdings.mockResolvedValue(quantity > 0 ? [us('AAPL', quantity)] : []);
                sellable = { before, after };
            };
            const sellIt = async (over = {}) => {
                sold = false;
                await order({ ...sell, ...over });
            };
            const canceled = () => m.cancelExits.mock.calls.map((c) => c.slice(1, 3));
            beforeEach(() => {
                m.hasExits.mockResolvedValue(true);
                left(0);
                m.sellable.mockImplementation(async () =>
                    sold ? sellable.after : sellable.before,
                );
                m.sell.mockImplementation(async () => {
                    sold = true;
                    return { status: 'filled', orderId: 's-1', avgFilledPrice: 51 };
                });
            });

            it('내 주식이 남지 않았을 때만. 봇의 주식만 남은 것도 다 판 것이다', async () => {
                left(2);
                await sellIt();
                expect(canceled()).toEqual([]);
                left(0);
                m.holdings.mockResolvedValue([us('MSFT', 5)]);
                await sellIt();
                expect(canceled()).toEqual([['toss', 'AAPL']]);
                m.positionBySymbol.mockResolvedValue({ quantity: 10 });
                left(10, 10, 13);
                await sellIt({ broker: 'meritz' });
                expect(canceled()).toEqual([
                    ['toss', 'AAPL'],
                    ['meritz', 'AAPL'],
                ]);
            });

            it('worst: 보유가 비어서 왔는데 매도 가능 수량이 남아 있거나 모르면 지우지 않는다. 못 읽은 것이 0으로 올 수 있다', async () => {
                left(0, 7);
                await sellIt();
                left(0, null);
                await sellIt();
                // 종목 행은 있는데 수량이 깨져 0이 된 경우도 같다.
                left(0, 7);
                m.holdings.mockResolvedValue([us('aapl', 0)]);
                await sellIt();
                expect(canceled()).toEqual([]);
            });

            it('메리츠가 종목을 소문자로 줘도 내 주식이다', async () => {
                left(7, 0); // 7주를 들고 있지만 지정가 매도가 묶고 있어 지금 팔 수 있는 것은 없다
                m.holdings.mockResolvedValue([us('aapl', 7)]);
                await sellIt();
                expect(canceled()).toEqual([]);
            });

            it('worst: 아직 포지션이 아닌 봇 매수는 체결된 만큼만 봇 것이다. 모르면 손절을 지우지 않는다', async () => {
                const filled = (n: number) =>
                    m.getOrder.mockResolvedValue({ status: 'PARTIAL_FILLED', filledQuantity: n });
                m.claimedIds.mockResolvedValue(['bot-1']);
                left(5, 5, 20);
                // 하나도 체결되지 않았다: 남은 5주는 내 것이다.
                filled(0);
                await sellIt();
                expect(canceled()).toEqual([]);
                // 5주가 체결됐다: 남은 5주는 봇 것이고 내 주식은 다 팔았다. 남겨 두면 다시 샀을 때 옛 손절이 판다.
                filled(5);
                await sellIt();
                expect(canceled()).toHaveLength(1);
                // 증권사가 답하지 않거나, 체결됐다는데 수량이 깨졌거나, 번호를 모른다: 짐작으로 지우지 않는다.
                m.getOrder.mockRejectedValue(new Error('timeout'));
                await sellIt();
                left(0, 0, 20);
                m.getOrder.mockResolvedValue({ status: 'FILLED', filledQuantity: 0 });
                await sellIt();
                m.claimedIds.mockResolvedValue([null]);
                await sellIt();
                expect(canceled()).toHaveLength(1);
            });

            it('edge: 1주가 안 되게 남은 것은 앱에서 팔 수 없으니 다 판 것이다', async () => {
                left(0.7);
                await sellIt();
                expect(canceled()).toHaveLength(1);
            });

            it('worst: 보유가 한 번 비어 왔다고 지우지 않는다. 다시 물어 있으면 그대로 둔다', async () => {
                left(0);
                m.holdings.mockResolvedValueOnce([]).mockResolvedValue([us('AAPL', 7)]);
                await sellIt();
                expect(canceled()).toEqual([]);
            });

            it('아직 체결되지 않았거나 거절됐으면 건드리지 않는다', async () => {
                m.sell.mockResolvedValue({ status: 'pending', orderId: 's-2' });
                await sellIt();
                m.sell.mockResolvedValue({ status: 'rejected', rejectReason: 'x' });
                await sellIt();
                expect(m.holdings).not.toHaveBeenCalled();
                expect(canceled()).toEqual([]);
            });

            it('나중에 체결된 매도도 같다. 이미 체결로 적은 주문을 다시 물을 때는 하지 않는다', async () => {
                sold = true;
                const resting = {
                    id: 3,
                    broker: 'meritz',
                    symbol: 'AAPL',
                    side: 'sell',
                    status: 'pending',
                    brokerOrderId: 'b-3',
                    createdAt: new Date(),
                    resolvedAt: null,
                };
                m.getOrder.mockResolvedValue({ status: 'FILLED', filledQuantity: 3 });
                m.unresolved.mockResolvedValue([resting]);
                await refreshManualOrders({} as never);
                expect(canceled()).toEqual([['meritz', 'AAPL']]);
                m.unresolved.mockResolvedValue([{ ...resting, status: 'filled' }]);
                await refreshManualOrders({} as never);
                m.unresolved.mockResolvedValue([{ ...resting, side: 'buy' }]);
                await refreshManualOrders({} as never);
                expect(canceled()).toHaveLength(1);
            });

            it.each([
                ['보유 조회', () => m.holdings.mockRejectedValue(new Error('toss 503'))],
                ['취소', () => m.cancelExits.mockRejectedValue('db down')],
            ])('worst: %s가 실패해도 매도는 성공으로 답한다', async (_name, arrange) => {
                arrange();
                sold = false;
                const res = await order(sell);
                expect(res.status).toBe(200);
                expect((await res.json()).order.status).toBe('filled');
            });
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
    const MINUTE = 60_000;
    const open = (over: Record<string, unknown> = {}) => ({
        id: 1,
        broker: 'toss',
        symbol: 'AAPL',
        side: 'buy',
        quantity: 2,
        filledQuantity: 0,
        status: 'pending',
        resolvedAt: null,
        brokerOrderId: 't-1',
        createdAt: new Date(),
        ...over,
    });

    it('결말이 안 난 주문을 그 주문의 계좌로 다시 물은 뒤 목록을 준다', async () => {
        let askedIn: string | undefined;
        m.unresolved.mockResolvedValue([
            open({ id: 1, broker: 'meritz', brokerOrderId: 'mz-1' }),
            open({ id: 2, broker: 'toss', brokerOrderId: null, status: 'error' }),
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
        m.unresolved.mockResolvedValue([open({ id: 1, brokerOrderId: 't-1' })]);
        m.getOrder.mockRejectedValue('toss down');
        expect((await ordersGET(get('/api/orders'))).status).toBe(200);
        expect(m.update).not.toHaveBeenCalled();

        m.unresolved.mockRejectedValue(new Error('db down'));
        expect((await ordersGET(get('/api/orders'))).status).toBe(200);
    });

    it('증권사가 멈춰도 목록은 3초 안에 나간다. 물음은 뒤에서 이어지고, 그동안 겹쳐 돌지 않는다', async () => {
        vi.useFakeTimers();
        m.unresolved.mockResolvedValue([open()]);
        let answer: (v: unknown) => void = () => {};
        m.getOrder.mockImplementation(() => new Promise((r) => (answer = r)));
        const first = ordersGET(get('/api/orders'));
        await vi.advanceTimersByTimeAsync(3000);
        expect((await first).status).toBe(200);
        const second = ordersGET(get('/api/orders'));
        await vi.advanceTimersByTimeAsync(3000);
        await second;
        expect(m.unresolved).toHaveBeenCalledTimes(1);
        answer({ status: 'FILLED', filledQuantity: 2, avgFilledPrice: 50 });
        await vi.advanceTimersByTimeAsync(0);
        expect(m.update).toHaveBeenCalledWith(
            expect.anything(),
            1,
            expect.objectContaining({ status: 'filled' }),
        );
        vi.useRealTimers();
    });

    const three = () =>
        [1, 2, 3].map((id) => open({ id, symbol: `S${id}`, brokerOrderId: `t-${id}` }));
    const slow = () =>
        m.getOrder.mockImplementation(
            () =>
                new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 10_000)),
        );

    it('worst: 한 계좌가 느리면 8초까지만 묻고 미룬다. 늘 시간이 넘는 주문 하나가 뒤의 주문을 계속 가리지 않는다', async () => {
        vi.useFakeTimers();
        m.unresolved.mockResolvedValue(three());
        slow();
        for (let i = 1; i <= 3; i++) {
            const res = ordersGET(get('/api/orders'));
            await vi.advanceTimersByTimeAsync(3000);
            await res;
            await vi.advanceTimersByTimeAsync(60_000);
            expect(m.getOrder).toHaveBeenCalledTimes(i);
        }
        expect(m.getOrder.mock.calls.map(([id]) => id).sort()).toEqual(['t-1', 't-2', 't-3']);
        vi.useRealTimers();
    });

    describe('보유 동기화와 reconcile (목록의 8초를 쓰지 않는다)', () => {
        const db = { fake: 'db' } as never;
        const answer = (status: string, filledQuantity = 0) =>
            m.getOrder.mockResolvedValue({ status, filledQuantity, avgFilledPrice: null });

        it('느려도 다 묻고, 상태를 알지 못한 종목을 돌려준다', async () => {
            vi.useFakeTimers();
            m.unresolved.mockResolvedValue([
                ...three(),
                open({ id: 4, symbol: 'NOID', brokerOrderId: null, status: 'error' }),
            ]);
            slow();
            const all = refreshManualOrders(db);
            await vi.advanceTimersByTimeAsync(60_000);
            expect([...(await all)].sort()).toEqual(['NOID', 'S1', 'S2', 'S3']);
            expect(m.getOrder).toHaveBeenCalledTimes(3);
            // 물을 수 있었던 종목은 빠진다.
            answer('PENDING');
            expect([...(await refreshManualOrders(db))]).toEqual(['NOID']);
            vi.useRealTimers();
        });

        it('시간을 정하면 넘을 때 멈춘다. 못 물은 종목은 모르는 것이다', async () => {
            vi.useFakeTimers();
            m.unresolved.mockResolvedValue(
                Array.from({ length: 20 }, (_, i) => open({ id: i, symbol: `S${i}` })),
            );
            slow();
            const all = refreshManualOrders(db, { budgetMs: 60_000 });
            await vi.advanceTimersByTimeAsync(80_000);
            expect((await all).size).toBe(20);
            expect(m.getOrder).toHaveBeenCalledTimes(7);
            vi.useRealTimers();
        });

        it('worst: "체결"인데 몇 주인지 모르면 아는 것이 아니다. 0주로 적지 않는다', async () => {
            m.unresolved.mockResolvedValue([open()]);
            answer('FILLED', 0);
            expect([...(await refreshManualOrders(db))]).toEqual(['AAPL']);
            expect(m.update).not.toHaveBeenCalled();
        });
    });

    describe('주문 번호를 모르는 주문은 증권사의 목록에서 찾는다', () => {
        const db = { fake: 'db' } as never;
        const at = (minutes: number) => new Date(Date.now() + minutes * MINUTE);
        const lost = (over = {}) =>
            open({
                brokerOrderId: null,
                status: 'submitted',
                quantity: 2,
                limitPrice: '50',
                createdAt: at(-6),
                ...over,
            });
        const listed = (over = {}) => ({
            orderId: 't-9',
            symbol: 'AAPL',
            side: 'BUY',
            quantity: 2,
            limitPrice: 50,
            amended: false,
            orderedAt: at(-6),
            ...over,
        });
        const updates = () => m.update.mock.calls.map((c) => [c[1], c[2]]);
        /** 그사이 다른 조회가 번호를 찾았으면 덮지 않는다. */
        const ifNoNumber = true;
        beforeEach(() => {
            // 줄을 선 뒤 장부를 다시 읽는다.
            m.getManual.mockImplementation(async (_db, id) =>
                (await m.unresolved()).find((o: { id: number }) => o.id === id),
            );
        });

        it('하나뿐이면 그 주문이다. 번호를 잇고 상태를 묻는다', async () => {
            m.unresolved.mockResolvedValue([lost()]);
            m.list.mockResolvedValue([listed()]);
            m.update.mockImplementation(async (_db, id, u) => ({ ...lost(), id, ...u }));
            m.getOrder.mockResolvedValue({ status: 'PENDING', filledQuantity: 0 });
            await ordersGET(get('/api/orders'));
            expect(updates()[0]).toEqual([
                1,
                { status: 'pending', brokerOrderId: 't-9', rejectReason: null, ifNoNumber },
            ]);
            expect(m.getOrder).toHaveBeenCalledWith('t-9');
        });

        it.each([
            ['하나도 없다', []],
            ['가격이 다르다', [{ limitPrice: 50.01 }]],
            ['시장가다', [{ limitPrice: null }]],
            ['수량이 다르다', [{ quantity: 3 }]],
            ['방향이 다르다', [{ side: 'SELL' }]],
            ['증권사 앱에서 정정한 것이다', [{ amended: true }]],
            ['우리 주문보다 먼저 냈다', [{ orderedAt: at(-9) }]],
            ['한참 뒤에 냈다', [{ orderedAt: at(5) }]],
            ['이미 장부에 있다', [{ orderId: 't-1' }]],
        ])('%s: 접수되지 않은 것이다', async (_name, rows) => {
            m.unresolved.mockResolvedValue([lost()]);
            m.list.mockResolvedValue(rows.map(listed));
            m.knownIds.mockResolvedValue(new Set(['t-1']));
            await ordersGET(get('/api/orders'));
            expect(updates()).toEqual([
                [
                    1,
                    {
                        status: 'rejected',
                        rejectReason: 'not-accepted',
                        resolvedAt: expect.any(Date),
                        ifNoNumber,
                    },
                ],
            ]);
            expect(m.getOrder).not.toHaveBeenCalled();
        });

        it.each([
            ['둘 이상이다', () => m.list.mockResolvedValue([listed(), listed({ orderId: 't-8' })])],
            ['목록을 못 읽었다', () => m.list.mockRejectedValue(new Error('down'))],
        ])('worst: %s: 짐작하지 않고 확인을 안내한다', async (_name, arrange) => {
            m.unresolved.mockResolvedValue([lost()]);
            arrange();
            await ordersGET(get('/api/orders'));
            expect(updates()).toEqual([[1, { status: 'error', rejectReason: 'no-order-id' }]]);
        });

        it('낸 지 5분이 안 됐으면 목록에 아직 오르지 않았을 수 있다. 없다고 끝내지 않는다', async () => {
            m.unresolved.mockResolvedValue([lost({ createdAt: at(-4) })]);
            await ordersGET(get('/api/orders'));
            expect(m.list).toHaveBeenCalledTimes(1);
            expect(m.update).not.toHaveBeenCalled();
        });

        it('worst: 지금 나가고 있는 같은 주문을 제 것으로 잇지 않는다. 그 주문이 끝난 뒤에 찾는다', async () => {
            let answered = (_: object) => {};
            m.buy.mockReturnValue(new Promise((resolve) => (answered = resolve)));
            const sending = order({ broker: 'toss', symbol: 'AAPL', side: 'buy', quantity: 2 });
            await vi.waitFor(() => expect(m.buy).toHaveBeenCalled());
            m.unresolved.mockResolvedValue([lost({ status: 'error', createdAt: at(-1) })]);
            const refreshing = refreshManualOrders(db);
            await new Promise((r) => setTimeout(r, 20));
            expect(m.list).not.toHaveBeenCalled();
            answered({ status: 'pending', orderId: 't-9' });
            await sending;
            await refreshing;
            expect(m.list).toHaveBeenCalledTimes(1);
        });

        it('worst: 줄을 서는 사이 다른 조회가 번호를 찾았으면 다시 찾지 않는다', async () => {
            m.unresolved.mockResolvedValue([lost()]);
            m.getManual.mockResolvedValue(lost({ brokerOrderId: 't-9', status: 'pending' }));
            m.getOrder.mockResolvedValue({ status: 'PENDING', filledQuantity: 0 });
            expect((await refreshManualOrders(db)).size).toBe(0);
            expect(m.list).not.toHaveBeenCalled();
            expect(m.getOrder).toHaveBeenCalledWith('t-9');
        });

        it('worst: 봇이 같은 시장가를 내는 중이면 어느 쪽의 것인지 모른다. 지정가면 봇의 것이 아니다', async () => {
            m.botOrders.mockResolvedValue([
                { symbol: 'AAPL', side: 'buy', quantity: 2, tossOrderId: null },
            ]);
            m.unresolved.mockResolvedValue([lost({ limitPrice: null, status: 'error' })]);
            m.list.mockResolvedValue([listed({ limitPrice: null })]);
            await refreshManualOrders(db);
            expect(m.update).not.toHaveBeenCalled();
            m.unresolved.mockResolvedValue([lost()]);
            m.list.mockResolvedValue([listed()]);
            m.getOrder.mockResolvedValue({ status: 'PENDING', filledQuantity: 0 });
            await refreshManualOrders(db);
            expect(updates()[0][1]).toMatchObject({ brokerOrderId: 't-9' });
        });

        it('둘 이상인 채로 다음 장이 열렸으면 가장 많이 체결된 것으로 본다. 며칠이고 멈춰 있지 않는다', async () => {
            const days = { createdAt: at(-5 * 24 * 60) };
            m.unresolved.mockResolvedValue([lost({ status: 'error', ...days })]);
            const orderedAt = days.createdAt;
            m.list.mockResolvedValue([
                listed({ orderedAt, filledQuantity: 0 }),
                listed({ orderedAt, filledQuantity: 2, orderId: 't-8' }),
            ]);
            m.getOrder.mockResolvedValue({ status: 'FILLED', filledQuantity: 2 });
            await refreshManualOrders(db);
            expect(updates()[0][1]).toMatchObject({ brokerOrderId: 't-8' });
        });

        it('답을 받지 못한 주문(error)은 바로 찾아본다. 5분이 안 됐으면 없다고 끝내지는 않는다', async () => {
            m.unresolved.mockResolvedValue([lost({ status: 'error', createdAt: at(-1) })]);
            await ordersGET(get('/api/orders'));
            expect(m.list).toHaveBeenCalledTimes(1);
            expect(m.update).not.toHaveBeenCalled();
        });

        it('정정으로 생긴 행은 찾지 않는다. 원주문이 끝날 때 맞춘다', async () => {
            m.unresolved.mockResolvedValue([lost({ clientOrderId: 'amend-1-x' })]);
            await ordersGET(get('/api/orders'));
            expect(m.list).not.toHaveBeenCalled();
            expect(updates()).toEqual([[1, { status: 'error', rejectReason: 'no-order-id' }]]);
        });
    });

    it('하루가 지나도록 묻지 못한 주문은 확인 필요로 바꾼다. 이미 확인 필요면 그대로 둔다', async () => {
        // 거래일로 센다. 25시간 전이면 주말이나 휴장에 돌릴 때 아직 끝나지 않은 날이다.
        const old = { createdAt: new Date(Date.now() - 7 * 24 * 60 * MINUTE) };
        m.unresolved.mockResolvedValue([
            open({ id: 1, ...old }),
            open({ id: 2, ...old, status: 'error' }),
        ]);
        m.getOrder.mockRejectedValue(new Error('down'));
        await ordersGET(get('/api/orders'));
        expect(m.update).toHaveBeenCalledTimes(1);
        expect(m.update.mock.calls[0].slice(1)).toEqual([
            1,
            { status: 'error', rejectReason: 'lookup-failed' },
        ]);
    });

    it('조회에 실패했던 주문을 다시 읽으면 "조회하지 못했습니다"를 지운다', async () => {
        m.unresolved.mockResolvedValue([open({ status: 'error', rejectReason: 'lookup-failed' })]);
        m.getOrder.mockResolvedValue({ status: 'FILLED', filledQuantity: 2, avgFilledPrice: 50 });
        await ordersGET(get('/api/orders'));
        expect(m.update.mock.calls[0][2]).toMatchObject({ status: 'filled', rejectReason: null });
    });

    it('worst: 한 주문의 기록 실패가 같은 계좌의 다음 주문을 막지 않는다', async () => {
        m.unresolved.mockResolvedValue([
            open({ id: 1, brokerOrderId: null, status: 'submitted', createdAt: new Date(0) }),
            open({ id: 2, brokerOrderId: 't-2' }),
        ]);
        m.update.mockImplementation(async (_db, id, u) => {
            if (id === 1) throw new Error('db blip');
            return { id, ...u };
        });
        m.getOrder.mockResolvedValue({ status: 'FILLED', filledQuantity: 2, avgFilledPrice: 50 });
        await ordersGET(get('/api/orders'));
        expect(m.update).toHaveBeenCalledWith(
            expect.anything(),
            2,
            expect.objectContaining({ status: 'filled' }),
        );
    });
});

describe('지정가 주문의 취소와 정정 (브로커가 던지는 경우)', () => {
    const live = (over: Record<string, unknown> = {}) => ({
        id: 7,
        broker: 'toss',
        symbol: 'AAPL',
        side: 'buy',
        quantity: 10,
        filledQuantity: 0,
        limitPrice: '95',
        status: 'pending',
        resolvedAt: null,
        brokerOrderId: 't-1',
        createdAt: new Date(),
        ...over,
    });
    const detail = (status: string, filledQuantity = 0) => ({
        orderId: 't-1',
        status,
        filledQuantity,
        avgFilledPrice: filledQuantity ? 95 : null,
        canceledAt: null,
    });
    beforeEach(() => {
        // 7번이 원주문, 8번이 정정으로 적는 새 행(번호를 받기 전에는 비어 있다).
        const amended = {
            id: 8,
            limitPrice: '96',
            status: 'submitted',
            clientOrderId: 'amend-7-x',
        };
        let number: string | null = null;
        m.getManual.mockImplementation(async (_db, id) =>
            id === 8 ? live({ ...amended, brokerOrderId: number }) : live(),
        );
        m.update.mockImplementation(async (_db, id, u) => {
            if (id === 8) number = u.brokerOrderId ?? number;
            const row = id === 8 ? { ...amended, brokerOrderId: number } : { id };
            return { ...live(row), ...u };
        });
        m.insert.mockImplementation(async (_db, p) => ({
            ...live({ ...amended, brokerOrderId: null }),
            ...p,
        }));
        m.getOrder.mockResolvedValue(detail('PENDING'));
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('취소가 접수됐지만 아직 확정 전이면 살아 있는 주문을 그대로 돌려준다', async () => {
        const res = await order({ action: 'cancel', id: 7 });
        expect(res.status).toBe(200);
        expect((await res.json()).order.status).toBe('pending');
        expect(m.cancel).toHaveBeenCalledWith('t-1');
        expect(m.getOrder).toHaveBeenCalledTimes(3);
    });

    it('worst: 취소가 실패하고 주문이 살아 있으면 502와 사유', async () => {
        m.cancel.mockRejectedValue(new Error('취소 접수 불가 시간'));
        const res = await order({ action: 'cancel', id: 7 });
        expect(res.status).toBe(502);
        expect((await res.json()).error).toBe('취소하지 못했습니다: 취소 접수 불가 시간');
    });

    it('worst: 취소가 실패하고 상태도 못 읽으면 아는 상태로 502', async () => {
        m.cancel.mockRejectedValue('down');
        m.getOrder.mockRejectedValue(new Error('down'));
        const res = await order({ action: 'cancel', id: 7 });
        expect(res.status).toBe(502);
        expect((await res.json()).order.status).toBe('pending');
    });

    it('주문 번호가 없는 주문은 브로커에 묻지 않고 증권사 앱을 안내한다', async () => {
        m.getManual.mockResolvedValue(live({ status: 'submitted', brokerOrderId: null }));
        const res = await order({ action: 'cancel', id: 7 });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toContain('증권사 앱');
        expect(m.cancel).not.toHaveBeenCalled();
    });

    it.each([
        ['filled', '이미 체결된 주문입니다.'],
        ['canceled', '이미 취소된 주문입니다.'],
        ['replaced', '이미 정정된 주문입니다.'],
        ['rejected', '이미 끝난 주문입니다.'],
    ])('이미 %s인 주문은 409: %s', async (status, error) => {
        m.getManual.mockResolvedValue(live({ status, resolvedAt: new Date() }));
        const res = await order({ action: 'cancel', id: 7 });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(error);
    });

    it('worst: 정정 전에 주문 상태를 못 읽으면 정정을 보내지 않는다', async () => {
        m.getOrder.mockRejectedValue(new Error('toss 503'));
        const res = await order({ action: 'amend', id: 7, limitPrice: 96 });
        expect(res.status).toBe(502);
        expect(m.modify).not.toHaveBeenCalled();
    });

    it('worst: 정정하려는 순간 이미 체결됐으면 409', async () => {
        m.getOrder.mockResolvedValue(detail('FILLED', 10));
        const res = await order({ action: 'amend', id: 7, limitPrice: 96 });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('이미 체결된 주문입니다.');
        expect(m.modify).not.toHaveBeenCalled();
    });

    /** 정정으로 적은 새 행(8번)에 마지막으로 남은 결과. */
    const newRow = () => m.update.mock.calls.filter(([, id]) => id === 8).at(-1)?.[2];

    it('정정은 새 행부터 적고 낸다. 응답의 번호로 그 행을 잇는다', async () => {
        m.modify.mockImplementation(async () => {
            expect(m.insert).toHaveBeenCalledTimes(1);
            return { orderId: 't-2' };
        });
        const res = await order({ action: 'amend', id: 7, limitPrice: 96 });
        expect(res.status).toBe(200);
        expect(m.insert.mock.calls[0][1]).toEqual({
            symbol: 'AAPL',
            side: 'buy',
            quantity: 10,
            clientOrderId: 'amend-7-x',
            limitPrice: 96,
        });
        expect(m.update).toHaveBeenCalledWith(expect.anything(), 8, {
            status: 'pending',
            brokerOrderId: 't-2',
        });
        expect((await res.json()).order.id).toBe(8);
    });

    it('worst: 새 행을 적지 못하면 정정을 보내지 않는다', async () => {
        m.insert.mockRejectedValue(new Error('db down'));
        await expect(order({ action: 'amend', id: 7, limitPrice: 96 })).rejects.toThrow('db down');
        expect(m.modify).not.toHaveBeenCalled();
    });

    it('worst: 정정은 접수됐는데 새 주문 번호를 모르면 확인 필요로 적고 502', async () => {
        m.modify.mockResolvedValue({ orderId: '' });
        const res = await order({ action: 'amend', id: 7, limitPrice: 96 });
        expect(res.status).toBe(502);
        expect((await res.json()).error).toContain('새 주문 번호를 받지 못했습니다');
        expect(newRow()).toMatchObject({ status: 'error', rejectReason: 'no-order-id' });
    });

    it.each([
        ['아직 정정 대기로 읽힌다', 'PENDING_REPLACE'],
        ['정정됐다', 'REPLACED'],
    ])(
        'worst: 정정됐는지 모른 채 끊겼고 기존 주문은 %s: 실패라고 하지 않고, 바꾸려던 가격의 행을 확인 필요로 남긴다',
        async (_name, status) => {
            m.modify.mockRejectedValue(new UnknownOutcomeError('timeout'));
            m.getOrder
                .mockResolvedValueOnce(detail('PENDING'))
                .mockResolvedValue(detail(status, 4));
            const res = await order({ action: 'amend', id: 7, limitPrice: 96 });
            expect(res.status).toBe(502);
            const { error } = await res.json();
            expect(error).toContain('정정됐는지 확인하지 못했습니다');
            expect(error).toContain('증권사 앱에서');
            expect(newRow()).toMatchObject({ status: 'error', rejectReason: 'amend-unknown' });
        },
    );

    it('worst: 끊긴 사이 기존 주문이 체결됐으면 정정은 되지 않은 것이다', async () => {
        m.modify.mockRejectedValue(new UnknownOutcomeError('timeout'));
        m.getOrder.mockResolvedValueOnce(detail('PENDING')).mockResolvedValue(detail('FILLED', 10));
        const res = await order({ action: 'amend', id: 7, limitPrice: 96 });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe('이미 체결된 주문입니다.');
        expect(newRow()).toMatchObject({ status: 'rejected' });
    });

    it('worst: 증권사가 정정을 거절했으면 새 행을 거절로 닫고 사유를 준다. 기존 주문은 그대로다', async () => {
        m.modify.mockRejectedValue(new Error('정정할 수 없습니다'));
        const res = await order({ action: 'amend', id: 7, limitPrice: 96 });
        expect(res.status).toBe(502);
        const body = await res.json();
        expect(body.error).toBe('정정하지 못했습니다: 정정할 수 없습니다');
        expect(body.order).toMatchObject({ id: 7, status: 'pending' });
        expect(newRow()).toMatchObject({ status: 'rejected', rejectReason: '정정할 수 없습니다' });
        // 새 행을 닫은 뒤에 기존 주문을 읽는다. 증권사 앱에서 이미 정정된 주문이면 "잇는 주문이 없다"가 드러나야 한다.
        expect(m.update.mock.calls.map(([, id]) => id)).toEqual([7, 8, 7]);
    });

    it('worst: 거절을 기록하지 못해도 사유는 준다', async () => {
        m.modify.mockRejectedValue(new Error('정정할 수 없습니다'));
        m.update.mockImplementation(async (_db, id, u) => {
            if (id === 8) throw new Error('db down');
            return { ...live({ id }), ...u };
        });
        const res = await order({ action: 'amend', id: 7, limitPrice: 96 });
        expect((await res.json()).error).toBe('정정하지 못했습니다: 정정할 수 없습니다');
    });

    it.each([
        ['살아 있다', 'PENDING', '정정이 거절됐습니다. 기존 주문은 그대로 걸려 있습니다.'],
        ['그사이 체결됐다', 'FILLED', '이미 체결된 주문입니다.'],
    ])(
        'worst: 접수된 정정이 나중에 거절됐고(토스 REPLACE_REJECTED) 기존 주문은 %s',
        async (_name, status, error) => {
            m.modify.mockResolvedValue({ orderId: 't-2' });
            m.update.mockImplementation(async (_db, id, u) => ({
                ...live({ id, brokerOrderId: id === 8 ? 't-2' : 't-1' }),
                ...u,
            }));
            m.getOrder
                .mockResolvedValueOnce(detail('PENDING'))
                .mockImplementation(async (id: string) =>
                    id === 't-2' ? detail('REPLACE_REJECTED') : detail(status, 10),
                );
            const res = await order({ action: 'amend', id: 7, limitPrice: 96 });
            expect(res.status).toBe(409);
            const body = await res.json();
            expect(body.error).toBe(error);
            expect(body.order.id).toBe(7);
        },
    );

    it('worst: 수량을 바꾼 새 주문이 거절되면 성공으로 답하지 않는다. 기존 주문은 이미 취소됐다', async () => {
        m.getOrder
            .mockResolvedValueOnce(detail('PENDING'))
            .mockResolvedValue(detail('CANCELED', 0));
        m.buy.mockResolvedValue({ status: 'rejected', rejectReason: 'stock-restricted' });
        const res = await order({ action: 'amend', id: 7, limitPrice: 96, quantity: 12 });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toBe(
            '기존 주문은 취소됐고 새 주문은 실패했습니다: stock-restricted',
        );
    });

    it('worst: 정정이 나간 뒤 기록에 실패하면 "나갔다"고 알린다', async () => {
        m.modify.mockResolvedValue({ orderId: 't-2' });
        m.update.mockImplementation(async (_db, id, u) => {
            if (id === 8) throw new Error('db down');
            return { ...live({ id }), ...u };
        });
        const res = await order({ action: 'amend', id: 7, limitPrice: 96 });
        expect(res.status).toBe(502);
        expect((await res.json()).error).toContain('정정은 됐지만');
    });

    it('수량 정정: 취소하는 사이 체결된 만큼 새 주문에서 뺀다', async () => {
        m.getOrder
            .mockResolvedValueOnce(detail('PENDING'))
            .mockResolvedValue(detail('CANCELED', 2));
        m.buy.mockResolvedValue({ status: 'pending', orderId: 't-2' });
        const res = await order({ action: 'amend', id: 7, limitPrice: 96, quantity: 5 });
        expect(res.status).toBe(200);
        expect(m.buy).toHaveBeenCalledWith('AAPL', 3, expect.any(String), 96);
    });

    it('수량 정정: 취소하는 사이 바꾸려던 수량이 다 체결됐으면 새로 내지 않는다', async () => {
        m.getOrder
            .mockResolvedValueOnce(detail('PENDING'))
            .mockResolvedValue(detail('CANCELED', 5));
        const res = await order({ action: 'amend', id: 7, limitPrice: 96, quantity: 5 });
        expect(res.status).toBe(200);
        expect((await res.json()).order).toMatchObject({ status: 'partial', filledQuantity: 5 });
        expect(m.buy).not.toHaveBeenCalled();
    });

    it('수량 정정: 화면이 수량을 보여준 뒤에 체결된 만큼도 뺀다. 남은 5주를 4주로 바꾸는 사이 2주가 체결됐으면 2주', async () => {
        m.getManual.mockResolvedValue(live({ quantity: 5 }));
        m.update.mockImplementation(async (_db, id, u) => ({ ...live({ id, quantity: 5 }), ...u }));
        m.getOrder
            .mockResolvedValueOnce(detail('PARTIAL_FILLED', 2))
            .mockResolvedValue(detail('CANCELED', 2));
        m.buy.mockResolvedValue({ status: 'pending', orderId: 't-2' });
        const res = await order({
            action: 'amend',
            id: 7,
            limitPrice: 96,
            quantity: 4,
            remaining: 5,
        });
        expect(res.status).toBe(200);
        expect(m.buy).toHaveBeenCalledWith('AAPL', 2, expect.any(String), 96);
    });

    it('수량 정정: 바꾸려던 수량이 이미 다 체결됐으면 나머지를 취소만 한다', async () => {
        m.getManual.mockResolvedValue(live({ quantity: 5 }));
        m.update.mockImplementation(async (_db, id, u) => ({ ...live({ id, quantity: 5 }), ...u }));
        m.getOrder
            .mockResolvedValueOnce(detail('PARTIAL_FILLED', 3))
            .mockResolvedValue(detail('CANCELED', 3));
        const res = await order({
            action: 'amend',
            id: 7,
            limitPrice: 96,
            quantity: 2,
            remaining: 5,
        });
        expect(res.status).toBe(200);
        expect(m.cancel).toHaveBeenCalled();
        expect(m.buy).not.toHaveBeenCalled();
    });

    it('화면이 본 남은 수량이 이상하면 400', async () => {
        const res = await order({
            action: 'amend',
            id: 7,
            limitPrice: 96,
            quantity: 2,
            remaining: 0,
        });
        expect(res.status).toBe(400);
    });

    it('worst: 취소가 확정되지 않으면 새 주문을 내지 않는다. 둘 다 체결될 수 있다', async () => {
        const res = await order({ action: 'amend', id: 7, limitPrice: 96, quantity: 5 });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toContain('취소가 아직 확정되지 않아');
        expect(m.buy).not.toHaveBeenCalled();
    });

    it('worst: 취소한 뒤 새 주문이 실패하면 기존 주문은 취소됐다고 말한다', async () => {
        m.getOrder
            .mockResolvedValueOnce(detail('PENDING'))
            .mockResolvedValue(detail('CANCELED', 0));
        m.buy.mockRejectedValue(new Error('timeout'));
        const res = await order({ action: 'amend', id: 7, limitPrice: 96, quantity: 5 });
        expect(res.status).toBe(502);
        const { error } = await res.json();
        expect(error).toContain('기존 주문은 취소됐고 새 주문은 실패했습니다:');
        expect(error).toContain('timeout');
    });

    it('worst: 수량 정정에서 취소가 실패하면 새 주문을 내지 않는다', async () => {
        m.cancel.mockRejectedValue(new Error('거절'));
        const res = await order({ action: 'amend', id: 7, limitPrice: 96, quantity: 5 });
        expect(res.status).toBe(502);
        expect((await res.json()).error).toBe('정정하지 못했습니다: 거절');
        expect(m.buy).not.toHaveBeenCalled();
    });

    it('worst: 매수 수량을 늘릴 때 현금을 못 읽으면 취소하지 않는다. 줄이는 것은 묻지 않고 한다', async () => {
        m.cash.mockRejectedValue(new Error('toss 503'));
        const res = await order({ action: 'amend', id: 7, limitPrice: 95, quantity: 12 });
        expect(res.status).toBe(502);
        expect((await res.json()).error).toBe(
            '주문 가능 금액을 확인하지 못해 바꾸지 않았습니다: toss 503',
        );
        expect(m.cancel).not.toHaveBeenCalled();
        m.getOrder
            .mockResolvedValueOnce(detail('PENDING'))
            .mockResolvedValue(detail('CANCELED', 0));
        m.buy.mockResolvedValue({ status: 'pending', orderId: 't-2' });
        const fewer = await order({ action: 'amend', id: 7, limitPrice: 95, quantity: 8 });
        expect(fewer.status).toBe(200);
    });

    it('worst: 매도 수량을 늘릴 때 팔 수 있는 수량을 못 읽으면 취소하지 않는다', async () => {
        m.getManual.mockResolvedValue(live({ side: 'sell' }));
        m.update.mockImplementation(async (_db, id, u) => ({
            ...live({ id, side: 'sell' }),
            ...u,
        }));
        m.sellable.mockResolvedValue(null);
        const res = await order({ action: 'amend', id: 7, limitPrice: 96, quantity: 12 });
        expect(res.status).toBe(502);
        expect(m.cancel).not.toHaveBeenCalled();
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
        ['REPLACED', 0, 'replaced', true],
        // 정정 · 취소의 거절은 그 요청으로 생긴 주문 쪽에 남는다(원주문은 이전 상태로 돌아간다).
        ['REPLACE_REJECTED', 0, 'rejected', true],
        ['CANCEL_REJECTED', 0, 'rejected', true],
        // 정정으로 닫힌 원주문의 체결분은 그 행에 남는다.
        ['REPLACED', 2, 'replaced', true],
        ['PARTIAL_FILLED', 1, 'partial', false],
        ['PENDING', 0, 'pending', false],
    ])('%s (체결 %i주) → %s', (status, filled, expected, terminal) => {
        const out = manualStatusFromDetail(detail(status, filled));
        expect(out.status).toBe(expected);
        expect(out.filledQuantity).toBe(filled);
        expect(out.resolvedAt instanceof Date).toBe(terminal);
    });
});
