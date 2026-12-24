// @vitest-environment node
/**
 * 두 계좌 동시 운용 통합 테스트 — 목 DB가 아니라 **실제 Postgres**(PGlite, 인프로세스)에 마이그레이션을
 * 전부 올리고, execute · reconcile 크론과 수동 청산 엔드포인트를 그대로 돌린다.
 *
 * 계좌는 둘: 가상 계좌(`paper`, lib/trading/paper.ts)와 메리츠(실제 클라이언트 → MSW 가짜 서버).
 * 가짜인 것은 시세·일봉(FMP)과 거래 달력뿐이다. 여기서 확인하는 것은 목으로는 볼 수 없는 것들 —
 * 계좌 범위 조건이 실제 SQL로 맞는지, 한 종목을 두 계좌가 각자 들 수 있는지(유니크 인덱스),
 * 한 계좌의 장애가 다른 계좌의 청산을 막지 않는지.
 */
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { and, eq, sql } from 'drizzle-orm';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import * as schema from '../../../lib/db/schema';
import { runWithBroker } from '../../../lib/broker-context';
import { resetPaperAccount } from '../../../lib/trading/paper';
import type { Db } from '../../../lib/db';
import type { DailyBar } from '../../../lib/strategy/mean-reversion';
import {
    BASE,
    handlers,
    resetState,
    state as meritz,
    type FakeOrder,
} from '../../../lib/trading/meritz/__tests__/mock-server';

const { ctx } = vi.hoisted(() => ({
    ctx: { db: null as unknown, prices: {} as Record<string, number>, minutesLeft: 10 },
}));

vi.mock('../../_lib/db', () => ({ getDb: () => ctx.db }));
// 거래 달력: 지금이 거래일의 마감 10분 전(판단 창 안)이라고 본다. 시계는 실제 시계 그대로다 —
// DB의 now()와 JS Date가 어긋나면 "오늘" 집계가 깨진다.
vi.mock('@y0ngha/siglens-core', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    isEtRegularSessionOpen: () => true,
    isUsTradingDay: () => true,
    minutesUntilUsMarketClose: () => ctx.minutesLeft,
}));
// 정규장의 시작과 끝도 같은 기준이다(마감까지 `minutesLeft`분, 정규장은 390분). 실제 시계로 두면 미국 동부 00:00 ~ 09:30에
// 돌릴 때 개장이 아직 오지 않은 때가 되어, 감시 크론이 앞 틱에서 본 것을 지난 장의 것으로 센다.
vi.mock('../../../lib/market-session', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    regularSession: (now: Date) => {
        const end = now.getTime() + ctx.minutesLeft * 60_000;
        return { kind: 'regular', start: end - 390 * 60_000, end };
    },
}));
// 예약의 유효 기간은 실제 달력으로 정해진다. 마감 직전에 테스트가 돌아도 같은 결과가 나오게 고정한다.
vi.mock('../../_lib/session', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    nextSession: (now: Date) => new Date(now.getTime() + 6 * 3_600_000),
}));
vi.mock('../../../lib/data/live-price', () => ({
    fetchLivePrice: async (symbol: string) => ctx.prices[symbol] ?? null,
    fetchLivePriceDetail: async (symbol: string) => {
        const price = ctx.prices[symbol] ?? null;
        return price == null
            ? { source: 'fmp_quote', price: null, reason: 'empty_response' }
            : { source: 'fmp_quote', price, previousClose: price };
    },
}));
vi.mock('../../../lib/analysis/daily-bars', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    fetchDailyBars: async (symbol: string, price: number) => bars(symbol, price),
}));
vi.mock('../../../lib/sleep', () => ({ sleep: async () => {} }));
vi.mock('../../../lib/trading/_util', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    delay: async () => {},
}));

/**
 * 260거래일 일봉. 완만한 상승(80 → 110) 뒤 마지막 봉의 종가가 실시간 가격이다.
 * DIP는 가격이 104라 200일선 위에서 이틀 연속 내린 꼴(RSI(2) ≈ 0) — 진입 신호. SPY·FLAT은 계속 오른다.
 */
function bars(symbol: string, price: number): DailyBar[] {
    const out: DailyBar[] = [];
    const day = new Date();
    for (let i = 0; i < 260; i++) {
        while (day.getUTCDay() === 0 || day.getUTCDay() === 6) day.setUTCDate(day.getUTCDate() - 1);
        const close =
            i === 0 ? price : symbol === 'DIP' && i === 1 ? 107 : 110 - (i - 1) * (30 / 258);
        out.unshift({
            date: day.toISOString().slice(0, 10),
            open: close,
            high: close + 1,
            low: close - 1,
            close,
        });
        day.setUTCDate(day.getUTCDate() - 1);
    }
    return out;
}

const kstStamp = (d: Date) => new Date(d.getTime() + 9 * 3_600_000).toISOString();

/** 메리츠 가짜 서버가 체결과 함께 잔고·현금까지 움직이게 한다(기본 구현은 주문 목록만 쌓는다). */
function wireMeritzAccount(cashUsd: number): void {
    let cash = cashUsd;
    const setCash = () => {
        meritz.cash = [{ crcd: 'USD', oder_crnc_oder_able_camt: cash.toFixed(4) }];
    };
    setCash();
    meritz.onOrder = (o: FakeOrder) => {
        const now = kstStamp(new Date());
        o.date = now.slice(0, 10).replaceAll('-', '');
        o.time = now.slice(0, 19).replace('T', ' ');
        meritz.today = o.date;
        const price = ctx.prices[o.symbol];
        o.fills.push({ qty: o.qty, price });
        const held = meritz.holdings.find((h) => h.symbol === o.symbol);
        const qty = Number(held?.qty ?? 0) + (o.side === '2' ? o.qty : -o.qty);
        meritz.holdings = meritz.holdings.filter((h) => h.symbol !== o.symbol);
        if (qty > 0) {
            meritz.holdings.push({
                symbol: o.symbol,
                exch: o.exch,
                qty: String(qty),
                sellable: String(qty),
            });
        }
        cash += (o.side === '2' ? -1 : 1) * o.qty * price;
        setCash();
    };
}

const msw = setupServer(...handlers);
let pg: PGlite;
let socket: PGLiteSocketServer;
let pool: Pool;
let db: Db;

const cronReq = (name: string) =>
    new Request(`http://localhost/api/cron/${name}?force=1`, {
        headers: { authorization: 'Bearer test-secret' },
    });

const openPositions = () =>
    db.select().from(schema.positions).where(eq(schema.positions.status, 'open'));
const positionOf = async (broker: string) =>
    (await openPositions()).find((p) => p.broker === broker && p.symbol === 'DIP');

beforeAll(async () => {
    pg = await PGlite.create();
    socket = new PGLiteSocketServer({ db: pg, host: '127.0.0.1', port: 0 });
    await socket.start();
    // 연결 하나 — PGlite는 세션이 하나라, 연결이 여럿이면 한 계좌의 트랜잭션에 다른 계좌의 쿼리가 섞인다.
    pool = new Pool({
        connectionString: `postgres://postgres@${socket.getServerConn()}/postgres`,
        max: 1,
    });
    db = drizzle(pool, { schema });
    ctx.db = db;
    await migrate(db, { migrationsFolder: 'drizzle' });

    await db.insert(schema.watchlist).values([
        { symbol: 'DIP', companyName: 'Dip Inc' },
        { symbol: 'FLAT', companyName: 'Flat Inc' },
    ]);
    // 마이그레이션이 일부 설정 행을 이미 넣어 둔다 — 덮어쓴다.
    const setConfig = (key: string, value: unknown) =>
        db
            .insert(schema.config)
            .values({ key, value })
            .onConflictDoUpdate({ target: schema.config.key, set: { value } });
    await setConfig('trading_mode', 'auto');
    // 지수 트랙은 이 테스트의 대상이 아니다 — 꺼 두면 몫 전부가 개별종목으로 간다.
    await setConfig('idx_track_enabled', false);

    Object.assign(process.env, {
        BROKER: 'paper,meritz',
        CRON_SECRET: 'test-secret',
        DISABLE_AUTH: 'true',
        PAPER_CASH_USD: '10000',
        MERITZ_BASE_URL: BASE,
        MERITZ_APP_KEY: 'app-key',
        MERITZ_SECRET_KEY: 'secret-key',
        MERITZ_MAC_ADDRESS: 'AABBCCDDEEFF',
    });
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;

    resetState();
    meritz.listings = { DIP: 'OQ', FLAT: 'OQ' };
    wireMeritzAccount(4000);
    msw.listen({ onUnhandledRequest: 'error' });

    ctx.prices = { DIP: 104, FLAT: 111, SPY: 111 };
}, 60_000);

afterAll(async () => {
    msw.close();
    await pool?.end();
    await socket?.stop();
    await pg?.close();
});

describe('두 계좌 동시 운용 (paper + meritz, 실제 Postgres)', () => {
    const doneBrokers = async () =>
        (await db.select().from(schema.cronRuns).where(eq(schema.cronRuns.cronType, 'execute')))
            .filter(
                (r) => (r.summary as { decisionPhase?: string } | null)?.decisionPhase === 'done',
            )
            .map((r) => r.broker)
            .sort();

    it('판단 틱에 메리츠가 죽어 있으면 가상 계좌만 사고, 메리츠의 판단은 끝난 것으로 적지 않는다', async () => {
        msw.use(http.all(`${BASE}/*`, () => HttpResponse.error()));
        const { GET } = await import('../execute');
        const res = await GET(cronReq('execute'));
        msw.resetHandlers();
        const body = (await res.json()) as { brokers: Record<string, unknown> };
        expect(Object.keys(body.brokers)).toEqual(['paper', 'meritz']);

        expect((await openPositions()).map((p) => `${p.broker}:${p.symbol}`)).toEqual([
            'paper:DIP',
        ]);
        expect(await doneBrokers()).toEqual(['paper']);
    }, 60_000);

    it('다음 틱에 메리츠가 뒤늦게 산다. 가상 계좌의 포지션, 판단 기록에 막히지 않고, 가상 계좌는 다시 사지 않는다', async () => {
        const { GET } = await import('../execute');
        const res = await GET(cronReq('execute'));
        expect(res.status).toBe(200);

        // 한 종목을 두 계좌가 각자 든다 — (broker, symbol) 유니크 인덱스.
        const open = await openPositions();
        expect(open.map((p) => `${p.broker}:${p.symbol}`).sort()).toEqual([
            'meritz:DIP',
            'paper:DIP',
        ]);
        const paper = open.find((p) => p.broker === 'paper')!;
        const mz = open.find((p) => p.broker === 'meritz')!;
        // 칸 = 총자산 ÷ 8, 정수 주: $10,000 → $1,250 → 12주, $4,000 → $500 → 4주.
        expect(paper.quantity).toBe(12);
        expect(mz.quantity).toBe(4);
        expect(Number(paper.avgPrice)).toBe(104);
        expect(Number(mz.avgPrice)).toBe(104);
        // 재난 손절가는 진입 때 고정된다.
        expect(Number(paper.stopPrice)).toBeLessThan(104);
        expect(Number(mz.stopPrice)).toBeLessThan(104);

        // 체결·주문 추적·런 기록이 전부 계좌를 달고 있다.
        const trades = await db.select().from(schema.trades);
        expect(trades.map((t) => `${t.broker}:${t.side}:${t.quantity}`).sort()).toEqual([
            'meritz:buy:4',
            'paper:buy:12',
        ]);
        const tracked = await db.select().from(schema.orderTracking);
        expect(tracked.map((o) => `${o.broker}:${o.status}`).sort()).toEqual([
            'meritz:filled',
            'paper:filled',
        ]);
        expect(tracked.find((o) => o.broker === 'meritz')!.tossOrderId).toMatch(/^\d{8}-\d+$/);
        expect(tracked.find((o) => o.broker === 'paper')!.tossOrderId).toMatch(/^paper-/);
        expect(await doneBrokers()).toEqual(['meritz', 'paper']);

        // 브로커 쪽 실제 잔고도 각자 움직였다.
        const { runWithBroker } = await import('../../../lib/broker-context');
        const { getBuyingPower, getHoldings } = await import('../../../lib/trading/account');
        expect(await runWithBroker('paper', () => getBuyingPower('USD'))).toBe(10_000 - 12 * 104);
        expect(await runWithBroker('meritz', () => getBuyingPower('USD'))).toBe(4000 - 4 * 104);
        expect(await runWithBroker('paper', () => getHoldings())).toMatchObject([
            { symbol: 'DIP', quantity: 12 },
        ]);
    }, 60_000);

    it('두 계좌 모두 판단을 끝낸 뒤의 틱은 아무것도 더 사지 않는다 (계좌별 하루 1회 판단)', async () => {
        const { GET } = await import('../execute');
        await GET(cronReq('execute'));
        expect(await db.select().from(schema.trades)).toHaveLength(2);
        expect(await openPositions()).toHaveLength(2);
    }, 60_000);

    /** reconcile을 한 번 돌리고 계좌별 보유 불일치 건수를 돌려준다. */
    const mismatches = async () => {
        const { GET } = await import('../reconcile');
        await db.delete(schema.cronRuns).where(eq(schema.cronRuns.cronType, 'reconcile'));
        expect((await GET(cronReq('reconcile'))).status).toBe(200);
        const runs = await db
            .select()
            .from(schema.cronRuns)
            .where(eq(schema.cronRuns.cronType, 'reconcile'));
        return Object.fromEntries(
            runs.map((r) => [
                r.broker,
                (r.summary as { holdingsMismatches?: number }).holdingsMismatches,
            ]),
        );
    };

    it('reconcile: 장부와 브로커 보유를 계좌별로 대조한다. 한 계좌의 불일치는 그 계좌에만 잡힌다', async () => {
        expect(await mismatches()).toEqual({ paper: 0, meritz: 0 });

        // 메리츠 장부만 1주 틀리게 만든다.
        const mz = (await positionOf('meritz'))!;
        await db
            .update(schema.positions)
            .set({ quantity: 5 })
            .where(eq(schema.positions.id, mz.id));
        expect(await mismatches()).toEqual({ paper: 0, meritz: 1 });
        await db
            .update(schema.positions)
            .set({ quantity: 4 })
            .where(eq(schema.positions.id, mz.id));
    }, 60_000);

    it('보유 동기화는 계좌를 골라서 한다. 메리츠 장부를 메리츠 보유로 고치고 가상 계좌는 건드리지 않는다', async () => {
        const sync = await import('../../positions/sync');
        const at = (broker: string, init?: RequestInit) =>
            new Request(`http://localhost/api/positions/sync?broker=${broker}`, init);
        const paperBefore = (await positionOf('paper'))!;

        // 메리츠 장부만 틀리게: 수량 9주(브로커는 4주).
        const mz = (await positionOf('meritz'))!;
        await db
            .update(schema.positions)
            .set({ quantity: 9 })
            .where(eq(schema.positions.id, mz.id));

        // 가상 계좌 쪽 미리보기에는 메리츠의 차이가 보이지 않는다.
        const paperPreview = (await (await sync.GET(at('paper'))).json()) as { items: unknown[] };
        expect(paperPreview.items).toEqual([]);

        const preview = (await (await sync.GET(at('meritz'))).json()) as {
            hash: string;
            items: Array<{ action: string; symbol: string; broker: { quantity: number } }>;
        };
        expect(preview.items).toHaveLength(1);
        expect(preview.items[0]).toMatchObject({
            action: 'update',
            symbol: 'DIP',
            broker: { quantity: 4 },
        });

        const applied = await sync.POST(
            at('meritz', { method: 'POST', body: JSON.stringify({ hash: preview.hash }) }),
        );
        expect(applied.status).toBe(200);
        expect(((await applied.json()) as { applied: number }).applied).toBe(1);

        // 수량·평단이 메리츠 값으로 — 가짜 서버의 평단은 247.1084.
        const fixed = (await positionOf('meritz'))!;
        expect(fixed.quantity).toBe(4);
        expect(Number(fixed.avgPrice)).toBeCloseTo(247.1084, 4);
        expect(await positionOf('paper')).toEqual(paperBefore);
        // 장부 교정은 체결이 아니다 — trades는 그대로, 감사 행은 그 계좌로 남는다.
        expect(await db.select().from(schema.trades)).toHaveLength(2);
        const audit = await db
            .select()
            .from(schema.cronRuns)
            .where(eq(schema.cronRuns.cronType, 'holdings_sync'));
        expect(audit.map((r) => r.broker)).toEqual(['meritz']);
        expect(await mismatches()).toEqual({ paper: 0, meritz: 0 });
    }, 60_000);

    const placeManual = async (order: Record<string, unknown>) => {
        const { POST } = await import('../../orders');
        return POST(
            new Request('http://localhost/api/orders', {
                method: 'POST',
                body: JSON.stringify(order),
            }),
        );
    };
    const paperAccount = async () => {
        const { GET } = await import('../../accounts');
        const accounts = (await (
            await GET(new Request('http://localhost/api/accounts'))
        ).json()) as Array<{
            broker: string;
            cash: number;
            holdings: Array<Record<string, unknown>>;
        }>;
        return accounts.find((a) => a.broker === 'paper')!;
    };

    it('수동 매수는 봇 장부에 닿지 않는다. 포지션, 체결, 보유 대조가 그대로다', async () => {
        const cashBefore = (await paperAccount()).cash;
        const res = await placeManual({ broker: 'paper', symbol: 'dip', side: 'buy', quantity: 3 });
        expect(res.status).toBe(200);
        expect((await res.json()).order).toMatchObject({
            broker: 'paper',
            symbol: 'DIP',
            side: 'buy',
            status: 'filled',
            filledQuantity: 3,
            filledPrice: '104',
        });

        // 봇의 장부는 그대로다: 체결 2건(계좌별 매수 1건씩), 가상 계좌 포지션 12주.
        expect(await db.select().from(schema.trades)).toHaveLength(2);
        expect((await positionOf('paper'))?.quantity).toBe(12);
        expect(await db.select().from(schema.orderTracking)).toHaveLength(2);

        // 계좌에는 15주가 있고, 그중 3주가 수동 몫이다.
        const account = await paperAccount();
        expect(account.cash).toBeCloseTo(cashBefore - 3 * 104, 6);
        expect(account.holdings).toEqual([
            expect.objectContaining({
                symbol: 'DIP',
                quantity: 15,
                botQuantity: 12,
                manualQuantity: 3,
            }),
        ]);

        // DIP는 봇 관리 종목이라, 수동 몫을 덜어내지 않으면 "DB 12주 vs 브로커 15주" 불일치다.
        expect(await mismatches()).toEqual({ paper: 0, meritz: 0 });
    }, 60_000);

    it('수동 매도는 수동 몫까지만: 봇이 운용 중인 주식은 팔 수 없다', async () => {
        const refused = await placeManual({
            broker: 'paper',
            symbol: 'DIP',
            side: 'sell',
            quantity: 4,
        });
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ manualSellable: 3 });
        expect(await db.select().from(schema.manualOrders)).toHaveLength(1);

        const sold = await placeManual({
            broker: 'paper',
            symbol: 'DIP',
            side: 'sell',
            quantity: 2,
        });
        expect((await sold.json()).order).toMatchObject({ status: 'filled', filledQuantity: 2 });
        expect((await paperAccount()).holdings[0]).toMatchObject({
            quantity: 13,
            botQuantity: 12,
            manualQuantity: 1,
        });
        expect((await positionOf('paper'))?.quantity).toBe(12);
        expect(await mismatches()).toEqual({ paper: 0, meritz: 0 });
    }, 60_000);

    it('수동 주문은 고른 계좌로 나간다. 메리츠에서 사고 판다', async () => {
        const before = meritz.orders.length;
        const buy = await placeManual({
            broker: 'meritz',
            symbol: 'FLAT',
            side: 'buy',
            quantity: 1,
        });
        expect((await buy.json()).order).toMatchObject({ broker: 'meritz', status: 'filled' });
        const sell = await placeManual({
            broker: 'meritz',
            symbol: 'FLAT',
            side: 'sell',
            quantity: 1,
        });
        expect((await sell.json()).order).toMatchObject({ broker: 'meritz', status: 'filled' });
        expect(meritz.orders).toHaveLength(before + 2);

        // 봇의 메리츠 포지션(DIP 4주)은 수동으로 팔 수 없다.
        const refused = await placeManual({
            broker: 'meritz',
            symbol: 'DIP',
            side: 'sell',
            quantity: 1,
        });
        expect(refused.status).toBe(409);
        expect(await db.select().from(schema.trades)).toHaveLength(2);

        const { GET } = await import('../../orders');
        const list = (await (
            await GET(new Request('http://localhost/api/orders'))
        ).json()) as Array<{
            broker: string;
        }>;
        expect(list.map((o) => o.broker).sort()).toEqual(['meritz', 'meritz', 'paper', 'paper']);
    }, 60_000);

    it('봇 매수가 아직 포지션이 되지 않았으면 그 수량은 수동으로 팔 수 없다 (미체결, 확인 필요)', async () => {
        // 가상 계좌: DIP 13주 = 봇 포지션 12 + 수동 1.
        const claim = (over: Partial<typeof schema.orderTracking.$inferInsert>) =>
            db.insert(schema.orderTracking).values({
                idempotencyKey: `claim-${crypto.randomUUID()}`,
                symbol: 'DIP',
                side: 'buy',
                quantity: 1,
                status: 'needs_review',
                broker: 'paper',
                ...over,
            });
        // 다른 계좌의 주문, 7일이 지난 확인 필요, 매도 주문은 이 계좌의 봇 매수 몫이 아니다.
        await claim({ broker: 'meritz' });
        await claim({ submittedAt: new Date(Date.now() - 8 * 86_400_000) });
        await claim({ side: 'sell', status: 'pending' });
        expect((await paperAccount()).holdings[0]).toMatchObject({
            botQuantity: 12,
            manualQuantity: 1,
        });

        await claim({});
        expect((await paperAccount()).holdings[0]).toMatchObject({
            quantity: 13,
            botQuantity: 13,
            manualQuantity: 0,
        });
        const sellOne = () =>
            placeManual({ broker: 'paper', symbol: 'DIP', side: 'sell', quantity: 1 });
        // 봇의 매도가 나가 있는 동안에는 내 수량을 셀 수 없다. 거절(409)이 아니라 주문 없는 502라, 예약이면 다시 본다.
        const unknown = await sellOne();
        expect(unknown.status).toBe(502);
        expect(await unknown.json()).not.toHaveProperty('order');
        await db
            .delete(schema.orderTracking)
            .where(
                and(
                    eq(schema.orderTracking.side, 'sell'),
                    sql`${schema.orderTracking.idempotencyKey} like 'claim-%'`,
                ),
            );
        const refused = await sellOne();
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ manualSellable: 0 });

        await db
            .delete(schema.orderTracking)
            .where(sql`${schema.orderTracking.idempotencyKey} like 'claim-%'`);
        expect((await paperAccount()).holdings[0]).toMatchObject({ manualQuantity: 1 });
    }, 60_000);

    it('수동 몫은 시간순으로 센다. 앱 밖에서 산 주식을 앱에서 판 기록이 나중에 산 주식을 지우지 않는다', async () => {
        const { getManualNetBySymbol } = await import('../../../lib/db/manual-orders');
        const fill = (side: string, quantity: number) =>
            db.insert(schema.manualOrders).values({
                broker: 'paper',
                symbol: 'FLAT',
                side,
                quantity,
                status: 'filled',
                filledQuantity: quantity,
                clientOrderId: `net-${crypto.randomUUID()}`,
            });
        await fill('sell', 10); // 앱 밖에서 산 10주를 앱에서 팔았다
        await fill('buy', 10); // 그 뒤 앱에서 10주를 샀다
        await fill('sell', 4);
        const net = await runWithBroker('paper', () => getManualNetBySymbol(db));
        // FLAT: max(0, −10) + 10 − 4 = 6. DIP: 3 − 2 = 1. 메리츠의 FLAT(샀다 팔았다 = 0)은 싣지 않는다.
        expect(Object.fromEntries(net)).toEqual({ FLAT: 6, DIP: 1 });
        expect((await runWithBroker('meritz', () => getManualNetBySymbol(db))).size).toBe(0);

        await db
            .delete(schema.manualOrders)
            .where(sql`${schema.manualOrders.clientOrderId} like 'net-%'`);
    }, 60_000);

    it('worst: 메리츠 API가 죽어도 가상 계좌의 재난 손절은 나간다 (계좌 격리, 원칙 7)', async () => {
        const stop = Number((await positionOf('paper'))!.stopPrice);
        ctx.prices.DIP = Math.floor(stop) - 1;
        msw.use(http.all(`${BASE}/*`, () => HttpResponse.error()));

        const { GET } = await import('../execute');
        const res = await GET(cronReq('execute'));
        msw.resetHandlers();
        expect(res.status).toBeLessThan(500);

        expect(await positionOf('paper')).toBeUndefined();
        const sells = await db
            .select()
            .from(schema.trades)
            .where(and(eq(schema.trades.side, 'sell'), eq(schema.trades.broker, 'paper')));
        expect(sells).toHaveLength(1);
        expect(sells[0]).toMatchObject({ quantity: 12, symbol: 'DIP' });
        expect(Number(sells[0].realizedPnl)).toBeLessThan(0);

        // 봇은 제 12주만 팔았다 — 수동으로 산 1주는 계좌에 남고, 봇 포지션으로 다시 잡히지 않는다.
        expect((await paperAccount()).holdings[0]).toMatchObject({
            symbol: 'DIP',
            quantity: 1,
            botQuantity: 0,
            manualQuantity: 1,
        });
        expect(await mismatches()).toEqual({ paper: 0, meritz: 0 });

        // 메리츠 포지션은 장부에 그대로 — 닫힌 척하지 않는다.
        expect((await positionOf('meritz'))?.quantity).toBe(4);
        expect(
            await db
                .select()
                .from(schema.trades)
                .where(and(eq(schema.trades.side, 'sell'), eq(schema.trades.broker, 'meritz'))),
        ).toHaveLength(0);
    }, 60_000);

    it('수동 청산은 그 포지션의 계좌로 주문이 나간다', async () => {
        const mz = (await positionOf('meritz'))!;
        const sellsBefore = meritz.orders.filter((o) => o.side === '1').length;
        const { POST } = await import('../../positions/[id]/close');
        const res = await POST(
            new Request(`http://localhost/api/positions/${mz.id}/close`, {
                method: 'POST',
                body: '{}',
            }),
        );
        expect(res.status).toBe(200);

        expect(meritz.orders.filter((o) => o.side === '1')).toHaveLength(sellsBefore + 1);
        expect(meritz.holdings).toEqual([]);
        expect(await openPositions()).toHaveLength(0);
        const sell = await db
            .select()
            .from(schema.trades)
            .where(and(eq(schema.trades.side, 'sell'), eq(schema.trades.broker, 'meritz')));
        expect(sell).toHaveLength(1);
        expect(sell[0].quantity).toBe(4);
    }, 60_000);

    // 증권사에 지정가로 걸어 두는 예약(익절, 싸게 사는 매수)은 `api/__tests__/resting.integration.test.ts`가 본다.
    describe('조건 주문: 조건이 맞으면 서버가 수동 주문을 낸다', () => {
        const conditions = async (body: Record<string, unknown>) => {
            const { POST } = await import('../../conditions');
            return POST(
                new Request('http://localhost/api/conditions', {
                    method: 'POST',
                    body: JSON.stringify(body),
                }),
            );
        };
        const watch = async () => {
            const { GET } = await import('../conditions');
            const res = await GET(cronReq('conditions'));
            expect(res.status).toBe(200);
            // 계좌마다 따로 돈다. 모두 더한다.
            const { brokers } = (await res.json()) as {
                brokers: Record<string, Record<string, number>>;
            };
            const total = (key: string) =>
                Object.values(brokers).reduce((sum, b) => sum + (b[key] ?? 0), 0);
            return { active: total('active'), expired: total('expired'), fired: total('fired') };
        };
        const condition = async (id: number) =>
            (
                await db
                    .select()
                    .from(schema.conditionalOrders)
                    .where(eq(schema.conditionalOrders.id, id))
            )[0];
        const manualCount = async () => (await db.select().from(schema.manualOrders)).length;

        it('가격 조건: 닿기 전에는 기다리고, 닿으면 한 번만 나간다. 봇 장부에는 닿지 않는다', async () => {
            // 가상 계좌에 수동으로 FLAT 5주를 사 둔다.
            await placeManual({ broker: 'paper', symbol: 'FLAT', side: 'buy', quantity: 5 });
            const created = await conditions({
                broker: 'paper',
                symbol: 'flat',
                side: 'sell',
                quantity: 2,
                condition: 'price_lte',
                triggerPrice: 105,
                validDays: 30,
            });
            expect(created.status).toBe(200);
            const { order } = await created.json();
            expect(order).toMatchObject({ broker: 'paper', symbol: 'FLAT', status: 'active' });

            const before = await manualCount();
            expect(await watch()).toMatchObject({ active: 1, fired: 0 });
            expect(await manualCount()).toBe(before);

            ctx.prices.FLAT = 104;
            const tradesBefore = (await db.select().from(schema.trades)).length;
            expect(await watch()).toMatchObject({ fired: 1 });
            const fired = await condition(order.id);
            expect(fired).toMatchObject({ status: 'triggered', firedPrice: '104', note: null });
            const [sold] = await db
                .select()
                .from(schema.manualOrders)
                .where(eq(schema.manualOrders.id, fired.manualOrderId!));
            expect(sold).toMatchObject({
                broker: 'paper',
                symbol: 'FLAT',
                side: 'sell',
                status: 'filled',
                filledQuantity: 2,
                filledPrice: '104',
            });
            // 다음 틱은 같은 조건을 다시 내지 않는다.
            expect(await watch()).toMatchObject({ active: 0, fired: 0 });
            expect(await manualCount()).toBe(before + 1);
            expect((await db.select().from(schema.trades)).length).toBe(tradesBefore);
            expect((await paperAccount()).holdings).toContainEqual(
                expect.objectContaining({ symbol: 'FLAT', quantity: 3, manualQuantity: 3 }),
            );
            ctx.prices.FLAT = 111;
        }, 60_000);

        it('팔 주식이 없으면 1분 뒤 한 번 더 확인하고 failed로 끝낸다. 그 뒤로는 두드리지 않는다', async () => {
            ctx.prices.NONE = 111;
            const { order } = await (
                await conditions({
                    broker: 'paper',
                    symbol: 'NONE',
                    side: 'sell',
                    quantity: 50,
                    condition: 'price_lte',
                    triggerPrice: 120,
                    validDays: 30,
                })
            ).json();
            const before = await manualCount();
            // 잔고가 잠깐 비어 왔을 수 있다. 한 번의 답으로 손절을 끝내지 않는다.
            expect(await watch()).toMatchObject({ fired: 0 });
            expect((await condition(order.id)).status).toBe('active');
            await watch();
            const failed = await condition(order.id);
            expect(failed.status).toBe('failed');
            expect(failed.note).toContain('팔 수 있는 NONE 주식이 없습니다');
            expect(await watch()).toMatchObject({ active: 0, fired: 0 });
            expect(await manualCount()).toBe(before);
        }, 60_000);

        it('취소한 조건은 나가지 않는다. 두 번째 취소와 끝난 조건의 취소는 409', async () => {
            const { order } = await (
                await conditions({
                    broker: 'meritz',
                    symbol: 'FLAT',
                    side: 'buy',
                    quantity: 1,
                    condition: 'price_gte',
                    triggerPrice: 100,
                    validDays: 30,
                })
            ).json();
            expect(order.broker).toBe('meritz');
            expect((await conditions({ action: 'cancel', id: order.id })).status).toBe(200);
            expect((await conditions({ action: 'cancel', id: order.id })).status).toBe(409);
            const sent = meritz.orders.length;
            expect(await watch()).toMatchObject({ active: 0, fired: 0 });
            expect(meritz.orders).toHaveLength(sent);
            expect((await condition(order.id)).status).toBe('canceled');
        }, 60_000);

        it('장마감 주문: 마감 5분 전 창에서만 나간다. 고른 계좌(메리츠)로', async () => {
            const { order } = await (
                await conditions({
                    broker: 'meritz',
                    symbol: 'FLAT',
                    side: 'buy',
                    quantity: 1,
                    condition: 'at_close',
                })
            ).json();
            const sent = meritz.orders.length;
            expect(await watch()).toMatchObject({ active: 1, fired: 0 });
            expect(meritz.orders).toHaveLength(sent);

            ctx.minutesLeft = 4;
            try {
                expect(await watch()).toMatchObject({ fired: 1 });
            } finally {
                ctx.minutesLeft = 10;
            }
            expect(meritz.orders).toHaveLength(sent + 1);
            const fired = await condition(order.id);
            expect(fired).toMatchObject({ status: 'triggered', firedPrice: null });
            const [bought] = await db
                .select()
                .from(schema.manualOrders)
                .where(eq(schema.manualOrders.id, fired.manualOrderId!));
            expect(bought).toMatchObject({ broker: 'meritz', side: 'buy', status: 'filled' });
            // 봇의 메리츠 장부는 그대로다(앞 시나리오에서 닫혔다).
            expect(await openPositions()).toHaveLength(0);
        }, 60_000);

        it('유효 기간이 지난 조건은 만료된다. 조건이 맞아 있어도 나가지 않는다', async () => {
            const [row] = await db
                .insert(schema.conditionalOrders)
                .values({
                    broker: 'paper',
                    symbol: 'FLAT',
                    side: 'buy',
                    quantity: 1,
                    condition: 'price_gte',
                    triggerPrice: '1',
                    expiresAt: new Date(Date.now() - 1000),
                })
                .returning();
            const before = await manualCount();
            expect(await watch()).toMatchObject({ expired: 1, fired: 0 });
            expect((await condition(row.id)).status).toBe('expired');
            expect(await manualCount()).toBe(before);
        }, 60_000);

        it('목록은 걸려 있는 것을 먼저 보여준다', async () => {
            await conditions({
                broker: 'paper',
                symbol: 'FLAT',
                side: 'buy',
                quantity: 1,
                condition: 'price_lte',
                triggerPrice: 1,
                validDays: 30,
            });
            const { GET } = await import('../../conditions');
            const rows = (await (
                await GET(new Request('http://localhost/api/conditions'))
            ).json()) as Array<{ status: string }>;
            expect(rows[0].status).toBe('active');
            expect(rows.map((r) => r.status).sort()).toEqual(
                ['active', 'canceled', 'expired', 'failed', 'triggered', 'triggered'].sort(),
            );
        }, 60_000);

        it('짝 조건(손절 + 익절): 하나가 나가면 나머지는 취소된다. 나가지 못한 쪽은 짝을 지우지 않는다', async () => {
            const pair = async (groupId: string, quantity: number, symbol = 'FLAT') => {
                const ids: number[] = [];
                for (const [condition, triggerPrice] of [
                    ['price_lte', 100],
                    ['price_gte', 120],
                ] as const) {
                    const res = await conditions({
                        broker: 'paper',
                        symbol,
                        side: 'sell',
                        quantity,
                        condition,
                        triggerPrice,
                        validDays: 30,
                        groupId,
                    });
                    expect(res.status).toBe(200);
                    ids.push((await res.json()).order.id);
                }
                return ids;
            };
            // 팔 주식이 없는 짝: 손절이 닿아도 주문이 거부된다(failed). 익절은 걸린 채 남는다.
            ctx.prices.NONE = 111;
            const [emptyStop, emptyTarget] = await pair('group-no-share', 5, 'NONE');
            ctx.prices.NONE = 99;
            await watch();
            await watch();
            expect((await condition(emptyStop)).status).toBe('failed');
            expect((await condition(emptyTarget)).status).toBe('active');
            await conditions({ action: 'cancel', id: emptyTarget });

            // 팔 수 있는 짝: 손절이 나가면 익절은 취소된다. 다른 묶음과 묶음 없는 조건은 그대로다.
            ctx.prices.FLAT = 111;
            await placeManual({ broker: 'paper', symbol: 'FLAT', side: 'buy', quantity: 3 });
            const [stop, target] = await pair('group-ok-0001', 1);
            const [otherStop, otherTarget] = await pair('group-other-01', 1);
            const sold = async () =>
                (await db.select().from(schema.manualOrders))
                    .filter((o) => o.side === 'sell' && o.symbol === 'FLAT')
                    .reduce((sum, o) => sum + o.filledQuantity, 0);
            const before = await sold();
            ctx.prices.FLAT = 99;
            // 다른 묶음의 손절도 같이 닿는다(둘 다 100 이하) — 각자 제 짝만 취소한다.
            await watch();
            for (const id of [stop, otherStop]) {
                expect((await condition(id)).status).toBe('triggered');
            }
            for (const id of [target, otherTarget]) {
                expect(await condition(id)).toMatchObject({
                    status: 'canceled',
                    note: '다른 한쪽이 먼저 체결돼 취소했습니다.',
                });
            }
            expect(await sold()).toBe(before + 2);
            // 가격이 익절가까지 올라도 취소된 익절은 나가지 않는다.
            ctx.prices.FLAT = 130;
            expect(await watch()).toMatchObject({ fired: 0 });
            expect(await sold()).toBe(before + 2);
            ctx.prices.FLAT = 111;
        }, 60_000);
    });

    describe('계좌별 봇 예산', () => {
        const setBudget = async (value: number | null) => {
            const { POST } = await import('../../config');
            const res = await POST(
                new Request('http://localhost/api/config', {
                    method: 'POST',
                    body: JSON.stringify({ type: 'config', key: 'bot_budget_meritz', value }),
                }),
            );
            expect(res.status).toBe(200);
        };
        /** 장부와 두 계좌를 비우고 새 하루의 판단을 한 번 돌린다. 계좌마다 산 수량과 남긴 결정을 준다. */
        const decide = async () => {
            for (const table of [
                schema.cronDecisions,
                schema.cronRuns,
                schema.trades,
                schema.positions,
                schema.orderTracking,
                schema.priceMarks,
            ]) {
                await db.delete(table);
            }
            ctx.prices = { DIP: 104, FLAT: 111, SPY: 111 };
            resetPaperAccount();
            resetState();
            meritz.listings = { DIP: 'OQ', FLAT: 'OQ' };
            wireMeritzAccount(4000);
            ctx.minutesLeft = 10;
            const { GET } = await import('../execute');
            expect((await GET(cronReq('execute'))).status).toBe(200);
            const runs = await db.select().from(schema.cronRuns);
            const decisions = await db.select().from(schema.cronDecisions);
            return {
                bought: Object.fromEntries(
                    (await openPositions()).map((p) => [p.broker, p.quantity]),
                ),
                meritzActions: decisions
                    .filter((d) => runs.find((r) => r.runId === d.runId)!.broker === 'meritz')
                    .map((d) => `${d.symbol ?? '-'}:${d.action}`)
                    .sort(),
                done: await doneBrokers(),
            };
        };

        it('한 계좌의 예산은 그 계좌만 조인다', async () => {
            await setBudget(1000);
            // 가상 계좌는 $10,000 그대로 12주. 메리츠에는 $4,000이 있지만 $1,000 ÷ 8칸 = $125 → 1주.
            expect(await decide()).toMatchObject({
                bought: { paper: 12, meritz: 1 },
                done: ['meritz', 'paper'],
            });
        }, 60_000);

        it('0이면 그 계좌에서 사지 않는다. 다른 계좌는 산다. 비우면 달러를 전부 쓴다', async () => {
            await setBudget(0);
            const off = await decide();
            expect(off).toMatchObject({ bought: { paper: 12 }, done: ['meritz', 'paper'] });
            expect(off.bought).not.toHaveProperty('meritz');
            expect(off.meritzActions).toEqual(['-:skip_bot_budget']);
            expect(meritz.orders).toHaveLength(0);

            await setBudget(null);
            expect(
                await db
                    .select()
                    .from(schema.config)
                    .where(eq(schema.config.key, 'bot_budget_meritz')),
            ).toEqual([]);
            expect((await decide()).bought).toEqual({ paper: 12, meritz: 4 });
        }, 60_000);

        it('손익은 저장한 뒤의 그 계좌 실거래만 센다. 다시 저장하면 새로 센다', async () => {
            await db.delete(schema.trades);
            const sell = (over: Partial<typeof schema.trades.$inferInsert>) =>
                db.insert(schema.trades).values({
                    symbol: 'DIP',
                    side: 'sell',
                    orderType: 'market',
                    quantity: 1,
                    price: '100',
                    executedAt: new Date(),
                    mode: 'auto',
                    broker: 'meritz',
                    ...over,
                });
            await sell({ realizedPnl: '-999', executedAt: new Date(Date.now() - 60_000) }); // 저장하기 전
            await setBudget(3000);
            await sell({ realizedPnl: '-300' });
            await sell({ realizedPnl: '120.5' });
            await sell({ realizedPnl: '-500', broker: 'paper' }); // 다른 계좌
            await sell({ realizedPnl: '-700', mode: 'dry_run' }); // 모의 체결
            await sell({ realizedPnl: null }); // 원가를 모르는 매도
            const budgets = async () => {
                const { GET } = await import('../../status');
                const { accounts } = await (
                    await GET(new Request('http://localhost/api/status'))
                ).json();
                return Object.fromEntries(
                    accounts.map((a: { broker: string; botBudget: { limit: number } | null }) => [
                        a.broker,
                        a.botBudget?.limit ?? null,
                    ]),
                );
            };
            expect(await budgets()).toEqual({ paper: null, meritz: 2820.5 });
            // 모의투자의 예산은 모의 체결만 센다.
            const { readBotBudget } = await import('../../_lib/bot-budget');
            expect(await runWithBroker('meritz', () => readBotBudget(db, 'dry_run'))).toMatchObject(
                {
                    usd: 3000,
                    realized: -700,
                },
            );
            await setBudget(3000);
            expect(await budgets()).toEqual({ paper: null, meritz: 3000 });
            await setBudget(null);
        }, 60_000);
    });
});
