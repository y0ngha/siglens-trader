// @vitest-environment node
/**
 * 주식 분할을 알아보고 장부에 반영하는 일을 **실제 Postgres**(PGlite)와 실제 크론, 실제 브로커 구현체(가상 계좌, 메리츠 → MSW)로
 * 끝까지 돌린다. 가짜인 것은 시세와 분할 목록(FMP), 시계뿐이다. 분할은 2026-12-18(금)에 일어난다.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, eq } from 'drizzle-orm';
import { setupServer } from 'msw/node';
import * as schema from '../../lib/db/schema';
import type { Db } from '../../lib/db';
import type { LivePriceDetail } from '../../lib/data/live-price';
import { runWithBroker } from '../../lib/broker-context';
import { getManualNetBySymbol } from '../../lib/db/manual-orders';
import { amendConditionalOrder } from '../../lib/db/conditional-orders';
import { applyStockSplit, getPriceMarks, lastSplitAt } from '../../lib/db/stock-splits';
import { getBuyingPower, getHoldings } from '../../lib/trading/account';
import { executeBuyOrder } from '../../lib/trading/orders';
import { resetPaperAccount, splitPaperHolding } from '../../lib/trading/paper';
import {
    BASE,
    handlers,
    resetState,
    state as meritz,
} from '../../lib/trading/meritz/__tests__/mock-server';

interface Listed {
    date: string;
    numerator: number;
    denominator: number;
}
const { ctx } = vi.hoisted(() => ({
    ctx: {
        db: null as unknown,
        quotes: {} as Record<string, Partial<LivePriceDetail>>,
        splits: [] as Listed[] | Error,
        mail: vi.fn(async () => {}),
        /** 적어 둔 가격을 읽지 못한다. */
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
        if (ctx.splits instanceof Error) throw ctx.splits;
        return ctx.splits;
    },
}));
vi.mock('../../lib/notification/dispatch', () => ({
    createEmailDispatcher: () =>
        new Proxy(
            {},
            {
                get: (_t, name) => (name === 'notifyError' ? ctx.mail : async () => {}),
            },
        ),
}));
vi.mock('../../lib/sleep', () => ({ sleep: async () => {} }));
vi.mock('../../lib/trading/_util', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    delay: async () => {},
}));

import { GET as conditionsCron } from '../cron/conditions';
import { GET as executeCron } from '../cron/execute';
import { GET as reconcileCron } from '../cron/reconcile';
import { GET as syncGET } from '../positions/sync';
import { markPrice, settleSplits, settleSplitsByHoldings } from '../_lib/stock-splits';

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
    await db
        .update(schema.config)
        .set({ value: 'auto' })
        .where(eq(schema.config.key, 'trading_mode'));
    msw.listen({ onUnhandledRequest: 'error' });
    // DB 연결의 타이머는 실제로 흘러야 한다. 시계만 바꾼다.
    vi.useFakeTimers({ toFake: ['Date'] });
}, 60_000);
afterAll(async () => {
    vi.useRealTimers();
    msw.close();
    await pool?.end();
    await socket?.stop();
    await pg?.close();
});

/** ET 시각. 12월은 UTC−5다. */
const et = (day: string, time: string) => new Date(`2026-12-${day}T${time}:00-05:00`);
const clock = (day: string, time: string) => {
    const now = et(day, time);
    vi.setSystemTime(now);
    return now;
};
/** 지금 체결된 시세. */
const quote = (price: number, previousClose = price): Partial<LivePriceDetail> => ({
    price,
    at: Date.now(),
    previousClose,
});
const TEN_FOR_ONE = { date: '2026-12-18', numerator: 10, denominator: 1 };
const ONE_FOR_TEN = { date: '2026-12-18', numerator: 1, denominator: 10 };

const settle = (price: number, previousClose?: number) =>
    settleSplits(
        db,
        new Map([['AAPL', quote(price, previousClose) as LivePriceDetail]]),
        new Date(),
    );
/** 목요일 마감 2분 전에 이 가격을 봤다. */
const seenThursday = async (price: number) => {
    clock('17', '15:58');
    await settle(price);
};
const position = async (over: Partial<typeof schema.positions.$inferInsert> = {}) =>
    (
        await db
            .insert(schema.positions)
            .values({
                symbol: 'AAPL',
                side: 'long',
                quantity: 3,
                avgPrice: '980',
                stopPrice: '800',
                broker: 'paper',
                openedAt: et('15', '15:45'),
                ...over,
            })
            .returning()
    )[0]!;
const reserve = async (over: Partial<typeof schema.conditionalOrders.$inferInsert> = {}) =>
    (
        await db
            .insert(schema.conditionalOrders)
            .values({
                symbol: 'AAPL',
                side: 'sell',
                quantity: 5,
                condition: 'price_lte',
                triggerPrice: '900',
                broker: 'paper',
                expiresAt: et('31', '16:00'),
                createdAt: et('16', '11:00'),
                setAt: et('16', '11:00'),
                ...over,
            })
            .returning()
    )[0]!;
const positions = async () =>
    (await db.select().from(schema.positions).orderBy(asc(schema.positions.id))).map((p) => [
        p.quantity,
        Number(p.avgPrice),
        p.stopPrice == null ? null : Number(p.stopPrice),
        p.status,
    ]);
const orders = async () =>
    (
        await db.select().from(schema.conditionalOrders).orderBy(asc(schema.conditionalOrders.id))
    ).map((c) => [
        c.quantity,
        c.triggerPrice == null ? null : Number(c.triggerPrice),
        c.status,
        c.note,
    ]);
const recorded = () => db.select().from(schema.stockSplits);
const cron = (handler: (req: Request) => Promise<Response>, query = '?force=1') =>
    handler(
        new Request(`http://localhost/api/cron/x${query}`, {
            headers: { authorization: 'Bearer test-secret' },
        }),
    );

beforeEach(async () => {
    process.env.BROKER = 'paper,meritz';
    ctx.quotes = {};
    ctx.splits = [];
    ctx.mail.mockClear();
    ctx.marksDown = false;
    resetPaperAccount();
    resetState();
    meritz.listings = { AAPL: 'OQ' };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
    vi.restoreAllMocks();
    for (const table of [
        schema.stockSplits,
        schema.priceMarks,
        schema.conditionalOrders,
        schema.manualOrders,
        schema.trades,
        schema.positions,
        schema.orderTracking,
        schema.cronDecisions,
        schema.cronRuns,
    ]) {
        await db.delete(table);
    }
});

describe('가격으로 알아보기', () => {
    it('10:1 분할: 두 계좌의 포지션과 예약이 한 번에 새 기준이 되고, 무엇을 바꿨는지 메일로 알린다', async () => {
        await seenThursday(1000);
        await position();
        await position({ broker: 'meritz', quantity: 2, avgPrice: '1010', stopPrice: null });
        await reserve();
        await reserve({ condition: 'price_gte', triggerPrice: '1200', broker: 'meritz' });
        await reserve({ triggerPrice: null, triggerBasis: 'prev_close', triggerPct: '-5' });
        await reserve({ condition: 'at_close', triggerPrice: null, quantity: 4 });
        await reserve({ status: 'canceled' });
        await reserve({ symbol: 'MSFT', triggerPrice: '400' });

        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        const { hold, priorClose } = await settle(101, 100);

        expect(hold.size).toBe(0);
        // 어제 끝에 본 1000달러는 지금 기준으로 100달러다.
        expect([...priorClose]).toEqual([['AAPL', 100]]);
        expect(await positions()).toEqual([
            [30, 98, 80, 'open'],
            [20, 101, null, 'open'],
        ]);
        const note = '10:1 분할에 맞춰 바꿨습니다.';
        expect(await orders()).toEqual([
            [50, 90, 'active', note],
            [50, 120, 'active', note],
            [50, null, 'active', note],
            [40, null, 'active', note],
            [5, 900, 'canceled', null],
            [5, 400, 'active', null],
        ]);
        expect(await recorded()).toMatchObject([
            { symbol: 'AAPL', splitDate: '2026-12-18', shareFactor: '10' },
        ]);
        // 새 기준은 목요일 20:00(금요일의 데이장)부터다.
        expect(await lastSplitAt(db, 'AAPL')).toEqual(et('17', '20:00'));
        expect(ctx.mail).toHaveBeenCalledTimes(1);
        const [title, text] = ctx.mail.mock.calls[0] as unknown as [string, string];
        expect(title).toBe('분할 반영: AAPL 10:1 분할');
        expect(text).toContain(
            'paper 봇 포지션: 3주 → 30주, 평단 $980.00 → $98.00, 재난 손절 $800.00 → $80.00',
        );
        expect(text).toContain('meritz 봇 포지션: 2주 → 20주, 평단 $1010.00 → $101.00\n');
        expect(text).toContain('가격과 수량을 바꾼 예약: 4건');
    });

    it('한 번만 반영한다: 두 크론이 겹쳐도, 다음 틱에도, 같은 분할이 이틀에 적혀 있어도', async () => {
        await seenThursday(1000);
        await position();
        ctx.splits = [{ ...TEN_FOR_ONE, date: '2026-12-17' }, TEN_FOR_ONE];
        clock('18', '09:31');
        const both = await Promise.all([settle(101), settle(101)]);
        for (const { hold } of both) expect(hold.size).toBe(0);
        clock('18', '09:32');
        expect([...(await settle(99)).priorClose]).toEqual([['AAPL', 100]]);
        clock('21', '09:31');
        await settle(60);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
        expect(await recorded()).toHaveLength(1);
        expect(ctx.mail).toHaveBeenCalledTimes(1);
        // 하루 이르게 적힌 쪽을 골랐어도 새 기준은 목요일 20:00부터다. 목요일 장까지 옛 가격이었다.
        expect(await lastSplitAt(db, 'AAPL')).toEqual(et('17', '20:00'));
    });

    it('날짜가 며칠 다르게 적힌 같은 분할은 다시 반영하지 않는다. 몇 주 뒤의 것은 다른 분할이다', async () => {
        await position();
        const apply = (date: string) =>
            applyStockSplit(db, {
                symbol: 'AAPL',
                ...TEN_FOR_ONE,
                date,
                priceFactor: 0.1,
                shareFactor: 10,
                effectiveAt: et('17', '20:00'),
                firstOpenAt: et('18', '09:30'),
                before: 1000,
                name: '10:1 분할',
            });
        expect(await apply('2026-12-18')).not.toBeNull();
        expect(await apply('2026-12-17')).toBeNull();
        expect(await apply('2026-12-22')).toBeNull();
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
        expect(await apply('2027-01-15')).not.toBeNull();
        expect((await positions())[0]![0]).toBe(300);
    });

    it('목록에 하루 늦게 적힌 분할도 알아본다', async () => {
        clock('16', '15:58');
        await settle(1000);
        await position();
        ctx.splits = [TEN_FOR_ONE];
        clock('17', '09:31');
        await settle(101, 100);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
    });

    it('며칠 보지 못했고 날짜도 이르게 적혔으면, 마지막으로 옛 가격을 본 때부터다', async () => {
        clock('15', '15:58');
        await settle(1000);
        ctx.splits = [{ ...TEN_FOR_ONE, date: '2026-12-15' }];
        clock('18', '09:31');
        await settle(104, 103);
        expect(await lastSplitAt(db, 'AAPL')).toEqual(et('15', '15:58'));
    });

    it('1달러가 안 되는 가격은 넷째 자리까지 남긴다', async () => {
        await seenThursday(1);
        await reserve({ triggerPrice: '0.93' });
        ctx.splits = [{ date: '2026-12-18', numerator: 2, denominator: 1 }];
        clock('18', '09:31');
        await settle(0.5);
        expect((await orders())[0]!.slice(0, 2)).toEqual([10, 0.465]);
    });

    it('worst: 목록에 없으면 진짜 폭락이다. 아무것도 바꾸지 않는다', async () => {
        await seenThursday(1000);
        await position();
        await reserve();
        clock('18', '09:31');
        const { hold, priorClose } = await settle(400, 1000);
        expect(hold.size).toBe(0);
        expect(priorClose.get('AAPL')).toBe(1000);
        expect(await positions()).toEqual([[3, 980, 800, 'open']]);
        expect((await orders())[0]).toEqual([5, 900, 'active', null]);
        expect(await recorded()).toEqual([]);
    });

    it.each([
        // 사흘 전에 2:1로 나눈 종목이 오늘 35% 떨어졌다. 지난 분할로 읽으면 재난 손절이 반값으로 내려가 나가지 않는다.
        ['이미 지난 분할 뒤의 폭락은 분할이 아니다', '2026-12-16', 1000, false],
        [
            '그날 장 뒤로 적힌 분할이어도, 공급자의 전일 종가가 그대로면 분할이 아니다',
            '2026-12-17',
            1000,
            false,
        ],
        // 하루 이르게 적힌 것이면 공급자는 전일 종가까지 새 기준으로 바꿔 놓았다.
        ['하루 이르게 적힌 분할은 전일 종가가 말해 준다', '2026-12-17', 500, true],
        ['전일 종가를 모르면 분할이라고 하지 않는다', '2026-12-17', undefined, false],
        ['닷새 전으로 적힌 것은 보지 않는다', '2026-12-13', 500, false],
        ['아직 오지 않은 분할은 보지 않는다', '2026-12-21', 500, false],
    ])('worst: %s', async (_name, date, previousClose, isSplit) => {
        await seenThursday(1000);
        await position();
        ctx.splits = [{ date, numerator: 2, denominator: 1 }];
        clock('18', '09:31');
        await settleSplits(
            db,
            new Map([['AAPL', { price: 650, at: Date.now(), previousClose }]]),
            new Date(),
        );
        expect(await positions()).toEqual([
            isSplit ? [6, 490, 400, 'open'] : [3, 980, 800, 'open'],
        ]);
    });

    it('날짜가 하루 이르고 전일 종가가 아직 옛 기준이면 가릴 수 없다. 30분까지 기다리며 전일 종가가 바뀌는 것을 본다', async () => {
        await seenThursday(1000);
        await position();
        ctx.splits = [{ ...TEN_FOR_ONE, date: '2026-12-17' }];
        clock('18', '09:31');
        expect([...(await settle(101, 1000)).hold]).toEqual(['AAPL']);
        clock('18', '09:40');
        expect((await settle(102, 100)).hold.size).toBe(0);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
    });

    it('worst: 며칠 전에 나눈 종목의 폭락: 우리가 반영한 분할이면 바로, 모르는 분할이면 30분 뒤에 판단한다', async () => {
        const HALF = { date: '2026-12-16', numerator: 2, denominator: 1 };
        await seenThursday(100);
        ctx.splits = [HALF];
        clock('18', '09:31');
        expect([...(await settle(60, 100)).hold]).toEqual(['AAPL']);
        clock('18', '10:00');
        expect((await settle(60, 100)).hold.size).toBe(0);

        await db.delete(schema.priceMarks);
        clock('15', '15:58');
        await settle(200);
        clock('16', '09:31');
        await settle(100);
        await seenThursday(100);
        expect(await recorded()).toHaveLength(1);
        await db.update(schema.stockSplits).set({ appliedAt: et('16', '09:31') });
        clock('18', '09:31');
        expect((await settle(60, 100)).hold.size).toBe(0);
    });

    it('목록을 읽지 못하면 개장 뒤 30분까지 그 가격으로 판단하지 않는다. 그 뒤에는 막지 않는다', async () => {
        await seenThursday(1000);
        await position();
        ctx.splits = new Error('FMP 429');
        clock('18', '09:31');
        expect([...(await settle(101)).hold]).toEqual(['AAPL']);
        // 적어 둔 가격은 그대로라 목록이 읽히면 바로 알아본다.
        expect((await getPriceMarks(db, ['AAPL'])).get('AAPL')?.price).toBe(1000);
        clock('18', '10:00');
        expect((await settle(101)).hold.size).toBe(0);
        expect(await positions()).toEqual([[3, 980, 800, 'open']]);
    });

    it('worst: 분할은 확실한데 장부를 고치지 못했으면 그 종목은 판단하지 않고, 다음 틱에 다시 한다', async () => {
        await seenThursday(1000);
        await position();
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '10:30');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('db down'));
        expect([...(await settle(101)).hold]).toEqual(['AAPL']);
        expect((await settle(101)).hold.size).toBe(0);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
    });

    it('메일을 못 보내도 장부에는 반영된다', async () => {
        await seenThursday(1000);
        await position();
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        ctx.mail.mockRejectedValueOnce(new Error('resend down'));
        expect((await settle(101)).hold.size).toBe(0);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
    });

    it('1:10 병합: 1주가 되지 않는 포지션은 닫고 예약은 취소한다. 체결이 아니라 거래 내역에는 적지 않는다', async () => {
        await seenThursday(1);
        await position({ quantity: 25, avgPrice: '1.1', stopPrice: '0.7' });
        await position({ quantity: 9, avgPrice: '1.1', stopPrice: '0.7', broker: 'meritz' });
        await reserve({ quantity: 25, triggerPrice: '0.9' });
        await reserve({ quantity: 9, triggerPrice: '0.9' });
        ctx.splits = [ONE_FOR_TEN];
        clock('18', '09:31');
        await settle(9.4, 10);
        expect(await positions()).toEqual([
            [2, 11, 7, 'open'],
            [9, 1.1, 0.7, 'closed'],
        ]);
        expect(await orders()).toEqual([
            [2, 9, 'active', '1:10 병합에 맞춰 바꿨습니다.'],
            [9, 0.9, 'canceled', '1:10 병합 뒤 1주가 되지 않아 취소했습니다.'],
        ]);
        expect(await db.select().from(schema.trades)).toEqual([]);
        expect(ctx.mail.mock.calls[0]).toEqual([
            expect.any(String),
            expect.stringContaining('1주가 되지 않아 취소한 예약: 1건'),
        ]);
    });

    it('분사: 가격만 내리고 주식 수는 그대로다', async () => {
        await seenThursday(100);
        await position({ avgPrice: '98', stopPrice: '80' });
        await reserve({ triggerPrice: '90' });
        ctx.splits = [{ date: '2026-12-18', numerator: 6269, denominator: 5000 }];
        clock('18', '09:31');
        await settle(79);
        const [[quantity, avgPrice, stop]] = await positions();
        expect(quantity).toBe(3);
        expect(avgPrice).toBeCloseTo(98 * (5000 / 6269), 4);
        expect(stop).toBeCloseTo(80 * (5000 / 6269), 4);
        expect((await orders())[0]).toEqual([
            5,
            71.78,
            'active',
            '분사(가격 ×0.80)에 맞춰 바꿨습니다.',
        ]);
    });

    it('분할 뒤에 연 포지션은 이미 새 기준이다. 그 앞의 것만 바꾼다', async () => {
        await seenThursday(1000);
        await position({ openedAt: et('17', '20:30'), avgPrice: '101', stopPrice: '80' });
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        await settle(101);
        expect(await positions()).toEqual([[3, 101, 80, 'open']]);
        // 바뀐 것이 없으면 알리지 않는다. 반영한 분할로는 적는다.
        expect(ctx.mail).not.toHaveBeenCalled();
        expect(await recorded()).toHaveLength(1);
    });

    it.each([
        ['동기화를 했으면 손절가만', true, 98, [30, 98, 80, 'open']],
        // 평단이 분할 뒤의 가격에 가까운 것은 크게 오른 종목일 수도 있다. 동기화한 적이 없으면 옛 기준이다.
        ['동기화를 하지 않았으면 다', false, 98, [300, 9.8, 80, 'open']],
        // 증권사가 아직 바꾸기 전에 한 동기화다.
        ['동기화한 값이 옛 기준이면 다', true, 980, [300, 98, 80, 'open']],
    ])('분할 뒤 증권사 값으로 %s 바꾼다', async (_name, synced, avgPrice, expected) => {
        await seenThursday(1000);
        await position({ quantity: 30, avgPrice: String(avgPrice) });
        const run = (over: object) =>
            db.insert(schema.cronRuns).values({
                runId: `sync-${Math.random()}`,
                cronType: 'holdings_sync',
                status: 'completed',
                broker: 'paper',
                startedAt: et('18', '08:00'),
                summary: { items: [{ symbol: 'AAPL', action: 'update' }] },
                ...over,
            });
        // 다른 계좌, 다른 종목, 분할 앞의 동기화는 근거가 아니다.
        await run({ broker: 'meritz' });
        await run({ summary: { items: [{ symbol: 'MSFT' }] } });
        await run({ startedAt: et('17', '10:00') });
        if (synced) await run({});
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        await settle(101);
        expect(await positions()).toEqual([expected]);
    });

    it('며칠 보지 못한 사이의 분할도 알아본다. 그 뒤에 건 예약은 그대로다', async () => {
        clock('10', '15:58');
        await settle(1000);
        await reserve({ setAt: et('11', '11:00') });
        await reserve({ setAt: et('16', '11:00'), triggerPrice: '95', quantity: 50 });
        ctx.splits = [{ ...TEN_FOR_ONE, date: '2026-12-15' }];
        clock('18', '09:31');
        await settle(104, 103);
        expect((await orders()).map((o) => o.slice(0, 2))).toEqual([
            [50, 90],
            [50, 95],
        ]);
        expect(await lastSplitAt(db, 'AAPL')).toEqual(et('14', '20:00'));
    });

    describe('분할이 시작되고 개장하기 전에 건 예약: 걸 때 본 가격이 어느 기준인지로 가른다', () => {
        const DOUBLE = { date: '2026-12-18', numerator: 2, denominator: 1 };
        const THREE_HALVES = { date: '2026-12-18', numerator: 3, denominator: 2 };
        const TENTH = ONE_FOR_TEN;
        it.each([
            // 앱에 아직 어제 종가(100)가 보일 때 건 손절. 그대로 두면 열리자마자 나간다.
            ['옛 가격의 손절', DOUBLE, 'price_lte', 95, 47.5],
            ['새 가격의 손절', DOUBLE, 'price_lte', 47, 47],
            ['밤사이 오른 새 가격에 바짝 건 손절', DOUBLE, 'price_lte', 52, 52],
            ['옛 가격의 익절', DOUBLE, 'price_gte', 110, 55],
            // 새 가격 50에서 50% 위. 옛 가격 100에서는 걸 수 없던 값이다.
            ['새 가격에서 먼 익절', DOUBLE, 'price_gte', 75, 75],
            ['작은 분할, 옛 가격의 손절', THREE_HALVES, 'price_lte', 80, 53.33],
            ['작은 분할, 새 가격의 익절', THREE_HALVES, 'price_gte', 86, 86],
            ['병합, 옛 가격의 손절', TENTH, 'price_lte', 90, 900],
            ['병합, 새 가격의 손절', TENTH, 'price_lte', 950, 950],
            ['병합, 옛 가격의 익절', TENTH, 'price_gte', 120, 1200],
            ['병합, 새 가격의 익절', TENTH, 'price_gte', 1100, 1100],
        ])('%s', async (_name, split, condition, triggerPrice, expected) => {
            await seenThursday(100);
            const factor = split.numerator / split.denominator;
            await reserve({
                condition,
                triggerPrice: String(triggerPrice),
                quantity: 60,
                setAt: et('17', '21:00'),
            });
            ctx.splits = [split];
            clock('18', '09:31');
            await settle((100 / factor) * 1.01);
            const scaled = expected !== triggerPrice;
            expect((await orders())[0]!.slice(0, 2)).toEqual([scaled ? 60 * factor : 60, expected]);
        });

        it('밤사이 고친 예약은 고친 때를 따른다. 새 가격으로 고쳤으면 그대로 둔다', async () => {
            await seenThursday(100);
            const { id } = await reserve({ triggerPrice: '95' });
            clock('17', '21:00');
            await amendConditionalOrder(db, id, { triggerPrice: 47, quantity: 10 });
            ctx.splits = [DOUBLE];
            clock('18', '09:31');
            await settle(51);
            expect((await orders())[0]!.slice(0, 2)).toEqual([10, 47]);
        });

        it('개장한 뒤에 건 것은 값과 상관없이 새 기준이다. 가격이 없는 예약은 건드리지 않는다', async () => {
            await seenThursday(100);
            await reserve({ setAt: et('18', '09:30'), triggerPrice: '95' });
            await reserve({ setAt: et('17', '21:00'), condition: 'at_open', triggerPrice: null });
            ctx.splits = [DOUBLE];
            clock('18', '09:31');
            await settle(51);
            expect((await orders()).map((o) => o.slice(0, 2))).toEqual([
                [5, 95],
                [5, null],
            ]);
        });
    });

    it('오늘 장의 시세가 아니면 보지 않는다. 어제 종가를 오늘 가격으로 적으면 분할을 놓친다', async () => {
        await seenThursday(1000);
        clock('18', '09:31');
        const stale = { price: 1000, at: et('17', '16:00').getTime(), previousClose: 990 };
        const { hold, priorClose } = await settleSplits(
            db,
            new Map<string, Pick<LivePriceDetail, 'price' | 'at' | 'previousClose'> | null>([
                ['AAPL', stale],
                ['MSFT', null],
                ['NVDA', { price: 5, previousClose: null }],
            ]),
            new Date(),
        );
        expect([hold.size, priorClose.size]).toEqual([0, 0]);
        const marks = await getPriceMarks(db, ['AAPL', 'MSFT', 'NVDA']);
        expect([...marks.keys()]).toEqual(['AAPL']);
        expect(marks.get('AAPL')!.at).toEqual(et('17', '15:58'));
    });

    it.each([
        ['어제 시각', et('17', '16:00').getTime()],
        ['시각 없음', undefined],
    ])(
        'worst: 첫 체결 전에 공급자가 가격을 새 기준으로 바꿔 놓았으면 그 값으로 판단하지 않는다 (%s)',
        async (_name, at) => {
            await seenThursday(1000);
            const early = () =>
                settleSplits(
                    db,
                    new Map([['AAPL', { price: 100, at, previousClose: 100 }]]),
                    new Date(),
                );
            clock('18', '09:31');
            expect([...(await early()).hold]).toEqual(['AAPL']);
            // 적어 둔 가격은 그대로다. 첫 체결이 오면 견준다.
            expect((await getPriceMarks(db, ['AAPL'])).get('AAPL')!.price).toBe(1000);
            clock('18', '10:00');
            expect((await early()).hold.size).toBe(0);
        },
    );

    it('점심에 마지막으로 본 가격은 전일 종가가 아니다', async () => {
        clock('17', '12:00');
        await settle(1000);
        clock('18', '09:31');
        expect((await settle(1010)).priorClose.size).toBe(0);
    });
});

describe('가격 적어 두기 (예약을 걸 때)', () => {
    it('적어 둔 것이 없을 때만 적는다. 시세를 모르면 적지 않는다', async () => {
        clock('17', '21:00');
        await markPrice(db, 'AAPL');
        expect((await getPriceMarks(db, ['AAPL'])).size).toBe(0);
        ctx.quotes.AAPL = { price: 1000, at: et('17', '16:00').getTime() };
        await markPrice(db, 'AAPL');
        ctx.quotes.AAPL = { price: 5, at: Date.now() };
        await markPrice(db, 'AAPL');
        expect((await getPriceMarks(db, ['AAPL'])).get('AAPL')).toMatchObject({
            price: 1000,
            at: et('17', '16:00'),
            priorClose: null,
        });
        expect((await getPriceMarks(db, [])).size).toBe(0);
    });
});

describe('증권사의 수량으로 알아보기', () => {
    const held = (quantity: number, over: object = {}) => [
        { symbol: 'AAPL', quantity, avgPrice: 100, currency: 'USD', ...over },
    ];
    const check = (quantity: number, over?: object) =>
        runWithBroker('paper', () =>
            settleSplitsByHoldings(db, held(quantity, over) as never, new Date()),
        );
    const buy = (quantity: number, at: Date, side = 'buy') =>
        db.insert(schema.manualOrders).values({
            broker: 'paper',
            symbol: 'AAPL',
            side,
            quantity,
            status: 'filled',
            filledQuantity: quantity,
            clientOrderId: `m-${Math.random()}`,
            createdAt: at,
            resolvedAt: at,
        });

    it.each([
        ['새벽', '18', '05:00'],
        ['전날 저녁', '17', '21:00'],
    ])(
        '%s에 증권사가 먼저 바꿨으면 그때 반영한다. 열린 뒤에는 벌어진 것이 없다',
        async (_name, day, time) => {
            await seenThursday(1000);
            await position();
            await buy(2, et('16', '10:00'));
            await reserve({ setAt: et('17', '13:00') });
            // 이틀에 겹쳐 적혀 있으면 아직 지나지 않은 날의 것이다.
            ctx.splits = [{ ...TEN_FOR_ONE, date: '2026-12-17' }, TEN_FOR_ONE];
            clock(day, time);
            expect((await check(50)).size).toBe(0);
            expect(await positions()).toEqual([[30, 98, 80, 'open']]);
            expect((await orders())[0]!.slice(0, 2)).toEqual([50, 90]);
            const net = await runWithBroker('paper', () => getManualNetBySymbol(db));
            expect(Object.fromEntries(net)).toEqual({ AAPL: 20 });
            clock('18', '09:31');
            const { hold, priorClose } = await settle(101);
            expect(hold.size).toBe(0);
            expect(priorClose.get('AAPL')).toBe(100);
            expect(await positions()).toEqual([[30, 98, 80, 'open']]);
        },
    );

    describe('목록 장애로 가격으로는 놓친 분할', () => {
        const miss = async () => {
            await seenThursday(1000);
            await position();
            // 목요일 밤, 이미 새 기준으로 나온 가격을 보고 건 손절. 어느 기준인지는 분할 전에 본 가격으로 가른다.
            await reserve({ setAt: et('17', '21:00'), triggerPrice: '95', quantity: 50 });
            ctx.splits = new Error('FMP 429');
            clock('18', '10:05');
            await settle(101, 100);
            ctx.splits = [TEN_FOR_ONE];
        };

        it('그날 증권사가 바꾸면 알아본다. 오늘 적은 가격은 그대로 두고 앞 장의 가격만 새 기준으로 바꾼다', async () => {
            await miss();
            clock('18', '11:00');
            await check(30);
            expect(await positions()).toEqual([[30, 98, 80, 'open']]);
            expect((await orders())[0]!.slice(0, 2)).toEqual([50, 95]);
            expect((await getPriceMarks(db, ['AAPL'])).get('AAPL')!.price).toBe(101);
            expect(await lastSplitAt(db, 'AAPL')).toEqual(et('17', '20:00'));
            // 1000으로 남으면 "전일 종가보다 5% 내리면"이 바로 나간다.
            clock('18', '11:01');
            expect((await settle(99, 100)).priorClose.get('AAPL')).toBe(100);
        });

        it('다음 장이 열리기 전에 바꿔도 알아본다. 그날의 종가는 이미 새 기준이다', async () => {
            await miss();
            clock('18', '15:58');
            await settle(102, 100);
            clock('21', '05:00');
            await check(30);
            expect(await positions()).toEqual([[30, 98, 80, 'open']]);
            clock('21', '09:31');
            expect((await settle(103, 102)).priorClose.get('AAPL')).toBe(102);
            expect(await positions()).toEqual([[30, 98, 80, 'open']]);
        });
    });

    it('worst: 지나간 분할 뒤에 산 주식을 증권사 앱에서 똑같이 더 사도 분할이 아니다', async () => {
        clock('16', '15:58');
        await settle(100);
        await seenThursday(101);
        await position({ avgPrice: '100', stopPrice: '80', openedAt: et('17', '15:45') });
        ctx.splits = [{ date: '2026-12-16', numerator: 2, denominator: 1 }];
        clock('18', '05:00');
        expect((await check(6)).size).toBe(0);
        ctx.splits = [{ date: '2026-12-17', numerator: 2, denominator: 1 }];
        await check(6);
        expect(await positions()).toEqual([[3, 100, 80, 'open']]);
        expect(await recorded()).toEqual([]);
    });

    it('목록이 하루 이르면 장이 열릴 때까지 기다렸다가 가격으로 알아본다', async () => {
        await seenThursday(1000);
        await position();
        ctx.splits = [{ ...TEN_FOR_ONE, date: '2026-12-17' }];
        clock('18', '05:00');
        await check(30);
        expect(await positions()).toEqual([[3, 980, 800, 'open']]);
        clock('18', '09:31');
        await settle(101, 100);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
    });

    it('장부에는 반영했는데 아직 바꾸지 않은 증권사는 불일치가 아니다. 며칠이 지나도 그대로면 불일치다', async () => {
        await seenThursday(1000);
        await position();
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        await settle(101);
        expect([...(await check(3))]).toEqual(['AAPL']);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
        await db.update(schema.stockSplits).set({ appliedAt: et('01', '09:31') });
        expect((await check(3)).size).toBe(0);
    });

    it.each([
        ['내일의 분할이면, 그 전날 두 배로 산 것이다', { ...TEN_FOR_ONE, date: '2026-12-21' }, 30],
        ['비율이 맞지 않는다', TEN_FOR_ONE, 12],
        ['나누어떨어지는 분할은 한 주도 어긋나지 않는다', TEN_FOR_ONE, 31],
        [
            '분사는 수량을 바꾸지 않는다',
            { date: '2026-12-18', numerator: 1281, denominator: 1000 },
            4,
        ],
        ['열흘이 넘었다', { ...TEN_FOR_ONE, date: '2026-12-07' }, 30],
    ])('worst: %s: 장부를 고치지 않는다', async (_name, split, quantity) => {
        await position();
        ctx.splits = [split];
        clock('18', '05:00');
        expect((await check(quantity)).size).toBe(0);
        expect(await positions()).toEqual([[3, 980, 800, 'open']]);
        expect(await recorded()).toEqual([]);
    });

    it('worst: 목록을 못 읽거나, 보유가 없거나, 미국 주식이 아니면 그대로 둔다', async () => {
        await position();
        clock('18', '05:00');
        ctx.splits = new Error('FMP 429');
        expect((await check(30)).size).toBe(0);
        ctx.splits = [TEN_FOR_ONE];
        expect((await check(0)).size).toBe(0);
        expect((await check(30, { currency: 'KRW', marketCountry: 'KR' })).size).toBe(0);
        expect(await positions()).toEqual([[3, 980, 800, 'open']]);
    });

    it('병합은 증권사가 소수를 현금으로 줘도 알아본다', async () => {
        await position({ quantity: 25, avgPrice: '1.1', stopPrice: '0.7' });
        ctx.splits = [ONE_FOR_TEN];
        clock('18', '05:00');
        await check(2);
        expect(await positions()).toEqual([[2, 11, 7, 'open']]);
    });

    it('수동 몫: 분할 앞의 것에만 곱하고, 남는 소수는 버린다', async () => {
        await seenThursday(1);
        await buy(25, et('16', '10:00'));
        ctx.splits = [ONE_FOR_TEN];
        clock('18', '09:31');
        await settle(10);
        await buy(3, et('18', '10:00'));
        const net = await runWithBroker('paper', () => getManualNetBySymbol(db));
        expect(Object.fromEntries(net)).toEqual({ AAPL: 5 });
    });
});

describe('가상 계좌', () => {
    it('실제 증권사처럼 보유를 나누고, 옛 가격의 대기 주문을 취소하고, 소수는 현금으로 준다', async () => {
        clock('17', '15:00');
        ctx.quotes.AAPL = quote(1);
        const inPaper = <T>(run: () => Promise<T>) => runWithBroker('paper', run);
        await inPaper(() => executeBuyOrder('AAPL', 25));
        await inPaper(() => executeBuyOrder('AAPL', 10, 'limit-1', 0.5));
        const cash = await inPaper(() => getBuyingPower('USD'));
        await splitPaperHolding('AAPL', 10, 0.1);
        expect(await inPaper(() => getHoldings())).toMatchObject([
            { symbol: 'AAPL', quantity: 2, avgPrice: 10 },
        ]);
        // 묶여 있던 5달러가 풀리고 0.5주가 5달러가 된다.
        expect(await inPaper(() => getBuyingPower('USD'))).toBeCloseTo(cash + 5 + 5, 6);
        await splitPaperHolding('AAPL', 10, 0.1);
        expect(await inPaper(() => getHoldings())).toEqual([]);
    });
});

describe('예약 감시 크론', () => {
    /** 가상 계좌에 10주, 손절 900달러. 목요일 끝에 1000달러를 봤다. */
    const arrange = async () => {
        clock('17', '15:58');
        ctx.quotes.AAPL = quote(1000);
        await runWithBroker('paper', () => executeBuyOrder('AAPL', 10));
        await db.insert(schema.manualOrders).values({
            broker: 'paper',
            symbol: 'AAPL',
            side: 'buy',
            quantity: 10,
            status: 'filled',
            filledQuantity: 10,
            clientOrderId: 'm-1',
            createdAt: et('17', '15:00'),
            resolvedAt: et('17', '15:00'),
        });
        const stop = await reserve({ quantity: 10 });
        await cron(conditionsCron);
        return async () =>
            (
                await db
                    .select()
                    .from(schema.conditionalOrders)
                    .where(eq(schema.conditionalOrders.id, stop.id))
            )[0]!;
    };

    it('분할로 내린 가격에 손절이 나가지 않는다. 그 뒤 진짜로 떨어지면 나눈 주식을 다 판다', async () => {
        const stop = await arrange();
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(101, 100);
        await cron(conditionsCron);
        expect(await stop()).toMatchObject({ status: 'active', quantity: 100, triggerPrice: '90' });
        clock('18', '09:32');
        ctx.quotes.AAPL = quote(89, 100);
        expect(await (await cron(conditionsCron)).json()).toMatchObject({ fired: 1 });
        expect(await stop()).toMatchObject({ status: 'triggered' });
        expect(await runWithBroker('paper', () => getHoldings())).toEqual([]);
    });

    it('분할한 날 새 손절가 아래로 열렸으면 그 틱에 나간다', async () => {
        const stop = await arrange();
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(85, 100);
        expect(await (await cron(conditionsCron)).json()).toMatchObject({ fired: 1 });
        expect(await stop()).toMatchObject({ status: 'triggered', quantity: 100 });
        expect(await runWithBroker('paper', () => getHoldings())).toEqual([]);
    });

    it('worst: 목록에 없는 폭락이면 첫 틱에 나간다', async () => {
        const stop = await arrange();
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(500, 1000);
        await cron(conditionsCron);
        expect(await stop()).toMatchObject({ status: 'triggered' });
    });

    it('목록을 못 읽는 동안은 기다리고, 30분이 지나면 막지 않는다', async () => {
        const stop = await arrange();
        ctx.splits = new Error('FMP 429');
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(101, 100);
        await cron(conditionsCron);
        expect(await stop()).toMatchObject({ status: 'active' });
        clock('18', '10:01');
        ctx.quotes.AAPL = quote(101, 100);
        await cron(conditionsCron);
        expect(await stop()).toMatchObject({ status: 'triggered' });
    });

    it('worst: 하지 않은 분할을 공급자가 전일 종가에 반영했으면 우리가 본 종가로 센다', async () => {
        await arrange();
        const order = await reserve({
            condition: 'price_lte',
            triggerPrice: null,
            triggerBasis: 'prev_close',
            triggerPct: '-5',
        });
        clock('18', '09:40');
        // 전일 종가가 5000이라면 1010달러는 -80%다. 실제로는 1% 올랐다.
        ctx.quotes.AAPL = { ...quote(1010, 5000), open: 1005, dayHigh: 1015, dayLow: 1000 };
        await cron(conditionsCron);
        const [row] = await db
            .select()
            .from(schema.conditionalOrders)
            .where(eq(schema.conditionalOrders.id, order.id));
        expect(row).toMatchObject({ status: 'active' });
    });

    it('분할 확인이 던져도 손절은 나간다', async () => {
        const stop = await arrange();
        vi.spyOn(console, 'error').mockImplementation(() => {});
        ctx.marksDown = true;
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(500, 1000);
        await cron(conditionsCron);
        expect(await stop()).toMatchObject({ status: 'triggered' });
    });
});

describe('execute 크론의 재난 손절', () => {
    /** 가상 계좌에 봇 3주, 재난 손절 800달러. 목요일에 1000달러를 봤다. */
    const arrange = async (over: Partial<typeof schema.positions.$inferInsert> = {}) => {
        clock('17', '13:00');
        await arrangeAt(over);
    };
    const arrangeAt = async (over: Partial<typeof schema.positions.$inferInsert> = {}) => {
        process.env.BROKER = 'paper';
        ctx.quotes.AAPL = quote(1000);
        await runWithBroker('paper', () => executeBuyOrder('AAPL', over.quantity ?? 3));
        await position({ avgPrice: '1000', ...over });
        await cron(executeCron);
    };
    const actions = async () =>
        (await db.select().from(schema.cronDecisions).orderBy(asc(schema.cronDecisions.id))).map(
            (d) => d.action,
        );

    it('10:1 분할에 나가지 않는다. 그 뒤 진짜로 떨어지면 30주를 다 판다', async () => {
        await arrange();
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:32');
        ctx.quotes.AAPL = quote(99, 100);
        await cron(executeCron);
        expect(await positions()).toEqual([[30, 100, 80, 'open']]);
        clock('18', '09:37');
        ctx.quotes.AAPL = quote(78, 100);
        await cron(executeCron);
        expect((await positions())[0]!.at(-1)).toBe('closed');
        expect(await db.select().from(schema.trades)).toMatchObject([
            { side: 'sell', quantity: 30 },
        ]);
    });

    it('worst: 목록에 없는 폭락이면 바로 판다', async () => {
        await arrange();
        clock('18', '09:32');
        ctx.quotes.AAPL = quote(500, 1000);
        await cron(executeCron);
        expect((await positions())[0]!.at(-1)).toBe('closed');
    });

    it('worst: 하지 않은 분할을 공급자가 전일 종가에 반영해도 오늘 손실로 세지 않는다', async () => {
        clock('17', '15:58');
        await arrangeAt();
        clock('18', '10:02');
        // 전일 종가가 5000이면 오늘 하루에 80%를 잃은 것이 되어 손실 한도가 신규 매수를 막는다. 실제로는 1% 올랐다.
        ctx.quotes.AAPL = quote(1010, 5000);
        await db.delete(schema.cronRuns);
        await cron(executeCron);
        const [run] = await db.select().from(schema.cronRuns);
        expect(run!.summary).toMatchObject({ todayUnrealizedChange: 30 });
    });

    it('가리지 못한 동안은 시세가 없는 것으로 두고 이유를 남긴다', async () => {
        await arrange();
        ctx.splits = new Error('FMP 429');
        clock('18', '09:32');
        ctx.quotes.AAPL = quote(99, 100);
        await cron(executeCron);
        expect(await positions()).toEqual([[3, 1000, 800, 'open']]);
        const rows = await db.select().from(schema.cronDecisions);
        expect(await actions()).toContain('skipped_no_price');
        expect(JSON.stringify(rows.map((r) => r.detail))).toContain('split_unverified');
    });

    it('worst: 첫 체결 전에 새 기준으로 바뀌어 온 어제 가격에 손절이 나가지 않는다', async () => {
        await arrange();
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:32');
        ctx.quotes.AAPL = { price: 100, at: et('17', '16:00').getTime(), previousClose: 99 };
        await cron(executeCron);
        expect(await positions()).toEqual([[3, 1000, 800, 'open']]);
        clock('18', '09:37');
        ctx.quotes.AAPL = quote(101, 100);
        await cron(executeCron);
        expect(await positions()).toEqual([[30, 100, 80, 'open']]);
        expect(await db.select().from(schema.trades)).toEqual([]);
    });

    it('병합으로 1주가 되지 않아 닫힌 포지션은 그 런에서 건드리지 않는다', async () => {
        await arrange();
        await db.update(schema.positions).set({ stopPrice: '20000' });
        ctx.splits = [ONE_FOR_TEN];
        clock('18', '09:32');
        // 새 가격 10000달러는 옛 손절가 20000달러보다 낮다. 옛 포지션을 보고 있으면 팔려고 한다.
        ctx.quotes.AAPL = quote(10_000);
        await db.delete(schema.cronDecisions);
        await cron(executeCron);
        expect(await positions()).toEqual([[3, 1000, 20_000, 'closed']]);
        expect(await actions()).toEqual([]);
        expect(await db.select().from(schema.trades)).toEqual([]);
    });
});

describe('보유 대조와 동기화 (메리츠)', () => {
    const arrange = async (quantity: string) => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        await position({ broker: 'meritz' });
        meritz.holdings = [{ symbol: 'AAPL', exch: 'OQ', qty: quantity, sellable: quantity }];
        ctx.splits = [TEN_FOR_ONE];
    };
    const mismatches = async () => {
        await db.delete(schema.cronRuns);
        await cron(reconcileCron);
        const [run] = await db.select().from(schema.cronRuns);
        return (run!.summary as { holdingsMismatches?: number }).holdingsMismatches;
    };
    const preview = async () =>
        (await (await syncGET(new Request('http://localhost/api/positions/sync'))).json()) as {
            items: unknown[];
        };

    it('증권사가 먼저 바꿨으면 장부를 분할로 맞춘 뒤에 견준다. 불일치도, 손으로 맞출 것도 없다', async () => {
        await arrange('30');
        clock('18', '10:30');
        expect(await mismatches()).toBe(0);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
        expect(ctx.mail).toHaveBeenCalledTimes(1);
    });

    it('증권사가 아직 바꾸지 않았으면 불일치라고 하지 않고, 동기화가 옛 수량으로 되돌리지 않는다', async () => {
        await arrange('5');
        await db.insert(schema.manualOrders).values({
            broker: 'meritz',
            symbol: 'AAPL',
            side: 'buy',
            quantity: 2,
            status: 'filled',
            filledQuantity: 2,
            clientOrderId: 'm-1',
            createdAt: et('16', '10:00'),
            resolvedAt: et('16', '10:00'),
        });
        clock('18', '09:31');
        await settle(101);
        expect(await mismatches()).toBe(0);
        expect((await preview()).items).toEqual([]);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
    });

    it('동기화 미리보기도 분할로 바뀐 수량은 분할로 반영한다. 덮으면 손절가가 옛 기준으로 남는다', async () => {
        await arrange('30');
        clock('18', '05:00');
        const { items } = await preview();
        // 수량은 맞고, 메리츠가 준 평단과의 차이만 남는다.
        for (const item of items as Array<{ broker: { quantity: number } }>) {
            expect(item.broker.quantity).toBe(30);
        }
        expect((await positions())[0]!.slice(0, 3)).toEqual([30, 98, 80]);
    });

    it('worst: 분할 확인이 던지면 지금까지처럼 불일치로 알린다', async () => {
        await arrange('30');
        clock('18', '10:30');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        ctx.marksDown = true;
        expect(await mismatches()).toBe(1);
    });
});
