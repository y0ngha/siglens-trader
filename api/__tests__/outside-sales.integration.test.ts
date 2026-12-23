// @vitest-environment node
/**
 * 증권사 앱에서 판 주식을 장부에 맞추는 일을 **실제 Postgres**(PGlite)와 실제 reconcile 크론, 실제 메리츠 구현체(→ MSW)로
 * 끝까지 돌린다. 시각은 2026-12-22(화) 10:30 ET다. 한국은 이미 23일이다. 앞의 대조는 그 10분 전이고, 그 사이에 앱 밖에서 판다.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, eq } from 'drizzle-orm';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import * as schema from '../../lib/db/schema';
import type { Db } from '../../lib/db';
import { runWithBroker } from '../../lib/broker-context';
import { getManualNetBySymbol } from '../../lib/db/manual-orders';
import { getSymbolsSoldSince } from '../../lib/db/queries';
import {
    BASE,
    handlers,
    resetState,
    state as meritz,
    type FakeOrder,
} from '../../lib/trading/meritz/__tests__/mock-server';

const { ctx } = vi.hoisted(() => ({
    ctx: {
        db: null as unknown,
        mail: vi.fn(async () => {}),
        locked: false,
        cancelDown: false,
        price: null as number | null,
    },
}));
vi.mock('../../lib/db/conditional-orders', async (importOriginal) => {
    const real = await importOriginal<typeof import('../../lib/db/conditional-orders')>();
    return {
        ...real,
        cancelPriceExits: async (...args: Parameters<typeof real.cancelPriceExits>) => {
            if (ctx.cancelDown) throw new Error('db down');
            return real.cancelPriceExits(...args);
        },
    };
});
vi.mock('../_lib/db', () => ({ getDb: () => ctx.db }));
vi.mock('../../lib/lock', async (importOriginal) => {
    const real = await importOriginal<typeof import('../../lib/lock')>();
    return {
        ...real,
        acquireLockDetailed: async (key: string, ttl?: number) =>
            ctx.locked && key.includes('execute')
                ? { token: null, reason: 'contended' }
                : real.acquireLockDetailed(key, ttl),
    };
});
vi.mock('../../lib/data/fmp-splits', () => ({ fetchStockSplits: async () => [] }));
vi.mock('../../lib/data/live-price', () => ({
    fetchLivePrice: async () => null,
    fetchLivePriceDetail: async () =>
        ctx.price == null
            ? { source: 'fmp_quote', price: null }
            : { source: 'fmp_quote', price: ctx.price, previousClose: 100, at: Date.now() },
}));
vi.mock('../../lib/notification/dispatch', () => ({
    createEmailDispatcher: () =>
        new Proxy({}, { get: (_t, name) => (name === 'notifyError' ? ctx.mail : async () => {}) }),
}));
vi.mock('../../lib/sleep', () => ({ sleep: async () => {} }));
vi.mock('../../lib/trading/_util', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    delay: async () => {},
}));

import { GET as conditionsCron } from '../cron/conditions';
import { GET as reconcileCron } from '../cron/reconcile';
import { POST as ordersPOST } from '../orders';
import { GET as syncGET, POST as syncPOST } from '../positions/sync';
import { settleOutsideSales } from '../_lib/outside-sales';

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
        BROKER: 'meritz',
        CRON_SECRET: 'test-secret',
        DISABLE_AUTH: 'true',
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

const NOW = new Date('2026-12-22T15:30:00Z');
const mode = (value: string) =>
    db.update(schema.config).set({ value }).where(eq(schema.config.key, 'trading_mode'));

beforeEach(async () => {
    vi.setSystemTime(NOW);
    ctx.mail.mockClear();
    ctx.locked = false;
    ctx.cancelDown = false;
    ctx.price = null;
    resetState();
    meritz.today = '20261223';
    await mode('auto');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
    vi.restoreAllMocks();
    msw.resetHandlers();
    for (const table of [
        schema.stockSplits,
        schema.trades,
        schema.conditionalOrders,
        schema.manualOrders,
        schema.positions,
        schema.orderTracking,
        schema.cronDecisions,
        schema.cronRuns,
    ]) {
        await db.delete(table);
    }
});

/** 메리츠에 있는 주식. */
const holds = (shares: number | Record<string, number>) => {
    const all = typeof shares === 'number' ? { AAPL: shares } : shares;
    meritz.holdings = Object.entries(all)
        .filter(([, quantity]) => quantity > 0)
        .map(([symbol, quantity]) => ({
            symbol,
            exch: 'OQ',
            qty: String(quantity),
            sellable: String(quantity),
        }));
};
let no = 500;
/** 메리츠 앱에서 낸 주문. 우리 장부에는 없다. */
const outside = (qty: number, over: Partial<FakeOrder> = {}) => {
    const order: FakeOrder = {
        date: '20261223',
        no: ++no,
        symbol: 'AAPL',
        exch: 'OQ',
        side: '1',
        qty,
        fills: [{ qty, price: 101.5 }],
        stat: '0',
        cancelQty: 0,
        time: '2026-12-23 00:25:00',
        ...over,
    };
    meritz.orders.push(order);
    return `${order.date}-${order.no}`;
};
const position = async (quantity = 10, over: Partial<typeof schema.positions.$inferInsert> = {}) =>
    (
        await db
            .insert(schema.positions)
            .values({
                symbol: 'AAPL',
                side: 'long',
                quantity,
                avgPrice: '95.5',
                stopPrice: '60',
                broker: 'meritz',
                openedAt: new Date('2026-12-18T20:45:00Z'),
                ...over,
            })
            .returning()
    )[0]!;
const bought = (quantity: number, over: Partial<typeof schema.manualOrders.$inferInsert> = {}) =>
    db.insert(schema.manualOrders).values({
        broker: 'meritz',
        symbol: 'AAPL',
        side: 'buy',
        quantity,
        status: 'filled',
        filledQuantity: quantity,
        clientOrderId: `m-${Math.random()}`,
        createdAt: new Date('2026-12-21T16:00:00Z'),
        resolvedAt: new Date('2026-12-21T16:00:00Z'),
        ...over,
    });
const reserve = (over: Partial<typeof schema.conditionalOrders.$inferInsert> = {}) =>
    db.insert(schema.conditionalOrders).values({
        symbol: 'AAPL',
        side: 'sell',
        quantity: 5,
        condition: 'price_lte',
        triggerPrice: '80',
        broker: 'meritz',
        expiresAt: new Date('2027-01-20T21:00:00Z'),
        createdAt: new Date('2026-12-21T16:00:00Z'),
        ...over,
    });
const reconcile = async () => {
    const res = await reconcileCron(
        new Request('http://localhost/api/cron/reconcile', {
            headers: { authorization: 'Bearer test-secret' },
        }),
    );
    expect(res.status).toBe(200);
};
/** `minutes`분 뒤의 대조. */
const later = async (minutes: number) => {
    vi.setSystemTime(new Date(NOW.getTime() + minutes * 60_000));
    await reconcile();
};
/** 10분 앞의 대조. 그때 메리츠에 이만큼 있었다. */
const before = async (shares: number | Record<string, number>) => {
    holds(shares);
    await later(-10);
    vi.setSystemTime(NOW);
    ctx.mail.mockClear();
    meritz.calls = [];
};
const summaries = async () =>
    (await db.select().from(schema.cronRuns).orderBy(asc(schema.cronRuns.id))).map(
        (r) => r.summary as { held?: object; outsideSales?: string[] },
    );
const positions = async () =>
    (await db.select().from(schema.positions).orderBy(asc(schema.positions.id))).map((p) => [
        p.quantity,
        Number(p.avgPrice),
        Number(p.stopPrice),
        p.status,
    ]);
const mine = async () =>
    (await runWithBroker('meritz', () => getManualNetBySymbol(db))).get('AAPL') ?? 0;
const reservations = async () =>
    (
        await db.select().from(schema.conditionalOrders).orderBy(asc(schema.conditionalOrders.id))
    ).map((c) => c.status);
const outsideRows = async () =>
    (await db.select().from(schema.manualOrders).orderBy(asc(schema.manualOrders.id)))
        .filter((o) => o.status === 'outside')
        .map((o) => [o.brokerOrderId, o.quantity, o.filledQuantity, Number(o.filledPrice)]);
const mails = () => ctx.mail.mock.calls as unknown as Array<[string, string]>;
const SETTLED = '증권사 앱에서 판 주식을 장부에 반영했습니다';
const SPLIT = {
    symbol: 'AAPL',
    splitDate: '2026-12-22',
    numerator: '10',
    denominator: '1',
    shareFactor: '10',
    effectiveAt: new Date('2026-12-22T01:00:00Z'),
    detail: {},
    settledBrokers: ['meritz'],
};

/** 실제 주문 API로 낸다. 메리츠가 낸 자리에서 모두 체결하고 보유까지 바꾼다. */
const order = async (side: 'buy' | 'sell', quantity: number, limitPrice?: number) => {
    const now = new Date();
    const kst = new Date(now.getTime() + 9 * 3_600_000).toISOString();
    meritz.today = kst.slice(0, 10).replaceAll('-', '');
    meritz.onOrder = (o) => {
        o.date = meritz.today;
        o.time = kst.slice(0, 19).replace('T', ' ');
        o.fills.push({ qty: o.qty, price: limitPrice ?? 100 });
        const held = Number(meritz.holdings[0]?.qty ?? 0);
        holds(held + (side === 'buy' ? o.qty : -o.qty));
    };
    const res = await ordersPOST(
        new Request('http://localhost/api/orders', {
            method: 'POST',
            body: JSON.stringify({ broker: 'meritz', symbol: 'AAPL', side, quantity, limitPrice }),
        }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const at = (iso: string) => vi.setSystemTime(new Date(iso));
/** 보유 조회에 "조회할 자료 없음"이 `times`번 온다. 그다음부터는 정상이다. */
const emptyHoldings = (times = 1) => {
    let left = times;
    msw.use(
        http.get(`${BASE}/accounts/v1/me/overseas/holdings`, () =>
            left-- > 0
                ? HttpResponse.json({ data: [], rsp_cd: '5820', rsp_msg: '없음' })
                : undefined,
        ),
    );
};

describe('봇의 주식을 증권사 앱에서 팔았을 때', () => {
    it('일부를 팔았으면 포지션을 그만큼 줄인다. 평단과 손절가는 그대로다. 한 번만 하고, 메일도 한 통이다', async () => {
        await position(10);
        await before(10);
        const id = outside(3);
        holds(7);
        await reconcile();
        await later(10);
        expect(await positions()).toEqual([[7, 95.5, 60, 'open']]);
        expect(await outsideRows()).toEqual([[id, 3, 0, 101.5]]);
        // 내역에는 판 때로 남는다.
        expect((await db.select().from(schema.manualOrders))[0]!.createdAt).toEqual(
            new Date('2026-12-22T15:25:00Z'),
        );
        const line = 'AAPL: 봇 포지션 10주 → 7주 (실현 손익에는 넣지 않음)';
        expect(mails()).toEqual([[SETTLED, line]]);
        const held = (quantity: number) => ({
            AAPL: { quantity, avgPrice: 247.1084, ledger: quantity },
        });
        expect(await summaries()).toMatchObject([
            { held: held(10) },
            { held: held(7), outsideSales: [line] },
            { held: held(7) },
        ]);
        expect(await db.select().from(schema.trades)).toEqual([]);
    });

    it('다 팔았으면 닫는다. 봇은 오늘 그 종목을 다시 사지 않는다', async () => {
        await position(10);
        await before(10);
        outside(4);
        outside(6);
        holds(0);
        await reconcile();
        expect(await positions()).toEqual([[10, 95.5, 60, 'closed']]);
        expect((await summaries()).at(-1)!.held).toEqual({});
        const today = new Date('2026-12-22T05:00:00Z');
        const sold = (broker: string, since: Date) =>
            runWithBroker(broker, () => getSymbolsSoldSince(db, since));
        expect([...(await sold('meritz', today))]).toEqual(['AAPL']);
        expect((await sold('toss', today)).size).toBe(0);
        expect((await sold('meritz', new Date('2026-12-23T05:00:00Z'))).size).toBe(0);
    });

    it('나눠 체결된 뒤 취소한 것, 정정한 것도 판 만큼 센다', async () => {
        await position(10);
        await before(10);
        outside(8, { fills: [{ qty: 2, price: 100 }], cancelQty: 6, cancelNo: 900 });
        outside(5, { amendOf: 499, limit: 101 });
        holds(3);
        await reconcile();
        expect(await positions()).toEqual([[3, 95.5, 60, 'open']]);
    });

    it('worst: 걸어 둔 지정가가 몇 시간에 걸쳐 나눠 체결돼도 그때마다 맞춘다', async () => {
        await position(7);
        await bought(5);
        await before(12);
        // 체결 시각은 처음 체결된 때로 온다고 본다.
        const id = outside(12, { limit: 101, fills: [{ qty: 3, price: 101 }] });
        holds(9);
        await reconcile();
        expect([(await positions())[0]![0], await mine()]).toEqual([7, 2]);
        meritz.orders[0]!.fills.push({ qty: 4, price: 102 });
        holds(5);
        await later(120);
        expect([(await positions())[0]![0], await mine()]).toEqual([5, 0]);
        await reserve({ createdAt: new Date('2026-12-22T17:00:00Z') });
        meritz.orders[0]!.fills.push({ qty: 5, price: 103 });
        holds(0);
        await later(240);
        expect((await positions())[0]![3]).toBe('closed');
        // 주문 하나는 한 줄이다. 12주 가운데 5주가 내 몫이었다.
        const rows = await outsideRows();
        expect(rows.map((r) => r.slice(0, 3))).toEqual([[id, 12, 5]]);
        expect(rows[0]![3]).toBeCloseTo(102.17, 2);
        // 내 몫이 줄어든 때는 알게 된 때다. 산 것보다 앞에 놓이면 셈에서 빠진다.
        const [row] = await db
            .select()
            .from(schema.manualOrders)
            .where(eq(schema.manualOrders.status, 'outside'));
        expect(row.fills.map((f) => [f.quantity, f.seen])).toEqual([
            [3, 3],
            [2, 7],
            [0, 12],
        ]);
        // 처음 체결된 뒤에 건 손절도, 끝까지 다 팔렸으면 주인이 없다.
        expect(await reservations()).toEqual(['canceled']);
    });

    it('worst: 보유가 체결을 나눠서 따라와도 끝까지 맞춘다. 주문은 8주 체결인데 보유는 아직 3주만 줄었다', async () => {
        await position(10);
        await before(10);
        const id = outside(8);
        holds(7);
        await reconcile();
        expect((await positions())[0]![0]).toBe(7);
        holds(2);
        await later(10);
        expect((await positions())[0]![0]).toBe(2);
        expect((await outsideRows()).map((r) => r.slice(0, 2))).toEqual([[id, 8]]);
    });

    it('소수로 판 것이 나눠서 빠져나가도 끝까지 맞춘다', async () => {
        await position(10);
        await before(10);
        outside(6, { fills: [{ qty: 5.5, price: 100 }], cancelQty: 1, cancelNo: 902 });
        holds(7.5);
        await reconcile();
        holds(4.5);
        await later(10);
        expect((await positions())[0]![0]).toBe(4);
    });

    it('worst: 앞의 대조가 분할까지 반영하고 남긴 기록이면, 그 뒤에 판 것을 바로 맞춘다', async () => {
        await position(10);
        await before(10);
        // 그 런이 시작하고 2초 뒤에 분할을 반영했고, 5초 뒤에 기록을 남기고 끝났다.
        const at = (seconds: number) => new Date(NOW.getTime() - 600_000 + seconds * 1000);
        await db.insert(schema.stockSplits).values({ ...SPLIT, appliedAt: at(2) });
        await db.update(schema.cronRuns).set({ finishedAt: at(5) });
        outside(3);
        holds(7);
        await reconcile();
        expect((await positions())[0]![0]).toBe(7);
    });

    it('worst: 주문 조회가 한 번 실패한 뒤에 판 것도 맞춘다. 보유와 장부가 어긋난 채로 적지 않는다', async () => {
        await position(10);
        await bought(5);
        await before(15);
        // 걸어 둔 지정가 매수 6주가 15:27에 체결됐다.
        meritz.orders.push({
            date: '20261223',
            no: 900,
            symbol: 'AAPL',
            exch: 'OQ',
            side: '2',
            qty: 6,
            fills: [{ qty: 6, price: 95 }],
            limit: 95,
            stat: '0',
            cancelQty: 0,
            time: '2026-12-22 23:40:00',
            filledAt: '2026-12-23 00:27:00',
        });
        await bought(6, {
            status: 'pending',
            filledQuantity: 0,
            limitPrice: '95',
            resolvedAt: null,
            brokerOrderId: '20261223-900',
            createdAt: new Date('2026-12-22T14:40:00Z'),
        });
        holds(21);
        // 딱 한 번의 장애: 15:30 대조가 그 주문의 상태를 읽지 못했다.
        let failed = 0;
        msw.use(
            http.get(`${BASE}/trading/v1/overseas/orders/today`, () => {
                failed++;
                return HttpResponse.json({ rsp_cd: 'X', rsp_msg: '점검 중' }, { status: 400 });
            }),
        );
        await reconcile();
        msw.resetHandlers();
        expect(failed).toBe(1);
        // 그 뒤로는 모두 정상이다. 15:33에 메리츠 앱에서 13주를 팔았다(내 11주와 봇 2주).
        outside(13, { time: '2026-12-23 00:33:00' });
        holds(8);
        for (const minutes of [10, 20, 30, 24 * 60, 24 * 60 + 10]) await later(minutes);
        expect({ bot: (await positions())[0]![0], me: await mine() }).toEqual({ bot: 8, me: 0 });
    });

    it('worst: 봇의 매수를 확인하지 못한 사이도 그렇다. 체결됐는데 아직 장부에 오르지 않았을 수 있다', async () => {
        await bought(5);
        await before(5);
        // 봇이 산 6주가 15:27에 체결됐는데, 15:30 대조가 그 주문의 상태를 읽지 못했다.
        const id = outside(6, { side: '2', time: '2026-12-23 00:27:00' });
        await db.insert(schema.orderTracking).values({
            idempotencyKey: 'exec-1-AAPL-buy',
            clientOrderId: 'c-1',
            symbol: 'AAPL',
            side: 'buy',
            quantity: 6,
            status: 'submitted',
            tossOrderId: id,
            submittedAt: new Date('2026-12-22T15:27:00Z'),
            broker: 'meritz',
        });
        holds(11);
        msw.use(
            http.get(`${BASE}/trading/v1/overseas/orders/today`, () =>
                HttpResponse.json({ rsp_cd: 'X', rsp_msg: '점검 중' }, { status: 400 }),
            ),
        );
        await reconcile();
        expect(await positions()).toEqual([]);
        msw.resetHandlers();
        outside(8, { time: '2026-12-23 00:33:00' });
        holds(3);
        for (const minutes of [10, 20]) await later(minutes);
        expect([(await positions())[0]![0], await mine()]).toEqual([3, 0]);
    });

    it('worst: 봇이 판 것이 보유에 한 번 늦게 나타나도, 그 앞에 앱 밖에서 판 것을 맞춘다', async () => {
        const p = await position(10);
        await before(10);
        // 15:22 메리츠 앱에서 3주. 15:27 봇의 손절이 남은 7주를 판다.
        outside(3, { time: '2026-12-23 00:22:00' });
        const id = outside(7, { time: '2026-12-23 00:27:00' });
        await db.insert(schema.orderTracking).values({
            idempotencyKey: 'exec-1-AAPL-sell',
            clientOrderId: 'c-1',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 7,
            status: 'filled',
            tossOrderId: id,
            filledPrice: '59',
            submittedAt: new Date('2026-12-22T15:27:00Z'),
            resolvedAt: new Date('2026-12-22T15:27:05Z'),
            broker: 'meritz',
        });
        await db.insert(schema.trades).values({
            symbol: 'AAPL',
            side: 'sell',
            orderType: 'market',
            quantity: 7,
            price: '59',
            executedAt: new Date('2026-12-22T15:27:05Z'),
            mode: 'auto',
            clientOrderId: 'c-1',
            broker: 'meritz',
        });
        await db.update(schema.positions).set({ quantity: 3 }).where(eq(schema.positions.id, p.id));
        // 한 번의 지연: 15:30에는 보유가 아직 10주다.
        await reconcile();
        holds(0);
        for (const minutes of [10, 20, 30]) await later(minutes);
        expect((await positions())[0]![3]).toBe('closed');
    });

    it('보유가 체결보다 한 번 늦게 따라와도 맞춘다', async () => {
        await position(10);
        await before(10);
        outside(3);
        await reconcile();
        expect((await positions())[0]![0]).toBe(10);
        holds(7);
        await later(10);
        expect((await positions())[0]![0]).toBe(7);
    });

    it('기간 내역에 당일 주문이 없어도 당일 목록에서 찾는다', async () => {
        await position(10);
        await before(10);
        outside(3);
        holds(7);
        msw.use(
            http.get(`${BASE}/trading/v1/overseas/orders/history`, () =>
                HttpResponse.json({ rsp_cd: '0000', rsp_msg: '', data: [] }),
            ),
        );
        await reconcile();
        expect((await positions())[0]![0]).toBe(7);
    });

    it('한국 낮에 판 것은 밤의 첫 대조가 맞춘다. 전날 밤에 걸어 둔 지정가여도 된다', async () => {
        await position(10);
        await before(10);
        outside(3, {
            date: '20261222',
            time: '2026-12-22 23:50:00',
            filledAt: '2026-12-23 15:00:00',
        });
        holds(7);
        meritz.today = '20261223';
        await later(22 * 60);
        expect((await positions())[0]![0]).toBe(7);
    });
});

describe('앱에서 산 주식을 증권사 앱에서 팔았을 때', () => {
    it('봇의 주식과 섞여 있으면 내 몫부터 판 것으로 본다', async () => {
        await position(10);
        await bought(5);
        await before(15);
        const first = outside(5, { time: '2026-12-23 00:22:00' });
        const second = outside(3);
        holds(7);
        await reconcile();
        expect(await positions()).toEqual([[7, 95.5, 60, 'open']]);
        expect(await mine()).toBe(0);
        // 최근 것부터 쓴다. 8주 가운데 5주가 내 몫이다.
        expect(await outsideRows()).toEqual([
            [second, 3, 3, 101.5],
            [first, 5, 2, 101.5],
        ]);
        expect(mails()).toEqual([
            [
                SETTLED,
                'AAPL: 봇 포지션 10주 → 7주 (실현 손익에는 넣지 않음)\nAAPL: 앱에서 산 주식 5주 → 0주',
            ],
        ]);
    });

    it('앱 밖에서 산 주식이 섞여 있으면 그것부터다. 장부에 없던 주식이라 내역에만 남는다', async () => {
        await position(10);
        await bought(5);
        await before(19);
        const id = outside(6);
        holds(13);
        await reconcile();
        expect([(await positions())[0]![0], await mine()]).toEqual([10, 3]);
        expect(await outsideRows()).toEqual([[id, 6, 2, 101.5]]);
    });

    it('worst: 앱 밖에서 산 주식을 앱에서 팔고, 같은 날 증권사 앱에서도 팔았다. 앱에서 판 것은 앱 밖으로 나간 것이 아니다', async () => {
        await position(10);
        await before(15);
        await bought(5, { side: 'sell', brokerOrderId: '20261223-1', createdAt: NOW });
        outside(3);
        holds(7);
        await reconcile();
        expect((await positions())[0]![0]).toBe(7);
        expect((await summaries()).at(-1)).toMatchObject({
            held: { AAPL: { quantity: 7, ledger: 2 } },
        });
    });

    it('앱 밖에서 산 주식이 판 기록 없이 줄었으면(다른 계좌로 옮겼다) 넘어가고, 그 뒤에 판 것은 맞춘다', async () => {
        await position(10);
        await before(15);
        holds(10);
        await reconcile();
        expect(mails()).toEqual([]);
        outside(3, { time: '2026-12-23 00:35:00' });
        holds(7);
        await later(10);
        expect((await positions())[0]![0]).toBe(7);
    });

    it('worst: 앱 밖에서 산 주식을 보유 동기화로 봇에게 넘겨도, 그 뒤에 판 것을 맞춘다', async () => {
        await reserve();
        await before(10);
        await position(10);
        await reconcile();
        expect(await reservations()).toEqual(['active']);
        outside(4, { time: '2026-12-23 00:35:00' });
        holds(6);
        await later(10);
        expect((await positions())[0]![0]).toBe(6);
    });

    it.each(['auto', 'dry_run'])(
        '남은 만큼은 손절도 남는다. 다 팔면 손절과 익절을 취소한다 (%s)',
        async (value) => {
            await mode(value);
            await bought(50);
            await reserve({ quantity: 50, groupId: 'pair-0001' });
            await reserve({
                quantity: 50,
                groupId: 'pair-0001',
                condition: 'price_gte',
                triggerPrice: '120',
            });
            await reserve({ side: 'buy', triggerPrice: '70' });
            await before(50);
            outside(30);
            holds(20);
            await reconcile();
            expect(await mine()).toBe(20);
            expect(await reservations()).toEqual(['active', 'active', 'active']);
            outside(20, { time: '2026-12-23 00:35:00' });
            holds(0);
            await later(10);
            expect(await mine()).toBe(0);
            // 매수 예약은 그대로다.
            expect(await reservations()).toEqual(['canceled', 'canceled', 'active']);
            expect(mails().map(([, body]) => body)).toEqual([
                'AAPL: 앱에서 산 주식 50주 → 20주',
                'AAPL: 앱에서 산 주식 20주 → 0주\nAAPL: 남은 손절, 익절 2건 취소',
            ]);
        },
    );

    it('dry_run의 모의 포지션은 계좌에 없다. 내 것을 다 팔아도 줄이지 않고, 불일치로 알리지도 않는다', async () => {
        await mode('dry_run');
        await position(10);
        await bought(5);
        await before(15);
        outside(15);
        holds(0);
        await reconcile();
        expect([await positions(), await mine()]).toEqual([[[10, 95.5, 60, 'open']], 0]);
        expect(mails().map(([title]) => title)).toEqual([SETTLED]);
    });

    it('worst: 다 판 직후에 봇이 같은 종목을 사도, 판 것은 내 몫이다', async () => {
        await bought(5);
        await reserve();
        await before(5);
        outside(5, { time: '2026-12-23 00:22:00' });
        await position(10, { openedAt: new Date('2026-12-22T15:24:00Z') });
        holds(10);
        await reconcile();
        expect([(await positions())[0]![0], await mine()]).toEqual([10, 0]);
        expect(await reservations()).toEqual(['canceled']);
    });

    it('worst: 판 뒤에 앱에서 바로 다시 샀으면, 산 주식이 보유에 보일 때까지 기다렸다가 판 만큼만 줄인다', async () => {
        await bought(5);
        await before(5);
        outside(5, { time: '2026-12-23 00:22:00' });
        await bought(5, { createdAt: new Date('2026-12-22T15:29:00Z'), resolvedAt: NOW });
        holds(0);
        await reconcile();
        expect(await mine()).toBe(10);
        holds(5);
        await later(10);
        expect(await mine()).toBe(5);
    });

    it('worst: 한국 아침에 봇의 주식을 팔고 낮에 앱에서 샀다. 판 것은 봇의 것이고, 산 것은 내 것이다', async () => {
        // 22일의 마지막 대조(16:50 ET)까지 봇 10주.
        await position(10);
        holds(10);
        at('2026-12-22T21:50:00Z');
        await reconcile();
        ctx.mail.mockClear();
        // 08:00 KST(애프터장): 메리츠 앱에서 4주를 판다.
        outside(4, { time: '2026-12-23 08:00:00', date: '20261223' });
        holds(6);
        // 14:00 KST: 이 앱에서 내 것으로 4주를 산다.
        at('2026-12-23T05:00:00Z');
        expect((await order('buy', 4, 101)).status).toBe(200);
        // 22:00 KST: 밤의 첫 대조.
        at('2026-12-23T13:00:00Z');
        await reconcile();
        at('2026-12-23T13:10:00Z');
        await reconcile();
        const held = Number(meritz.holdings[0]!.qty);
        const [bot, me] = [(await positions())[0]![0] as number, await mine()];
        expect(held).toBe(10);
        expect({ bot, me, sum: bot + me }).toEqual({ bot: 6, me: 4, sum: held });
    });

    it('worst: 10분 안에 팔고 앱에서 산 것도 그렇다. 새로 산 주식에 건 손절이 제대로 나간다', async () => {
        await position(10);
        await before(10);
        // 15:22 UTC 메리츠 앱에서 4주 매도, 15:25 이 앱에서 4주 매수, 15:26 손절.
        outside(4, { time: '2026-12-23 00:22:00' });
        holds(6);
        at('2026-12-22T15:25:00Z');
        expect((await order('buy', 4)).status).toBe(200);
        await reserve({ quantity: 4, createdAt: new Date('2026-12-22T15:26:00Z') });
        vi.setSystemTime(NOW);
        await reconcile();
        ctx.price = 79;
        at('2026-12-22T15:41:00Z');
        await conditionsCron(
            new Request('http://localhost/api/cron/conditions', {
                headers: { authorization: 'Bearer test-secret' },
            }),
        );
        const [row] = await db.select().from(schema.conditionalOrders);
        expect([(await positions())[0]![0], await mine()]).toEqual([6, 0]);
        expect(row!.status).toBe('triggered');
    });

    it('판 뒤에 앱에서도 팔아 내 몫이 줄었으면, 남은 만큼까지만 내 것이다', async () => {
        await position(10);
        await bought(5);
        await before(15);
        outside(3, { time: '2026-12-23 00:22:00' });
        await bought(4, {
            side: 'sell',
            brokerOrderId: '20261223-1',
            createdAt: new Date('2026-12-22T15:25:00Z'),
        });
        holds(8);
        await reconcile();
        expect([(await positions())[0]![0], await mine()]).toEqual([8, 0]);
    });

    it('체결 시각을 모르면 산 것보다 먼저 판 것인지 가리지 못한다. 내 몫부터 판 것으로 본다', async () => {
        await position(10);
        await before(10);
        msw.use(
            http.get(`${BASE}/trading/v1/overseas/orders/history`, () =>
                HttpResponse.json({ rsp_cd: '0000', rsp_msg: '', data: [] }),
            ),
        );
        outside(4, { time: '2026-12-23 00:21:00' });
        await bought(4, { createdAt: new Date('2026-12-22T15:24:00Z') });
        await reconcile();
        expect([(await positions())[0]![0], await mine()]).toEqual([10, 0]);
    });

    it('앱에서 팔고 증권사 앱에서 더 샀으면 한 번만 기다린다. 그 뒤에 판 것을 놓치지 않는다', async () => {
        await bought(5);
        await before(10);
        await bought(5, { side: 'sell', brokerOrderId: '20261223-1', createdAt: NOW });
        outside(8, { side: '2' });
        holds(13);
        await reconcile();
        await later(10);
        const id = outside(3, { time: '2026-12-23 00:45:00' });
        holds(10);
        await later(20);
        expect((await outsideRows()).map((r) => r.slice(0, 3))).toEqual([[id, 3, 0]]);
    });

    it('worst: 증권사의 시계가 몇 초 앞서 산 것보다 먼저 판 것으로 보여도, 봇의 주식이 없으면 내 것이다', async () => {
        await before({ IBM: 1 });
        await bought(4, { createdAt: new Date('2026-12-22T15:25:03Z') });
        await reserve({ createdAt: new Date('2026-12-22T15:24:00Z') });
        outside(4);
        await reconcile();
        expect([await mine(), await reservations()]).toEqual([0, ['canceled']]);
        await later(10);
        expect((await summaries()).at(-1)!.held).toMatchObject({ IBM: { quantity: 1 } });
        expect((await summaries()).at(-1)!.held).not.toHaveProperty('AAPL');
    });

    it('소수 주를 팔아 1주가 깨졌으면 그 1주를 뺀다', async () => {
        await bought(5);
        await before(5.4);
        outside(0.9, { fills: [{ qty: 0.9, price: 100 }] });
        holds(4.5);
        await reconcile();
        expect(await mine()).toBe(4);
        expect((await outsideRows()).map((r) => r.slice(1, 3))).toEqual([[1, 1]]);
    });
});

describe('증권사 앱에서 사고 앱에서 손절만 건 주식', () => {
    it('증권사 앱에서 다 팔면 손절을 취소한다. 내 주식만 판 것이면 봇의 포지션은 그대로다', async () => {
        await position(10);
        await reserve();
        await before(30);
        outside(20);
        holds(10);
        await reconcile();
        expect(await positions()).toEqual([[10, 95.5, 60, 'open']]);
        expect(await reservations()).toEqual(['canceled']);
        expect(mails()).toEqual([[SETTLED, 'AAPL: 남은 손절, 익절 1건 취소']]);
    });

    it('판 적이 없으면 두고(사기 전에 미리 건 손절), 판 뒤에 새로 건 것도 둔다', async () => {
        await reserve();
        await before(0);
        outside(20, { fills: [], cancelQty: 20, cancelNo: 901 });
        await reconcile();
        expect(await reservations()).toEqual(['active']);
        await db.delete(schema.conditionalOrders);
        await db.delete(schema.cronRuns);
        await before(20);
        outside(20);
        holds(0);
        await reserve({ createdAt: new Date('2026-12-22T15:27:00Z') });
        await reconcile();
        expect(await reservations()).toEqual(['active']);
        expect(mails()).toEqual([]);
    });

    it.each([
        ['체결 시각이 있다', { filledAt: '2026-12-23 00:25:00' }],
        // 메리츠의 당일 목록에는 체결 시각이 없다. 앞의 대조 때까지는 체결되지 않은 것이다.
        ['체결 시각을 모른다', { noHistory: true }],
    ])(
        '전날 밤 걸어 둔 지정가가 체결됐으면, 그 사이에 건 손절도 취소한다: %s',
        async (_name, { noHistory, ...over }: { noHistory?: boolean; filledAt?: string }) => {
            outside(20, { limit: 120, time: '2026-12-22 23:30:00', fills: [], ...over });
            await reserve({ createdAt: new Date('2026-12-22T15:15:00Z') });
            if (noHistory) {
                msw.use(
                    http.get(`${BASE}/trading/v1/overseas/orders/history`, () =>
                        HttpResponse.json({ rsp_cd: '0000', rsp_msg: '', data: [] }),
                    ),
                );
            }
            await before(20);
            meritz.orders[0]!.fills.push({ qty: 20, price: 120 });
            holds(0);
            await reconcile();
            expect(await reservations()).toEqual(['canceled']);
            const [row] = await db.select().from(schema.manualOrders);
            const at = noHistory ? '2026-12-22T15:20:00Z' : '2026-12-22T15:25:00Z';
            expect(row!.createdAt).toEqual(new Date(at));
        },
    );

    it('worst: 보유는 비었는데 매도가 목록에 아직 없으면, 목록에 보일 때까지 다시 본다', async () => {
        await reserve();
        await before(20);
        holds(0);
        await reconcile();
        expect(await reservations()).toEqual(['active']);
        outside(20);
        await later(10);
        expect(await reservations()).toEqual(['canceled']);
    });

    it('worst: 취소하지 못했으면 아무것도 바꾸지 않고, 다음 런이 처음부터 다시 한다', async () => {
        await position(10);
        await bought(20);
        await reserve();
        await before(30);
        outside(25);
        holds(5);
        ctx.cancelDown = true;
        await reconcile();
        expect([(await positions())[0]![0], await mine(), await reservations()]).toEqual([
            10,
            20,
            ['active'],
        ]);
        expect(await outsideRows()).toEqual([]);
        ctx.cancelDown = false;
        await later(10);
        expect([(await positions())[0]![0], await mine(), await reservations()]).toEqual([
            5,
            0,
            ['canceled'],
        ]);
    });
});

describe('확실하지 않으면 고치지 않고 지금까지처럼 알린다', () => {
    const untouched = async () => {
        expect(await positions()).toEqual([[10, 95.5, 60, 'open']]);
        expect(await outsideRows()).toEqual([]);
        // Redis가 없는 시험에서는 런마다 보낸다. 운영에서는 하루 한 통이다.
        expect(new Set(mails().map(([title]) => title))).toEqual(
            new Set(['보유 정합성 불일치 (1건)']),
        );
    };

    it('worst: 보유 조회가 비어 와도(점검, 장애) 봇의 포지션을 닫지 않는다. 다시 읽히면 그만이다', async () => {
        await position(10);
        await before(10);
        holds(0);
        await reconcile();
        await later(10);
        await untouched();
        holds(10);
        await later(20);
        expect((await summaries()).at(-1)).toMatchObject({
            held: { AAPL: { quantity: 10, ledger: 10 } },
        });
        await untouched();
    });

    it('worst: 10주를 팔고 바로 도로 산 대조에서 보유가 한 번 비어 와도, 있는 주식의 손절을 취소하지 않는다', async () => {
        await reserve({ quantity: 10 });
        await before(10);
        outside(10, { time: '2026-12-23 00:21:00' });
        outside(10, { side: '2', time: '2026-12-23 00:24:00' });
        emptyHoldings();
        await reconcile();
        await later(10);
        expect(await reservations()).toEqual(['active']);
    });

    it.each([
        ['매도 가능 수량은 제대로 왔다', 2, '10'],
        ['걸어 둔 매도에 묶여 매도 가능 수량이 0이다', 1, '0'],
    ])(
        'worst: 고치기 직전에 보유와 매도 가능 수량을 함께 묻고, 많은 쪽을 믿는다: %s',
        async (_name, empty, sellable) => {
            await reserve({ quantity: 10 });
            await before(10);
            meritz.holdings[0]!.sellable = sellable;
            outside(10, { time: '2026-12-23 00:21:00' });
            outside(10, { side: '2', time: '2026-12-23 00:24:00' });
            emptyHoldings(empty);
            await reconcile();
            expect(await reservations()).toEqual(['active']);
        },
    );

    it('worst: 두 번 사고판 대조에서 보유가 한 번 비어 와도, 봇의 포지션을 닫지 않는다', async () => {
        await position(3);
        await reserve({ quantity: 10 });
        await before(13);
        for (const time of ['00:21:00', '00:25:00']) {
            outside(10, { time: `2026-12-23 ${time}` });
            outside(10, { side: '2', time: `2026-12-23 ${time}` });
        }
        emptyHoldings();
        await reconcile();
        await later(10);
        expect([await positions(), await reservations()]).toEqual([
            [[3, 95.5, 60, 'open']],
            ['active'],
        ]);
    });

    it('worst: 판 만큼 앱에서 도로 샀으면 그 매도는 쓴 것이다. 뒤의 빈 조회가 손절을 취소하지 않는다', async () => {
        // 메리츠 앱에서 산 20주를 메리츠 앱에서 팔고, 바로 이 앱에서 20주를 다시 샀다.
        await before(20);
        outside(20, { time: '2026-12-23 00:22:00' });
        holds(0);
        at('2026-12-22T15:24:00Z');
        expect((await order('buy', 20)).status).toBe(200);
        await reserve({ quantity: 20, createdAt: new Date('2026-12-22T15:25:00Z') });
        vi.setSystemTime(NOW);
        await reconcile();
        expect([await mine(), await reservations()]).toEqual([20, ['active']]);
        emptyHoldings();
        await later(10);
        await later(20);
        expect([await mine(), await reservations()]).toEqual([20, ['active']]);
    });

    it('worst: 내 주식을 판 직후 봇이 같은 수량을 샀다. 뒤의 빈 조회가 봇의 포지션을 닫지 않는다', async () => {
        await before(5);
        outside(5, { time: '2026-12-23 00:22:00' });
        await position(5, { openedAt: new Date('2026-12-22T15:27:00Z') });
        holds(5);
        await reconcile();
        emptyHoldings();
        await later(10);
        await later(20);
        expect(await positions()).toEqual([[5, 95.5, 60, 'open']]);
    });

    it('worst: 체결 시각을 모르는 매도가 종일 남아 있어도, 빈 조회 한 번에 봇의 포지션을 닫지 않는다', async () => {
        msw.use(
            http.get(`${BASE}/trading/v1/overseas/orders/history`, () =>
                HttpResponse.json({ rsp_cd: '0000', rsp_msg: '', data: [] }),
            ),
        );
        // 봇 3주와 메리츠 앱에서 산 10주. 10주를 두 번 팔고 두 번 도로 샀다.
        await position(3);
        await before(13);
        for (const time of ['00:21:00', '00:25:00']) {
            outside(10, { time: `2026-12-23 ${time}` });
            outside(10, { side: '2', time: `2026-12-23 ${time}` });
        }
        for (const minutes of [0, 10, 60, 110]) await later(minutes);
        expect((await positions())[0]![3]).toBe('open');
        emptyHoldings();
        await later(120);
        await later(130);
        expect(await positions()).toEqual([[3, 95.5, 60, 'open']]);
    });

    it('worst: 그 직전에 앱 밖에서 산 같은 종목을 팔았어도 닫지 않는다. 그 매도는 이미 쓴 것이다', async () => {
        await position(3);
        await before(8);
        outside(5);
        holds(3);
        await reconcile();
        holds(0);
        await later(10);
        await later(20);
        expect(await positions()).toEqual([[3, 95.5, 60, 'open']]);
        expect((await outsideRows()).map((r) => r.slice(1, 3))).toEqual([[5, 0]]);
    });

    it('worst: 판 만큼 앱 밖에서 다시 사서 티가 나지 않은 매도도, 한참 뒤의 빈 조회에 쓰지 않는다', async () => {
        await position(10);
        await before(10);
        outside(10);
        outside(10, { side: '2' });
        for (const minutes of [0, 10, 20, 30]) await later(minutes);
        holds(0);
        await later(40);
        await untouched();
    });

    it('worst: 판 뒤 일부를 앱 밖에서 다시 샀다. 티가 나지 않은 나머지도 한참 뒤의 빈 조회에 쓰지 않는다', async () => {
        await position(10);
        await before(10);
        outside(10);
        outside(4, { side: '2' });
        holds(4);
        for (const minutes of [0, 10, 20, 30]) await later(minutes);
        expect((await positions())[0]![0]).toBe(4);
        holds(0);
        await later(40);
        expect(await positions()).toEqual([[4, 95.5, 60, 'open']]);
    });

    it.each(['봇', '수동'])(
        'worst: 목록을 읽는 사이에 앱이 낸 매도(%s)는 번호를 적기 전이라 앱 밖의 것처럼 보인다. 결말이 날 때까지 둔다',
        async (who) => {
            await position(10);
            await before(10);
            outside(3);
            holds(7);
            const submit = async () => {
                if (who === '수동') {
                    return bought(3, {
                        side: 'sell',
                        status: 'submitted',
                        filledQuantity: 0,
                        resolvedAt: null,
                    });
                }
                return db.insert(schema.orderTracking).values({
                    idempotencyKey: 'exec-2-AAPL-sell',
                    symbol: 'AAPL',
                    side: 'sell',
                    quantity: 3,
                    status: 'submitted',
                    submittedAt: NOW,
                    broker: 'meritz',
                });
            };
            let sent = false;
            msw.use(
                http.get(`${BASE}/trading/v1/overseas/orders/history`, async () => {
                    if (!sent) await submit();
                    sent = true;
                }),
            );
            await reconcile();
            await untouched();
        },
    );

    it('worst: 목록을 읽는 사이에 포지션이 바뀌었으면 덮지 않는다', async () => {
        await position(10);
        await before(10);
        outside(3);
        holds(7);
        msw.use(
            http.get(`${BASE}/trading/v1/overseas/orders/history`, async () => {
                await db.update(schema.positions).set({ quantity: 8 });
            }),
        );
        await reconcile();
        expect((await positions())[0]![0]).toBe(8);
        expect(await outsideRows()).toEqual([]);
    });

    it('worst: 앞의 대조에 없던 종목도 넘겨받은 때를 기억한다. 한 시간 뒤에 목록이 읽혀도 맞춘다', async () => {
        await before({ IBM: 1 });
        await bought(10, { createdAt: new Date('2026-12-22T15:21:00Z') });
        await reserve({ createdAt: new Date('2026-12-22T15:22:00Z') });
        outside(10);
        holds({ IBM: 1 });
        msw.use(
            http.get(`${BASE}/trading/v1/overseas/orders/history`, () =>
                HttpResponse.json({ rsp_cd: 'X', rsp_msg: '점검 중' }, { status: 400 }),
            ),
        );
        for (const minutes of [0, 20, 40]) await later(minutes);
        expect(await mine()).toBe(10);
        msw.resetHandlers();
        await later(60);
        expect([await mine(), await reservations()]).toEqual([0, ['canceled']]);
    });

    it.each([
        ['판 수량이 모자란 수량보다 적다', () => void outside(3)],
        ['산 주문이다', () => void outside(10, { side: '2' })],
        ['체결되지 않았다', () => void outside(10, { fills: [] })],
        ['다른 종목이다', () => void outside(10, { symbol: 'IBM' })],
        [
            '앞의 대조보다 한참 전에 판 것이다',
            () => void outside(10, { time: '2026-12-22 23:45:00' }),
        ],
    ])('%s', async (_name, arrange) => {
        await position(10);
        await before(10);
        arrange();
        holds(4);
        await reconcile();
        await untouched();
        // 고칠 때까지 같은 차이를 다시 본다. 앞의 기록과 그 시각을 그대로 넘긴다.
        const then = { quantity: 10, ledger: 10, at: '2026-12-22T15:20:00.000Z' };
        expect((await summaries()).at(-1)).toMatchObject({ held: { AAPL: then } });
        await later(40);
        outside(6, { time: '2026-12-23 00:28:00' });
        await later(80);
        expect((await positions())[0]![0]).toBe(4);
    });

    it.each(['봇', '수동'])('앱이 낸 매도(%s)는 앱 밖에서 판 것이 아니다', async (who) => {
        await position(10);
        await before(10);
        const id = outside(6);
        await (who === '봇'
            ? db.insert(schema.orderTracking).values({
                  idempotencyKey: 'exec-1-AAPL-sell',
                  symbol: 'AAPL',
                  side: 'sell',
                  quantity: 6,
                  status: 'canceled',
                  tossOrderId: id,
                  broker: 'meritz',
              })
            : bought(6, { side: 'sell', brokerOrderId: id }));
        holds(4);
        await reconcile();
        await untouched();
    });

    it('앞의 대조 때 이미 모자라던 것은 두고, 그 뒤에 판 만큼만 줄인다', async () => {
        await position(10);
        await before(7);
        outside(2);
        holds(5);
        await reconcile();
        expect(await positions()).toEqual([[8, 95.5, 60, 'open']]);
        expect(mails().map(([title]) => title)).toEqual([SETTLED, '보유 정합성 불일치 (1건)']);
    });

    it('견줄 대조가 없거나 이레가 넘었으면 지금부터 센다', async () => {
        await position(10);
        outside(6);
        holds(4);
        await reconcile();
        await untouched();
        await db.delete(schema.cronRuns);
        holds(10);
        await later(-8 * 24 * 60);
        ctx.mail.mockClear();
        holds(4);
        await later(0);
        await untouched();
    });

    it('그사이 분할을 반영했으면 두 기록의 기준이 다르다', async () => {
        await position(10);
        await before(10);
        outside(6);
        holds(4);
        const appliedAt = new Date('2026-12-22T15:22:00Z');
        await db.insert(schema.stockSplits).values({ ...SPLIT, appliedAt });
        await reconcile();
        await untouched();
    });

    it('증권사가 분할을 아직 반영하지 않은 동안 판 옛 1주를 새 1주로 빼지 않는다', async () => {
        await position(30, { avgPrice: '9.55', stopPrice: '6' });
        await db.insert(schema.cronRuns).values({
            runId: 'reconcile-mon',
            cronType: 'reconcile',
            status: 'completed',
            broker: 'meritz',
            startedAt: new Date('2026-12-21T21:50:00Z'),
            summary: { held: { AAPL: { quantity: 3, avgPrice: 247.1084, ledger: 3 } } },
        });
        const appliedAt = new Date('2026-12-22T14:31:00Z');
        await db.insert(schema.stockSplits).values({ ...SPLIT, settledBrokers: [], appliedAt });
        await before(3);
        outside(1);
        holds(2);
        await reconcile();
        expect((await positions())[0]![0]).toBe(30);
        expect(mails()).toEqual([]);
    });

    it('결말이 나지 않은 봇의 주문이 있으면 그 매도일 수 있다. 결말이 나면 맞춘다', async () => {
        await position(10);
        await before(10);
        outside(6);
        holds(4);
        await db.insert(schema.orderTracking).values({
            idempotencyKey: 'exec-1-AAPL-sell',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 6,
            status: 'needs_review',
            submittedAt: new Date('2026-12-22T14:45:00Z'),
            broker: 'meritz',
        });
        await reconcile();
        await untouched();
        await db.update(schema.orderTracking).set({ status: 'canceled' });
        await later(10);
        expect((await positions())[0]![0]).toBe(4);
    });

    it('수동 주문의 결말을 모르면 그 종목은 두고, 다른 종목은 맞춘다', async () => {
        await position(10);
        await position(10, { symbol: 'MSFT' });
        await before({ AAPL: 10, MSFT: 10 });
        outside(6);
        outside(6, { symbol: 'MSFT' });
        holds({ AAPL: 4, MSFT: 4 });
        // 방금 낸 매도다. 주문 번호를 아직 받지 못해 나갔는지 모른다.
        await bought(6, {
            side: 'sell',
            status: 'submitted',
            filledQuantity: 0,
            createdAt: new Date(NOW.getTime() - 60_000),
            resolvedAt: null,
        });
        await reconcile();
        expect((await positions()).map(([quantity]) => quantity)).toEqual([10, 4]);
    });

    it('매매 크론이 돌고 있으면 다음 런이 한다', async () => {
        await position(10);
        await before(10);
        outside(3);
        holds(7);
        ctx.locked = true;
        await reconcile();
        await untouched();
        ctx.locked = false;
        await later(10);
        expect((await positions())[0]![0]).toBe(7);
    });

    it('주문 목록을 읽지 못하면 다음 런이 한다', async () => {
        await position(10);
        await before(10);
        outside(3);
        holds(7);
        msw.use(
            http.get(`${BASE}/trading/v1/overseas/orders/history`, () =>
                HttpResponse.json({ rsp_cd: 'X', rsp_msg: '점검 중' }, { status: 400 }),
            ),
        );
        await reconcile();
        await untouched();
        msw.resetHandlers();
        await later(10);
        expect((await positions())[0]![0]).toBe(7);
    });
});

describe('직접 산 주식은 봇의 것이 되지 않는다', () => {
    const sync = async (hash?: string) => {
        const url = 'http://localhost/api/positions/sync?broker=meritz';
        const res = await (hash
            ? syncPOST(new Request(url, { method: 'POST', body: JSON.stringify({ hash }) }))
            : syncGET(new Request(url)));
        expect(res.status).toBe(200);
        return (await res.json()) as { items: unknown[]; hash: string };
    };
    const botOrder = (over: Partial<typeof schema.orderTracking.$inferInsert> = {}) =>
        db.insert(schema.orderTracking).values({
            idempotencyKey: `exec-${Math.random()}`,
            symbol: 'AAPL',
            side: 'buy',
            quantity: 4,
            status: 'needs_review',
            submittedAt: new Date('2026-12-21T19:40:00Z'),
            broker: 'meritz',
            ...over,
        });

    it('worst: 봇이 가진 종목을 증권사 앱에서 더 사고, 감시 종목도 직접 샀다. 알리지도, 동기화로 봇에게 넘기지도 않는다', async () => {
        await position(10);
        await before(10);
        outside(5, { side: '2' });
        holds({ AAPL: 15, NVDA: 200 });
        await reconcile();
        expect(mails()).toEqual([]);
        const preview = await sync();
        expect(preview.items).toEqual([]);
        await sync(preview.hash);
        expect(await positions()).toEqual([[10, 95.5, 60, 'open']]);
    });

    it('worst: 봇 60주 옆에서 1주를 샀다. 매입금액이 거의 그대로여도 분할이 아니다', async () => {
        await position(60, { avgPrice: '20' });
        const holding = (qty: string, avg: string) => {
            meritz.holdings = [{ symbol: 'AAPL', exch: 'OQ', qty, sellable: qty, avg }];
        };
        holding('60', '20');
        await later(-10);
        vi.setSystemTime(NOW);
        holding('61', '20.01');
        await reconcile();
        expect(mails()).toEqual([]);
        expect((await sync()).items).toEqual([]);
    });

    it('worst: 섞인 종목이 분할됐는데 목록에 없으면 한 번 알린다', async () => {
        await position(10, { avgPrice: '100' });
        const holding = (qty: string, avg: string) => {
            meritz.holdings = [{ symbol: 'AAPL', exch: 'OQ', qty, sellable: qty, avg }];
        };
        holding('15', '83.3333');
        await later(-10);
        vi.setSystemTime(NOW);
        ctx.mail.mockClear();
        holding('150', '8.33333');
        await reconcile();
        await later(10);
        expect(mails()).toEqual([
            [
                '보유 정합성 불일치 (1건)',
                'AAPL: 매입금액은 그대로인데 15주가 150주로 바뀌었습니다. 주식 분할인지 확인하세요',
            ],
        ]);
        expect(await positions()).toEqual([[10, 100, 60, 'open']]);
    });

    it('이미 반영한 분할이면 알리지 않는다', async () => {
        await position(1, { avgPrice: '100' });
        const holding = (qty: string, avg: string) => {
            meritz.holdings = [{ symbol: 'AAPL', exch: 'OQ', qty, sellable: qty, avg }];
        };
        holding('201', '83.3333');
        await later(-10);
        vi.setSystemTime(NOW);
        ctx.mail.mockClear();
        await db.insert(schema.stockSplits).values({ ...SPLIT, appliedAt: NOW });
        await db.update(schema.positions).set({ quantity: 10, avgPrice: '10' });
        holding('2010', '8.33333');
        await reconcile();
        expect(mails()).toEqual([]);
    });

    it.each([
        ['확인 필요로 끝난 매수', {}],
        ['시간이 넘은 매수', { status: 'timeout' }],
        ['아직 결과를 모르는 매수', { status: 'error', submittedAt: NOW }],
        ['남은 주식이 있을 수 있는 매도', { side: 'sell' }],
    ])('봇이 낸 주문의 결과를 모르면 그만큼만 알린다: %s', async (_name, over) => {
        await botOrder(over);
        await before(10);
        await reconcile();
        expect(mails()).toEqual([
            [
                '보유 정합성 불일치 (1건)',
                'AAPL: 결과를 모르는 봇 주문이 있습니다. 봇 장부에 없는 주식 가운데 4주가 그 주문의 것일 수 있습니다',
            ],
        ]);
        expect(await positions()).toEqual([]);
    });

    it.each([
        ['결과를 안다', { status: 'filled' }],
        ['거절됐다', { status: 'rejected' }],
        ['다른 계좌의 것이다', { broker: 'toss' }],
        ['이레가 지났다', { submittedAt: new Date('2026-12-15T15:00:00Z') }],
    ])('알리지 않는다: %s', async (_name, over) => {
        await botOrder(over);
        await before(10);
        await reconcile();
        expect(mails()).toEqual([]);
    });
});

it('worst: 주문이 많은 계좌에서도 앞의 대조 하루 전부터만 물어본다. 이레를 다 물으면 목록이 넘쳐 읽지 못한다', async () => {
    await position(10);
    await before(10);
    outside(3);
    holds(7);
    const asked: string[] = [];
    msw.use(
        http.get(`${BASE}/trading/v1/overseas/orders/history`, ({ request }) => {
            const { searchParams } = new URL(request.url);
            asked.push([...searchParams.values()].filter((v) => /^2026/.test(v)).join(' '));
        }),
    );
    await reconcile();
    expect(asked[0]).toBe('20261221 20261223');
});

it('살피려고 증권사를 더 부르지 않는다: 앱 밖으로 빠져나간 것이 없으면 보유만 읽는다', async () => {
    await position(10);
    // 전부터 장부에만 있던 포지션이다. 불일치로 알릴 뿐, 런마다 주문 목록을 뒤지지 않는다.
    await position(5, { symbol: 'IBM' });
    await reserve();
    await before(10);
    await reconcile();
    expect(meritz.calls.map((c) => c.path).filter((p) => p.includes('/orders'))).toEqual([]);
});

it('dry_run이고 앱에서 산 주식도 예약도 없으면 계좌를 읽지 않는다', async () => {
    await mode('dry_run');
    await position(10);
    holds(0);
    await reconcile();
    expect(meritz.calls).toEqual([]);
    expect(mails()).toEqual([]);
});

it('미국 주식만 본다', async () => {
    await before(0);
    const holdings = [
        { symbol: '005930', quantity: 3, avgPrice: 70000, currency: 'KRW', marketCountry: 'KR' },
        { symbol: 'aapl', quantity: 2, avgPrice: 100, currency: 'USD', marketCountry: 'US' },
    ];
    const { held } = await runWithBroker('meritz', () =>
        settleOutsideSales(db, holdings, new Set(), NOW),
    );
    expect(held).toEqual({ AAPL: { quantity: 2, avgPrice: 100, ledger: 0 } });
});
