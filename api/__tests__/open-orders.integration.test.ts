// @vitest-environment node
/**
 * 증권사 앱에서 낸 주문을 보여주고 취소, 정정하는 일을 **실제 Postgres**(PGlite)와 실제 브로커 구현체(메리츠 → MSW 가짜 서버, 가상
 * 계좌)로 끝까지 돌린다. 가짜인 것은 시세와 시계다. 2026-12-22(화) 11:00 ET, 한국은 23일 01:00이다.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq } from 'drizzle-orm';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import * as schema from '../../lib/db/schema';
import type { Db } from '../../lib/db';
import { insertManualOrder, updateManualOrder } from '../../lib/db/manual-orders';
import { runWithBroker } from '../../lib/broker-context';
import { listOpenOrders } from '../../lib/trading/orders';
import { resetPaperAccount } from '../../lib/trading/paper';
import {
    BASE,
    callsTo,
    handlers,
    resetState,
    state as meritz,
    type FakeOrder,
} from '../../lib/trading/meritz/__tests__/mock-server';

const { ctx } = vi.hoisted(() => ({ ctx: { db: null as unknown } }));
vi.mock('../_lib/db', () => ({ getDb: () => ctx.db }));
vi.mock('../../lib/data/live-price', () => ({
    fetchLivePrice: async () => 100,
    fetchLivePriceDetail: async () => ({ price: 100 }),
}));
vi.mock('../../lib/sleep', () => ({ sleep: async () => {} }));
vi.mock('../../lib/trading/_util', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    delay: async () => {},
}));

import { GET, POST } from '../open-orders';
import { forgetOpenOrders } from '../_lib/open-orders';
import { GET as ordersGET, POST as ordersPOST } from '../orders';

const TODAY = '/trading/v1/overseas/orders/today';
const RESERVED = '/trading/v1/overseas/reserved-orders';
const CANCEL = '/trading/v1/overseas/orders/cancel';
const NOW = new Date('2026-12-22T16:00:00Z');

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
        BROKER: 'meritz,paper',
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
beforeEach(async () => {
    vi.setSystemTime(NOW);
    resetPaperAccount();
    resetState();
    meritz.time = '2026-12-23 01:00:00';
    meritz.onOrder = () => {}; // 지정가는 대기한다
    // 토큰을 받아 둔다. 두 조회가 한꺼번에 토큰을 새로 받으면 서로의 것을 지워 첫 조회가 실패하고, 빈 목록이 "없다"로 읽힌다.
    await runWithBroker('meritz', listOpenOrders);
    meritz.calls = [];
    for (const broker of ['meritz', 'paper']) forgetOpenOrders(broker);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
    vi.restoreAllMocks();
    msw.resetHandlers();
    process.env.DISABLE_AUTH = 'true';
    await db.delete(schema.manualOrders);
    await db.delete(schema.orderTracking);
});

/** 메리츠 앱에서 주문을 냈다. */
const inTheApp = (over: Partial<FakeOrder> = {}) => {
    const order: FakeOrder = {
        date: meritz.today,
        no: meritz.nextNo++,
        symbol: 'AAPL',
        exch: 'OQ',
        side: '2',
        qty: 7,
        limit: 95,
        fills: [],
        stat: '0',
        cancelQty: 0,
        time: meritz.time,
        ...over,
    };
    meritz.orders.push(order);
    return { order, orderId: `${order.date}-${order.no}` };
};
interface Listed {
    orders: Array<Record<string, unknown>>;
    reserved: Array<Record<string, unknown>>;
    failed: string[];
}
const list = async (): Promise<Listed> =>
    (await GET(new Request('http://localhost/api/open-orders'))).json();
/** 화면이 방금 읽은 것을 돌려쓰지 않고 다시 묻는다. */
const again = () => {
    forgetOpenOrders('meritz');
    return list();
};
const ids = async () => {
    const { orders, failed } = await again();
    expect(failed).toEqual([]);
    return orders.map((o) => o.orderId);
};
const post = async (body: unknown) => {
    const res = await POST(
        new Request('http://localhost/api/open-orders', {
            method: 'POST',
            body: JSON.stringify(body),
        }),
    );
    return { status: res.status, body: await res.json() };
};
const change = (action: string, orderId: string, over: Record<string, unknown> = {}) =>
    post({ action, broker: 'meritz', orderId, ...over });
/** 이 앱에서 주문을 냈다. */
const here = async (over: Record<string, unknown> = {}) => {
    const res = await ordersPOST(
        new Request('http://localhost/api/orders', {
            method: 'POST',
            body: JSON.stringify({
                broker: 'meritz',
                symbol: 'AAPL',
                side: 'buy',
                quantity: 7,
                limitPrice: 95,
                ...over,
            }),
        }),
    );
    return (await res.json()).order;
};
const row = async (id: number) =>
    (await db.select().from(schema.manualOrders).where(eq(schema.manualOrders.id, id)))[0]!;
/** 메리츠에 살아 있는 주문. */
const alive = () =>
    meritz.orders
        .filter((o) => o.qty - o.cancelQty - (o.amendedQty ?? 0) > 0 && o.fills.length === 0)
        .map((o) => [o.no, o.limit]);

describe('증권사 앱에서 낸 주문이 보인다', () => {
    it('종목, 수량, 가격, 체결된 만큼까지. 끝난 것은 없다', async () => {
        const { orderId } = inTheApp({ symbol: 'KO', exch: 'NY', limit: 62.15 });
        const sell = inTheApp({ side: '1', fills: [{ qty: 2, price: 95 }] });
        inTheApp({ cancelQty: 7, cancelNo: 990 });
        inTheApp({ fills: [{ qty: 7, price: 95 }] });
        expect(await list()).toEqual({
            orders: [
                {
                    broker: 'meritz',
                    orderId,
                    symbol: 'KO',
                    side: 'buy',
                    type: 'limit',
                    quantity: 7,
                    filledQuantity: 0,
                    limitPrice: 62.15,
                    orderedAt: '2026-12-22T16:00:00.000Z',
                },
                expect.objectContaining({ orderId: sell.orderId, side: 'sell', filledQuantity: 2 }),
            ],
            reserved: [],
            failed: [],
        });
    });

    it('이 앱에서 낸 것은 여기 없다. 정정하고 취소해도 그렇다', async () => {
        const order = await here();
        await runWithBroker('paper', () => here({ broker: 'paper' }));
        const outside = inTheApp();
        expect(await ids()).toEqual([outside.orderId]);
        const amend = { action: 'amend', id: order.id, limitPrice: 96 };
        const request = (body: object) =>
            ordersPOST(
                new Request('http://localhost/x', { method: 'POST', body: JSON.stringify(body) }),
            );
        const { order: next } = await (await request(amend)).json();
        expect(await ids()).toEqual([outside.orderId]);
        await request({ action: 'cancel', id: next.id });
        expect(await ids()).toEqual([outside.orderId]);
    });

    it('봇이 낸 것도 없다', async () => {
        const { orderId } = inTheApp({ limit: undefined });
        const bot = { symbol: 'AAPL', side: 'buy', quantity: 7, broker: 'meritz' };
        await db.insert(schema.orderTracking).values({
            ...bot,
            idempotencyKey: 'b1',
            status: 'submitted',
            tossOrderId: orderId,
        });
        expect(await ids()).toEqual([]);
    });

    it('아직 번호를 모르는 우리 주문은 내용과 시각으로 가린다. 하나가 하나만 가린다', async () => {
        const values = {
            symbol: 'AAPL',
            side: 'buy' as const,
            quantity: 7,
            limitPrice: 95,
            clientOrderId: 'c1',
        };
        const lost = await runWithBroker('meritz', () => insertManualOrder(db, values));
        await db
            .update(schema.manualOrders)
            .set({ createdAt: NOW })
            .where(eq(schema.manualOrders.id, lost.id));
        inTheApp();
        expect(await ids()).toEqual([]);
        // 똑같은 것을 메리츠 앱에서도 냈다. 둘 가운데 하나는 우리 것이 아니다.
        inTheApp();
        expect(await ids()).toHaveLength(1);
        // 한참 뒤에 낸 것은 우리 것일 수 없다.
        meritz.orders = [];
        const later = inTheApp({ time: '2026-12-23 01:30:00' });
        expect(await ids()).toEqual([later.orderId]);
    });

    it('봇이 내고 있는 시장가도 번호를 받기 전에는 내용으로 가린다', async () => {
        inTheApp({ limit: undefined });
        await db.insert(schema.orderTracking).values({
            symbol: 'AAPL',
            side: 'buy',
            quantity: 7,
            broker: 'meritz',
            idempotencyKey: 'b2',
            status: 'submitted',
            submittedAt: NOW,
        });
        expect(await ids()).toEqual([]);
    });

    it('이 앱의 주문을 메리츠 앱에서 정정했으면 장부가 이을 때까지 남의 것이라고 하지 않는다', async () => {
        const order = await here();
        const o = meritz.orders[0]!;
        o.amendedQty = 7;
        inTheApp({ limit: 96, amendOf: o.no });
        expect(await ids()).toEqual([]);
        // 목록을 읽으면 장부가 새 번호로 잇는다.
        await ordersGET(new Request('http://localhost/api/orders'));
        expect((await row(order.id)).status).toBe('replaced');
        expect(await ids()).toEqual([]);
    });

    it('worst: 장부에서는 끝났는데 증권사에 살아 있으면 보인다. 어디에도 없는 주문이 되면 안 된다', async () => {
        const order = await here();
        const close = (resolvedAt: Date) =>
            runWithBroker('meritz', () =>
                updateManualOrder(db, order.id, { status: 'canceled', resolvedAt }),
            );
        await close(NOW);
        // 방금 끝난 것은 증권사의 목록에 잠깐 더 보일 수 있다.
        expect(await ids()).toEqual([]);
        vi.setSystemTime(NOW.getTime() + 2 * 60_000);
        expect(await ids()).toEqual([(await row(order.id)).brokerOrderId]);
    });

    it('메리츠 앱의 예약주문은 언제 나가는지와 함께 보인다', async () => {
        const reserved = (over: object) => ({
            rsev_acpt_date: '20261222',
            rsev_acpt_srno: 7,
            seln_byov_clcd: '1',
            ovrs_stck_symb_iscd: 'AAPL',
            rsev_aspr_tpcd: '1',
            odqt: 3,
            ovrs_stck_oder_prc: 150.5,
            oder_rsev_hour_clcd: '0',
            oder_sta_date: '20261224',
            oder_fin_date: '20261224',
            acml_cntg_qty: 0,
            ...over,
        });
        meritz.reserved = [
            reserved({}),
            // 이미 시작한 기간 예약은 다음 개장이다. 오늘(22일)은 이미 열렸다.
            reserved({ rsev_acpt_srno: 8, oder_sta_date: '20261221', oder_rsev_hour_clcd: '3' }),
            reserved({ rsev_acpt_srno: 9, oder_rsev_hour_clcd: '1' }),
            reserved({ rsev_acpt_srno: 10, oder_sta_date: '' }),
        ];
        expect((await list()).reserved).toMatchObject([
            {
                broker: 'meritz',
                id: '20261222-7',
                side: 'sell',
                limitPrice: 150.5,
                from: '2026-12-24',
                startsAt: '2026-12-24T14:30:00.000Z',
            },
            { id: '20261222-8', startsAt: '2026-12-23T15:00:00.000Z' },
            { id: '20261222-9', startsAt: null, at: 'close-10' },
            { id: '20261222-10', startsAt: null },
        ]);
    });
});

describe('읽지 못했을 때', () => {
    it('worst: 못 읽은 계좌를 말한다. 없다고 하지 않는다', async () => {
        inTheApp();
        msw.use(http.get(`${BASE}${TODAY}`, () => HttpResponse.error()));
        expect(await list()).toMatchObject({ orders: [], failed: ['meritz'] });
    });

    it('예약주문만 못 읽었으면 걸려 있는 주문은 그대로 보여준다', async () => {
        const { orderId } = inTheApp();
        msw.use(
            http.get(`${BASE}${RESERVED}`, () =>
                HttpResponse.json({ rsp_cd: '9999', rsp_msg: '점검' }, { status: 500 }),
            ),
        );
        const { orders, failed } = await list();
        expect(orders).toMatchObject([{ orderId }]);
        expect(failed).toEqual(['meritz']);
    });

    it('worst: 답이 오지 않는 증권사는 기다리다 못 읽었다고 한다. 그동안 새로 묻지 않고, 늦게라도 오면 보여준다', async () => {
        const { orderId } = inTheApp();
        let answer = () => {};
        const held = new Promise<void>((resolve) => (answer = resolve));
        msw.use(
            http.get(`${BASE}${RESERVED}`, async () => {
                await held;
                return HttpResponse.json({ data: [], rsp_cd: '5820' });
            }),
        );
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
        const first = list();
        const second = list();
        // 6초가 지났다.
        for (let i = 0; i < 7; i++) {
            await new Promise((resolve) => setImmediate(resolve));
            await vi.advanceTimersByTimeAsync(1000);
        }
        expect(await first).toMatchObject({ orders: [], failed: ['meritz'] });
        expect(await second).toMatchObject({ failed: ['meritz'] });
        vi.useFakeTimers({ toFake: ['Date'], now: NOW });
        const third = list();
        answer();
        expect((await third).orders).toMatchObject([{ orderId }]);
        expect(callsTo(TODAY)).toHaveLength(1);
    });

    it('5초 동안은 같은 답을 돌려쓴다', async () => {
        await list();
        await list();
        expect(callsTo(TODAY)).toHaveLength(1);
        vi.setSystemTime(NOW.getTime() + 5000);
        await list();
        expect(callsTo(TODAY)).toHaveLength(2);
    });
});

describe('취소', () => {
    it('메리츠에서 취소하고 거둔 수량을 말한다. 장부에는 적지 않는다', async () => {
        const { orderId } = inTheApp({ fills: [{ qty: 2, price: 95 }] });
        expect((await list()).orders).toHaveLength(1);
        expect(await change('cancel', orderId)).toEqual({
            status: 200,
            body: { quantity: 5, pending: false },
        });
        // 방금 읽은 목록을 돌려쓰지 않는다.
        expect(await list()).toEqual({ orders: [], reserved: [], failed: [] });
        expect(await db.select().from(schema.manualOrders)).toEqual([]);
    });

    it('요청만 받고 아직 확정하지 않았으면 그렇게 말한다', async () => {
        const { orderId } = inTheApp();
        msw.use(
            http.post(`${BASE}${CANCEL}`, () =>
                HttpResponse.json({ data: { oder_no: 991, warn_cls_code: '0' }, rsp_cd: '0001' }),
            ),
        );
        expect((await change('cancel', orderId)).body).toEqual({ quantity: 7, pending: true });
        expect((await list()).orders).toHaveLength(1);
    });

    it('취소가 늦어 다 체결됐으면 취소했다고 하지 않는다', async () => {
        const { order, orderId } = inTheApp();
        msw.use(
            http.post(`${BASE}${CANCEL}`, () => {
                order.fills.push({ qty: 7, price: 95 });
                return HttpResponse.json({
                    data: { oder_no: 991, warn_cls_code: '0' },
                    rsp_cd: '0001',
                });
            }),
        );
        expect(await change('cancel', orderId)).toEqual({
            status: 409,
            body: { error: '이미 체결된 주문입니다.' },
        });
    });

    it('증권사가 받지 않으면 까닭을 말한다. 그사이 끝난 것이면 무엇으로 끝났는지', async () => {
        const { order, orderId } = inTheApp();
        const refuse = (then = () => {}) =>
            msw.use(
                http.post(`${BASE}${CANCEL}`, () => {
                    then();
                    return HttpResponse.json(
                        { rsp_cd: '3175', rsp_msg: '취소할 수 없는 주문입니다' },
                        { status: 500 },
                    );
                }),
            );
        refuse();
        const first = await change('cancel', orderId);
        expect(first.status).toBe(502);
        expect(first.body.error).toContain('취소할 수 없는 주문입니다');
        refuse(() => Object.assign(order, { cancelQty: 7, cancelNo: 990 }));
        expect(await change('cancel', orderId)).toEqual({
            status: 409,
            body: { error: '이미 취소된 주문입니다.' },
        });
    });

    it('worst: 이미 끝난 주문, 이 앱이 낸 주문에는 취소를 보내지 않는다', async () => {
        const { orderId } = inTheApp({ cancelQty: 7, cancelNo: 990 });
        expect((await change('cancel', orderId)).body.error).toBe(
            '이미 체결됐거나 취소된 주문입니다.',
        );
        const mine = await here();
        const refused = await change('cancel', (await row(mine.id)).brokerOrderId!);
        expect(refused.status).toBe(409);
        expect(refused.body.error).toContain('이 앱에서 낸 주문입니다');
        expect(callsTo(CANCEL)).toEqual([]);
        expect((await row(mine.id)).status).toBe('pending');
    });

    it('worst: 지금 상태를 못 읽었으면 취소를 보내지 않는다', async () => {
        const { orderId } = inTheApp();
        msw.use(http.get(`${BASE}${TODAY}`, () => HttpResponse.error()));
        const { status, body } = await change('cancel', orderId);
        expect(status).toBe(502);
        expect(body.error).toContain('주문 상태를 확인하지 못했습니다');
        expect(callsTo(CANCEL)).toEqual([]);
    });
});

describe('가격 정정', () => {
    it('메리츠의 정정을 그대로 쓴다. 새 번호의 주문 하나가 남는다', async () => {
        const { order, orderId } = inTheApp();
        expect(await change('amend', orderId, { limitPrice: 96.5 })).toEqual({
            status: 200,
            body: { ok: true, pending: false },
        });
        expect(alive()).toEqual([[order.no + 1, 96.5]]);
        expect((await list()).orders).toMatchObject([
            { orderId: `${order.date}-${order.no + 1}`, limitPrice: 96.5, quantity: 7 },
        ]);
        expect(await db.select().from(schema.manualOrders)).toEqual([]);
    });

    it.each([
        ['시장가', { limit: undefined }],
        ['장 마감 지정가', { aspr: '5' }],
    ])(
        '%s는 정정할 수 없다. 이 앱이 모르는 방식을 지정가로 바꾸면 안 된다',
        async (_name, over) => {
            const { orderId } = inTheApp(over);
            expect((await change('amend', orderId, { limitPrice: 96 })).status).toBe(409);
            expect(meritz.orders).toHaveLength(1);
        },
    );

    it('worst: 거절되면 까닭을, 됐는지 모르면 모른다고 말한다', async () => {
        const { orderId } = inTheApp();
        const reply = (body: object, status: number) =>
            msw.use(
                http.post(`${BASE}/trading/v1/overseas/orders/modify`, () =>
                    HttpResponse.json(body, { status }),
                ),
            );
        reply({ rsp_cd: '3177', rsp_msg: '정정 가능 수량 없음' }, 500);
        const refused = await change('amend', orderId, { limitPrice: 96 });
        expect(refused.status).toBe(502);
        expect(refused.body.error).toMatch(/^정정하지 못했습니다: .*정정 가능 수량 없음/);
        reply({}, 502);
        const unknown = await change('amend', orderId, { limitPrice: 96 });
        expect(unknown.status).toBe(502);
        expect(unknown.body.error).toMatch(/^정정됐는지 확인하지 못했습니다/);
    });
});

describe('요청 검증', () => {
    it.each([
        ['본문 없음', null],
        ['설정에 없는 계좌', { action: 'cancel', broker: 'toss', orderId: '20261222-100' }],
        ['계좌 없음', { action: 'cancel', orderId: '20261222-100' }],
        ['주문 번호 없음', { action: 'cancel', broker: 'meritz' }],
        ['주문 번호 모양', { action: 'cancel', broker: 'meritz', orderId: '../x' }],
        ['하는 일 없음', { broker: 'meritz', orderId: '20261222-100' }],
        ['가격 없음', { action: 'amend', broker: 'meritz', orderId: '20261222-100' }],
        ['가격 0', { action: 'amend', broker: 'meritz', orderId: '20261222-100', limitPrice: 0 }],
    ])('400: %s. 증권사에 묻지 않는다', async (_name, body) => {
        expect((await post(body)).status).toBe(400);
        expect(meritz.calls).toEqual([]);
    });

    it('로그인하지 않았으면 403, 다른 메서드는 405', async () => {
        const del = new Request('http://localhost/api/open-orders', { method: 'DELETE' });
        expect((await GET(del)).status).toBe(405);
        process.env.DISABLE_AUTH = 'false';
        expect((await GET(new Request('http://localhost/api/open-orders'))).status).toBe(403);
    });
});
