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
import { asc, desc, eq, sql } from 'drizzle-orm';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import * as schema from '../../lib/db/schema';
import type { Db } from '../../lib/db';
import type { LivePriceDetail } from '../../lib/data/live-price';
import { runWithBroker } from '../../lib/broker-context';
import { getManualNetBySymbol } from '../../lib/db/manual-orders';
import {
    applyStockSplit,
    getPriceMarks,
    lastSplitAt,
    setPriceMarks,
} from '../../lib/db/stock-splits';
import type { HeldSnapshot, HoldingsSyncItem } from '../../lib/db/holdings-sync';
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
        /** 적어 둔 가격을 읽지 못한다 / 적지 못한다. */
        marksDown: false,
        marksWriteDown: false,
        /** 분할 목록을 물어본 종목. */
        asked: [] as string[],
        /** 분할 목록을 다시 묻기 전에 쉰다. */
        sleep: null as (() => Promise<void>) | null,
        /** 정규장 밖에서 거래되는 가격. 없으면 정규장 가격이다. */
        traded: null as number | null,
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
        setPriceMarks: async (...args: Parameters<typeof real.setPriceMarks>) => {
            if (ctx.marksWriteDown) throw new Error('deadlock detected');
            return real.setPriceMarks(...args);
        },
    };
});
vi.mock('../_lib/extended-price', () => ({
    tradedPrice: async (_symbol: string, regular: number) => ctx.traded ?? regular,
}));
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
    fetchStockSplits: async (symbol: string) => {
        ctx.asked.push(symbol);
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
vi.mock('../../lib/sleep', () => ({ sleep: async () => ctx.sleep?.() }));
vi.mock('../../lib/trading/_util', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    delay: async () => {},
}));

import { GET as conditionsCron } from '../cron/conditions';
import { GET as executeCron } from '../cron/execute';
import { GET as reconcileCron } from '../cron/reconcile';
import { POST as conditionsPOST } from '../conditions';
import { GET as ordersGET, POST as ordersPOST } from '../orders';
import { POST as closePOST } from '../positions/[id]/close';
import { GET as syncGET, POST as syncPOST } from '../positions/sync';
import {
    isAwaitingSplit,
    listedSplits,
    markPrice,
    settleSplits,
    settleSplitsByHoldings,
    withPriorClose,
} from '../_lib/stock-splits';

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
const DOUBLE = { date: '2026-12-18', numerator: 2, denominator: 1 };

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
/** 새 기준이 시작된 시각. */
const startedAt = async () => (await recorded())[0]!.effectiveAt;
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
    ctx.marksWriteDown = false;
    ctx.asked.length = 0;
    ctx.sleep = null;
    ctx.traded = null;
    resetPaperAccount();
    resetState();
    meritz.listings = { AAPL: 'OQ' };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
    vi.restoreAllMocks();
    msw.resetHandlers();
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
        expect(await startedAt()).toEqual(et('17', '20:00'));
        expect(ctx.mail).toHaveBeenCalledTimes(1);
        const [title, text] = ctx.mail.mock.calls[0] as unknown as [string, string];
        expect(title).toBe('분할 반영: AAPL 10:1 분할');
        expect(text).toContain(
            'paper 봇 포지션: 3주 → 30주, 평단 $980.00 → $98.00, 재난 손절 $800.00 → $80.00',
        );
        expect(text).toContain('meritz 봇 포지션: 2주 → 20주, 평단 $1010.00 → $101.00\n');
        expect(text).toContain('가격과 수량을 바꾼 예약: 4건');
        expect(text).toContain('증권사가 새 수량을 반영하기 전에는 이 종목을 팔지 않습니다.');
    });

    it('한 번만 반영한다: 두 크론이 겹쳐도, 다음 틱에도, 같은 분할이 이틀에 적혀 있어도', async () => {
        await seenThursday(1000);
        await position();
        await reserve();
        ctx.splits = [{ ...TEN_FOR_ONE, date: '2026-12-17' }, TEN_FOR_ONE];
        clock('18', '09:31');
        const both = await Promise.all([settle(101), settle(101)]);
        for (const { hold } of both) expect(hold.size).toBe(0);
        clock('18', '09:32');
        expect([...(await settle(99)).priorClose]).toEqual([['AAPL', 100]]);
        clock('21', '09:31');
        await settle(60);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
        expect((await orders())[0]!.slice(0, 2)).toEqual([50, 90]);
        expect(await recorded()).toHaveLength(1);
        expect(ctx.mail).toHaveBeenCalledTimes(1);
        // 하루 이르게 적힌 쪽을 골랐어도 새 기준은 목요일 20:00부터다. 목요일 장까지 옛 가격이었다.
        expect(await startedAt()).toEqual(et('17', '20:00'));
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
                name: '10:1 분할',
                effectiveAt: et('17', '20:00'),
                opensAt: et('18', '09:30'),
                seenAt: et('17', '15:58'),
            });
        expect(await apply('2026-12-18')).not.toBeNull();
        expect(await apply('2026-12-17')).toBeNull();
        expect(await apply('2026-12-22')).toBeNull();
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
        expect(await apply('2027-01-15')).not.toBeNull();
        expect((await positions())[0]![0]).toBe(300);
    });

    it('worst: 분할 전날 떨어진 날에 산 포지션도 다음 날의 진짜 분할로 바뀐다', async () => {
        clock('16', '15:42');
        await settle(1000);
        ctx.splits = [{ date: '2026-12-18', numerator: 3, denominator: 2 }];
        clock('17', '15:42');
        await settle(800, 1000);
        expect(await recorded()).toEqual([]);
        await position({
            quantity: 2,
            avgPrice: '800',
            stopPrice: '560',
            openedAt: et('17', '15:43'),
        });
        clock('18', '09:31');
        await settle(533, 533);
        expect((await positions())[0]![0]).toBe(3);
    });

    it('며칠 보지 못했고 날짜도 이르게 적혔으면, 마지막으로 옛 가격을 본 때부터다', async () => {
        clock('15', '15:58');
        await settle(1000);
        ctx.splits = [{ ...TEN_FOR_ONE, date: '2026-12-15' }];
        clock('18', '09:31');
        await settle(104, 103);
        expect(await startedAt()).toEqual(et('15', '15:58'));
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
        ['내일로 적힌 분할은 아직 오지 않았다', '2026-12-19', 1000, false],
        ['내일로 적혔어도 전일 종가가 새 기준이면 오늘이다', '2026-12-19', 500, true],
        ['모레로 적힌 것은 보지 않는다', '2026-12-20', 500, false],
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

    it('증권사의 전일 종가가 아직 옛 기준이어도 FMP의 것이 새 기준이면 분할이다. 30분을 기다리지 않는다', async () => {
        await seenThursday(1000);
        await position();
        ctx.splits = [{ ...TEN_FOR_ONE, date: '2026-12-17' }];
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(101, 100);
        expect((await settle(101, 1000)).hold.size).toBe(0);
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

    it('worst: 여러 종목이 크게 벌어졌는데 FMP가 거절하면 함께 기다린다. 차례로 기다리면 그만큼 손절이 늦는다', async () => {
        const symbols = ['AAPL', 'AMD', 'INTC', 'NVDA'];
        clock('17', '15:59');
        const at = (price: number) =>
            new Map(symbols.map((s) => [s, { price, at: Date.now(), previousClose: price }]));
        await settleSplits(db, at(100), new Date());
        ctx.splits = new Error('FMP 429');
        /** 쉬는 동안 몇 종목을 물어 두었는가. */
        const waiting: number[] = [];
        ctx.sleep = async () => void waiting.push(ctx.asked.length);
        ctx.asked.length = 0;
        clock('18', '09:31');
        const { hold } = await settleSplits(db, at(80), new Date());
        expect([...hold]).toEqual(symbols);
        expect(waiting).toEqual([4, 4, 4, 4]);
        // 벌어지지 않은 종목은 묻지 않는다.
        ctx.asked.length = 0;
        await settleSplits(db, at(101), new Date());
        // 분할은 장과 장 사이에만 일어난다. 오늘 이미 본 종목이 장중에 폭락해도 묻지 않는다.
        clock('18', '09:32');
        await settleSplits(db, at(60), new Date());
        expect(ctx.asked).toEqual([]);
    });

    it('worst: FMP가 답하지 않으면 15초까지만 기다린다. 그 뒤에는 가리지 못한 것이다', async () => {
        ctx.splits = new Error('FMP 429');
        ctx.sleep = () => new Promise(() => {});
        vi.useFakeTimers();
        try {
            let answer = 'waiting';
            void listedSplits('AAPL').catch(() => (answer = 'unread'));
            await vi.advanceTimersByTimeAsync(14_999);
            expect(answer).toBe('waiting');
            await vi.advanceTimersByTimeAsync(1);
            expect(answer).toBe('unread');
        } finally {
            vi.useFakeTimers({ toFake: ['Date'] });
        }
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
            expect.stringContaining('취소한 예약: 1건'),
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

    describe('반영하기 전에 보유 동기화로 증권사의 새 수량을 적었으면, 덮기 전의 장부에 곱한다', () => {
        const synced = (id: number, broker: object, over: object = {}) =>
            db.insert(schema.cronRuns).values({
                runId: `sync-${Math.random()}`,
                cronType: 'holdings_sync',
                status: 'completed',
                broker: 'paper',
                startedAt: et('17', '18:00'),
                summary: {
                    items: [
                        {
                            action: 'update',
                            symbol: 'AAPL',
                            positionId: id,
                            db: { quantity: 3, avgPrice: 980 },
                            broker,
                        } as HoldingsSyncItem,
                    ],
                },
                ...over,
            });
        const apply = async () => {
            ctx.splits = [TEN_FOR_ONE];
            clock('18', '09:31');
            await settle(101);
            return (await positions())[0];
        };

        it('수량과 평단을 두 번 바꾸지 않는다', async () => {
            await seenThursday(1000);
            const { id } = await position({ quantity: 30, avgPrice: '98' });
            await synced(id, { quantity: 30, avgPrice: 98 });
            expect(await apply()).toEqual([30, 98, 80, 'open']);
        });

        it('worst: 동기화한 뒤에 팔아 줄어든 것을 되살리지 않는다', async () => {
            await seenThursday(1000);
            // 3주를 30주로 맞춘 뒤 10주를 팔았다.
            const { id } = await position({ quantity: 20, avgPrice: '98' });
            await synced(id, { quantity: 30, avgPrice: 98 });
            expect(await apply()).toEqual([20, 98, 80, 'open']);
        });

        it('worst: 내 주식까지 봇의 것으로 적었어도 봇의 몫만 남는다. 평단은 옛 값 그대로였다', async () => {
            await seenThursday(1000);
            // 봇 3주, 나 2주. 증권사 50주에서 앱에서 산 2주만 빼고 48주를 봇의 것으로 적었다.
            const { id } = await position({ quantity: 48 });
            await synced(id, { quantity: 48, avgPrice: 980 });
            expect(await apply()).toEqual([30, 98, 80, 'open']);
        });

        it.each([
            ['분할과 무관한 교정이다', { quantity: 4, avgPrice: 990 }, {}],
            // 지난 분할을 그렇게 맞춘 적이 있다. 이번 분할은 그 뒤의 일이다.
            [
                '옛 가격을 보기 전에 했다',
                { quantity: 30, avgPrice: 98 },
                { startedAt: et('17', '10:00') },
            ],
        ])('그 동기화가 아니면 지금 장부에 곱한다: %s', async (_name, broker, over) => {
            await seenThursday(1000);
            const { quantity, avgPrice } = broker;
            const { id } = await position({ quantity, avgPrice: String(avgPrice) });
            await synced(id, broker, over);
            expect(await apply()).toEqual([quantity * 10, avgPrice / 10, 80, 'open']);
        });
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
        expect(await startedAt()).toEqual(et('14', '20:00'));
    });

    it('worst: 새 기준이 시작된 뒤 개장 전에 정한 예약은 어느 기준인지 알 수 없어 취소하고 알린다. 목록에 늦게 오른 분할이다', async () => {
        await seenThursday(100);
        // 전날 20:00부터 새 기준이다. 그 앞에 정한 것은 옛 기준이다.
        await reserve({ triggerPrice: '95', createdAt: et('17', '19:59') });
        await reserve({ triggerPrice: '95', createdAt: et('17', '20:00') });
        await reserve({ condition: 'at_open', triggerPrice: null, setAt: et('18', '09:29') });
        await reserve({ triggerPrice: '47', setAt: et('18', '09:30') });
        ctx.splits = [DOUBLE];
        clock('18', '09:31');
        await settle(51);
        const note = '2:1 분할 직전에 걸어 취소했습니다. 다시 걸어 주세요.';
        expect(await orders()).toEqual([
            [10, 47.5, 'active', '2:1 분할에 맞춰 바꿨습니다.'],
            [5, 95, 'canceled', note],
            [5, null, 'canceled', note],
            [5, 47, 'active', null],
        ]);
        expect(ctx.mail.mock.calls[0]).toEqual([
            '분할 반영: AAPL 2:1 분할',
            expect.stringContaining('취소한 예약: 2건'),
        ]);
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
        // 거래가 없었으니 진짜로 움직였을 수 없다. 종일이라도 첫 체결을 기다린다.
        ['어제 시각', et('17', '16:00').getTime(), ['AAPL']],
        // 거래가 있었는지 알 수 없다. 개장 뒤 30분이 지나면 막지 않는다.
        ['시각 없음', undefined, []],
    ])(
        'worst: 첫 체결 전에 공급자가 가격을 새 기준으로 바꿔 놓았으면 그 값으로 판단하지 않는다 (%s)',
        async (_name, at, later) => {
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
            expect([...(await early()).hold]).toEqual(later);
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
    /** 목요일 장의 마지막 시세. */
    const thursday = (price: number, previousClose: number | null = price) => ({
        price,
        at: et('17', '16:00').getTime(),
        previousClose,
    });
    const marked = async () => (await getPriceMarks(db, ['AAPL'])).get('AAPL')?.price;

    it('마지막 정규장의 가격을 적는다. 같은 장에서 이미 본 것이 있으면 두고, 묵은 것이면 바꾼다', async () => {
        clock('17', '21:00');
        await markPrice(db, 'AAPL', thursday(1000));
        expect((await getPriceMarks(db, ['AAPL'])).get('AAPL')).toMatchObject({
            price: 1000,
            at: et('17', '16:00'),
            priorClose: null,
        });
        await markPrice(db, 'AAPL', thursday(1001));
        expect(await marked()).toBe(1000);
        await db.update(schema.priceMarks).set({ price: '500', at: et('01', '15:58') });
        await markPrice(db, 'AAPL', thursday(1002));
        expect(await marked()).toBe(1002);
        expect((await getPriceMarks(db, [])).size).toBe(0);
    });

    it.each([
        ['시세를 모른다', '21:00', { price: null }],
        ['시각을 모른다', '21:00', { price: 5, previousClose: 5 }],
        ['전일 종가를 모른다', '21:00', thursday(1000, null)],
        ['첫 체결 전에 새 기준으로 바뀌어 온 가격일 수 있다', '21:00', thursday(100, 990)],
        ['장중에는 예약 감시가 적는다', '11:00', thursday(1000)],
    ])('적지 않는다: %s', async (_name, time, quote) => {
        clock('17', time);
        await markPrice(db, 'AAPL', quote);
        expect(await marked()).toBeUndefined();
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
            expect((await orders())[0]!.slice(0, 2)).toEqual([50, 90]);
        },
    );

    describe('목록 장애로 가격으로는 놓친 분할', () => {
        const miss = async () => {
            await seenThursday(1000);
            await position();
            // 하나는 수요일에 걸었고, 하나는 금요일 장이 열린 뒤에 새 가격으로 고쳤다.
            await reserve();
            await reserve({ setAt: et('18', '10:01'), triggerPrice: '95', quantity: 50 });
            ctx.splits = new Error('FMP 429');
            clock('18', '10:05');
            await settle(101, 100);
            ctx.splits = [TEN_FOR_ONE];
        };
        const done = [
            [50, 90],
            [50, 95],
        ];

        it('그날 증권사가 바꾸면 알아본다. 오늘 적은 가격은 그대로 둔다', async () => {
            await miss();
            clock('18', '11:00');
            await check(30);
            expect(await positions()).toEqual([[30, 98, 80, 'open']]);
            expect((await getPriceMarks(db, ['AAPL'])).get('AAPL')!.price).toBe(101);
            expect(await startedAt()).toEqual(et('17', '20:00'));
            clock('18', '11:01');
            await settle(99, 100);
            expect((await orders()).map((o) => o.slice(0, 2))).toEqual(done);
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
            expect((await orders()).map((o) => o.slice(0, 2))).toEqual(done);
        });
    });

    it('분할한 날 처음 본 종목이면(그날 손절을 걸었다) 다음 장까지 보고 나서 반영한다', async () => {
        await buy(5, et('10', '10:00'));
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '11:00');
        await settle(101, 100);
        clock('21', '05:00');
        await check(50);
        expect(await recorded()).toEqual([]);
        clock('21', '09:31');
        await settle(102, 101);
        await check(50);
        const net = await runWithBroker('paper', () => getManualNetBySymbol(db));
        expect(Object.fromEntries(net)).toEqual({ AAPL: 50 });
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

    describe('장부에 반영한 분할을 증권사도 반영했는가 (10:1, 봇 3주)', () => {
        /** 목요일 장이 끝난 뒤의 대조에 적힌 보유. */
        const reconciled = (held: HeldSnapshot, over: object = {}) =>
            db.insert(schema.cronRuns).values({
                runId: `reconcile-${Math.random()}`,
                cronType: 'reconcile',
                status: 'completed',
                broker: 'paper',
                startedAt: et('17', '16:50'),
                summary: { held },
                ...over,
            });
        const then = (quantity: number, avgPrice: number, ledger = 3): HeldSnapshot => ({
            AAPL: { quantity, avgPrice, ledger },
        });
        const splitOnFriday = async () => {
            await seenThursday(1000);
            await position();
            ctx.splits = [TEN_FOR_ONE];
            clock('18', '09:31');
            await settle(101);
        };

        it.each([
            ['그대로면 아직이다', then(3, 980), [3, 980], true],
            ['수량과 평단이 바뀌었다', then(3, 980), [30, 98], false],
            ['수량이 먼저 바뀌고 평단은 아직이어도 반영한 것이다', then(3, 980), [30, 980], false],
            ['앱 밖에서 산 10주가 섞여 있다: 아직', then(13, 900), [13, 900], true],
            ['앱 밖에서 산 10주가 섞여 있다: 반영', then(13, 900), [130, 90], false],
            ['그것을 앱 밖에서 다시 팔았다: 아직', then(13, 900), [3, 900], true],
            ['그것을 앱 밖에서 다시 팔았다: 반영', then(13, 900), [30, 90], false],
            // 앱에서 사서 앱 밖에서 판 10주가 장부에는 남아 있다.
            ['장부가 실제보다 많다: 아직', then(3, 980, 13), [3, 980], true],
            ['장부가 실제보다 많다: 반영', then(3, 980, 13), [30, 98], false],
            ['옛 주식을 잠시 빼 두었다', then(3, 980), [0, 0], true],
            ['앱 밖에서 산 주식을 빼면 장부와 우연히 같다: 아직', then(30, 900), [30, 900], true],
            ['그때 이 계좌에 없던 종목이다', {}, [3, 100], false],
        ])('%s', async (_name, held, [quantity, avgPrice], behind) => {
            await reconciled(held);
            if (held.AAPL?.ledger === 13) await buy(10, et('10', '10:00'));
            await splitOnFriday();
            expect([...(await check(quantity!, { avgPrice }))]).toEqual(behind ? ['AAPL'] : []);
            const settledBrokers = behind ? [] : ['paper'];
            expect(await recorded()).toMatchObject([{ settledBrokers }]);
            expect(await positions()).toEqual([[30, 98, 80, 'open']]);
            // 한 번 새 수량을 본 증권사면, 그 뒤의 차이는 분할 때문이 아니다.
            expect((await check(3, { avgPrice: 980 })).size).toBe(behind ? 1 : 0);
        });

        it('증권사가 바꾼 뒤에 장부가 알았으면, 마지막 대조에 적힌 것이 이미 새 수량이어도 아직이라고 하지 않는다', async () => {
            await seenThursday(1000);
            await position();
            await reconciled(then(30, 98));
            ctx.splits = [TEN_FOR_ONE];
            clock('17', '17:00');
            await check(30, { avgPrice: 98 });
            expect(await positions()).toEqual([[30, 98, 80, 'open']]);
            expect((await check(30, { avgPrice: 98 })).size).toBe(0);
        });

        it.each([
            ['아직', 100, 1],
            ['반영', 80, 0],
        ])(
            'worst: 몇 주뿐이면 버린 소수 때문에 수량으로는 모른다. 평단으로 가른다 (5:4, 봇 3주와 내 1주): %s',
            async (_name, avgPrice, behind) => {
                await seenThursday(100);
                await position({ avgPrice: '100', stopPrice: '60' });
                await buy(1, et('16', '10:00'));
                await reconciled(then(4, 100, 4));
                ctx.splits = [{ date: '2026-12-18', numerator: 5, denominator: 4 }];
                clock('18', '09:31');
                await settle(80);
                expect((await check(4, { avgPrice })).size).toBe(behind);
            },
        );

        it('worst: 새 가격에 40주를 더 사서 수량이 새 수량에 가까워져도, 옛 10주는 옛 10주다', async () => {
            await seenThursday(1000);
            await buy(10, et('16', '10:00'));
            await reserve();
            await reconciled(then(10, 1000, 10));
            ctx.splits = [TEN_FOR_ONE];
            clock('18', '09:31');
            await settle(101);
            await buy(40, et('18', '10:00'));
            clock('18', '10:30');
            expect([...(await check(50, { avgPrice: 280 }))]).toEqual(['AAPL']);
            expect((await check(140, { avgPrice: 100 })).size).toBe(0);
        });

        it('대조한 기록이 없거나, 다른 계좌의 것이거나, 분할 뒤의 것뿐이면 아직이라고 하지 않는다', async () => {
            await reconciled(then(3, 980), { broker: 'meritz' });
            await reconciled(then(3, 980), { startedAt: et('18', '09:20') });
            await splitOnFriday();
            expect((await check(3, { avgPrice: 980 })).size).toBe(0);
        });

        it('가장 늦은 대조를 본다. 보유를 읽지 못한 대조는 건너뛴다', async () => {
            await reconciled({}, { startedAt: et('16', '16:50') });
            await reconciled(then(3, 980));
            await reconciled({}, { summary: { processed: 0 }, startedAt: et('17', '16:59') });
            await splitOnFriday();
            expect((await check(3, { avgPrice: 980 })).size).toBe(1);
        });

        it('며칠이 지나도 그대로면 불일치다', async () => {
            await reconciled(then(3, 980));
            await splitOnFriday();
            expect((await check(3, { avgPrice: 980 })).size).toBe(1);
            await db.update(schema.stockSplits).set({ appliedAt: et('01', '09:31') });
            expect((await check(3, { avgPrice: 980 })).size).toBe(0);
        });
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
        expect(await (await cron(conditionsCron)).json()).toMatchObject({
            brokers: { paper: { fired: 1 } },
        });
        expect(await stop()).toMatchObject({ status: 'triggered' });
        expect(await runWithBroker('paper', () => getHoldings())).toEqual([]);
    });

    it('분할한 날 새 손절가 아래로 열렸으면 그 틱에 나간다', async () => {
        const stop = await arrange();
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(85, 100);
        expect(await (await cron(conditionsCron)).json()).toMatchObject({
            brokers: { paper: { fired: 1 } },
        });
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
        // 손절가가 비어 있어도 채우지 않는다. 평단은 옛 기준인데 일봉은 이미 새 기준일 수 있다.
        await position({ symbol: 'IBM', stopPrice: null });
        await setPriceMarks(db, [
            { symbol: 'IBM', price: 1000, at: et('17', '15:58'), priorClose: null },
        ]);
        ctx.splits = new Error('FMP 429');
        clock('18', '09:32');
        ctx.quotes = { AAPL: quote(99, 100), IBM: quote(99, 100) };
        await cron(executeCron);
        expect((await positions())[0]).toEqual([3, 1000, 800, 'open']);
        const rows = await db.select().from(schema.cronDecisions);
        expect(rows.map((r) => r.action)).toEqual(['skipped_split', 'skipped_split']);
        expect(ctx.mail).toHaveBeenCalledWith(
            '분할 확인 중: AAPL',
            expect.stringContaining('개장 뒤 30분'),
        );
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
    const arrange = async (quantity: number, avg: number) => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        await position({ broker: 'meritz' });
        meritzHolds(quantity, avg);
        ctx.splits = [TEN_FOR_ONE];
    };
    const mismatches = async () => {
        await cron(reconcileCron);
        const [run] = await db
            .select()
            .from(schema.cronRuns)
            .orderBy(desc(schema.cronRuns.id))
            .limit(1);
        return (run!.summary as { holdingsMismatches?: number }).holdingsMismatches;
    };
    const preview = async () =>
        (await (await syncGET(new Request('http://localhost/api/positions/sync'))).json()) as {
            items: unknown[];
        };

    it('증권사가 먼저 바꿨으면 장부를 분할로 맞춘 뒤에 견준다. 불일치도, 손으로 맞출 것도 없다', async () => {
        await arrange(30, 98);
        clock('18', '10:30');
        expect(await mismatches()).toBe(0);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
        expect(ctx.mail).toHaveBeenCalledTimes(1);
    });

    it('증권사가 아직 바꾸지 않았으면 불일치라고 하지 않고, 동기화가 옛 수량으로 되돌리지 않는다', async () => {
        await arrange(5, 980);
        await bought(2, et('16', '10:00'));
        ctx.splits = [];
        clock('17', '16:20');
        expect(await mismatches()).toBe(0);
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        await settle(101);
        expect(await mismatches()).toBe(0);
        expect((await preview()).items).toEqual([]);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
    });

    it('동기화 미리보기도 분할로 바뀐 수량은 분할로 반영한다. 덮으면 손절가가 옛 기준으로 남는다', async () => {
        await arrange(30, 98);
        clock('18', '05:00');
        expect((await preview()).items).toEqual([]);
        expect((await positions())[0]!.slice(0, 3)).toEqual([30, 98, 80]);
    });

    it('worst: 분할 확인이 던지면 지금까지처럼 불일치로 알린다', async () => {
        await arrange(30, 98);
        clock('18', '10:30');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        ctx.marksDown = true;
        expect(await mismatches()).toBe(1);
    });
});

// 여기부터는 실제 핸들러로 돌린다: 예약, 주문, 청산, 동기화, 크론.
const post = async (handler: (req: Request) => Promise<Response>, body: object) => {
    const res = await handler(
        new Request('http://localhost/api/x', { method: 'POST', body: JSON.stringify(body) }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const bought = (quantity: number, at: Date, broker = 'meritz') =>
    db.insert(schema.manualOrders).values({
        broker,
        symbol: 'AAPL',
        side: 'buy',
        quantity,
        status: 'filled',
        filledQuantity: quantity,
        clientOrderId: `m-${Math.random()}`,
        createdAt: at,
        resolvedAt: at,
    });
/** 실제로 나간 수동 주문: [방향, 체결 수량]. */
const sent = async () =>
    (await db.select().from(schema.manualOrders).orderBy(asc(schema.manualOrders.id)))
        .filter((m) => !m.clientOrderId.startsWith('m-'))
        .map((m) => [m.side, m.filledQuantity]);
const meritzHolds = (n: number, avg: number | string | undefined = meritz.holdings[0]?.avg) => {
    const [qty, sellable] = [String(n), String(n)];
    meritz.holdings =
        n > 0 ? [{ symbol: 'AAPL', exch: 'OQ', qty, sellable, avg: avg?.toString() }] : [];
};
/** 목요일 장이 끝난 뒤의 대조. 분할 전에 이 증권사에 무엇이 있었는지가 여기 남는다. */
const heldThursday = async (n: number, avg: number) => {
    meritzHolds(n, avg);
    clock('17', '16:20');
    await cron(reconcileCron);
    ctx.mail.mockClear();
};
/** 메리츠가 주문을 이 가격에 모두 체결하고 보유까지 바꾼다. */
const meritzFills = (price: number) => {
    meritz.onOrder = (o) => {
        o.fills.push({ qty: o.qty, price });
        const held = Number(meritz.holdings[0]?.qty ?? 0);
        meritzHolds(held + (o.side === '2' ? o.qty : -o.qty));
    };
};
/** 오늘 첫 체결 전에 공급자가 주는 시세: 시각이 어제다. */
const untraded = (price: number, previousClose: number) => ({
    price,
    previousClose,
    at: et('17', '16:00').getTime(),
});
const firstOrder = async (n = 0) => (await orders())[n]!.slice(0, 3);

describe('증권사가 아직 분할을 반영하지 않은 동안 (봇 3주, 나 2주)', () => {
    /** 목요일까지 옛 가격, 금요일 개장에 장부는 새 기준. 메리츠는 아직 5주라고 한다. */
    const lagging = async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        await position({ broker: 'meritz' });
        await bought(2, et('16', '10:00'));
        const pair = { broker: 'meritz', quantity: 2, groupId: 'pair-12345678' };
        await reserve(pair);
        await reserve({ ...pair, condition: 'price_gte', triggerPrice: '1200' });
        await heldThursday(5, 980);
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(101, 100);
        await cron(conditionsCron);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
    };

    it('worst: 내 손절에 닿아도 실패로 끝나지 않는다. 증권사가 반영하면 그때 내 20주를 판다', async () => {
        await lagging();
        clock('18', '11:00');
        ctx.quotes.AAPL = quote(85, 100);
        meritzFills(85);
        await cron(conditionsCron);
        expect(await firstOrder()).toEqual([20, 90, 'active']);
        expect((await orders())[0]![3]).toContain('아직 주식 분할을 반영하지 않았습니다');
        expect(await sent()).toEqual([]);
        meritzHolds(50, 98);
        clock('18', '11:01');
        ctx.quotes.AAPL = quote(85, 100);
        await cron(conditionsCron);
        expect(await sent()).toEqual([['sell', 20]]);
    });

    it('보유를 읽지 못하면 최근에 나눈 종목은 팔지 않는다. 나눈 적이 없는 종목은 조회 한 번의 실패로 막지 않는다', async () => {
        await lagging();
        msw.use(
            http.get(`${BASE}/accounts/v1/me/overseas/holdings`, () =>
                HttpResponse.json({ rsp_cd: 'X', rsp_msg: '점검 중' }, { status: 400 }),
            ),
        );
        clock('18', '11:00');
        await position({ symbol: 'IBM', broker: 'meritz' });
        expect(await runWithBroker('meritz', () => isAwaitingSplit(db, 'IBM', true))).toBe(false);
        await expect(runWithBroker('meritz', () => isAwaitingSplit(db, 'AAPL'))).rejects.toThrow();
        const { status, body } = await post(ordersPOST, {
            broker: 'meritz',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 1,
            limitPrice: 99,
        });
        expect(status).toBe(502);
        expect(body.error).toContain('매도 가능 수량을 확인하지 못했습니다');
    });

    it('worst: 그사이 한 주를 더 사도 내 손절과 익절이 "다 팔았다"며 취소되지 않는다', async () => {
        await lagging();
        clock('18', '11:00');
        meritzFills(101);
        await post(ordersPOST, { broker: 'meritz', symbol: 'AAPL', side: 'buy', quantity: 1 });
        expect(await sent()).toEqual([['buy', 1]]);
        expect([(await firstOrder(0))[2], (await firstOrder(1))[2]]).toEqual(['active', 'active']);
    });

    it('직접 팔려고 해도 받지 않고 까닭을 말한다. 새 가격에 옛 1주를 파는 셈이다', async () => {
        await lagging();
        clock('18', '11:00');
        const { status, body } = await post(ordersPOST, {
            broker: 'meritz',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 1,
        });
        expect(status).toBe(502);
        expect(body.error).toContain('아직 주식 분할을 반영하지 않았습니다');
        expect(meritz.orders).toEqual([]);
    });

    it('봇의 재난 손절과 포지션 청산도 기다린다. 증권사가 반영하면 30주를 다 판다', async () => {
        await lagging();
        const [{ id }] = await db.select().from(schema.positions);
        const close = () =>
            closePOST(
                new Request(`http://localhost/api/positions/${id}/close`, {
                    method: 'POST',
                    body: '{}',
                }),
            );
        clock('18', '11:02');
        ctx.quotes.AAPL = quote(78, 100);
        await db.delete(schema.cronDecisions);
        await cron(executeCron);
        const [decision] = await db.select().from(schema.cronDecisions);
        expect(decision).toMatchObject({
            action: 'skipped_not_sellable',
            detail: { order: { awaitingSplit: true } },
        });
        const refused = await close();
        expect(refused.status).toBe(409);
        expect(await refused.json()).toEqual({
            error: '증권사가 아직 주식 분할을 반영하지 않았습니다.',
        });
        expect(meritz.orders).toEqual([]);

        meritzHolds(50, 98);
        meritzFills(78);
        clock('18', '11:07');
        ctx.quotes.AAPL = quote(78, 100);
        await cron(executeCron);
        expect(await db.select().from(schema.trades)).toMatchObject([
            { side: 'sell', quantity: 30 },
        ]);
    });

    it('worst: 증권사가 한 번 반영했으면, 그 뒤에 증권사 앱에서 판 것을 "아직 반영 전"으로 읽지 않는다', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(100);
        await bought(20, et('16', '10:00'));
        await reserve({ broker: 'meritz', quantity: 20, triggerPrice: '80' });
        await heldThursday(20, 90);
        ctx.splits = [DOUBLE];
        // 평단은 아직 옛 값이다.
        meritzHolds(40);
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(51, 50);
        await cron(conditionsCron);
        await cron(reconcileCron);
        // 앱 밖에서 반을 팔아 분할 전과 같은 20주가 남았다. 손절은 그 20주를 판다.
        meritzHolds(20);
        meritzFills(39);
        clock('18', '11:00');
        ctx.quotes.AAPL = quote(39, 50);
        await cron(conditionsCron);
        expect(await sent()).toEqual([['sell', 20]]);
    });

    it('worst: 앱 밖에서 산 주식의 손절도 기다린다. 증권사가 거절해 실패로 끝나면 다시는 나가지 않는다', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        await reserve({ broker: 'meritz', quantity: 100 });
        await heldThursday(100, 950);
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(101, 100);
        await cron(conditionsCron);
        clock('18', '11:00');
        ctx.quotes.AAPL = quote(85, 100);
        await cron(conditionsCron);
        expect(meritz.orders).toEqual([]);
        expect(await firstOrder()).toEqual([1000, 90, 'active']);
        meritzHolds(1000, 95);
        meritzFills(85);
        clock('18', '11:01');
        await cron(conditionsCron);
        expect(await sent()).toEqual([['sell', 1000]]);
    });

    it('worst: 봇 3주에 앱 밖에서 산 내 10주가 섞여 있어도 봇이 옛 주식을 팔지 않는다', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        await position({ broker: 'meritz' });
        await heldThursday(13, 950);
        ctx.splits = [TEN_FOR_ONE];
        for (const [time, price] of [
            ['09:32', 101],
            ['11:02', 78],
        ] as const) {
            clock('18', time);
            ctx.quotes.AAPL = quote(price, 100);
            await cron(executeCron);
        }
        expect((await positions())[0]![0]).toBe(30);
        expect(meritz.orders).toEqual([]);
    });

    it('증권사가 옛 주식을 잠시 빼 두어도(0주) 닫으라고 하지 않는다', async () => {
        await lagging();
        meritzHolds(0);
        clock('18', '11:00');
        const res = await syncGET(new Request('http://localhost/api/positions/sync'));
        expect(((await res.json()) as { items: unknown[] }).items).toEqual([]);
    });
});

describe('증권사가 먼저 바꿨을 때', () => {
    it('worst: 장부에 반영하기 전에 팔아도 봇의 주식은 팔지 않는다 (봇 3주, 나 2주, 증권사 50주)', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        await position({ broker: 'meritz' });
        await bought(2, et('16', '10:00'));
        meritzHolds(50, 98);
        clock('18', '04:30');
        const order = { broker: 'meritz', symbol: 'AAPL', side: 'sell', limitPrice: 99 };
        // 목록을 못 읽었으면 몇 주가 봇의 것인지 모른다. 47주를 내 것이라고 하면 봇의 27주까지 판다.
        ctx.splits = new Error('FMP 429');
        expect((await post(ordersPOST, { ...order, quantity: 47 })).status).toBe(502);
        ctx.splits = [TEN_FOR_ONE];
        const refused = await post(ordersPOST, { ...order, quantity: 47 });
        expect(refused).toMatchObject({ status: 409, body: { manualSellable: 20 } });
        expect((await post(ordersPOST, { ...order, quantity: 20 })).status).toBe(200);
    });

    it('worst: 앱 밖에서 산 주식이 섞여 있으면 장이 열릴 때까지 팔지 못한다. "모두 매도"가 봇의 주식까지 판다', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        await position({ broker: 'meritz' });
        // 봇 3주와 증권사 앱에서 산 10주가 130주가 됐다. 장부는 아직 3주라, 127주가 내 것으로 보인다.
        meritzHolds(130, 95.7);
        ctx.splits = [TEN_FOR_ONE];
        const order = { broker: 'meritz', symbol: 'AAPL', side: 'sell', limitPrice: 99 };
        clock('18', '05:00');
        const refused = await post(ordersPOST, { ...order, quantity: 127 });
        expect(refused.status).toBe(502);
        expect(refused.body.error).toContain('봇의 주식과 가를 수 없습니다');
        clock('18', '09:31');
        await settle(101, 100);
        const { status, body } = await post(ordersPOST, { ...order, quantity: 127 });
        expect([status, body.manualSellable]).toEqual([409, 100]);
    });

    it.each([
        ['목록을 못 읽었다', new Error('FMP 429')],
        ['몇 해 전에 나눈 적이 있다', [{ ...TEN_FOR_ONE, date: '2024-06-10' }]],
        ['내일 나눈다', [{ ...TEN_FOR_ONE, date: '2026-12-18' }]],
    ])(
        '앱 밖에서 산 주식이 섞여 수량이 다를 뿐이면 매도를 막지 않는다: %s',
        async (_name, splits) => {
            process.env.BROKER = 'meritz';
            await position({ broker: 'meritz' });
            await bought(2, et('16', '10:00'));
            meritzHolds(12, 980);
            ctx.splits = splits;
            clock('17', '17:30');
            const order = { broker: 'meritz', symbol: 'AAPL', side: 'sell', limitPrice: 99 };
            expect((await post(ordersPOST, { ...order, quantity: 9 })).status).toBe(200);
        },
    );

    it('worst: 병합으로 줄어든 수량을 장부가 알기 전에 한 주 사도, 내 손절이 "다 팔았다"며 취소되지 않는다', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1);
        await position({ broker: 'meritz', quantity: 30, avgPrice: '1', stopPrice: '0.5' });
        await bought(20, et('10', '10:00'));
        await reserve({ broker: 'meritz', quantity: 20, triggerPrice: '0.9' });
        ctx.splits = [ONE_FOR_TEN];
        meritzHolds(5, 10);
        meritz.onOrder = () => {};
        clock('18', '07:30');
        const order = { broker: 'meritz', symbol: 'AAPL', side: 'buy', quantity: 1, limitPrice: 9 };
        await post(ordersPOST, order);
        expect(await firstOrder()).toEqual([2, 9, 'active']);
    });

    it('worst: 봇의 주식과 섞인 종목을 팔 때 상관없는 종목의 분할 목록까지 물어보느라 늦어지지 않는다', async () => {
        process.env.BROKER = 'paper';
        clock('17', '11:00');
        ctx.quotes = { AAPL: quote(100), IBM: quote(100) };
        await runWithBroker('paper', () => executeBuyOrder('AAPL', 10));
        await runWithBroker('paper', () => executeBuyOrder('IBM', 10));
        await position({ quantity: 4, avgPrice: '100', stopPrice: '50' });
        await bought(6, et('17', '10:00'), 'paper');
        await position({ symbol: 'IBM', quantity: 20, avgPrice: '100', stopPrice: '50' });
        await reserve({ quantity: 6, triggerPrice: '90' });
        clock('17', '11:01');
        ctx.quotes.AAPL = quote(89, 100);
        await cron(conditionsCron);
        expect(await sent()).toEqual([['sell', 6]]);
        expect(ctx.asked).toEqual([]);
    });

    it.each([
        [
            '금요일 분할을 목요일 18:00에',
            '2026-12-18',
            ['17', '15:58'],
            ['17', '18:00'],
            ['18', '09:31'],
        ],
        ['월요일 분할을 토요일에', '2026-12-21', ['18', '15:58'], ['19', '20:00'], ['21', '09:31']],
    ])(
        '%s 반영했으면 동기화가 장부를 분할로 맞춘다. 장이 열려도 두 번 바꾸지 않는다',
        async (_name, date, seenAt, syncedAt, openAt) => {
            process.env.BROKER = 'meritz';
            clock(seenAt[0]!, seenAt[1]!);
            await settle(1000);
            await position({ broker: 'meritz' });
            ctx.splits = [{ ...TEN_FOR_ONE, date }];
            meritzHolds(30, 98);
            clock(syncedAt[0]!, syncedAt[1]!);
            await syncGET(new Request('http://localhost/api/positions/sync'));
            expect((await positions())[0]).toEqual([30, 98, 80, 'open']);
            clock(openAt[0]!, openAt[1]!);
            await settle(101, 100);
            const [[quantity, , stop]] = await positions();
            expect([quantity, stop]).toEqual([30, 80]);
        },
    );

    it('목록이 안 읽히는 동안 동기화로 덮었어도, 읽히면 손절가만 따라온다', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        await position({ broker: 'meritz' });
        ctx.splits = new Error('FMP 429');
        meritzHolds(30, 98);
        clock('17', '18:00');
        const preview = await syncGET(new Request('http://localhost/api/positions/sync'));
        const { hash } = (await preview.json()) as { hash: string };
        expect((await post(syncPOST, { hash })).status).toBe(200);
        expect((await positions())[0]!.slice(2)).toEqual([800, 'open']);
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        await settle(101, 100);
        expect(await positions()).toEqual([[30, 98, 80, 'open']]);
    });

    it('worst: 한 계좌를 이미 동기화로 맞춰 두었으면, 다른 계좌의 수량으로 분할을 알아보아도 그 포지션을 두 번 곱하지 않는다', async () => {
        await seenThursday(1000);
        const { id } = await position({ quantity: 30, avgPrice: '98' });
        await position({ broker: 'meritz', quantity: 2 });
        await db.insert(schema.cronRuns).values({
            runId: 'sync-paper',
            cronType: 'holdings_sync',
            status: 'completed',
            broker: 'paper',
            startedAt: et('17', '18:00'),
            summary: {
                items: [
                    {
                        action: 'update',
                        symbol: 'AAPL',
                        positionId: id,
                        db: { quantity: 3, avgPrice: 980 },
                        broker: { quantity: 30, avgPrice: 98 },
                    },
                ],
            },
        });
        ctx.splits = [TEN_FOR_ONE];
        clock('17', '19:00');
        const holdings = [
            { symbol: 'AAPL', quantity: 20, avgPrice: 98, currency: 'USD', marketCountry: 'US' },
        ];
        await runWithBroker('meritz', () => settleSplitsByHoldings(db, holdings, new Date()));
        expect((await positions()).map(([quantity]) => quantity)).toEqual([30, 20]);
    });

    it('worst: 봇의 주식을 증권사 앱에서 똑같이 더 산 것이면, 날짜가 맞는 분할이 적혀 있어도 평단이 그대로라 분할이 아니다', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        await position({ broker: 'meritz' });
        ctx.splits = [{ date: '2026-12-18', numerator: 2, denominator: 1 }];
        clock('17', '21:00');
        const holdings = [
            { symbol: 'AAPL', quantity: 6, avgPrice: 990, currency: 'USD', marketCountry: 'US' },
        ];
        await runWithBroker('meritz', () => settleSplitsByHoldings(db, holdings, new Date()));
        expect(await positions()).toEqual([[3, 980, 800, 'open']]);
    });
});

describe('예약을 걸고 고칠 때 (실제 API)', () => {
    const stop = (over: object = {}) =>
        post(conditionsPOST, {
            broker: 'meritz',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 5,
            condition: 'price_lte',
            triggerPrice: 95,
            validDays: 30,
            ...over,
        });
    const NEAR = '주식 분할 전후입니다. 예약은 개장 30분 뒤부터 걸거나 고칠 수 있습니다.';
    beforeEach(() => {
        process.env.BROKER = 'meritz';
        ctx.quotes.AAPL = quote(1000);
    });

    it.each([
        // 가격과 증권사의 수량이 따로 바뀐다. 그때 정한 "5주, 95달러"가 어느 쪽 기준인지 알 수 없다.
        ['분할 전날 장이 끝나고', '17', '16:30', TEN_FOR_ONE, NEAR],
        ['그날 새벽', '18', '05:00', TEN_FOR_ONE, NEAR],
        ['열리자마자, 아직 반영하기 전', '18', '09:30', TEN_FOR_ONE, NEAR],
        ['월요일 분할이면 주말에도', '19', '12:00', { ...TEN_FOR_ONE, date: '2026-12-21' }, NEAR],
        ['날짜가 하루 이르게 적혔어도', '18', '05:00', { ...DOUBLE, date: '2026-12-17' }, NEAR],
        ['날짜가 하루 늦게 적혔어도', '18', '05:00', { ...DOUBLE, date: '2026-12-19' }, NEAR],
        ['분할 전날 장중에는 받는다', '17', '11:00', TEN_FOR_ONE, null],
        ['개장 30분 뒤에는 받는다', '18', '10:00', TEN_FOR_ONE, null],
        ['다음 주의 분할이면 받는다', '17', '16:30', { ...DOUBLE, date: '2026-12-22' }, null],
        ['지난주의 분할이면 받는다', '17', '16:30', { ...DOUBLE, date: '2026-12-11' }, null],
        [
            '작은 주식 배당은 분할로 보지 않는다',
            '18',
            '05:00',
            { date: '2026-12-18', numerator: 21, denominator: 20 },
            null,
        ],
    ])('%s', async (_name, day, time, split, error) => {
        clock(day, time);
        ctx.splits = [split];
        const { status, body } = await stop();
        expect([status, body.error ?? null]).toEqual(error ? [409, error] : [200, null]);
        expect(await orders()).toHaveLength(error ? 0 : 1);
    });

    it('목록을 못 읽었다고 예약을 못 걸게 하지 않는다. 분할이었으면 반영할 때 취소하고 알린다', async () => {
        await seenThursday(1000);
        ctx.splits = new Error('FMP 429');
        clock('17', '21:00');
        ctx.quotes.AAPL = { ...quote(1000), at: et('17', '16:00').getTime() };
        expect((await stop({ triggerPrice: 900 })).status).toBe(200);
        // 만든 시각은 DB의 시계로 적힌다.
        await db.update(schema.conditionalOrders).set({ createdAt: et('17', '21:00') });
        clock('18', '09:31');
        ctx.splits = [TEN_FOR_ONE];
        ctx.quotes.AAPL = quote(100);
        await cron(conditionsCron);
        expect((await orders()).map(([, , status]) => status)).toEqual(['canceled']);
        expect(ctx.mail).toHaveBeenCalledTimes(1);
        expect(meritz.orders).toEqual([]);
        clock('18', '10:35');
        ctx.splits = new Error('FMP 429');
        ctx.quotes.AAPL = quote(100);
        expect((await stop({ triggerPrice: 90 })).status).toBe(200);
    });

    it('worst: 분할한 날 아침 새 가격을 보고 5주를 50주로 고쳐도 500주가 되지 않는다. 고칠 수는 없어도 취소는 된다', async () => {
        await seenThursday(1000);
        clock('17', '15:00');
        const timed = { condition: 'at_open', triggerPrice: undefined };
        const { body } = await stop({ ...timed, side: 'buy' });
        const other = await stop();
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '08:30');
        ctx.traded = 100;
        const { id } = body.order as { id: number };
        const amended = await post(conditionsPOST, { action: 'amend', id, quantity: 50 });
        expect(amended).toMatchObject({ status: 409, body: { error: NEAR } });
        const cancel = { action: 'cancel', id: (other.body.order as { id: number }).id };
        expect((await post(conditionsPOST, cancel)).status).toBe(200);
        ctx.traded = null;
        meritzFills(101);
        for (const time of ['09:31', '09:32']) {
            clock('18', time);
            ctx.quotes.AAPL = quote(101, 100);
            await cron(conditionsCron);
        }
        expect(await sent()).toEqual([['buy', 50]]);
    });

    it('장부에 반영한 뒤에는 바로 받는다. 증권사가 아직이면 파는 것은 받지 않는다: 화면의 수량이 옛것이다', async () => {
        await seenThursday(1000);
        await bought(5, et('10', '10:00'));
        await reserve({ broker: 'meritz' });
        await heldThursday(5, 980);
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(101, 100);
        await cron(conditionsCron);
        expect(await stop()).toMatchObject({
            status: 409,
            body: { error: '증권사가 아직 주식 분할을 반영하지 않았습니다.' },
        });
        expect((await stop({ side: 'buy' })).status).toBe(200);
        meritzHolds(50, 98);
        expect((await stop({ quantity: 50 })).status).toBe(200);
        // 새 수량을 한 번 보았으면 다시 묻지 않는다. 보유 조회가 실패해도 걸 수 있다.
        msw.use(
            http.get(`${BASE}/accounts/v1/me/overseas/holdings`, () =>
                HttpResponse.json({ rsp_cd: 'X', rsp_msg: '점검 중' }, { status: 400 }),
            ),
        );
        expect((await stop({ quantity: 50 })).status).toBe(200);
    });

    it('증권사가 먼저 바꿔 저녁에 반영했어도, 장이 열릴 때까지는 받지 않는다', async () => {
        await seenThursday(1000);
        await position({ broker: 'meritz' });
        ctx.splits = [TEN_FOR_ONE];
        meritzHolds(30, 98);
        clock('17', '21:00');
        await syncGET(new Request('http://localhost/api/positions/sync'));
        expect(await recorded()).toHaveLength(1);
        ctx.splits = [];
        expect((await stop()).body.error).toBe(NEAR);
        clock('18', '09:30');
        expect((await stop()).status).toBe(200);
    });

    it('worst: 몇 주 전에 적어 둔 가격이 분할을 가리지 않는다 (12-01에 500달러, 지금 1000달러, 2:1 뒤 505달러)', async () => {
        clock('01', '15:58');
        await settle(500);
        await bought(10, et('16', '10:00'));
        clock('17', '16:30');
        ctx.quotes.AAPL = untraded(1000, 990);
        await stop({ triggerPrice: 900, quantity: 10 });
        ctx.splits = [DOUBLE];
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(505, 500);
        await cron(conditionsCron);
        expect(await firstOrder()).toEqual([20, 450, 'active']);
        expect(await sent()).toEqual([]);
    });

    it('worst: 목록에 아직 없는 분할의 아침에 수량만 50주로 고친 매수는 500주가 되지 않는다. 어느 기준인지 몰라 취소한다', async () => {
        await seenThursday(1000);
        clock('17', '15:00');
        meritz.onOrder = () => {}; // 950달러에 걸려 있다가 그날이 끝나며 사라진다.
        const { body } = await stop({ side: 'buy', triggerPrice: 950 });
        const { id } = body.order as { id: number };
        clock('18', '08:30');
        const amended = await post(conditionsPOST, { action: 'amend', id, quantity: 50 });
        expect(amended.status).toBe(200);
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(101, 100);
        await cron(conditionsCron);
        expect(await firstOrder()).toEqual([50, 950, 'canceled']);
        // 목요일에 건 것 하나뿐이고 체결되지 않았다.
        expect(await sent()).toEqual([['buy', 0]]);
    });
});

describe('장 시작 예약', () => {
    const atOpen = (over: object) =>
        reserve({
            condition: 'at_open',
            triggerPrice: null,
            createdAt: et('17', '16:30'),
            expiresAt: et('18', '09:45'),
            ...over,
        });

    it('worst: 1:10 병합: 1달러짜리 100주 매수가 10달러에 100주로 나가지 않는다', async () => {
        process.env.BROKER = 'paper';
        await seenThursday(1);
        await atOpen({ side: 'buy', quantity: 100 });
        ctx.splits = [ONE_FOR_TEN];
        // 첫 체결 전: 가격만 새 기준이고 시각은 어제다.
        clock('18', '09:31');
        ctx.quotes.AAPL = untraded(10, 1);
        await cron(conditionsCron);
        expect(await sent()).toEqual([]);
        clock('18', '09:32');
        ctx.quotes.AAPL = quote(10.1, 10);
        await cron(conditionsCron);
        expect(await sent()).toEqual([['buy', 10]]);
    });

    it('worst: 증권사의 수량으로 전날 밤에 알아본 병합이면, 개장 뒤 체결이 없어도 새 수량으로 나간다', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1);
        await bought(500, et('10', '10:00'));
        await atOpen({ broker: 'meritz', side: 'buy', quantity: 100 });
        ctx.splits = [ONE_FOR_TEN];
        meritzHolds(50, 10);
        meritzFills(10);
        clock('18', '08:00');
        await cron(reconcileCron);
        clock('18', '09:35');
        ctx.quotes.AAPL = untraded(10, 10);
        await cron(conditionsCron);
        expect(await sent()).toEqual([['buy', 10]]);
    });

    it('worst: 오늘 체결을 못 봐 가격이 옛것이어도, 오늘로 적힌 분할이 있으면 사지 않는다', async () => {
        process.env.BROKER = 'paper';
        clock('17', '15:58');
        ctx.quotes.AAPL = quote(1);
        await runWithBroker('paper', () => executeBuyOrder('AAPL', 100));
        await bought(100, et('17', '15:00'), 'paper');
        await atOpen({ side: 'buy', quantity: 100 });
        await atOpen({ side: 'sell', quantity: 40 });
        await cron(conditionsCron);
        ctx.splits = [ONE_FOR_TEN];
        clock('18', '09:35');
        ctx.quotes.AAPL = untraded(1, 1);
        await cron(conditionsCron);
        expect(await sent()).toEqual([['sell', 40]]);
        ctx.quotes.AAPL = quote(10, 10);
        clock('18', '09:36');
        await cron(conditionsCron);
        expect(await sent()).toEqual([
            ['sell', 40],
            ['buy', 10],
        ]);
    });

    it('worst: 분할인지 끝내 모르면 파는 것은 5분 뒤에 내고 사는 것은 내지 않는다', async () => {
        process.env.BROKER = 'paper';
        clock('17', '15:58');
        ctx.quotes.AAPL = quote(100);
        await runWithBroker('paper', () => executeBuyOrder('AAPL', 4));
        await bought(4, et('17', '15:00'), 'paper');
        await atOpen({ side: 'sell', quantity: 4 });
        await atOpen({ side: 'buy', quantity: 5 });
        await cron(conditionsCron);
        ctx.splits = new Error('FMP 429');
        for (const [time, expected] of [
            ['09:34', []],
            ['09:35', [['sell', 4]]],
            ['09:44', [['sell', 4]]],
        ] as const) {
            clock('18', time);
            ctx.quotes.AAPL = quote(70, 100);
            await cron(conditionsCron);
            expect(await sent()).toEqual(expected);
        }
    });

    it('시세가 안 오면 5분까지만 기다리고 낸다. 분할 목록까지 못 읽어도 그렇다', async () => {
        process.env.BROKER = 'paper';
        await seenThursday(100);
        await atOpen({ side: 'buy', quantity: 3 });
        ctx.splits = new Error('FMP 429');
        clock('18', '09:34');
        ctx.quotes.AAPL = untraded(100, 99);
        await cron(conditionsCron);
        expect(await sent()).toEqual([]);
        clock('18', '09:35');
        await cron(conditionsCron);
        expect(await sent()).toEqual([['buy', 3]]);
    });
});

describe('전일 종가: 우리가 본 것과 공급자의 것 가운데 지금 가격에 가까운 쪽', () => {
    it('조금 다른 것은 공급자의 것이 맞다. 우리는 마감 몇 분 전의 가격을 보았을 뿐이다', () => {
        const pick = (previousClose: number | null, prior?: number) =>
            withPriorClose({ price: 105, previousClose }, prior).previousClose;
        expect(pick(100, 101)).toBe(100);
        expect(pick(1000, 101)).toBe(101);
        expect(pick(100, 1000)).toBe(100);
        expect(pick(1000)).toBe(1000);
        expect(pick(null, 101)).toBeNull();
    });

    const session = (price: number, previousClose: number) => ({
        ...quote(price, previousClose),
        open: price,
        dayHigh: price * 1.01,
        dayLow: price * 0.99,
    });
    const arrange = async (over: object) => {
        process.env.BROKER = 'paper';
        clock('17', '15:58');
        ctx.quotes.AAPL = quote(1000);
        await runWithBroker('paper', () => executeBuyOrder('AAPL', 10));
        await bought(10, et('17', '15:00'), 'paper');
        await reserve({
            quantity: 10,
            triggerPrice: null,
            triggerBasis: 'prev_close',
            triggerPct: '-5',
            ...over,
        });
        await cron(conditionsCron);
    };

    it('worst: 목록이 30분 넘게 안 읽혀도 "전일 종가보다 5% 내리면"이 1% 오른 날 나가지 않는다', async () => {
        await arrange({});
        ctx.splits = new Error('FMP 429');
        for (const time of ['09:31', '09:59', '10:00']) {
            clock('18', time);
            ctx.quotes.AAPL = session(101, 100);
            await cron(conditionsCron);
        }
        expect(await sent()).toEqual([]);
    });

    it('worst: 어제 마지막 시세 하나가 깨졌어도 "전일 종가보다 5% 오르면"이 나가지 않는다', async () => {
        await arrange({ condition: 'price_gte', triggerPct: '5' });
        clock('17', '15:59');
        ctx.quotes.AAPL = { ...quote(500, 990), open: 995, dayHigh: 1005, dayLow: 500 };
        await cron(conditionsCron);
        clock('18', '09:40');
        ctx.quotes.AAPL = session(1005, 1000);
        await cron(conditionsCron);
        expect(await sent()).toEqual([]);
    });
});

describe('기다리는 동안', () => {
    /** 오늘의 손실 한도는 200달러다. */
    const lossLimit = () =>
        db.insert(schema.cronRuns).values({
            runId: 'exec-thu',
            cronType: 'execute',
            status: 'completed',
            broker: 'meritz',
            startedAt: et('17', '15:42'),
            summary: {
                sizing: { equity: 10000, slots: 5, slotsSource: 'prices', dailyLossLimit: 200 },
            },
        });

    it('worst: 분할인지 가리는 종목의 가격 차이를 오늘의 손실로 세지 않는다 (5:4)', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(100);
        await position({ broker: 'meritz', quantity: 200, avgPrice: '100', stopPrice: '50' });
        await lossLimit();
        ctx.splits = new Error('FMP 429');
        clock('18', '09:32');
        ctx.quotes = { AAPL: quote(80, 100) };
        await cron(executeCron);
        const [run] = await db
            .select()
            .from(schema.cronRuns)
            .where(eq(schema.cronRuns.status, 'completed'))
            .orderBy(desc(schema.cronRuns.startedAt));
        expect(run.outcome).toBe('completed');
        expect(ctx.mail.mock.calls.map(([title]: unknown[]) => title)).toEqual([
            '분할 확인 중: AAPL',
        ]);
    });

    it('worst: 손실 한도를 넘긴 날에도, 분할인지 가리는 종목을 "시세 공백"으로 세어 팔지 않는다', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        await position({ broker: 'meritz' });
        await lossLimit();
        await db.insert(schema.trades).values({
            symbol: 'MSFT',
            side: 'sell',
            orderType: 'market',
            quantity: 5,
            price: '400',
            executedAt: et('18', '09:31'),
            mode: 'auto',
            realizedPnl: '-900',
            broker: 'meritz',
        });
        ctx.splits = new Error('FMP 429');
        meritzHolds(30);
        for (const time of ['09:32', '09:37', '09:42']) {
            clock('18', time);
            ctx.quotes.AAPL = quote(101, 100);
            await cron(executeCron);
        }
        expect(await positions()).toEqual([[3, 980, 800, 'open']]);
        expect(meritz.orders).toEqual([]);
    });

    it('worst: 가격을 적는 쓰기 하나가 실패해도, 기다리기로 한 종목은 그대로 기다린다', async () => {
        process.env.BROKER = 'paper';
        clock('17', '15:58');
        ctx.quotes.AAPL = quote(1000);
        await runWithBroker('paper', () => executeBuyOrder('AAPL', 10));
        await bought(10, et('17', '15:00'), 'paper');
        await reserve({ quantity: 10 });
        await cron(conditionsCron);
        ctx.splits = new Error('FMP 429');
        vi.spyOn(console, 'error').mockImplementation(() => {});
        ctx.marksWriteDown = true;
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(101, 100);
        await cron(conditionsCron);
        expect(await sent()).toEqual([]);
    });
});

describe('포지션 청산 (실제 API)', () => {
    const arrange = async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        const { id } = await position({ broker: 'meritz' });
        meritzHolds(30, 98);
        meritzFills(101);
        clock('18', '09:31');
        ctx.quotes.AAPL = quote(101, 100);
        return () =>
            closePOST(
                new Request(`http://localhost/api/positions/${id}/close`, {
                    method: 'POST',
                    body: '{}',
                }),
            );
    };

    it('worst: 분할한 날 첫 크론보다 먼저 눌러도 30주를 다 판다. 3주만 팔고 장부를 닫지 않는다', async () => {
        const close = await arrange();
        ctx.splits = [TEN_FOR_ONE];
        expect((await close()).status).toBe(200);
        expect(await db.select().from(schema.trades)).toMatchObject([{ quantity: 30 }]);
    });

    it('worst: 개장 직후 시세가 아직 어제 것이어도, 증권사가 먼저 바꾼 수량으로 알고 30주를 다 판다', async () => {
        const close = await arrange();
        ctx.splits = [TEN_FOR_ONE];
        ctx.quotes.AAPL = untraded(1000, 990);
        expect((await close()).status).toBe(200);
        expect(await db.select().from(schema.trades)).toMatchObject([{ quantity: 30 }]);
        expect(meritz.holdings).toEqual([]);
    });

    it('분할인지 가릴 수 없으면 잠시 뒤 다시 하라고 한다. 확인하다 실패하면 막지 않는다', async () => {
        const close = await arrange();
        ctx.splits = new Error('FMP 429');
        expect((await close()).status).toBe(409);
        expect(meritz.orders).toEqual([]);
        ctx.marksDown = true;
        expect((await close()).status).toBe(200);
    });
});

describe('늦게 장부에 오르는 분할 앞의 체결', () => {
    it('애프터장에 체결된 지정가를 밤 9시에 알게 됐어도 분할 앞의 체결이다', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(1000);
        clock('17', '17:00');
        meritz.today = '20261217';
        meritz.onOrder = () => {};
        await post(ordersPOST, {
            broker: 'meritz',
            symbol: 'AAPL',
            side: 'buy',
            quantity: 10,
            limitPrice: 1000,
        });
        meritz.orders[0]!.fills.push({ qty: 10, price: 1000 });
        clock('17', '21:00');
        await ordersGET(new Request('http://localhost/api/orders'));
        ctx.splits = [TEN_FOR_ONE];
        clock('18', '09:31');
        await settle(101, 100);
        const net = await runWithBroker('meritz', () => getManualNetBySymbol(db));
        expect(Object.fromEntries(net)).toEqual({ AAPL: 100 });
    });

    it('봇의 매수를 다음 날 아침에 복구해도 산 때는 어제다', async () => {
        process.env.BROKER = 'meritz';
        await seenThursday(980);
        meritz.orders.push({
            date: '20261217',
            no: 77,
            symbol: 'AAPL',
            exch: 'OQ',
            side: '2',
            qty: 3,
            fills: [{ qty: 3, price: 980 }],
            stat: '0',
            cancelQty: 0,
            time: '2026-12-18 05:45:00',
        });
        await db.insert(schema.orderTracking).values({
            idempotencyKey: 'exec-1-AAPL-buy',
            clientOrderId: 'c-1',
            symbol: 'AAPL',
            side: 'buy',
            quantity: 3,
            status: 'pending',
            tossOrderId: '20261217-77',
            submittedAt: et('17', '15:45'),
            broker: 'meritz',
        });
        ctx.splits = [TEN_FOR_ONE];
        meritzHolds(30);
        clock('18', '08:00');
        await cron(reconcileCron);
        clock('18', '09:32');
        await settle(99, 98);
        expect((await positions())[0]!.slice(0, 2)).toEqual([30, 98]);
    });
});

it('worst: 분할을 반영한 뒤에 알게 된 그 앞의 봇 매수는 옛 수량으로 장부에 올리지 않는다. 사람이 본다', async () => {
    process.env.BROKER = 'meritz';
    await seenThursday(980);
    ctx.splits = [TEN_FOR_ONE];
    clock('18', '09:31');
    await settle(99, 98);
    await db.insert(schema.orderTracking).values({
        idempotencyKey: 'exec-1-AAPL-buy',
        clientOrderId: 'c-1',
        symbol: 'AAPL',
        side: 'buy',
        quantity: 3,
        filledPrice: '980',
        status: 'filled',
        submittedAt: et('17', '15:45'),
        // 24시간 안의 것만 복구한다. DB의 시계는 진짜 지금이다.
        resolvedAt: sql`now()`,
        broker: 'meritz',
    });
    meritzHolds(30);
    clock('18', '10:00');
    await cron(reconcileCron);
    expect(await positions()).toEqual([]);
    expect(await db.select().from(schema.orderTracking)).toMatchObject([
        { status: 'needs_review' },
    ]);
});

it('분할 앞의 분석인지는 반영한 시각으로 가른다. 전날 밤의 분석은 아직 옛 가격의 봉을 본 것이다', async () => {
    await seenThursday(1000);
    ctx.splits = [TEN_FOR_ONE];
    expect(await lastSplitAt(db, 'AAPL')).toBeNull();
    const at = clock('18', '09:31');
    await settle(101, 100);
    await db.update(schema.stockSplits).set({ appliedAt: at });
    expect(await lastSplitAt(db, 'AAPL')).toEqual(at);
});
