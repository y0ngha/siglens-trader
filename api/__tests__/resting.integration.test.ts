// @vitest-environment node
/**
 * 예약을 증권사에 지정가로 걸어 두는 일을 **실제 Postgres**(PGlite), 실제 API와 크론, 실제 브로커 구현체(가상 계좌, 메리츠 → MSW 가짜
 * 서버)로 끝까지 돌린다. 가짜인 것은 시세와 시계다. "언제 낸 주문인가"가 핵심이라 DB의 `now()`도 같은 시계를 본다.
 *
 * 2026-12-22(화) 11:00 ET에 시작한다. 한국은 23일 01:00이다. 23일(수)은 온종일, 24일(목)은 13:00까지, 25일(금)은 휴장이다.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, eq, sql } from 'drizzle-orm';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import * as schema from '../../lib/db/schema';
import type { Db } from '../../lib/db';
import { getConditionalOrder, type ConditionalOrder } from '../../lib/db/conditional-orders';
import { insertManualOrder, type ManualOrder } from '../../lib/db/manual-orders';
import type { LivePriceDetail } from '../../lib/data/live-price';
import { runWithBroker } from '../../lib/broker-context';
import { getHoldings, getSellableQuantity } from '../../lib/trading/account';
import { executeBuyOrder } from '../../lib/trading/orders';
import { resetPaperAccount } from '../../lib/trading/paper';
import {
    BASE,
    callsTo,
    handlers,
    resetState,
    state as meritz,
    trade,
    type FakeOrder,
} from '../../lib/trading/meritz/__tests__/mock-server';

const { ctx } = vi.hoisted(() => ({
    ctx: {
        db: null as unknown,
        quotes: {} as Record<string, Partial<LivePriceDetail>>,
        splits: [] as Array<{ date: string; numerator: number; denominator: number }>,
        /** 적어 둔 가격을 읽지 못한다: 분할인지 가릴 수 없다. */
        marksDown: false,
    },
}));
vi.mock('../../lib/db/stock-splits', async (importOriginal) => {
    const real = await importOriginal<typeof import('../../lib/db/stock-splits')>();
    return {
        ...real,
        getPriceMarks: async (...args: Parameters<typeof real.getPriceMarks>) => {
            if (ctx.marksDown) throw new Error('db down');
            return real.getPriceMarks(...args);
        },
    };
});
vi.mock('../_lib/db', () => ({ getDb: () => ctx.db }));
vi.mock('../_lib/extended-price', () => ({
    tradedPrice: async (_symbol: string, _broker: string, regular: number) => regular,
}));
vi.mock('../../lib/data/live-price', () => ({
    fetchLivePrice: async (symbol: string) => ctx.quotes[symbol]?.price ?? null,
    fetchLivePriceDetail: async (symbol: string) => ({
        source: 'fmp_quote',
        price: null,
        ...ctx.quotes[symbol],
    }),
}));
vi.mock('../../lib/data/fmp-splits', () => ({ fetchStockSplits: async () => ctx.splits }));
vi.mock('../../lib/notification/dispatch', () => ({
    createEmailDispatcher: () => new Proxy({}, { get: () => async () => {} }),
}));
vi.mock('../../lib/sleep', () => ({ sleep: async () => {} }));
vi.mock('../../lib/trading/_util', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    delay: async () => {},
}));

import { GET as conditionsGET, POST as conditionsPOST } from '../conditions';
import { botSellable } from '../_lib/bot-sell';
import { rest as restNow } from '../_lib/resting';
import { GET as conditionsCron } from '../cron/conditions';
import { GET as restingCron } from '../cron/resting';
import { GET as ordersGET, POST as ordersPOST } from '../orders';

const msw = setupServer(...handlers);
let pg: PGlite;
let socket: PGLiteSocketServer;
let pool: Pool;
let db: Db;

beforeAll(async () => {
    pg = await PGlite.create();
    // `now()`를 시험의 시계로 바꾼다. 표를 만들기 전이라야 기본값(`created_at`)도 이것을 부른다.
    await pg.exec(`
        create schema fake;
        create table fake.clock (at timestamptz not null);
        insert into fake.clock values ('2026-12-22T16:00:00Z');
        create function fake.now() returns timestamptz stable language sql as 'select at from fake.clock';
        alter role postgres set search_path = public, fake, pg_catalog;
        set search_path = public, fake, pg_catalog;
    `);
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
        CRON_SECRET: 'test-secret',
        DISABLE_AUTH: 'true',
        PAPER_CASH_USD: '100000',
        MERITZ_BASE_URL: BASE,
        MERITZ_APP_KEY: 'app-key',
        MERITZ_SECRET_KEY: 'secret-key',
        MERITZ_MAC_ADDRESS: 'AABBCCDDEEFF',
    });
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    msw.listen({ onUnhandledRequest: 'error' });
    vi.useFakeTimers({ toFake: ['Date'] });
}, 60_000);
afterAll(async () => {
    vi.useRealTimers();
    msw.close();
    await pool?.end();
    await socket?.stop();
    await pg?.close();
});

/** ET 시각으로 옮긴다. 12월은 UTC−5다. */
async function clock(day: number, time: string): Promise<void> {
    const at = new Date(`2026-12-${day}T${time}:00-05:00`);
    vi.setSystemTime(at);
    await db.execute(sql`update fake.clock set at = ${at.toISOString()}::timestamptz`);
    meritz.today = `202612${day}`;
    meritz.time = new Date(at.getTime() + 9 * 3_600_000)
        .toISOString()
        .slice(0, 19)
        .replace('T', ' ');
}
/** 가격이 이렇게 됐다. 가짜 메리츠에 걸린 주문도 닿았으면 체결된다(가상 계좌는 읽을 때 스스로 맞춘다). */
function price(value: number, over: Partial<LivePriceDetail> = {}, symbol = 'INTC'): void {
    ctx.quotes[symbol] = { price: value, at: Date.now(), previousClose: value, ...over };
    trade(symbol, value);
}

const HELD = 800;
const OPEN_ORDER = 'uq_manual_orders_open_condition';
const nowPrice = (symbol: string) => ctx.quotes[symbol]?.price ?? 0;

beforeEach(async () => {
    process.env.BROKER = 'meritz,paper';
    resetPaperAccount();
    resetState();
    ctx.splits = [];
    ctx.quotes = {};
    ctx.marksDown = false;
    meritz.books = true;
    meritz.listings = { INTC: 'OQ', NVDA: 'OQ' };
    meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: String(HELD), avg: '51.2' }];
    meritz.onOrder = (o: FakeOrder) => {
        const at = nowPrice(o.symbol);
        const crosses = o.limit == null || (o.side === '1' ? at >= o.limit : at <= o.limit);
        if (crosses) o.fills.push({ qty: o.qty, price: at });
    };
    await clock(22, '11:00');
    price(52.5);
    await runWithBroker('paper', () => executeBuyOrder('INTC', HELD));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
    vi.restoreAllMocks();
    msw.resetHandlers();
    for (const table of [
        schema.manualOrders,
        schema.conditionalOrders,
        schema.stockSplits,
        schema.priceMarks,
        schema.positions,
        schema.orderTracking,
    ]) {
        await db.delete(table);
    }
});

type View = ConditionalOrder & {
    state: string | null;
    startsAt: string | null;
    filledQuantity: number;
};
const post = async (
    handler: (req: Request) => Promise<Response>,
    body: Record<string, unknown>,
): Promise<{ status: number; body: { error?: string; order: View; pending?: boolean } }> => {
    const req = new Request('http://localhost/api/x', {
        method: 'POST',
        body: JSON.stringify(body),
    });
    const res = await handler(req);
    return { status: res.status, body: await res.json() };
};
const target = (over: Record<string, unknown> = {}) =>
    post(conditionsPOST, {
        broker: 'meritz',
        symbol: 'INTC',
        side: 'sell',
        quantity: HELD,
        condition: 'price_gte',
        triggerPrice: 53.5,
        validDays: 30,
        ...over,
    });
const stop = (over: Record<string, unknown> = {}) =>
    target({ condition: 'price_lte', triggerPrice: 50, ...over });
const dip = (over: Record<string, unknown> = {}) =>
    target({ side: 'buy', condition: 'price_lte', triggerPrice: 50, quantity: 10, ...over });
const cancel = (id: number) => post(conditionsPOST, { action: 'cancel', id });
const amend = (id: number, changes: Record<string, unknown>) =>
    post(conditionsPOST, { action: 'amend', id, ...changes });
const manual = (over: Record<string, unknown> = {}) =>
    post(ordersPOST, { broker: 'meritz', symbol: 'INTC', side: 'sell', quantity: HELD, ...over });

const reservations = async () =>
    (await (await conditionsGET(new Request('http://localhost/api/conditions'))).json()) as View[];
const reservation = async (id: number) => (await reservations()).find((r) => r.id === id)!;
const orderList = async () =>
    (await (await ordersGET(new Request('http://localhost/api/orders'))).json()) as ManualOrder[];
const rows = () => db.select().from(schema.manualOrders).orderBy(asc(schema.manualOrders.id));
const cron = async (handler: (req: Request) => Promise<Response>) => {
    const res = await handler(
        new Request('http://localhost/api/cron/x', {
            headers: { authorization: 'Bearer test-secret' },
        }),
    );
    expect(res.status).toBe(200);
    return res.json();
};
const rest = () => cron(restingCron);
const watch = () => cron(conditionsCron);
const live = (o: FakeOrder) =>
    o.date === meritz.today &&
    o.qty - o.fills.reduce((n, f) => n + f.qty, 0) - o.cancelQty - (o.amendedQty ?? 0) > 0;
/** 지금 메리츠 앱의 정정/취소 화면에 보이는 주문. */
const atMeritz = () =>
    meritz.orders.filter(live).map((o) => [o.side === '1' ? '매도' : '매수', o.limit, o.qty]);
/** 메리츠에 접수된 모든 주문. */
const sentToMeritz = () =>
    meritz.orders.map((o) => [o.side === '1' ? '매도' : '매수', o.limit ?? '시장가', o.qty]);
const held = async (broker = 'meritz') =>
    (await runWithBroker(broker, () => getHoldings())).find((h) => h.symbol === 'INTC')?.quantity ??
    0;

/** 메리츠에 주문이 하나 생겼다. 이 앱이 낸 것이 아니거나, 답을 받지 못한 것이다. */
const atBroker = (over: Partial<FakeOrder> = {}) => {
    const order: FakeOrder = {
        date: meritz.today,
        no: meritz.nextNo++,
        symbol: 'INTC',
        exch: 'OQ',
        side: '1',
        qty: HELD,
        fills: [],
        stat: '0',
        cancelQty: 0,
        time: meritz.time,
        ...over,
    };
    meritz.orders.push(order);
    return order;
};
/** 다음 주문의 답이 오지 않는다(5xx, 본문에 코드가 없다). 접수는 됐을 수도, 안 됐을 수도 있다. */
const loseReply = (accepted: boolean, side: 'sell' | 'buy' = 'sell') =>
    msw.use(
        http.post(
            `${BASE}/trading/v1/overseas/orders/${side}`,
            async ({ request }) => {
                const body = (await request.clone().json()) as Record<string, unknown>;
                if (accepted) {
                    const limit = Number(body.ovrs_stck_oder_prc) || undefined;
                    const qty = body.odqt as number;
                    const fills = limit ? [] : [{ qty, price: nowPrice('INTC') }];
                    atBroker({ side: side === 'sell' ? '1' : '2', qty, limit, fills });
                }
                return new HttpResponse('Bad Gateway', { status: 502 });
            },
            { once: true },
        ),
    );
/** 두 크론이 같은 분에 돈다. */
const minute = async (day: number, at: string, now: number) => {
    await clock(day, at);
    price(now);
    await Promise.all([watch(), rest()]);
};

describe('정규장 중에 걸면 바로 증권사에 있다', () => {
    it('익절: 메리츠에 그 가격의 지정가 매도가 바로 걸린다. 크론이 돌아도 하나뿐이다', async () => {
        const { status, body } = await target();
        expect(status).toBe(200);
        expect(body.order).toMatchObject({ status: 'active', state: 'placed', startsAt: null });
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        await rest();
        await watch();
        await rest();
        expect(sentToMeritz()).toHaveLength(1);
        expect(await rows()).toMatchObject([
            { status: 'pending', limitPrice: '53.5', conditionId: body.order.id, broker: 'meritz' },
        ]);
    });

    it('가상 계좌도 같다. 팔 수 있는 수량이 그만큼 묶인다', async () => {
        const { body } = await target({ broker: 'paper' });
        expect(body.order.state).toBe('placed');
        expect(await runWithBroker('paper', () => getSellableQuantity('INTC'))).toBe(0);
        expect(meritz.orders).toEqual([]);
    });

    it('지금보다 싼 값의 매수도 같다', async () => {
        expect((await dip()).body.order.state).toBe('placed');
        expect(atMeritz()).toEqual([['매수', 50, 10]]);
    });

    it('손절과 돌파 매수는 메리츠에 그런 주문이 없다. 앱이 지켜본다', async () => {
        const over = { side: 'buy', condition: 'price_gte', triggerPrice: 55, quantity: 1 };
        expect((await stop()).body.order).toMatchObject({ state: 'watching', startsAt: null });
        expect((await target(over)).body.order.state).toBe('watching');
        await rest();
        await watch();
        expect(meritz.orders).toEqual([]);
        price(49.9);
        await watch();
        expect(sentToMeritz()).toEqual([['매도', '시장가', HELD]]);
    });

    it('나눠 걸면 회차마다 하나씩 걸린다', async () => {
        await target({ quantity: 300, triggerPrice: 53 });
        await target({ quantity: 500, triggerPrice: 54 });
        expect(atMeritz()).toEqual([
            ['매도', 53, 300],
            ['매도', 54, 500],
        ]);
    });

    it('센트보다 잘게 적은 값은 호가에 맞춰 건다. 크론이 값이 다르다고 다시 걸지 않는다', async () => {
        await target({ triggerPrice: 53.5049 });
        await rest();
        await rest();
        expect(sentToMeritz()).toEqual([['매도', 53.5, HELD]]);
    });
});

describe('장이 닫혀 있으면 다음 개장에 나간다', () => {
    it('예약으로 있다가, 개장 뒤 오늘 체결을 보고 지정가로 나간다', async () => {
        await clock(22, '18:00');
        const { body } = await target();
        // 열리는 순간에는 증권사가 거절할 수 있어 1분 뒤에 낸다. 화면도 그 시각을 적는다.
        expect(body.order).toMatchObject({
            state: 'scheduled',
            startsAt: '2026-12-23T14:31:00.000Z',
        });
        await rest();
        expect(meritz.orders).toEqual([]);

        // 열린 직후에는 공급자가 아직 어제 종가를 준다.
        const yesterday = Date.parse('2026-12-22T21:00:00Z');
        await clock(23, '09:31');
        price(52.5, { at: yesterday });
        await rest();
        expect(meritz.orders).toEqual([]);
        expect(await reservation(body.order.id)).toMatchObject({
            state: 'scheduled',
            startsAt: null,
        });

        await clock(23, '09:32');
        price(52.8);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        expect((await reservation(body.order.id)).state).toBe('placed');
    });

    it('열리는 순간에는 내지 않는다. 증권사가 아직 닫힌 것으로 보고 거절하면 그날은 걸지 못한다', async () => {
        await clock(22, '18:00');
        await target();
        await clock(23, '09:30');
        price(52.8);
        await rest();
        expect(meritz.orders).toEqual([]);
    });

    it('손절은 그때부터 지켜본다', async () => {
        await clock(22, '18:00');
        expect((await stop()).body.order).toMatchObject({
            state: 'watching',
            startsAt: '2026-12-23T14:30:00.000Z',
        });
    });

    it('밤사이 그 값을 넘어 열렸으면 더 비싸게 팔린다', async () => {
        await clock(22, '18:00');
        const { body } = await target();
        await clock(23, '09:31');
        price(55.1);
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'triggered',
            firedPrice: '55.1',
        });
        expect(await held()).toBe(0);
    });

    it('장 시작 예약과 장 마감 예약은 언제 나가는지 말한다', async () => {
        await clock(22, '18:00');
        const at = { triggerPrice: undefined, validDays: undefined };
        const open = await target({ ...at, condition: 'at_open' });
        const close = await target({ ...at, condition: 'at_close' });
        expect(open.body.order).toMatchObject({
            state: 'scheduled',
            startsAt: '2026-12-23T14:31:00.000Z',
        });
        expect(close.body.order).toMatchObject({
            state: 'scheduled',
            startsAt: '2026-12-23T20:55:00.000Z',
        });
        await clock(23, '15:56');
        expect((await reservation(close.body.order.id)).startsAt).toBeNull();
    });

    it('%로 정한 것은 그날의 기준을 믿을 수 있는 개장 5분 뒤라고 말한다', async () => {
        await clock(22, '18:00');
        const { body } = await target({
            triggerPrice: undefined,
            triggerBasis: 'open',
            triggerPct: 3,
        });
        expect(body.order.startsAt).toBe('2026-12-23T14:35:00.000Z');
    });

    it('시가나 전일 종가보다 몇 %는 그날의 값으로 계산해 건다. 시가는 개장 5분 뒤부터 믿는다', async () => {
        await clock(22, '18:00');
        const pct = { triggerPrice: undefined, triggerBasis: 'open', triggerPct: 3 };
        await target({ ...pct, quantity: 400 });
        await target({ ...pct, triggerBasis: 'prev_close', triggerPct: 5, quantity: 400 });
        const day = { open: 52, dayHigh: 53, dayLow: 51, previousClose: 50 };
        await clock(23, '09:33');
        price(52.2, day);
        await rest();
        expect(meritz.orders).toEqual([]);
        await clock(23, '09:36');
        price(52.2, day);
        await rest();
        expect(atMeritz()).toEqual([
            ['매도', 53.56, 400],
            ['매도', 52.5, 400],
        ]);
        await rest();
        expect(sentToMeritz()).toHaveLength(2);
    });
});

describe('체결', () => {
    it.each(['meritz', 'paper'])(
        '%s: 다 팔리면 예약은 나간 것이고, 체결가와 주문이 남는다. 짝인 손절은 취소된다',
        async (broker) => {
            const groupId = crypto.randomUUID();
            const { body: tp } = await target({ broker, groupId });
            const { body: sl } = await stop({ broker, groupId });
            price(53.6);
            await rest();
            const [order] = await rows();
            expect(order).toMatchObject({ status: 'filled', filledPrice: '53.5' });
            expect(await reservation(tp.order.id)).toMatchObject({
                status: 'triggered',
                state: null,
                manualOrderId: order!.id,
                firedPrice: '53.5',
                note: null,
            });
            expect(await reservation(sl.order.id)).toMatchObject({
                status: 'canceled',
                note: '다른 한쪽이 먼저 체결돼 취소했습니다.',
            });
            expect(await held(broker)).toBe(0);
        },
    );

    it('짝이 아닌 손절도 내 주식을 다 팔면 취소된다. 두면 다시 산 주식을 판다', async () => {
        const { body: sl } = await stop();
        await target();
        price(53.5);
        await rest();
        expect(await reservation(sl.order.id)).toMatchObject({
            status: 'canceled',
            note: '주식을 모두 팔아 취소했습니다.',
        });
    });

    it('화면을 보고 있으면 크론을 기다리지 않는다. 주문 목록을 읽을 때 반영된다', async () => {
        const { body } = await target();
        price(53.5);
        await orderList();
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it('일부만 체결된 동안에는 몇 주가 체결됐는지 보여주고, 더 내지 않는다', async () => {
        const { body } = await target();
        meritz.orders[0]!.fills.push({ qty: 300, price: 53.5 });
        await rest();
        await watch();
        expect(await reservation(body.order.id)).toMatchObject({
            state: 'placed',
            quantity: 500,
            filledQuantity: 300,
        });
        expect(sentToMeritz()).toHaveLength(1);
    });
});

describe('당일 주문이라 장이 끝나면 사라진다', () => {
    it('메리츠: 끝난 주문을 계속 미체결로 말해도, 다음 개장에 새로 건다', async () => {
        const { body } = await target();
        await clock(22, '16:30');
        await rest();
        // 애프터장이 끝날 때까지는 살아 있는 주문이다.
        expect((await reservation(body.order.id)).state).toBe('placed');

        await clock(23, '09:31');
        price(52.9);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        expect(await rows()).toMatchObject([
            { status: 'expired' },
            { status: 'pending', conditionId: body.order.id },
        ]);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            state: 'placed',
        });
        // 날마다 끝나는 주문을 내역에 늘어놓지 않는다.
        expect((await orderList()).map((o) => o.status)).toEqual(['pending']);
    });

    it('토스처럼 마감에 취소되는 계좌: 사람이 거둔 것으로 읽지 않고 다음 날 다시 건다', async () => {
        const { body } = await target();
        const [o] = meritz.orders;
        await clock(22, '16:00');
        Object.assign(o!, { cancelQty: HELD, cancelNo: 990, cancelTime: meritz.time });
        await clock(22, '16:01');
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            state: 'scheduled',
            startsAt: '2026-12-23T14:31:00.000Z',
        });
        await clock(23, '09:31');
        price(52.9);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
    });

    it('일부 체결된 날이 끝나면 남은 만큼만 다시 건다. 짝인 손절도 그만큼 준다', async () => {
        const groupId = crypto.randomUUID();
        const { body: tp } = await target({ groupId });
        const { body: sl } = await stop({ groupId });
        meritz.orders[0]!.fills.push({ qty: 300, price: 53.5 });
        await clock(23, '09:31');
        price(52.9);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 500]]);
        expect(await reservation(tp.order.id)).toMatchObject({ quantity: 500, state: 'placed' });
        expect(await reservation(sl.order.id)).toMatchObject({ quantity: 500, status: 'active' });
        // 체결이 있던 주문은 내역에 남는다.
        expect((await orderList()).map((o) => [o.status, o.filledQuantity])).toEqual([
            ['pending', 0],
            ['partial', 300],
        ]);
    });

    it('애프터장에 체결된 것을 다음 날에야 알아도 다시 팔지 않는다', async () => {
        const { body } = await target();
        await clock(22, '18:30');
        price(53.7);
        await clock(23, '09:31');
        price(54);
        await rest();
        expect(sentToMeritz()).toHaveLength(1);
        expect(await reservation(body.order.id)).toMatchObject({ status: 'triggered' });
    });

    it('기간이 끝난 예약은 걸린 주문까지 끝난 뒤에 닫는다. 밤에 열어 봐도 다음 개장에 나갈 것처럼 보이지 않는다', async () => {
        const { body } = await target({ validDays: 1 });
        await clock(22, '16:30');
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            state: 'placed',
        });
        await clock(22, '21:00');
        await orderList();
        expect(await reservation(body.order.id)).toMatchObject({ status: 'expired', state: null });
        await clock(23, '09:31');
        price(54);
        await rest();
        await watch();
        expect(sentToMeritz()).toHaveLength(1);
    });
});

describe('기간의 끝', () => {
    it('worst: 만료를 처리하는 크론보다 먼저 돌아도, 어제까지였던 예약을 오늘 걸지 않는다', async () => {
        const { body } = await dip({ validDays: 1 });
        await clock(23, '09:31');
        price(52.5);
        await rest();
        price(49.5);
        await rest();
        expect(await held()).toBe(HELD);
        expect((await reservation(body.order.id)).status).toBe('expired');
    });

    it('오늘까지인 예약을 애프터장에 고치면 다음 장의 것이 된다. 고쳤다고 답하고 곧바로 끝내지 않는다', async () => {
        const { body } = await target({ validDays: 1 });
        await clock(22, '17:00');
        price(52.6);
        const { status, body: amended } = await amend(body.order.id, { triggerPrice: 54 });
        expect(status).toBe(200);
        expect(amended.order).toMatchObject({ state: 'scheduled', quantity: HELD });
        expect(String(amended.order.expiresAt)).toBe('2026-12-23T21:00:00.000Z');
        await minute(23, '09:31', 52.6);
        expect(atMeritz()).toEqual([['매도', 54, HELD]]);
    });
});

describe('증권사 앱에서 손댄 주문', () => {
    const inApp = (o: FakeOrder) =>
        Object.assign(o, { cancelQty: o.qty, cancelNo: 990, cancelTime: meritz.time });

    it('장중에 취소했으면 예약도 끝난다. 거둔 주문을 다시 걸지 않는다', async () => {
        const { body } = await target();
        await clock(22, '11:20');
        inApp(meritz.orders[0]!);
        await clock(22, '11:21');
        price(52.5);
        await rest();
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'canceled',
            note: '증권사에서 주문이 취소돼 이 예약도 끝냈습니다.',
        });
        price(54);
        await rest();
        await watch();
        expect(sentToMeritz()).toHaveLength(1);
    });

    it('서버가 멈춘 사이에 장중 취소했어도, 다음 날 취소한 시각을 보고 안다', async () => {
        const { body } = await target();
        await clock(22, '15:30');
        inApp(meritz.orders[0]!);
        await clock(23, '09:31');
        price(52.9);
        await rest();
        expect((await reservation(body.order.id)).status).toBe('canceled');
        expect(sentToMeritz()).toHaveLength(1);
    });

    it('worst: 앱이 취소하려다 거절된 뒤에 사람이 취소했으면 사람이 거둔 것이다. 다시 걸지 않는다', async () => {
        const { body } = await target();
        msw.use(
            http.post(
                `${BASE}/trading/v1/overseas/orders/cancel`,
                () =>
                    HttpResponse.json(
                        { rsp_cd: '3190', rsp_msg: '취소할 수 없는 시간입니다' },
                        { status: 500 },
                    ),
                { once: true },
            ),
        );
        expect((await amend(body.order.id, { triggerPrice: 55 })).status).toBe(409);
        await clock(22, '14:00');
        const [o] = meritz.orders;
        Object.assign(o!, { cancelQty: HELD, cancelNo: 990, cancelTime: meritz.time });
        await rest();
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'canceled',
            note: '증권사에서 주문이 취소돼 이 예약도 끝냈습니다.',
        });
        expect(sentToMeritz()).toHaveLength(1);
    });

    it('증권사가 마감에 거두면서 찍은 시각이 조금 이르다고 사람이 거둔 것으로 읽지 않는다', async () => {
        const { body } = await target();
        const [o] = meritz.orders;
        await clock(22, '16:01');
        Object.assign(o!, { cancelQty: HELD, cancelNo: 990, cancelTime: '2026-12-23 05:59:59' });
        await rest();
        expect((await reservation(body.order.id)).status).toBe('active');
    });

    it('일부 체결된 뒤 취소했으면 체결은 남고 나머지는 거둔 것이다', async () => {
        const { body } = await target();
        const [o] = meritz.orders;
        o!.fills.push({ qty: 300, price: 53.5 });
        Object.assign(o!, { cancelQty: 500, cancelNo: 990, cancelTime: meritz.time });
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'canceled',
            quantity: 500,
        });
        expect((await rows())[0]).toMatchObject({ status: 'partial', filledQuantity: 300 });
    });

    describe('증권사 앱에서 정정했다', () => {
        const amendAtMeritz = (limit: number, qty = HELD) => {
            const o = meritz.orders.at(-1)!;
            o.amendedQty = o.qty;
            meritz.orders.push({ ...o, no: 900, amendOf: o.no, amendedQty: 0, limit, qty });
        };

        it('예약이 새 값과 새 주문을 따라간다. 하나 더 걸지 않고, 다음 날에도 그 값으로 건다', async () => {
            const { body } = await target();
            amendAtMeritz(53);
            await rest();
            await rest();
            expect(await reservation(body.order.id)).toMatchObject({
                status: 'active',
                state: 'placed',
                triggerPrice: '53',
                quantity: HELD,
            });
            expect(atMeritz()).toEqual([['매도', 53, HELD]]);
            await clock(23, '09:31');
            price(52.6);
            await rest();
            expect(atMeritz()).toEqual([['매도', 53, HELD]]);
        });

        it('수량을 줄여 정정했으면 줄어든 수량이다', async () => {
            const { body } = await target();
            amendAtMeritz(53.5, 500);
            await rest();
            await rest();
            expect(await reservation(body.order.id)).toMatchObject({ quantity: 500 });
            expect(atMeritz()).toEqual([['매도', 53.5, 500]]);
        });

        it('worst: 정정한 주문이 주식을 다 묶고 있어도 손절이 그것을 거두고 다 판다', async () => {
            await target();
            const { body: sl } = await stop();
            amendAtMeritz(53);
            price(49.8);
            await watch();
            await clock(22, '11:01');
            price(49.8);
            await watch();
            expect(await held()).toBe(0);
            expect((await reservation(sl.order.id)).status).toBe('triggered');
        });
    });

    it('일부만 취소했으면 남은 것은 살아 있다. 예약도 그 수량으로 줄고, 도로 늘리지 않는다', async () => {
        const { body } = await target();
        Object.assign(meritz.orders[0]!, {
            cancelQty: 300,
            cancelNo: 990,
            cancelTime: meritz.time,
        });
        await rest();
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', quantity: 500 });
        expect(meritz.orders).toHaveLength(1);
        price(53.5);
        await rest();
        expect((await reservation(body.order.id)).status).toBe('triggered');
        expect(await held()).toBe(300);
    });
});

describe('증권사가 받지 않으면 그날은 앱이 지켜본다', () => {
    const refuse = (rsp_msg = '주문가격 오류', rsp_cd = '3001') =>
        msw.use(
            http.post(`${BASE}/trading/v1/overseas/orders/sell`, () =>
                HttpResponse.json({ rsp_cd, rsp_msg }, { status: 500 }),
            ),
        );

    it('까닭을 적고, 1분마다 두드리지 않고, 값이 닿으면 시장가로 판다', async () => {
        refuse();
        const { body } = await target();
        expect(body.order).toMatchObject({
            status: 'active',
            state: 'watching',
            note: '증권사가 지정가를 받지 않았습니다: 3001: 주문가격 오류',
        });
        await rest();
        await rest();
        expect(await rows()).toHaveLength(1);
        await watch();
        msw.resetHandlers();
        price(53.6);
        await watch();
        expect(sentToMeritz()).toEqual([['매도', '시장가', HELD]]);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'triggered',
            firedPrice: '53.6',
        });
    });

    it('다음 장에는 다시 걸어 본다. 걸리면 앞의 까닭을 지운다', async () => {
        refuse();
        const { body } = await target();
        msw.resetHandlers();
        await clock(23, '09:31');
        price(52.9);
        expect((await reservation(body.order.id)).state).toBe('scheduled');
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', note: null });
    });

    it('값을 고치면 바로 다시 걸어 본다', async () => {
        refuse();
        const { body } = await target({ triggerPrice: 99 });
        msw.resetHandlers();
        const fixed = await amend(body.order.id, { triggerPrice: 53.5 });
        expect(fixed.body.order).toMatchObject({ state: 'placed', note: null });
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
    });

    it('초당 호출 한도에 걸린 것이면 다음 분에 다시 건다', async () => {
        refuse('초당 거래건수를 초과하였습니다', 'EGW00200');
        const { body } = await target();
        expect(body.order.state).toBe('scheduled');
        msw.resetHandlers();
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', note: null });
    });

    it('팔 주식이 없으면 증권사에 내지 않고 까닭을 말한다. 주식이 생기면 건다', async () => {
        meritz.holdings = [];
        const { body } = await target({ quantity: 5 });
        expect(body.order).toMatchObject({
            status: 'active',
            state: 'scheduled',
            startsAt: null,
            note: '팔 수 있는 INTC 주식이 없습니다.',
        });
        await rest();
        expect(await rows()).toEqual([]);
        meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: '5', avg: '52' }];
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 5]]);
        expect((await reservation(body.order.id)).note).toBeNull();
    });

    it('가진 만큼만 걸었다가, 더 팔 수 있게 되면 늘려서 다시 건다', async () => {
        meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: '300', avg: '52' }];
        const { body } = await target();
        expect(atMeritz()).toEqual([['매도', 53.5, 300]]);
        await rest();
        await rest();
        expect(meritz.orders).toHaveLength(1);
        meritz.orders[0]!.fills.push({ qty: 100, price: 53.5 });
        meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: '700', avg: '52' }];
        await rest();
        // 취소한 분에는 다시 걸지 않는다. 풀린 주식이 늦게 돌아오면 모자라게 걸고 또 취소하는 일이 되풀이된다.
        expect(atMeritz()).toEqual([]);
        await clock(22, '11:01');
        price(52.5);
        await rest();
        // 700주 가운데 100주는 팔렸다. 남은 600주를 모두 건다.
        expect(atMeritz()).toEqual([['매도', 53.5, 600]]);
        expect(await reservation(body.order.id)).toMatchObject({ quantity: 600, state: 'placed' });
        // 정규장이 끝난 뒤에는 취소하지 않는다. 다시 걸 수 없다.
        await clock(22, '16:30');
        meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: '900', avg: '52' }];
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 600]]);
    });

    it('worst: 걸자마자 사라지는 일이 되풀이되면 스무 번에서 멈추고 지켜본다', async () => {
        const { body } = await target();
        for (let i = 0; i < 30; i++) {
            const o = meritz.orders.at(-1)!;
            if (live(o)) {
                await db
                    .update(schema.manualOrders)
                    .set({ rejectReason: 'canceled-for-order' })
                    .where(eq(schema.manualOrders.brokerOrderId, `${o.date}-${o.no}`));
                Object.assign(o, { cancelQty: o.qty, cancelNo: 5000 + i, cancelTime: meritz.time });
            }
            await rest();
        }
        expect(meritz.orders).toHaveLength(20);
        expect((await reservation(body.order.id)).state).toBe('watching');
    });
});

describe('답을 받지 못한 주문', () => {
    it('접수됐으면 목록에서 찾아 잇는다. 두 번 걸지 않는다', async () => {
        loseReply(true);
        const { body } = await target();
        expect(body.order).toMatchObject({ status: 'active', state: 'checking' });
        expect((await rows())[0]).toMatchObject({ status: 'error', brokerOrderId: null });
        await clock(22, '11:01');
        price(52.5);
        await rest();
        expect((await reservation(body.order.id)).state).toBe('placed');
        expect(sentToMeritz()).toHaveLength(1);
        price(53.6);
        await rest();
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it('접수되지 않았으면 5분 뒤에 다시 건다. 그 전에는 모르는 채로 더 내지 않는다', async () => {
        loseReply(false);
        const { body } = await target();
        await clock(22, '11:04');
        price(52.5);
        await rest();
        price(53.6);
        await watch();
        expect(meritz.orders).toEqual([]);
        expect((await reservation(body.order.id)).state).toBe('checking');
        await clock(22, '11:06');
        price(52.6);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        expect((await rows())[0]).toMatchObject({
            status: 'rejected',
            rejectReason: 'not-accepted',
        });
        expect((await reservation(body.order.id)).note).toBeNull();
    });

    it('목록을 못 읽으면 접수되지 않았다고 하지 않는다', async () => {
        loseReply(false);
        const { body } = await target();
        await clock(22, '11:10');
        price(52.6);
        msw.use(http.get(`${BASE}/trading/v1/overseas/orders/history`, () => HttpResponse.error()));
        await rest();
        expect((await reservation(body.order.id)).state).toBe('checking');
        expect(meritz.orders).toEqual([]);
    });

    it('worst: 연휴 뒤 첫 조회가 한 번 실패했다고 익절이 영영 멈추지 않는다', async () => {
        await clock(24, '10:00');
        price(52.5);
        const { body } = await target();
        await clock(28, '09:20');
        const history = `${BASE}/trading/v1/overseas/orders/history`;
        msw.use(http.get(history, () => HttpResponse.error()));
        await rest();
        expect((await reservation(body.order.id)).state).toBe('checking');
        msw.resetHandlers();
        await clock(28, '09:31');
        price(52.9);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        expect((await reservation(body.order.id)).state).toBe('placed');
    });

    it('같은 것이 둘이면 고르지 않는다. 다른 가격이나 수량의 주문은 후보가 아니다', async () => {
        loseReply(true);
        const { body } = await target();
        const [o] = meritz.orders;
        meritz.orders.push(
            { ...o!, no: 801, limit: 53.6 },
            { ...o!, no: 802, qty: 7 },
            { ...o!, no: 803 },
        );
        await clock(22, '11:10');
        await rest();
        expect((await reservation(body.order.id)).state).toBe('checking');
        meritz.orders.pop();
        await rest();
        expect((await rows())[0]).toMatchObject({ brokerOrderId: `20261222-${o!.no}` });
    });

    it('worst: 익절이 걸렸는지 모르는 채로 손절에 닿아도, 그 자리에서 찾아 거두고 다 판다', async () => {
        const groupId = crypto.randomUUID();
        loseReply(true);
        await target({ groupId });
        const { body: sl } = await stop({ groupId });
        price(49.8);
        await watch();
        expect(await held()).toBe(0);
        expect((await reservation(sl.order.id)).status).toBe('triggered');
        expect(atMeritz()).toEqual([]);
    });

    describe('접수된 뒤 번호를 적기 전에 서버가 멈췄다', () => {
        const crash = async (id: number, side: 'buy' | 'sell', quantity: number, limit: number) => {
            await runWithBroker('meritz', () =>
                insertManualOrder(db, {
                    symbol: 'INTC',
                    side,
                    quantity,
                    limitPrice: limit,
                    clientOrderId: `crash-${id}`,
                    conditionId: id,
                }),
            );
            atBroker({ side: side === 'sell' ? '1' : '2', qty: quantity, limit });
        };
        /** 두 조회가 겹치고 한쪽의 답이 늦는다. */
        const overlap = async () => {
            msw.use(
                http.get(
                    `${BASE}/trading/v1/overseas/orders/history`,
                    async () => {
                        await new Promise((r) => setTimeout(r, 100));
                    },
                    { once: true },
                ),
            );
            await Promise.all([orderList(), rest()]);
        };

        it('worst: 바로 손절에 닿아도 그 익절을 찾아 거두고 판다', async () => {
            const groupId = crypto.randomUUID();
            await clock(22, '18:00');
            const { body: tp } = await target({ groupId });
            await stop({ groupId });
            await clock(23, '09:31');
            price(52.5);
            await crash(tp.order.id, 'sell', HELD, 53.5);
            await minute(23, '09:32', 49.8);
            expect(await held()).toBe(0);
        });

        it('worst: 조회 둘이 겹쳐도 한쪽이 방금 이은 주문을 다른 쪽이 "접수되지 않았다"고 닫지 않는다. 두 번 산다', async () => {
            await clock(22, '18:00');
            const { body } = await dip();
            await clock(23, '09:31');
            price(52.5);
            await crash(body.order.id, 'buy', 10, 50);
            await clock(23, '09:37');
            price(52.5);
            await overlap();
            await minute(23, '09:38', 52.5);
            expect(atMeritz()).toEqual([['매수', 50, 10]]);
            await minute(23, '09:39', 49.5);
            expect(await held()).toBe(HELD + 10);
        });
    });

    it('어느 것인지 가를 수 없는 채로 하루가 지나면, 예약을 며칠이고 멈춰 두지 않고 다음 장에 건다', async () => {
        loseReply(true);
        const { body } = await target();
        atBroker({ limit: 53.5 });
        await clock(22, '11:10');
        await rest();
        expect((await reservation(body.order.id)).state).toBe('checking');
        await minute(23, '09:31', 52.6);
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        expect((await reservation(body.order.id)).state).toBe('placed');
    });

    it('worst: 체결 없이 끝난 어제 주문이 목록에서 사라져도, 다음 장에 새로 건다', async () => {
        const { body } = await target();
        meritz.orders = [];
        await clock(23, '08:00');
        await rest();
        await minute(23, '09:31', 52.6);
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        expect((await rows())[0]!.status).toBe('expired');
        expect((await reservation(body.order.id)).state).toBe('placed');
    });

    it('답을 받지 못해 같은 예약을 다시 걸면 하나만 걸린다. 다른 내용이면 거절한다', async () => {
        const requestId = crypto.randomUUID();
        const { body: first } = await target({ requestId });
        const { status, body: again } = await target({ requestId });
        expect(status).toBe(200);
        expect(again).toMatchObject({ duplicate: true, order: { id: first.order.id } });
        expect(sentToMeritz()).toHaveLength(1);
        expect((await stop({ requestId })).status).toBe(409);
        expect((await target({ requestId: 'x' })).status).toBe(400);
        const id = crypto.randomUUID();
        const both = await Promise.all([dip({ requestId: id }), dip({ requestId: id })]);
        expect(new Set(both.map((r) => r.body.order.id)).size).toBe(1);
        expect(sentToMeritz().filter(([side]) => side === '매수')).toHaveLength(1);
    });

    it('걸렸는지 모르는 채로 취소하면, 나중에 찾았을 때 그 주문도 취소한다', async () => {
        loseReply(true);
        const { body } = await target();
        msw.use(http.get(`${BASE}/trading/v1/overseas/orders/history`, () => HttpResponse.error()));
        const canceled = await cancel(body.order.id);
        // 증권사에 남았을 수 있는데 "취소했다"고만 하지 않는다.
        expect(canceled).toMatchObject({ status: 200, body: { pending: true } });
        expect(atMeritz()).toHaveLength(1);
        msw.resetHandlers();
        await rest();
        expect(atMeritz()).toEqual([]);
        expect((await reservation(body.order.id)).status).toBe('canceled');
    });
});

describe('걸어 둔 익절이 다른 주문을 막지 않는다', () => {
    it.each(['meritz', 'paper'])(
        '%s: 손절이 나갈 때 익절을 취소하고 다 판다. 익절도 정리된다',
        async (broker) => {
            const groupId = crypto.randomUUID();
            const { body: tp } = await target({ broker, groupId });
            const { body: sl } = await stop({ broker, groupId });
            price(49.8);
            await watch();
            expect((await reservation(sl.order.id)).status).toBe('triggered');
            expect(await reservation(tp.order.id)).toMatchObject({ status: 'canceled' });
            expect(await held(broker)).toBe(0);
            await rest();
            price(55);
            await rest();
            await watch();
            expect(await held(broker)).toBe(0);
        },
    );

    describe('익절의 취소가 제때 확정되지 않을 때', () => {
        /** 취소를 접수만 한다. 확정은 나중이다. */
        const slowCancel = () =>
            msw.use(
                http.post(`${BASE}/trading/v1/overseas/orders/cancel`, () =>
                    HttpResponse.json({
                        data: { oder_no: 991, warn_cls_code: '0', warn_msg: '' },
                        rsp_cd: '0001',
                    }),
                ),
            );
        const confirmCancels = () => {
            for (const o of meritz.orders.filter(live)) {
                Object.assign(o, { cancelQty: o.qty, cancelNo: 991, cancelTime: meritz.time });
            }
            msw.resetHandlers();
        };

        it('다른 종목의 손절은 이 종목의 익절과 무관하다. 비싼 종목의 손절 값은 싼 종목의 가격보다 늘 높다', async () => {
            meritz.holdings.push({ symbol: 'NVDA', exch: 'OQ', qty: '20', avg: '130' });
            price(135, {}, 'NVDA');
            await stop({ symbol: 'NVDA', triggerPrice: 120, quantity: 20 });
            await target();
            expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        });

        it('worst: 손절은 실패로 끝나지 않는다. 다음 분에 다시 나가고, 그사이 익절을 다시 걸지 않는다', async () => {
            const groupId = crypto.randomUUID();
            const { body: tp } = await target({ groupId });
            const { body: sl } = await stop({ groupId });
            price(49.8);
            slowCancel();
            await Promise.all([watch(), rest()]);
            expect(await reservation(sl.order.id)).toMatchObject({
                status: 'active',
                note: expect.stringContaining('다른 주문이 주식을 묶고 있습니다'),
            });
            expect(await held()).toBe(HELD);

            await clock(22, '11:01');
            price(49.5);
            confirmCancels();
            // 익절 크론이 먼저 와도 손절이 팔 주식을 다시 묶지 않는다.
            await rest();
            expect(atMeritz()).toEqual([]);
            await watch();
            expect(await held()).toBe(0);
            expect(await reservation(sl.order.id)).toMatchObject({
                status: 'triggered',
                note: null,
            });
            expect((await reservation(tp.order.id)).status).toBe('canceled');
        });

        it('가격이 손절 위로 돌아왔으면 익절을 다시 건다', async () => {
            const groupId = crypto.randomUUID();
            await target({ groupId });
            const { body: sl } = await stop({ groupId });
            price(49.8);
            slowCancel();
            await watch();
            await clock(22, '11:01');
            price(51);
            confirmCancels();
            await rest();
            await watch();
            expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
            expect((await reservation(sl.order.id)).status).toBe('active');
        });

        it('장 마감 매도가 나갈 때도 같다', async () => {
            await target();
            const at = { triggerPrice: undefined, validDays: undefined };
            const { body } = await target({ ...at, condition: 'at_close' });
            await clock(22, '15:56');
            price(52);
            slowCancel();
            await watch();
            expect((await reservation(body.order.id)).status).toBe('active');
            await clock(22, '15:57');
            price(52);
            confirmCancels();
            await rest();
            expect(atMeritz()).toEqual([]);
            await watch();
            expect(await held()).toBe(0);
        });

        it('직접 낸 매도는 잠시 뒤 다시 하라고 답한다', async () => {
            await target();
            slowCancel();
            expect(await manual()).toMatchObject({
                status: 502,
                body: { error: expect.stringContaining('잠시 뒤 다시 시도하세요') },
            });
        });
    });

    it('다섯으로 나눠 건 익절도 한 번에 치우고 손절이 다 판다', async () => {
        for (const [i, quantity] of [164, 164, 164, 163, 163].entries()) {
            await target({ quantity, triggerPrice: 53 + i });
        }
        expect(atMeritz()).toHaveLength(5);
        await stop();
        price(49.8);
        await watch();
        expect(await held()).toBe(0);
        expect(atMeritz()).toEqual([]);
        await rest();
        expect((await reservations()).filter((r) => r.status === 'active')).toEqual([]);
    });

    it('일부에만 건 손절이 나가면, 남은 주식의 익절은 줄어든 수량으로 다시 걸린다', async () => {
        const groupId = crypto.randomUUID();
        const { body: tp } = await target({ groupId });
        await stop({ groupId, quantity: 300 });
        price(49.8);
        await watch();
        expect(await held()).toBe(500);
        price(50.5);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 500]]);
        expect(await reservation(tp.order.id)).toMatchObject({ quantity: 500, state: 'placed' });
    });

    it('묶이지 않은 주식이 넉넉해도 짝의 익절부터 거둔다. 둘 다 나가면 짝으로 건 것보다 많이 팔린다', async () => {
        const groupId = crypto.randomUUID();
        await target({ groupId, quantity: 500 });
        await stop({ groupId, quantity: 300 });
        price(49.8);
        await watch();
        expect(atMeritz()).toEqual([]);
        expect(await held()).toBe(HELD - 300);
        await clock(22, '11:01');
        price(50.5);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 200]]);
    });

    it('직접 시장가로 팔면 익절을 치우고 판다. 남은 주식은 1분 안에 다시 건다', async () => {
        const { body } = await target();
        const sold = await manual({ quantity: 100 });
        expect(sold.status).toBe(200);
        expect(sold.body.order).toMatchObject({ status: 'filled', filledQuantity: 100 });
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 700]]);
        expect((await reservation(body.order.id)).status).toBe('active');
    });

    it('직접 다 팔면 익절 예약도 끝난다', async () => {
        const { body } = await target();
        expect((await manual()).status).toBe(200);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'canceled',
            note: '주식을 모두 팔아 취소했습니다.',
        });
        await rest();
        expect(atMeritz()).toEqual([]);
    });

    it('직접 건 지정가 매도는 치우지 않는다: 새 매도는 거절하고, 익절은 주식이 풀릴 때까지 기다린다', async () => {
        await manual({ limitPrice: 60 });
        const { body } = await target();
        expect(body.order).toMatchObject({ status: 'active', state: 'scheduled' });
        expect((await manual({ quantity: 1 })).status).toBe(409);
        await rest();
        expect(atMeritz()).toEqual([['매도', 60, HELD]]);
        // 값이 닿으면 지금 팔아야 한다. 전에도 그랬듯 걸어 둔 60달러를 치우고 판다.
        price(53.7);
        await rest();
        expect(await held()).toBe(0);
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it('둘이 같은 주식을 두고 다투어도 서로 취소하며 돌지 않는다. 먼저 닿는 것이 팔린다', async () => {
        await target({ triggerPrice: 53 });
        const { body: later } = await target({ triggerPrice: 55 });
        await rest();
        await rest();
        expect(sentToMeritz()).toEqual([['매도', 53, HELD]]);
        price(53.1);
        await rest();
        expect(await held()).toBe(0);
        expect((await reservation(later.order.id)).status).toBe('canceled');
    });
});

describe('짝의 수량: 한쪽이 체결된 만큼 다른 쪽이 준다', () => {
    const pair = async (quantity = HELD) => {
        const groupId = crypto.randomUUID();
        const { body: tp } = await target({ groupId, quantity });
        const { body: sl } = await stop({ groupId, quantity });
        return { groupId, tp: tp.order.id, sl: sl.order.id };
    };
    const fillTarget = (qty: number) => meritz.orders[0]!.fills.push({ qty, price: 53.5 });
    const endOfDay = async () => {
        const o = meritz.orders[0]!;
        const rest_ = o.qty - o.fills.reduce((n, f) => n + f.qty, 0);
        await clock(22, '16:00');
        Object.assign(o, { cancelQty: rest_, cancelNo: 990, cancelTime: meritz.time });
        await clock(22, '16:01');
        await rest();
    };

    it('worst: 익절이 일부 체결된 뒤 손절이 나가면 남은 만큼만 판다. 짝으로 건 수량보다 많이 팔지 않는다', async () => {
        await pair(300);
        fillTarget(200);
        // 체결을 아직 모르는 채로 손절에 닿았다.
        price(49.8);
        await watch();
        expect(await held()).toBe(HELD - 300);
        await rest();
        price(55);
        await rest();
        expect(await held()).toBe(HELD - 300);
    });

    it('체결을 알게 된 그때 손절도 준다. 익절 주문이 끝날 때 한 번 더 빼지 않는다', async () => {
        const { sl } = await pair();
        fillTarget(300);
        await rest();
        expect(await reservation(sl)).toMatchObject({ quantity: 500 });
        await amend(sl, { triggerPrice: 51, quantity: 500, remaining: 500 });
        await endOfDay();
        expect(await reservation(sl)).toMatchObject({ status: 'active', quantity: 500 });
        await clock(23, '09:31');
        price(49);
        await watch();
        expect(await held()).toBe(0);
    });

    it('worst: 체결을 아직 모르는 채로 손절을 남은 수량에 맞춰 옮겨도 그 수량을 지킨다', async () => {
        const { sl } = await pair();
        fillTarget(300);
        const { body } = await amend(sl, { triggerPrice: 51, quantity: 500, remaining: HELD });
        expect(body.order).toMatchObject({ status: 'active', quantity: 500 });
        await endOfDay();
        expect(await reservation(sl)).toMatchObject({ status: 'active', quantity: 500 });
    });

    it('worst: 일부 체결된 익절에 손절을 새로 붙여도 앞의 체결을 거기서 빼지 않는다', async () => {
        const groupId = crypto.randomUUID();
        await target({ groupId });
        fillTarget(700);
        const { body: sl } = await stop({ groupId, quantity: 100 });
        await endOfDay();
        expect(await reservation(sl.order.id)).toMatchObject({ status: 'active', quantity: 100 });
    });

    it('손절이 나가는 순간 익절이 다 체결됐으면 아무것도 팔지 않는다', async () => {
        const { sl } = await pair(300);
        fillTarget(300);
        price(49.8);
        await watch();
        expect(await held()).toBe(HELD - 300);
        expect((await reservation(sl)).status).toBe('canceled');
    });
});

describe('손절은 팔 수 있는 것이 있으면 팔고, 묶인 나머지는 풀릴 때까지 지킨다', () => {
    /** 메리츠 앱에서 직접 건 매도. 이 앱은 모른다. */
    const outsideSell = (qty: number) => atBroker({ qty, limit: 60 });

    it('worst: 증권사 앱에서 건 매도가 다 묶고 있으면 실패로 끝내지 않는다. 풀리면 판다', async () => {
        const o = outsideSell(HELD);
        const { body } = await stop();
        await minute(22, '11:01', 49.8);
        await minute(22, '11:02', 49.7);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            quantity: HELD,
            note: expect.stringContaining('다른 주문이 주식을 묶고 있습니다'),
        });
        Object.assign(o, { cancelQty: HELD, cancelNo: 991, cancelTime: meritz.time });
        await minute(22, '11:03', 49.6);
        expect(await held()).toBe(0);
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it('worst: 일부만 묶여 있으면 나머지는 바로 판다. 묶인 것은 예약에 남는다', async () => {
        const o = outsideSell(300);
        const { body } = await stop();
        await minute(22, '11:01', 49.8);
        expect(await held()).toBe(300);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            quantity: 300,
            note: '300주는 다른 주문에 묶여 있어 풀리는 대로 팝니다.',
        });
        Object.assign(o, { cancelQty: 300, cancelNo: 991, cancelTime: meritz.time });
        await minute(22, '11:02', 49.5);
        expect(await held()).toBe(0);
    });

    it('앱이 모르는 주문에 묶여 모자라게 건 익절을 되풀이해 취소하고 걸지 않는다', async () => {
        const o = outsideSell(300);
        const { body } = await target();
        const mine = () => sentToMeritz().slice(1);
        expect(mine()).toEqual([['매도', 53.5, 500]]);
        for (const at of ['11:01', '11:02', '11:03']) await minute(22, at, 52.5);
        expect(mine()).toHaveLength(1);
        Object.assign(o, { cancelQty: 300, cancelNo: 991, cancelTime: meritz.time });
        await minute(22, '11:04', 52.5);
        await minute(22, '11:05', 52.5);
        expect(mine()).toEqual([
            ['매도', 53.5, 500],
            ['매도', 53.5, HELD],
        ]);
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', quantity: HELD });
    });

    it('worst: 취소하기 직전에 일부 체결됐으면 거둔 만큼만 취소했다고 답한다', async () => {
        const { body } = await target();
        meritz.orders[0]!.fills.push({ qty: 300, price: 53.5 });
        const res = await cancel(body.order.id);
        expect(res.body).toMatchObject({
            order: { status: 'canceled', quantity: HELD - 300 },
            pending: false,
        });
    });

    it('worst: 보유가 잠깐 비어 와도 걸어 둔 익절을 거두지 않는다. 묶인 것보다 적다는 답은 잘못 읽은 것이다', async () => {
        const { body } = await target();
        const { holdings } = meritz;
        meritz.holdings = [];
        await minute(22, '11:01', 52.5);
        meritz.holdings = holdings;
        await minute(22, '11:02', 52.5);
        expect(sentToMeritz()).toHaveLength(1);
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', quantity: HELD });
    });

    it.each([
        ['15:57', '15:58', HELD],
        // 취소하고 다시 걸 시간이 없다. 애프터장까지 걸려 있을 익절이 없어진다.
        ['15:58', '15:59', 500],
    ])('worst: 마감 직전(%s)에는 늘리려고 취소하지 않는다', async (freedAt, next, left) => {
        const o = outsideSell(300);
        await target();
        Object.assign(o, { cancelQty: 300, cancelNo: 991, cancelTime: meritz.time });
        await minute(22, freedAt, 52.5);
        await minute(22, next, 52.5);
        expect(atMeritz()).toEqual([['매도', 53.5, left]]);
    });

    it('worst: 손절이 접수된 적이 없으면 되살려 다시 판다. 나간 것으로 적어 두면 주식이 지켜지지 않는다', async () => {
        const { body } = await stop();
        loseReply(false);
        await minute(22, '11:01', 49.8);
        expect((await reservation(body.order.id)).status).toBe('triggered');
        await minute(22, '11:07', 49.5);
        await minute(22, '11:08', 49.4);
        expect(await held()).toBe(0);
        expect((await rows()).map((r) => [r.status, r.rejectReason])).toEqual([
            ['rejected', 'not-accepted'],
            ['filled', null],
        ]);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'triggered',
            manualOrderId: (await rows())[1]!.id,
        });
    });

    it('worst: 일부만 내고 나머지를 지키는 중에, 낸 것이 접수되지 않았으면 그 수량도 도로 지킨다', async () => {
        const o = outsideSell(300);
        const { body } = await stop();
        loseReply(false);
        await minute(22, '11:01', 49.8);
        expect(await reservation(body.order.id)).toMatchObject({ status: 'active', quantity: 300 });
        await minute(22, '11:07', 51);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            quantity: HELD,
        });
        Object.assign(o, { cancelQty: 300, cancelNo: 991, cancelTime: meritz.time });
        await minute(22, '11:08', 49.5);
        expect(await held()).toBe(0);
    });

    it('접수된 적이 없는 매수는 되살리지 않는다. 목록에서 못 찾았을 뿐이면 두 번 산다', async () => {
        const { body } = await target({ side: 'buy', quantity: 10, triggerPrice: 53 });
        loseReply(false, 'buy');
        await minute(22, '11:01', 53.1);
        await minute(22, '11:07', 53.2);
        await minute(22, '11:08', 53.3);
        expect((await reservation(body.order.id)).status).toBe('triggered');
        expect(meritz.orders).toEqual([]);
    });

    it('잔고가 잠깐 비어 와도 손절을 끝내지 않는다. 다음 분에도 없으면 끝낸다', async () => {
        const { body } = await stop();
        const had = meritz.holdings;
        meritz.holdings = [];
        await minute(22, '11:01', 49.8);
        expect((await reservation(body.order.id)).status).toBe('active');
        meritz.holdings = had;
        await minute(22, '11:02', 49.7);
        expect(await held()).toBe(0);
        expect((await reservation(body.order.id)).status).toBe('triggered');

        const { body: next } = await stop();
        await minute(22, '11:03', 49.6);
        await minute(22, '11:04', 49.6);
        expect(await reservation(next.order.id)).toMatchObject({
            status: 'failed',
            note: expect.stringContaining('팔 수 있는 INTC 주식이 없습니다'),
        });
    });

    it('잔고가 잠깐 비어 왔을 때 싸게 사는 예약을 걸어도 걸어 둔 손절과 익절을 지우지 않는다', async () => {
        await clock(22, '18:00');
        await stop();
        await target({ quantity: 100 });
        await dip({ triggerPrice: 45 });
        await clock(23, '09:31');
        price(52.5);
        const real = meritz.holdings;
        let asked = 0;
        msw.use(
            http.get(`${BASE}/accounts/v1/me/overseas/holdings`, () => {
                asked++;
                return asked <= 2 ? HttpResponse.json({ data: [], rsp_cd: '5762' }) : undefined;
            }),
        );
        await rest();
        expect(meritz.holdings).toBe(real);
        const alive = (await reservations()).filter((r) => r.status === 'active');
        expect(alive).toHaveLength(3);
    });
});

describe('걸어 둔 매수 예약이 현금을 묶고 있다', () => {
    // 가상 계좌의 현금 58,000달러 가운데 45,000달러를 묶는다.
    const far = () => dip({ broker: 'paper', triggerPrice: 45, quantity: 1000 });
    const boughtNvda = async () =>
        (await runWithBroker('paper', () => getHoldings())).find((h) => h.symbol === 'NVDA')
            ?.quantity;

    it('worst: 값에 먼저 닿은 예약이 산다. 멀리 있는 것은 거뒀다가 남은 현금으로 다시 걸어 본다', async () => {
        price(185, {}, 'NVDA');
        await far();
        const nvda = { broker: 'paper', symbol: 'NVDA', quantity: 100 };
        const { body: near } = await dip({ ...nvda, triggerPrice: 180 });
        // 현금이 모자라 증권사가 받지 않았다. 그날은 앱이 지켜본다.
        expect(near.order.state).toBe('watching');
        price(179, {}, 'NVDA');
        await watch();
        expect(await boughtNvda()).toBe(100);
        expect((await reservation(near.order.id)).status).toBe('triggered');
    });

    it('직접 사는 것이 예약보다 먼저다', async () => {
        await far();
        const { body } = await manual({ broker: 'paper', side: 'buy', quantity: 300 });
        expect(body.order.status).toBe('filled');
    });

    it('예약을 거둬도 모자라면 거절을 그대로 보여준다. 직접 건 매수는 거두지 않는다', async () => {
        await manual({ broker: 'paper', side: 'buy', quantity: 1000, limitPrice: 45 });
        const { body } = await manual({ broker: 'paper', side: 'buy', quantity: 300 });
        expect(body.order.status).toBe('rejected');
        expect((await orderList()).filter((o) => o.status === 'pending')).toHaveLength(1);
    });
});

describe('아직 없는 주식에 미리 건 손절', () => {
    it('worst: 싸게 사는 예약을 아침마다 다시 걸면서 그 손절을 지우지 않는다. 산 뒤에 지켜야 한다', async () => {
        meritz.holdings = [];
        await dip();
        const { body: sl } = await stop({ quantity: 10, triggerPrice: 45 });
        await minute(23, '09:31', 52);
        await minute(23, '13:00', 49.9);
        expect(await held()).toBe(10);
        expect((await reservation(sl.order.id)).status).toBe('active');
        await minute(23, '14:00', 44);
        expect(await held()).toBe(0);
    });
});

describe('봇의 주식을 묶지 않는다', () => {
    const botHolds = (quantity: number) =>
        db.insert(schema.positions).values({
            broker: 'meritz',
            symbol: 'INTC',
            side: 'long',
            quantity,
            avgPrice: '51',
            openedAt: new Date('2026-12-18T20:45:00Z'),
        });
    const setMode = (value: string) =>
        db
            .insert(schema.config)
            .values({ key: 'trading_mode', value })
            .onConflictDoUpdate({ target: schema.config.key, set: { value } });
    beforeEach(async () => {
        await setMode('auto');
        await botHolds(300);
    });
    afterEach(() => setMode('dry_run'));

    it('worst: 증권사 앱에서 내 주식을 팔아 봇의 것까지 묶이면, 익절을 내 몫으로 줄여 다시 건다', async () => {
        await target({ quantity: 500 });
        expect(atMeritz()).toEqual([['매도', 53.5, 500]]);
        // 메리츠 앱에는 300주가 팔 수 있는 것으로 보인다. 거기서 팔았다. 앱은 내 것을 판 것으로 본다.
        meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: '500', avg: '51' }];
        await rest();
        await clock(22, '11:01');
        price(52.5);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 200]]);
        price(53.5);
        await rest();
        expect(await held()).toBe(300);
    });

    it('아직 체결되지 않은 봇의 매수가 몫을 잡고 있어도, 익절을 되풀이해 취소하고 걸지 않는다', async () => {
        await db.insert(schema.orderTracking).values({
            idempotencyKey: 'bot-1',
            broker: 'meritz',
            symbol: 'INTC',
            side: 'buy',
            quantity: 40,
            status: 'needs_review',
            tossOrderId: '20261222-500',
            submittedAt: new Date(),
        });
        atBroker({ no: 500, side: '2', qty: 40 });
        await target({ quantity: 500 });
        for (const at of ['11:01', '11:02', '11:03']) await minute(22, at, 52.5);
        expect(sentToMeritz().filter(([side]) => side === '매도')).toEqual([['매도', 53.5, 460]]);
    });

    it('worst: 봇이 팔아야 할 때 묶여 있으면 그 주문을 거두고 팔 수 있다고 답한다', async () => {
        await target({ quantity: 500 });
        meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: '500', avg: '51' }];
        const can = await runWithBroker('meritz', () => botSellable(db, 'INTC', 300));
        expect(can.quantity).toBeGreaterThanOrEqual(300);
        expect(atMeritz()).toEqual([]);
    });
});

describe('취소와 수정', () => {
    it.each(['meritz', 'paper'])(
        '%s: 취소하면 증권사의 주문도 취소된다. 다시 걸리지 않는다',
        async (broker) => {
            const { body } = await target({ broker });
            expect(await cancel(body.order.id)).toMatchObject({
                status: 200,
                body: { pending: false, order: { status: 'canceled', note: null } },
            });
            expect(await runWithBroker(broker, () => getSellableQuantity('INTC'))).toBe(HELD);
            price(54);
            await rest();
            await watch();
            expect(await held(broker)).toBe(HELD);
            expect((await cancel(body.order.id)).status).toBe(409);
        },
    );

    it('늦어서 이미 체결됐으면 취소했다고 하지 않는다', async () => {
        const { body } = await target();
        price(53.6);
        const late = await cancel(body.order.id);
        expect(late).toMatchObject({
            status: 409,
            body: { error: '이미 주문이 나갔거나 끝난 예약입니다.' },
        });
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it('worst: 증권사가 취소를 받지 않으면 예약도 그대로다. 취소됐다고 적으면 살아 있는 주문이 화면에서 사라진다', async () => {
        const { body } = await target();
        msw.use(
            http.post(`${BASE}/trading/v1/overseas/orders/cancel`, () =>
                HttpResponse.json({ rsp_cd: '9999', rsp_msg: '처리 불가' }, { status: 500 }),
            ),
        );
        expect(await cancel(body.order.id)).toMatchObject({
            status: 502,
            body: { error: '증권사에 걸린 주문을 취소하지 못했습니다: 처리 불가' },
        });
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            state: 'placed',
        });
    });

    it('취소가 접수만 되고 확정되지 않았으면 그렇다고 답하고, 크론이 다시 걸지 않는다', async () => {
        const { body } = await target();
        msw.use(
            http.post(`${BASE}/trading/v1/overseas/orders/cancel`, () =>
                HttpResponse.json({
                    data: { oder_no: 991, warn_cls_code: '0', warn_msg: '' },
                    rsp_cd: '0001',
                }),
            ),
        );
        expect(await cancel(body.order.id)).toMatchObject({
            status: 200,
            body: { pending: true },
        });
        msw.resetHandlers();
        await rest();
        expect(atMeritz()).toEqual([]);
        expect(sentToMeritz()).toHaveLength(1);
    });

    it('값과 수량을 고치면 앞 주문을 취소하고 새로 건다', async () => {
        const { body } = await target();
        const { status, body: fixed } = await amend(body.order.id, {
            triggerPrice: 54.2,
            quantity: 400,
        });
        expect(status).toBe(200);
        expect(fixed.order).toMatchObject({ quantity: 400, triggerPrice: '54.2', state: 'placed' });
        expect(atMeritz()).toEqual([['매도', 54.2, 400]]);
        // 앱이 취소한 것이라 사람이 거둔 것으로 읽지 않는다.
        await rest();
        expect((await reservation(body.order.id)).status).toBe('active');
        expect(await orderList()).toHaveLength(1);
    });

    it('고치는 사이 체결된 만큼은 뺀다: 800주를 400주로 바꾸는 동안 300주가 팔렸으면 100주', async () => {
        const { body } = await target();
        meritz.orders[0]!.fills.push({ qty: 300, price: 53.5 });
        const { body: fixed } = await amend(body.order.id, { quantity: 400, remaining: HELD });
        expect(fixed.order).toMatchObject({ quantity: 100, state: 'placed' });
        expect(atMeritz()).toEqual([['매도', 53.5, 100]]);
    });

    it('화면이 이미 300주 체결을 보고 남은 500주를 400주로 바꾼 것이면 400주다', async () => {
        const { body } = await target();
        meritz.orders[0]!.fills.push({ qty: 300, price: 53.5 });
        await rest();
        const { body: fixed } = await amend(body.order.id, { quantity: 400, remaining: 500 });
        expect(fixed.order.quantity).toBe(400);
        expect(atMeritz()).toEqual([['매도', 53.5, 400]]);
    });

    it('건 뒤에 일부를 팔았으면 메리츠에 걸린 수량을 보여주고, 고칠 때도 그 수량에서 센다', async () => {
        const { body } = await target();
        await manual({ quantity: 100 });
        await rest();
        // 예약은 800주지만 걸려 있는 것은 700주다. 메리츠 앱과 같은 수를 보인다.
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', quantity: 700 });
        meritz.orders.at(-1)!.fills.push({ qty: 200, price: 53.5 });
        const { body: fixed } = await amend(body.order.id, { quantity: 500, remaining: 700 });
        expect(fixed.order).toMatchObject({ quantity: 300, state: 'placed' });
        expect(atMeritz()).toEqual([['매도', 53.5, 300]]);
    });

    it('화면이 아직 걸리기 전을 보여주는 사이 적게 걸렸어도, 체결된 것이 없으면 고친 수량 그대로다', async () => {
        const { body } = await target();
        await manual({ quantity: 100 });
        const shown = (await reservation(body.order.id)).quantity;
        expect(shown).toBe(HELD);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 700]]);
        const { body: fixed } = await amend(body.order.id, { quantity: 500, remaining: shown });
        expect(fixed.order).toMatchObject({ quantity: 500, state: 'placed' });
        expect(atMeritz()).toEqual([['매도', 53.5, 500]]);
    });

    it('바꾸려던 수량이 그사이 다 팔렸으면 나머지를 거두고 끝낸다', async () => {
        const { body } = await target();
        meritz.orders[0]!.fills.push({ qty: 500, price: 53.5 });
        const { body: fixed } = await amend(body.order.id, { quantity: 400, remaining: HELD });
        expect(fixed.order.status).toBe('canceled');
        expect(atMeritz()).toEqual([]);
    });

    it('고치려는 순간 다 체결됐으면 409', async () => {
        const { body } = await target();
        price(53.6);
        ctx.quotes.INTC = { price: 52.9, at: Date.now() };
        expect((await amend(body.order.id, { triggerPrice: 54 })).status).toBe(409);
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it('worst: 앞 주문의 취소가 확정되지 않으면 고치지 않는다. 둘 다 체결될 수 있다', async () => {
        const { body } = await target();
        msw.use(
            http.post(`${BASE}/trading/v1/overseas/orders/cancel`, () =>
                HttpResponse.json({
                    data: { oder_no: 991, warn_cls_code: '0', warn_msg: '' },
                    rsp_cd: '0001',
                }),
            ),
        );
        const { status, body: refused } = await amend(body.order.id, { triggerPrice: 54 });
        expect(status).toBe(409);
        expect(refused.error).toContain('취소가 아직 확정되지 않아');
        expect(await reservation(body.order.id)).toMatchObject({ triggerPrice: '53.5' });
        // 뒤늦게 취소가 확정되면 앱이 시킨 것임을 알고 원래 값으로 다시 건다.
        Object.assign(meritz.orders[0]!, {
            cancelQty: HELD,
            cancelNo: 991,
            cancelTime: meritz.time,
        });
        msw.resetHandlers();
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        expect((await reservation(body.order.id)).status).toBe('active');
    });

    it('어제 주문이 장부에 살아 있는 채로 남은 아침에도 고치고 취소할 수 있다', async () => {
        const { body: a } = await target({ quantity: 400 });
        const { body: b } = await target({ quantity: 400, triggerPrice: 54 });
        await clock(23, '08:00');
        const fixed = await amend(a.order.id, { quantity: 300 });
        expect(fixed.status).toBe(200);
        expect(fixed.body.order).toMatchObject({ quantity: 300, state: 'scheduled' });
        expect((await cancel(b.order.id)).body).toMatchObject({ pending: false });
        await clock(23, '09:31');
        price(52.9);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 300]]);
    });

    it('예약이 건 주문만 따로 취소하거나 정정할 수 없다. 예약이 옛 조건으로 다시 건다', async () => {
        await target();
        const [order] = await rows();
        for (const change of [{ action: 'cancel' }, { action: 'amend', limitPrice: 54 }]) {
            const res = await post(ordersPOST, { id: order!.id, ...change });
            expect(res).toMatchObject({
                status: 409,
                body: { error: '예약이 건 주문입니다. 그 예약을 수정하거나 취소하세요.' },
            });
        }
        expect(atMeritz()).toHaveLength(1);
    });

    it('수정한 수량의 모양이 이상하면 400', async () => {
        const { body } = await target();
        expect((await amend(body.order.id, { quantity: 5, remaining: 0 })).status).toBe(400);
        expect(atMeritz()).toHaveLength(1);
    });
});

describe('같은 예약을 두 번 걸지 않는다', () => {
    it('worst: 크론과 화면이 동시에 와도 주문은 하나다', async () => {
        await clock(22, '18:00');
        await dip();
        await clock(23, '09:31');
        price(52.5);
        await Promise.all([rest(), rest(), watch(), rest()]);
        expect(sentToMeritz()).toEqual([['매수', 50, 10]]);
        // 늦은 쪽은 조용히 물러난다. 걸려 있는데 못 걸었다는 까닭이 남으면 안 된다.
        expect(await reservations()).toMatchObject([{ state: 'placed', note: null }]);
    });

    it('worst: 고치기 전의 값을 읽은 크론이 늦게 와도 그 값으로 걸지 않는다', async () => {
        await clock(22, '18:00');
        const { body } = await target();
        const stale = await getConditionalOrder(db, body.order.id);
        expect((await amend(body.order.id, { triggerPrice: 55 })).status).toBe(200);
        await clock(23, '09:31');
        price(52.5);
        await restNow(db, stale!, ctx.quotes.INTC as LivePriceDetail, new Date());
        expect(meritz.orders).toEqual([]);
        await rest();
        expect(atMeritz()).toEqual([['매도', 55, HELD]]);
    });

    it('worst: 주문을 적고 보내기 전에 서버가 멈췄으면, 5분 동안은 더 내지 않고 그 뒤에 다시 건다', async () => {
        await clock(22, '18:00');
        const { body } = await dip();
        await clock(23, '09:31');
        price(52.5);
        const order = {
            symbol: 'INTC',
            side: 'buy',
            quantity: 10,
            limitPrice: 50,
            clientOrderId: 'crashed',
            conditionId: body.order.id,
        } as const;
        await runWithBroker('meritz', () => insertManualOrder(db, order));
        await rest();
        expect(meritz.orders).toEqual([]);
        await clock(23, '09:37');
        price(52.5);
        await rest();
        await rest();
        expect(sentToMeritz()).toEqual([['매수', 50, 10]]);
    });

    it('DB도 막는다: 끝나지 않은 주문이 있는 예약에 하나 더 적을 수 없다', async () => {
        const { body } = await target();
        const again = runWithBroker('meritz', () =>
            insertManualOrder(db, {
                symbol: 'INTC',
                side: 'sell',
                quantity: 1,
                limitPrice: 53,
                clientOrderId: 'again',
                conditionId: body.order.id,
            }),
        );
        await expect(again).rejects.toMatchObject({ cause: { constraint: OPEN_ORDER } });
        // PGlite의 소켓은 쿼리가 실패하면 연결을 끊는다. 끊긴 연결을 여기서 버린다.
        await db.execute(sql`select 1`).catch(() => {});
    });

    it('시장가로 나가는 예약과 걸어 두는 예약을 두 크론이 함께 보아도 한 번씩만 나간다', async () => {
        await target({ quantity: 400 });
        await stop({ quantity: 400 });
        price(49.9);
        await Promise.all([watch(), rest(), watch(), rest()]);
        expect(await held()).toBe(HELD - 400);
    });
});

describe('주식 분할', () => {
    it('worst: 1:10 병합 아침에 옛 값의 익절을 걸지 않는다. 새 기준으로 바꾼 뒤 건다', async () => {
        const { body } = await target();
        await clock(22, '15:58');
        price(52.5);
        // 증권사에 걸려 있기만 한 종목도 값을 적어 둔다. 그래야 내일 아침에 알아본다.
        await watch();
        ctx.splits = [{ date: '2026-12-23', numerator: 1, denominator: 10 }];
        meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: '80', avg: '512' }];
        await clock(23, '09:31');
        // 첫 체결 전: 가격만 새 기준이다. 분할인지 아직 알 수 없다.
        ctx.quotes.INTC = { price: 526, at: Date.parse('2026-12-22T21:00:00Z') };
        await Promise.all([rest(), watch()]);
        expect(atMeritz()).toEqual([]);
        await clock(23, '09:32');
        price(526, { previousClose: 525 });
        await Promise.all([rest(), watch()]);
        expect(atMeritz()).toEqual([['매도', 535, 80]]);
        expect(await reservation(body.order.id)).toMatchObject({ quantity: 80, state: 'placed' });
    });

    it('분할을 확인하지 못하면 걸지 않는다. 손절은 멈추지 않는다', async () => {
        await clock(22, '18:00');
        await target();
        await stop();
        await clock(23, '09:31');
        price(49);
        ctx.marksDown = true;
        const req = new Request('http://localhost/x', {
            headers: { authorization: 'Bearer test-secret' },
        });
        await expect(restingCron(req)).rejects.toThrow('db down');
        expect(meritz.orders).toEqual([]);
        await watch();
        expect(sentToMeritz()).toEqual([['매도', '시장가', HELD]]);
    });
});

describe('크론', () => {
    it('인증이 없으면 401', async () => {
        expect((await restingCron(new Request('http://localhost/x'))).status).toBe(401);
    });

    it('걸 것이 없으면 시세를 묻지 않는다. 장이 닫혀 있으면 걸지 않고 결과만 확인한다', async () => {
        expect(await rest()).toEqual({ due: 0 });
        const { body } = await target();
        await clock(22, '17:00');
        price(53.6);
        expect(await rest()).toEqual({ skipped: true, reason: 'market_closed' });
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it('직접 낸 지정가의 체결도 본다: 화면을 닫아 두어도 다 팔렸으면 남은 손절이 취소된다', async () => {
        const { body } = await stop();
        await manual({ limitPrice: 53.5 });
        price(53.7);
        await rest();
        expect((await reservation(body.order.id)).status).toBe('canceled');
    });

    it('worst: 한 증권사가 멈춰도 다른 계좌의 예약은 걸린다', async () => {
        await clock(22, '18:00');
        await target();
        const { body } = await target({ broker: 'paper' });
        await clock(23, '09:31');
        price(52.9);
        msw.use(http.get(`${BASE}/accounts/v1/me/overseas/holdings`, () => HttpResponse.error()));
        await rest();
        expect((await reservation(body.order.id)).state).toBe('placed');
        expect(callsTo('/trading/v1/overseas/orders/sell')).toEqual([]);
    });
});
