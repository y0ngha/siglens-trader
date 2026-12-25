// @vitest-environment node
/**
 * 지정가 예약이 데이장부터 애프터장까지, 휴장과 주말을 건너 늘 제자리에 있는지를 토스와 메리츠에서 **같은 시나리오로** 뒤섞어 확인한다.
 * 실제 Postgres(PGlite), 실제 API와 크론, 실제 브로커 클라이언트이고, 가짜인 것은 증권사 서버(MSW)와 시계다. FMP는 아무 시세도 주지 않는다.
 *
 * 2026-12-21(월)부터 성탄절 연휴를 지나 28일까지다. 24일은 13:00에 닫고 25일은 휴장이다.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc, sql } from 'drizzle-orm';
import { getResponse, http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import * as schema from '../../lib/db/schema';
import type { Db } from '../../lib/db';
import type { ConditionalOrder } from '../../lib/db/conditional-orders';
import type { ManualOrder } from '../../lib/db/manual-orders';
import {
    etDateOf,
    kstDate,
    nextOpening,
    openSession,
    regularSession,
    tradingDayEnd,
    type SessionWindow,
} from '../../lib/market-session';
import * as toss from '../../lib/trading/toss/__tests__/mock-server';
import * as meritz from '../../lib/trading/meritz/__tests__/mock-server';

const { ctx } = vi.hoisted(() => ({ ctx: { db: null as unknown, splitsDown: false } }));
vi.mock('../_lib/db', () => ({ getDb: () => ctx.db }));
vi.mock('../../lib/data/live-price', () => ({
    fetchLivePrice: async () => null,
    fetchLivePriceDetail: async () => ({ source: 'fmp_quote', price: null }),
    fetchAftermarketTrade: async () => null,
}));
vi.mock('../../lib/data/fmp-splits', () => ({
    fetchStockSplits: async () => {
        if (ctx.splitsDown) throw new Error('FMP splits 429');
        return [];
    },
}));
vi.mock('../../lib/sleep', () => ({ sleep: async () => {} }));
vi.mock('../../lib/trading/_util', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    delay: async () => {},
}));

import { GET as conditionsGET, POST as conditionsPOST } from '../conditions';
import { forgetOpenOrders } from '../_lib/open-orders';
import { WAITS_REGULAR } from '../_lib/resting';
import { GET as conditionsCron } from '../cron/conditions';
import { GET as restingCron } from '../cron/resting';
import { POST as ordersPOST } from '../orders';

const SEEDS = 16;
const SYMBOL = 'AAPL';
const MINUTE = 60_000;
const msw = setupServer(...toss.handlers, ...meritz.handlers);
let pg: PGlite;
let socket: PGLiteSocketServer;
let pool: Pool;
let db: Db;

/** 증권사에 걸려 있는 주문. 두 증권사의 장부를 같은 말로 옮긴 것이다. */
interface Resting {
    id: string;
    side: 'sell' | 'buy';
    limit: number | null;
    left: number;
    placedAt: number;
}
interface Venue {
    name: 'toss' | 'meritz';
    orderUrls: Record<'sell' | 'buy', string>;
    cancelUrl: string;
    /** 이 가격에 체결됐다. `days`는 정규장 일봉이고 최근 것부터다. */
    tape: (price: number, days: DayBar[]) => void;
    live: () => Resting[];
    fill: (id: string, quantity: number) => void;
    /** 사람이 이 증권사의 앱에서 취소했다. */
    takeBack: (id: string) => void;
    /**
     * 증권사가 스스로 거뒀다. 메리츠는 취소 주문 없이 거두고, `DFD`라고 적거나 자동취소라고 적는다. `isPartialLeft`면 토스가 일부 체결된 것을
     * 취소됐다고 하지 않고 `PARTIAL_FILLED`인 채로 끝낸다.
     */
    drop: (which: (o: Resting) => boolean, isPartialLeft?: boolean) => void;
    refusal: (kind: 'closed' | 'busy') => Response;
    /** 새 주문이 접수됐다. */
    onOrder: (then: (o: Resting) => void) => void;
    held: () => number;
}
type DayBar = [day: string, open: number, high: number, low: number, close: number];

const reply = (status: number, body?: object) =>
    body ? HttpResponse.json(body, { status }) : new HttpResponse('Bad Gateway', { status });
const kst = (ms: number) => new Date(ms + 9 * 3_600_000).toISOString();

const tossOpen = toss.isOpen;
const tossView = (o: toss.FakeOrder): Resting => ({
    id: o.orderId,
    side: o.side === 'BUY' ? 'buy' : 'sell',
    limit: o.price,
    left: o.quantity - o.filled,
    placedAt: Date.parse(o.orderedAt),
});
const tossOf = (id: string) => toss.state.orders.find((o) => o.orderId === id)!;
const meritzLeft = meritz.remainingOf;
const meritzView = (o: meritz.FakeOrder): Resting => ({
    id: `${o.date}-${o.no}`,
    side: o.side === '2' ? 'buy' : 'sell',
    limit: o.limit ?? null,
    left: meritzLeft(o),
    placedAt: Date.parse(`${o.time.replace(' ', 'T')}+09:00`),
});
const meritzOf = (id: string) => meritz.state.orders.find((o) => `${o.date}-${o.no}` === id)!;
const MERITZ = `${meritz.BASE}/trading/v1/overseas/orders`;

const venues: Venue[] = [
    {
        name: 'toss',
        orderUrls: { sell: `${toss.BASE}/api/v1/orders`, buy: `${toss.BASE}/api/v1/orders` },
        cancelUrl: `${toss.BASE}/api/v1/orders/:id/cancel`,
        tape: (price, days) => {
            toss.state.prices[SYMBOL] = price;
            toss.state.trades[SYMBOL] = {
                lastPrice: String(price),
                timestamp: `${kst(Date.now()).slice(0, 23)}+09:00`,
            };
            toss.state.candles[SYMBOL] = days.map(([day, ...ohlc]) => {
                const [o, h, l, c] = ohlc.map(String) as [string, string, string, string];
                return [`${day}T14:00:00.000+09:00`, o, h, l, c, '1000'];
            });
        },
        live: () => toss.state.orders.filter(tossOpen).map(tossView),
        fill: (id, quantity) => toss.fill(tossOf(id), quantity),
        takeBack: (id) =>
            Object.assign(tossOf(id), {
                status: 'CANCELED',
                canceledAt: new Date().toISOString(),
            }),
        drop: (which, isPartialLeft) => {
            const canceledAt = new Date().toISOString();
            for (const o of toss.state.orders.filter((x) => tossOpen(x) && which(tossView(x)))) {
                const isLeft = isPartialLeft && o.filled > 0;
                Object.assign(o, isLeft ? { isOver: true } : { status: 'CANCELED', canceledAt });
            }
        },
        refusal: (kind) =>
            kind === 'closed'
                ? reply(422, { error: { code: 'order-hours-closed', message: '장 시간이 아님' } })
                : reply(429, { error: { code: 'too-many-requests', message: '호출 한도' } }),
        onOrder: (then) => (toss.state.onOrder = (o) => then(tossView(o))),
        held: () =>
            toss.state.orders.reduce(
                (n, o) => n + (o.side === 'BUY' ? o.filled : -o.filled),
                toss.state.holdings[SYMBOL]!,
            ),
    },
    {
        name: 'meritz',
        orderUrls: { sell: `${MERITZ}/sell`, buy: `${MERITZ}/buy` },
        cancelUrl: `${MERITZ}/cancel`,
        tape: (price, days) => {
            const text = String(price);
            Object.assign(meritz.state, {
                price: { prpr: text, acml_vol: 10 },
                daytime: { dytm_prpr: text, dytm_acml_vol: 10 },
                after: { mkt_aft_prpr: text, acml_vol: 10 },
                // 적힌 시각은 그 1분의 끝이다.
                minutes: [
                    [
                        kstDate(new Date()).replaceAll('-', ''),
                        kst(Date.now()).slice(11, 19).replaceAll(':', ''),
                        text,
                    ],
                ],
                days: days.map(([day, ...ohlc]) => [
                    day.replaceAll('-', ''),
                    ...ohlc.map(String),
                    1000,
                ]),
            });
        },
        live: () =>
            meritz.state.orders
                .filter((o) => o.date === meritz.state.today && meritzLeft(o) > 0)
                .map(meritzView),
        fill: (id, qty) => {
            const o = meritzOf(id);
            o.fills.push({ qty, price: o.limit! });
            o.filledAt = meritz.state.time;
        },
        takeBack: (id) => {
            const o = meritzOf(id);
            const { nextNo: cancelNo, time: cancelTime } = meritz.state;
            meritz.state.nextNo++;
            Object.assign(o, { cancelQty: o.cancelQty + meritzLeft(o), cancelNo, cancelTime });
        },
        drop: (which) => {
            for (const o of meritz.state.orders) {
                if (o.date !== meritz.state.today || meritzLeft(o) <= 0 || !which(meritzView(o))) {
                    continue;
                }
                const isDay = o.cond === '8';
                Object.assign(
                    o,
                    isDay ? { reason: 'DFD' } : { stat: '3', cancelQty: meritzLeft(o) },
                );
            }
        },
        refusal: (kind) =>
            kind === 'closed'
                ? reply(500, { rsp_cd: '3001', rsp_msg: '주문 가능 시간이 아님' })
                : reply(500, { rsp_cd: 'EGW00200', rsp_msg: '초당 거래건수 초과' }),
        onOrder: (then) =>
            (meritz.state.onOrder = (o) => {
                then(meritzView(o));
                const { prpr } = meritz.state.price;
                if (o.limit == null) o.fills.push({ qty: o.qty, price: Number(prpr) });
            }),
        held: () =>
            meritz.state.orders.reduce((n, o) => {
                const filled = o.fills.reduce((sum, f) => sum + f.qty, 0);
                return n + (o.side === '2' ? filled : -filled);
            }, Number(meritz.state.holdings[0]!.qty)),
    },
];

beforeAll(async () => {
    pg = await PGlite.create();
    // `now()`를 시험의 시계로 바꾼다. 표를 만들기 전이라야 기본값(`created_at`)도 이것을 부른다.
    await pg.exec(`
        create schema fake;
        create table fake.clock (at timestamptz not null);
        insert into fake.clock values ('2026-12-21T16:00:00Z');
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
    await db
        .insert(schema.config)
        .values({ key: 'trading_mode', value: 'auto' })
        .onConflictDoUpdate({ target: schema.config.key, set: { value: 'auto' } });
    Object.assign(process.env, {
        CRON_SECRET: 'test-secret',
        DISABLE_AUTH: 'true',
        TOSS_APP_KEY: 'app-key',
        TOSS_SECRET_KEY: 'secret-key',
        MERITZ_BASE_URL: meritz.BASE,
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
beforeEach(() => {
    toss.resetState();
    meritz.resetState();
    meritz.state.books = true;
    ctx.splitsDown = false;
    for (const { name } of venues) forgetOpenOrders(name);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
    vi.restoreAllMocks();
    msw.resetHandlers();
    for (const table of [
        schema.manualOrders,
        schema.conditionalOrders,
        schema.priceMarks,
        schema.positions,
    ]) {
        await db.delete(table);
    }
});

async function clock(at: number): Promise<void> {
    vi.setSystemTime(at);
    await db.execute(sql`update fake.clock set at = ${new Date(at).toISOString()}::timestamptz`);
    // 메리츠의 주문일자는 미국 거래일이다. 전날 저녁의 데이장은 다음 날의 것이다.
    meritz.state.today = etDateOf(new Date(tradingDayEnd(new Date(at)))).replaceAll('-', '');
    meritz.state.time = kst(at).slice(0, 19).replace('T', ' ');
}

type View = ConditionalOrder & { state: string | null; startsAt: string | null };
const post = async (
    handler: (req: Request) => Promise<Response>,
    body: Record<string, unknown>,
): Promise<{ status: number; body: { error?: string; order?: View } }> => {
    const req = new Request('http://localhost/api/x', {
        method: 'POST',
        body: JSON.stringify(body),
    });
    const res = await handler(req);
    return { status: res.status, body: await res.json() };
};
const cron = async (handler: (req: Request) => Promise<Response>) => {
    const headers = { authorization: 'Bearer test-secret' };
    const res = await handler(new Request('http://localhost/api/cron/x', { headers }));
    expect(res.status).toBe(200);
};
const reservations = async () =>
    (await (await conditionsGET(new Request('http://localhost/api/conditions'))).json()) as View[];
const orders = (): Promise<ManualOrder[]> =>
    db.select().from(schema.manualOrders).orderBy(asc(schema.manualOrders.id));

/** 시드마다 늘 같은 수열(mulberry32). */
const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const cents = (n: number) => Math.round(n * 100) / 100;
/** 지정가로 걸어 둘 수 있는 예약: 익절과 저가 매수. */
const canRest = (r: View) =>
    r.triggerPrice != null && (r.side === 'sell') === (r.condition === 'price_gte');
const LABELS = { day: '데이장', pre: '프리장', regular: '정규장', after: '애프터장' };

describe('어느 장에서 무엇이 어떤 순서로 일어나도 지정가 예약은 제자리에 있다', () => {
    it.each(
        venues.flatMap((venue) =>
            Array.from({ length: SEEDS }, (_, i) => [venue.name, i + 1, venue] as const),
        ),
    )(
        '%s, 시드 %i',
        async (_name, seed, venue) => {
            const next = random(seed);
            const chance = (p: number) => next() < p;
            const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
            process.env.BROKER = venue.name;

            const bot = chance(0.5) ? 40 : 0;
            const mine = 100;
            toss.state.holdings = { [SYMBOL]: bot + mine };
            toss.state.cash = 5000;
            meritz.state.holdings = [
                { symbol: SYMBOL, exch: 'OQ', qty: String(bot + mine), avg: '100' },
            ];
            if (bot) {
                await db.insert(schema.positions).values({
                    broker: venue.name,
                    symbol: SYMBOL,
                    side: 'long',
                    quantity: bot,
                    avgPrice: '100',
                    openedAt: new Date('2026-12-17T20:45:00Z'),
                });
            }

            let now = 0;
            let price = 100;
            const days: DayBar[] = ['2026-12-18', '2026-12-17', '2026-12-16'].map((day) => [
                day,
                100,
                101,
                99,
                100,
            ]);
            const log: string[] = [`봇 ${bot}주, 내 것 ${mine}주`];
            const label = () => {
                const session = openSession(new Date(now));
                const at = new Date(now).toLocaleString('sv', { timeZone: 'America/New_York' });
                return `${at.slice(5, 16)} ${session ? LABELS[session.kind as keyof typeof LABELS] : '닫힘'}`;
            };
            const fail = (why: string) => {
                throw new Error(`${label()}: ${why}\n${log.join('\n')}`);
            };

            /** 이 시드의 증권사가 지정가를 받지 않는 장. */
            const closedIn = new Set((['day', 'pre', 'after'] as const).filter(() => chance(0.2)));
            /**
             * 증권사가 당일 주문을 거두는 때.
             * - `day-over` 하루가 끝날 때. 두 증권사가 실제로 그런다(2026-12-25에 지난 주문으로 확인): 토스는 19:50에 거뒀다고 말하고, 메리츠는
             *   끝난 뒤에도 말하지 않는다.
             * - `regular-end` 정규장이 끝날 때도. 토스의 명세가 그렇다고 한다.
             * - `day-end` 데이장에 낸 것을 데이장이 끝날 때. 메리츠가 2026년 1월에 그랬을 수 있다(`DFD`). 토스는 그런 적이 없다.
             * - `never` 토스가 하루가 끝났는데도 걸려 있다고 한다. 본 적은 없지만, 그러면 하나 더 내지 않아야 한다.
             */
            const dropsAt = pick(
                venue.name === 'toss'
                    ? (['day-over', 'day-over', 'regular-end', 'never'] as const)
                    : (['day-over', 'day-over', 'regular-end', 'day-end'] as const),
            );
            const isPartialLeft = chance(0.5);
            log.push(`받지 않는 장: ${[...closedIn].join(', ') || '없음'}, 거두는 때: ${dropsAt}`);

            /** 이날 정규장의 봉에 이 가격을 넣는다. */
            const mark = (day: string, to: number) => {
                const [last] = days;
                if (last![0] !== day) days.unshift([day, to, to, to, to]);
                else days[0] = [day, last![1], Math.max(last![2], to), Math.min(last![3], to), to];
            };
            /** 가격이 이렇게 됐다. 닿은 지정가는 체결된다. */
            const trade = (to: number) => {
                const session = openSession(new Date(now));
                if (!session) return;
                price = to;
                if (session.kind === 'regular') {
                    mark(etDateOf(new Date(now)), to);
                }
                venue.tape(price, days);
                for (const o of venue.live()) {
                    if (o.limit == null || (o.side === 'sell' ? to < o.limit : to > o.limit))
                        continue;
                    const quantity = chance(0.6) ? o.left : Math.ceil(o.left / 2);
                    venue.fill(o.id, quantity);
                    log.push(
                        `  ${o.side === 'sell' ? '매도' : '매수'} ${o.limit} ${quantity}주 체결`,
                    );
                }
            };

            /** 이 증권사가 그 거래일의 주문을 받는 마지막 때. 시험하는 코드와 따로 센다: 토스는 19:50(ET), 13:00에 마감하는 날은 17:00이다. */
            const lastCall = (at: number) => {
                const over = tradingDayEnd(new Date(at));
                const hour = new Date(over).toLocaleString('en-US', {
                    timeZone: 'America/New_York',
                    hour: 'numeric',
                    hourCycle: 'h23',
                });
                return venue.name === 'toss' && hour === '20' ? over - 10 * MINUTE : over;
            };
            const isShut = () => !openSession(new Date(now)) || now >= lastCall(now);

            const problems: string[] = [];
            /** 사람이 지금 직접 내고 있다. 앱이 정한 때가 아니다. */
            let byHand = false;
            venue.onOrder((o) => {
                const session = openSession(new Date(now));
                const what = `${o.side === 'sell' ? '매도' : '매수'} ${o.limit ?? '시장가'} ${o.left}주`;
                log.push(`  접수: ${what}`);
                if (isShut() && !byHand) problems.push(`닫힌 때에 주문이 나갔다: ${what}`);
                if (o.limit == null && session?.kind !== 'regular') {
                    problems.push(`정규장 밖에서 시장가가 나갔다: ${what}`);
                }
            });

            /** 예약마다 체결될 수 있는 가장 많은 수량. */
            const caps = new Map<number, number>();
            /** 사람이 증권사 앱에서 취소한 주문의 예약과, 그때까지 그 예약이 낸 주문 수. */
            const takenBack = new Map<number, number>();
            /** 직접 건 주문. 앱이 거두면 안 된다(손절이 나가는 정규장은 빼고). */
            const manualIds = new Set<string>();
            const setAt = new Map<number, number>();

            const check = async (when: string) => {
                if (problems.length > 0) fail(`${when}: ${problems.join(' / ')}`);
                if (venue.held() < bot) fail(`${when}: 봇의 주식을 팔았다(${venue.held()}주)`);
                const rows = await orders();
                const of = (id: number) => rows.filter((o) => o.conditionId === id);
                for (const [id, cap] of caps) {
                    const filled = of(id).reduce((n, o) => n + o.filledQuantity, 0);
                    if (filled > cap)
                        fail(`${when}: 예약 ${id}이 ${cap}주보다 많이 체결됐다(${filled})`);
                    const open = of(id).filter((o) => o.resolvedAt == null);
                    if (open.length > 1) fail(`${when}: 예약 ${id}의 주문이 둘 살아 있다`);
                    // 받지 않은 장에서 되풀이해 내지 않는다. 지켜보다 낸 시장가는 다른 주문이다.
                    const refused = of(id).filter(
                        (o) =>
                            o.status === 'rejected' &&
                            o.limitPrice != null &&
                            !/rate-limited|EGW00200|not-|canceled-/.test(o.rejectReason ?? '') &&
                            o.createdAt.getTime() >= (setAt.get(id) ?? 0),
                    );
                    const bySession = new Map<number, number>();
                    for (const o of refused) {
                        const start = openSession(o.createdAt)?.start ?? 0;
                        bySession.set(start, (bySession.get(start) ?? 0) + 1);
                    }
                    if ([...bySession.values()].some((n) => n > 1)) {
                        fail(`${when}: 예약 ${id}이 한 장에서 두 번 거절됐다`);
                    }
                    // 받아 놓고 두 번 거둔 장에도 더 내지 않는다.
                    const drops = of(id).filter(
                        (o) =>
                            o.status === 'canceled' &&
                            o.cancelRequestedAt == null &&
                            o.limitPrice != null &&
                            o.createdAt.getTime() >= (setAt.get(id) ?? 0),
                    );
                    const sessionOf = (o: ManualOrder) => openSession(o.createdAt)?.start;
                    const isRepeated = of(id).some(
                        (o) =>
                            o.limitPrice != null &&
                            drops.filter((d) => d.id < o.id && sessionOf(d) === sessionOf(o))
                                .length > 1,
                    );
                    if (isRepeated) fail(`${when}: 두 번 거둔 장에 예약 ${id}을 또 냈다`);
                }
                // 어디에도 보이지 않는 주문이 살아 있으면 안 된다.
                for (const o of venue.live()) {
                    const known = rows.some(
                        (r) => r.resolvedAt == null && (r.brokerOrderId ?? o.id) === o.id,
                    );
                    if (!known) fail(`${when}: 장부에 없는 주문이 살아 있다: ${JSON.stringify(o)}`);
                }
                for (const [id, sent] of takenBack) {
                    if (of(id).length > sent)
                        fail(`${when}: 사람이 취소한 예약 ${id}이 다시 나갔다`);
                }
                for (const r of await reservations()) {
                    if (r.note?.startsWith('증권사에서 주문이 취소돼') && !takenBack.has(r.id)) {
                        fail(`${when}: 아무도 취소하지 않은 예약 ${r.id}이 끝났다`);
                    }
                    // 지정가를 받지 않았다고 끝내는 것은 그날 더 낼 장이 없을 때뿐이다.
                    const endedAt = new Date(r.resolvedAt ?? now);
                    const hasMore =
                        openSession(endedAt)?.kind === 'regular' ||
                        nextOpening(endedAt).start < Date.parse(String(r.expiresAt));
                    const isEnded =
                        r.status === 'failed' && /지정가를 받지|주문을 취소/.test(r.note ?? '');
                    if (caps.has(r.id) && isEnded && hasMore) {
                        fail(`${when}: 다음 장이 있는 예약 ${r.id}을 끝냈다: ${r.note}`);
                    }
                    if (r.startsAt && r.startsAt >= new Date(r.expiresAt).toISOString()) {
                        fail(`${when}: 예약 ${r.id}이 끝난 뒤(${r.startsAt})에 나간다고 한다`);
                    }
                }
            };

            let trouble = '';
            /** 이번에 증권사가 어떻게 구는가. */
            const weather = (healthy = false) => {
                msw.resetHandlers();
                toss.state.settleAfter = 0;
                ctx.splitsDown = !healthy && chance(0.15);
                const session = openSession(new Date(now));
                const urls = [...new Set(Object.values(venue.orderUrls))];
                const closed = () => {
                    for (const url of urls) msw.use(http.post(url, () => venue.refusal('closed')));
                };
                if (healthy) return;
                if (session && (closedIn.has(session.kind as 'day') || isShut())) return closed();
                trouble = chance(0.7) ? '' : pick(['호출 한도', '답 잃음', '못 받음', '취소 늦음']);
                if (trouble) log.push(`  증권사: ${trouble}`);
                if (trouble === '호출 한도') {
                    for (const url of urls) msw.use(http.post(url, () => venue.refusal('busy')));
                }
                if (trouble === '취소 늦음') toss.state.settleAfter = 3;
                if (trouble === '답 잃음' || trouble === '못 받음') {
                    const accepted = trouble === '답 잃음';
                    const handlers = venue.name === 'toss' ? toss.handlers : meritz.handlers;
                    for (const url of urls) {
                        msw.use(
                            http.post(
                                url,
                                async ({ request }) => {
                                    if (accepted) await getResponse(handlers, request.clone());
                                    return reply(502);
                                },
                                // 토스는 같은 번호로 두 번 더 낸다.
                                { once: venue.name === 'meritz' },
                            ),
                        );
                    }
                }
            };

            const describeOrder = (o?: View) => (o ? `${o.id} ${o.status}/${o.state}` : '');
            const act: Record<string, () => Promise<void>> = {
                예약: async () => {
                    const kind = pick(['익절', '익절', '저가 매수', '손절', '짝'] as const);
                    const quantity = kind === '저가 매수' ? 5 : pick([10, 50, 100]);
                    const groupId = kind === '짝' ? crypto.randomUUID() : undefined;
                    const place = async (
                        side: 'sell' | 'buy',
                        condition: string,
                        factor: number,
                    ) => {
                        const triggerPrice = cents(price * factor);
                        const validDays = pick([1, 30]);
                        const { status, body } = await post(conditionsPOST, {
                            broker: venue.name,
                            symbol: SYMBOL,
                            side,
                            quantity,
                            condition,
                            triggerPrice,
                            validDays,
                            groupId,
                        });
                        log.push(
                            `  예약 ${condition} ${side} ${quantity}주 ${triggerPrice} ${validDays}일 → ${status} ${body.error ?? describeOrder(body.order)}`,
                        );
                        if (body.order) caps.set(body.order.id, quantity);
                        // 이 장에서 받지 않아도 30일이면 다음 장이 남아 있다.
                        if (validDays === 30 && /받지 않았습니다/.test(body.error ?? '')) {
                            fail('다음 장이 있는데 걸지 못했다고 한다');
                        }
                    };
                    if (kind === '익절' || kind === '짝') {
                        await place('sell', 'price_gte', pick([1.02, 1.05, 1.1]));
                    }
                    if (kind === '저가 매수') await place('buy', 'price_lte', pick([0.98, 0.95]));
                    if (kind === '손절' || kind === '짝') {
                        await place('sell', 'price_lte', pick([0.97, 0.9]));
                    }
                },
                '지금 30일': async () => {
                    const side = pick(['sell', 'buy'] as const);
                    const before = venue.live().filter((o) => manualIds.has(o.id)).length;
                    const { status, body } = await post(conditionsPOST, {
                        broker: venue.name,
                        symbol: SYMBOL,
                        side,
                        quantity: side === 'sell' ? pick([10, 100]) : 5,
                        condition: side === 'sell' ? 'price_gte' : 'price_lte',
                        triggerPrice: cents(price * (side === 'sell' ? 1.003 : 0.997)),
                        validDays: 30,
                        direct: true,
                    });
                    log.push(
                        `  지금 ${side} → ${status} ${body.error ?? describeOrder(body.order)}`,
                    );
                    if (body.order) caps.set(body.order.id, side === 'sell' ? 100 : 5);
                    if (venue.live().filter((o) => manualIds.has(o.id)).length < before) {
                        fail('지금 내는 지정가가 직접 건 주문을 거뒀다');
                    }
                    if (status === 200 && !isShut() && body.order!.state === 'scheduled') {
                        fail('지금 낸다고 했는데 다음으로 미뤘다');
                    }
                },
                '직접 지정가': async () => {
                    // 닫혀 있으면 화면이 예약으로 바꿔 보낸다.
                    if (!openSession(new Date(now))) return;
                    const side = pick(['sell', 'buy'] as const);
                    byHand = true;
                    const { status, body } = await post(ordersPOST, {
                        broker: venue.name,
                        symbol: SYMBOL,
                        side,
                        quantity: side === 'sell' ? pick([10, 60]) : 5,
                        limitPrice: cents(price * (side === 'sell' ? 1.2 : 0.8)),
                    });
                    byHand = false;
                    const order = body.order as unknown as ManualOrder | undefined;
                    log.push(`  직접 ${side} → ${status} ${body.error ?? order?.status}`);
                    if (order?.brokerOrderId) manualIds.add(order.brokerOrderId);
                },
                수정: async () => {
                    const active = (await reservations()).filter((r) => r.status === 'active');
                    if (active.length === 0) return;
                    const r = pick(active);
                    const rows = await orders();
                    const filled = rows
                        .filter((o) => o.conditionId === r.id)
                        .reduce((n, o) => n + o.filledQuantity, 0);
                    const quantity = chance(0.5) ? pick([10, 50, 100]) : undefined;
                    const triggerPrice = cents(Number(r.triggerPrice) * pick([0.995, 1.005]));
                    const { status, body } = await post(conditionsPOST, {
                        action: 'amend',
                        id: r.id,
                        triggerPrice,
                        quantity,
                    });
                    log.push(
                        `  수정 ${r.id} ${triggerPrice} ${quantity ?? ''} → ${status} ${body.error ?? describeOrder(body.order)}`,
                    );
                    if (status !== 200) return;
                    setAt.set(r.id, now);
                    // 고치는 사이 체결된 것까지 센다.
                    if (quantity) caps.set(r.id, Math.max(caps.get(r.id) ?? 0, filled + quantity));
                },
                취소: async () => {
                    const active = (await reservations()).filter((r) => r.status === 'active');
                    if (active.length === 0) return;
                    const r = pick(active);
                    const { status, body } = await post(conditionsPOST, {
                        action: 'cancel',
                        id: r.id,
                    });
                    log.push(`  취소 ${r.id} → ${status} ${body.error ?? ''}`);
                },
                '증권사가 거둠': async () => {
                    // 토스는 하루가 끝나기 전에 거둔 적이 없고, 그러면 사람이 취소한 것과 가를 수 없다.
                    if (venue.name === 'toss' || isShut()) return;
                    venue.drop(() => true);
                    log.push('  증권사가 걸려 있던 것을 모두 거뒀다');
                },
                '증권사 앱에서 취소': async () => {
                    if (isShut()) return;
                    const rows = await orders();
                    const target = venue.live().find((o) => {
                        const row = rows.find((r) => r.brokerOrderId === o.id);
                        if (row?.conditionId == null || row.resolvedAt || row.cancelRequestedAt) {
                            return false;
                        }
                        if (venue.name === 'meritz') return true;
                        // 낸 지 몇 초 만에 사람이 취소할 수는 없다. 그렇게 끝난 것은 토스가 거둔 것으로 본다.
                        if (now === o.placedAt) return false;
                        // 토스는 누가 취소했는지 말해 주지 않는다. 정규장이 끝난 뒤 30분과 애프터장의 마지막 1분에는 토스가 거둔 것과
                        // 가를 수 없다. 하루를 넘겨 걸려 있는 것은 본 적이 없는 일이라 사람이 거둔 줄 모른다.
                        const close = regularSession(new Date(lastCall(o.placedAt))).end;
                        const isAtClose =
                            o.placedAt < close &&
                            Math.abs(now - close - 15 * MINUTE) <= 16 * MINUTE;
                        return now < lastCall(o.placedAt) - MINUTE && !isAtClose;
                    });
                    if (!target) return;
                    const row = rows.find((r) => r.brokerOrderId === target.id)!;
                    venue.takeBack(target.id);
                    takenBack.set(
                        row.conditionId!,
                        rows.filter((r) => r.conditionId === row.conditionId).length,
                    );
                    log.push(`  증권사 앱에서 예약 ${row.conditionId}의 주문을 취소`);
                },
            };

            const tick = async () => {
                const at = new Date(now);
                const utc = at.getUTCHours();
                const watches = utc >= 13 && utc <= 21 && ![0, 6].includes(at.getUTCDay());
                await Promise.all([cron(restingCron), watches && cron(conditionsCron)]);
            };
            /** 시계를 옮긴다. 그사이 끝난 장의 주문은 증권사가 거뒀을 수 있다. */
            const move = async (to: number) => {
                /** `at`에 거뒀다. 토스는 1분 남짓에 걸쳐 거둔다. */
                const drop = async (at: number, which: (o: Resting) => boolean) => {
                    if (at < now || at > to) return;
                    await clock(at);
                    venue.drop(which, isPartialLeft);
                };
                for (let session = openSession(new Date(now)); session && session.start <= to; ) {
                    const { kind, start, end } = session;
                    if (kind === 'regular' && end <= to) mark(etDateOf(new Date(start)), price);
                    if (dropsAt === 'regular-end' && kind === 'regular')
                        await drop(end, () => true);
                    if (dropsAt === 'day-end' && kind === 'day') await drop(end, () => true);
                    if (venue.name === 'toss' && dropsAt !== 'never' && kind === 'after') {
                        const at = lastCall(start);
                        await drop(at + Math.floor(next() * 70) * 1000, (o) => o.placedAt < at);
                    }
                    session = openSession(new Date(end));
                }
                now = to;
                await clock(now);
            };

            // 월요일의 데이장부터 목요일 저녁 사이에 시작한다.
            now = Date.parse('2026-12-21T01:00:00Z') + Math.floor(next() * 93 * 60) * MINUTE;
            await clock(now);
            venue.tape(price, days);
            log.push(label());

            for (let i = 0; i < 26; i++) {
                const opening = nextOpening(new Date(now)).start;
                const jump = pick([1, 1, 1, 2, 6, 40, 180]) * MINUTE;
                await move(chance(0.3) ? opening + pick([-1, 0, 1, 2, 7]) * MINUTE : now + jump);
                log.push(label());
                trade(cents(price * (1 + (next() - 0.5) * (chance(0.15) ? 0.12 : 0.02))));
                weather();
                if (chance(0.6)) {
                    await act[pick(Object.keys(act))]!();
                    await check('누른 뒤');
                }
                // 서버가 잠깐 멈춰 있기도 하다.
                if (chance(0.9)) {
                    await tick();
                    await check('크론이 돈 뒤');
                }
            }

            // 증권사가 다 나았다. 화면이 말한 때가 되면 정말 나간다.
            weather(true);
            await tick();
            const promised = (await reservations())
                .filter((r) => r.status === 'active' && r.state === 'scheduled' && r.startsAt)
                .sort((a, b) => Date.parse(a.startsAt!) - Date.parse(b.startsAt!))[0];
            if (promised) {
                await move(Date.parse(promised.startsAt!));
                trade(price);
                await tick();
                const r = (await reservations()).find((x) => x.id === promised.id)!;
                log.push(`${label()} 예약 ${r.id}: ${r.status}/${r.state} ${r.note ?? ''}`);
                // 만료됐으면 나가지 않는 것이 맞다. 나갔는데 같은 분에 닿은 손절이 막고 있던 그것을 거뒀으면 다음 분에 다시 나간다.
                const isCleared = (await orders()).some(
                    (o) =>
                        o.conditionId === r.id &&
                        o.createdAt.getTime() === now &&
                        o.rejectReason === 'canceled-for-exit',
                );
                const isLeft = r.status === 'active' && r.state === 'scheduled' && r.note == null;
                if (isLeft && !isCleared) {
                    fail(`${promised.startsAt}에 나간다고 했는데 나가지 않았다`);
                }
            }

            // 새 장에서 몇 분을 조용히 보낸다.
            const kind = pick(['day', 'pre', 'regular', 'after'] as const);
            let session: SessionWindow = nextOpening(new Date(now));
            while (session.kind !== kind) session = nextOpening(new Date(session.start));
            for (const minute of [1, 2, 3, 4, 5, 6, 8, 9, 10]) {
                await move(session.start + minute * MINUTE);
                trade(price);
                await tick();
                await check('조용해진 뒤');
            }
            log.push(`${label()}: 끝`);

            const rows = await orders();
            const live = venue.live();
            const tied = live.filter((o) => o.side === 'sell').reduce((n, o) => n + o.left, 0);
            const cash =
                toss.state.cash -
                toss.state.orders
                    .filter((o) => o.side === 'BUY')
                    .reduce(
                        (n, o) =>
                            n +
                            o.filled * (o.filledPrice ?? 0) +
                            (tossOpen(o) ? (o.quantity - o.filled) * o.price! : 0),
                        0,
                    );
            for (const r of (await reservations()).filter((x) => x.status === 'active')) {
                if (!canRest(r)) {
                    // 손절은 앱만 지켜본다. 증권사에 걸려 있지 않다.
                    if (r.state !== 'watching') fail(`손절 ${r.id}이 ${r.state}`);
                    continue;
                }
                const row = rows.find((o) => o.conditionId === r.id && o.resolvedAt == null);
                const order = live.find((o) => o.id === row?.brokerOrderId);
                // 하루가 끝났는데 토스가 아직 걸려 있다고 한다(`never`). 하나 더 내지 않고 확인 중이라고 한다.
                if (r.state === 'checking' && order && now >= lastCall(order.placedAt)) continue;
                if (r.state === 'placed') {
                    // 토스가 일부만 체결하고 끝낸 것을 끝났다고 하지 않으면, 그날이 끝나 대기 목록과 견줄 때까지는 모른다.
                    const isSilent = toss.state.orders.some(
                        (o) => o.isOver && o.orderId === row?.brokerOrderId,
                    );
                    if (isSilent) continue;
                    if (!order) fail(`예약 ${r.id}은 걸려 있다는데 증권사에 없다`);
                    if (order!.limit !== cents(Number(r.triggerPrice))) {
                        fail(`예약 ${r.id}은 ${r.triggerPrice}인데 ${order!.limit}에 걸려 있다`);
                    }
                    continue;
                }
                // 걸려 있지 않으면 까닭이 있고, 그 까닭이 참이다.
                if (!r.note) fail(`예약 ${r.id}이 까닭 없이 ${r.state}`);
                // 마지막으로 본 정규장에서 15% 넘게 움직였다.
                if (r.note === WAITS_REGULAR && kind !== 'regular') continue;
                const opposite = live.some((o) => o.side !== r.side) && venue.name === 'toss';
                const isShort =
                    r.side === 'sell'
                        ? venue.held() - bot - tied <= 0
                        : venue.name === 'toss' && cash < Number(r.triggerPrice) * r.quantity;
                // 이 장에서 이미 거절됐으면(그때는 반대 방향의 주문이 있었다) 다음 장에 다시 낸다.
                const last = rows.filter((o) => o.conditionId === r.id).at(-1);
                const isRefused =
                    last?.status === 'rejected' && last.createdAt.getTime() >= session.start;
                if (!opposite && !isShort && !isRefused) {
                    fail(`예약 ${r.id}이 ${r.state}: ${r.note}`);
                }
            }
            // 끝난 예약의 주문은 증권사에도 없다.
            for (const o of live) {
                const row = rows.find((r) => r.brokerOrderId === o.id)!;
                const r = (await reservations()).find((x) => x.id === row.conditionId);
                if (row.conditionId != null && r?.status !== 'active') {
                    fail(`끝난 예약 ${row.conditionId}의 주문이 걸려 있다`);
                }
            }
        },
        60_000,
    );
});

describe('하루가 끝날 때: 토스는 19:50에 거뒀다고 말하고, 메리츠는 말하지 않는다', () => {
    const days: DayBar[] = [
        ['2026-12-22', 100, 101, 99, 100],
        ['2026-12-21', 100, 101, 99, 100],
    ];
    const venueOf = (name: Venue['name']) => venues.find((v) => v.name === name)!;
    let venue: Venue;
    /** 12월은 UTC가 다섯 시간 빠르다: `at(22, '19:50')`은 22일 19:50(ET). */
    const at = async (day: number, time: string) => {
        const [h, m, s = 0] = time.split(':').map(Number);
        await clock(Date.UTC(2026, 11, day, h! + 5, m, s));
    };
    const begin = async (name: Venue['name'], day: number, time: string) => {
        venue = venueOf(name);
        process.env.BROKER = name;
        toss.state.holdings = { [SYMBOL]: 100 };
        toss.state.cash = 5000;
        toss.state.onOrder = () => {};
        meritz.state.onOrder = () => {};
        meritz.state.holdings = [{ symbol: SYMBOL, exch: 'OQ', qty: '100', avg: '100' }];
        await at(day, time);
        venue.tape(100, days);
    };
    const target = async (over: Record<string, unknown> = {}) => {
        const { status, body } = await post(conditionsPOST, {
            broker: venue.name,
            symbol: SYMBOL,
            side: 'sell',
            quantity: 100,
            condition: 'price_gte',
            triggerPrice: 105,
            validDays: 30,
            ...over,
        });
        expect([status, body.error]).toEqual([200, undefined]);
        return body.order!;
    };
    const find = async (id: number) => (await reservations()).find((r) => r.id === id)!;
    const ticks = async (day: number, times: string[]) => {
        for (const time of times) {
            await at(day, time);
            await cron(restingCron);
        }
    };

    it('토스: 19:50에 거둔 것을 20:00까지는 다시 내지 않는다. 이어서 열리는 데이장에 낸다', async () => {
        await begin('toss', 22, '17:00');
        const { id } = await target();
        await at(22, '19:50:13');
        venue.drop(() => true);
        await ticks(22, ['19:51', '19:55', '19:59', '20:00']);
        expect(toss.state.orders).toHaveLength(1);
        expect(await find(id)).toMatchObject({
            state: 'scheduled',
            startsAt: '2026-12-23T01:01:00.000Z',
            // 날마다 있는 일이다. 증권사가 취소했다고 알리지 않는다.
            note: null,
        });
        await ticks(22, ['20:01', '20:02']);
        expect(toss.state.orders).toHaveLength(2);
        expect((await find(id)).state).toBe('placed');
    });

    it('worst: 토스가 하루가 끝났는데도 걸려 있다고 하면 정말 걸려 있는 것이다. 하나 더 내면 둘 다 체결된다', async () => {
        await begin('toss', 22, '17:00');
        const { id } = await target();
        await ticks(22, ['20:01', '20:05', '20:06', '23:00']);
        await ticks(23, ['04:01', '09:31', '12:00']);
        expect(toss.state.orders).toHaveLength(1);
        expect(await find(id)).toMatchObject({ status: 'active', state: 'checking' });
        venue.fill(toss.state.orders[0]!.orderId, 100);
        await ticks(23, ['12:01']);
        expect((await find(id)).status).toBe('triggered');
        expect(toss.state.orders).toHaveLength(1);
    });

    describe('worst: 토스가 일부만 체결되고 끝난 주문을 끝났다고 하지 않는다. 나머지를 지키지 않으면 안 된다', () => {
        it('익절: 하루가 지났고 대기 목록에 없으면 나머지를 다시 건다', async () => {
            await begin('toss', 22, '14:00');
            const { id } = await target();
            venue.fill(toss.state.orders[0]!.orderId, 40);
            await ticks(22, ['19:49']);
            venue.drop(() => true, true);
            await ticks(22, ['19:55', '20:04']);
            expect(toss.state.orders).toHaveLength(1);
            await ticks(22, ['20:05']);
            expect(await find(id)).toMatchObject({ state: 'placed', quantity: 60 });
            expect(toss.state.orders.map((o) => o.quantity)).toEqual([100, 60]);
        });

        it('손절: 다음 날 나머지를 판다', async () => {
            await begin('toss', 22, '15:58');
            const { id } = await target({ condition: 'price_lte', triggerPrice: 95 });
            const today: DayBar = ['2026-12-22', 100, 101, 94, 94];
            venue.tape(94, [today, days[1]!]);
            toss.state.onOrder = (o) =>
                void Object.assign(o, { filled: 40, status: 'PARTIAL_FILLED', isOver: true });
            await cron(conditionsCron);
            toss.state.onOrder = () => {};
            await ticks(22, ['20:06']);
            await at(23, '09:35');
            venue.tape(80, [['2026-12-23', 82, 83, 79, 80], today]);
            await cron(conditionsCron);
            expect((await find(id)).status).toBe('triggered');
            expect(venue.held()).toBe(0);
        });

        it('대기 목록을 못 읽었으면 닫지 않고 다음 분에 다시 본다', async () => {
            await begin('toss', 22, '14:00');
            const { id } = await target();
            venue.fill(toss.state.orders[0]!.orderId, 40);
            await ticks(22, ['19:49']);
            venue.drop(() => true, true);
            msw.use(
                http.get(`${toss.BASE}/api/v1/orders`, () => reply(503), { once: true }),
                http.get(`${toss.BASE}/api/v1/orders`, () => reply(503), { once: true }),
                http.get(`${toss.BASE}/api/v1/orders`, () => reply(503), { once: true }),
            );
            await ticks(22, ['20:05']);
            expect((await find(id)).state).toBe('checking');
            await ticks(22, ['20:06']);
            expect((await find(id)).state).toBe('placed');
        });
    });

    it('worst: 하루를 넘겨 걸려 있던 것이 두 번 묻는 사이 체결됐으면 닫지 않고 체결로 적는다. 하나 더 내면 두 번 판다', async () => {
        await begin('toss', 22, '17:00');
        const { id } = await target();
        msw.use(
            http.get(
                `${toss.BASE}/api/v1/orders`,
                ({ request }) => {
                    venue.fill(toss.state.orders[0]!.orderId, 100);
                    return getResponse(toss.handlers, request.clone());
                },
                { once: true },
            ),
        );
        await ticks(22, ['20:05', '20:06']);
        expect((await find(id)).status).toBe('triggered');
        expect(toss.state.orders).toHaveLength(1);
    });

    it('worst: 토스가 일부만 체결하고 나머지를 바로 거뒀으면 사람이 취소한 것이 아니다. 나머지를 다시 건다', async () => {
        await begin('toss', 22, '14:00');
        const now = Date.now();
        toss.state.onOrder = (o) => toss.fill(o, 40);
        const { id } = await target();
        toss.state.onOrder = () => {};
        Object.assign(toss.state.orders[0]!, {
            status: 'CANCELED',
            canceledAt: new Date(now + 800).toISOString(),
        });
        await ticks(22, ['14:01']);
        expect(await find(id)).toMatchObject({ status: 'active', state: 'placed', quantity: 60 });
        // 사람이 증권사 앱에서 취소하는 데는 이보다 오래 걸린다.
        await at(22, '14:02');
        venue.takeBack(toss.state.orders[1]!.orderId);
        await ticks(22, ['14:03']);
        expect((await find(id)).status).toBe('canceled');
    });

    it('메리츠: 20:00까지 걸려 있다. 끝났다고 말하지 않으므로 늦은 체결을 5분 기다렸다가 다시 낸다', async () => {
        await begin('meritz', 22, '19:55');
        const { id, state } = await target();
        expect(state).toBe('placed');
        await ticks(22, ['19:59', '20:01', '20:04']);
        expect(meritz.state.orders).toHaveLength(1);
        expect((await find(id)).state).toBe('checking');
        await ticks(22, ['20:05']);
        expect(meritz.state.orders).toHaveLength(2);
        expect((await find(id)).state).toBe('placed');
    });

    it.each([{}, { direct: true, triggerPrice: 100.3 }])(
        '토스가 닫힌 10분 사이에 건 것은 데이장에 나간다고 말한다: %o',
        async (over) => {
            await begin('toss', 22, '19:52');
            expect(await target(over)).toMatchObject({
                state: 'scheduled',
                startsAt: '2026-12-23T01:01:00.000Z',
            });
            expect(toss.state.orders).toEqual([]);
        },
    );

    it.each([
        ['toss', 22, '17:00', '2026-12-23T00:50:00.000Z'],
        ['meritz', 22, '17:00', '2026-12-23T01:00:00.000Z'],
        // 13:00에 마감하는 날의 애프터장은 두 증권사 모두 17:00까지다.
        ['toss', 24, '16:55', '2026-12-24T22:00:00.000Z'],
        ['meritz', 24, '16:55', '2026-12-24T22:00:00.000Z'],
    ] as const)(
        '%s: %i일 애프터장에 건 "오늘만"은 그 장이 끝날 때까지다. 다음 장으로 이어지지 않는다',
        async (name, day, time, expiresAt) => {
            await begin(name, day, time);
            const order = await target({ validDays: 1 });
            expect(order).toMatchObject({ state: 'placed', expiresAt });
            await clock(Date.parse(expiresAt) + 5000);
            if (name === 'toss') venue.drop(() => true);
            const sent = () => toss.state.orders.length + meritz.state.orders.length;
            for (const minutes of [1, 6, 61]) {
                await clock(Date.parse(expiresAt) + minutes * MINUTE);
                await cron(restingCron);
            }
            // 24일은 17:00에 모든 장이 닫혀 크론이 하는 일이 없다. 장이 다시 열리면 정리한다.
            await at(27, '20:01');
            await cron(restingCron);
            expect((await find(order.id)).status).toBe('expired');
            expect(sent()).toBe(1);
        },
    );
});
