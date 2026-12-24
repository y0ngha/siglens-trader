// @vitest-environment node
/**
 * 정정의 흐름을 토스와 메리츠에서 **똑같은 표로** 확인한다. 실제 Postgres(PGlite), 실제 API, 실제 브로커 클라이언트이고, 가짜인 것은
 * 증권사 서버(MSW)와 시세, 시계뿐이다. 두 증권사의 요청을 같은 말로 옮겨 적어, 무엇이 어떤 순서로 나갔는지를 견준다.
 *
 * - 단가만 바꾸면: 증권사에 정정 요청 하나. 원주문이 닫히고 새 번호의 주문이 남은 수량을 잇는다.
 * - 수량을 바꾸면: 취소 → **취소 확정** → 같은 단가의 새 주문. 두 증권사 모두 미국 주식의 수량 정정이 안 된다(토스는 400, 메리츠는
 *   명세가 정정 수량의 뜻을 말하지 않는다). 확정 전에 새 주문을 내면 둘 다 체결될 수 있다.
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
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import * as schema from '../../lib/db/schema';
import type { Db } from '../../lib/db';
import type { ConditionalOrder } from '../../lib/db/conditional-orders';
import type { ManualOrder } from '../../lib/db/manual-orders';
import { runWithBroker } from '../../lib/broker-context';
import { listOpenOrders } from '../../lib/trading/orders';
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
const passOn = async (request: Request, handlers: typeof toss.handlers) => {
    const { getResponse } = await import('msw');
    await getResponse(handlers, request);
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
type Reservation = { order: ConditionalOrder & { state: string | null } };
/** 화면이 대기 목록에 보여주는 것: 살아 있는 직접 낸 주문. */
const waiting = async () =>
    (await call<ManualOrder[]>(ordersGET)).body
        .filter((o) => o.resolvedAt == null)
        .map((o) => [o.status, o.quantity - o.filledQuantity, Number(o.limitPrice)]);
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
    /** 화면이 보내는 그대로: 단가는 늘 싣고, 수량은 바꿨을 때만 보고 있던 남은 수량과 함께 싣는다. */
    const amend = (id: number, change: { limitPrice: number; to?: number; from?: number }) =>
        call<Order>(ordersPOST, {
            action: 'amend',
            id,
            limitPrice: change.limitPrice,
            ...(change.to != null && { quantity: change.to, remaining: change.from ?? 10 }),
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
        await amend(id, { limitPrice: 95, to: 7, from: 10 });
        expect(fake.sent().at(-1)).toEqual(['매수', 4, 95]);
        // 산 3주와 걸린 4주를 더해 바꾸려던 7주다.
        expect(await ledger()).toEqual([
            ['partial', 10, 3, 95],
            ['pending', 4, 0, 95],
        ]);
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

    it('worst: 취소한 뒤 새 주문이 거절되면 기존 주문은 취소됐다고 말한다', async () => {
        const { id } = await place();
        if (broker === 'meritz') {
            msw.use(
                http.post(`${meritz.BASE}${MERITZ}/buy`, () =>
                    reply(500, { rsp_cd: '3170', rsp_msg: '주문 가능 금액 부족' }),
                ),
            );
        }
        fake.cash(960);
        const { status, body } = await amend(id, { limitPrice: 95, to: 50 });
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

    it('worst: 정정의 답이 오지 않으면 실패했다고 하지 않는다. 확인이 필요한 한 줄이 남는다', async () => {
        for (const how of ['lost', 'lost-after-accept'] as const) {
            const { id } = await place();
            fake.answerAmend(how);
            const { status, body } = await amend(id, { limitPrice: 96 });
            msw.resetHandlers();
            expect(status).toBe(502);
            expect(body.error).toMatch(/^정정됐는지 확인하지 못했습니다/);
            expect((await ledger()).at(-1)).toEqual(['error', 10, 0, 96]);
            await db.delete(schema.manualOrders);
        }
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
    const reserve = async (condition: string, triggerPrice: number) =>
        (
            await call<Reservation>(conditionsPOST, {
                broker,
                symbol: SYMBOL,
                side: 'sell',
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

describe('토스에만 있는 일', () => {
    it('worst: 정정이 접수된 뒤 거부되면 원주문이 원래 단가로 살아 있다. 정정했다고 하지 않는다', async () => {
        const { body: placed } = await call<Order>(ordersPOST, {
            broker: 'toss',
            symbol: SYMBOL,
            side: 'buy',
            quantity: 10,
            limitPrice: 95,
        });
        toss.state.rejectReplace = true;
        const { status, body } = await call<Order>(ordersPOST, {
            action: 'amend',
            id: placed.order.id,
            limitPrice: 96,
        });
        expect([status, body.error]).toEqual([
            409,
            '정정이 거절됐습니다. 기존 주문은 그대로 걸려 있습니다.',
        ]);
        expect(await waiting()).toEqual([['pending', 10, 95]]);
    });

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
