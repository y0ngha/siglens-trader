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
import { insertManualOrder, updateManualOrder, type ManualOrder } from '../../lib/db/manual-orders';
import type { LivePriceDetail } from '../../lib/data/live-price';
import { runWithBroker } from '../../lib/broker-context';
import { etDateOf, openSession, tradingDayEnd } from '../../lib/market-session';
import { getHoldings, getSellableQuantity } from '../../lib/trading/account';
import { executeBuyOrder, modifyOrder } from '../../lib/trading/orders';
import { resetPaperAccount } from '../../lib/trading/paper';
import {
    BASE,
    callsTo,
    handlers,
    remainingOf,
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
        /** 분할 목록을 앞으로 이만큼 읽지 못한다. */
        splitsFail: 0,
        /** 정규장 밖에서 지금 거래되는 가격. 없으면 그 장의 체결이 아직 없다. */
        outside: null as number | null,
        /** 적어 둔 가격을 읽지 못한다: 분할인지 가릴 수 없다. */
        marksDown: false,
        /** 예약을 끝내는 데 이만큼 걸린다. */
        endDelayMs: 0,
    },
}));
vi.mock('../../lib/db/conditional-orders', async (importOriginal) => {
    const real = await importOriginal<typeof import('../../lib/db/conditional-orders')>();
    return {
        ...real,
        endConditionalOrder: async (...args: Parameters<typeof real.endConditionalOrder>) => {
            if (ctx.endDelayMs) await new Promise((ok) => setTimeout(ok, ctx.endDelayMs));
            return real.endConditionalOrder(...args);
        },
    };
});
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
    extendedPrice: async () => ctx.outside && { price: ctx.outside, volume: null, at: Date.now() },
    tradedPrice: async (_symbol: string, regular: number) => ctx.outside ?? regular,
}));
vi.mock('../../lib/data/live-price', () => ({
    fetchLivePrice: async (symbol: string) => ctx.quotes[symbol]?.price ?? null,
    fetchLivePriceDetail: async (symbol: string) => ({
        source: 'fmp_quote',
        price: null,
        ...ctx.quotes[symbol],
    }),
}));
vi.mock('../../lib/data/fmp-splits', () => ({
    fetchStockSplits: async () => {
        if (ctx.splitsFail-- > 0) throw new Error('FMP splits 429');
        return ctx.splits;
    },
}));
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
import { forgetOpenOrders } from '../_lib/open-orders';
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
    // 메리츠의 주문일자는 미국 거래일이다. 전날 저녁의 데이장은 다음 날의 것이다.
    meritz.today = etDateOf(new Date(tradingDayEnd(at))).replaceAll('-', '');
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

/**
 * 장이 모두 닫혀 있다: 조기 마감한 24일의 애프터장(17:00)도 끝났다. 다음에 열리는 것은 28일의 데이장(27일 20:00)이고, 그날의 정규장은
 * 28일 09:30이다.
 */
async function asleep(): Promise<void> {
    await clock(24, '17:30');
    price(52.5, { at: Date.parse('2026-12-24T18:00:00Z') });
}

const HELD = 800;
const OPEN_ORDER = 'uq_manual_orders_open_condition';
const nowPrice = (symbol: string) => ctx.quotes[symbol]?.price ?? 0;

beforeEach(async () => {
    process.env.BROKER = 'meritz,paper';
    resetPaperAccount();
    resetState();
    // 시험의 시계는 뒤로 간다. 앞 시험의 답을 방금 받은 것으로 돌려쓰면 안 된다.
    for (const broker of ['meritz', 'paper']) forgetOpenOrders(broker);
    ctx.splits = [];
    ctx.splitsFail = 0;
    ctx.outside = null;
    ctx.quotes = {};
    ctx.marksDown = false;
    ctx.endDelayMs = 0;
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
    atMarket: boolean;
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
const live = (o: FakeOrder) => o.date === meritz.today && remainingOf(o) > 0;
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

describe('장이 닫혀 있으면 다음에 열리는 장에 나간다', () => {
    it('데이장이 열리고 1분 뒤에 지정가로 나간다. 메리츠의 데이장 주문은 조건 코드가 다르다', async () => {
        await asleep();
        const { body } = await target();
        // 열리는 순간에는 증권사가 거절할 수 있어 1분 뒤에 낸다. 화면도 그 시각을 적는다. 27일 20:01(ET)이다.
        expect(body.order).toMatchObject({
            state: 'scheduled',
            startsAt: '2026-12-28T01:01:00.000Z',
        });
        expect(await rest()).toMatchObject({ brokers: { meritz: { skipped: true } } });
        await clock(27, '20:00');
        await rest();
        expect(meritz.orders).toEqual([]);
        await clock(27, '20:01');
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        expect(meritz.orders[0]).toMatchObject({ cond: '8', date: '20261228' });
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', note: null });
        // 정규장까지 같은 주문이 걸려 있다. 프리장과 정규장이 열려도 다시 내지 않는다.
        for (const [day, at] of [
            [28, '04:01'],
            [28, '09:31'],
            [28, '15:59'],
        ] as const) {
            await minute(day, at, 52.8);
        }
        expect(sentToMeritz()).toHaveLength(1);
    });

    it('데이장에 이미 그 값이면 그 자리에서 체결된다. 정규장을 기다리지 않는다', async () => {
        await asleep();
        const { body } = await dip({ triggerPrice: 52.6 });
        await clock(27, '20:01');
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'triggered',
            firedPrice: '52.5',
        });
        expect(await held()).toBe(HELD + 10);
    });

    it('데이장을 놓쳤으면(서버가 꺼져 있었다) 정규장에서 오늘 체결을 보고 낸다', async () => {
        await asleep();
        const { body } = await target();
        // 열린 직후에는 공급자가 아직 어제 종가를 준다.
        const yesterday = Date.parse('2026-12-24T18:00:00Z');
        await clock(28, '09:31');
        price(52.5, { at: yesterday });
        await rest();
        expect(meritz.orders).toEqual([]);
        expect(await reservation(body.order.id)).toMatchObject({
            state: 'scheduled',
            startsAt: null,
        });

        await clock(28, '09:32');
        price(52.8);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        expect((await reservation(body.order.id)).state).toBe('placed');
    });

    it('열리는 순간에는 내지 않는다. 증권사가 아직 닫힌 것으로 보고 거절하면 그날은 걸지 못한다', async () => {
        await asleep();
        await target();
        await clock(28, '09:30');
        price(52.8);
        await rest();
        expect(meritz.orders).toEqual([]);
    });

    it('손절은 그때부터 지켜본다', async () => {
        await asleep();
        expect((await stop()).body.order).toMatchObject({
            state: 'watching',
            startsAt: '2026-12-28T14:30:00.000Z',
        });
    });

    it('밤사이 그 값을 넘어 열렸으면 더 비싸게 팔린다', async () => {
        await asleep();
        const { body } = await target();
        await clock(28, '09:31');
        price(55.1);
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'triggered',
            firedPrice: '55.1',
        });
        expect(await held()).toBe(0);
    });

    it('worst: 닫힌 장에 지금 가격보다 싸게 적은 지정가 매도도 지정가로 나간다. 손절처럼 시장가로 팔지 않는다', async () => {
        await asleep();
        price(52.8);
        // 화면이 "다음 개장에 지정가로 팝니다"라고 말하고 보내는 것이다.
        const { body } = await target({ triggerPrice: 52.5, validDays: 1 });
        expect(body.order).toMatchObject({ state: 'scheduled', status: 'active' });
        await clock(28, '09:31');
        // 밤사이 더 내려 열렸다. 적은 값 아래로는 팔리지 않고 걸려 있다.
        price(51);
        await watch();
        await rest();
        expect(atMeritz()).toEqual([['매도', 52.5, HELD]]);
        // 오늘까지다.
        expect((await reservation(body.order.id)).expiresAt).toBe('2026-12-28T21:00:00.000Z');
    });

    it('장 시작 예약과 장 마감 예약은 언제 나가는지 말한다', async () => {
        await asleep();
        const at = { triggerPrice: undefined, validDays: undefined };
        const open = await target({ ...at, condition: 'at_open' });
        const close = await target({ ...at, condition: 'at_close' });
        expect(open.body.order).toMatchObject({
            state: 'scheduled',
            startsAt: '2026-12-28T14:31:00.000Z',
        });
        expect(close.body.order).toMatchObject({
            state: 'scheduled',
            startsAt: '2026-12-28T20:55:00.000Z',
        });
        await clock(28, '15:56');
        expect((await reservation(close.body.order.id)).startsAt).toBeNull();
    });

    it('%로 정한 것은 그날의 기준을 믿을 수 있는 개장 5분 뒤라고 말한다', async () => {
        await asleep();
        const { body } = await target({
            triggerPrice: undefined,
            triggerBasis: 'open',
            triggerPct: 3,
        });
        expect(body.order.startsAt).toBe('2026-12-28T14:35:00.000Z');
    });

    it('시가나 전일 종가보다 몇 %는 그날의 값으로 계산해 건다. 시가는 개장 5분 뒤부터 믿는다', async () => {
        await asleep();
        const pct = { triggerPrice: undefined, triggerBasis: 'open', triggerPct: 3 };
        await target({ ...pct, quantity: 400 });
        await target({ ...pct, triggerBasis: 'prev_close', triggerPct: 5, quantity: 400 });
        const day = { open: 52, dayHigh: 53, dayLow: 51, previousClose: 50 };
        await clock(28, '09:33');
        price(52.2, day);
        await rest();
        expect(meritz.orders).toEqual([]);
        await clock(28, '09:36');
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

describe('정규장 밖에서도 지정가는 걸려 있다', () => {
    const refuse = () => {
        meritz.onOrder = (o: FakeOrder) =>
            Object.assign(o, { stat: '1', reason: '주문 불가 시간' });
    };
    const accept = () => {
        meritz.onOrder = () => {};
    };

    it.each([
        ['데이장', 22, '21:00', '8'],
        ['프리장', 23, '08:00', '0'],
        ['애프터장', 22, '17:00', '0'],
    ])('%s에 걸면 그 자리에서 메리츠에 주문된다', async (_name, day, at, cond) => {
        await clock(day, at);
        ctx.outside = 52.6;
        const { body } = await target();
        expect(body.order).toMatchObject({ state: 'placed', startsAt: null });
        expect(meritz.orders).toMatchObject([{ limit: 53.5, qty: HELD, cond }]);
        await rest();
        await rest();
        expect(sentToMeritz()).toHaveLength(1);
    });

    it.each([
        ['데이장', 22, '20:00', '2026-12-23T01:01:00.000Z'],
        ['프리장', 23, '04:00', '2026-12-23T09:01:00.000Z'],
    ])('%s이 열리는 순간에는 내지 않고 1분 뒤에 낸다', async (_name, day, at, startsAt) => {
        await clock(day, at);
        const { body } = await target();
        expect(body.order).toMatchObject({ state: 'scheduled', startsAt });
        await rest();
        expect(meritz.orders).toEqual([]);
        await clock(day, at.replace(':00', ':01'));
        await rest();
        expect((await reservation(body.order.id)).state).toBe('placed');
    });

    it('증권사가 데이장에 받지 않으면 되풀이하지 않고 프리장에 다시 낸다. 까닭과 다음 시각을 말한다', async () => {
        await asleep();
        const { body } = await target();
        refuse();
        for (const at of ['20:01', '20:02', '23:30']) {
            await clock(27, at);
            await rest();
        }
        expect(sentToMeritz()).toHaveLength(1);
        expect(await reservation(body.order.id)).toMatchObject({
            state: 'scheduled',
            startsAt: '2026-12-28T09:01:00.000Z',
            note: expect.stringContaining('주문 불가 시간'),
        });
        accept();
        await clock(28, '04:01');
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', note: null });
        expect(sentToMeritz()).toHaveLength(2);
    });

    it('worst: 메리츠가 데이장의 주문을 그 장이 끝날 때 거두면 프리장에 다시 건다. 증권사에 없는 채로 하루를 보내지 않는다', async () => {
        await clock(22, '21:00');
        ctx.outside = 52.6;
        const { body } = await target();
        await clock(23, '04:00');
        meritz.orders[0]!.reason = 'DFD';
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            state: 'scheduled',
            startsAt: '2026-12-23T09:01:00.000Z',
        });
        await clock(23, '04:01');
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', quantity: HELD });
        expect(meritz.orders.map((o) => o.cond)).toEqual(['8', '0']);
    });

    it.each([
        ['DFD', { reason: 'DFD' }],
        ['자동취소', { stat: '3', cancelQty: HELD }],
    ] as const)(
        'worst: 메리츠가 받자마자 거뒀으면(%s) 사람이 취소한 것이 아니라 이 장에서는 받지 않는 것이다. 다음 장에 다시 낸다',
        async (_name, dropped) => {
            await clock(22, '21:00');
            ctx.outside = 52.6;
            meritz.onOrder = (o: FakeOrder) => Object.assign(o, dropped);
            const { status, body } = await target();
            expect(status).toBe(200);
            expect(body.order).toMatchObject({
                status: 'active',
                state: 'scheduled',
                startsAt: '2026-12-23T09:01:00.000Z',
                note: '증권사가 지정가를 받지 않았습니다: 받자마자 취소됐습니다',
            });
            accept();
            await clock(22, '21:01');
            await rest();
            // 매 분 두드리지 않는다.
            expect(sentToMeritz()).toHaveLength(1);
            await clock(23, '04:01');
            await rest();
            expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', note: null });
        },
    );

    it('worst: 정규장에서 받자마자 거둔 익절은 앱이 지켜보다 값이 닿으면 시장가로 판다', async () => {
        meritz.onOrder = (o: FakeOrder) => void (o.limit != null && (o.reason = 'DFD'));
        const { body } = await target();
        expect(body.order).toMatchObject({ status: 'active', state: 'watching' });
        meritz.onOrder = (o: FakeOrder) => void o.fills.push({ qty: o.qty, price: 53.6 });
        await minute(22, '11:01', 53.6);
        expect(sentToMeritz().at(-1)).toEqual(['매도', '시장가', HELD]);
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    describe('worst: 메리츠가 받아 놓고 잠시 뒤에 거둔다. 한 장에 같은 주문을 되풀이해 내지 않는다', () => {
        const drop = () => Object.assign(meritz.orders.at(-1)!, { reason: 'DFD' });

        it('데이장에서 두 번 거뒀으면 프리장에 낸다. 왜 걸려 있지 않은지 적어 둔다', async () => {
            await clock(22, '21:00');
            ctx.outside = 52.6;
            const { body } = await target();
            for (const at of ['21:01', '21:02', '21:03', '21:04']) {
                drop();
                await clock(22, at);
                await rest();
            }
            expect(sentToMeritz()).toHaveLength(2);
            expect(await reservation(body.order.id)).toMatchObject({
                status: 'active',
                state: 'scheduled',
                startsAt: '2026-12-23T09:01:00.000Z',
                note: '증권사가 주문을 취소했습니다.',
            });
            await clock(23, '04:01');
            await rest();
            expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', note: null });
        });

        it('정규장에서 두 번 거뒀으면 앱이 지켜보다 값이 닿으면 시장가로 판다', async () => {
            const { body } = await target();
            for (const at of ['11:01', '11:02', '11:03', '11:04']) {
                drop();
                await minute(22, at, 52.5);
            }
            expect(sentToMeritz()).toHaveLength(2);
            expect((await reservation(body.order.id)).state).toBe('watching');
            await minute(22, '11:05', 53.6);
            expect(sentToMeritz().at(-1)).toEqual(['매도', '시장가', HELD]);
            expect((await reservation(body.order.id)).status).toBe('triggered');
        });

        it('고치면 처음부터 센다', async () => {
            await clock(22, '21:00');
            ctx.outside = 52.6;
            const { body } = await target();
            for (const at of ['21:01', '21:02', '21:03']) {
                drop();
                await clock(22, at);
                await rest();
            }
            const { body: amended } = await amend(body.order.id, { triggerPrice: 54 });
            expect(amended.order).toMatchObject({ state: 'placed', note: null });
        });
    });

    it('앱이 거둔 것은 거절로 세지 않는다. 직접 내는 매도에 몇 번을 비켜 줘도 나머지를 다시 건다', async () => {
        const { body } = await target();
        for (const [i, at] of ['11:01', '11:02', '11:03'].entries()) {
            expect((await manual({ quantity: 100 })).status).toBe(200);
            await minute(22, at, 52.5);
            expect(atMeritz()).toEqual([['매도', 53.5, HELD - 100 * (i + 1)]]);
        }
        expect((await reservation(body.order.id)).state).toBe('placed');
    });

    it('지금 내는 30일 지정가를 받자마자 거뒀으면 나가지 못한 것이다. 예약으로 남기지 않는다', async () => {
        await clock(22, '21:00');
        ctx.outside = 52.6;
        meritz.onOrder = (o: FakeOrder) => Object.assign(o, { reason: 'DFD' });
        const { status, body } = await target({ triggerPrice: 52.7, direct: true });
        expect([status, body.error]).toEqual([
            409,
            '증권사가 지정가를 받지 않았습니다: 받자마자 취소됐습니다',
        ]);
        accept();
        await clock(22, '21:01');
        await rest();
        expect(sentToMeritz()).toHaveLength(1);
        expect((await reservations()).map((r) => r.status)).toEqual(['failed']);
    });

    describe('애프터장에 건 "오늘만"은 그 장이 마지막이다', () => {
        const failed = {
            status: 'failed',
            note: '증권사가 지정가를 받지 않았습니다: 주문 불가 시간',
        };

        it('증권사가 받지 않으면 걸지 못했다고 답한다. 끝난 뒤의 시각에 낸다고 하지 않는다', async () => {
            await clock(22, '17:00');
            refuse();
            const { status, body } = await target({ validDays: 1 });
            expect([status, body.error]).toEqual([409, failed.note]);
            expect(await reservations()).toMatchObject([failed]);
            // 30일이면 다음 장이 있다.
            expect((await target()).body.order).toMatchObject({
                state: 'scheduled',
                startsAt: '2026-12-23T01:01:00.000Z',
            });
        });

        it('바빠서 나가지 못한 것을 크론이 다시 내다 거절돼도 같다', async () => {
            await clock(22, '17:00');
            const busy = { rsp_cd: 'EGW00200', rsp_msg: '초당 거래건수 초과' };
            msw.use(
                http.post(`${BASE}/trading/v1/overseas/orders/sell`, () =>
                    HttpResponse.json(busy, { status: 500 }),
                ),
            );
            const { body } = await target({ validDays: 1 });
            expect(body.order).toMatchObject({ status: 'active', state: 'scheduled' });
            msw.resetHandlers();
            refuse();
            await clock(22, '17:01');
            await rest();
            expect(await reservation(body.order.id)).toMatchObject(failed);
        });

        it('worst: 받아 놓고 거듭 거뒀으면 거기서 끝난다. 끝난 뒤의 시각에 낸다고 하지 않는다', async () => {
            await clock(22, '17:00');
            const { body } = await target({ validDays: 1 });
            for (const at of ['17:01', '17:02']) {
                meritz.orders.at(-1)!.reason = 'DFD';
                await clock(22, at);
                // 화면이 크론보다 먼저 알았다.
                await orderList();
                expect((await reservation(body.order.id)).startsAt).toBeNull();
                await rest();
            }
            expect(sentToMeritz()).toHaveLength(2);
            expect(await reservation(body.order.id)).toMatchObject({
                status: 'failed',
                note: '증권사가 주문을 취소했습니다.',
            });
        });

        it('고치다 거절되면 고쳤다고 하지 않는다', async () => {
            await clock(22, '17:00');
            const { body } = await target({ validDays: 1 });
            refuse();
            const { status, body: amended } = await amend(body.order.id, { triggerPrice: 54 });
            // 걸려 있던 주문은 거둔 뒤다. 그대로 걸려 있는 줄 알면 안 된다.
            const error = `고치지 못했고 이 예약은 끝났습니다. ${failed.note}`;
            expect([status, amended.error]).toEqual([409, error]);
            expect(atMeritz()).toEqual([]);
            expect(await reservation(body.order.id)).toMatchObject(failed);
        });

        it.each([
            ['데이장', 22, '21:00', 'scheduled', '2026-12-23T09:01:00.000Z'],
            ['프리장', 23, '08:00', 'scheduled', '2026-12-23T14:31:00.000Z'],
            ['정규장', 23, '11:00', 'watching', null],
        ] as const)(
            '%s에서 받지 않은 "오늘만"은 살아 있다. 아직 낼 때가 남았다',
            async (_name, day, at, state, startsAt) => {
                await clock(day, at);
                price(52.5);
                ctx.outside = 52.6;
                refuse();
                const { body } = await target({ validDays: 1 });
                expect(body.order).toMatchObject({ status: 'active', state, startsAt });
            },
        );
    });

    it.each([
        ['개장 전', '09:29'],
        ['여는 순간', '09:30'],
        ['첫 몇 분', '09:34'],
    ])('기준 가격에서 %로 정한 것은 개장 5분 뒤에 나간다고 말한다: %s', async (_name, at) => {
        await clock(23, at);
        price(52.5);
        const pct = { triggerPrice: undefined, triggerBasis: 'prev_close', triggerPct: 3 };
        const { body } = await target(pct);
        await rest();
        expect(meritz.orders).toEqual([]);
        expect(await reservation(body.order.id)).toMatchObject({
            state: 'scheduled',
            startsAt: '2026-12-23T14:35:00.000Z',
        });
    });

    it('정규장에서까지 받지 않으면 그때부터 앱이 지켜보다 시장가로 낸다. 그 앞에서는 시장가로 내지 않는다', async () => {
        await asleep();
        const { body } = await target();
        refuse();
        for (const [day, at] of [
            [27, '20:01'],
            [28, '04:01'],
        ] as const) {
            await clock(day, at);
            price(54);
            await Promise.all([rest(), watch()]);
        }
        expect(sentToMeritz().map(([, limit]) => limit)).toEqual([53.5, 53.5]);
        await clock(28, '09:31');
        price(52);
        await rest();
        expect((await reservation(body.order.id)).state).toBe('watching');
        meritz.onOrder = (o: FakeOrder) => {
            o.fills.push({ qty: o.qty, price: 53.6 });
        };
        await minute(28, '09:40', 53.6);
        expect(sentToMeritz().at(-1)).toEqual(['매도', '시장가', HELD]);
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it('손절, 돌파 매수, 시각과 %로 정한 것은 정규장 밖에서 나가지 않는다', async () => {
        const at = { triggerPrice: undefined, validDays: undefined };
        await stop({ quantity: 100 });
        await target({ side: 'buy', condition: 'price_gte', triggerPrice: 55, quantity: 1 });
        await target({ ...at, condition: 'at_open', quantity: 100 });
        const pct = { triggerPrice: undefined, triggerBasis: 'prev_close', triggerPct: 0.1 };
        const { body } = await target({ ...pct, quantity: 100 });
        meritz.orders.length = 0;
        for (const [day, time] of [
            [22, '21:00'],
            [23, '08:00'],
            [23, '09:29'],
        ] as const) {
            await clock(day, time);
            for (const now of [45, 60]) {
                ctx.outside = now;
                price(now);
                await Promise.all([rest(), watch()]);
            }
        }
        expect(meritz.orders).toEqual([]);
        expect(await reservation(body.order.id)).toMatchObject({
            state: 'scheduled',
            startsAt: '2026-12-23T14:35:00.000Z',
        });
    });

    it('데이장에 체결되면 짝인 손절이 줄고, 다 팔리면 끝난다', async () => {
        await asleep();
        const groupId = crypto.randomUUID();
        const { body: tp } = await target({ groupId });
        const { body: sl } = await stop({ groupId });
        await clock(27, '20:01');
        await rest();
        meritz.orders[0]!.fills.push({ qty: 300, price: 53.5 });
        await clock(28, '01:00');
        await rest();
        expect(await reservation(sl.order.id)).toMatchObject({ quantity: 500, status: 'active' });
        meritz.orders[0]!.fills.push({ qty: 500, price: 53.5 });
        await clock(28, '05:00');
        await rest();
        expect((await reservation(tp.order.id)).status).toBe('triggered');
        expect((await reservation(sl.order.id)).status).toBe('canceled');
    });

    it('데이장에 고치면 앞 주문을 거두고 그 자리에서 새 값으로 건다', async () => {
        await clock(22, '21:00');
        ctx.outside = 52.6;
        const { body } = await target();
        const { status, body: amended } = await amend(body.order.id, { triggerPrice: 54 });
        expect([status, amended.order.state]).toEqual([200, 'placed']);
        expect(atMeritz()).toEqual([['매도', 54, HELD]]);
        await rest();
        expect(sentToMeritz()).toHaveLength(2);
    });

    it('증권사 앱에서 내 주식을 팔아 걸어 둔 매도가 넘치면, 정규장 밖에서도 줄여서 다시 건다', async () => {
        await target();
        await clock(22, '21:00');
        meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: '500', avg: '52' }];
        await clock(22, '21:05');
        await rest();
        await clock(22, '21:06');
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 500]]);
    });

    it('정규장 밖에서는 걸어 두려고 다른 주문을 거두지 않는다', async () => {
        await asleep();
        await clock(27, '20:01');
        // 직접 낸 매도가 주식을 모두 묶고 있다.
        const { body: mine } = await manual({ limitPrice: 60 });
        ctx.outside = 54;
        const { body } = await target();
        await rest();
        expect(atMeritz()).toEqual([['매도', 60, HELD]]);
        expect(mine.order.status).toBe('pending');
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            state: 'scheduled',
            note: expect.stringContaining('팔 수 있는'),
        });
    });

    describe('주식 분할일 수 있으면 정규장을 기다린다', () => {
        const REGULAR = '2026-12-28T14:31:00.000Z';
        const early = async () => {
            for (const [day, at] of [
                [27, '20:01'],
                [27, '22:00'],
                [28, '04:01'],
            ] as const) {
                await clock(day, at);
                await rest();
            }
        };

        it('그날로 적힌 분할이 있다: 10:1로 나눈 뒤 옛 값의 매수가 데이장에 바로 체결되면 안 된다', async () => {
            await asleep();
            const { body } = await dip();
            ctx.splits = [{ date: '2026-12-28', numerator: 10, denominator: 1 }];
            ctx.outside = 5.25;
            await early();
            expect(meritz.orders).toEqual([]);
            expect(await reservation(body.order.id)).toMatchObject({
                state: 'scheduled',
                startsAt: REGULAR,
                note: expect.stringContaining('정규장에서 확인하고'),
            });
            // 정규장의 첫 체결을 보고 새 기준으로 바꿔 건다. 메리츠도 수량을 나눴다.
            meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: '8000', avg: '5.12' }];
            await clock(28, '09:31');
            price(5.25, { previousClose: 5.25 });
            await rest();
            expect(atMeritz()).toEqual([['매수', 5, 100]]);
            expect((await reservation(body.order.id)).note).toBeNull();
        });

        it('기다리는 예약을 고쳐도 정규장에 나간다고 말한다. 풀렸으면 바로 건다', async () => {
            await asleep();
            const { body } = await target();
            ctx.outside = 62;
            await early();
            const { body: fixed } = await amend(body.order.id, { triggerPrice: 70 });
            expect(fixed.order).toMatchObject({
                state: 'scheduled',
                startsAt: REGULAR,
                triggerPrice: '70',
                note: expect.stringContaining('정규장에서 확인하고'),
            });
            await clock(28, '05:00');
            ctx.outside = 53;
            const { body: again } = await amend(body.order.id, { triggerPrice: 69 });
            expect(again.order).toMatchObject({ state: 'placed', note: null });
        });

        it('목록에는 없는데 밤사이 15% 넘게 벌어졌다. 정규장에서도 분할이 아니면 그 값으로 낸다', async () => {
            await asleep();
            const { body } = await target();
            ctx.outside = 62;
            await early();
            expect(meritz.orders).toEqual([]);
            expect((await reservation(body.order.id)).startsAt).toBe(REGULAR);
            await clock(28, '09:31');
            price(62);
            await rest();
            expect(await reservation(body.order.id)).toMatchObject({
                status: 'triggered',
                firedPrice: '62',
            });
        });

        it('그만큼 벌어지지 않았으면 기다리지 않는다', async () => {
            await asleep();
            await target({ triggerPrice: 70 });
            ctx.outside = 60;
            await clock(27, '20:01');
            await rest();
            expect(atMeritz()).toEqual([['매도', 70, HELD]]);
        });

        it('worst: 목록을 못 읽어도, 이 장의 체결이 앞 장에서 적어 둔 가격과 가까우면 낸다. FMP가 답하지 않는다고 밀리지 않는다', async () => {
            await asleep();
            const { body } = await target();
            ctx.splitsFail = Infinity;
            ctx.outside = 52.9;
            await clock(27, '20:01');
            await rest();
            expect((await reservation(body.order.id)).state).toBe('placed');
        });

        it('FMP가 매 분 거절하는 때에 걸렸으면 그 틱에 한 번 더 묻는다. 매 분 같은 때 도는 크론이 늘 거기에 걸리면 안 된다', async () => {
            await asleep();
            const { body } = await target();
            ctx.splitsFail = 1;
            await clock(27, '20:01');
            await rest();
            expect((await reservation(body.order.id)).state).toBe('placed');
        });

        it('데이장에 거는 그 자리에서도 같다. 바로 내지 않고, 왜 언제인지 말한다', async () => {
            await clock(22, '21:00');
            ctx.outside = 62;
            const { body } = await target({ triggerPrice: 70 });
            expect(body.order).toMatchObject({
                state: 'scheduled',
                startsAt: '2026-12-23T14:31:00.000Z',
                note: expect.stringContaining('정규장에서 확인하고'),
            });
            expect(meritz.orders).toEqual([]);
        });

        it('worst: 걸 때 확인하지 못했으면 바로 내지 않는다. 크론이 1분 안에 다시 보고 낸다', async () => {
            await clock(22, '21:00');
            ctx.splitsFail = Infinity;
            const { body } = await target();
            expect(body.order).toMatchObject({ state: 'scheduled', startsAt: null, note: null });
            expect(meritz.orders).toEqual([]);
            ctx.splitsFail = 0;
            await rest();
            expect((await reservation(body.order.id)).state).toBe('placed');
        });

        it('며칠 전에 본 가격과는 견주지 않는다. 그사이 장에서 진짜로 움직였을 수 있다', async () => {
            const { body } = await target({ triggerPrice: 70 });
            await watch();
            // 23일에는 서버가 멈춰 있었고 그 장에서 18% 올랐다. 이어서 24일의 데이장이다.
            await clock(23, '20:06');
            price(62, { at: Date.parse('2026-12-23T21:00:00Z') });
            ctx.outside = 62.5;
            await rest();
            expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', note: null });
        });

        it('내일로 적힌 분할은 아직 오지 않았다. 오늘은 걸고, 나눈 날의 데이장에는 걸지 않는다', async () => {
            await asleep();
            const { body } = await dip();
            ctx.splits = [{ date: '2026-12-29', numerator: 10, denominator: 1 }];
            ctx.outside = 52.4;
            await clock(27, '20:01');
            await rest();
            expect((await reservation(body.order.id)).state).toBe('placed');
            await minute(28, '15:59', 52.4);
            ctx.outside = 5.24;
            for (const at of ['20:01', '20:06']) {
                await clock(28, at);
                await rest();
            }
            expect(sentToMeritz()).toHaveLength(1);
            expect(await reservation(body.order.id)).toMatchObject({
                state: 'scheduled',
                startsAt: '2026-12-29T14:31:00.000Z',
            });
        });

        it('worst: 목록도 못 읽고 이 장의 체결도 없으면 내지 않고 다음 분에 다시 본다. 정규장까지 미루지는 않는다', async () => {
            await asleep();
            const { body } = await target();
            ctx.splitsFail = Infinity;
            await clock(27, '20:01');
            await rest();
            expect(meritz.orders).toEqual([]);
            expect(await reservation(body.order.id)).toMatchObject({ startsAt: null, note: null });
            ctx.splitsFail = 0;
            await clock(27, '20:02');
            await rest();
            expect((await reservation(body.order.id)).state).toBe('placed');
        });

        it('애프터장은 정규장과 같은 날이라 보지 않는다. 실적으로 크게 올라도 익절은 걸린다', async () => {
            await clock(22, '17:00');
            ctx.splits = [{ date: '2026-12-23', numerator: 10, denominator: 1 }];
            ctx.outside = 65;
            // 예약을 거는 것은 분할 전날이라 받지 않는다. 앞서 건 것이 애프터장에 다시 걸리는 때다.
            expect((await target()).status).toBe(409);
            ctx.splits = [];
            const { body } = await target({ triggerPrice: 70 });
            expect(body.order.state).toBe('placed');
        });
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

    it('정규장 마감에 거두는 계좌: 30일짜리는 애프터장에 다시 걸고, 오늘까지인 것은 거기서 끝난다', async () => {
        const { body: month } = await target({ quantity: 500 });
        const { body: today } = await target({ quantity: 300, triggerPrice: 54, validDays: 1 });
        await clock(22, '16:00');
        for (const o of meritz.orders) Object.assign(o, { stat: '3', cancelQty: o.qty });
        await clock(22, '16:01');
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 500]]);
        expect((await reservation(month.order.id)).state).toBe('placed');
        expect((await reservation(today.order.id)).status).toBe('expired');
    });

    it('하루가 끝나면 이어서 열리는 데이장에 다시 건다. 증권사가 끝났다고 말하지 않으면 늦게 보이는 체결을 5분 기다린다', async () => {
        const { body } = await target();
        await clock(22, '20:01');
        await rest();
        await clock(22, '20:04');
        await rest();
        // 메리츠는 앞 거래일의 주문이 끝났다고 말하지 않는다. 걸려 있다고도, 끝났다고도 하지 않는다.
        expect(sentToMeritz()).toHaveLength(1);
        expect((await reservation(body.order.id)).state).toBe('checking');
        await clock(22, '20:05');
        await rest();
        expect(meritz.orders.map((o) => [o.date, o.cond])).toEqual([
            ['20261222', '0'],
            ['20261223', '8'],
        ]);
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', quantity: HELD });
    });

    it('worst: 하루의 마지막 순간에 체결된 것을 데이장이 열린 뒤에야 알아도 두 번 사지 않는다', async () => {
        const { body } = await dip();
        await clock(22, '20:01');
        await rest();
        meritz.orders[0]!.fills.push({ qty: 10, price: 50 });
        await clock(22, '20:02');
        await rest();
        await clock(22, '20:30');
        await rest();
        expect(sentToMeritz()).toHaveLength(1);
        expect((await reservation(body.order.id)).status).toBe('triggered');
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

    it('오늘까지인 지정가를 애프터장에 고치면 그 자리에서 다시 걸리고, 그날이 끝날 때까지다', async () => {
        const { body } = await target({ validDays: 1 });
        await clock(22, '17:00');
        price(52.6);
        const { status, body: amended } = await amend(body.order.id, { triggerPrice: 54 });
        expect(status).toBe(200);
        expect(amended.order).toMatchObject({ state: 'placed', quantity: HELD });
        expect(String(amended.order.expiresAt)).toBe('2026-12-23T01:00:00.000Z');
        expect(atMeritz()).toEqual([['매도', 54, HELD]]);
        // 이어서 열리는 데이장은 다음 날의 것이다.
        await clock(22, '20:06');
        await rest();
        expect(sentToMeritz()).toHaveLength(2);
    });

    it('애프터장에 거는 "오늘만"은 그날이 끝날 때까지다. 이어지는 데이장에 다시 걸지 않는다', async () => {
        await clock(22, '17:00');
        const { body } = await target({ validDays: 1, triggerPrice: 54 });
        const { body: sl } = await stop({ validDays: 1 });
        expect(body.order).toMatchObject({ state: 'placed' });
        expect(String(body.order.expiresAt)).toBe('2026-12-23T01:00:00.000Z');
        // 손절은 정규장에서만 본다. 끝난 장에 거는 것은 다음 장의 것이다.
        expect(String(sl.order.expiresAt)).toBe('2026-12-23T21:00:00.000Z');
        for (const at of ['20:01', '20:06', '20:07']) {
            await clock(22, at);
            await rest();
        }
        expect(sentToMeritz()).toHaveLength(1);
        // 정규장 앞뒤에만 도는 감시 크론이나 화면을 기다리지 않는다.
        expect((await getConditionalOrder(db, body.order.id))!.status).toBe('expired');
    });

    it('끝나는 바로 그 순간에는 끝난 것이다. 1분 뒤에 낸다고 하지 않는다', async () => {
        const over = { quantity: 100, validDays: 1 };
        const { body: sl } = await stop(over);
        const { body: pct } = await target({
            ...over,
            triggerPrice: undefined,
            triggerBasis: 'prev_close',
            triggerPct: 50,
        });
        await clock(22, '15:59');
        expect((await reservation(sl.order.id)).status).toBe('active');
        await clock(22, '16:00');
        for (const { order } of [sl, pct]) {
            expect(await reservation(order.id)).toMatchObject({
                status: 'expired',
                startsAt: null,
            });
        }
    });

    it('오늘까지인 손절을 애프터장에 고치면 다음 정규장의 것이 된다. 고쳤다고 답하고 곧바로 끝내지 않는다', async () => {
        const { body } = await stop({ validDays: 1 });
        await clock(22, '17:00');
        price(52.6);
        const { status, body: amended } = await amend(body.order.id, { triggerPrice: 49 });
        expect(status).toBe(200);
        expect(amended.order).toMatchObject({ state: 'watching', quantity: HELD });
        expect(String(amended.order.expiresAt)).toBe('2026-12-23T21:00:00.000Z');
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

    it('worst: 정규장이 끝난 뒤에 취소했어도 사람이 거둔 것이다. 다음 날 다시 걸지 않는다', async () => {
        const { body } = await target();
        await clock(22, '18:00');
        inApp(meritz.orders[0]!);
        await clock(23, '09:31');
        price(52.9);
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'canceled',
            note: '증권사에서 주문이 취소돼 이 예약도 끝냈습니다.',
        });
        price(54);
        await rest();
        expect(sentToMeritz()).toHaveLength(1);
        expect(await held()).toBe(HELD);
    });

    it.each<[string, Partial<FakeOrder>]>([
        ['자동취소', { stat: '3', cancelQty: HELD }],
        ['Done For Day', { reason: 'DFD' }],
    ])(
        '메리츠가 스스로 거둔 것에는 취소 주문이 없다. 사람이 거둔 것으로 읽지 않는다: %s',
        async (_name, ended) => {
            const { body } = await target();
            Object.assign(meritz.orders[0]!, ended);
            await clock(23, '09:31');
            price(52.9);
            await rest();
            expect(await reservation(body.order.id)).toMatchObject({ state: 'placed' });
            expect(sentToMeritz()).toHaveLength(2);
        },
    );

    describe('걸어 둔 주문이 취소됐다. 사람이 거둔 것인가, 증권사가 장이 끝나 정리한 것인가', () => {
        type When = [day: number, time: string];
        const statusAfter = async (
            broker: string,
            placed: When,
            canceled: When,
            wasCanceled?: boolean,
        ) => {
            await clock(...placed);
            if (openSession(new Date())?.kind === 'regular') price(52.5);
            const { body } = await target();
            expect(body.order.state).toBe('placed');
            const [order] = await rows();
            await db.update(schema.manualOrders).set({ broker });
            await clock(...canceled);
            await updateManualOrder(db, order!.id, {
                status: 'canceled',
                resolvedAt: new Date(),
                wasCanceled,
            });
            return (await getConditionalOrder(db, body.order.id))!.status;
        };

        // 토스는 누가 취소했는지 말해 주지 않는다. 시각으로 가른다.
        it.each<[string, When, When, string]>([
            ['데이장에 낸 것을 데이장 중에', [22, '21:00'], [22, '22:30'], 'canceled'],
            ['데이장이 끝나는 순간', [22, '21:00'], [23, '04:00'], 'canceled'],
            ['프리장에 낸 것을 바로', [23, '04:01'], [23, '04:03'], 'canceled'],
            ['장중에', [23, '08:00'], [23, '11:00'], 'canceled'],
            ['정규장이 끝나는 순간', [23, '08:00'], [23, '16:00'], 'active'],
            ['정규장이 끝나고 30분까지', [23, '08:00'], [23, '16:30'], 'active'],
            ['정규장이 끝나고 30분 뒤부터', [23, '11:00'], [23, '16:31'], 'canceled'],
            ['애프터장에 낸 것을 바로', [22, '16:05'], [22, '16:10'], 'canceled'],
            ['애프터장이 끝나기 2분 전', [22, '17:00'], [22, '19:48'], 'canceled'],
            ['애프터장이 끝나기 1분 전부터', [22, '21:00'], [23, '19:49'], 'active'],
            ['애프터장이 끝나는 순간', [22, '17:00'], [22, '19:50'], 'active'],
            ['조기 마감일에 다른 날이면 끝났을 때', [24, '13:05'], [24, '16:50'], 'canceled'],
            ['조기 마감일의 애프터장이 끝나는 순간', [24, '13:05'], [24, '17:00'], 'active'],
        ])('토스, %s', async (_name, placed, canceled, status) => {
            expect(await statusAfter('toss', placed, canceled)).toBe(status);
        });

        // 메리츠는 취소 주문이 있었는지 말해 준다. 메리츠가 거둔 주문에는 그것이 없으므로 언제든 사람의 것이다.
        it.each<[string, When, When]>([
            ['데이장이 끝나는 순간', [22, '21:00'], [23, '04:00']],
            ['정규장이 끝나는 순간', [23, '08:00'], [23, '16:00']],
            ['정규장이 끝난 직후', [23, '08:00'], [23, '16:10']],
            ['정규장에 낸 것을 저녁에', [23, '11:00'], [23, '18:00']],
            ['애프터장에 낸 것을 바로', [22, '16:05'], [22, '16:10']],
            ['그날이 끝나는 순간', [22, '17:00'], [22, '20:00']],
        ])('메리츠, 취소 주문이 있었다: %s', async (_name, placed, canceled) => {
            expect(await statusAfter('meritz', placed, canceled, true)).toBe('canceled');
        });
    });

    it('worst: 취소 주문 없이 장중에 사라졌으면 증권사가 거둔 것이다. 예약은 살아 있고 다시 건다', async () => {
        const { body } = await target();
        Object.assign(meritz.orders[0]!, { stat: '3', cancelQty: HELD });
        await minute(22, '11:01', 52.5);
        await minute(22, '11:02', 52.5);
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed' });
        expect(sentToMeritz()).toHaveLength(2);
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

        it('worst: 저녁에 정정한 것을 다음 날에야 알아도, 어제 끝난 주문을 오늘 걸린 것으로 보지 않는다. 새 값으로 다시 건다', async () => {
            const { body } = await target();
            await clock(22, '18:30');
            amendAtMeritz(54);
            await clock(23, '08:00');
            await orderList();
            await clock(23, '09:31');
            price(52.6);
            await rest();
            expect(await reservation(body.order.id)).toMatchObject({
                state: 'placed',
                triggerPrice: '54',
            });
            expect(atMeritz()).toEqual([['매도', 54, HELD]]);
        });

        it('수량을 줄여 정정했으면 줄어든 수량이다', async () => {
            const { body } = await target();
            amendAtMeritz(53.5, 500);
            await rest();
            await rest();
            expect(await reservation(body.order.id)).toMatchObject({ quantity: 500 });
            expect(atMeritz()).toEqual([['매도', 53.5, 500]]);
        });

        it('worst: 모자라게 걸린 것의 값만 정정했으면, 걸지 못한 나머지도 이 예약의 것이다', async () => {
            const other = atBroker({ qty: 300, limit: 60 });
            const { body } = await target();
            expect(atMeritz()).toContainEqual(['매도', 53.5, 500]);
            amendAtMeritz(53, 500);
            await rest();
            // 화면에는 증권사 앱과 같은 수가 보인다.
            expect(await reservation(body.order.id)).toMatchObject({
                state: 'placed',
                triggerPrice: '53',
                quantity: 500,
            });
            expect((await getConditionalOrder(db, body.order.id))!.quantity).toBe(HELD);
            takeAway(other);
            await minute(22, '11:01', 52.5);
            await minute(22, '11:02', 52.5);
            expect(atMeritz()).toEqual([['매도', 53, HELD]]);
        });

        it('worst: 손절이 익절을 거두는 바로 그때 정정됐으면, 이은 주문이 살아 있는 채로 팔지 않는다. 다음 분에 그것까지 거두고 판다', async () => {
            // 800주 가운데 400주의 짝이다. 풀리지 않은 주식이 남아 있어도 둘 다 나가면 800주가 팔린다.
            const pair = { groupId: crypto.randomUUID(), quantity: 400 };
            await target(pair);
            const { body: sl } = await stop(pair);
            price(49.8);
            msw.use(
                http.post(
                    `${BASE}/trading/v1/overseas/orders/cancel`,
                    () => {
                        amendAtMeritz(53, 400);
                        return HttpResponse.json(
                            { rsp_cd: '3175', rsp_msg: '취소 가능 수량 없음' },
                            { status: 500 },
                        );
                    },
                    { once: true },
                ),
            );
            await watch();
            expect(await held()).toBe(HELD);
            await clock(22, '11:01');
            price(49.8);
            await watch();
            expect(await held()).toBe(HELD - 400);
            expect(atMeritz()).toEqual([]);
            expect((await reservation(sl.order.id)).status).toBe('triggered');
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

    it('worst: 호출 한도에 스무 번 넘게 걸려도 그날을 포기하지 않는다. 나간 적이 없는 것은 세지 않는다', async () => {
        const busy = { rsp_cd: 'EGW00200', rsp_msg: '초당 거래건수 초과' };
        msw.use(
            http.post(`${BASE}/trading/v1/overseas/orders/sell`, () =>
                HttpResponse.json(busy, { status: 500 }),
            ),
        );
        const { body } = await target();
        for (let i = 1; i <= 25; i++) {
            await minute(22, `11:${String(i).padStart(2, '0')}`, 52.5);
        }
        msw.resetHandlers();
        await minute(22, '11:26', 52.5);
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed', note: null });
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
        // 애프터장에도 늘린다. 다만 이 장이 곧 끝나면 취소하지 않는다. 다시 걸 다음 분이 없다.
        meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: '900', avg: '52' }];
        await clock(22, '19:58');
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 600]]);
        await clock(22, '16:30');
        await rest();
        await clock(22, '16:31');
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 700]]);
    });

    it('worst: 모자라게 걸린 것이 다 체결돼도 나머지의 익절은 남는다. 풀리면 마저 건다', async () => {
        const other = atBroker({ qty: 300, limit: 60 });
        const { body } = await target();
        await minute(22, '11:01', 53.6);
        expect(await held()).toBe(300);
        expect(await reservation(body.order.id)).toMatchObject({ status: 'active', quantity: 300 });
        takeAway(other);
        await minute(22, '11:02', 53);
        expect(atMeritz()).toEqual([['매도', 53.5, 300]]);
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
            await asleep();
            const { body: tp } = await target({ groupId });
            await stop({ groupId });
            await clock(28, '09:31');
            price(52.5);
            await crash(tp.order.id, 'sell', HELD, 53.5);
            await minute(28, '09:32', 49.8);
            expect(await held()).toBe(0);
        });

        it('worst: 조회 둘이 겹쳐도 한쪽이 방금 이은 주문을 다른 쪽이 "접수되지 않았다"고 닫지 않는다. 두 번 산다', async () => {
            await asleep();
            const { body } = await dip();
            await clock(28, '09:31');
            price(52.5);
            await crash(body.order.id, 'buy', 10, 50);
            await clock(28, '09:37');
            price(52.5);
            await overlap();
            await minute(28, '09:38', 52.5);
            expect(atMeritz()).toEqual([['매수', 50, 10]]);
            await minute(28, '09:39', 49.5);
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

    it.each([
        ['취소했다', 'canceled', '취소됐습니다'],
        ['기간이 끝났다', 'expired', '기간이 끝났습니다'],
        ['실패했다', 'failed', '주문을 내지 못하고 끝났습니다'],
    ])(
        'worst: 답을 받지 못해 다시 누르는 사이 그것이 끝났으면(%s) 걸었다고 하지 않는다. 걸려 있지 않은 손절을 있는 줄 안다',
        async (_name, status, said) => {
            const requestId = crypto.randomUUID();
            const { body } = await stop({ requestId });
            await db
                .update(schema.conditionalOrders)
                .set({ status, resolvedAt: new Date() })
                .where(eq(schema.conditionalOrders.id, body.order.id));
            const again = await stop({ requestId });
            expect(again.status).toBe(409);
            expect(again.body.error).toContain(said);
            expect(await reservations()).toHaveLength(1);
        },
    );

    it('worst: 그사이 체결됐으면 체결된 그 예약을 돌려준다. 거절하면 한 번 더 눌러 두 번 산다', async () => {
        const requestId = crypto.randomUUID();
        const { body } = await target({ requestId });
        price(53.5);
        await rest();
        const again = await target({ requestId });
        expect(again).toMatchObject({
            status: 200,
            body: { duplicate: true, order: { id: body.order.id, status: 'triggered' } },
        });
        expect(sentToMeritz()).toHaveLength(1);
    });

    it('worst: 그사이 시세가 지나쳐 반대 방향의 예약으로 왔어도 하나 더 걸지 않는다. 앞의 것을 돌려준다', async () => {
        const requestId = crypto.randomUUID();
        const { body } = await dip({ requestId, triggerPrice: 52 });
        price(51.5);
        const again = await dip({ requestId, triggerPrice: 52, condition: 'price_gte' });
        expect(again).toMatchObject({
            status: 200,
            body: { duplicate: true, order: { id: body.order.id, condition: 'price_lte' } },
        });
        expect(await reservations()).toHaveLength(1);
        expect(sentToMeritz()).toEqual([['매수', 52, 10]]);
    });

    describe('답을 잃은 사이 장이 열리거나 닫혀, 예약이던 것이 주문으로(그 반대로) 다시 온다', () => {
        const OPEN = '2026-12-22T14:30:00.000Z';
        const atOpen = (over: Record<string, unknown> = {}) =>
            target({
                condition: 'at_open',
                triggerPrice: undefined,
                validDays: undefined,
                ...over,
            });

        it('worst: 개장 전에 건 시장가 예약이 있으면 개장 뒤의 시장가를 내지 않는다. 내면 두 번 판다', async () => {
            const requestId = crypto.randomUUID();
            await clock(22, '09:29');
            await atOpen({ requestId, quantity: 10 });
            await clock(22, '09:30');
            const again = await manual({ requestId, quantity: 10 });
            expect(again.status).toBe(409);
            expect(again.body.error).toContain('예약으로 걸려 있습니다');
            expect(sentToMeritz()).toEqual([]);
            await clock(22, '09:31');
            price(52.4);
            await watch();
            expect(sentToMeritz()).toEqual([['매도', '시장가', 10]]);
            // 나간 뒤에 온 것도 막는다. 무엇이 됐는지는 말한다.
            const late = await manual({ requestId, quantity: 10 });
            expect(late.body.error).toContain('체결됐습니다');
            expect(sentToMeritz()).toHaveLength(1);
        });

        it('그 예약이 체결 없이 끝났으면 그렇다고 한다', async () => {
            const requestId = crypto.randomUUID();
            const { body } = await target({ requestId });
            await cancel(body.order.id);
            const again = await manual({ requestId, limitPrice: 53.5 });
            expect(again.status).toBe(409);
            expect(again.body.error).toContain('체결되지 않고 끝났습니다');
        });

        it('worst: 이미 나간 지정가를 예약으로 또 걸지 않는다', async () => {
            const requestId = crypto.randomUUID();
            expect((await manual({ requestId, limitPrice: 53.5 })).status).toBe(200);
            const again = await target({ requestId });
            expect(again.status).toBe(409);
            expect(again.body.error).toContain('이미 주문으로 들어갔습니다');
            expect(await reservations()).toEqual([]);
            expect(sentToMeritz()).toHaveLength(1);
        });

        it.each([
            ['주문이 먼저', [manual, target]],
            ['예약이 먼저', [target, manual]],
        ] as const)(
            'worst: 앞의 요청이 아직 돌고 있을 때 와도 하나만 나간다(%s). 장부에 적기 전이면 없는 것으로 읽는다',
            async (_name, both) => {
                const over = { requestId: crypto.randomUUID(), limitPrice: 53.5, quantity: 10 };
                const answers = await Promise.all(both.map((send) => send(over)));
                expect(answers.map(({ status }) => status)).toEqual([200, 409]);
                expect(sentToMeritz()).toEqual([['매도', 53.5, 10]]);
            },
        );

        it('worst: 화면이 적은 그 장이 아니면 시각 예약을 걸지 않는다. 개장 2초 뒤의 "장 시작"은 하루 뒤에 나간다', async () => {
            await clock(22, '09:29');
            expect((await atOpen({ expects: OPEN })).status).toBe(200);
            await clock(22, '09:30');
            const late = await atOpen({ expects: OPEN });
            expect(late.status).toBe(409);
            expect(late.body.error).toBe('그사이 장이 열렸습니다. 다시 주문하세요.');
            const closed = await atOpen({ condition: 'at_close', expects: OPEN });
            expect(closed.body.error).toBe('그사이 장이 닫혔습니다. 다시 주문하세요.');
            expect(await reservations()).toHaveLength(1);
            // 장중에 고른 "장 시작"은 다음 장이고, 화면도 그렇게 적는다.
            expect((await atOpen({ expects: '2026-12-23T14:30:00.000Z' })).status).toBe(200);
            expect(
                (await atOpen({ condition: 'at_close', expects: '2026-12-22T21:00:00.000Z' }))
                    .status,
            ).toBe(200);
        });

        it('답을 잃고 다시 누른 시각 예약은, 그사이 장이 열렸어도 앞에서 건 것을 돌려준다', async () => {
            const requestId = crypto.randomUUID();
            await clock(22, '09:29');
            const { body } = await atOpen({ requestId, expects: OPEN });
            await clock(22, '09:30');
            // 시세를 다시 읽은 화면은 다음 장의 개장을 적는다.
            const again = await atOpen({ requestId, expects: '2026-12-23T14:30:00.000Z' });
            expect(again).toMatchObject({
                status: 200,
                body: { duplicate: true, order: { id: body.order.id } },
            });
        });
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
                note: '걸어 둔 익절을 취소하는 중입니다. 1분 뒤 팝니다.',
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
        await amend(sl, { triggerPrice: 51, quantity: 500, filled: 0 });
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
        const { body } = await amend(sl, { triggerPrice: 51, quantity: 500, filled: 0 });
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

    it('worst: 손절이 접수된 적이 없으면 다시 판다. 나간 것으로 적어 두면 주식이 지켜지지 않는다', async () => {
        const { body } = await stop();
        loseReply(false);
        await minute(22, '11:01', 49.8);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            state: 'checking',
        });
        await minute(22, '11:02', 49.8);
        expect(await rows()).toHaveLength(1);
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
        expect((await rows())[0]).toMatchObject({ quantity: 500, status: 'error' });
        await minute(22, '11:07', 51);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            quantity: HELD,
        });
        Object.assign(o, { cancelQty: 300, cancelNo: 991, cancelTime: meritz.time });
        await minute(22, '11:08', 49.5);
        expect(await held()).toBe(0);
    });

    it('접수된 적이 없는 매수는 다시 내지 않는다. 목록에서 못 찾았을 뿐이면 두 번 산다', async () => {
        const { body } = await target({ side: 'buy', quantity: 10, triggerPrice: 53 });
        loseReply(false, 'buy');
        await minute(22, '11:01', 53.1);
        await minute(22, '11:07', 53.2);
        await minute(22, '11:08', 53.3);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'failed',
            note: '주문이 체결되지 않았습니다. 증권사 앱에서 확인하세요.',
        });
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
        await asleep();
        await stop();
        await target({ quantity: 100 });
        await dip({ triggerPrice: 45 });
        await clock(28, '09:31');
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

/** 손절과 익절을 한 짝으로 건다. */
const pair = async (quantity = HELD, over: Record<string, unknown> = {}) => {
    const groupId = crypto.randomUUID();
    const { body: tp } = await target({ groupId, quantity, ...over });
    const { body: sl } = await stop({ groupId, quantity, ...over });
    return { tp: tp.order.id, sl: sl.order.id };
};
/** 시장가가 바로 체결되지 않고 이렇게 끝난다. 지정가는 그대로다. */
const marketEndsWith = (end: (o: FakeOrder) => void) => {
    const real = meritz.onOrder!;
    meritz.onOrder = (o) => (o.limit == null ? end(o) : real(o));
    return () => {
        meritz.onOrder = real;
    };
};
const CANCEL = `${BASE}/trading/v1/overseas/orders/cancel`;
/** 취소를 접수만 하고 거두지는 않는다. */
const acceptCancel = () =>
    HttpResponse.json({
        data: { oder_no: 991, warn_cls_code: '0', warn_msg: '' },
        rsp_cd: '0001',
    });
const refuseCancel = () =>
    HttpResponse.json({ rsp_cd: '3175', rsp_msg: '취소 가능 수량 없음' }, { status: 500 });
/** 증권사가 살아 있는 주문을 거뒀다. */
const takeAway = (o: FakeOrder) =>
    Object.assign(o, {
        cancelQty: o.qty - o.fills.reduce((n, f) => n + f.qty, 0),
        cancelNo: 991,
        cancelTime: meritz.time,
    });

describe('손절의 시장가가 다 팔지 못하고 끝났다', () => {
    it('worst: 접수된 뒤에 거절되면 실패로 적는다. 나간 것으로 적어 두면 손절이 없는 줄 모른다', async () => {
        const { sl } = await pair();
        const restore = marketEndsWith(() => {});
        await minute(22, '11:01', 49.8);
        expect(await reservation(sl)).toMatchObject({ status: 'active', state: 'placed' });
        Object.assign(meritz.orders.at(-1)!, { stat: '2', reason: '거래소 거부' });
        restore();
        await minute(22, '11:02', 49.5);
        expect(await reservation(sl)).toMatchObject({
            status: 'failed',
            note: '주문 거절: 거래소 거부',
        });
        expect(await held()).toBe(HELD);
    });

    it('worst: 일부만 팔리고 나머지가 거절됐으면 남은 주식을 계속 지킨다', async () => {
        const { tp, sl } = await pair();
        const restore = marketEndsWith((o) => {
            o.fills.push({ qty: 300, price: 49.8 });
            Object.assign(o, { stat: '2', reason: '거래소 거부', cancelQty: 500 });
        });
        await minute(22, '11:01', 49.8);
        restore();
        expect(await reservation(sl)).toMatchObject({
            status: 'active',
            quantity: 500,
            note: '300주만 팔리고 주문이 끝나 나머지를 다시 지켜봅니다.',
        });
        await minute(22, '11:02', 49.7);
        expect(await reservation(sl)).toMatchObject({ status: 'triggered' });
        expect(await reservation(tp)).toMatchObject({ status: 'canceled' });
        expect(await held()).toBe(0);
    });

    it.each([
        ['다 낸 것이면', 0],
        ['300주가 묶여 있어 500주만 냈어도', 300],
    ])('그 자리에서 거절되면, %s 실패로 적는다. 짝인 익절은 다시 걸린다', async (_name, tied) => {
        const { tp, sl } = await pair();
        if (tied > 0) atBroker({ qty: tied, limit: 60 });
        const restore = marketEndsWith(
            (o) => void Object.assign(o, { stat: '2', reason: '거부', cancelQty: o.qty }),
        );
        await minute(22, '11:01', 49.8);
        restore();
        expect(await reservation(sl)).toMatchObject({
            status: 'failed',
            quantity: HELD,
            note: '주문 거절: 거부',
        });
        await minute(22, '11:02', 51);
        expect(await reservation(tp)).toMatchObject({
            state: 'placed',
            quantity: HELD - tied,
        });
        // 거절된 것을 매 분 두드리지 않는다.
        await minute(22, '11:03', 49.5);
        expect(meritz.orders.filter((o) => o.limit == null)).toHaveLength(1);
    });

    it.each([
        ['손절', 'sell', stop],
        ['돌파 매수', 'buy', () => dip({ condition: 'price_gte', triggerPrice: 53 })],
    ] as const)(
        'worst: 초당 호출 한도에 걸린 %s은 나간 적이 없다. 다음 분에 다시 낸다',
        async (_name, side, reserve) => {
            const { body } = await reserve();
            msw.use(
                http.post(`${BASE}/trading/v1/overseas/orders/${side}`, () =>
                    HttpResponse.json(
                        { rsp_cd: 'EGW00200', rsp_msg: '초당 거래건수를 초과하였습니다' },
                        { status: 500 },
                    ),
                ),
            );
            const now = side === 'sell' ? 49.8 : 53.2;
            await minute(22, '11:01', now);
            expect(await reservation(body.order.id)).toMatchObject({
                status: 'active',
                note: '증권사가 바빠 받지 않았습니다. 1분 뒤 다시 냅니다.',
            });
            msw.resetHandlers();
            await minute(22, '11:02', now);
            expect((await reservation(body.order.id)).status).toBe('triggered');
            expect(meritz.orders).toHaveLength(1);
        },
    );

    it('worst: 거래소를 물어보는 조회가 실패해 내 보지도 못한 것은 거절이 아니다. 다음 분에 다시 낸다', async () => {
        meritz.listings.AMD = 'OQ';
        price(100, {}, 'AMD');
        // 시세를 물을 때 거래소를 알게 되므로 그 전부터 끊는다.
        msw.use(http.get(`${BASE}/market/v1/overseas/prices`, () => HttpResponse.error()));
        const { body } = await dip({ symbol: 'AMD', condition: 'price_gte', triggerPrice: 103 });
        await clock(22, '11:01');
        price(104, {}, 'AMD');
        await watch();
        expect(meritz.orders).toEqual([]);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            note: '증권사에 연결하지 못했습니다. 1분 뒤 다시 냅니다.',
        });
        msw.resetHandlers();
        await clock(22, '11:02');
        price(104, {}, 'AMD');
        await watch();
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it('worst: 답을 잃은 주문이 목록에 거절로 있어도 실패로 적는다', async () => {
        const { body } = await stop();
        msw.use(
            http.post(
                `${BASE}/trading/v1/overseas/orders/sell`,
                () => {
                    atBroker({ stat: '1', reason: '거부' });
                    return new HttpResponse('Bad Gateway', { status: 502 });
                },
                { once: true },
            ),
        );
        await minute(22, '11:01', 49.5);
        await minute(22, '11:02', 49.5);
        expect((await reservation(body.order.id)).status).toBe('failed');
    });

    it.each([
        ['접수된 뒤에', false],
        ['그 자리에서', true],
    ])(
        'worst: %s 일부만 팔리고 나머지가 자동취소되면 남은 주식을 다시 판다',
        async (_name, atOnce) => {
            const { tp, sl } = await pair();
            const cut = (o: FakeOrder) => {
                o.fills.push({ qty: 500, price: 49.8 });
                Object.assign(o, { stat: '3', cancelQty: 300 });
            };
            const restore = marketEndsWith(atOnce ? cut : () => {});
            await minute(22, '11:01', 49.8);
            if (!atOnce) cut(meritz.orders.at(-1)!);
            restore();
            await rest();
            expect(await held()).toBe(300);
            expect(await reservation(sl)).toMatchObject({
                status: 'active',
                quantity: 300,
                note: '500주만 팔리고 주문이 끝나 나머지를 다시 지켜봅니다.',
            });
            await minute(22, '11:02', 49.5);
            expect(await held()).toBe(0);
            expect((await reservation(sl)).status).toBe('triggered');
            expect((await reservation(tp)).status).toBe('canceled');
        },
    );

    it('사람이 증권사 앱에서 그 주문을 거뒀으면 예약도 끝난다. 거둔 것을 1분 뒤에 또 팔지 않는다', async () => {
        const { body } = await stop();
        const restore = marketEndsWith(() => {});
        await minute(22, '11:01', 49.8);
        takeAway(meritz.orders.at(-1)!);
        restore();
        for (const at of ['11:02', '11:03']) await minute(22, at, 49.5);
        expect(await held()).toBe(HELD);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'canceled',
            note: expect.stringContaining('증권사에서 주문이 취소돼'),
        });
    });

    it('worst: 거래정지로 걸려 있는 손절을 앱에서 취소하면 증권사의 시장가도 취소되고, 다시 나가지 않는다', async () => {
        const { body } = await stop();
        const restore = marketEndsWith(() => {});
        await minute(22, '11:01', 49.8);
        expect(atMeritz()).toHaveLength(1);
        expect((await cancel(body.order.id)).status).toBe(200);
        expect(atMeritz()).toEqual([]);
        restore();
        for (const at of ['09:32', '09:33']) await minute(23, at, 49.5);
        expect(await held()).toBe(HELD);
        expect((await reservation(body.order.id)).status).toBe('canceled');
    });

    it.each([
        ['취소가 접수만 되고 이루어지지 않았다', false],
        ['보낸 주문의 답을 잃어, 걸렸는지 모르는 채로 취소했다', true],
    ])(
        'worst: %s. 거래가 재개되기 전에 다시 취소한다. 취소한 손절이 팔면 안 된다',
        async (_name, lost) => {
            const { body } = await stop();
            const restore = marketEndsWith(() => {});
            if (lost) {
                msw.use(
                    http.post(
                        `${BASE}/trading/v1/overseas/orders/sell`,
                        () => {
                            atBroker();
                            return new HttpResponse('Bad Gateway', { status: 502 });
                        },
                        { once: true },
                    ),
                    ...['today', 'history'].map((list) =>
                        http.get(`${BASE}/trading/v1/overseas/orders/${list}`, () =>
                            HttpResponse.error(),
                        ),
                    ),
                );
            }
            await minute(22, '11:01', 49.8);
            if (!lost) msw.use(http.post(CANCEL, acceptCancel));
            await cancel(body.order.id);
            msw.resetHandlers();
            expect(meritz.orders.filter(live)).toHaveLength(1);
            for (const at of ['11:02', '11:03']) await minute(22, at, 49.7);
            restore();
            expect(meritz.orders.filter(live)).toEqual([]);
            expect((await reservation(body.order.id)).status).toBe('canceled');
            expect(await held()).toBe(HELD);
        },
    );

    it('worst: 거래정지로 기다리는 손절의 시장가를 크론이 거두지 않는다. 거두고 다시 내면 매 분 맨 뒤로 간다', async () => {
        await stop();
        const restore = marketEndsWith(() => {});
        for (const at of ['11:01', '11:02', '11:03']) await minute(22, at, 49.8);
        restore();
        expect(sentToMeritz()).toEqual([['매도', '시장가', HELD]]);
        expect(meritz.orders.filter(live)).toHaveLength(1);
    });

    it('worst: 손절의 시장가가 기다리고 있어도, 같은 종목의 취소하지 못한 익절은 거둔다', async () => {
        await stop({ quantity: 500 });
        const restore = marketEndsWith(() => {});
        await minute(22, '11:01', 49.8);
        price(52.5);
        const { body } = await target({ quantity: 300 });
        msw.use(http.post(CANCEL, acceptCancel));
        await cancel(body.order.id);
        msw.resetHandlers();
        expect(meritz.orders.filter(live)).toHaveLength(2);
        await minute(22, '11:02', 52.5);
        restore();
        expect(atMeritz()).toEqual([['매도', undefined, 500]]);
    });

    it('거래정지로 기다리는 돌파 매수의 값을 고치면, 그 시장가를 거두고 새 값으로 지켜본다', async () => {
        const { body } = await dip({ condition: 'price_gte', triggerPrice: 53 });
        const restore = marketEndsWith(() => {});
        await minute(22, '11:01', 53.1);
        price(52.6);
        const { status, body: fixed } = await amend(body.order.id, { triggerPrice: 54 });
        restore();
        expect(status).toBe(200);
        expect(fixed.order).toMatchObject({ status: 'active', state: 'watching', note: null });
        expect(meritz.orders.filter(live)).toEqual([]);
    });

    it('다른 매수가 현금이 모자라도, 이미 값에 닿아 나간 시장가 매수는 거두지 않는다', async () => {
        const { body } = await dip({ condition: 'price_gte', triggerPrice: 53 });
        const restore = marketEndsWith(() => {});
        await minute(22, '11:01', 53.1);
        restore();
        price(130, {}, 'NVDA');
        msw.use(
            http.post(`${BASE}/trading/v1/overseas/orders/buy`, () =>
                HttpResponse.json(
                    { rsp_cd: '1234', rsp_msg: '주문가능금액이 부족합니다' },
                    { status: 500 },
                ),
            ),
        );
        await manual({ symbol: 'NVDA', side: 'buy', quantity: 5 });
        expect(meritz.orders.filter(live)).toHaveLength(1);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            state: 'placed',
        });
    });

    it('worst: 거래정지로 체결되지 않은 것을 증권사가 마감에 거뒀으면 사람이 거둔 것이 아니다. 다음 날에도 지킨다', async () => {
        const { body } = await stop();
        const restore = marketEndsWith(() => {});
        await minute(22, '15:50', 49.8);
        await clock(22, '16:00');
        takeAway(meritz.orders[0]!);
        await minute(22, '16:01', 49.8);
        restore();
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            quantity: HELD,
            note: '주문이 체결되지 않고 끝나 다시 지켜봅니다.',
        });
        await minute(23, '09:32', 45);
        expect(await held()).toBe(0);
    });

    it('worst: 거래정지 중에 손절 둘이 서로의 시장가를 거두지 않는다. 먼저 나간 것이 풀리면 팔고, 나머지는 끝난다', async () => {
        await stop();
        const { body: second } = await stop({ triggerPrice: 49.9 });
        const restore = marketEndsWith(() => {});
        for (const at of ['11:01', '11:02', '11:03', '11:04']) await minute(22, at, 49);
        expect(sentToMeritz()).toEqual([['매도', '시장가', HELD]]);
        restore();
        meritz.orders[0]!.fills.push({ qty: HELD, price: 40 });
        for (const at of ['11:05', '11:06']) await minute(22, at, 40);
        expect(await held()).toBe(0);
        expect((await reservation(second.order.id)).status).not.toBe('active');
    });

    it('worst: 묶인 나머지가 있는 손절의 주문이 바로 잘려도, 잘린 것과 묶인 것을 모두 지킨다', async () => {
        const { body } = await stop();
        const other = atBroker({ qty: 300, limit: 60 });
        const restore = marketEndsWith((o) => {
            o.fills.push({ qty: 200, price: 49.8 });
            Object.assign(o, { stat: '3', cancelQty: 300 });
        });
        await minute(22, '11:01', 49.8);
        restore();
        await rest();
        expect(await reservation(body.order.id)).toMatchObject({ status: 'active', quantity: 600 });
        takeAway(other);
        await minute(22, '11:02', 49.5);
        expect(await held()).toBe(0);
    });

    it('worst: 낼 때마다 체결되지 않으면 스무 번에서 그만두고 실패로 적는다', async () => {
        const { body } = await stop();
        marketEndsWith((o) => void Object.assign(o, { stat: '3', cancelQty: o.qty }));
        for (let i = 1; i <= 23; i++) await minute(22, `11:${String(i).padStart(2, '0')}`, 49.8);
        expect(meritz.orders).toHaveLength(20);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'failed',
            note: expect.stringContaining('20번'),
        });
    });

    it('worst: 보내지 못한 것도 횟수로 세지 않는다. 연결이 30분 끊겼다고 손절이 끝나면 안 된다', async () => {
        meritz.listings.SOFI = 'OQ';
        price(100, {}, 'SOFI');
        msw.use(http.get(`${BASE}/market/v1/overseas/prices`, () => HttpResponse.error()));
        const { body } = await dip({ symbol: 'SOFI', condition: 'price_gte', triggerPrice: 103 });
        for (let i = 1; i <= 30; i++) {
            await clock(22, `11:${String(i).padStart(2, '0')}`);
            price(104, {}, 'SOFI');
            await watch();
        }
        expect((await reservation(body.order.id)).status).toBe('active');
        msw.resetHandlers();
        await clock(22, '11:31');
        price(104, {}, 'SOFI');
        await watch();
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it('호출 한도에 걸린 것은 횟수로 세지 않는다. 증권사가 30분을 바빠도 손절은 끝나지 않는다', async () => {
        await stop();
        msw.use(
            http.post(`${BASE}/trading/v1/overseas/orders/sell`, () =>
                HttpResponse.json({ rsp_cd: 'EGW00200', rsp_msg: '초과' }, { status: 500 }),
            ),
        );
        for (let i = 1; i <= 30; i++) {
            await clock(22, `11:${String(i).padStart(2, '0')}`);
            price(49.8);
            await watch();
        }
        msw.resetHandlers();
        await minute(22, '11:31', 49.8);
        expect(await held()).toBe(0);
    });

    describe('손절을 보내는 중에 서버가 멈췄다', () => {
        it.each([
            ['다 냈고 다 체결됐다', HELD, 0, HELD, 'triggered', 0],
            ['300주가 묶여 500주만 냈고 다 체결됐다', 500, 300, 500, 'active', 300],
            ['300주가 묶여 500주만 냈고 200주만 체결됐다', 500, 300, 200, 'active', 600],
            ['다 냈는데 증권사에 닿지 않았다', HELD, 0, null, 'active', HELD],
        ])(
            'worst: %s. 두 번 팔지 않고, 남은 주식은 계속 지킨다',
            async (_name, quantity, left, filled, status, remaining) => {
                const { body } = await stop();
                await clock(22, '11:01');
                // 주문은 내기 전에 적는다. 적고 보낸 뒤, 답을 적기 전에 멈췄다.
                await runWithBroker('meritz', () =>
                    insertManualOrder(db, {
                        symbol: 'INTC',
                        side: 'sell',
                        quantity,
                        clientOrderId: crypto.randomUUID(),
                        conditionId: body.order.id,
                        fires: { price: 49.8, wanted: HELD, left },
                    }),
                );
                if (filled != null) {
                    atBroker({
                        qty: quantity,
                        fills: [{ qty: filled, price: 49.8 }],
                        ...(filled < quantity && { stat: '3', cancelQty: quantity - filled }),
                    });
                }
                for (const at of ['11:02', '11:03', '11:07']) await minute(22, at, 51);
                expect(await reservation(body.order.id)).toMatchObject({ status });
                expect(await held()).toBe(remaining);
                if (status === 'active') {
                    expect((await reservation(body.order.id)).quantity).toBe(remaining);
                }
                await minute(22, '11:08', 49.5);
                expect(await held()).toBe(0);
            },
        );

        it('worst: 증권사가 느려 보내는 데 3분이 넘게 걸리는 것은 멈춘 것이 아니다. 또 내지 않는다', async () => {
            meritz.holdings[0]!.qty = '1600';
            await stop();
            await clock(22, '11:01');
            price(49.8);
            let asked = () => {};
            const isAsked = new Promise<void>((resolve) => (asked = resolve));
            let release = () => {};
            const gate = new Promise<void>((resolve) => (release = resolve));
            msw.use(
                http.get(
                    `${BASE}/accounts/v1/me/overseas/holdings`,
                    async () => {
                        asked();
                        await gate;
                    },
                    { once: true },
                ),
            );
            const first = watch();
            await isAsked;
            await clock(22, '11:05');
            price(49.7);
            const second = watch();
            await new Promise((resolve) => setTimeout(resolve, 200));
            release();
            await Promise.all([first, second]);
            expect(await held()).toBe(HELD);
        });
    });
});

describe('증권사의 수량이 늦거나 잠깐 틀리다', () => {
    const HOLDINGS = `${BASE}/accounts/v1/me/overseas/holdings`;

    it('worst: 익절을 거둔 뒤 풀린 주식이 조금 늦게 돌아와도 그 자리에서 판다. 1분 뒤로 미루지 않는다', async () => {
        const { sl } = await pair();
        let asked = 0;
        msw.use(
            http.get(HOLDINGS, () => {
                const isFreed = meritz.orders.some((o) => o.cancelNo);
                if (!isFreed || ++asked > 4) return undefined;
                // 취소는 확정됐는데 매도 가능 수량은 아직 0이다.
                return HttpResponse.json({
                    data: [
                        {
                            rmnd_clcd: '1',
                            ovrs_stck_mrkt_tr_cls_code: '01',
                            crcd: 'USD',
                            iscd: 'INTC.OQ',
                            rmnd_dqty: String(HELD),
                            seln_able_dqty: '0',
                            avrg_unpr: '51.2',
                            vltn_prls_camt: '0',
                            psnt_prc: '49.8',
                            ovrs_stck_symb_iscd: 'INTC',
                            ovrs_exch_vndr_idno: '0537',
                        },
                    ],
                    rsp_cd: '5766',
                    rsp_msg: '',
                    tr_cont: '0',
                });
            }),
        );
        await clock(22, '11:01');
        price(49.8);
        await watch();
        expect(asked).toBeGreaterThan(4);
        expect(await held()).toBe(0);
        expect((await reservation(sl)).status).toBe('triggered');
    });

    it('worst: 며칠 앞의 "주식 없음"을 이어서 본 것으로 세지 않는다. 한 번 비어 왔다고 손절을 끝내면 안 된다', async () => {
        const { body } = await stop();
        const { holdings } = meritz;
        const emptyAt = async (day: number, at: string) => {
            meritz.holdings = [];
            await minute(day, at, 49.8);
            meritz.holdings = holdings;
        };
        await emptyAt(22, '11:01');
        expect((await reservation(body.order.id)).note).toContain('팔 주식이 없습니다');
        await minute(22, '11:02', 52);
        expect((await reservation(body.order.id)).note).toBeNull();
        // 1분 전이어도 그사이 가격이 돌아왔으면 이어서 본 것이 아니다.
        await emptyAt(22, '11:03');
        expect((await reservation(body.order.id)).status).toBe('active');
        await emptyAt(23, '11:00');
        expect((await reservation(body.order.id)).status).toBe('active');
        await minute(23, '11:01', 49.7);
        expect(await held()).toBe(0);
    });
});

describe('짝은 하나만 나간다. 주식이 넉넉해도 짝으로 건 만큼만 판다', () => {
    beforeEach(() => {
        meritz.holdings[0]!.qty = '1600';
    });

    it.each([
        ['접수만 하고', acceptCancel],
        ['받지 않고', refuseCancel],
    ])(
        'worst: 증권사가 익절의 취소를 %s 그대로 두면 손절은 한 번 기다린다. 그사이 익절이 체결되면 거기서 끝이다',
        async (_name, answer) => {
            const { sl } = await pair();
            msw.use(http.post(CANCEL, answer));
            await minute(22, '11:01', 49.8);
            expect(await held()).toBe(1600);
            expect(await reservation(sl)).toMatchObject({
                status: 'active',
                note: '걸어 둔 익절을 취소하는 중입니다. 1분 뒤 팝니다.',
            });
            await minute(22, '11:02', 53.6);
            expect(await held()).toBe(HELD);
            expect((await reservation(sl)).status).toBe('canceled');
        },
    );

    it('worst: 익절이 걸렸는지 모르고 목록도 읽지 못한다: 바로 팔지 않고 한 번 기다린다. 찾으면 거두고 짝으로 건 만큼만 판다', async () => {
        meritz.holdings[0]!.qty = String(2 * HELD);
        const groupId = crypto.randomUUID();
        loseReply(true);
        await target({ groupId });
        const { body: sl } = await stop({ groupId });
        const down = () => new HttpResponse('Bad Gateway', { status: 502 });
        msw.use(
            http.get(`${BASE}/trading/v1/overseas/orders/today`, down),
            http.get(`${BASE}/trading/v1/overseas/orders/history`, down),
        );
        await minute(22, '11:01', 49.8);
        expect(sentToMeritz()).toEqual([['매도', 53.5, HELD]]);
        expect((await reservation(sl.order.id)).note).toBe(
            '걸어 둔 익절을 취소하는 중입니다. 1분 뒤 팝니다.',
        );
        msw.resetHandlers();
        await minute(22, '11:02', 49.7);
        await minute(22, '11:03', 53.6);
        expect(await held()).toBe(HELD);
        expect((await reservation(sl.order.id)).status).toBe('triggered');
    });

    it('worst: 다음 분에도 거두지 못했으면 판다. 취소 하나가 손절을 계속 막으면 안 된다', async () => {
        await pair();
        msw.use(http.post(CANCEL, refuseCancel));
        await minute(22, '11:01', 49.8);
        await minute(22, '11:02', 49.6);
        expect(await held()).toBe(HELD);
    });

    it('worst: 앞의 익절을 거두고 다시 건 것이면 처음부터 다시 센다. 조금 전에 한 번 기다렸다고 바로 팔지 않는다', async () => {
        const { sl } = await pair();
        msw.use(http.post(CANCEL, acceptCancel));
        await minute(22, '11:01', 49.8);
        takeAway(meritz.orders[0]!);
        msw.resetHandlers();
        for (const at of ['11:02', '11:03']) await minute(22, at, 51);
        expect(atMeritz()).toEqual([['매도', 53.5, HELD]]);
        msw.use(http.post(CANCEL, acceptCancel));
        await minute(22, '11:04', 49.8);
        expect(await held()).toBe(1600);
        // 그사이 익절이 체결됐으면 손절은 나갈 일이 없다.
        await minute(22, '11:05', 53.6);
        expect(await held()).toBe(HELD);
        expect((await reservation(sl)).status).toBe('canceled');
    });

    it('worst: 증권사가 느려 한 틱이 몇 분씩 걸려도, 두 번째로 보면 판다. 앞에 본 것이 몇 분 전인지로 세지 않는다', async () => {
        for (let i = 0; i < 3; i++) await pair(200);
        const slowly = () => {
            vi.setSystemTime(Date.now() + 25_000);
            return HttpResponse.error();
        };
        msw.use(
            ...['today', 'history'].map((list) =>
                http.get(`${BASE}/trading/v1/overseas/orders/${list}`, slowly),
            ),
        );
        const sent = () => meritz.orders.filter((o) => o.limit == null).length;
        for (const expected of [0, 3]) {
            ctx.quotes.INTC = { price: 49.8, at: Date.now(), previousClose: 49.8 };
            const before = Date.now();
            await watch();
            expect(Date.now() - before).toBeGreaterThan(3 * 60_000);
            expect(sent()).toBe(expected);
        }
    });

    it('worst: 익절이 시장가로 나갔는데 됐는지 모르면, 손절에 닿아도 한 번은 기다린다', async () => {
        msw.use(
            http.post(
                `${BASE}/trading/v1/overseas/orders/sell`,
                () =>
                    HttpResponse.json({ rsp_cd: '4444', rsp_msg: '지정가 불가' }, { status: 500 }),
                { once: true },
            ),
        );
        const { tp } = await pair();
        // 오늘은 지정가를 받지 않아 지켜보다 시장가로 낸 익절이다.
        loseReply(true);
        await clock(22, '11:01');
        price(53.6);
        msw.use(
            ...['today', 'history'].map((list) =>
                http.get(`${BASE}/trading/v1/overseas/orders/${list}`, () => HttpResponse.error()),
            ),
        );
        await watch();
        expect(await reservation(tp)).toMatchObject({ state: 'checking', atMarket: true });
        await minute(22, '11:03', 49.8);
        msw.resetHandlers();
        for (const at of ['11:04', '11:05']) await minute(22, at, 50.5);
        expect(await held()).toBe(HELD);
    });

    it('기다리는 사이 가격이 돌아왔으면 적어 둔 까닭을 지운다', async () => {
        const { sl } = await pair();
        msw.use(http.post(CANCEL, refuseCancel));
        await minute(22, '11:01', 49.8);
        await minute(22, '11:02', 51);
        expect(await reservation(sl)).toMatchObject({ status: 'active', note: null });
    });

    it('worst: 손절이 나갔는지 모르는 동안에는 익절을 다시 걸지 않는다. 접수되지 않은 것을 알면 둘 다 되돌린다', async () => {
        const { tp, sl } = await pair();
        loseReply(false);
        await minute(22, '11:01', 49.8);
        for (const at of ['11:02', '11:04']) await minute(22, at, 53.6);
        expect(await held()).toBe(1600);
        expect(atMeritz()).toEqual([]);
        await minute(22, '11:07', 52);
        await minute(22, '11:08', 52);
        expect(await reservation(tp)).toMatchObject({ state: 'placed', quantity: HELD });
        expect(await reservation(sl)).toMatchObject({ status: 'active', quantity: HELD });
        await minute(22, '11:09', 49.5);
        expect(await held()).toBe(HELD);
    });

    it.each([
        [300, { status: 'active', quantity: 500 }],
        [HELD, { status: 'canceled', note: '다른 한쪽이 먼저 체결돼 취소했습니다.' }],
    ])(
        'worst: 되살아난 손절은 그사이 익절이 판 %i주를 뺀다. 다 팔았으면 거기서 끝이다',
        async (sold, expected) => {
            const { sl } = await pair();
            msw.use(http.post(CANCEL, refuseCancel));
            await minute(22, '11:01', 49.8);
            loseReply(false);
            await minute(22, '11:02', 49.8);
            // 거두지 못한 익절이 그 뒤에 체결됐다.
            meritz.orders[0]!.fills.push({ qty: sold, price: 53.5 });
            await minute(22, '11:03', 52);
            await minute(22, '11:08', 52);
            expect(await reservation(sl)).toMatchObject(expected);
            // 남은 것까지 익절이 팔면 손절도 끝난다.
            meritz.orders[0]!.fills.push({ qty: HELD - sold, price: 53.5 });
            await minute(22, '11:09', 52);
            expect((await reservation(sl)).status).toBe('canceled');
        },
    );
});

describe('앱이 낸 취소가 늦게 이루어진다', () => {
    /** 첫 취소만 접수하고, 그 뒤로는 "이미 취소 중"이라 거절한다. */
    const acceptOnce = () => {
        let n = 0;
        msw.use(http.post(CANCEL, () => (n++ === 0 ? acceptCancel() : refuseCancel())));
    };
    const confirm = () => {
        meritz.orders.filter(live).forEach(takeAway);
        msw.resetHandlers();
    };

    it('worst: 고치기를 두 번 눌러 두 번째 취소가 거절돼도, 뒤늦게 취소된 것을 사람이 거둔 것으로 읽지 않는다', async () => {
        const { body } = await target();
        acceptOnce();
        for (let i = 0; i < 2; i++) {
            expect((await amend(body.order.id, { triggerPrice: 54 })).status).toBe(409);
        }
        confirm();
        await minute(22, '11:01', 52.5);
        expect(await reservation(body.order.id)).toMatchObject({ state: 'placed' });
    });

    it('worst: 손절에 두 번 닿았다가 돌아와도 짝인 익절이 사라지지 않는다', async () => {
        const { tp } = await pair();
        acceptOnce();
        await minute(22, '11:01', 49.8);
        await minute(22, '11:02', 49.8);
        confirm();
        for (const at of ['11:03', '11:04']) await minute(22, at, 51);
        expect(await reservation(tp)).toMatchObject({ status: 'active', state: 'placed' });
    });

    it('worst: 앱의 취소가 끝내 되지 않았고 몇 시간 뒤 사람이 거뒀으면, 사람이 거둔 것이다. 다시 걸지 않는다', async () => {
        const { tp } = await pair();
        msw.use(http.post(CANCEL, acceptCancel));
        await minute(22, '11:01', 49.8);
        msw.resetHandlers();
        await minute(22, '11:02', 51);
        await clock(22, '14:00');
        takeAway(meritz.orders[0]!);
        for (const at of ['14:01', '14:02']) await minute(22, at, 52);
        expect((await reservation(tp)).status).toBe('canceled');
        expect(atMeritz()).toEqual([]);
    });
});

/** 시드마다 늘 같은 수열(mulberry32). */
const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

/**
 * 짝의 결함은 늘 순서에서 나왔다: 취소가 늦는 사이 일부 체결되고, 답을 잃고, 시장가가 잘리고, 취소를 눌렀는데 거절되고, 증권사 앱에서
 * 값을 바꾸고, 걸어 둔 매수가 막는다. 그것들을 뒤섞어 15분을 돌린 뒤 조용히 손절 아래에 둔다. 언제든 지켜야 하는 것은 둘이다. 짝으로 건
 * 것보다 많이 팔지 않는다. 결국 다 판다.
 *
 * 증권사가 익절의 취소를 두 분 이어서 받지 않는 경우만 뺀다. 그때는 손절을 더 미루지 않으므로 둘 다 나갈 수 있다(알고 고른 것이다).
 */
describe('무엇이 어떤 순서로 일어나도 짝은 건 만큼만, 결국 다 판다', () => {
    it.each(Array.from({ length: 40 }, (_, i) => i + 1))('시드 %i', async (seed) => {
        const next = random(seed);
        const chance = (p: number) => next() < p;
        const total = chance(0.5) ? HELD : 2 * HELD;
        meritz.holdings[0]!.qty = String(total);
        const quantity = chance(0.3) ? 300 : HELD;
        // 증권사 앱에서 건 주문이 일부를 묶고 있기도 하다.
        const outside = total === HELD && chance(0.5) ? atBroker({ qty: 300, limit: 60 }) : null;
        const { tp } = await pair(quantity);
        // 싸게 사는 예약도 걸려 있으면, 그것이 있는 동안 증권사가 매도를 받지 않는다.
        const isBlocking = chance(0.4);
        if (isBlocking) await dip({ triggerPrice: 45 });
        const left = (o: FakeOrder) =>
            o.qty - o.fills.reduce((n, f) => n + f.qty, 0) - (o.amendedQty ?? 0);
        const log = [
            `보유 ${total}, 짝 ${quantity}${outside ? ', 300주 묶임' : ''}${isBlocking ? ', 매수 예약' : ''}`,
        ];
        const SELL = `${BASE}/trading/v1/overseas/orders/sell`;
        const refuse = (rsp_cd: string, rsp_msg: string) =>
            HttpResponse.json({ rsp_cd, rsp_msg }, { status: 500 });
        const sold = async () => {
            const n = total - (await held());
            expect(n, log.join('\n')).toBeLessThanOrEqual(quantity);
            return n;
        };
        const normal = meritz.onOrder!;
        /** 취소를 접수만 한 주문 번호. 다음 분에 이루어지거나, 끝내 되지 않는다. */
        const late = new Set<number>();
        let isCancelDown = false;
        const acceptLate = async ({ request }: { request: Request }) => {
            late.add(Number(((await request.json()) as { orgl_oder_no: number }).orgl_oder_no));
            return acceptCancel();
        };
        for (let i = 1; i <= 15; i++) {
            const at = `11:${String(i).padStart(2, '0')}`;
            await clock(22, at);
            // 손절(50) 아래, 사이, 익절(53.5) 위.
            const now = chance(0.35) ? 49.6 : chance(0.5) ? 52 : 53.7;
            ctx.quotes.INTC = { price: now, at: Date.now(), previousClose: 52 };
            log.push(`${at} ${now}`);
            msw.resetHandlers();
            meritz.onOrder = normal;
            if (isBlocking) {
                msw.use(
                    http.post(SELL, () =>
                        meritz.orders.some((o) => o.side === '2' && live(o))
                            ? refuse('3190', '동일 종목 매수 주문 존재')
                            : undefined,
                    ),
                );
            }
            const sells = () =>
                meritz.orders.filter((x) => live(x) && x !== outside && x.side === '1');
            for (const o of sells()) {
                const what = o.limit ?? '시장가';
                if (o.limit == null ? chance(0.4) : now >= o.limit) {
                    const qty = chance(0.7) ? Math.ceil(left(o) / 3) : left(o);
                    o.fills.push({ qty, price: o.limit ?? now });
                    log.push(`  걸린 ${what} ${qty}주 체결`);
                }
                if (left(o) > 0 && (o.limit == null ? chance(0.6) : late.has(o.no))) {
                    // 거래소가 시장가의 나머지를 거뒀다. 늦던 취소는 이루어지거나 되지 않는다.
                    if (o.limit == null) Object.assign(o, { cancelQty: left(o), stat: '3' });
                    else if (chance(0.6)) takeAway(o);
                    log.push(`  걸린 ${what} 나머지 ${live(o) ? '그대로' : '취소됨'}`);
                }
            }
            late.clear();
            const placed = sells().find((o) => o.limit != null);
            if (placed && chance(0.1)) {
                const limit = chance(0.5) ? 53.2 : 53.5;
                const amended = { qty: left(placed), amendOf: placed.no, limit, fills: [] };
                placed.amendedQty = left(placed);
                meritz.orders.push({ ...placed, ...amended, no: meritz.nextNo++, amendedQty: 0 });
                log.push(`  증권사 앱에서 익절을 ${limit}로 정정한다`);
            }
            if (chance(0.15)) {
                let isRefusing = true;
                msw.use(http.post(CANCEL, () => (isRefusing ? refuseCancel() : undefined)));
                const { status } = await cancel(tp);
                isRefusing = false;
                log.push(`  익절의 취소를 누른다(증권사가 받지 않는다): ${status}`);
            }
            if (chance(0.1)) {
                msw.use(http.post(SELL, () => refuse('EGW00200', '초당 거래건수 초과')));
                log.push('  호출 한도에 걸린다');
            }
            if (chance(0.25)) {
                const accepted = chance(0.5);
                loseReply(accepted);
                log.push(`  주문의 답을 잃는다(접수 ${accepted})`);
            }
            isCancelDown = !isCancelDown && chance(0.35);
            if (isCancelDown) {
                msw.use(http.post(CANCEL, chance(0.7) ? acceptLate : refuseCancel));
                log.push('  취소가 바로 되지 않는다');
            }
            if (chance(0.5)) {
                meritz.onOrder = (o) => {
                    if (o.limit != null || o.side === '2') return normal(o);
                    if (chance(0.5)) o.fills.push({ qty: Math.ceil(o.qty / 2), price: now });
                    // 일부가 체결된 뒤 나머지가 거절되기도 한다.
                    if (o.fills.length > 0 && left(o) > 0 && chance(0.3)) {
                        Object.assign(o, { stat: '2', reason: '거부', cancelQty: left(o) });
                    }
                    return undefined;
                };
                log.push('  시장가가 바로 다 체결되지 않는다');
            }
            await Promise.all([watch(), rest()]);
            log.push(`  팔린 것 ${await sold()}`);
        }
        msw.resetHandlers();
        meritz.onOrder = normal;
        if (outside) takeAway(outside);
        for (const at of ['11:30', '11:31', '11:40', '11:41', '11:42']) {
            await clock(22, at);
            for (const o of meritz.orders.filter((x) => live(x) && x.limit == null)) {
                o.fills.push({ qty: left(o) - o.cancelQty, price: 49 });
            }
            ctx.quotes.INTC = { price: 49, at: Date.now(), previousClose: 52 };
            await Promise.all([watch(), rest()]);
        }
        expect(await sold(), log.join('\n')).toBe(quantity);
    });
});

describe('증권사가 답하지 않는 동안 손절을 걸거나 고친다', () => {
    beforeEach(async () => {
        await target();
        msw.use(http.get(`${BASE}/trading/v1/overseas/orders/today`, () => new Promise(() => {})));
    });

    it('worst: 익절의 체결을 묻느라 손절을 거는 일이 늦어지지 않는다', async () => {
        const from = performance.now();
        const { status, body } = await stop({ groupId: crypto.randomUUID() });
        expect(status).toBe(200);
        expect(performance.now() - from).toBeLessThan(5000);
        expect(await getConditionalOrder(db, body.order.id)).toMatchObject({ status: 'active' });
    }, 15_000);

    it('worst: 고치는 것도 같다', async () => {
        const { body } = await stop();
        const from = performance.now();
        expect((await amend(body.order.id, { triggerPrice: 51 })).status).toBe(200);
        expect(performance.now() - from).toBeLessThan(5000);
        expect((await getConditionalOrder(db, body.order.id))!.triggerPrice).toBe('51');
    }, 15_000);
});

describe('한 증권사가 답하지 않는다', () => {
    const hang = (path: string, method: 'get' | 'post') => {
        let release = () => {};
        const gate = new Promise<void>((resolve) => (release = resolve));
        msw.use(
            http[method](`${BASE}${path}`, async () => {
                await gate;
                return HttpResponse.error();
            }),
        );
        return release;
    };

    it('worst: 다른 계좌의 손절은 그동안 나간다', async () => {
        await pair();
        await stop({ broker: 'paper' });
        await clock(22, '11:01');
        price(49.8);
        const release = hang('/trading/v1/overseas/orders/cancel', 'post');
        const tick = watch();
        await vi.waitFor(async () => expect(await held('paper')).toBe(0), { timeout: 5000 });
        release();
        await tick;
    });

    it('다른 계좌의 익절도 그동안 걸린다', async () => {
        await target();
        await asleep();
        const { body } = await target({ broker: 'paper', triggerPrice: 55 });
        await clock(28, '09:32');
        price(52.9);
        const release = hang('/trading/v1/overseas/orders/today', 'get');
        const tick = rest();
        await vi.waitFor(
            async () => expect((await reservation(body.order.id)).state).toBe('placed'),
            { timeout: 5000 },
        );
        release();
        await tick;
    });
});

describe('지금 내는 지정가는 30일이어도 직접 내는 주문이다(`direct`)', () => {
    const sendUrl = (side: 'sell' | 'buy') => `${BASE}/trading/v1/overseas/orders/${side}`;
    const refuse = (side: 'sell' | 'buy', rsp_cd: string, rsp_msg: string) =>
        msw.use(
            http.post(sendUrl(side), () => HttpResponse.json({ rsp_cd, rsp_msg }, { status: 500 })),
        );
    /** 현재가가 52.5다. 화면은 "지금 지정가로 팝니다"라고 적었다. */
    const sellNow = (over: Record<string, unknown> = {}) =>
        target({ triggerPrice: 52.5, quantity: 100, direct: true, ...over });
    /** 몇 분이 지나도 아무것도 나가지 않고, 예약은 까닭과 함께 끝나 있다. */
    const isOver = async (error: string) => {
        const kept = atMeritz();
        await minute(22, '11:01', 52.6);
        await minute(22, '11:02', 52.6);
        expect(atMeritz()).toEqual(kept);
        expect(await held()).toBe(HELD);
        expect((await reservations())[0]).toMatchObject({ status: 'failed', note: error });
    };

    it('값에 닿아 있으면 바로 체결되고, 아니면 걸려 있다가 장마다 다시 걸린다', async () => {
        expect((await sellNow()).body.order.status).toBe('triggered');
        expect(await held()).toBe(HELD - 100);
        // 화면은 0.1% 안쪽도 "지금"이라고 적는다.
        const { body } = await sellNow({ triggerPrice: 52.54 });
        expect(body.order).toMatchObject({ state: 'placed', quantity: 100 });
        await minute(23, '09:32', 52.5);
        expect(atMeritz()).toEqual([['매도', 52.54, 100]]);
    });

    it('worst: 직접 건 매도가 주식을 묶고 있으면 그것을 거두지 않는다. 팔 수 없다고 답하고 예약도 남기지 않는다', async () => {
        await manual({ limitPrice: 55 });
        const { status, body } = await sellNow();
        expect([status, body.error]).toEqual([409, '팔 수 있는 INTC 주식이 없습니다.']);
        expect(atMeritz()).toEqual([['매도', 55, HELD]]);
        await isOver(body.error!);
    });

    it('worst: 일부만 팔 수 있으면 그만큼만 팔고 나머지를 노리지 않는다. 몇 주까지인지 답한다', async () => {
        await manual({ limitPrice: 55, quantity: 750 });
        const { status, body } = await sellNow();
        expect([status, body.error]).toEqual([409, 'INTC은(는) 50주까지 팔 수 있습니다.']);
        await isOver(body.error!);
    });

    it('worst: 증권사가 지정가를 받지 않으면 1분 뒤 시장가로 내지 않는다', async () => {
        refuse('sell', '3001', '주문가격 오류');
        const { status, body } = await sellNow();
        expect([status, body.error]).toEqual([
            409,
            '증권사가 지정가를 받지 않았습니다: 3001: 주문가격 오류',
        ]);
        msw.resetHandlers();
        await isOver(body.error!);
        expect(sentToMeritz()).toEqual([]);
    });

    it('worst: 직접 건 반대 방향의 주문도 거두지 않는다. 토스는 그것이 있으면 받지 않는다', async () => {
        await manual({ side: 'buy', quantity: 10, limitPrice: 45 });
        msw.use(
            http.post(sendUrl('sell'), () =>
                HttpResponse.json(
                    { rsp_cd: 'opposite-pending-order-exists', rsp_msg: '반대 주문' },
                    { status: 500 },
                ),
            ),
        );
        const { status, body } = await sellNow();
        expect(status).toBe(409);
        expect(body.error).toContain('opposite-pending-order-exists');
        msw.resetHandlers();
        expect(atMeritz()).toEqual([['매수', 45, 10]]);
        await isOver(body.error!);
    });

    it('현금이 모자란 매수도 그 자리에서 답한다', async () => {
        refuse('buy', '3190', '주문가능금액이 부족합니다');
        const { status, body } = await dip({ triggerPrice: 52.5, direct: true });
        expect([status, body.error]).toEqual([
            409,
            '증권사가 지정가를 받지 않았습니다: 3190: 주문가능금액이 부족합니다',
        ]);
    });

    it.each([
        ['바로 체결되는 값', 52.5, []],
        ['한 칸 위라 걸리는 값', 52.54, [['매도', 52.54, 100]]],
    ] as const)(
        '예약이 걸어 둔 익절은 거두고 낸다(%s). 익절은 남은 만큼 다시 걸린다',
        async (_name, triggerPrice, waiting) => {
            const { body: tp } = await target();
            expect((await sellNow({ triggerPrice })).status).toBe(200);
            await minute(22, '11:01', 52.5);
            await minute(22, '11:02', 52.5);
            expect(atMeritz()).toEqual([...waiting, ['매도', 53.5, HELD - 100]]);
            expect(await held()).toBe(HELD - (waiting.length ? 0 : 100));
            expect((await reservation(tp.order.id)).status).toBe('active');
        },
    );

    it('worst: 호출 한도로 나가지 못한 것도 남기지 않는다. 1분 뒤에 내면 그사이 직접 건 주문을 거둔다', async () => {
        refuse('sell', 'EGW00200', '초당 거래건수 초과');
        const { status, body } = await sellNow();
        expect([status, body.error]).toEqual([409, 'EGW00200: 초당 거래건수 초과']);
        msw.resetHandlers();
        await manual({ limitPrice: 55 });
        await isOver(body.error!);
    });

    it('worst: 답을 잃었으면 끝내지 않는다. 걸렸는지 확인하고 있다고 답한다', async () => {
        loseReply(true);
        const { status, body } = await sellNow({ triggerPrice: 52.54 });
        expect([status, body.order.state]).toEqual([200, 'checking']);
        await minute(22, '11:01', 52.5);
        expect((await reservation(body.order.id)).state).toBe('placed');
        expect(sentToMeritz()).toHaveLength(1);
    });

    it('worst: 그 답을 화면이 못 받아 다시 눌렀으면, 끝난 예약을 걸었다고 하지 않는다', async () => {
        const requestId = crypto.randomUUID();
        await manual({ limitPrice: 55 });
        expect((await sellNow({ requestId })).status).toBe(409);
        const again = await sellNow({ requestId });
        expect(again.status).toBe(409);
        expect(again.body.error).toContain('주문을 내지 못하고 끝났습니다');
    });

    it('worst: 줄을 서서 기다리던 크론이, 거절하고 닫기 전에 끼어들지 못한다', async () => {
        await manual({ limitPrice: 55 });
        ctx.endDelayMs = 200;
        // 팔 수 있는 수량을 늦게 준다. 그사이 크론이 이 예약을 보고 줄을 선다.
        msw.use(
            http.get(
                `${BASE}/accounts/v1/me/overseas/holdings`,
                async () => {
                    await new Promise((resolve) => setTimeout(resolve, 300));
                },
                { once: true },
            ),
        );
        const [{ status }] = await Promise.all([sellNow(), rest()]);
        expect(status).toBe(409);
        expect(atMeritz()).toEqual([['매도', 55, HELD]]);
    });

    it('worst: 서버가 시세를 못 읽었거나 막 개장했어도 크론에 넘기지 않는다. 적은 가격으로 지금 나간다', async () => {
        ctx.quotes.INTC = {};
        expect((await sellNow()).body.order.state).toBe('placed');
        await clock(23, '09:30');
        price(52.5);
        expect((await sellNow({ quantity: 50 })).body.order.status).toBe('triggered');
    });

    it('worst: 장 마감에 팔 예약이 기다리고 있어도 지금 낸다. 크론은 그동안 익절을 새로 걸지 않지만, 이것은 사람이 누른 것이다', async () => {
        await clock(22, '15:50');
        await target({ condition: 'at_close', triggerPrice: undefined, validDays: undefined });
        expect((await sellNow()).body.order.status).toBe('triggered');
    });

    it('누르는 사이 장이 모두 닫혔으면 여느 예약처럼 다음에 열리는 데이장에 나간다', async () => {
        await asleep();
        const { status, body } = await sellNow();
        expect([status, body.order.state]).toEqual([200, 'scheduled']);
        await clock(27, '20:01');
        await rest();
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it.each([
        ['데이장', 22, '21:00'],
        ['프리장', 23, '08:00'],
        ['애프터장', 22, '17:00'],
    ])('%s에도 그 자리에서 나간다', async (_name, day, at) => {
        await clock(day, at);
        const { status, body } = await sellNow();
        expect([status, body.order.status]).toEqual([200, 'triggered']);
        expect(sentToMeritz()).toHaveLength(1);
    });
});

describe('막고 있는 주문의 취소가 늦다', () => {
    const sendUrl = (side: 'sell' | 'buy') => `${BASE}/trading/v1/overseas/orders/${side}`;
    /** 걸린 매수가 있는 동안에는 이 까닭으로 거절한다. */
    const refuseWhileBuying = (side: 'sell' | 'buy', rsp_msg: string) =>
        msw.use(
            http.post(CANCEL, acceptCancel),
            http.post(sendUrl(side), () =>
                meritz.orders.some((o) => o.side === '2' && live(o))
                    ? HttpResponse.json({ rsp_cd: '3190', rsp_msg }, { status: 500 })
                    : undefined,
            ),
        );
    const WAITS = '걸어 둔 다른 주문의 취소를 기다립니다. 1분 뒤 다시 냅니다.';

    it('worst: 싸게 사는 예약이 손절을 막고 있다. 손절은 실패로 끝나지 않고, 취소가 확정되면 판다', async () => {
        await dip({ triggerPrice: 45 });
        const { body } = await stop();
        refuseWhileBuying('sell', '동일 종목 매수 주문 존재');
        await minute(22, '11:01', 49.8);
        expect(await reservation(body.order.id)).toMatchObject({ status: 'active', note: WAITS });
        expect(await held()).toBe(HELD);
        takeAway(meritz.orders[0]!);
        await minute(22, '11:02', 49.7);
        expect((await reservation(body.order.id)).status).toBe('triggered');
        expect(await held()).toBe(0);
    });

    it('worst: 다른 예약이 현금을 묶고 있어 못 산 돌파 매수도 같다', async () => {
        await dip({ triggerPrice: 45 });
        const { body } = await dip({ condition: 'price_gte', triggerPrice: 53 });
        refuseWhileBuying('buy', '주문가능금액이 부족합니다');
        await minute(22, '11:01', 53.2);
        expect(await reservation(body.order.id)).toMatchObject({ status: 'active', note: WAITS });
        takeAway(meritz.orders[0]!);
        await minute(22, '11:02', 53.2);
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    it('취소가 확정되기 전이어도 현금은 이미 풀렸을 수 있다. 한 번 더 내 본다', async () => {
        await dip({ triggerPrice: 45 });
        const { body } = await dip({ condition: 'price_gte', triggerPrice: 53 });
        const shortOfCash = { rsp_cd: '3190', rsp_msg: '주문가능금액이 부족합니다' };
        msw.use(
            http.post(CANCEL, acceptCancel),
            http.post(sendUrl('buy'), () => HttpResponse.json(shortOfCash, { status: 500 }), {
                once: true,
            }),
        );
        await minute(22, '11:01', 53.2);
        expect((await reservation(body.order.id)).status).toBe('triggered');
    });

    describe('증권사 앱에서 낸 매수가 손절을 막고 있다(토스)', () => {
        const OUTSIDE =
            '증권사 앱에서 낸 매수 주문이 막고 있습니다. 그 주문을 취소하면 1분 안에 팝니다.';
        const refused = () =>
            HttpResponse.json(
                { rsp_cd: 'opposite-pending-order-exists', rsp_msg: '반대 주문' },
                { status: 500 },
            );
        const sentSells = async () => (await rows()).filter((o) => o.side === 'sell').length;

        it('worst: 실패로 끝내지 않고, 그 주문이 없어질 때까지 지킨다. 그동안 매 분 내지도 않는다', async () => {
            const buy = atBroker({ side: '2', qty: 1, limit: 45 });
            const { body } = await stop();
            // 싸게 사는 예약도 같이 막고 있다. 앱의 것은 거두고 낸다.
            await dip({ triggerPrice: 45 });
            msw.use(
                http.post(sendUrl('sell'), () =>
                    meritz.orders.some((o) => o.side === '2' && live(o)) ? refused() : undefined,
                ),
            );
            for (let i = 1; i <= 25; i++) {
                await minute(22, `11:${String(i).padStart(2, '0')}`, 49.8);
            }
            expect(await reservation(body.order.id)).toMatchObject({
                status: 'active',
                quantity: HELD,
                note: OUTSIDE,
            });
            expect(await sentSells()).toBe(1);
            takeAway(buy);
            await minute(22, '11:26', 49.7);
            expect((await reservation(body.order.id)).status).toBe('triggered');
            expect(await held()).toBe(0);
        });

        it('worst: 막는 주문이 보이지 않아 스물다섯 번을 거절돼도 손절은 살아 있다. 그 주문이 없어지면 판다', async () => {
            const { body } = await stop();
            let blocked = true;
            msw.use(
                http.post(sendUrl('sell'), () => (blocked ? refused() : undefined)),
                http.get(`${BASE}/trading/v1/overseas/reserved-orders`, () => HttpResponse.error()),
            );
            for (let i = 1; i <= 25; i++) {
                await minute(22, `11:${String(i).padStart(2, '0')}`, 49.8);
            }
            expect(await sentSells()).toBe(25);
            expect(await reservation(body.order.id)).toMatchObject({
                status: 'active',
                note: OUTSIDE,
            });
            blocked = false;
            await minute(22, '11:26', 49.7);
            expect((await reservation(body.order.id)).status).toBe('triggered');
        });

        it('가격이 돌아오면 그 까닭을 지운다', async () => {
            atBroker({ side: '2', qty: 1, limit: 45 });
            const { body } = await stop();
            msw.use(http.post(sendUrl('sell'), refused));
            await minute(22, '11:01', 49.8);
            expect((await reservation(body.order.id)).note).toBe(OUTSIDE);
            await minute(22, '11:02', 51);
            expect((await reservation(body.order.id)).note).toBeNull();
        });

        it('worst: 걸려 있는 것을 읽지 못하면 내 본다. 확인 하나의 실패가 손절을 막으면 안 된다', async () => {
            const { body } = await stop();
            msw.use(http.post(sendUrl('sell'), refused, { once: true }));
            await minute(22, '11:01', 49.8);
            expect((await reservation(body.order.id)).note).toBe(OUTSIDE);
            msw.use(
                http.get(`${BASE}/trading/v1/overseas/reserved-orders`, () => HttpResponse.error()),
            );
            await minute(22, '11:02', 49.7);
            expect((await reservation(body.order.id)).status).toBe('triggered');
        });

        it('매수는 여기서 끝난다. 돌파한 값에 사려던 것이라 나중에 사면 다른 주문이다', async () => {
            const { body } = await dip({ condition: 'price_gte', triggerPrice: 53 });
            msw.use(http.post(sendUrl('buy'), refused));
            await minute(22, '11:01', 53.2);
            expect((await reservation(body.order.id)).status).toBe('failed');
        });
    });

    it('직접 낸 주문이면 잠시 뒤 다시 하라고 답한다', async () => {
        await dip({ triggerPrice: 45 });
        refuseWhileBuying('buy', '주문가능금액이 부족합니다');
        const { body } = await manual({ side: 'buy', quantity: 5 });
        expect(body.order).toMatchObject({
            status: 'rejected',
            rejectReason: 'resting-order-canceling',
        });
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

    it('worst: 봇의 매도가 어떻게 됐는지 모르는 동안에도, 확실히 내 것인 만큼은 손절이 나간다', async () => {
        const { body } = await stop({ quantity: 500 });
        // 봇의 300주는 팔렸는데 답을 잃어, 장부에는 아직 봇의 것이다.
        await db.insert(schema.orderTracking).values({
            idempotencyKey: 'bot-sell',
            broker: 'meritz',
            symbol: 'INTC',
            side: 'sell',
            quantity: 300,
            status: 'submitted',
            submittedAt: new Date(),
        });
        atBroker({ qty: 300, fills: [{ qty: 300, price: 50.1 }] });
        await minute(22, '11:01', 49.8);
        expect(await held()).toBe(300);
        expect(await reservation(body.order.id)).toMatchObject({ status: 'active', quantity: 300 });
        await minute(22, '11:02', 49.8);
        expect(await held()).toBe(300);
        // 봇의 매도가 장부에 오르면 나머지도 내 것인 줄 안다.
        await db.delete(schema.positions);
        await db.delete(schema.orderTracking);
        await minute(22, '11:03', 49.8);
        expect(await held()).toBe(0);
    });

    describe('봇의 매도가 체결됐는데 장부에 오르지 못하고 확인 필요로 남았다', () => {
        /** 계좌에는 내 것만 남았는데, 장부에는 봇의 300주가 그대로다. */
        const botSold = async (mine: number) => {
            meritz.holdings = [{ symbol: 'INTC', exch: 'OQ', qty: String(mine), avg: '51' }];
            await db.insert(schema.orderTracking).values({
                idempotencyKey: 'bot-review',
                broker: 'meritz',
                symbol: 'INTC',
                side: 'sell',
                quantity: 300,
                status: 'needs_review',
                submittedAt: new Date(),
            });
        };

        it('worst: 손절은 확실한 만큼 팔고, 셀 수 없는 나머지를 계속 지킨다. 다 판 줄 알고 끝내지 않는다', async () => {
            const { body } = await stop();
            await botSold(HELD);
            for (const at of ['11:01', '11:02', '11:03']) await minute(22, at, 49.8);
            expect(await held()).toBe(300);
            expect(await reservation(body.order.id)).toMatchObject({
                status: 'active',
                quantity: 300,
            });
        });

        it('worst: 더 살 때 내 주식을 다 판 줄 알고 손절을 지우지 않는다', async () => {
            const { body } = await stop({ quantity: 300 });
            await clock(22, '11:20');
            price(52);
            await botSold(300);
            await clock(22, '12:00');
            price(52);
            await manual({ side: 'buy', quantity: 1 });
            expect((await reservation(body.order.id)).status).toBe('active');
        });
    });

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

describe('봇의 청산과 직접 건 주문', () => {
    it('worst: 잔고가 연달아 비어 왔다고 직접 건 매도를 취소하지 않는다. 되돌려 놓을 수 없다', async () => {
        await manual({ quantity: HELD, limitPrice: 60 });
        const held = meritz.holdings;
        meritz.holdings = [];
        const can = () => runWithBroker('meritz', () => botSellable(db, 'INTC', 10));
        expect(await can()).toEqual({ quantity: null, kept: 0 });
        expect(atMeritz()).toEqual([['매도', 60, HELD]]);
        // 제대로 읽혔는데 정말 묶여 있으면 거둔다.
        meritz.holdings = held;
        expect((await can()).quantity).toBeGreaterThanOrEqual(10);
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

    it('모자라게 걸려 있던 500주가 다 체결됐어도 같다. 판 것이 있는데 취소했다고 하지 않는다', async () => {
        atBroker({ qty: 300, limit: 60 });
        const { body } = await target();
        price(53.6);
        expect((await cancel(body.order.id)).status).toBe(409);
        expect((await reservation(body.order.id)).status).toBe('triggered');
        expect(await held()).toBe(300);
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

    it('worst: 취소하는 사이 일부 체결을 알게 됐고 증권사가 취소를 받지 않으면, 남은 만큼으로 되살린다. 판 것을 또 팔면 안 된다', async () => {
        const { body } = await target({ quantity: 500 });
        meritz.orders[0]!.fills.push({ qty: 200, price: 53.5 });
        msw.use(http.post(CANCEL, refuseCancel));
        expect((await cancel(body.order.id)).status).toBe(502);
        expect(await reservation(body.order.id)).toMatchObject({
            status: 'active',
            quantity: 300,
            filledQuantity: 200,
        });
        msw.resetHandlers();
        await minute(22, '11:01', 52.5);
        await minute(22, '11:02', 52.5);
        await minute(22, '11:03', 53.6);
        expect((await reservation(body.order.id)).status).toBe('triggered');
        expect(await held()).toBe(HELD - 500);
    });

    it('worst: 증권사 앱에서 정정한 주문의 번호를 모르면(토스) 취소했다고 하지 않는다. 그 주문이 살아 있다', async () => {
        const { body } = await target({ broker: 'paper' });
        const [row] = await rows();
        await runWithBroker('paper', () => modifyOrder(row!.brokerOrderId!, 54, 'SELL'));
        const answer = await cancel(body.order.id);
        expect(answer.status).toBe(409);
        expect(answer.body.error).toContain('증권사 앱에서 정정한 주문이 남아 있을 수 있습니다');
        expect((await reservation(body.order.id)).status).toBe('canceled');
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
        const { body: fixed } = await amend(body.order.id, { quantity: 400, filled: 0 });
        expect(fixed.order).toMatchObject({ quantity: 100, state: 'placed' });
        expect(atMeritz()).toEqual([['매도', 53.5, 100]]);
    });

    it('화면이 이미 300주 체결을 보고 남은 500주를 400주로 바꾼 것이면 400주다', async () => {
        const { body } = await target();
        meritz.orders[0]!.fills.push({ qty: 300, price: 53.5 });
        await rest();
        const { body: fixed } = await amend(body.order.id, { quantity: 400, filled: 300 });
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
        const { body: fixed } = await amend(body.order.id, { quantity: 500, filled: 0 });
        expect(fixed.order).toMatchObject({ quantity: 300, state: 'placed' });
        expect(atMeritz()).toEqual([['매도', 53.5, 300]]);
    });

    it('worst: 어제의 화면(남은 800주)에서 고쳐도 그사이 체결된 것을 뺀다. 오늘 다시 걸린 주문에는 어제의 체결이 없다', async () => {
        const { body } = await target();
        meritz.orders[0]!.fills.push({ qty: 300, price: 53.5 });
        await minute(22, '15:59', 52);
        await clock(22, '20:05');
        await orderList();
        for (const at of ['09:32', '09:33']) await minute(23, at, 52);
        expect(atMeritz()).toEqual([['매도', 53.5, 500]]);
        await amend(body.order.id, { triggerPrice: 53.2, quantity: 400, filled: 0 });
        await minute(23, '09:40', 53.3);
        // 모두 400주를 팔려던 것이다: 어제 300주, 오늘 100주.
        expect(HELD - (await held())).toBe(400);
    });

    it('worst: 모자라게 걸린 500주가 다 체결되고 나머지가 걸린 뒤, 500주를 보던 화면에서 400주로 고치면 더 팔지 않는다', async () => {
        const other = atBroker({ qty: 300, limit: 60 });
        const { body } = await target();
        expect(body.order).toMatchObject({ quantity: 500, filledQuantity: 0 });
        await minute(22, '11:01', 53.6);
        takeAway(other);
        await minute(22, '11:02', 53);
        // 이 예약이 지금까지 체결한 것과, 지금 메리츠에 걸려 있는 것.
        expect(await reservation(body.order.id)).toMatchObject({
            quantity: 300,
            filledQuantity: 500,
        });
        const { body: fixed } = await amend(body.order.id, { quantity: 400, filled: 0 });
        expect(fixed.order.status).toBe('canceled');
        expect(await held()).toBe(300);
        expect(atMeritz()).toEqual([]);
    });

    it('화면이 아직 걸리기 전을 보여주는 사이 적게 걸렸어도, 체결된 것이 없으면 고친 수량 그대로다', async () => {
        const { body } = await target();
        await manual({ quantity: 100 });
        expect((await reservation(body.order.id)).quantity).toBe(HELD);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 700]]);
        const { body: fixed } = await amend(body.order.id, { quantity: 500, filled: 0 });
        expect(fixed.order).toMatchObject({ quantity: 500, state: 'placed' });
        expect(atMeritz()).toEqual([['매도', 53.5, 500]]);
    });

    it('바꾸려던 수량이 그사이 다 팔렸으면 나머지를 거두고 끝낸다', async () => {
        const { body } = await target();
        meritz.orders[0]!.fills.push({ qty: 500, price: 53.5 });
        const { body: fixed } = await amend(body.order.id, { quantity: 400, filled: 0 });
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
        // 프리장이라 그 자리에서 새로 걸린다.
        expect(fixed.body.order).toMatchObject({ quantity: 300, state: 'placed' });
        expect((await cancel(b.order.id)).body).toMatchObject({ pending: false });
        await clock(23, '09:31');
        price(52.9);
        await rest();
        expect(atMeritz()).toEqual([['매도', 53.5, 300]]);
        expect(sentToMeritz()).toHaveLength(3);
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
        expect((await amend(body.order.id, { quantity: 5, filled: -1 })).status).toBe(400);
        expect(atMeritz()).toHaveLength(1);
    });
});

describe('같은 예약을 두 번 걸지 않는다', () => {
    it('worst: 크론과 화면이 동시에 와도 주문은 하나다', async () => {
        await asleep();
        await dip();
        await clock(28, '09:31');
        price(52.5);
        await Promise.all([rest(), rest(), watch(), rest()]);
        expect(sentToMeritz()).toEqual([['매수', 50, 10]]);
        // 늦은 쪽은 조용히 물러난다. 걸려 있는데 못 걸었다는 까닭이 남으면 안 된다.
        expect(await reservations()).toMatchObject([{ state: 'placed', note: null }]);
    });

    it('worst: 고치기 전의 값을 읽은 크론이 늦게 와도 그 값으로 걸지 않는다', async () => {
        await asleep();
        const { body } = await target();
        const stale = await getConditionalOrder(db, body.order.id);
        expect((await amend(body.order.id, { triggerPrice: 55 })).status).toBe(200);
        await clock(28, '09:31');
        price(52.5);
        await restNow(db, stale!, ctx.quotes.INTC as LivePriceDetail, new Date());
        expect(meritz.orders).toEqual([]);
        await rest();
        expect(atMeritz()).toEqual([['매도', 55, HELD]]);
    });

    it('worst: 주문을 적고 보내기 전에 서버가 멈췄으면, 5분 동안은 더 내지 않고 그 뒤에 다시 건다', async () => {
        await asleep();
        const { body } = await dip();
        await clock(28, '09:31');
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
        await clock(28, '09:37');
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
        await asleep();
        await target();
        await stop();
        await clock(28, '09:31');
        price(49);
        ctx.marksDown = true;
        const req = new Request('http://localhost/x', {
            headers: { authorization: 'Bearer test-secret' },
        });
        expect((await restingCron(req)).status).toBe(500);
        expect(meritz.orders).toEqual([]);
        await watch();
        expect(sentToMeritz()).toEqual([['매도', '시장가', HELD]]);
    });
});

describe('크론', () => {
    it('인증이 없으면 401', async () => {
        expect((await restingCron(new Request('http://localhost/x'))).status).toBe(401);
    });

    it('걸 것이 없으면 시세를 묻지 않는다. 정규장 밖에서도 결과를 확인하고, 모두 닫혀 있으면 아무것도 하지 않는다', async () => {
        const none = { brokers: { meritz: { due: 0 }, paper: { due: 0 } } };
        expect(await rest()).toEqual(none);
        const { body } = await target();
        await clock(22, '17:00');
        price(53.6);
        expect(await rest()).toEqual(none);
        expect((await reservation(body.order.id)).status).toBe('triggered');
        await asleep();
        const closed = { skipped: true, reason: 'market_closed' };
        const asked = meritz.calls.length;
        expect(await rest()).toEqual({ brokers: { meritz: closed, paper: closed } });
        expect(meritz.calls).toHaveLength(asked);
    });

    it('worst: 예약이 여럿 걸려도 먼저 직접 건 주문이 목록에서 밀려나지 않는다. 안 보이면 취소할 수도 없다', async () => {
        const { body } = await manual({ quantity: 10, limitPrice: 60 });
        for (let i = 0; i < 4; i++) await target({ quantity: 10, triggerPrice: 54 + i });
        const list = async (limit: number) =>
            (await (
                await ordersGET(new Request(`http://localhost/api/orders?limit=${limit}`))
            ).json()) as ManualOrder[];
        expect((await list(2)).map((o) => o.id)).toContain(body.order.id);
        expect(await list(2)).toHaveLength(5);
        // 끝난 것은 그 수만큼만이다.
        for (let i = 0; i < 3; i++) await manual({ quantity: 1 });
        expect((await list(2)).map((o) => o.status)).toEqual([
            ...Array.from({ length: 5 }, () => 'pending'),
            'filled',
            'filled',
        ]);
    });

    it('worst: 취소하는 사이 다 체결됐으면 0주를 취소했다고 하지 않는다', async () => {
        const { body } = await manual({ quantity: 10, limitPrice: 60 });
        msw.use(
            http.post(CANCEL, () => {
                meritz.orders[0]!.fills.push({ qty: 10, price: 60 });
                return acceptCancel();
            }),
        );
        const answer = await post(ordersPOST, { action: 'cancel', id: body.order.id });
        expect(answer).toMatchObject({ status: 409, body: { error: '이미 체결된 주문입니다.' } });
    });

    it('직접 건 매도의 수량을 늘리면 예약이 묶은 주식까지 쓴다. 예약은 남은 만큼 다시 건다', async () => {
        await target({ quantity: 500 });
        const { body } = await manual({ quantity: 300, limitPrice: 60 });
        const change = { action: 'amend', id: body.order.id, limitPrice: 60 };
        expect((await post(ordersPOST, { ...change, quantity: 900 })).status).toBe(409);
        const { status } = await post(ordersPOST, { ...change, quantity: 400 });
        expect(status).toBe(200);
        await minute(22, '11:01', 52.5);
        await minute(22, '11:02', 52.5);
        expect(atMeritz()).toEqual([
            ['매도', 60, 400],
            ['매도', 53.5, 400],
        ]);
    });

    it('직접 낸 지정가의 체결도 본다: 화면을 닫아 두어도 다 팔렸으면 남은 손절이 취소된다', async () => {
        const { body } = await stop();
        await manual({ limitPrice: 53.5 });
        price(53.7);
        await rest();
        expect((await reservation(body.order.id)).status).toBe('canceled');
    });

    it('worst: 한 증권사가 멈춰도 다른 계좌의 예약은 걸린다', async () => {
        await asleep();
        await target();
        const { body } = await target({ broker: 'paper' });
        await clock(28, '09:31');
        price(52.9);
        msw.use(http.get(`${BASE}/accounts/v1/me/overseas/holdings`, () => HttpResponse.error()));
        await rest();
        expect((await reservation(body.order.id)).state).toBe('placed');
        expect(callsTo('/trading/v1/overseas/orders/sell')).toEqual([]);
    });
});
