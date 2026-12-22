import { beforeEach, describe, expect, it, vi } from 'vitest';
import { currentBroker } from '../../lib/broker-context';

const m = vi.hoisted(() => ({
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
    cancelGroup: vi.fn(),
    expire: vi.fn(),
    submit: vi.fn(),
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
    CONDITIONS: ['price_gte', 'price_lte', 'at_close'],
    getActiveConditionalOrders: (...a: unknown[]) => m.active(...a),
    getRecentConditionalOrders: (...a: unknown[]) => m.recent(...a),
    insertConditionalOrder: (...a: unknown[]) => m.insert(...a),
    resolveConditionalOrder: (...a: unknown[]) => m.resolve(...a),
    recordConditionalOutcome: (...a: unknown[]) => m.outcome(...a),
    reactivateConditionalOrder: (...a: unknown[]) => m.reactivate(...a),
    cancelConditionGroup: (...a: unknown[]) => m.cancelGroup(...a),
    expireConditionalOrders: (...a: unknown[]) => m.expire(...a),
}));
vi.mock('../orders', () => ({ submitManualOrder: (...a: unknown[]) => m.submit(...a) }));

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
    status: 'active',
    ...over,
});
const tick = () => cron(new Request('http://localhost/api/cron/conditions'));

beforeEach(() => {
    vi.resetAllMocks();
    process.env.BROKER = 'toss,meritz';
    m.auth.mockResolvedValue(true);
    m.cronAuth.mockReturnValue(true);
    m.sessionOpen.mockReturnValue(true);
    m.minutesLeft.mockReturnValue(120);
    m.active.mockResolvedValue([]);
    m.recent.mockResolvedValue([]);
    m.expire.mockResolvedValue(0);
    m.insert.mockImplementation(async (_db, p) => ({ id: 9, status: 'active', ...p }));
    m.resolve.mockImplementation(async (_db, id, status) => ({ id, status }));
    m.outcome.mockResolvedValue(undefined);
    m.reactivate.mockResolvedValue(undefined);
    m.cancelGroup.mockResolvedValue(1);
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

    it('GET은 최근 조건 주문을 준다', async () => {
        m.recent.mockResolvedValue([row()]);
        const res = await GET(new Request('http://localhost/api/conditions'));
        expect(await res.json()).toEqual([row()]);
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
        ['유효 기간', { validDays: 7 }],
        ['묶음 번호 모양', { groupId: 'a b' }],
        ['묶음 번호 숫자', { groupId: 7 }],
        ['묶음 번호가 너무 짧다', { groupId: 'abc' }],
        ['매수는 묶지 않는다', { groupId: 'group-0001', side: 'buy' }],
        ['장마감 주문은 묶지 않는다', { groupId: 'group-0001', condition: 'at_close' }],
    ])('400: %s', async (_name, over) => {
        const res = await post({ ...valid, ...over });
        expect(res.status).toBe(400);
        expect(m.insert).not.toHaveBeenCalled();
    });

    it('가격 조건을 고른 계좌로 건다. 종목은 대문자로, 오늘만이면 오늘(ET) 자정까지', async () => {
        let broker: string | undefined;
        m.insert.mockImplementation(async (_db, p) => {
            broker = currentBroker();
            return { id: 9, ...p };
        });
        const res = await post(valid);
        expect(res.status).toBe(200);
        expect(broker).toBe('meritz');
        const params = m.insert.mock.calls[0][1];
        expect(params).toMatchObject({
            symbol: 'AAPL',
            side: 'sell',
            quantity: 2,
            condition: 'price_lte',
            triggerPrice: 150,
        });
        const ms = params.expiresAt.getTime() - Date.now();
        expect(ms).toBeGreaterThan(0);
        expect(ms).toBeLessThanOrEqual(86_400_000);
    });

    it('30일 조건은 장이 닫혀 있어도 걸 수 있다', async () => {
        m.sessionOpen.mockReturnValue(false);
        const res = await post({ ...valid, validDays: 30 });
        expect(res.status).toBe(200);
        const ms = m.insert.mock.calls[0][1].expiresAt.getTime() - Date.now();
        expect(ms).toBeGreaterThan(29 * 86_400_000);
    });

    it('오늘만 유효한 조건과 장마감 주문은 장이 닫혀 있으면 409: 한 번도 보지 못하고 만료된다', async () => {
        m.sessionOpen.mockReturnValue(false);
        expect((await post(valid)).status).toBe(409);
        const res = await post({ ...valid, condition: 'at_close' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toContain('장마감 주문');
        expect(m.insert).not.toHaveBeenCalled();
    });

    it('장마감 주문은 가격 없이 걸고, 창 안(마감 5분 이하)이면 409', async () => {
        const ok = await post({ ...valid, condition: 'at_close', triggerPrice: undefined });
        expect(ok.status).toBe(200);
        expect(m.insert.mock.calls[0][1]).toMatchObject({
            condition: 'at_close',
            triggerPrice: null,
        });
        m.minutesLeft.mockReturnValue(5);
        expect((await post({ ...valid, condition: 'at_close' })).status).toBe(409);
    });

    it('걸어 둘 수 있는 수를 넘으면 409', async () => {
        m.active.mockResolvedValue(Array.from({ length: MAX_ACTIVE_CONDITIONS }, () => row()));
        expect((await post(valid)).status).toBe(409);
        expect(m.insert).not.toHaveBeenCalled();
    });

    it('취소: id 검증, 이미 끝난 조건은 409', async () => {
        expect((await post({ action: 'cancel' })).status).toBe(400);
        expect((await post({ action: 'cancel', id: 1.5 })).status).toBe(400);
        const ok = await post({ action: 'cancel', id: 3 });
        expect(ok.status).toBe(200);
        expect(m.resolve).toHaveBeenCalledWith({ fake: 'db' }, 3, 'canceled');
        m.resolve.mockResolvedValueOnce(undefined);
        expect((await post({ action: 'cancel', id: 3 })).status).toBe(409);
    });
});

describe('조건 주문 감시 크론', () => {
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
        expect(m.resolve).toHaveBeenCalledWith({ fake: 'db' }, 1, 'triggered', 149.5);
        expect(m.submit).toHaveBeenCalledWith(
            { fake: 'db' },
            { broker: 'meritz', symbol: 'AAPL', side: 'sell', quantity: 2 },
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

    it('이상 조건(price_gte)은 가격이 조건 이상일 때만', async () => {
        m.active.mockResolvedValue([row({ condition: 'price_gte', triggerPrice: '200' })]);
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

    it('장마감 주문은 마감 5분 전 창에서만: 시세를 읽지 않고 낸다', async () => {
        m.active.mockResolvedValue([row({ condition: 'at_close', triggerPrice: null })]);
        m.minutesLeft.mockReturnValue(6);
        expect(await (await tick()).json()).toMatchObject({ fired: 0 });
        m.minutesLeft.mockReturnValue(5);
        expect(await (await tick()).json()).toMatchObject({ fired: 1 });
        expect(m.quote).not.toHaveBeenCalled();
        expect(m.resolve).toHaveBeenCalledWith({ fake: 'db' }, 1, 'triggered', null);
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
        it('묶음 번호를 실어 건다. 없으면 null', async () => {
            await post({
                ...valid,
                validDays: 30,
                groupId: 'c0ffee00-0000-4000-8000-000000000001',
            });
            expect(m.insert.mock.calls[0][1].groupId).toBe('c0ffee00-0000-4000-8000-000000000001');
            await post({ ...valid, validDays: 30 });
            expect(m.insert.mock.calls[1][1].groupId).toBeNull();
        });

        it('주문이 나가면 같은 묶음의 나머지를 취소한다', async () => {
            m.active.mockResolvedValue([row({ groupId: 'group-0001' })]);
            m.quote.mockResolvedValue({ price: 100 });
            await tick();
            expect(m.cancelGroup).toHaveBeenCalledWith({ fake: 'db' }, 'group-0001', 1);
            expect(m.outcome.mock.invocationCallOrder[0]).toBeLessThan(
                m.cancelGroup.mock.invocationCallOrder[0],
            );
        });

        it('결말을 모르는 주문(주문이 실린 502)도 나갔을 수 있으니 짝을 취소한다', async () => {
            m.active.mockResolvedValue([row({ groupId: 'group-0001' })]);
            m.quote.mockResolvedValue({ price: 100 });
            m.submit.mockResolvedValue(
                Response.json(
                    { error: '확인 실패', order: { id: 8, status: 'error' } },
                    { status: 502 },
                ),
            );
            await tick();
            expect(m.cancelGroup).toHaveBeenCalledTimes(1);
        });

        it('나가지 않은 것이 확실하면(거부, 거절, 되돌림) 짝을 남긴다. 한쪽 실패로 다른 쪽 보호가 사라지지 않는다', async () => {
            m.active.mockResolvedValue([
                row({ groupId: 'group-0001' }),
                row({ id: 2, groupId: 'group-0002' }),
                row({ id: 3, groupId: 'group-0003' }),
            ]);
            m.quote.mockResolvedValue({ price: 100 });
            m.submit
                .mockResolvedValueOnce(Response.json({ error: '팔 수 없음' }, { status: 409 }))
                .mockResolvedValueOnce(Response.json({ order: { id: 5, status: 'rejected' } }))
                .mockResolvedValueOnce(Response.json({ error: '조회 실패' }, { status: 502 }));
            await tick();
            expect(m.reactivate).toHaveBeenCalledTimes(1);
            expect(m.cancelGroup).not.toHaveBeenCalled();
        });

        it('묶음이 없는 조건은 아무것도 취소하지 않는다. 짝 취소가 던져도 틱은 끝난다', async () => {
            m.active.mockResolvedValue([row(), row({ id: 2, groupId: 'group-0002' })]);
            m.quote.mockResolvedValue({ price: 100 });
            m.cancelGroup.mockRejectedValue(new Error('db down'));
            expect(await (await tick()).json()).toMatchObject({ fired: 2 });
            expect(m.cancelGroup).toHaveBeenCalledTimes(1);
            expect(console.error).toHaveBeenCalledWith(
                '[conditions] 짝 조건 취소 실패',
                expect.objectContaining({ id: 2 }),
            );
        });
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
