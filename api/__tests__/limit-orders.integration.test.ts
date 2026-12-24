// @vitest-environment node
/**
 * 지정가 주문의 접수 · 취소 · 정정을 **실제 Postgres**(PGlite)와 실제 브로커 구현체로 끝까지 돌린다.
 * 계좌는 가상 계좌(`paper`)와 메리츠(실제 클라이언트 → MSW 가짜 서버). 가짜인 것은 시세와 장 시간뿐이다.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq, sql } from 'drizzle-orm';
import { setupServer } from 'msw/node';
import * as schema from '../../lib/db/schema';
import type { Db } from '../../lib/db';
import {
    amendConditionalOrder,
    getConditionalOrder,
    insertConditionalOrder,
    settleConditionGroup,
} from '../../lib/db/conditional-orders';
import {
    getLiveManualOrders,
    getManualNetBySymbol,
    getManualOrderByRequest,
    getUnresolvedManualOrders,
    insertManualOrder,
    replacementKey,
    updateManualOrder,
    type ManualOrder,
} from '../../lib/db/manual-orders';
import { runWithBroker } from '../../lib/broker-context';
import { getBuyingPower, getSellableQuantity } from '../../lib/trading/account';
import { getBotClaimedBuyQuantities, hasUnbookedBotSell } from '../../lib/db/queries';
import { executeBuyOrder, executeSellOrder } from '../../lib/trading/orders';
import { resetPaperAccount } from '../../lib/trading/paper';
import {
    BASE,
    callsTo,
    handlers,
    resetState,
    state as meritz,
} from '../../lib/trading/meritz/__tests__/mock-server';

const { ctx } = vi.hoisted(() => ({
    ctx: { db: null as unknown, open: true, prices: {} as Record<string, number> },
}));
vi.mock('../_lib/db', () => ({ getDb: () => ctx.db }));
vi.mock('@y0ngha/siglens-core', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    isEtRegularSessionOpen: () => ctx.open,
}));
vi.mock('../../lib/data/live-price', () => ({
    fetchLivePrice: async (symbol: string) => ctx.prices[symbol] ?? null,
    fetchLivePriceDetail: async (symbol: string) => ({ price: ctx.prices[symbol] ?? null }),
}));
vi.mock('../../lib/sleep', () => ({ sleep: async () => {} }));
vi.mock('../../lib/trading/_util', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    delay: async () => {},
}));

import { GET, POST, submitManualOrder } from '../orders';
import { GET as conditionsGET, POST as conditionsPOST } from '../conditions';
import { POST as closePOST } from '../positions/[id]/close';

const msw = setupServer(...handlers);
let pg: PGlite;
let socket: PGLiteSocketServer;
let pool: Pool;
let db: Db;

beforeAll(async () => {
    pg = await PGlite.create();
    socket = new PGLiteSocketServer({ db: pg, host: '127.0.0.1', port: 0 });
    await socket.start();
    pool = new Pool({
        connectionString: `postgres://postgres@${socket.getServerConn()}/postgres`,
        max: 1,
    });
    db = drizzle(pool, { schema });
    ctx.db = db;
    await migrate(db, { migrationsFolder: 'drizzle' });
    Object.assign(process.env, {
        BROKER: 'paper,meritz',
        DISABLE_AUTH: 'true',
        MERITZ_BASE_URL: BASE,
        MERITZ_APP_KEY: 'app-key',
        MERITZ_SECRET_KEY: 'secret-key',
        MERITZ_MAC_ADDRESS: 'AABBCCDDEEFF',
    });
    delete process.env.PAPER_CASH_USD;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    msw.listen({ onUnhandledRequest: 'error' });
}, 60_000);

afterAll(async () => {
    msw.close();
    await pool?.end();
    await socket?.stop();
    await pg?.close();
});

beforeEach(async () => {
    await db.delete(schema.manualOrders);
    resetPaperAccount();
    resetState();
    meritz.onOrder = () => {}; // 지정가는 대기한다
    ctx.open = true;
    ctx.prices = { AAPL: 100 };
});

const post = async (body: Record<string, unknown>) => {
    const res = await POST(
        new Request('http://localhost/api/orders', { method: 'POST', body: JSON.stringify(body) }),
    );
    return {
        status: res.status,
        body: (await res.json()) as { error?: string; order: ManualOrder },
    };
};
const list = async (query = '') =>
    (await (await GET(new Request(`http://localhost/api/orders${query}`))).json()) as ManualOrder[];
const limitOrder = (broker: string, over: Record<string, unknown> = {}) =>
    post({ broker, symbol: 'AAPL', side: 'buy', quantity: 10, limitPrice: 95, ...over });
const row = async (id: number) =>
    (await db.select().from(schema.manualOrders).where(eq(schema.manualOrders.id, id)))[0]!;
const cash = (broker: string) => runWithBroker(broker, () => getBuyingPower('USD'));

describe('지정가 주문 (가상 계좌)', () => {
    it('대기하다가 가격이 닿으면 체결로 바뀐다. 목록을 읽을 때마다 브로커에 다시 묻는다', async () => {
        const { status, body } = await limitOrder('paper');
        expect(status).toBe(200);
        expect(body.order).toMatchObject({
            status: 'pending',
            filledQuantity: 0,
            resolvedAt: null,
        });
        expect(Number(body.order.limitPrice)).toBe(95);
        expect(await cash('paper')).toBe(10_000 - 950);
        expect((await list())[0]).toMatchObject({ id: body.order.id, status: 'pending' });

        ctx.prices.AAPL = 94;
        expect((await list())[0]).toMatchObject({ status: 'filled', filledQuantity: 10 });
        expect(Number((await row(body.order.id)).filledPrice)).toBe(95);
    });

    it('시장가 주문에는 지정가가 없다', async () => {
        const { body } = await limitOrder('paper', { limitPrice: undefined, quantity: 1 });
        expect(body.order).toMatchObject({ status: 'filled', limitPrice: null });
    });

    it('장이 닫혀 있으면 시장가는 409, 지정가는 접수된다', async () => {
        ctx.open = false;
        expect((await limitOrder('paper', { limitPrice: undefined })).status).toBe(409);
        const { status, body } = await limitOrder('paper');
        expect(status).toBe(200);
        expect(body.order.status).toBe('pending');
    });

    it.each([0, -1, '95', 1_000_001])('400: 지정가 %j. 주문을 내지 않는다', async (limitPrice) => {
        expect((await limitOrder('paper', { limitPrice })).status).toBe(400);
        expect(await list()).toEqual([]);
    });

    it('취소: 한 번에 끝나고 묶인 현금이 풀린다. 두 번째 취소는 409', async () => {
        const { body } = await limitOrder('paper');
        const canceled = await post({ action: 'cancel', id: body.order.id });
        expect(canceled.status).toBe(200);
        expect(canceled.body.order).toMatchObject({ status: 'canceled' });
        expect(canceled.body.order.resolvedAt).not.toBeNull();
        expect(await cash('paper')).toBe(10_000);
        const again = await post({ action: 'cancel', id: body.order.id });
        expect(again.status).toBe(409);
        expect(again.body.error).toBe('이미 취소된 주문입니다.');
    });

    it('취소가 늦었으면 "이미 체결"이라고 답하고 장부도 체결로 맞춘다', async () => {
        const { body } = await limitOrder('paper');
        ctx.prices.AAPL = 90;
        const late = await post({ action: 'cancel', id: body.order.id });
        expect(late.status).toBe(409);
        expect(late.body.error).toBe('이미 체결된 주문입니다.');
        expect(await row(body.order.id)).toMatchObject({ status: 'filled', filledQuantity: 10 });
    });

    it('가격 정정: 원주문은 replaced로 닫히고 새 주문이 새 가격으로 대기한다', async () => {
        const { body } = await limitOrder('paper');
        const amended = await post({ action: 'amend', id: body.order.id, limitPrice: 97.5 });
        expect(amended.status).toBe(200);
        expect(amended.body.order.id).not.toBe(body.order.id);
        expect(amended.body.order).toMatchObject({ status: 'pending', quantity: 10 });
        expect(Number(amended.body.order.limitPrice)).toBe(97.5);
        expect((await row(body.order.id)).status).toBe('replaced');
        // 살아 있는 주문이 목록의 맨 앞이다.
        expect((await list()).map((o) => o.status)).toEqual(['pending', 'replaced']);
        // 정정된 원주문에는 더 손댈 수 없다.
        const stale = await post({ action: 'amend', id: body.order.id, limitPrice: 98 });
        expect(stale.status).toBe(409);
        expect(stale.body.error).toBe('이미 정정된 주문입니다.');
        ctx.prices.AAPL = 97;
        expect((await list())[0]).toMatchObject({ status: 'filled', filledQuantity: 10 });
    });

    it('수량 정정: 취소하고 새로 낸다. 같은 수량이면 가격만 정정한다', async () => {
        const { body } = await limitOrder('paper');
        const amended = await post({
            action: 'amend',
            id: body.order.id,
            limitPrice: 96,
            quantity: 4,
        });
        expect(amended.status).toBe(200);
        expect(amended.body.order).toMatchObject({ status: 'pending', quantity: 4 });
        expect((await row(body.order.id)).status).toBe('canceled');
        expect(await cash('paper')).toBe(10_000 - 4 * 96);
        const same = await post({
            action: 'amend',
            id: amended.body.order.id,
            limitPrice: 95,
            quantity: 4,
        });
        expect((await row(amended.body.order.id)).status).toBe('replaced');
        expect(same.body.order.quantity).toBe(4);
    });

    it('매도 수량을 팔 수 있는 만큼보다 늘리면 원주문을 취소하지 않고 409', async () => {
        await limitOrder('paper', { limitPrice: undefined, quantity: 10 });
        const { body } = await limitOrder('paper', { side: 'sell', quantity: 6, limitPrice: 110 });
        const over = await post({
            action: 'amend',
            id: body.order.id,
            limitPrice: 111,
            quantity: 11,
        });
        expect(over.status).toBe(409);
        expect(over.body).toMatchObject({ manualSellable: 10 });
        expect((await row(body.order.id)).status).toBe('pending');
        // 딱 팔 수 있는 만큼은 된다: 이 주문이 묶은 6주는 취소하면 풀린다.
        const all = await post({
            action: 'amend',
            id: body.order.id,
            limitPrice: 111,
            quantity: 10,
        });
        expect(all.status).toBe(200);
        expect(all.body.order).toMatchObject({ status: 'pending', quantity: 10 });
    });

    it('worst: 새 주문이 거절되면 기존 주문은 취소됐다고 말한다', async () => {
        const { body } = await limitOrder('paper');
        const res = await post({
            action: 'amend',
            id: body.order.id,
            limitPrice: 99,
            quantity: 5000,
        });
        expect(res.status).toBe(409);
        expect(res.body.error).toContain('기존 주문은 취소됐고 새 주문은 실패했습니다');
        expect(res.body.order).toMatchObject({
            status: 'rejected',
            rejectReason: 'insufficient-cash',
        });
        expect((await row(body.order.id)).status).toBe('canceled');
    });

    it('시장가 주문은 정정할 수 없다. 없는 주문은 404, 잘못된 id와 값은 400', async () => {
        const [market] = await db
            .insert(schema.manualOrders)
            .values({
                broker: 'paper',
                symbol: 'AAPL',
                side: 'buy',
                quantity: 1,
                status: 'pending',
                brokerOrderId: 'paper-x',
                clientOrderId: 'mk-1',
            })
            .returning();
        const res = await post({ action: 'amend', id: market!.id, limitPrice: 10 });
        expect(res.status).toBe(409);
        expect(res.body.error).toBe('지정가 주문만 정정할 수 있습니다.');
        expect((await post({ action: 'cancel', id: 999_999 })).status).toBe(404);
        expect((await post({ action: 'cancel' })).status).toBe(400);
        expect((await post({ action: 'cancel', id: '1' })).status).toBe(400);
        expect((await post({ action: 'amend', id: market!.id })).status).toBe(400);
        expect(
            (await post({ action: 'amend', id: market!.id, limitPrice: 1, quantity: 0 })).status,
        ).toBe(400);
    });

    it('하루가 지난 미체결은 만료로 닫는다. 일부 체결된 것은 체결분을 남기고 닫는다', async () => {
        // 거래일로 센다. 25시간 전이면 주말이나 휴장에 돌릴 때 아직 끝나지 않은 날이다.
        const longAgo = sql`now() - interval '7 days'`;
        const { body } = await limitOrder('meritz');
        await db
            .update(schema.manualOrders)
            .set({ createdAt: longAgo })
            .where(eq(schema.manualOrders.id, body.order.id));
        await list();
        expect(await row(body.order.id)).toMatchObject({ status: 'expired' });
        expect((await row(body.order.id)).resolvedAt).not.toBeNull();

        const partial = await limitOrder('meritz');
        meritz.orders.at(-1)!.fills.push({ qty: 3, price: 95 });
        await db
            .update(schema.manualOrders)
            .set({ createdAt: longAgo })
            .where(eq(schema.manualOrders.id, partial.body.order.id));
        await list();
        expect(await row(partial.body.order.id)).toMatchObject({
            status: 'partial',
            filledQuantity: 3,
        });
        expect((await row(partial.body.order.id)).resolvedAt).not.toBeNull();
    });

    it('목록 길이: limit로 늘리고, 이상한 값은 기본값, 상한은 200', async () => {
        await db.insert(schema.manualOrders).values(
            Array.from({ length: 210 }, (_, i) => ({
                broker: 'paper',
                symbol: 'AAPL',
                side: 'buy',
                quantity: 1,
                status: 'filled',
                resolvedAt: new Date(),
                clientOrderId: `n-${i}`,
            })),
        );
        expect(await list()).toHaveLength(30);
        expect(await list('?limit=60')).toHaveLength(60);
        expect(await list('?limit=9999')).toHaveLength(200);
        expect(await list('?limit=abc')).toHaveLength(30);
        expect(await list('?limit=-1')).toHaveLength(30);
    });
});

describe('끝난 주문은 되돌리지 않는다 (실제 DB)', () => {
    it('worst: 그사이 번호를 찾은 주문은 "접수되지 않았다"고 닫지 않는다. 살아 있는 주문을 잊는다', async () => {
        const row = await insertManualOrder(db, {
            symbol: 'AAPL',
            side: 'buy',
            quantity: 5,
            clientOrderId: 'found-late',
            limitPrice: 100,
        });
        const lost = {
            status: 'rejected',
            rejectReason: 'not-accepted',
            resolvedAt: new Date(),
            ifNoNumber: true,
        };
        await updateManualOrder(db, row.id, { status: 'pending', brokerOrderId: 'b-2' });
        const found = { status: 'pending', brokerOrderId: 'b-2', resolvedAt: null };
        expect(await updateManualOrder(db, row.id, lost)).toMatchObject(found);
    });

    it('취소나 체결과 겹친 옛 조회가 늦게 도착해도 결말과 체결 수량이 남는다', async () => {
        const row = await insertManualOrder(db, {
            symbol: 'AAPL',
            side: 'buy',
            quantity: 5,
            clientOrderId: 'late-read',
            limitPrice: 100,
            status: 'pending',
            brokerOrderId: 'b-1',
        });
        await updateManualOrder(db, row.id, {
            status: 'filled',
            filledQuantity: 5,
            filledPrice: 99.5,
            resolvedAt: new Date(),
        });
        // 체결 직전에 시작한 조회가 이제 도착했다.
        const latest = await updateManualOrder(db, row.id, {
            status: 'pending',
            filledQuantity: 0,
        });
        expect(latest).toMatchObject({ status: 'filled', filledQuantity: 5, filledPrice: '99.5' });
        expect((await getManualNetBySymbol(db)).get('AAPL')).toBe(5);
    });
});

describe('장부 쿼리 (실제 DB)', () => {
    const add = async (over: Partial<typeof schema.manualOrders.$inferInsert>) =>
        (
            await db
                .insert(schema.manualOrders)
                .values({
                    broker: 'paper',
                    symbol: 'AAPL',
                    side: 'buy',
                    quantity: 10,
                    status: 'filled',
                    filledQuantity: 10,
                    clientOrderId: `c-${Math.random()}`,
                    ...over,
                })
                .returning()
        )[0]!;
    const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

    describe('수동 몫은 체결 하나하나를 체결된 순서로 센다', () => {
        const waiting = { status: 'pending', filledQuantity: 0 };
        const net = async () => (await getManualNetBySymbol(db)).get('AAPL');
        let clock = 0;
        /** 브로커에 다시 물어 이만큼 체결됐다고 알게 됐다. 부를 때마다 1분이 지난다. */
        const learn = async (id: number, filledQuantity: number, status = 'partial') => {
            const now = vi.spyOn(Date, 'now').mockReturnValue((clock += 60_000));
            await updateManualOrder(db, id, {
                status,
                filledQuantity,
                resolvedAt: status === 'partial' ? undefined : new Date(),
            });
            now.mockRestore();
        };

        it('늦게 체결된 지정가 매수가 앞선 매도에 지워지지 않는다', async () => {
            // 앱 밖에서 산 10주가 있다. 지정가 매수를 걸고, 그 10주를 팔고, 나중에 매수가 체결됐다.
            const buy = await add(waiting);
            const sell = await add({ ...waiting, side: 'sell' });
            await learn(sell.id, 10, 'filled');
            await learn(buy.id, 10, 'filled');
            expect(await net()).toBe(10);
        });

        it('worst: 일부 체결된 매수를 팔고 나머지를 취소하면 0이다. 끝난 시각으로 세면 없는 5주가 남는다', async () => {
            const buy = await add(waiting);
            const sell = await add({ ...waiting, side: 'sell', quantity: 5 });
            await learn(buy.id, 5);
            await learn(sell.id, 5, 'filled');
            await learn(buy.id, 5, 'canceled');
            expect(await net()).toBeUndefined();
            expect((await row(buy.id)).fills).toEqual([{ at: expect.any(Number), quantity: 5 }]);
        });

        it('나눠 체결되면 늘어난 만큼씩 적는다. 늦게 온 옛 조회는 적지 않는다', async () => {
            const buy = await add(waiting);
            await learn(buy.id, 3);
            await learn(buy.id, 1);
            await learn(buy.id, 10, 'filled');
            const { fills, filledQuantity } = await row(buy.id);
            expect(fills.map((f) => f.quantity)).toEqual([3, 7]);
            expect(filledQuantity).toBe(10);
        });

        it('체결 이력이 생기기 전의 체결은 낸 시각에 된 것으로 본다', async () => {
            await add({ createdAt: daysAgo(1) });
            await add({ side: 'sell', createdAt: daysAgo(2) });
            await add({ side: 'sell', filledQuantity: 4 });
            expect(await net()).toBe(6);
        });

        it('worst: 이력이 생기기 전에 일부 체결된 주문이 나머지까지 체결돼도 앞의 체결분이 빠지지 않는다', async () => {
            const buy = await add({ status: 'partial', filledQuantity: 3, createdAt: new Date(0) });
            await learn(buy.id, 10, 'filled');
            expect((await row(buy.id)).fills.map((f) => f.quantity)).toEqual([7]);
            expect(await net()).toBe(10);
        });
    });

    it('며칠 만에 다시 열어도 살아 있던 주문을 다시 묻는다. 결말을 모르는 것은 이틀까지만', async () => {
        const live = await add({ status: 'pending', filledQuantity: 0, createdAt: daysAgo(4) });
        await add({ status: 'error', filledQuantity: 0, createdAt: daysAgo(4) });
        const recent = await add({ status: 'error', filledQuantity: 0, createdAt: daysAgo(1) });
        await add({ status: 'partial', resolvedAt: daysAgo(3), createdAt: daysAgo(4) });
        expect((await getUnresolvedManualOrders(db)).map((o) => o.id).sort()).toEqual(
            [live.id, recent.id].sort(),
        );
    });

    it('걸려 있는 주문: 이 계좌에 살아 있고 브로커에 물을 수 있는 것만', async () => {
        const live = { status: 'pending', filledQuantity: 0, brokerOrderId: 'b-1' };
        const mine = await add(live);
        await add({ ...live, broker: 'meritz' });
        const sell = await add({ ...live, side: 'sell' });
        await add({ ...live, symbol: 'MSFT' });
        await add({ ...live, brokerOrderId: null });
        await add({ ...live, resolvedAt: new Date() });
        const found = await runWithBroker('paper', () => getLiveManualOrders(db, 'AAPL'));
        expect(found.map((o) => o.id)).toEqual([mine.id, sell.id]);
    });

    describe('정정된 주문과 그것을 잇는 주문', () => {
        const replaced = { status: 'replaced', filledQuantity: 4, resolvedAt: new Date() };
        const others = async (id: number) =>
            (await db.select().from(schema.manualOrders).orderBy(schema.manualOrders.id)).filter(
                (o) => o.id !== id,
            );

        it('증권사 앱에서 정정했으면 원주문을 닫고 남은 수량의 "확인 필요" 한 줄을 적는다. 두 조회가 겹쳐도 한 줄이다', async () => {
            const original = await add({
                broker: 'meritz',
                status: 'pending',
                filledQuantity: 0,
                limitPrice: '95',
            });
            const both = await Promise.all([
                updateManualOrder(db, original.id, replaced),
                updateManualOrder(db, original.id, replaced),
            ]);
            expect(both.map((o) => o?.status)).toEqual(['replaced', 'replaced']);
            expect(await others(original.id)).toEqual([
                expect.objectContaining({
                    broker: 'meritz',
                    symbol: 'AAPL',
                    side: 'buy',
                    quantity: 6,
                    limitPrice: '95',
                    status: 'error',
                    rejectReason: 'replacement-unknown',
                    resolvedAt: null,
                }),
            ]);
        });

        it('앱에서 정정한 것이면(잇는 행이 이미 있으면) 적지 않는다. 다 체결된 뒤의 정정도 이을 것이 없다', async () => {
            const original = await add({ status: 'pending', filledQuantity: 0 });
            await add({ clientOrderId: replacementKey(original.id), status: 'submitted' });
            await updateManualOrder(db, original.id, replaced);
            expect((await others(original.id)).map((o) => o.status)).toEqual(['submitted']);
            const full = await add({ status: 'pending', filledQuantity: 0 });
            await updateManualOrder(db, full.id, { ...replaced, filledQuantity: 10 });
            expect(await others(full.id)).toHaveLength(2);
        });

        it('worst: 증권사 앱과 여기서 동시에 정정했다: 우리 정정이 거절된 뒤 다시 보면 "확인 필요"를 적는다', async () => {
            const original = await add({ status: 'pending', filledQuantity: 0 });
            const ours = await add({
                clientOrderId: replacementKey(original.id),
                status: 'submitted',
                filledQuantity: 0,
            });
            // 우리 정정이 가는 사이 목록 조회가 "정정됨"을 봤다. 잇는 주문이 있는 줄 안다.
            await updateManualOrder(db, original.id, replaced);
            await updateManualOrder(db, ours.id, { status: 'rejected', resolvedAt: new Date() });
            for (let i = 0; i < 2; i++) await updateManualOrder(db, original.id, replaced);
            expect((await others(original.id)).map((o) => [o.status, o.rejectReason])).toEqual([
                ['rejected', null],
                ['error', 'replacement-unknown'],
            ]);
        });

        it('됐는지 모르던 정정은 원주문이 체결이나 취소로 끝나면 되지 않은 것으로 닫는다. 번호를 받은 주문은 그대로 둔다', async () => {
            const original = await add({ status: 'pending', filledQuantity: 0 });
            const amend = (over: object) =>
                add({ clientOrderId: replacementKey(original.id), filledQuantity: 0, ...over });
            await amend({ status: 'error', rejectReason: 'amend-unknown' });
            await amend({ status: 'pending', brokerOrderId: 'b-9' });
            await updateManualOrder(db, original.id, { status: 'filled', resolvedAt: new Date() });
            expect((await others(original.id)).map((o) => [o.status, o.rejectReason])).toEqual([
                ['rejected', 'not-amended'],
                ['pending', null],
            ]);
        });

        it('worst: 정정이 가는 중에 원주문이 끝난 것으로 읽혀도 새 행을 닫지 않는다. 닫으면 새 주문 번호를 잃어 살아 있는 주문이 보이지 않는다', async () => {
            const original = await add({ status: 'pending', filledQuantity: 0 });
            const inFlight = await add({
                clientOrderId: replacementKey(original.id),
                status: 'submitted',
                filledQuantity: 0,
            });
            await updateManualOrder(db, original.id, {
                status: 'canceled',
                resolvedAt: new Date(),
            });
            await updateManualOrder(db, inFlight.id, { status: 'pending', brokerOrderId: 't-2' });
            expect(await row(inFlight.id)).toMatchObject({
                status: 'pending',
                brokerOrderId: 't-2',
                resolvedAt: null,
            });
        });

        it('다시 정정해서 번호를 받았으면 됐는지 모르던 앞의 정정은 닫는다', async () => {
            const original = await add({ status: 'pending', filledQuantity: 0 });
            const amend = (over: object) =>
                add({ clientOrderId: replacementKey(original.id), filledQuantity: 0, ...over });
            await amend({ status: 'error', rejectReason: 'amend-unknown' });
            await amend({ status: 'pending', brokerOrderId: 'b-9' });
            await updateManualOrder(db, original.id, replaced);
            expect((await others(original.id)).map((o) => o.status)).toEqual([
                'rejected',
                'pending',
            ]);
        });

        it('worst: 정정하는 사이 더 체결됐으면 새 주문의 수량을 실제로 남은 만큼으로 줄인다. 크게 남으면 다음 정정에서 더 산다', async () => {
            const original = await add({ status: 'pending', filledQuantity: 0 });
            const next = await add({
                clientOrderId: replacementKey(original.id),
                status: 'pending',
                filledQuantity: 0,
                brokerOrderId: 'b-9',
            });
            await updateManualOrder(db, original.id, replaced);
            expect((await row(next.id)).quantity).toBe(6);
        });

        it('번호의 앞부분만 같은 다른 주문의 정정과 섞이지 않는다', async () => {
            const original = await add({ status: 'pending', filledQuantity: 0 });
            const other = await add({
                clientOrderId: replacementKey(original.id * 10),
                status: 'pending',
                filledQuantity: 0,
            });
            await updateManualOrder(db, original.id, replaced);
            expect((await row(other.id)).quantity).toBe(10);
            expect(await others(original.id)).toHaveLength(2);
        });

        it('worst: 새 줄을 적지 못하면 원주문도 닫지 않는다. 닫힌 주문은 다시 묻지 않아 영영 모른다', async () => {
            const original = await add({ status: 'pending', filledQuantity: 0 });
            const uuid = '00000000-0000-4000-8000-000000000000';
            const spy = vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid);
            await add({ clientOrderId: replacementKey(original.id), status: 'rejected' });
            await expect(updateManualOrder(db, original.id, replaced)).rejects.toThrow();
            spy.mockRestore();
            expect(await row(original.id)).toMatchObject({ status: 'pending', resolvedAt: null });
            await updateManualOrder(db, original.id, replaced);
            expect((await others(original.id)).map((o) => o.status)).toEqual(['rejected', 'error']);
        });
    });

    it('worst: 판단하는 사이 수량이 바뀌었거나 끝난 예약의 주문은 적지 않는다. 적지 않으면 나가지 않는다', async () => {
        await db.delete(schema.conditionalOrders);
        const { id } = await insertConditionalOrder(db, {
            symbol: 'AAPL',
            side: 'sell',
            quantity: 100,
            condition: 'price_lte',
            triggerPrice: 90,
            expiresAt: daysAgo(-1),
        });
        const send = (wanted: number) =>
            insertManualOrder(db, {
                symbol: 'AAPL',
                side: 'sell',
                quantity: 6,
                clientOrderId: crypto.randomUUID(),
                conditionId: id,
                fires: { price: 89, wanted, left: 4 },
            });
        await amendConditionalOrder(db, id, { quantity: 10 });
        await expect(send(100)).rejects.toThrow('그사이 예약이 바뀌었습니다');
        const sent = await send(10);
        // 낸 6주와 묶여서 못 낸 4주가 모두 아직 팔리지 않은 것이다.
        expect(await getConditionalOrder(db, id)).toMatchObject({
            status: 'active',
            quantity: 10,
            firedPrice: '89',
        });
        await updateManualOrder(db, sent.id, { status: 'canceled', resolvedAt: new Date() });
        // 걸어 두는 지정가도 예약에 남은 것보다 많이 적을 수 없다.
        const rest = (quantity: number) =>
            insertManualOrder(db, {
                symbol: 'AAPL',
                side: 'sell',
                quantity,
                limitPrice: 95,
                clientOrderId: crypto.randomUUID(),
                conditionId: id,
            });
        await expect(rest(11)).rejects.toThrow('그사이 예약이 바뀌었습니다');
        await updateManualOrder(db, (await rest(4)).id, {
            status: 'canceled',
            resolvedAt: new Date(),
        });
        await db.update(schema.conditionalOrders).set({ status: 'canceled' });
        for (const again of [() => send(10), () => rest(4)]) {
            await expect(again()).rejects.toThrow('그사이 예약이 바뀌었습니다');
        }
    });
});

describe('짝 예약의 정리 (실제 DB)', () => {
    it('나간 수량 이하인 짝은 취소하고, 더 큰 짝은 그만큼 줄여 남은 주식을 지킨다', async () => {
        await db.delete(schema.conditionalOrders);
        const [groupId, other] = ['g-1', 'g-2'];
        const add = (
            quantity: number,
            group: string,
            status = 'active',
            over: Partial<typeof schema.conditionalOrders.$inferInsert> = {},
        ) =>
            db
                .insert(schema.conditionalOrders)
                .values({
                    broker: 'paper',
                    symbol: 'AAPL',
                    side: 'sell',
                    quantity,
                    condition: 'price_lte',
                    triggerPrice: '90',
                    expiresAt: new Date(Date.now() + 86_400_000),
                    groupId: group,
                    status,
                    ...over,
                })
                .returning()
                .then((rows) => rows[0]!.id);
        const fired = await add(50, groupId, 'triggered');
        const rows = {
            smaller: await add(30, groupId),
            same: await add(50, groupId),
            larger: await add(100, groupId),
            stranger: await add(50, other),
            done: await add(20, groupId, 'expired'),
            // 묶음 번호는 화면이 보낸다. 같은 번호가 잘못 실려 와도 다른 계좌와 종목의 손절은 남아야 한다.
            otherBroker: await add(50, groupId, 'active', { broker: 'meritz' }),
            otherSymbol: await add(50, groupId, 'active', { symbol: 'NVDA' }),
        };
        const settle = async (id: number, sold: number) =>
            settleConditionGroup(db, (await getConditionalOrder(db, id))!, sold);
        await settle(fired, 50);
        const after = async (id: number) => {
            const { status, quantity } = (await getConditionalOrder(db, id))!;
            return [status, quantity];
        };
        expect(await after(rows.smaller)).toEqual(['canceled', 30]);
        expect(await after(rows.same)).toEqual(['canceled', 50]);
        expect(await after(rows.larger)).toEqual(['active', 50]);
        expect(await after(rows.stranger)).toEqual(['active', 50]);
        expect(await after(rows.done)).toEqual(['expired', 20]);
        expect(await after(rows.otherBroker)).toEqual(['active', 50]);
        expect(await after(rows.otherSymbol)).toEqual(['active', 50]);
        expect(await after(fired)).toEqual(['triggered', 50]);
        // 묶음이 없는 예약이 나가면 묶음이 없는 다른 예약을 건드리지 않는다.
        const alone = await add(50, null as never, 'triggered');
        const bystander = await add(50, null as never);
        await settle(alone, 50);
        expect(await after(bystander)).toEqual(['active', 50]);
    });
});

describe('예약의 수정 (실제 DB)', () => {
    const conditions = async (body: Record<string, unknown>) => {
        const res = await conditionsPOST(
            new Request('http://localhost/api/conditions', {
                method: 'POST',
                body: JSON.stringify(body),
            }),
        );
        return {
            status: res.status,
            order: ((await res.json()) as { order: { id: number } }).order,
        };
    };
    const first = async () =>
        (
            (await (
                await conditionsGET(new Request('http://localhost/api/conditions'))
            ).json()) as Array<Record<string, unknown>>
        )[0]!;
    const base = { broker: 'paper', symbol: 'AAPL', side: 'buy', quantity: 2, validDays: 30 };

    beforeEach(() => db.delete(schema.conditionalOrders));

    it('% 조건이 기준과 함께 저장되고, 고치면 %와 방향이 바뀐다', async () => {
        const { order } = await conditions({
            ...base,
            condition: 'price_lte',
            triggerBasis: 'open',
            triggerPct: -3.5,
        });
        expect(await first()).toMatchObject({
            triggerBasis: 'open',
            triggerPct: '-3.5',
            triggerPrice: null,
        });
        expect((await conditions({ action: 'amend', id: order.id, triggerPct: 2 })).status).toBe(
            200,
        );
        expect(await first()).toMatchObject({
            triggerPct: '2',
            condition: 'price_gte',
            quantity: 2,
        });
    });

    it('고칠 때 앞선 시도의 사유를 지운다. 취소된 예약은 고칠 수 없다', async () => {
        const { order } = await conditions({ ...base, condition: 'price_lte', triggerPrice: 90 });
        await db.update(schema.conditionalOrders).set({ note: '다시 시도합니다' });
        await conditions({ action: 'amend', id: order.id, triggerPrice: 91.25, quantity: 3 });
        expect(await first()).toMatchObject({ triggerPrice: '91.25', quantity: 3, note: null });
        await conditions({ action: 'cancel', id: order.id });
        expect((await conditions({ action: 'amend', id: order.id, quantity: 1 })).status).toBe(409);
        expect(await first()).toMatchObject({ status: 'canceled', quantity: 3 });
    });
});

describe('응답을 받지 못해 다시 누른 주문 (실제 DB)', () => {
    it('같은 요청 번호면 한 번만 산다. 번호는 계좌마다 따로 본다', async () => {
        const requestId = 'a0a0a0a0-0000-4000-8000-00000000000a';
        const buy = () => limitOrder('paper', { limitPrice: undefined, requestId });
        const first = await buy();
        expect(first.body.order.status).toBe('filled');
        const again = await buy();
        expect(again.status).toBe(200);
        expect(again.body.order.id).toBe(first.body.order.id);
        expect(await list()).toHaveLength(1);
        expect(await cash('paper')).toBe(9_000);
        await runWithBroker('meritz', async () =>
            expect(await getManualOrderByRequest(db, requestId)).toBeUndefined(),
        );
    });
});

describe('다 팔면 손절, 익절 예약을 취소한다 (실제 DB, 가상 계좌)', () => {
    const reserve = (broker: string, over: Record<string, unknown> = {}) =>
        runWithBroker(broker, () =>
            insertConditionalOrder(db, {
                symbol: 'AAPL',
                side: 'sell',
                quantity: 10,
                condition: 'price_lte',
                triggerPrice: 90,
                expiresAt: new Date(Date.now() + 86_400_000),
                ...over,
            }),
        );
    const statusOf = async (id: number) => {
        const { status, note } = (await getConditionalOrder(db, id))!;
        return note ? `${status}: ${note}` : status;
    };
    const market = (side: 'buy' | 'sell', quantity: number) =>
        limitOrder('paper', { side, quantity, limitPrice: undefined });
    const SOLD_OUT = 'canceled: 주식을 모두 팔아 취소했습니다.';

    beforeEach(async () => {
        await db.delete(schema.conditionalOrders);
    });

    it('일부를 팔았으면 그대로, 나머지까지 팔면 그 계좌와 종목의 가격 매도 예약만 취소한다', async () => {
        await market('buy', 10);
        const stop = await reserve('paper');
        const target = await reserve('paper', { condition: 'price_gte', triggerPrice: 120 });
        const kept = [
            await reserve('meritz'),
            await reserve('paper', { symbol: 'MSFT' }),
            await reserve('paper', { side: 'buy' }),
            // 시각 예약은 가격이 지나서 나가는 것이 아니라 남겨 둔다.
            await reserve('paper', { condition: 'at_close', triggerPrice: null }),
        ];
        expect((await market('sell', 4)).body.order.status).toBe('filled');
        expect(await statusOf(stop.id)).toBe('active');
        expect((await market('sell', 6)).body.order.status).toBe('filled');
        expect(await statusOf(stop.id)).toBe(SOLD_OUT);
        expect(await statusOf(target.id)).toBe(SOLD_OUT);
        for (const { id } of kept) expect(await statusOf(id)).toBe('active');
    });

    it('worst: 같은 종목에 봇의 미체결 매수가 있어도, 내 주식이 남았으면 손절을 지우지 않는다', async () => {
        // 마이그레이션이 넣어 둔 설정 행이다.
        const mode = (value: string) =>
            db.update(schema.config).set({ value }).where(eq(schema.config.key, 'trading_mode'));
        await mode('auto');
        try {
            await market('buy', 10);
            await db.insert(schema.orderTracking).values({
                idempotencyKey: 'bot-buy-1',
                symbol: 'AAPL',
                side: 'buy',
                quantity: 10,
                status: 'submitted',
                broker: 'paper',
            });
            // 봇이 살 10주는 아직 계좌에 없다. 내 10주에서 빼면 5주만 팔아도 "다 팔았다"가 된다.
            const stop = await reserve('paper');
            // 수동 매도의 한도는 여전히 봇 몫을 넉넉히 뺀 것이다.
            expect((await market('sell', 5)).status).toBe(409);
            await db.update(schema.orderTracking).set({ quantity: 5 });
            expect((await market('sell', 5)).body.order.status).toBe('filled');
            expect(await statusOf(stop.id)).toBe('active');

            // 그 매수가 체결됐지만 아직 장부에 오르지 않았다. 내 5주까지 팔면 남은 5주는 봇 것이다.
            const bot = await runWithBroker('paper', () => executeBuyOrder('AAPL', 5));
            await db
                .update(schema.orderTracking)
                .set({ status: 'needs_review', tossOrderId: bot.orderId });
            expect((await market('sell', 5)).body.order.status).toBe('filled');
            expect(await statusOf(stop.id)).toBe(SOLD_OUT);
        } finally {
            await db.delete(schema.orderTracking);
            await mode('dry_run');
        }
    });

    it('worst: 증권사 앱에서 다 판 뒤 다시 사면, 옛 손절을 먼저 치우고 산다. 방금 건 것은 두고 본다', async () => {
        const old = await reserve('paper');
        const fresh = await reserve('paper', { condition: 'price_gte', triggerPrice: 120 });
        const other = await reserve('meritz');
        const longAgo = new Date(Date.now() - 11 * 60_000);
        for (const { id } of [old, other]) {
            await db
                .update(schema.conditionalOrders)
                .set({ createdAt: longAgo })
                .where(eq(schema.conditionalOrders.id, id));
        }
        // 판 기록이 없으면 아직 없는 주식에 미리 건 손절이다. 그대로 둔다.
        await market('buy', 1);
        expect(await statusOf(old.id)).toBe('active');
        // 앱을 거치지 않고 다 팔았다. 두면 예약 감시가 1분 안에 새 주식을 판다.
        await runWithBroker('paper', () => executeSellOrder('AAPL', 1));
        expect((await market('buy', 10)).body.order.status).toBe('filled');
        expect(await statusOf(old.id)).toBe(SOLD_OUT);
        expect(await statusOf(fresh.id)).toBe('active');
        expect(await statusOf(other.id)).toBe('active');
        // 들고 있는 동안에는 더 사도 손절이 그대로다.
        const stop = await reserve('paper');
        await db
            .update(schema.conditionalOrders)
            .set({ createdAt: longAgo })
            .where(eq(schema.conditionalOrders.id, stop.id));
        await market('buy', 1);
        expect(await statusOf(stop.id)).toBe('active');
    });

    it('옮기면서 기간을 늘리고 짝을 맺는다. 짝이 나가면 나간 수량만큼 정리된다', async () => {
        const stop = await reserve('paper');
        const target = await reserve('paper', { condition: 'price_gte', triggerPrice: 120 });
        const groupId = 'c0ffee00-0000-4000-8000-00000000000a';
        const expiresAt = new Date(Date.now() + 30 * 86_400_000);
        for (const { id } of [stop, target]) {
            expect(
                await amendConditionalOrder(db, id, { quantity: 6, groupId, expiresAt }),
            ).toMatchObject({ quantity: 6, groupId, expiresAt });
        }
        const fired = (await getConditionalOrder(db, target.id))!;
        await settleConditionGroup(db, fired, 4);
        expect(await getConditionalOrder(db, stop.id)).toMatchObject({
            status: 'active',
            quantity: 2,
        });
        await settleConditionGroup(db, fired, 2);
        expect(await statusOf(stop.id)).toContain('canceled');
        expect(await statusOf(target.id)).toBe('active');
    });

    it('손절이 나갈 때 지정가 매도가 주식을 묶고 있으면 그 주문을 취소하고 판다', async () => {
        await market('buy', 10);
        const limit = (await limitOrder('paper', { side: 'sell', limitPrice: 110 })).body.order;
        const res = await submitManualOrder(db, {
            broker: 'paper',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 10,
            upTo: true,
        });
        expect((await res.json()).order).toMatchObject({ status: 'filled', quantity: 10 });
        expect(await row(limit.id)).toMatchObject({
            status: 'canceled',
            rejectReason: 'canceled-for-exit',
        });
    });

    it('걸어 둔 지정가 매도가 나중에 체결돼도 같다', async () => {
        await market('buy', 10);
        const stop = await reserve('paper');
        await limitOrder('paper', { side: 'sell', limitPrice: 110 });
        await list();
        expect(await statusOf(stop.id)).toBe('active');
        ctx.prices.AAPL = 111;
        await list();
        expect(await statusOf(stop.id)).toBe(SOLD_OUT);
    });
});

describe('결말을 모르는 봇 매도가 남아 있을 때의 청산 (실제 DB, 가상 계좌)', () => {
    const mode = (value: string) =>
        db.update(schema.config).set({ value }).where(eq(schema.config.key, 'trading_mode'));
    /** 봇 3주와 내 2주. 봇의 앞선 청산은 답을 받지 못했다. */
    const arrange = async (tracking: Partial<typeof schema.orderTracking.$inferInsert> = {}) => {
        await runWithBroker('paper', () => executeBuyOrder('AAPL', 3));
        const [position] = await db
            .insert(schema.positions)
            .values({
                symbol: 'AAPL',
                side: 'long',
                quantity: 3,
                avgPrice: '100',
                openedAt: new Date(),
                broker: 'paper',
            })
            .returning();
        await limitOrder('paper', { quantity: 2, limitPrice: undefined });
        await db.insert(schema.orderTracking).values({
            idempotencyKey: 'bot-sell-1',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 3,
            status: 'error',
            broker: 'paper',
            ...tracking,
        });
        return async () => {
            const res = await closePOST(
                new Request(`http://localhost/api/positions/${position!.id}/close`, {
                    method: 'POST',
                }),
            );
            return { status: res.status, error: ((await res.json()) as { error?: string }).error };
        };
    };
    const left = () => runWithBroker('paper', () => getSellableQuantity('AAPL'));

    beforeEach(() => mode('auto'));
    afterEach(async () => {
        await db.delete(schema.trades);
        await db.delete(schema.positions);
        await db.delete(schema.orderTracking);
        await mode('dry_run');
    });

    it('worst: 그 매도가 체결됐으면 남은 내 2주는 팔지 않는다', async () => {
        const close = await arrange();
        await runWithBroker('paper', () => executeSellOrder('AAPL', 3));
        const { status, error } = await close();
        expect(status).toBe(409);
        expect(error).toContain('남은 2주는 직접 산 주식이라 팔지 않습니다');
        expect(await left()).toBe(2);
    });

    it('worst: 시간이 넘어 취소하기 전에 한 주가 팔렸으면 봇의 남은 2주만 판다', async () => {
        const close = await arrange({ status: 'timeout' });
        await runWithBroker('paper', () => executeSellOrder('AAPL', 1));
        await close();
        expect(await left()).toBe(2);
    });

    it('시간이 넘어 끝난 봇 매수는 내가 팔 수 있는 수량을 깎지 않는다. 하나도 못 산 주문일 수 있다', async () => {
        await arrange({ side: 'buy', status: 'timeout', quantity: 5 });
        const since = new Date(Date.now() - 7 * 86_400_000);
        const claimed = await runWithBroker('paper', () => getBotClaimedBuyQuantities(db, since));
        expect(claimed.get('AAPL')).toBeUndefined();
    });

    it('나가지 않았으면 봇의 3주만 판다', async () => {
        const close = await arrange();
        expect((await close()).status).toBe(200);
        expect(await left()).toBe(2);
    });

    it('걸어 둔 내 매도가 묶은 주식은 두 번 빼지 않는다', async () => {
        const close = await arrange();
        await limitOrder('paper', { side: 'sell', quantity: 1, limitPrice: 120 });
        expect((await close()).status).toBe(200);
        const [sold] = await db.select().from(schema.trades);
        expect(sold).toMatchObject({ side: 'sell', quantity: 3 });
        expect(await left()).toBe(1);
    });

    it.each([
        ['결말을 모른다', {}, true],
        ['아직 대기 중이다', { status: 'pending' }, true],
        ['확인이 필요하다', { status: 'needs_review' }, true],
        ['시간이 넘어 취소했다', { status: 'timeout' }, true],
        [
            '확인이 필요한 채 7일이 지났다',
            { status: 'needs_review', submittedAt: new Date(Date.now() - 8 * 86_400_000) },
            false,
        ],
        ['체결돼 장부에 올랐다', { status: 'filled' }, false],
        ['거절됐다', { status: 'rejected' }, false],
        ['매수다', { side: 'buy' }, false],
        ['다른 계좌의 것이다', { broker: 'meritz' }, false],
        ['다른 종목이다', { symbol: 'MSFT' }, false],
    ] as const)('앞선 매도가 %s: 장부에 오르지 않았는가 %j %s', async (_name, over, unbooked) => {
        await arrange(over);
        const since = new Date(Date.now() - 7 * 86_400_000);
        expect(await runWithBroker('paper', () => hasUnbookedBotSell(db, 'AAPL', since))).toBe(
            unbooked,
        );
    });
});

describe('지정가 주문 (메리츠 실제 클라이언트)', () => {
    it('접수, 정정, 취소가 이어진다. 정정마다 주문 번호가 바뀌고 장부가 따라간다', async () => {
        const { body } = await limitOrder('meritz');
        expect(body.order).toMatchObject({ status: 'pending', brokerOrderId: '20261222-100' });
        const amended = await post({ action: 'amend', id: body.order.id, limitPrice: 96 });
        expect(amended.body.order).toMatchObject({
            status: 'pending',
            brokerOrderId: '20261222-101',
        });
        expect((await row(body.order.id)).status).toBe('replaced');
        const canceled = await post({ action: 'cancel', id: amended.body.order.id });
        expect(canceled.status).toBe(200);
        expect(canceled.body.order.status).toBe('canceled');
        expect(callsTo('/trading/v1/overseas/orders/cancel')[0]!.body).toMatchObject({
            orgl_oder_no: 101,
            oder_cls_code: '01',
        });
    });

    it('일부 체결된 주문의 가격 정정: 체결분은 원주문에, 남은 수량은 새 주문에 적힌다', async () => {
        const { body } = await limitOrder('meritz');
        meritz.orders[0]!.fills.push({ qty: 4, price: 95 });
        const amended = await post({ action: 'amend', id: body.order.id, limitPrice: 96 });
        expect(amended.body.order).toMatchObject({ status: 'pending', quantity: 6 });
        expect(await row(body.order.id)).toMatchObject({ status: 'replaced', filledQuantity: 4 });
        meritz.orders[1]!.fills.push({ qty: 6, price: 96 });
        await list();
        expect((await getManualNetBySymbol(db)).get('AAPL')).toBe(10);
    });

    it('worst: 정정이 진행되는 사이 목록이 원주문을 "정정됨"으로 읽어도 없는 주문을 지어내지 않는다', async () => {
        const { body } = await limitOrder('meritz');
        let polled: Promise<unknown> = Promise.resolve();
        meritz.onAmend = () => {
            polled = list();
        };
        await post({ action: 'amend', id: body.order.id, limitPrice: 96 });
        await polled;
        expect((await list()).map((o) => [o.status, o.limitPrice])).toEqual([
            ['pending', '96'],
            ['replaced', '95'],
        ]);
    });

    it('worst: 일부 체결된 매수가 걸린 채 그 주식을 팔고 나머지를 취소하면 수동 몫은 0이다', async () => {
        const buy = await limitOrder('meritz');
        // 화면이 닫혀 있는 사이 5주가 체결됐다. 장부는 아직 모른다.
        meritz.orders.at(-1)!.fills.push({ qty: 5, price: 95 });
        meritz.holdings = [{ symbol: 'AAPL', exch: 'OQ', qty: '5', sellable: '5' }];
        meritz.onOrder = (o) => o.fills.push({ qty: o.qty, price: 100 });
        const sold = await post({ broker: 'meritz', symbol: 'AAPL', side: 'sell', quantity: 5 });
        expect(sold.body.order.status).toBe('filled');
        await post({ action: 'cancel', id: buy.body.order.id });
        expect(await row(buy.body.order.id)).toMatchObject({
            status: 'partial',
            filledQuantity: 5,
        });
        // 매도 전에 매수의 체결을 먼저 적지 않으면 없는 5주가 남아, 봇의 장부 오류를 가린다.
        expect((await getManualNetBySymbol(db)).size).toBe(0);
    });

    it('worst: 정정을 거절당했는데 살아 있으면 502, 주문은 그대로 남는다', async () => {
        const { body } = await limitOrder('meritz');
        const { http, HttpResponse } = await import('msw');
        msw.use(
            http.post(`${BASE}/trading/v1/overseas/orders/modify`, () =>
                HttpResponse.json(
                    { rsp_cd: '3177', rsp_msg: '정정할 수 없습니다' },
                    { status: 500 },
                ),
            ),
        );
        const res = await post({ action: 'amend', id: body.order.id, limitPrice: 96 });
        msw.resetHandlers();
        expect(res.status).toBe(502);
        expect(res.body.error).toBe('정정하지 못했습니다: 정정할 수 없습니다');
        expect((await row(body.order.id)).status).toBe('pending');
    });
});
