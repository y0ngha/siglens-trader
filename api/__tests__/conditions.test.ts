import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentBroker } from '../../lib/broker-context';

const m = vi.hoisted(() => ({
    /** 정규장 밖에서 거래되는 가격. 없으면 정규장 가격이다. */
    traded: undefined as number | undefined,
    refusal: null as string | null,
    auth: vi.fn(),
    cronAuth: vi.fn(),
    sessionOpen: vi.fn(),
    minutesLeft: vi.fn(),
    quote: vi.fn(),
    active: vi.fn(),
    recent: vi.fn(),
    insert: vi.fn(),
    resolve: vi.fn(),
    outcome: vi.fn(),
    reactivate: vi.fn(),
    byRequest: vi.fn(),
    expire: vi.fn(),
    submit: vi.fn(),
    getOne: vi.fn(),
    amend: vi.fn(),
    mark: vi.fn(),
    /** 예약이 낸 주문들. */
    sent: vi.fn(),
}));

vi.mock('../_lib/db', () => ({ getDb: () => ({ fake: 'db' }) }));
vi.mock('../_lib/auth', () => ({ isAuthenticated: () => m.auth() }));
vi.mock('../_lib/cron-auth', () => ({ verifyCronSecret: () => m.cronAuth() }));
vi.mock('@y0ngha/siglens-core', async (orig) => ({
    ...(await orig<object>()),
    isEtRegularSessionOpen: () => m.sessionOpen(),
    minutesUntilUsMarketClose: () => m.minutesLeft(),
}));
vi.mock('../../lib/data/live-price', () => ({
    fetchLivePriceDetail: (...a: unknown[]) => m.quote(...a),
}));
vi.mock('../../lib/db/conditional-orders', () => ({
    CONDITIONS: ['price_gte', 'price_lte', 'at_open', 'at_close'],
    TRIGGER_BASES: ['open', 'prev_close'],
    getConditionalOrder: (...a: unknown[]) => m.getOne(...a),
    getConditionalOrderByRequest: (...a: unknown[]) => m.byRequest(...a),
    amendConditionalOrder: (...a: unknown[]) => m.amend(...a),
    getActiveConditionalOrders: (...a: unknown[]) => m.active(...a),
    getRecentConditionalOrders: (...a: unknown[]) => m.recent(...a),
    insertConditionalOrder: (...a: unknown[]) => m.insert(...a),
    resolveConditionalOrder: (...a: unknown[]) => m.resolve(...a),
    recordConditionalOutcome: (...a: unknown[]) => m.outcome(...a),
    reactivateConditionalOrder: (...a: unknown[]) => m.reactivate(...a),
    expireConditionalOrders: (...a: unknown[]) => m.expire(...a),
}));
// 증권사에 걸어 두는 일은 실제 DB로 따로 본다(`api/__tests__/resting.integration.test.ts`).
vi.mock('../../lib/db/manual-orders', () => ({
    NOT_ACCEPTED: 'not-accepted',
    getReservationOrders: (...a: unknown[]) => m.sent(...a),
    getOpenReservationOrder: async () => undefined,
    getUnresolvedManualOrders: async () => [],
    getLiveManualOrders: async () => [],
    getPartnerOrders: async () => [],
    isLiveManualOrder: (o: { resolvedAt: unknown }) => o.resolvedAt == null,
}));
vi.mock('../orders', () => ({
    // 어느 계좌로 나가는지는 인자가 아니라 지금의 계좌 컨텍스트다.
    sendQueued: (db: unknown, order: object) => m.submit(db, { broker: currentBroker(), ...order }),
}));
// 분할은 실제 DB로 따로 본다(`api/__tests__/stock-splits.integration.test.ts`).
vi.mock('../_lib/stock-splits', () => {
    const NO_SPLITS = { hold: new Set(), priorClose: new Map() };
    return {
        NO_SPLITS,
        settleSplits: async () => NO_SPLITS,
        withPriorClose: (quote: unknown) => quote,
        markPrice: (...a: unknown[]) => m.mark(...a),
        splitRefusal: async () => m.refusal,
        isSplitPending: async () => false,
    };
});
vi.mock('../_lib/extended-price', () => ({
    tradedPrice: (_symbol: string, _broker: string, regular: number) =>
        Promise.resolve(m.traded ?? regular),
}));

import { GET, POST, MAX_ACTIVE_CONDITIONS } from '../conditions';
import { GET as cron } from '../cron/conditions';

const post = (body: unknown) =>
    POST(
        new Request('http://localhost/api/conditions', {
            method: 'POST',
            body: typeof body === 'string' ? body : JSON.stringify(body),
        }),
    );
const valid = {
    broker: 'meritz',
    symbol: 'aapl',
    side: 'sell',
    quantity: 2,
    condition: 'price_lte',
    triggerPrice: 150,
};
const row = (over: Record<string, unknown> = {}) => ({
    id: 1,
    broker: 'toss',
    symbol: 'AAPL',
    side: 'sell',
    quantity: 2,
    condition: 'price_lte',
    triggerPrice: '150',
    triggerBasis: null,
    triggerPct: null,
    status: 'active',
    createdAt: new Date('2026-12-21T15:00:00Z'),
    expiresAt: new Date('2027-01-21T21:00:00Z'),
    ...over,
});
/** 12-22(화) 11:00 ET, 정규장 중. */
const NOW = new Date('2026-12-22T16:00:00Z');
const tick = () => cron(new Request('http://localhost/api/cron/conditions'));

afterEach(() => {
    vi.useRealTimers();
});
beforeEach(() => {
    vi.resetAllMocks();
    m.traded = undefined;
    m.refusal = null;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    process.env.BROKER = 'toss,meritz';
    m.auth.mockResolvedValue(true);
    m.cronAuth.mockReturnValue(true);
    m.sessionOpen.mockReturnValue(true);
    m.minutesLeft.mockReturnValue(120);
    m.active.mockResolvedValue([]);
    m.recent.mockResolvedValue([]);
    m.expire.mockResolvedValue(0);
    m.quote.mockResolvedValue(null);
    m.insert.mockImplementation(async (_db, p) => ({
        id: 9,
        status: 'active',
        createdAt: new Date(),
        ...p,
    }));
    m.resolve.mockImplementation(async (_db, id, status, _price, seen) => ({
        ...seen,
        id,
        status,
    }));
    m.outcome.mockResolvedValue(undefined);
    m.mark.mockResolvedValue(undefined);
    m.reactivate.mockResolvedValue(undefined);
    m.sent.mockResolvedValue(new Map());
    m.submit.mockResolvedValue(Response.json({ order: { id: 77, status: 'filled' } }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('/api/conditions', () => {
    it('403 / 405 / 잘못된 JSON', async () => {
        m.auth.mockResolvedValueOnce(false);
        expect((await GET(new Request('http://localhost/api/conditions'))).status).toBe(403);
        expect(
            (await POST(new Request('http://localhost/api/conditions', { method: 'PUT' }))).status,
        ).toBe(405);
        expect((await post('not json')).status).toBe(400);
    });

    it('GET은 최근 조건 주문과 그것이 지금 어디 있는지를 준다. 끝난 예약에는 없다. 기간이 지난 것은 먼저 닫는다', async () => {
        m.recent.mockResolvedValue([row(), row({ id: 2, status: 'canceled' })]);
        const res = await GET(new Request('http://localhost/api/conditions'));
        const view = { state: 'watching', startsAt: null, filledQuantity: 0 };
        expect(await res.json()).toEqual(
            JSON.parse(
                JSON.stringify([
                    { ...row(), ...view },
                    { ...row({ id: 2, status: 'canceled' }), ...view, state: null },
                ]),
            ),
        );
        expect(m.expire.mock.invocationCallOrder[0]).toBeLessThan(
            m.recent.mock.invocationCallOrder[0],
        );
    });

    it.each([
        ['설정에 없는 계좌', { broker: 'kiwoom' }],
        ['계좌 없음', { broker: undefined }],
        ['종목 모양', { symbol: 'a b;' }],
        ['종목 없음', { symbol: 5 }],
        ['side', { side: 'hold' }],
        ['수량 0', { quantity: 0 }],
        ['수량 소수', { quantity: 1.5 }],
        ['수량 문자열', { quantity: '2' }],
        ['수량 과대', { quantity: 100_001 }],
        ['모르는 조건', { condition: 'trailing' }],
        ['조건 없음', { condition: undefined }],
        ['가격 없음', { triggerPrice: undefined }],
        ['가격 0', { triggerPrice: 0 }],
        ['가격 음수', { triggerPrice: -1 }],
        ['가격 NaN', { triggerPrice: 'abc' }],
        ['가격 과대', { triggerPrice: 1_000_001 }],
        ['모르는 기준', { triggerBasis: 'vwap', triggerPct: -3 }],
        ['% 없음', { triggerBasis: 'open' }],
        ['0%', { triggerBasis: 'open', triggerPct: 0 }],
        ['반올림하면 0%', { triggerBasis: 'open', triggerPct: 0.004 }],
        ['% 과소', { triggerBasis: 'open', triggerPct: -91 }],
        ['% 과대', { triggerBasis: 'open', triggerPct: 101, condition: 'price_gte' }],
        ['% 문자열', { triggerBasis: 'open', triggerPct: '-3' }],
        ['내리는 %인데 "이상"', { triggerBasis: 'open', triggerPct: -3, condition: 'price_gte' }],
        ['오르는 %인데 "이하"', { triggerBasis: 'open', triggerPct: 3 }],
        ['유효 기간', { validDays: 7 }],
        ['묶음 번호 모양', { groupId: 'a b' }],
        ['묶음 번호 숫자', { groupId: 7 }],
        ['묶음 번호가 너무 짧다', { groupId: 'abc' }],
        ['매수는 묶지 않는다', { groupId: 'group-0001', side: 'buy' }],
        ['장마감 주문은 묶지 않는다', { groupId: 'group-0001', condition: 'at_close' }],
        ['장시작 주문은 묶지 않는다', { groupId: 'group-0001', condition: 'at_open' }],
    ])('400: %s', async (_name, over) => {
        const res = await post({ ...valid, ...over });
        expect(res.status).toBe(400);
        expect(m.insert).not.toHaveBeenCalled();
    });

    const inserted = () => m.insert.mock.calls.at(-1)![1];

    it('가격 조건을 고른 계좌로 건다. 종목은 대문자로, 이번 장이면 오늘 마감까지', async () => {
        let broker: string | undefined;
        m.insert.mockImplementation(async (_db, p) => {
            broker = currentBroker();
            return { id: 9, ...p };
        });
        const res = await post(valid);
        expect(res.status).toBe(200);
        expect(broker).toBe('meritz');
        expect(inserted()).toMatchObject({
            symbol: 'AAPL',
            side: 'sell',
            quantity: 2,
            condition: 'price_lte',
            triggerPrice: 150,
            triggerBasis: null,
            triggerPct: null,
            expiresAt: new Date('2026-12-22T21:00:00Z'),
        });
    });

    it('30일 조건', async () => {
        expect((await post({ ...valid, validDays: 30 })).status).toBe(200);
        // 30일 뒤에 열려 있는 장의 마감.
        expect(inserted().expiresAt).toEqual(new Date('2027-01-21T21:00:00Z'));
    });

    it.each([
        ['한국 낮에 걸면 30일 뒤 밤의 장까지', '2026-12-23T05:00:00Z', '2027-01-22T21:00:00Z'],
        ['30일 뒤가 주말이면 월요일 장까지', '2026-12-24T05:00:00Z', '2027-01-25T21:00:00Z'],
    ])('worst: %s 본다. 적힌 마지막 날의 장을 빠뜨리지 않는다', async (_name, at, expiresAt) => {
        vi.setSystemTime(new Date(at));
        expect((await post({ ...valid, validDays: 30 })).status).toBe(200);
        expect(inserted().expiresAt).toEqual(new Date(expiresAt));
    });

    it('장이 닫혀 있으면 "이번 장"은 다음에 열리는 장이다: 한국 낮에 오늘 밤 장을 예약한다', async () => {
        // 12-23(수) 14:00 KST = 00:00 ET, 개장 전.
        vi.setSystemTime(new Date('2026-12-23T05:00:00Z'));
        expect((await post(valid)).status).toBe(200);
        expect(inserted().expiresAt).toEqual(new Date('2026-12-23T21:00:00Z'));
        // 12-24(목)는 13:00 ET에 조기 마감한다. 그 뒤에 걸면 크리스마스와 주말을 건너 12-28(월) 마감까지.
        vi.setSystemTime(new Date('2026-12-24T17:00:00Z'));
        await post({ ...valid, condition: 'at_close' });
        expect(inserted().expiresAt).toEqual(new Date('2026-12-24T18:00:00Z'));
        vi.setSystemTime(new Date('2026-12-24T18:30:00Z'));
        await post(valid);
        expect(inserted().expiresAt).toEqual(new Date('2026-12-28T21:00:00Z'));
    });

    it('장마감 주문은 가격 없이 걸고, 마감 5분 이하면 409', async () => {
        const ok = await post({ ...valid, condition: 'at_close', triggerPrice: undefined });
        expect(ok.status).toBe(200);
        expect(inserted()).toMatchObject({ condition: 'at_close', triggerPrice: null });
        vi.setSystemTime(new Date('2026-12-22T20:55:00Z'));
        const late = await post({ ...valid, condition: 'at_close' });
        expect(late.status).toBe(409);
        expect((await late.json()).error).toContain('시장가로 주문');
        vi.setSystemTime(new Date('2026-12-22T20:54:59Z'));
        expect((await post({ ...valid, condition: 'at_close' })).status).toBe(200);
    });

    it('장시작 주문은 다음 개장의 것이다. 개장 15분 뒤까지만 유효하다', async () => {
        await post({ ...valid, condition: 'at_open', triggerPrice: 5, validDays: 30 });
        expect(inserted()).toMatchObject({
            condition: 'at_open',
            triggerPrice: null,
            expiresAt: new Date('2026-12-23T14:45:00Z'),
        });
    });

    it('% 조건: 기준과 %를 적고 가격은 비운다. 소수 둘째 자리까지', async () => {
        await post({ ...valid, triggerPrice: undefined, triggerBasis: 'open', triggerPct: -3.456 });
        expect(inserted()).toMatchObject({
            condition: 'price_lte',
            triggerPrice: null,
            triggerBasis: 'open',
            triggerPct: -3.46,
        });
        await post({
            ...valid,
            condition: 'price_gte',
            triggerBasis: 'prev_close',
            triggerPct: 5,
            validDays: 30,
        });
        expect(inserted()).toMatchObject({ triggerBasis: 'prev_close', triggerPct: 5 });
    });

    it('마지막으로 본 가격을 적어 둔다. 밤에 건 예약이 다음 날 분할을 만나도 견줄 수 있게. 못 적어도 예약은 걸린다', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        m.mark.mockRejectedValue(new Error('db down'));
        const quote = { price: 100, at: 1, previousClose: 99 };
        m.quote.mockResolvedValue(quote);
        const { status } = await post({ ...valid, condition: 'price_lte', triggerPrice: 90 });
        expect(status).toBe(200);
        expect(m.mark).toHaveBeenCalledWith({ fake: 'db' }, 'AAPL', quote);
        m.quote.mockRejectedValue(new Error('fmp down'));
        expect((await post(valid)).status).toBe(200);
        expect(m.mark).toHaveBeenCalledTimes(1);
    });

    it('분할 전후에는 까닭을 말하고 걸거나 고치지 않는다', async () => {
        m.refusal = '주식 분할 전후입니다.';
        m.getOne.mockResolvedValue(row());
        for (const body of [valid, { action: 'amend', id: 1, quantity: 3 }]) {
            const res = await post(body);
            expect(res.status).toBe(409);
            expect(await res.json()).toEqual({ error: '주식 분할 전후입니다.' });
        }
        expect(m.insert).not.toHaveBeenCalled();
        expect(m.amend).not.toHaveBeenCalled();
    });

    it('걸어 둘 수 있는 수를 넘으면 409', async () => {
        m.active.mockResolvedValue(Array.from({ length: MAX_ACTIVE_CONDITIONS }, () => row()));
        expect((await post(valid)).status).toBe(409);
        expect(m.insert).not.toHaveBeenCalled();
    });

    it('취소: id 검증, 이미 끝난 조건은 409', async () => {
        expect((await post({ action: 'cancel' })).status).toBe(400);
        expect((await post({ action: 'cancel', id: 1.5 })).status).toBe(400);
        expect((await post({ action: 'cancel', id: 3 })).status).toBe(409); // 없는 예약
        m.getOne.mockResolvedValue(row({ id: 3, status: 'canceled' }));
        const ok = await post({ action: 'cancel', id: 3 });
        expect(ok.status).toBe(200);
        expect(await ok.json()).toMatchObject({ order: { id: 3 }, pending: false });
        expect(m.resolve).toHaveBeenCalledWith({ fake: 'db' }, 3, 'canceled');
        m.resolve.mockResolvedValueOnce(undefined);
        expect((await post({ action: 'cancel', id: 3 })).status).toBe(409);
    });

    describe('수정', () => {
        const amend = (body: Record<string, unknown>) => post({ action: 'amend', id: 1, ...body });
        beforeEach(() => {
            m.getOne.mockResolvedValue(row());
            m.quote.mockResolvedValue({ price: 160 });
            m.amend.mockImplementation(async (_db, id, c) => ({ ...row({ id }), ...c }));
        });

        it('가격과 수량을 바꾼다', async () => {
            const res = await amend({ triggerPrice: 148.5, quantity: 3 });
            expect(res.status).toBe(200);
            expect(m.amend).toHaveBeenCalledWith({ fake: 'db' }, 1, {
                quantity: 3,
                triggerPrice: 148.5,
                setAt: NOW,
            });
        });

        it('유효 기간과 짝도 바꾼다. 오늘까지였던 예약을 손절로 옮기면 30일이 된다', async () => {
            const groupId = 'c0ffee00-0000-4000-8000-000000000002';
            const res = await amend({ triggerPrice: 148, validDays: 30, groupId });
            expect(res.status).toBe(200);
            expect(m.amend.mock.calls[0][2]).toMatchObject({
                triggerPrice: 148,
                groupId,
                expiresAt: new Date('2027-01-21T21:00:00Z'),
            });
            await amend({ quantity: 1, validDays: 1 });
            // 당일이면 오늘 마감(16:00 ET)이다.
            expect(m.amend.mock.calls[1][2].expiresAt).toEqual(new Date('2026-12-22T21:00:00Z'));
            // 보내지 않으면 그대로 둔다.
            await amend({ quantity: 1 });
            expect(m.amend.mock.calls[2][2].expiresAt).toBeUndefined();
            expect(m.amend.mock.calls[2][2].groupId).toBeUndefined();
        });

        it.each([
            ['모르는 기간', { quantity: 1, validDays: 7 }, {}],
            ['깨진 묶음 번호', { quantity: 1, groupId: 'a b' }, {}],
            ['매수는 짝이 없다', { quantity: 1, groupId: 'c0ffee00-0000' }, { side: 'buy' }],
            ['시각 예약의 기간', { quantity: 1, validDays: 30 }, { condition: 'at_close' }],
            ['시각 예약의 짝', { quantity: 1, groupId: 'c0ffee00-0000' }, { condition: 'at_open' }],
        ])('%s: 400, 고치지 않는다', async (_name, body, over) => {
            m.getOne.mockResolvedValue(row(over));
            expect((await amend(body)).status).toBe(400);
            expect(m.amend).not.toHaveBeenCalled();
        });

        it('% 조건은 %를 바꾼다. 부호가 바뀌면 방향도 바뀐다', async () => {
            m.getOne.mockResolvedValue(
                row({ triggerPrice: null, triggerBasis: 'open', triggerPct: '-3' }),
            );
            await amend({ triggerPct: 2.005 });
            expect(m.amend.mock.calls[0][2]).toMatchObject({
                triggerPct: 2.01,
                condition: 'price_gte',
            });
        });

        it.each([
            ['바꿀 것이 없음', {}, 400],
            ['수량 0', { quantity: 0 }, 400],
            ['가격 0', { triggerPrice: 0 }, 400],
            ['가격 조건에 %', { triggerPct: 3 }, 400],
            ['id 없음', { id: undefined, quantity: 1 }, 400],
        ])('%s → %i', async (_name, body, status) => {
            expect((await amend(body)).status).toBe(status);
            expect(m.amend).not.toHaveBeenCalled();
        });

        it('시각 조건에 가격을 줄 수 없다. 수량은 바꿀 수 있다', async () => {
            m.getOne.mockResolvedValue(row({ condition: 'at_close', triggerPrice: null }));
            expect((await amend({ triggerPrice: 10 })).status).toBe(400);
            expect((await amend({ quantity: 1 })).status).toBe(200);
        });

        it('worst: 현재가 너머로 고치면 막는다. 방향이 그대로라 1분 안에 시장가 주문이 나간다', async () => {
            // "150 이하가 되면"을 170으로: 지금 160이라 이미 맞는다.
            const res = await amend({ triggerPrice: 170 });
            expect(res.status).toBe(409);
            expect((await res.json()).error).toContain('이미 그 조건에 맞습니다');
            // 시가 100에서 5% 오르면(105) → 지금 160이라 이미 맞는다.
            m.getOne.mockResolvedValue(
                row({
                    condition: 'price_gte',
                    triggerPrice: null,
                    triggerBasis: 'open',
                    triggerPct: '70',
                }),
            );
            m.quote.mockResolvedValue({
                price: 160,
                open: 100,
                dayHigh: 165,
                dayLow: 95,
                at: Date.now(),
            });
            expect((await amend({ triggerPct: 5 })).status).toBe(409);
            expect((await amend({ triggerPct: 65 })).status).toBe(200);
            expect(m.amend).toHaveBeenCalledTimes(1);
        });

        it('정규장 밖에서는 지금 거래되는 가격으로 가른다. 종가와 견주면 오른 종목의 손절을 올릴 수 없다', async () => {
            // 종가 160, 프리장 200. "150 이하"를 170으로 올린다.
            m.traded = 200;
            expect((await amend({ triggerPrice: 170 })).status).toBe(200);
            // 프리장에서 140까지 내렸으면 145로도 이미 맞는다.
            m.traded = 140;
            expect((await amend({ triggerPrice: 145 })).status).toBe(409);
        });

        it('장이 끝났으면 % 예약을 지난 장의 기준으로 막지 않는다. 시가와 전일 종가는 다음 장에 다시 정해진다', async () => {
            m.getOne.mockResolvedValue(
                row({
                    condition: 'price_gte',
                    triggerPrice: null,
                    triggerBasis: 'prev_close',
                    triggerPct: '10',
                }),
            );
            // 오늘 +5%로 끝났다. "전일 종가 +3.5%"는 끝난 장에서는 이미 맞지만 내일 장의 조건이다.
            const closed = new Date('2026-12-22T22:00:00Z');
            m.quote.mockResolvedValue({
                price: 105,
                previousClose: 100,
                at: closed.getTime() - 3_600_000,
            });
            expect((await amend({ triggerPct: 3.5 })).status).toBe(409);
            vi.setSystemTime(closed);
            m.sessionOpen.mockReturnValue(false);
            expect((await amend({ triggerPct: 3.5 })).status).toBe(200);
        });

        it('worst: 시세를 못 읽으면 가격은 고치지 않는다. 수량만 바꾸는 것은 된다', async () => {
            m.quote.mockRejectedValue(new Error('fmp down'));
            const res = await amend({ triggerPrice: 140 });
            expect(res.status).toBe(502);
            expect(m.amend).not.toHaveBeenCalled();
            expect((await amend({ quantity: 1 })).status).toBe(200);
        });

        it('worst: 이미 나간 예약이면 시세를 보기 전에 그렇게 말한다. "시장가를 쓰라"고 하면 두 번 산다', async () => {
            m.getOne.mockResolvedValue(row({ status: 'triggered' }));
            const res = await amend({ triggerPrice: 170 });
            expect(res.status).toBe(409);
            expect((await res.json()).error).toBe('이미 주문이 나갔거나 끝난 예약입니다.');
            expect(m.quote).not.toHaveBeenCalled();
        });

        it('없는 예약은 404, 고치는 사이 나갔으면 409', async () => {
            m.getOne.mockResolvedValueOnce(undefined);
            expect((await amend({ quantity: 1 })).status).toBe(404);
            m.amend.mockResolvedValueOnce(undefined);
            const res = await amend({ quantity: 1 });
            expect(res.status).toBe(409);
            expect((await res.json()).error).toContain('이미 주문이 나갔거나');
        });
    });
});

describe('조건 주문 감시 크론', () => {
    beforeEach(() => {
        // 발동을 잡기 직전에 그 예약을 다시 읽는다.
        m.getOne.mockImplementation(async (_db, id) =>
            (await m.active()).find((o: { id: number }) => o.id === id),
        );
    });

    it('인증 실패 401, 장이 닫혀 있으면 만료만 처리한다', async () => {
        m.cronAuth.mockReturnValueOnce(false);
        expect((await tick()).status).toBe(401);
        m.sessionOpen.mockReturnValue(false);
        m.expire.mockResolvedValue(2);
        expect(await (await tick()).json()).toEqual({
            skipped: true,
            reason: 'market_closed',
            expired: 2,
        });
        expect(m.active).not.toHaveBeenCalled();
    });

    it('걸린 조건이 없으면 시세를 읽지 않는다', async () => {
        expect(await (await tick()).json()).toEqual({ active: 0, expired: 0, fired: 0 });
        expect(m.quote).not.toHaveBeenCalled();
    });

    it('두 번 읽어 둘 다 맞아야 낸다. 한 번 튄 시세로는 나가지 않는다', async () => {
        m.active.mockResolvedValue([row()]);
        m.quote.mockResolvedValueOnce({ price: 149 }).mockResolvedValueOnce({ price: 151 });
        expect(await (await tick()).json()).toMatchObject({ fired: 0 });
        expect(m.resolve).not.toHaveBeenCalled();
        expect(m.submit).not.toHaveBeenCalled();
    });

    it('맞으면 발동을 먼저 잡고 그 계좌로 주문을 낸다. 결과에 주문 번호를 남긴다', async () => {
        m.active.mockResolvedValue([row({ broker: 'meritz' })]);
        m.quote.mockResolvedValue({ price: 149.5 });
        expect(await (await tick()).json()).toEqual({ active: 1, expired: 0, fired: 1 });
        expect(m.resolve).toHaveBeenCalledWith(
            { fake: 'db' },
            1,
            'triggered',
            149.5,
            // 본 조건과 수량 그대로일 때만 잡는다(그사이 고쳤으면 다음 틱이 다시 본다).
            expect.objectContaining({ id: 1 }),
        );
        expect(m.submit).toHaveBeenCalledWith(
            { fake: 'db' },
            {
                broker: 'meritz',
                symbol: 'AAPL',
                side: 'sell',
                quantity: 2,
                upTo: true,
                conditionId: 1,
            },
        );
        expect(m.resolve.mock.invocationCallOrder[0]).toBeLessThan(
            m.submit.mock.invocationCallOrder[0],
        );
        expect(m.outcome).toHaveBeenCalledWith({ fake: 'db' }, 1, {
            failed: false,
            manualOrderId: 77,
            note: undefined,
        });
    });

    describe('지정가로 걸 수 있는 예약(익절, 싸게 사는 매수)', () => {
        const target = row({ condition: 'price_gte', triggerPrice: '200' });
        const dip = row({ id: 2, symbol: 'MSFT', side: 'buy' });
        const order = (over: Record<string, unknown>) => ({
            id: 5,
            status: 'pending',
            brokerOrderId: 't-5',
            rejectReason: null,
            resolvedAt: null,
            createdAt: new Date(NOW.getTime() - 60_000),
            ...over,
        });
        const touched = async (sent: object[]) => {
            m.active.mockResolvedValue([target, dip]);
            m.sent.mockResolvedValue(new Map([[1, sent]]));
            m.quote.mockImplementation(async (s: string) => ({ price: s === 'AAPL' ? 201 : 140 }));
            return (await (await tick()).json()).fired;
        };

        it('값이 닿아도 여기서는 내지 않는다. 증권사에 걸려 있거나 곧 걸린다. 여기서도 내면 두 번 나간다', async () => {
            expect(await touched([])).toBe(0);
            expect(await touched([order({})])).toBe(0);
            expect(await touched([order({ status: 'error', brokerOrderId: null })])).toBe(0);
            expect(m.submit).not.toHaveBeenCalled();
            // 값은 읽는다. 오늘 본 가격이 있어야 내일 아침 분할을 알아본다.
            expect(m.quote.mock.calls.map(([s]) => s)).toEqual(
                Array.from({ length: 3 }, () => ['AAPL', 'MSFT']).flat(),
            );
        });

        const refused = {
            status: 'rejected',
            rejectReason: '3001: 주문가격 오류',
            resolvedAt: NOW,
        };
        it('증권사가 오늘 받지 않은 것은 여기서 지켜보다 낸다', async () => {
            expect(await touched([order(refused)])).toBe(1);
            expect(m.submit).toHaveBeenCalledTimes(1);
        });

        it.each([
            ['접수되지 않은 것', { ...refused, rejectReason: 'not-accepted' }],
            ['호출 한도', { ...refused, rejectReason: 'EGW00200: 초당 거래건수 초과' }],
            ['어제의 거절', { ...refused, createdAt: new Date('2026-12-21T16:00:00Z') }],
        ])('다시 걸어 볼 것은 내지 않는다: %s', async (_name, over) => {
            expect(await touched([order(over)])).toBe(0);
        });
    });

    it('이상 조건(price_gte)은 가격이 조건 이상일 때만', async () => {
        m.active.mockResolvedValue([
            row({ side: 'buy', condition: 'price_gte', triggerPrice: '200' }),
        ]);
        m.quote.mockResolvedValue({ price: 199.99 });
        expect(await (await tick()).json()).toMatchObject({ fired: 0 });
        m.quote.mockResolvedValue({ price: 200 });
        expect(await (await tick()).json()).toMatchObject({ fired: 1 });
    });

    it('시세를 못 읽으면(null, 예외) 판단하지 않는다. 0으로 보고 "이하" 조건을 내지 않는다', async () => {
        m.active.mockResolvedValue([row(), row({ id: 2, symbol: 'MSFT' })]);
        m.quote.mockImplementation(async (symbol: string) => {
            if (symbol === 'AAPL') return { price: null };
            throw new Error('fmp down');
        });
        expect(await (await tick()).json()).toMatchObject({ active: 2, fired: 0 });
        expect(m.submit).not.toHaveBeenCalled();
    });

    it('worst: 열린 직후의 어제 시세로는 나가지 않는다. 밤사이 오른 종목에 종가보다 높게 건 손절이 있다', async () => {
        // 종가 149, 프리장에서 160으로 올라 손절을 155에 걸었다. 개장 직후 FMP는 아직 어제 종가를 준다.
        vi.setSystemTime(new Date('2026-12-22T14:31:00Z'));
        m.active.mockResolvedValue([row({ triggerPrice: '155' })]);
        const yesterday = Date.parse('2026-12-21T21:00:00Z');
        m.quote.mockResolvedValue({ price: 149, at: yesterday });
        expect(await (await tick()).json()).toMatchObject({ active: 1, fired: 0 });
        // 오늘 장의 체결이 오면 그 값으로 본다.
        m.quote.mockResolvedValue({ price: 160, at: Date.parse('2026-12-22T14:30:30Z') });
        expect(await (await tick()).json()).toMatchObject({ fired: 0 });
        m.quote.mockResolvedValue({ price: 154, at: Date.parse('2026-12-22T14:30:40Z') });
        expect(await (await tick()).json()).toMatchObject({ fired: 1 });
    });

    describe('% 조건', () => {
        /** 시가 100, 전일 종가 110인 오늘 장의 시세. */
        const quote = (price: number, over: Record<string, unknown> = {}) => ({
            price,
            previousClose: 110,
            open: 100,
            dayHigh: 112,
            dayLow: 90,
            at: Date.now(),
            ...over,
        });
        const pctRow = (basis: string, pct: number) =>
            row({
                // 오르면 사는 돌파 매수, 내리면 파는 손절.
                side: pct > 0 ? 'buy' : 'sell',
                condition: pct > 0 ? 'price_gte' : 'price_lte',
                triggerPrice: null,
                triggerBasis: basis,
                triggerPct: String(pct),
            });
        const firedAt = async (basis: string, pct: number, q: object) => {
            m.active.mockResolvedValue([pctRow(basis, pct)]);
            m.quote.mockResolvedValue(q);
            return (await (await tick()).json()).fired;
        };

        it('시가 기준: 100에서 3% 내린 97 이하에서 나간다', async () => {
            expect(await firedAt('open', -3, quote(97.01))).toBe(0);
            expect(await firedAt('open', -3, quote(97))).toBe(1);
            expect(m.resolve).toHaveBeenCalledWith(
                { fake: 'db' },
                1,
                'triggered',
                97,
                // 본 조건과 수량 그대로일 때만 잡는다(그사이 고쳤으면 다음 틱이 다시 본다).
                expect.objectContaining({ id: 1 }),
            );
            expect(await firedAt('open', 5, quote(104.9))).toBe(0);
            expect(await firedAt('open', 5, quote(105))).toBe(1);
        });

        it('전일 종가 기준: 110에서 10% 내린 99', async () => {
            expect(await firedAt('prev_close', -10, quote(99.5))).toBe(0);
            expect(await firedAt('prev_close', -10, quote(99))).toBe(1);
        });

        it.each([
            ['시가가 없다', { open: undefined }],
            ['시세가 어제 것이다', { at: Date.parse('2026-12-21T20:00:00Z') }],
            ['개장 전의 시세다', { at: Date.parse('2026-12-22T14:00:00Z') }],
            ['시세의 시각을 모른다', { at: undefined }],
            ['시가가 오늘 고가보다 높다(어제 시가)', { dayHigh: 99 }],
            ['시가가 오늘 저가보다 낮다(어제 시가)', { dayLow: 101 }],
            ['오늘 고가를 모른다', { dayHigh: undefined }],
        ])('worst: 시가가 확실하지 않으면 판단하지 않는다: %s', async (_name, over) => {
            expect(await firedAt('open', -3, quote(50, over))).toBe(0);
        });

        it('worst: 개장 뒤 5분 동안은 시가를 믿지 않는다', async () => {
            vi.setSystemTime(new Date('2026-12-22T14:34:59Z'));
            expect(await firedAt('open', -3, quote(50))).toBe(0);
            vi.setSystemTime(new Date('2026-12-22T14:35:00Z'));
            expect(await firedAt('open', -3, quote(50))).toBe(1);
        });

        it('worst: 전일 종가를 모르면 판단하지 않는다', async () => {
            expect(await firedAt('prev_close', -3, quote(50, { previousClose: null }))).toBe(0);
        });

        it('worst: 개장 직후의 묵은 시세(어제 가격과 그저께 종가)로 전일 종가 조건이 나가지 않는다', async () => {
            // 어제 110에서 114.4로 4% 올랐다. 오늘의 전일 종가는 114.4다.
            const stale = quote(114.4, { at: Date.parse('2026-12-21T21:00:00Z') });
            vi.setSystemTime(new Date('2026-12-22T14:30:30Z'));
            expect(await firedAt('prev_close', 3, stale)).toBe(0);
            // 5분이 지나도 시세가 어제 것이면 보지 않는다.
            vi.setSystemTime(new Date('2026-12-22T15:00:00Z'));
            expect(await firedAt('prev_close', 3, stale)).toBe(0);
        });
    });

    it('장시작 주문: 개장 전에 건 것만, 개장 1분 뒤에 낸다. 장중에 건 것은 다음 장의 것이다', async () => {
        const opened = Date.parse('2026-12-22T14:30:00Z');
        m.quote.mockResolvedValue({ price: 100, at: opened });
        vi.setSystemTime(new Date(opened + 59_000));
        m.active.mockResolvedValue([
            row({ id: 1, condition: 'at_open', createdAt: new Date(opened - 1) }),
            row({ id: 2, condition: 'at_open', createdAt: new Date(opened) }),
        ]);
        // 여는 순간에는 증권사가 아직 닫힌 것으로 보고 거절할 수 있다.
        expect(await (await tick()).json()).toMatchObject({ active: 2, fired: 0 });
        vi.setSystemTime(new Date(opened + 60_000));
        expect(await (await tick()).json()).toMatchObject({ active: 2, fired: 1 });
        expect(m.resolve).toHaveBeenCalledTimes(1);
        expect(m.resolve).toHaveBeenCalledWith(
            { fake: 'db' },
            1,
            'triggered',
            null,
            // 본 조건과 수량 그대로일 때만 잡는다(그사이 고쳤으면 다음 틱이 다시 본다).
            expect.objectContaining({ id: 1 }),
        );
    });

    it('장시작 주문은 오늘 첫 시세를 5분까지만 기다린다. 끝내 못 읽어도 낸다', async () => {
        m.quote.mockRejectedValue(new Error('fmp down'));
        const opened = Date.parse('2026-12-22T14:30:00Z');
        m.active.mockResolvedValue([row({ condition: 'at_open' })]);
        vi.setSystemTime(new Date(opened + 5 * 60_000 - 1));
        expect(await (await tick()).json()).toMatchObject({ active: 1, fired: 0 });
        vi.setSystemTime(new Date(opened + 5 * 60_000));
        expect(await (await tick()).json()).toMatchObject({ active: 1, fired: 1 });
    });

    it('조건 가격이 깨진 행은 내지 않는다', async () => {
        m.active.mockResolvedValue([row({ triggerPrice: null })]);
        m.quote.mockResolvedValue({ price: 1 });
        expect(await (await tick()).json()).toMatchObject({ fired: 0 });
    });

    it('같은 종목의 조건 여럿은 시세를 한 번만 읽는다(첫 판독)', async () => {
        m.active.mockResolvedValue([row(), row({ id: 2, triggerPrice: '100' })]);
        m.quote.mockResolvedValue({ price: 160 });
        await tick();
        expect(m.quote).toHaveBeenCalledTimes(1);
    });

    it('발동을 못 잡았으면(취소, 다른 틱이 이겼다) 주문을 내지 않는다', async () => {
        m.active.mockResolvedValue([row()]);
        m.quote.mockResolvedValue({ price: 100 });
        m.resolve.mockResolvedValue(undefined);
        expect(await (await tick()).json()).toMatchObject({ fired: 0 });
        expect(m.submit).not.toHaveBeenCalled();
    });

    it('장마감 주문은 마감 5분 전 창에서만: 시세를 못 읽어도 낸다', async () => {
        m.quote.mockRejectedValue(new Error('fmp down'));
        m.active.mockResolvedValue([row({ condition: 'at_close', triggerPrice: null })]);
        m.minutesLeft.mockReturnValue(6);
        expect(await (await tick()).json()).toMatchObject({ fired: 0 });
        m.minutesLeft.mockReturnValue(5);
        expect(await (await tick()).json()).toMatchObject({ fired: 1 });
        expect(m.resolve).toHaveBeenCalledWith(
            { fake: 'db' },
            1,
            'triggered',
            null,
            // 본 조건과 수량 그대로일 때만 잡는다(그사이 고쳤으면 다음 틱이 다시 본다).
            expect.objectContaining({ id: 1 }),
        );
    });

    it('주문이 거부되면(HTTP 오류) failed와 사유를 남긴다', async () => {
        m.active.mockResolvedValue([row()]);
        m.quote.mockResolvedValue({ price: 100 });
        m.submit.mockResolvedValue(
            Response.json({ error: '2주까지 팔 수 있습니다' }, { status: 409 }),
        );
        await tick();
        expect(m.outcome).toHaveBeenCalledWith({ fake: 'db' }, 1, {
            failed: true,
            manualOrderId: undefined,
            note: '2주까지 팔 수 있습니다',
        });
    });

    it('주문을 내기 전의 일시 장애(5xx, 주문 없음)는 조건을 되돌린다. 다음 틱이 다시 본다', async () => {
        m.active.mockResolvedValue([row()]);
        m.quote.mockResolvedValue({ price: 100 });
        m.submit
            .mockResolvedValueOnce(
                Response.json({ error: '매도 가능 수량 확인 실패: timeout' }, { status: 502 }),
            )
            .mockResolvedValueOnce(new Response('boom', { status: 500 }));
        expect(await (await tick()).json()).toMatchObject({ fired: 0 });
        expect(m.reactivate).toHaveBeenCalledWith(
            { fake: 'db' },
            1,
            '다시 시도합니다: 매도 가능 수량 확인 실패: timeout',
        );
        expect(m.outcome).not.toHaveBeenCalled();
        await tick();
        expect(m.reactivate.mock.calls[1][2]).toBe('다시 시도합니다: HTTP 500');
    });

    it('주문이 나갔을 수 있는 오류(주문이 실린 502)는 실패로 적지 않는다. 다시 걸면 두 번째 주문이 된다', async () => {
        m.active.mockResolvedValue([row()]);
        m.quote.mockResolvedValue({ price: 100 });
        m.submit.mockResolvedValue(
            Response.json(
                { error: '주문 결과를 확인하지 못했습니다', order: { id: 8, status: 'error' } },
                { status: 502 },
            ),
        );
        expect(await (await tick()).json()).toMatchObject({ fired: 1 });
        expect(m.reactivate).not.toHaveBeenCalled();
        expect(m.outcome).toHaveBeenCalledWith({ fake: 'db' }, 1, {
            failed: false,
            manualOrderId: 8,
            note: '주문 결과를 확인하지 못했습니다',
        });
    });

    describe('짝 조건(손절 + 익절)', () => {
        it('묶음 번호를 실어 건다. 없어도 매도 가격 예약에는 붙인다. 나중에 반대쪽을 걸면 짝이 된다', async () => {
            await post({
                ...valid,
                validDays: 30,
                groupId: 'c0ffee00-0000-4000-8000-000000000001',
            });
            expect(m.insert.mock.calls[0][1].groupId).toBe('c0ffee00-0000-4000-8000-000000000001');
            await post({ ...valid, validDays: 30 });
            expect(m.insert.mock.calls[1][1].groupId).toMatch(/^[0-9a-f-]{36}$/);
            await post({ ...valid, side: 'buy' });
            expect(m.insert.mock.calls[2][1].groupId).toBeNull();
            await post({ ...valid, condition: 'at_close', triggerPrice: undefined });
            expect(m.insert.mock.calls[3][1].groupId).toBeNull();
        });
    });

    it('worst: 조건을 보는 사이 고쳤으면 내지 않는다. 수량만 준 것(짝이 일부 체결됐다)이면 준 수량으로 낸다', async () => {
        m.active.mockResolvedValue([row({ quantity: 10 })]);
        m.quote.mockResolvedValue({ price: 100 });
        for (const changed of [{ triggerPrice: '90' }, { condition: 'price_gte' }]) {
            m.getOne.mockResolvedValueOnce(row(changed));
            expect(await (await tick()).json()).toMatchObject({ fired: 0 });
        }
        m.getOne.mockResolvedValueOnce(undefined);
        await tick();
        expect(m.resolve).not.toHaveBeenCalled();
        m.getOne.mockResolvedValueOnce(row({ quantity: 4 }));
        expect(await (await tick()).json()).toMatchObject({ fired: 1 });
        expect(m.submit.mock.calls[0][1]).toMatchObject({ quantity: 4 });
    });

    it('worst: 줄을 서는 사이 장이 닫혔으면 시장가를 내지 않는다', async () => {
        m.active.mockResolvedValue([row()]);
        m.quote.mockResolvedValue({ price: 100 });
        m.sessionOpen.mockReturnValueOnce(true).mockReturnValue(false);
        expect(await (await tick()).json()).toMatchObject({ active: 1, fired: 0 });
        expect(m.resolve).not.toHaveBeenCalled();
    });

    it('worst: 팔 주식이 없다는 답 한 번으로 손절을 끝내지 않는다. 다음 분에도 없으면 끝낸다', async () => {
        const none = () =>
            Response.json(
                { error: '팔 수 있는 AAPL 주식이 없습니다.', manualSellable: 0 },
                { status: 409 },
            );
        m.active.mockResolvedValue([row()]);
        m.quote.mockResolvedValue({ price: 100 });
        m.submit.mockImplementation(async () => none());
        expect(await (await tick()).json()).toMatchObject({ fired: 0 });
        const note = m.reactivate.mock.calls[0][2];
        expect(note).toContain('팔 주식이 없습니다');
        expect(m.outcome).not.toHaveBeenCalled();
        m.active.mockResolvedValue([row({ note })]);
        await tick();
        expect(m.outcome).toHaveBeenCalledWith({ fake: 'db' }, 1, {
            failed: true,
            manualOrderId: undefined,
            note: '팔 수 있는 AAPL 주식이 없습니다.',
        });
    });

    it('일부가 묶여 있어 나머지만 팔았으면, 묶인 만큼은 예약에 남겨 다시 지켜본다', async () => {
        m.active.mockResolvedValue([row({ quantity: 10 })]);
        m.quote.mockResolvedValue({ price: 100 });
        m.submit.mockResolvedValue(Response.json({ order: { id: 77, status: 'filled' }, left: 4 }));
        expect(await (await tick()).json()).toMatchObject({ fired: 1 });
        expect(m.reactivate).toHaveBeenCalledWith(
            { fake: 'db' },
            1,
            '4주는 다른 주문에 묶여 있어 풀리는 대로 팝니다.',
            4,
        );
        expect(m.outcome).not.toHaveBeenCalled();
    });

    it('worst: 초당 호출 한도로 거절된 것은 나간 적이 없다. 손절을 끝내지 않고 다음 분에 다시 낸다', async () => {
        m.active.mockResolvedValue([row()]);
        m.quote.mockResolvedValue({ price: 100 });
        m.submit.mockResolvedValue(
            Response.json({
                order: { id: 5, status: 'rejected', rejectReason: 'EGW00200: 초당 거래건수 초과' },
            }),
        );
        expect(await (await tick()).json()).toMatchObject({ fired: 0 });
        expect(m.reactivate).toHaveBeenCalledTimes(1);
        expect(m.outcome).not.toHaveBeenCalled();
    });

    it('브로커가 거절한 주문(200 + rejected)도 failed다', async () => {
        m.active.mockResolvedValue([row(), row({ id: 2 })]);
        m.quote.mockResolvedValue({ price: 100 });
        m.submit
            .mockResolvedValueOnce(
                Response.json({ order: { id: 5, status: 'rejected', rejectReason: 'no-cash' } }),
            )
            .mockResolvedValueOnce(Response.json({ order: { id: 6, status: 'rejected' } }));
        await tick();
        expect(m.outcome.mock.calls[0][2]).toEqual({
            failed: true,
            manualOrderId: 5,
            note: '주문 거절: no-cash',
        });
        expect(m.outcome.mock.calls[1][2].note).toBe('주문 거절: 사유 없음');
    });

    it('한 조건의 예외가 다음 조건을 막지 않는다. 발동 뒤의 예외는 failed로 남긴다', async () => {
        m.active.mockResolvedValue([row(), row({ id: 2, symbol: 'MSFT' })]);
        m.quote.mockResolvedValue({ price: 100 });
        m.submit.mockRejectedValueOnce(new Error('socket hang up')).mockRejectedValueOnce('x');
        expect(await (await tick()).json()).toMatchObject({ fired: 2 });
        expect(m.outcome).toHaveBeenCalledWith({ fake: 'db' }, 1, {
            failed: true,
            note: 'socket hang up',
        });
        expect(m.outcome).toHaveBeenCalledWith({ fake: 'db' }, 2, { failed: true, note: 'x' });
    });

    it('발동을 잡기 전의 예외는 조건을 active로 둔다. 다음 틱이 다시 본다', async () => {
        m.active.mockResolvedValue([row(), row({ id: 2 })]);
        m.quote.mockResolvedValue({ price: 100 });
        m.resolve.mockRejectedValueOnce(new Error('db down'));
        expect(await (await tick()).json()).toMatchObject({ fired: 1 });
        expect(m.outcome).toHaveBeenCalledTimes(1);
        expect(m.outcome.mock.calls[0][1]).toBe(2);
    });

    it('결과 기록이 실패해도 주문 실패로 적지 않고 틱은 끝난다. 주문은 이미 나갔다', async () => {
        m.active.mockResolvedValue([row()]);
        m.quote.mockResolvedValue({ price: 100 });
        m.outcome.mockRejectedValue(new Error('db down'));
        expect(await (await tick()).json()).toMatchObject({ fired: 1 });
        expect(m.outcome).toHaveBeenCalledTimes(1);
        expect(m.outcome.mock.calls[0][2].failed).toBe(false);
    });
});
