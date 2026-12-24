// @vitest-environment node
/**
 * 정정의 흐름을 토스와 메리츠에서 **똑같은 표로** 확인한다. 실제 Postgres(PGlite), 실제 API, 실제 브로커 클라이언트이고, 가짜인 것은
 * 증권사 서버(MSW)와 시세, 시계뿐이다. 두 증권사의 요청을 같은 말로 옮겨 적어, 무엇이 어떤 순서로 나갔는지를 견준다.
 *
 * - 단가만 바꾸면: 증권사에 정정 요청 하나. 원주문이 닫히고 새 번호의 주문이 남은 수량을 잇는다.
 * - 수량을 바꾸면: 취소 → **취소 확정** → 같은 단가의 새 주문. 두 증권사 모두 미국 주식의 수량 정정이 안 된다(토스는 400, 메리츠는
 *   명세가 정정 수량의 뜻을 말하지 않는다). 확정 전에 새 주문을 내면 둘 다 체결될 수 있다.
 * - 답이 끊기거나, 확정이 늦거나, 풀린 주식과 현금이 늦게 돌아와도 주문이 사라지거나 화면이 틀린 말을 하면 안 된다.
 *
 * 2026-12-22(화) 11:00 ET, 정규장이다.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { asc } from 'drizzle-orm';
import { getResponse, http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import * as schema from '../../lib/db/schema';
import type { Db } from '../../lib/db';
import type { ConditionalOrder } from '../../lib/db/conditional-orders';
import type { ManualOrder, RecentManualOrder } from '../../lib/db/manual-orders';
import { runWithBroker } from '../../lib/broker-context';
import { getBuyingPower } from '../../lib/trading/account';
import { getOrder, listOpenOrders } from '../../lib/trading/orders';
import * as toss from '../../lib/trading/toss/__tests__/mock-server';
import * as meritz from '../../lib/trading/meritz/__tests__/mock-server';

const { ctx } = vi.hoisted(() => ({ ctx: { db: null as unknown, price: 100 } }));
vi.mock('../_lib/db', () => ({ getDb: () => ctx.db }));
vi.mock('../../lib/data/live-price', () => ({
    fetchLivePrice: async () => ctx.price,
    fetchLivePriceDetail: async () => ({
        source: 'fmp_quote',
        price: ctx.price,
        previousClose: ctx.price,
        at: Date.now(),
    }),
}));
vi.mock('../../lib/data/fmp-splits', () => ({ fetchStockSplits: async () => [] }));
vi.mock('../../lib/sleep', () => ({ sleep: async () => {} }));
vi.mock('../../lib/trading/_util', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    delay: async () => {},
}));

import { GET as conditionsGET, POST as conditionsPOST } from '../conditions';
import { GET as openGET, POST as openPOST } from '../open-orders';
import { GET as ordersGET, POST as ordersPOST } from '../orders';
import { forgetOpenOrders } from '../_lib/open-orders';

const NOW = new Date('2026-12-22T11:00:00-05:00');
const SYMBOL = 'AAPL';
const msw = setupServer(...toss.handlers, ...meritz.handlers);
let pg: PGlite;
let socket: PGLiteSocketServer;
let pool: Pool;
let db: Db;

type Side = '매수' | '매도';
/** 증권사마다 다른 요청과 장부를 같은 말로. 주문은 증권사가 받은 차례의 번호(1부터)로 부른다. */
interface Fake {
    broker: string;
    /** 주문을 바꾸는 요청을 낸 차례대로: 새 주문, 정정, 취소. */
    sent: () => unknown[];
    /** 지금 증권사에 걸려 있는 것: 방향, 남은 수량, 단가. */
    resting: () => Array<[Side, number, number | null]>;
    /** 걸려 있는 주문이 이만큼 체결됐다. */
    fill: (nth: number, quantity: number) => void;
    /** 취소를 받은 바로 뒤에 할 일(그사이 체결됐다). */
    onCancel: (then: () => void) => void;
    /** 취소가 접수만 되고 확정되지 않는다. */
    stallCancel: () => void;
    /** 취소의 답이 오지 않는다. 접수는 됐을 수도, 안 됐을 수도 있다. */
    loseCancel: (accepted: boolean) => void;
    /** 취소한 뒤 풀린 주식과 현금이 이만큼 물어볼 때까지 돌아오지 않는다. */
    releaseLate: (reads: number) => void;
    /** 정정 요청에 이렇게 답한다: 그 자리에서 거절, 또는 답이 오지 않음(접수는 됐을 수도, 안 됐을 수도 있다). */
    answerAmend: (how: 'refuse' | 'lost' | 'lost-after-accept') => void;
    refusal: string;
    /** 증권사 앱에서 낸 주문. 이 앱의 장부에는 없다. */
    placeInApp: (side: Side, quantity: number, price: number) => string;
    hold: (quantity: number) => void;
    cash: (usd: number) => void;
}

const reply = (status: number, body?: object) =>
    body ? HttpResponse.json(body, { status }) : new HttpResponse('Bad Gateway', { status });
const passOn = async (request: Request, handlers: typeof toss.handlers) =>
    (await getResponse(handlers, request))!;
/** 취소가 온 뒤 `reads`번은 풀린 것이 아직 돌아오지 않은 답을 준다. */
const lateBy = (
    reads: number,
    handlers: typeof toss.handlers,
    cancelUrl: string,
    readUrls: string[],
    notYet: (body: string) => string,
) => {
    let left = 0;
    msw.use(
        http.post(cancelUrl, ({ request }) => {
            left = reads;
            return passOn(request.clone(), handlers);
        }),
        ...readUrls.map((url) =>
            http.get(url, async ({ request }) => {
                const res = await passOn(request.clone(), handlers);
                if (left === 0) return res;
                left--;
                return new HttpResponse(notYet(await res.text()), {
                    headers: { 'content-type': 'application/json' },
                });
            }),
        ),
    );
};

const TOSS_MODIFY = `${toss.BASE}/api/v1/orders/:id/modify`;
const TOSS_CANCEL = `${toss.BASE}/api/v1/orders/:id/cancel`;
const MERITZ = '/trading/v1/overseas/orders';
const nthOf = <T>(orders: T[], is: (o: T) => boolean) => orders.findIndex(is) + 1;

const fakes: Fake[] = [
    {
        broker: 'toss',
        sent: () =>
            toss.orderCalls().map(({ path, body = {} }) => {
                const [, id, what] = /orders(?:\/(\w+)\/(\w+))?$/.exec(path)!;
                const nth = nthOf(toss.state.orders, (o) => o.orderId === id);
                const price = body.price === undefined ? '시장가' : Number(body.price);
                if (what === 'cancel') return ['취소', nth];
                if (what === 'modify') return ['정정', nth, price];
                return [body.side === 'BUY' ? '매수' : '매도', Number(body.quantity), price];
            }),
        resting: () =>
            toss.state.orders
                .filter((o) => /^(PENDING|PARTIAL)/.test(o.status))
                .map((o) => [o.side === 'BUY' ? '매수' : '매도', o.quantity - o.filled, o.price]),
        fill: (nth, quantity) => toss.fill(toss.state.orders[nth - 1]!, quantity),
        onCancel: (then) =>
            msw.use(
                http.post(TOSS_CANCEL, async ({ request }) => {
                    then();
                    await passOn(request.clone(), toss.handlers);
                    return reply(200, { result: { orderId: 'C' } });
                }),
            ),
        stallCancel: () => (toss.state.settleAfter = Infinity),
        loseCancel: (accepted) =>
            msw.use(
                http.post(TOSS_CANCEL, async ({ request }) => {
                    if (accepted) await passOn(request.clone(), toss.handlers);
                    return reply(502);
                }),
            ),
        releaseLate: (reads) =>
            lateBy(
                reads,
                toss.handlers,
                TOSS_CANCEL,
                [`${toss.BASE}/api/v1/sellable-quantity`, `${toss.BASE}/api/v1/buying-power`],
                (body) => body.replace(/"([\d.]+)"/, '"0"'),
            ),
        answerAmend: (how) =>
            msw.use(
                http.post(TOSS_MODIFY, async ({ request }) => {
                    if (how === 'lost-after-accept') await passOn(request.clone(), toss.handlers);
                    return how === 'refuse'
                        ? reply(422, {
                              error: { code: 'modify-restricted', message: '정정할 수 없습니다.' },
                          })
                        : reply(502);
                }),
            ),
        refusal: '정정할 수 없습니다.',
        placeInApp: (side, quantity, price) =>
            toss.placeInApp({
                symbol: SYMBOL,
                side: side === '매수' ? 'BUY' : 'SELL',
                quantity,
                price,
            }).orderId,
        hold: (quantity) => (toss.state.holdings = { [SYMBOL]: quantity }),
        cash: (usd) => (toss.state.cash = usd),
    },
    {
        broker: 'meritz',
        sent: () =>
            meritz.state.calls
                .filter((c) => c.method === 'POST' && c.path.startsWith(MERITZ))
                .map(({ path, body }) => {
                    const b = body as Record<string, unknown>;
                    const nth = nthOf(meritz.state.orders, (o) => o.no === b.orgl_oder_no);
                    const price = Number(b.ovrs_stck_oder_prc) || '시장가';
                    if (path.endsWith('/cancel')) return ['취소', nth];
                    if (path.endsWith('/modify')) return ['정정', nth, price];
                    return [path.endsWith('/buy') ? '매수' : '매도', b.odqt, price];
                }),
        resting: () =>
            meritz.state.orders
                .map((o): [Side, number, number | null] => [
                    o.side === '2' ? '매수' : '매도',
                    o.qty -
                        o.fills.reduce((n, f) => n + f.qty, 0) -
                        o.cancelQty -
                        (o.amendedQty ?? 0),
                    o.limit ?? null,
                ])
                .filter(([, left]) => left > 0),
        fill: (nth, qty) => {
            const o = meritz.state.orders[nth - 1]!;
            o.fills.push({ qty, price: o.limit! });
        },
        onCancel: (then) =>
            msw.use(
                http.post(`${meritz.BASE}${MERITZ}/cancel`, async ({ request }) => {
                    then();
                    // 취소는 그때 남은 수량으로 이루어진다. 낸 뒤에 체결된 만큼은 거둘 수 없다.
                    const body = (await request.clone().json()) as Record<string, unknown>;
                    const o = meritz.state.orders.find((x) => x.no === body.orgl_oder_no)!;
                    meritz.state.calls.push({
                        method: 'POST',
                        path: `${MERITZ}/cancel`,
                        query: '',
                        body,
                        mac: '',
                    });
                    o.cancelQty = o.qty - o.fills.reduce((n, f) => n + f.qty, 0);
                    o.cancelNo = meritz.state.nextNo++;
                    o.cancelTime = meritz.state.time;
                    return reply(200, {
                        data: { oder_no: o.cancelNo, warn_cls_code: '0', warn_msg: '' },
                        rsp_cd: '0001',
                    });
                }),
            ),
        stallCancel: () =>
            msw.use(
                http.post(`${meritz.BASE}${MERITZ}/cancel`, async ({ request }) => {
                    const body = (await request.json()) as Record<string, unknown>;
                    meritz.state.calls.push({
                        method: 'POST',
                        path: `${MERITZ}/cancel`,
                        query: '',
                        body,
                        mac: '',
                    });
                    // 번호만 있고 확정된 수량은 0이다.
                    meritz.state.orders.find((o) => o.no === body.orgl_oder_no)!.cancelNo = 991;
                    return reply(200, {
                        data: { oder_no: 991, warn_cls_code: '0', warn_msg: '' },
                        rsp_cd: '0001',
                    });
                }),
            ),
        loseCancel: (accepted) =>
            msw.use(
                http.post(`${meritz.BASE}${MERITZ}/cancel`, async ({ request }) => {
                    if (accepted) await passOn(request.clone(), meritz.handlers);
                    return reply(502);
                }),
            ),
        releaseLate: (reads) =>
            lateBy(
                reads,
                meritz.handlers,
                `${meritz.BASE}${MERITZ}/cancel`,
                [
                    `${meritz.BASE}/accounts/v1/me/overseas/holdings`,
                    `${meritz.BASE}${MERITZ}/estimate`,
                ],
                (body) =>
                    body.replace(
                        /"(seln_able_dqty|oder_crnc_oder_able_camt)":"[\d.]+"/g,
                        '"$1":"0"',
                    ),
            ),
        answerAmend: (how) =>
            msw.use(
                http.post(`${meritz.BASE}${MERITZ}/modify`, async ({ request }) => {
                    if (how === 'lost-after-accept') await passOn(request.clone(), meritz.handlers);
                    return how === 'refuse'
                        ? reply(500, { rsp_cd: '3177', rsp_msg: '정정 가능 수량 없음' })
                        : reply(502);
                }),
            ),
        refusal: '정정 가능 수량 없음',
        placeInApp: (side, qty, limit) => {
            const no = meritz.state.nextNo++;
            meritz.state.orders.push({
                date: meritz.state.today,
                no,
                symbol: SYMBOL,
                exch: 'OQ',
                side: side === '매수' ? '2' : '1',
                qty,
                limit,
                fills: [],
                stat: '0',
                cancelQty: 0,
                time: meritz.state.time,
            });
            return `${meritz.state.today}-${no}`;
        },
        hold: (quantity) =>
            (meritz.state.holdings = [{ symbol: SYMBOL, exch: 'OQ', qty: String(quantity) }]),
        cash: (usd) => {
            meritz.state.cash = [{ crcd: 'USD', oder_crnc_oder_able_camt: usd.toFixed(4) }];
        },
    },
];

/** 메리츠의 취소가 접수된 뒤 이만큼 물어봐야 확정된다. */
const confirmAfter = (reads: number) => {
    let left = Infinity;
    let taken: meritz.FakeOrder | undefined;
    msw.use(
        http.post(`${meritz.BASE}${MERITZ}/cancel`, async ({ request }) => {
            const body = (await request.json()) as Record<string, unknown>;
            taken = meritz.state.orders.find((o) => o.no === body.orgl_oder_no)!;
            taken.cancelNo = 991;
            left = reads;
            return reply(200, {
                data: { oder_no: 991, warn_cls_code: '0', warn_msg: '' },
                rsp_cd: '0001',
            });
        }),
        http.get(`${meritz.BASE}${MERITZ}/today`, () => {
            if (--left === 0) taken!.cancelQty = taken!.qty;
        }),
    );
};
/** 답을 잃었던 정정 요청이 이제야 증권사에 닿았다. */
const amendAtBroker = async (broker: string, price: number) => {
    if (broker === 'toss') {
        const o = toss.state.orders[0]!;
        o.status = 'REPLACED';
        toss.placeInApp({ symbol: o.symbol, side: o.side, quantity: o.quantity, price });
        return;
    }
    const o = meritz.state.orders[0]!;
    o.amendedQty = o.qty;
    const no = meritz.state.nextNo++;
    meritz.state.orders.push({ ...o, no, fills: [], amendedQty: 0, amendOf: o.no, limit: price });
};
/** 그 요청이 증권사에 닿기 직전에 사람이 증권사 앱에서 97달러로 정정했고, 요청의 답은 오지 않는다. */
const amendedInAppDuring = (broker: string, what: 'cancel' | 'modify') =>
    msw.use(
        http.post(
            broker === 'toss'
                ? `${toss.BASE}/api/v1/orders/:id/${what}`
                : `${meritz.BASE}${MERITZ}/${what}`,
            async () => {
                await amendAtBroker(broker, 97);
                return reply(502);
            },
        ),
    );
/** 새 매수를 낼 때마다 현금이 모자랐는가. 가짜 메리츠는 현금을 주문과 잇지 않아 스스로 거절하지 않는다. */
const shortAtEachBuy = (need: number) => {
    const short: boolean[] = [];
    const watch = (broker: string, url: string) =>
        http.post(url, async () => {
            const cash = await runWithBroker(broker, () => getBuyingPower('USD'));
            short.push(cash < need);
        });
    msw.use(
        watch('toss', `${toss.BASE}/api/v1/orders`),
        watch('meritz', `${meritz.BASE}${MERITZ}/buy`),
    );
    return short;
};

/** 새 주문이 접수되는 순간 앞 주문이 아직 살아 있었는가. 있었다면 둘 다 체결될 수 있었다. */
let overlapped = false;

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
        BROKER: 'toss,meritz',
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
beforeEach(async () => {
    vi.setSystemTime(NOW);
    ctx.price = 100;
    toss.resetState();
    meritz.resetState();
    Object.assign(meritz.state, { books: true, time: '2026-12-23 01:00:00' });
    overlapped = false;
    toss.state.onOrder = (o) => {
        overlapped ||= toss.state.orders.some((x) => x !== o && /^(PENDING|PART)/.test(x.status));
    };
    meritz.state.onOrder = () => {
        overlapped ||= fakes[1]!.resting().length > 0;
    };
    // 토큰을 받아 둔다. 무효가 된 토큰으로 간 첫 요청(401)까지 주문으로 세면 안 된다.
    await runWithBroker('meritz', listOpenOrders);
    meritz.state.calls = [];
    for (const { broker } of fakes) forgetOpenOrders(broker);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
    vi.restoreAllMocks();
    msw.resetHandlers();
    await db.delete(schema.manualOrders);
    await db.delete(schema.conditionalOrders);
    await db.delete(schema.priceMarks);
});

type Handler = (req: Request) => Promise<Response>;
type Answer<T> = { status: number; body: T & { error?: string } };
const call = async <T>(handler: Handler, body?: object): Promise<Answer<T>> => {
    const res = await handler(
        new Request('http://localhost/api/x', {
            method: body ? 'POST' : 'GET',
            ...(body && { body: JSON.stringify(body) }),
        }),
    );
    return { status: res.status, body: await res.json() };
};
type Order = { order: ManualOrder };
/** 증권사 앱에서 낸 것으로 화면에 보이는 주문. */
const outside = async () => {
    for (const { broker } of fakes) forgetOpenOrders(broker);
    const { body } = await call<{ orders: Array<{ orderId: string; limitPrice: number }> }>(
        openGET,
    );
    return body.orders.map((o) => [o.orderId, o.limitPrice]);
};
type Reservation = { order: ConditionalOrder & { state: string | null } };
/** 화면이 대기 목록에 보여주는 것: 살아 있는 직접 낸 주문. */
const live = async () =>
    (await call<RecentManualOrder[]>(ordersGET)).body.filter((o) => o.resolvedAt == null);
const waiting = async () =>
    (await live()).map((o) => [o.status, o.quantity - o.filledQuantity, Number(o.limitPrice)]);
const ledger = async () =>
    (await db.select().from(schema.manualOrders).orderBy(asc(schema.manualOrders.id))).map((o) => [
        o.status,
        o.quantity,
        o.filledQuantity,
        Number(o.limitPrice),
    ]);

describe.each(fakes)('$broker: 대기 중인 지정가의 정정', (fake) => {
    const { broker } = fake;
    /** 10주를 $95에 걸어 둔다. */
    const place = async (over: object = {}) => {
        const { body } = await call<Order>(ordersPOST, {
            broker,
            symbol: SYMBOL,
            side: 'buy',
            quantity: 10,
            limitPrice: 95,
            ...over,
        });
        return body.order;
    };
    /** 화면이 보내는 그대로: 단가는 늘 싣고, 수량은 바꿨을 때만 그때 알던 체결 수량과 함께 싣는다. */
    const amend = (id: number, change: { limitPrice: number; to?: number; filled?: number }) =>
        call<Order & { pending?: boolean }>(ordersPOST, {
            action: 'amend',
            id,
            limitPrice: change.limitPrice,
            ...(change.to != null && { quantity: change.to, filled: change.filled ?? 0 }),
        });

    it('단가만 바꾸면 증권사에 정정 요청 하나만 간다. 취소도 새 주문도 없다', async () => {
        const { id } = await place();
        const { status, body } = await amend(id, { limitPrice: 96.5 });
        expect(status).toBe(200);
        expect(body.order).toMatchObject({ status: 'pending', quantity: 10 });
        expect(fake.sent()).toEqual([
            ['매수', 10, 95],
            ['정정', 1, 96.5],
        ]);
        expect(fake.resting()).toEqual([['매수', 10, 96.5]]);
        // 화면에는 한 줄이고, 장부는 원주문을 닫고 새 번호의 주문으로 잇는다.
        expect(await waiting()).toEqual([['pending', 10, 96.5]]);
        expect(await ledger()).toEqual([
            ['replaced', 10, 0, 95],
            ['pending', 10, 0, 96.5],
        ]);
    });

    it.each([
        ['줄이면', 7],
        ['늘리면', 13],
    ])('수량을 %s 취소하고, 확정된 뒤에 같은 단가로 새로 낸다', async (_name, to) => {
        const { id } = await place();
        if (broker === 'toss') toss.state.settleAfter = 2;
        const { status, body } = await amend(id, { limitPrice: 95, to });
        expect(status).toBe(200);
        expect(body.order).toMatchObject({ status: 'pending', quantity: to });
        expect(fake.sent()).toEqual([
            ['매수', 10, 95],
            ['취소', 1],
            ['매수', to, 95],
        ]);
        expect(overlapped).toBe(false);
        expect(fake.resting()).toEqual([['매수', to, 95]]);
        expect(await waiting()).toEqual([['pending', to, 95]]);
        expect(await ledger()).toEqual([
            ['canceled', 10, 0, 95],
            ['pending', to, 0, 95],
        ]);
    });

    it('단가와 수량을 함께 바꿔도 취소하고 새로 낸다. 정정 요청을 섞지 않는다', async () => {
        const { id } = await place();
        await amend(id, { limitPrice: 94, to: 12 });
        expect(fake.sent()).toEqual([
            ['매수', 10, 95],
            ['취소', 1],
            ['매수', 12, 94],
        ]);
        expect(fake.resting()).toEqual([['매수', 12, 94]]);
    });

    it('매도도 같다. 수량을 늘릴 때는 팔 수 있는 만큼까지고, 넘으면 멀쩡한 주문을 취소하지 않는다', async () => {
        fake.hold(20);
        const { id } = await place({ side: 'sell', limitPrice: 110 });
        const over = await amend(id, { limitPrice: 110, to: 21 });
        expect(over.status).toBe(409);
        expect(fake.sent()).toEqual([['매도', 10, 110]]);
        const more = await amend(id, { limitPrice: 110, to: 20 });
        expect(more.body.order).toMatchObject({ status: 'pending', quantity: 20 });
        const cheaper = await amend(more.body.order.id, { limitPrice: 108 });
        expect(cheaper.status).toBe(200);
        expect(fake.sent()).toEqual([
            ['매도', 10, 110],
            ['취소', 1],
            ['매도', 20, 110],
            ['정정', 2, 108],
        ]);
        expect(fake.resting()).toEqual([['매도', 20, 108]]);
    });

    it('정정한 것을 다시 정정하고 취소한다. 매번 지금 살아 있는 주문을 가리킨다', async () => {
        let { id } = await place();
        for (const limitPrice of [96, 97]) {
            id = (await amend(id, { limitPrice })).body.order.id;
        }
        id = (await amend(id, { limitPrice: 97, to: 8 })).body.order.id;
        expect((await call<Order>(ordersPOST, { action: 'cancel', id })).status).toBe(200);
        expect(fake.sent()).toEqual([
            ['매수', 10, 95],
            ['정정', 1, 96],
            ['정정', 2, 97],
            ['취소', 3],
            ['매수', 8, 97],
            ['취소', 4],
        ]);
        expect(fake.resting()).toEqual([]);
        expect(await waiting()).toEqual([]);
    });

    it('일부 체결된 주문의 단가: 체결분은 원주문에 남고, 남은 수량만 새 단가로 걸린다', async () => {
        const { id } = await place();
        fake.fill(1, 4);
        const { body } = await amend(id, { limitPrice: 96 });
        expect(body.order).toMatchObject({ quantity: 6 });
        expect(fake.resting()).toEqual([['매수', 6, 96]]);
        expect(await ledger()).toEqual([
            ['replaced', 10, 4, 95],
            ['pending', 6, 0, 96],
        ]);
    });

    it('worst: 고치는 사이 체결된 만큼은 새 주문에서 뺀다. 10주를 7주로 바꾸는 동안 3주가 체결됐으면 4주다', async () => {
        const { id } = await place();
        fake.fill(1, 3);
        await amend(id, { limitPrice: 95, to: 7 });
        expect(fake.sent().at(-1)).toEqual(['매수', 4, 95]);
        // 산 3주와 걸린 4주를 더해 바꾸려던 7주다.
        expect(await ledger()).toEqual([
            ['partial', 10, 3, 95],
            ['pending', 4, 0, 95],
        ]);
    });

    it('이미 체결된 3주를 보고 남은 7주를 5주로 바꾼 것이면 5주다. 옛 화면은 남은 수량을 보낸다', async () => {
        for (const seen of [{ filled: 3 }, { remaining: 7 }]) {
            const { id } = await place();
            fake.fill(fake.sent().length, 3);
            await waiting();
            const body = { action: 'amend', id, limitPrice: 95, quantity: 5, ...seen };
            expect((await call<Order>(ordersPOST, body)).body.order.quantity).toBe(5);
            await db.delete(schema.manualOrders);
            toss.resetState();
            Object.assign(meritz.state, { orders: [], calls: [] });
        }
    });

    it('가격을 여러 번 정정한 뒤에도, 앞 주문에서 체결된 것까지 세어 고치는 사이의 것만 뺀다', async () => {
        const first = await place();
        fake.fill(1, 2);
        const second = (await amend(first.id, { limitPrice: 96 })).body.order;
        fake.fill(2, 3);
        await amend(second.id, { limitPrice: 97 });
        const [row] = await live();
        expect(row).toMatchObject({ quantity: 5, filledQuantity: 0, chainFilled: 5 });
        // 남은 5주를 3주로 바꾸는 사이 1주가 더 체결됐다.
        fake.fill(3, 1);
        await amend(row!.id, { limitPrice: 97, to: 3, filled: row!.chainFilled! });
        expect(fake.resting()).toEqual([['매수', 2, 97]]);
    });

    it('worst: 정정의 답은 목록의 그 줄과 같다. 화면은 다시 읽기 전에 그것을 보고 이어서 고친다', async () => {
        const first = await place();
        fake.fill(1, 2);
        for (const change of [{ limitPrice: 96 }, { limitPrice: 97 }, { limitPrice: 97, to: 5 }]) {
            const [seen] = await live();
            const { body } = await amend(seen?.id ?? first.id, {
                ...change,
                filled: seen?.chainFilled,
            });
            const [row] = await live();
            const answer = JSON.parse(JSON.stringify(body.order)) as typeof row;
            for (const key of [
                'id',
                'quantity',
                'filledQuantity',
                'limitPrice',
                'status',
            ] as const) {
                expect([key, answer![key]]).toEqual([key, row![key]]);
            }
            expect(answer!.chainFilled ?? answer!.filledQuantity).toBe(row!.chainFilled);
            expect(answer!.amending ?? false).toBe(row!.amending);
        }
    });

    it('worst: 취소하는 바로 그때 체결된 것도 뺀다', async () => {
        const { id } = await place();
        fake.onCancel(() => fake.fill(1, 2));
        await amend(id, { limitPrice: 95, to: 7 });
        expect(fake.sent().at(-1)).toEqual(['매수', 5, 95]);
        expect(overlapped).toBe(false);
    });

    it('worst: 취소가 확정되지 않으면 새 주문을 내지 않는다. 둘 다 체결되면 두 배를 산다', async () => {
        const { id } = await place();
        fake.stallCancel();
        const { status, body } = await amend(id, { limitPrice: 95, to: 7 });
        expect(status).toBe(409);
        expect(body.error).toContain('취소가 아직 확정되지 않아 새 주문을 내지 않았습니다');
        expect(fake.sent()).toEqual([
            ['매수', 10, 95],
            ['취소', 1],
        ]);
        // 살아 있을 수 있는 주문이 화면에서 사라지면 안 된다.
        expect(await waiting()).toEqual([['pending', 10, 95]]);
    });

    it('worst: 취소가 두세 번 늦게 확정돼도 기다렸다가 새로 낸다. 그만두면 앞 주문만 사라진다', async () => {
        const { id } = await place();
        if (broker === 'toss') toss.state.settleAfter = 7;
        else confirmAfter(7);
        const { status } = await amend(id, { limitPrice: 95, to: 7 });
        expect(status).toBe(200);
        expect(overlapped).toBe(false);
        expect(fake.resting()).toEqual([['매수', 7, 95]]);
    });

    it('worst: 증권사가 느리면 횟수를 다 채우지 않는다. 그동안 같은 종목의 손절이 줄을 서서 기다린다', async () => {
        const { id } = await place();
        fake.stallCancel();
        const started = Date.now();
        // 조회 한 번에 4초가 걸린다.
        const slow = () => void vi.setSystemTime(new Date(Date.now() + 4000));
        msw.use(
            http.get(`${toss.BASE}/api/v1/orders/:id`, slow),
            http.get(`${meritz.BASE}${MERITZ}/today`, slow),
        );
        expect((await amend(id, { limitPrice: 95, to: 7 })).status).toBe(409);
        expect(Date.now() - started).toBeLessThan(25_000);
        expect(fake.sent()).toHaveLength(2);
    });

    it('worst: 취소의 답을 잃어도, 취소됐으면 새 주문까지 낸다. 주문이 사라진 채 끝나지 않는다', async () => {
        const { id } = await place();
        fake.loseCancel(true);
        const { status, body } = await amend(id, { limitPrice: 95, to: 7 });
        expect([status, body.order.quantity]).toEqual([200, 7]);
        expect(overlapped).toBe(false);
        expect(fake.resting()).toEqual([['매수', 7, 95]]);
        expect(await waiting()).toEqual([['pending', 7, 95]]);
    });

    it('worst: 취소의 답을 잃었고 아직 살아 있으면 "정정하지 못했다"고 하지 않는다. 곧 취소될 수 있다', async () => {
        const { id } = await place();
        fake.loseCancel(false);
        const { status, body } = await amend(id, { limitPrice: 95, to: 7 });
        expect(status).toBe(502);
        expect(body.error).toMatch(
            /^취소됐는지 확인하지 못해 새 주문을 내지 않았습니다\. 기존 주문이 곧 취소될 수 있으니/,
        );
        expect(fake.resting()).toEqual([['매수', 10, 95]]);
        expect(await waiting()).toEqual([['pending', 10, 95]]);
    });

    it.each([
        ['수량을 바꾸는', { action: 'amend', limitPrice: 95, quantity: 7, filled: 0 }],
        ['취소하는', { action: 'cancel' }],
    ])(
        'worst: %s 요청의 답을 잃은 사이 증권사 앱에서 정정됐으면 취소된 것이 아니다. 새로 내면 이은 주문과 둘 다 체결된다',
        async (_name, change) => {
            const { id } = await place();
            amendedInAppDuring(broker, 'cancel');
            const { status, body } = await call<Order>(ordersPOST, { id, ...change });
            expect([status, body.error]).toEqual([409, '이미 정정된 주문입니다.']);
            expect(fake.resting()).toEqual([['매수', 10, 97]]);
        },
    );

    it('worst: 정정의 답을 잃은 사이 증권사 앱에서 다른 가격으로 정정했으면, 우리 가격으로 정정했다고 하지 않는다', async () => {
        const { id } = await place();
        amendedInAppDuring(broker, 'modify');
        const { status, body } = await amend(id, { limitPrice: 96 });
        // 메리츠는 이은 주문을 말해 주고, 토스는 말해 주지 않는다.
        expect([status, body.error]).toEqual(
            broker === 'meritz'
                ? [409, '이미 정정된 주문입니다.']
                : [502, expect.stringMatching(/^정정됐는지 확인하지 못했습니다/)],
        );
        // 어느 쪽이든 살아 있는 주문은 화면에 보인다. 5분이 지나도 우리 정정을 "접수되지 않았다"고 닫지 않는다.
        vi.setSystemTime(new Date(NOW.getTime() + 6 * 60_000));
        await waiting();
        const shown = [
            ...(await waiting()).filter(([state]) => state === 'pending').map(([, , at]) => at),
            ...(await outside()).map(([, at]) => at),
        ];
        expect(shown).toEqual([97]);
        // 당일 주문은 다음 장까지 살아 있을 수 없다. 끝내 못 찾은 것은 그때 닫는다.
        if (broker === 'meritz') return;
        expect((await ledger()).at(-1)![0]).toBe('error');
        vi.setSystemTime(new Date(NOW.getTime() + 24 * 60 * 60_000));
        await waiting();
        expect((await ledger()).at(-1)![0]).toBe('rejected');
    });

    it('worst: 정정이 되지 않았는데 똑같은 주문을 증권사 앱에서 냈으면, 그것을 제 것으로 잇지도 가리지도 않는다', async () => {
        const { id } = await place();
        fake.answerAmend('lost');
        await amend(id, { limitPrice: 96 });
        msw.resetHandlers();
        const orderId = fake.placeInApp('매수', 10, 96);
        vi.setSystemTime(new Date(NOW.getTime() + 2 * 60_000));
        expect(await waiting()).toEqual([
            ['pending', 10, 95],
            ['error', 10, 96],
        ]);
        expect(await outside()).toEqual([[orderId, 96]]);
    });

    it('취소 버튼도 같다: 답을 잃어도 취소됐으면 취소했다고, 모르면 모른다고 한다', async () => {
        const first = await place();
        fake.loseCancel(true);
        const done = await call<Order>(ordersPOST, { action: 'cancel', id: first.id });
        expect([done.status, done.body.order.status]).toEqual([200, 'canceled']);
        const second = await place();
        fake.loseCancel(false);
        const unsure = await call<Order>(ordersPOST, { action: 'cancel', id: second.id });
        expect(unsure.status).toBe(502);
        expect(unsure.body.error).toMatch(/^취소됐는지 확인하지 못했습니다: .*다시 취소하세요\.$/);
        expect(await waiting()).toEqual([['pending', 10, 95]]);
    });

    it('worst: 취소로 풀린 주식이 늦게 돌아와도 매도가 사라지지 않는다', async () => {
        fake.hold(20);
        const { id } = await place({ side: 'sell', quantity: 20, limitPrice: 110 });
        fake.releaseLate(3);
        const { status, body } = await amend(id, { limitPrice: 110, to: 15 });
        expect([status, body.error]).toEqual([200, undefined]);
        expect(fake.resting()).toEqual([['매도', 15, 110]]);
    });

    it('worst: 취소로 풀린 현금이 늦게 돌아와도 매수가 사라지지 않는다. 먼저 내면 모자란 것으로 거절된다', async () => {
        fake.cash(960);
        const { id } = await place();
        const short = shortAtEachBuy(9 * 95);
        fake.releaseLate(3);
        const { status } = await amend(id, { limitPrice: 95, to: 9 });
        expect(status).toBe(200);
        expect(short).toEqual([false]);
        expect(fake.resting()).toEqual([['매수', 9, 95]]);
    });

    it('worst: 현금이 모자란 수량으로는 멀쩡한 주문을 취소하지 않는다. 몇 주까지 되는지 말한다', async () => {
        const { id } = await place();
        fake.cash(broker === 'toss' ? 1910 : 960);
        const { status, body } = await amend(id, { limitPrice: 95, to: 50 });
        expect(status).toBe(409);
        // 남은 현금 $960과 이 주문이 묶은 $950.
        expect(body.error).toBe('현금이 모자라 바꾸지 않았습니다. 20주까지 살 수 있습니다.');
        expect(fake.sent()).toHaveLength(1);
        expect(await waiting()).toEqual([['pending', 10, 95]]);
        expect((await amend(id, { limitPrice: 95, to: 20 })).status).toBe(200);
    });

    it('늘린 만큼은 예약이 묶은 현금도 쓴다. 직접 내는 주문이 먼저라 그 예약을 거두고 낸다', async () => {
        fake.cash(broker === 'toss' ? 1950 : 100);
        // 이 주문이 $950, 예약이 $900을 묶어 $100이 남는다.
        await call(conditionsPOST, {
            broker,
            symbol: SYMBOL,
            side: 'buy',
            quantity: 10,
            condition: 'price_lte',
            triggerPrice: 90,
            validDays: 30,
        });
        const { id } = await place();
        const { status, body } = await amend(id, { limitPrice: 95, to: 19 });
        expect([status, body.error]).toEqual([200, undefined]);
        expect(body.order).toMatchObject({ status: 'pending', quantity: 19 });
        const tooMany = await amend(body.order.id, { limitPrice: 95, to: 40 });
        expect(tooMany.status).toBe(409);
    });

    it('worst: 취소한 뒤 새 주문이 거절되면 기존 주문은 취소됐다고 말한다', async () => {
        const { id } = await place();
        msw.use(
            http.post(`${toss.BASE}/api/v1/orders`, () =>
                reply(422, { error: { code: 'stock-restricted', message: '제한된 종목' } }),
            ),
            http.post(`${meritz.BASE}${MERITZ}/buy`, () =>
                reply(500, { rsp_cd: '3170', rsp_msg: '제한된 종목' }),
            ),
        );
        const { status, body } = await amend(id, { limitPrice: 95, to: 7 });
        expect(status).toBe(409);
        expect(body.error).toMatch(/^기존 주문은 취소됐고 새 주문은 실패했습니다: /);
        expect(fake.resting()).toEqual([]);
        expect(await waiting()).toEqual([]);
    });

    it('증권사가 정정을 거절하면 사유를 말하고, 기존 주문은 원래 단가로 남는다', async () => {
        const { id } = await place();
        fake.answerAmend('refuse');
        const { status, body } = await amend(id, { limitPrice: 96 });
        expect(status).toBe(502);
        expect(body.error).toBe(`정정하지 못했습니다: ${fake.refusal}`);
        expect(fake.resting()).toEqual([['매수', 10, 95]]);
        expect(await waiting()).toEqual([['pending', 10, 95]]);
    });

    it('worst: 정정의 답을 잃어도, 정정됐으면 이은 주문을 찾아 정정했다고 한다. 살아 있는 주문이 보이지 않으면 안 된다', async () => {
        const { id } = await place();
        fake.answerAmend('lost-after-accept');
        const { status, body } = await amend(id, { limitPrice: 96 });
        expect([status, body.order.status]).toEqual([200, 'pending']);
        expect(await waiting()).toEqual([['pending', 10, 96]]);
        // 이어서 취소도 된다.
        msw.resetHandlers();
        await call<Order>(ordersPOST, { action: 'cancel', id: body.order.id });
        expect(fake.resting()).toEqual([]);
    });

    it('worst: 답을 잃은 정정이 뒤늦게 이루어져도 목록이 이은 주문을 찾는다. 체결도 장부에 오른다', async () => {
        const { id } = await place();
        fake.answerAmend('lost');
        const { status, body } = await amend(id, { limitPrice: 96 });
        expect(status).toBe(502);
        expect(body.error).toMatch(/^정정됐는지 확인하지 못했습니다/);
        expect((await ledger()).at(-1)).toEqual(['error', 10, 0, 96]);
        expect(await waiting()).toEqual([
            ['pending', 10, 95],
            ['error', 10, 96],
        ]);
        // 그 요청이 이제야 증권사에 닿았다.
        msw.resetHandlers();
        await amendAtBroker(broker, 96);
        await waiting();
        expect(await waiting()).toEqual([['pending', 10, 96]]);
        fake.fill(2, 10);
        await waiting();
        expect(await ledger()).toEqual([
            ['replaced', 10, 0, 95],
            ['filled', 10, 10, 96],
        ]);
    });

    it('worst: 증권사 앱에서 일부만 취소한 것을 산 것으로 세지 않는다. 10주 가운데 3주를 거둔 뒤 5주로 바꾸면 5주다', async () => {
        const { id } = await place();
        // 토스는 일부만 취소할 수 없다.
        if (broker === 'toss') return;
        Object.assign(meritz.state.orders[0]!, { cancelQty: 3, cancelNo: 990 });
        const before = fake.sent().length;
        // 이미 7주다. 같은 가격의 정정을 내면 증권사가 거절한다.
        expect((await amend(id, { limitPrice: 95, to: 7 })).status).toBe(200);
        expect(fake.sent()).toHaveLength(before);
        await amend(id, { limitPrice: 95, to: 5 });
        expect(fake.resting()).toEqual([['매수', 5, 95]]);
    });

    it('정정이 증권사에 가 있는 동안에도 목록에는 한 줄이다. 두 줄이면 두 번 산 줄 안다', async () => {
        const { id } = await place();
        const seen: unknown[] = [];
        for (const url of [
            `${toss.BASE}/api/v1/orders/:id/modify`,
            `${meritz.BASE}${MERITZ}/modify`,
        ]) {
            msw.use(
                http.post(url, async () => {
                    seen.push(await waiting());
                }),
            );
        }
        await amend(id, { limitPrice: 96 });
        expect(seen).toEqual([[['pending', 10, 95]]]);
        expect(await waiting()).toEqual([['pending', 10, 96]]);
    });

    it('이미 체결된 주문은 고칠 수 없다. 증권사에 아무것도 보내지 않는다', async () => {
        const { id } = await place();
        fake.fill(1, 10);
        for (const change of [{ limitPrice: 96 }, { limitPrice: 95, to: 7 }]) {
            const { status, body } = await amend(id, change);
            expect([status, body.error]).toEqual([409, '이미 체결된 주문입니다.']);
        }
        expect(fake.sent()).toHaveLength(1);
    });
});

describe.each(fakes)('$broker: 예약(익절, 손절)의 수정', (fake) => {
    const { broker } = fake;
    const reserve = async (condition: string, triggerPrice: number, side = 'sell') =>
        (
            await call<Reservation>(conditionsPOST, {
                broker,
                symbol: SYMBOL,
                side,
                quantity: 10,
                condition,
                triggerPrice,
                validDays: 30,
            })
        ).body.order;
    const amend = (id: number, change: object) =>
        call<Reservation>(conditionsPOST, { action: 'amend', id, ...change });
    const states = async () =>
        (await call<Array<ConditionalOrder & { state: string }>>(conditionsGET)).body.map((o) => [
            o.status,
            o.state,
            o.quantity,
            Number(o.triggerPrice),
        ]);
    beforeEach(() => fake.hold(10));

    it.each([
        ['단가', { triggerPrice: 112 }, ['매도', 10, 112]],
        ['수량', { quantity: 6, filled: 0 }, ['매도', 6, 110]],
        ['단가와 수량', { triggerPrice: 115, quantity: 6, filled: 0 }, ['매도', 6, 115]],
    ])(
        '걸려 있는 익절의 %s: 취소하고, 확정된 뒤에 새로 건다. 예약은 한 줄 그대로다',
        async (_what, change, next) => {
            const { id, state } = await reserve('price_gte', 110);
            expect(state).toBe('placed');
            if (broker === 'toss') toss.state.settleAfter = 2;
            const { status, body } = await amend(id, change);
            expect(status).toBe(200);
            expect(body.order).toMatchObject({ id, status: 'active', state: 'placed' });
            expect(fake.sent()).toEqual([['매도', 10, 110], ['취소', 1], next]);
            expect(overlapped).toBe(false);
            expect(fake.resting()).toEqual([next]);
            expect(await states()).toEqual([['active', 'placed', next[1], next[2]]]);
        },
    );

    it('손절은 증권사에 없다. 앱에 적은 것만 바뀌고 증권사에는 아무것도 가지 않는다', async () => {
        const { id } = await reserve('price_lte', 90);
        await amend(id, { triggerPrice: 92 });
        await amend(id, { quantity: 4, filled: 0 });
        expect(fake.sent()).toEqual([]);
        expect(await states()).toEqual([['active', 'watching', 4, 92]]);
    });

    it('worst: 앞 주문의 취소가 확정되지 않으면 고치지 않는다. 예약도 원래대로다', async () => {
        const { id } = await reserve('price_gte', 110);
        fake.stallCancel();
        const { status, body } = await amend(id, { triggerPrice: 112 });
        expect(status).toBe(409);
        expect(body.error).toContain('취소가 아직 확정되지 않아 고치지 않았습니다');
        expect(fake.sent()).toEqual([
            ['매도', 10, 110],
            ['취소', 1],
        ]);
        expect(await states()).toMatchObject([['active', 'placed', 10, 110]]);
    });

    it('worst: 취소로 풀린 주식이 늦게 돌아와도 바로 다시 걸린다', async () => {
        const { id } = await reserve('price_gte', 110);
        fake.releaseLate(3);
        const { body } = await amend(id, { triggerPrice: 112 });
        expect(body.order).toMatchObject({ state: 'placed', note: null });
        expect(fake.resting()).toEqual([['매도', 10, 112]]);
    });

    it('worst: 싸게 사는 예약도 취소로 풀린 현금이 돌아온 뒤에 다시 건다', async () => {
        fake.cash(960);
        const { id } = await reserve('price_lte', 90, 'buy');
        const short = shortAtEachBuy(9 * 95);
        fake.releaseLate(3);
        const { body } = await amend(id, { triggerPrice: 91 });
        expect(body.order).toMatchObject({ state: 'placed', note: null });
        expect(short).toEqual([false]);
        expect(fake.resting()).toEqual([['매수', 10, 91]]);
    });

    it('worst: 취소가 늦게 확정돼도 기다렸다가 고친다', async () => {
        const { id } = await reserve('price_gte', 110);
        if (broker === 'toss') toss.state.settleAfter = 7;
        else confirmAfter(7);
        expect((await amend(id, { triggerPrice: 112 })).status).toBe(200);
        expect(fake.resting()).toEqual([['매도', 10, 112]]);
        expect(overlapped).toBe(false);
    });

    it('worst: 예약 취소의 답을 잃어도, 취소됐으면 취소했다고 하고 모르면 모른다고 한다', async () => {
        const cancel = (id: number) =>
            call<{ order: { status: string } }>(conditionsPOST, { action: 'cancel', id });
        const kept = await reserve('price_gte', 110);
        fake.loseCancel(false);
        const { status, body } = await cancel(kept.id);
        expect(status).toBe(502);
        expect(body.error).toMatch(/^취소됐는지 확인하지 못했습니다: /);
        // 걸려 있는 주문을 아무도 지키지 않게 되면 안 된다. 예약도 그대로 살아 있다.
        expect(fake.resting()).toEqual([['매도', 10, 110]]);
        fake.loseCancel(true);
        const done = await cancel(kept.id);
        expect([done.status, done.body.order.status]).toEqual([200, 'canceled']);
        expect(fake.resting()).toEqual([]);
    });

    it('worst: 취소의 답을 잃어도, 취소됐으면 새 값으로 건다', async () => {
        const { id } = await reserve('price_gte', 110);
        fake.loseCancel(true);
        expect((await amend(id, { triggerPrice: 112 })).status).toBe(200);
        expect(fake.resting()).toEqual([['매도', 10, 112]]);
        expect(overlapped).toBe(false);
    });

    it('worst: 고치는 사이 체결된 만큼은 뺀다', async () => {
        const { id } = await reserve('price_gte', 110);
        fake.fill(1, 3);
        await amend(id, { quantity: 8, filled: 0 });
        // 모두 8주를 팔려던 것이다: 판 3주와 걸린 5주.
        expect(fake.resting()).toEqual([['매도', 5, 110]]);
    });
});

describe.each(fakes)('$broker: 증권사 앱에서 낸 주문의 정정', (fake) => {
    const { broker } = fake;

    it('단가만 정정한다. 정정 요청 하나가 가고 이 앱의 장부에는 적지 않는다', async () => {
        const orderId = fake.placeInApp('매수', 6, 90);
        const { status } = await call(openPOST, {
            action: 'amend',
            broker,
            orderId,
            limitPrice: 91,
        });
        expect(status).toBe(200);
        expect(fake.sent()).toEqual([['정정', 1, 91]]);
        expect(fake.resting()).toEqual([['매수', 6, 91]]);
        expect(await ledger()).toEqual([]);
        const { body } = await call<{ orders: object[] }>(openGET);
        expect(body.orders).toMatchObject([{ broker, quantity: 6, limitPrice: 91 }]);
    });

    it('worst: 답을 잃어도 이루어졌으면 그렇다고, 모르면 모른다고 한다', async () => {
        const answer = (change: object) =>
            call<{ ok?: boolean; quantity?: number }>(openPOST, { broker, ...change });
        const amended = fake.placeInApp('매수', 6, 90);
        fake.answerAmend('lost-after-accept');
        const change = { action: 'amend', limitPrice: 91 };
        expect((await answer({ ...change, orderId: amended })).status).toBe(200);
        msw.resetHandlers();
        const canceled = fake.placeInApp('매수', 5, 80);
        fake.loseCancel(true);
        expect((await answer({ action: 'cancel', orderId: canceled })).body).toEqual({
            quantity: 5,
            pending: false,
        });
        msw.resetHandlers();
        const kept = fake.placeInApp('매수', 4, 70);
        fake.loseCancel(false);
        fake.answerAmend('lost');
        for (const [body, what] of [
            [{ action: 'cancel' }, '취소'],
            [change, '정정'],
        ] as const) {
            const { status, body: told } = await answer({ ...body, orderId: kept });
            expect(status).toBe(502);
            expect(told.error).toMatch(new RegExp(`^${what}됐는지 확인하지 못했습니다`));
        }
        expect(fake.resting().at(-1)).toEqual(['매수', 4, 70]);
    });

    it('취소하는 사이 체결된 것까지 취소했다고 하지 않는다', async () => {
        const orderId = fake.placeInApp('매수', 6, 90);
        fake.onCancel(() => fake.fill(1, 2));
        const { body } = await call(openPOST, { action: 'cancel', broker, orderId });
        expect(body).toEqual({ quantity: 4, pending: false });
    });

    it('worst: 취소의 답을 잃은 사이 증권사 앱에서 정정됐으면 취소했다고 하지 않는다', async () => {
        const orderId = fake.placeInApp('매수', 6, 90);
        amendedInAppDuring(broker, 'cancel');
        const { status, body } = await call(openPOST, { action: 'cancel', broker, orderId });
        expect([status, body.error]).toEqual([409, '이미 정정된 주문입니다.']);
        expect(fake.resting()).toEqual([['매수', 6, 97]]);
    });

    it('증권사가 거절하면 사유를 말한다', async () => {
        const orderId = fake.placeInApp('매수', 6, 90);
        fake.answerAmend('refuse');
        const { status, body } = await call(openPOST, {
            action: 'amend',
            broker,
            orderId,
            limitPrice: 91,
        });
        expect([status, body.error]).toEqual([502, `정정하지 못했습니다: ${fake.refusal}`]);
        expect(fake.resting()).toEqual([['매수', 6, 90]]);
    });
});

describe('토스는 정정을 접수한 뒤에 확정하거나 거부한다', () => {
    const placed = async () =>
        (
            await call<Order>(ordersPOST, {
                broker: 'toss',
                symbol: SYMBOL,
                side: 'buy',
                quantity: 10,
                limitPrice: 95,
            })
        ).body.order.id;
    const amend = (id: number, limitPrice = 96) =>
        call<Order & { pending?: boolean }>(ordersPOST, { action: 'amend', id, limitPrice });

    // 0은 바로, 3은 두 번째 물음에서 정해진다(정정마다 새 주문과 원주문을 하나씩 묻는다).
    it.each([0, 3])(
        'worst: 거부되면 정정했다고 하지 않는다. 원주문이 원래 단가로 남는다(%i)',
        async (after) => {
            const id = await placed();
            Object.assign(toss.state, { rejectReplace: true, settleAfter: after });
            const { status, body } = await amend(id);
            expect([status, body.error]).toEqual([
                409,
                '정정이 거절됐습니다. 기존 주문은 그대로 걸려 있습니다.',
            ]);
            expect(await waiting()).toEqual([['pending', 10, 95]]);
        },
    );

    it('확정이 늦으면 기다렸다가 정정했다고 한다', async () => {
        const id = await placed();
        toss.state.settleAfter = 3;
        const { status, body } = await amend(id);
        expect([status, body.pending]).toEqual([200, false]);
        expect(await waiting()).toEqual([['pending', 10, 96]]);
    });

    it('worst: 끝내 확정되지 않으면 요청했다고만 한다. 그동안 주문 하나가 두 줄로 보이지 않고, 거부되면 원래 줄이 돌아온다', async () => {
        const id = await placed();
        Object.assign(toss.state, { rejectReplace: true, settleAfter: Infinity });
        const { status, body } = await amend(id);
        expect([status, body.pending]).toEqual([200, true]);
        expect(await waiting()).toEqual([['pending', 10, 96]]);
        toss.state.settleAfter = 0;
        await waiting();
        expect(await waiting()).toEqual([['pending', 10, 95]]);
    });

    it('worst: 확정되기 전에 다 체결되면 정정했다고 하지 않는다. 체결은 한 번만 장부에 오른다', async () => {
        const id = await placed();
        toss.state.settleAfter = Infinity;
        const original = toss.state.orders[0]!;
        msw.use(
            http.get(`${toss.BASE}/api/v1/orders/:id`, () => {
                if (original.status === 'PENDING_REPLACE') toss.fill(original, 10);
            }),
        );
        const { status, body } = await amend(id);
        expect([status, body.error]).toEqual([409, '이미 체결된 주문입니다.']);
        toss.state.settleAfter = 0;
        await waiting();
        expect(await waiting()).toEqual([]);
        expect((await ledger()).map(([state, , filled]) => [state, filled])).toEqual([
            ['filled', 10],
            ['rejected', 0],
        ]);
    });

    const totalOf = () => {
        const open = toss.state.orders.filter((o) => /^(PENDING|PARTIAL)/.test(o.status));
        return (
            toss.state.orders.reduce((sum, o) => sum + o.filled, 0) +
            open.reduce((sum, o) => sum + o.quantity - o.filled, 0)
        );
    };
    it.each([
        ['매수', '목록이 먼저 안 뒤에', true],
        ['매수', '목록이 아직 모를 때', false],
        ['매도', '목록이 먼저 안 뒤에', true],
        ['매도', '목록이 아직 모를 때', false],
    ])(
        'worst: 확정되기 전에 원주문이 체결된 만큼도 뺀다(%s, %s). 10주 가운데 4주가 체결되고 7주로 바꾸면 모두 7주다',
        async (side, _when, isListed) => {
            toss.state.holdings[SYMBOL] = 20;
            const isBuy = side === '매수';
            const { body } = await call<Order>(ordersPOST, {
                broker: 'toss',
                symbol: SYMBOL,
                side: isBuy ? 'buy' : 'sell',
                quantity: 10,
                limitPrice: isBuy ? 95 : 105,
            });
            toss.state.settleAfter = Infinity;
            await amend(body.order.id, isBuy ? 96 : 104);
            const [seen] = await live();
            expect(seen).toMatchObject({ amending: true, chainFilled: 0, quantity: 10 });
            // 그 줄을 보고 7주로 고치는 사이의 일이다.
            toss.fill(toss.state.orders[0]!, 4);
            toss.state.settleAfter = 0;
            if (isListed) await waiting();
            const { status } = await call(ordersPOST, {
                action: 'amend',
                id: seen!.id,
                limitPrice: Number(seen!.limitPrice),
                quantity: 7,
                filled: seen!.chainFilled,
            });
            expect(status).toBe(200);
            expect(totalOf()).toBe(7);
            expect((await waiting()).map(([, quantity]) => quantity)).toEqual([3]);
        },
    );

    it('worst: 정정이 확정되는 사이 3주가 체결됐으면 답도 남은 7주다. 10주로 답하면 그 줄을 고친 만큼 더 산다', async () => {
        const id = await placed();
        const original = toss.state.orders[0]!;
        // 새 주문을 먼저 묻고 원주문을 묻는다. 그 사이에 원주문이 체결되고 정정이 확정된다.
        toss.state.settleAfter = 1;
        msw.use(
            http.get(`${toss.BASE}/api/v1/orders/${original.orderId}`, () => {
                if (original.filled === 0) toss.fill(original, 3);
                return undefined;
            }),
        );
        const { body } = await amend(id);
        msw.resetHandlers();
        expect(body).toMatchObject({
            pending: false,
            order: { quantity: 7, filledQuantity: 0, chainFilled: 3, amending: false },
        });
        const [row] = await live();
        expect(row).toMatchObject({ id: body.order.id, quantity: 7, chainFilled: 3 });
        // 그 답을 보고 바로 8주로 바꾼다. 앞의 3주는 그 뒤의 체결이 아니다.
        const next = { action: 'amend', id: body.order.id, limitPrice: 96, quantity: 8, filled: 3 };
        expect((await call(ordersPOST, next)).status).toBe(200);
        expect(await waiting()).toEqual([['pending', 8, 96]]);
    });

    it('worst: 확정되기 전의 답에는 확인 중이라고 적혀 있다. 화면이 그 줄을 바로 고치게 두지 않는다', async () => {
        const id = await placed();
        toss.state.settleAfter = Infinity;
        const { body } = await amend(id);
        expect(body).toMatchObject({ pending: true, order: { amending: true, chainFilled: 0 } });
        toss.state.settleAfter = 0;
        await waiting();
        const next = await amend((await live())[0]!.id, 97);
        expect(next.body).toMatchObject({ pending: false, order: { amending: false } });
    });

    it('worst: 앞서 낸 정정이 확정되기 전에는 다시 고치지 않는다. 몇 주가 남았는지 아직 모른다', async () => {
        const id = await placed();
        toss.state.settleAfter = Infinity;
        await amend(id);
        const [row] = await live();
        const sent = toss.orderCalls().length;
        const { status, body } = await amend(row!.id, 97);
        expect([status, body.error]).toEqual([
            409,
            '앞서 낸 정정이 아직 확정되지 않았습니다. 잠시 뒤 다시 하세요.',
        ]);
        expect(toss.orderCalls()).toHaveLength(sent);
    });

    it('worst: 새 주문이 일부 체결됐어도 원주문을 못 읽었으면 아직 확인 중이다. 남은 수량이 실제보다 많아 보인다', async () => {
        const id = await placed();
        toss.state.settleAfter = Infinity;
        await amend(id);
        const [original] = toss.state.orders;
        toss.fill(original!, 4);
        await waiting();
        // 확정되고 새 주문이 2주 체결됐는데, 원주문의 조회만 실패한다.
        toss.state.settleAfter = 0;
        await runWithBroker('toss', () => getOrder(toss.state.orders[1]!.orderId));
        toss.fill(toss.state.orders[1]!, 2);
        msw.use(
            http.get(`${toss.BASE}/api/v1/orders/${original!.orderId}`, () =>
                reply(404, { error: { code: 'order-not-found', message: '없음' } }),
            ),
        );
        const [row] = await live();
        expect(row).toMatchObject({ quantity: 10, filledQuantity: 2, amending: true });
        msw.resetHandlers();
        await waiting();
        expect((await live())[0]).toMatchObject({
            quantity: 6,
            filledQuantity: 2,
            amending: false,
        });
    });

    it('worst: 1분이 지나도 확정되지 않으면 둘 다 보인다. 어느 쪽이 걸려 있는지 모른다', async () => {
        const id = await placed();
        toss.state.settleAfter = Infinity;
        await amend(id);
        vi.setSystemTime(new Date(NOW.getTime() + 2 * 60_000));
        expect((await live()).map((o) => [Number(o.limitPrice), o.amending])).toEqual([
            [96, true],
            [95, false],
        ]);
    });

    it('worst: 앞서 답을 잃은 같은 정정이 거절된 것이면, 그 기록은 빼고 이은 주문을 찾는다', async () => {
        const id = await placed();
        fakes[0]!.answerAmend('lost-after-accept');
        toss.state.rejectReplace = true;
        expect((await amend(id)).status).toBe(502);
        toss.state.rejectReplace = false;
        expect((await amend(id)).status).toBe(200);
        expect(await waiting()).toEqual([['pending', 10, 96]]);
    });

    it('worst: 예약이 묶은 현금이 늦게 돌아와도 늘린 매수가 거절되지 않는다. 원주문은 이미 취소됐다', async () => {
        toss.state.cash = 1950;
        await call(conditionsPOST, {
            broker: 'toss',
            symbol: SYMBOL,
            side: 'buy',
            quantity: 10,
            condition: 'price_lte',
            triggerPrice: 90,
            validDays: 30,
        });
        const id = await placed();
        const short = shortAtEachBuy(19 * 95);
        fakes[0]!.releaseLate(2);
        const change = { action: 'amend', id, limitPrice: 95, quantity: 19, filled: 0 };
        expect((await call(ordersPOST, change)).status).toBe(200);
        // 처음에는 모자라 거절되고, 예약을 거둔 뒤에는 현금이 돌아온 것을 보고 낸다.
        expect(short).toEqual([true, false]);
    });

    it('worst: 답을 잃은 정정의 이은 주문이 목록에 늦게 올라도 찾아 잇는다', async () => {
        const id = await placed();
        fakes[0]!.answerAmend('lost-after-accept');
        // 목록을 한 번 읽는 데 두 번 묻는다(걸려 있는 것, 끝난 것).
        let early = 2;
        msw.use(
            http.get(`${toss.BASE}/api/v1/orders`, () =>
                early-- > 0
                    ? reply(200, { result: { orders: [], nextCursor: null, hasNext: false } })
                    : undefined,
            ),
        );
        expect((await amend(id)).status).toBe(200);
        expect(await waiting()).toEqual([['pending', 10, 96]]);
    });

    it('worst: 토스 앱에서 한 정정은 새 가격을 모른다. 옛 가격의 다른 주문을 제 것으로 잇지도 가리지도 않는다', async () => {
        await placed();
        await amendAtBroker('toss', 97);
        const other = toss.placeInApp({ symbol: SYMBOL, side: 'BUY', quantity: 10, price: 95 });
        await waiting();
        expect(await waiting()).toEqual([['error', 10, 95]]);
        expect(await outside()).toEqual([
            [expect.any(String), 97],
            [other.orderId, 95],
        ]);
    });

    it('worst: 확정되기 전에 토스 앱에서 취소했으면 정정했다고 하지 않는다', async () => {
        const id = await placed();
        toss.state.settleAfter = Infinity;
        const original = toss.state.orders[0]!;
        msw.use(
            http.get(`${toss.BASE}/api/v1/orders/:id`, () => {
                if (original.status !== 'PENDING_REPLACE') return;
                Object.assign(original, {
                    status: 'CANCELED',
                    canceledAt: new Date().toISOString(),
                });
            }),
        );
        const { status, body } = await amend(id);
        expect([status, body.error]).toEqual([409, '이미 취소된 주문입니다.']);
    });

    it('토스 앱에서 낸 주문도 같다: 거부되면 그렇다고, 확정되지 않으면 요청했다고 한다', async () => {
        const orderId = toss.placeInApp({
            symbol: SYMBOL,
            side: 'BUY',
            quantity: 6,
            price: 90,
        }).orderId;
        const change = { action: 'amend', broker: 'toss', orderId, limitPrice: 91 };
        Object.assign(toss.state, { rejectReplace: true, settleAfter: 3 });
        const refused = await call(openPOST, change);
        expect([refused.status, refused.body.error]).toEqual([
            409,
            '정정이 거절됐습니다. 기존 주문은 그대로 걸려 있습니다.',
        ]);
        Object.assign(toss.state, { rejectReplace: false, settleAfter: Infinity });
        expect((await call<{ pending: boolean }>(openPOST, change)).body.pending).toBe(true);
    });
});

describe('토스에만 있는 일', () => {
    it('미국 주식의 정정에는 수량을 싣지 않는다. 실으면 토스가 400으로 거절한다', async () => {
        const { body } = await call<Order>(ordersPOST, {
            broker: 'toss',
            symbol: SYMBOL,
            side: 'buy',
            quantity: 10,
            limitPrice: 95,
        });
        await call(ordersPOST, { action: 'amend', id: body.order.id, limitPrice: 96 });
        const modify = toss.orderCalls().find((c) => c.path.endsWith('/modify'))!;
        expect(modify.body).toEqual({ orderType: 'LIMIT', price: '96.00' });
    });
});

describe('메리츠에만 있는 일', () => {
    it('정정에는 남은 수량 전부를 싣는다. 바꿀 수량인지 새 수량인지 명세가 말하지 않아 어느 쪽으로 읽혀도 같게 한다', async () => {
        const { body } = await call<Order>(ordersPOST, {
            broker: 'meritz',
            symbol: SYMBOL,
            side: 'buy',
            quantity: 10,
            limitPrice: 95,
        });
        fakes[1]!.fill(1, 4);
        await call(ordersPOST, { action: 'amend', id: body.order.id, limitPrice: 96 });
        expect(meritz.callsTo(`${MERITZ}/modify`)[0]!.body).toEqual({
            oder_date: '20261222',
            orgl_oder_no: 100,
            oder_cls_code: '01',
            odqt: 6,
            ovrs_stck_oder_prc: '96.00',
            oder_cond_cls_code: '0',
        });
    });
});
