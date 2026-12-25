/**
 * 토스증권 Open API의 인메모리 가짜 서버(MSW). 명세(`docs/toss-openapi-spec.json`)의 규칙을 따른다:
 * - 미국 주식의 정정은 **가격만** 된다. 수량을 실으면 400 `us-modify-quantity-not-supported`다.
 * - 정정하면 원주문은 `REPLACED`로 닫히고 새 번호의 주문이 잇는다. 어느 주문을 정정한 것인지는 어디에도 없다.
 * - 증권사가 정정을 거부하면 새 번호의 주문이 `REPLACE_REJECTED`로 남고 원주문은 이전 상태로 돌아간다.
 * - 취소와 정정은 접수된 뒤에 확정된다(`PENDING_CANCEL`, `PENDING_REPLACE`).
 *
 * 명세가 말하지 않아 짐작한 것: 새 주문의 수량은 원주문에 남은 수량이다. 확정되기 전에 원주문이 다 체결되면 정정은 거부된다.
 */
import { http, HttpResponse } from 'msw';

export const BASE = 'https://openapi.tossinvest.com';

type Side = 'BUY' | 'SELL';
export interface FakeOrder {
    orderId: string;
    clientOrderId: string | null;
    symbol: string;
    side: Side;
    orderType: 'LIMIT' | 'MARKET';
    quantity: number;
    price: number | null;
    status: string;
    filled: number;
    filledPrice: number | null;
    orderedAt: string;
    canceledAt: string | null;
    /** 일부만 체결되고 끝났는데 상태가 `PARTIAL_FILLED`로 남았다. 명세는 종료 묶음에 이 상태를 넣어 두었다(실제로 본 적은 없다). */
    isOver?: boolean;
    /** 접수된 취소나 정정이 확정되면 할 일. */
    settle?: () => void;
}

export const state = {
    nextId: 1,
    cash: 10_000,
    /** 처음 가진 주식. 체결은 여기에 더하고 뺀다. */
    holdings: {} as Record<string, number>,
    avgPrice: 100,
    prices: {} as Record<string, number>,
    /** 종목마다 마지막 체결의 가격과 시각(KST). 시간외까지 담는다. */
    trades: {} as Record<string, { lastPrice: string; timestamp: string | null }>,
    /** 종목마다의 일봉, 최근 것부터: `[거래일의 ET 자정(KST), 시가, 고가, 저가, 종가, 거래량]`. */
    candles: {} as Record<string, Array<[string, string, string, string, string, string]>>,
    /** 종목마다의 한글 이름과 영문 이름. */
    names: {} as Record<string, [string, string]>,
    orders: [] as FakeOrder[],
    /** 접수된 취소와 정정을 몇 번째 조회에서 확정하는가. 0이면 바로. */
    settleAfter: 0,
    /** 정정을 접수한 뒤 거부한다. */
    rejectReplace: false,
    /** 주문을 받은 직후. 기본은 대기(시장가는 그 자리에서 체결된다). */
    onOrder: (_o: FakeOrder) => {},
    /** 요청의 기록. */
    calls: [] as Array<{ method: string; path: string; body?: Record<string, unknown> }>,
};

export function resetState(): void {
    Object.assign(state, {
        nextId: 1,
        cash: 10_000,
        holdings: {},
        avgPrice: 100,
        prices: {},
        trades: {},
        candles: {},
        names: {},
        orders: [],
        settleAfter: 0,
        rejectReplace: false,
        onOrder: () => {},
        calls: [],
    });
}

/** 주문을 바꾸는 요청만, 낸 차례대로: 새 주문, 정정, 취소. */
export const orderCalls = () => state.calls.filter((c) => c.method === 'POST');

const fail = (status: number, code: string, message: string) =>
    HttpResponse.json({ error: { code, message } }, { status });
export const isOpen = (o: FakeOrder) =>
    !o.isOver &&
    ['PENDING', 'PARTIAL_FILLED', 'PENDING_CANCEL', 'PENDING_REPLACE'].includes(o.status);
const remaining = (o: FakeOrder) => (isOpen(o) ? o.quantity - o.filled : 0);
const held = (symbol: string) =>
    state.orders
        .filter((o) => o.symbol === symbol)
        .reduce(
            (sum, o) => sum + (o.side === 'BUY' ? o.filled : -o.filled),
            state.holdings[symbol] ?? 0,
        );
const sellable = (symbol: string) =>
    state.orders
        .filter((o) => o.symbol === symbol && o.side === 'SELL')
        .reduce((left, o) => left - remaining(o), held(symbol));
const buyingPower = () =>
    state.orders
        .filter((o) => o.side === 'BUY')
        .reduce(
            (left, o) => left - remaining(o) * (o.price ?? 0) - o.filled * (o.filledPrice ?? 0),
            state.cash,
        );

export function fill(o: FakeOrder, quantity: number, price = o.price!): void {
    o.filled += quantity;
    o.filledPrice = price;
    if (o.filled >= o.quantity) o.status = 'FILLED';
    else if (o.status === 'PENDING') o.status = 'PARTIAL_FILLED';
}

/** 접수된 취소나 정정은 조회할 때마다 한 걸음 나아간다. */
const waits = new Map<FakeOrder, number>();
const advance = (o: FakeOrder) => {
    if (!o.settle) return;
    const seen = (waits.get(o) ?? 0) + 1;
    waits.set(o, seen);
    if (seen < state.settleAfter) return;
    const { settle } = o;
    delete o.settle;
    waits.delete(o);
    settle();
};

/** 미국 주식의 호가 단위: $1부터 센트, 그 아래는 소수 넷째 자리. */
const readPrice = (value: unknown): number | null => {
    const text = String(value);
    const price = Number(text);
    if (typeof value !== 'string' || !(price > 0)) return null;
    return (price >= 1 ? /^\d+(\.\d{1,2})?$/ : /^0\.\d{1,4}$/).test(text) ? price : null;
};

const view = (o: FakeOrder) => ({
    orderId: o.orderId,
    symbol: o.symbol,
    side: o.side,
    orderType: o.orderType,
    timeInForce: 'DAY',
    status: o.status,
    price: o.price == null ? null : String(o.price),
    quantity: String(o.quantity),
    orderAmount: null,
    currency: 'USD',
    orderedAt: o.orderedAt,
    canceledAt: o.canceledAt,
    execution: {
        filledQuantity: String(o.filled),
        averageFilledPrice: o.filledPrice == null ? null : String(o.filledPrice),
        filledAmount: null,
        commission: null,
        tax: null,
        filledAt: o.filled > 0 ? o.orderedAt : null,
        settlementDate: null,
    },
});

type Context = { url: URL; body: Record<string, unknown>; id: string };
function api(
    method: 'get' | 'post',
    path: string,
    resolve: (ctx: Context) => Response,
    account = true,
) {
    return http[method](`${BASE}${path}`, async ({ request, params }) => {
        const url = new URL(request.url);
        const text = method === 'post' ? await request.text() : '';
        const body = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
        state.calls.push({
            method: method.toUpperCase(),
            path: url.pathname,
            ...(text && { body }),
        });
        if (request.headers.get('authorization') !== 'Bearer toss-token') {
            return fail(401, 'invalid-token', '인증 실패');
        }
        if (account && request.headers.get('x-tossinvest-account') !== '7') {
            return fail(400, 'account-header-required', '계좌 헤더가 필요합니다.');
        }
        return resolve({ url, body, id: String(params.id ?? '') });
    });
}
const ok = (result: unknown) => HttpResponse.json({ result });
const byId = (id: string) => state.orders.find((o) => o.orderId === id);
const notFound = () => fail(404, 'order-not-found', '주문을 찾을 수 없습니다.');
/** 끝난 주문은 고치거나 취소할 수 없다. */
const ended = ({ status }: FakeOrder) =>
    status === 'FILLED'
        ? fail(409, 'already-filled', '이미 체결된 주문입니다.')
        : status === 'REPLACED'
          ? fail(409, 'already-modified', '이미 정정된 주문입니다.')
          : status === 'CANCELED'
            ? fail(409, 'already-canceled', '이미 취소된 주문입니다.')
            : status.startsWith('PENDING_')
              ? fail(409, 'already-processing', '주문이 처리 중입니다.')
              : fail(409, 'already-rejected', '거부된 주문은 정정/취소할 수 없습니다.');

const newOrder = (o: Partial<FakeOrder> & Pick<FakeOrder, 'symbol' | 'side' | 'quantity'>) => {
    const order: FakeOrder = {
        orderId: `T${state.nextId++}`,
        clientOrderId: null,
        orderType: 'LIMIT',
        price: null,
        status: 'PENDING',
        filled: 0,
        filledPrice: null,
        orderedAt: new Date().toISOString(),
        canceledAt: null,
        ...o,
    };
    state.orders.push(order);
    return order;
};
/** 토스 앱에서 낸 주문. */
export const placeInApp = newOrder;

export const handlers = [
    http.post(`${BASE}/oauth2/token`, () =>
        HttpResponse.json({ access_token: 'toss-token', token_type: 'Bearer', expires_in: 86400 }),
    ),
    api('get', '/api/v1/accounts', () => ok([{ accountSeq: 7, accountType: 'BROKERAGE' }]), false),
    api('get', '/api/v1/holdings', () =>
        ok({
            items: [
                ...new Set([
                    ...Object.keys(state.holdings),
                    ...state.orders.map(({ symbol }) => symbol),
                ]),
            ]
                .filter((symbol) => held(symbol) > 0)
                .map((symbol) => ({
                    symbol,
                    name: symbol,
                    marketCountry: 'US',
                    currency: 'USD',
                    quantity: String(held(symbol)),
                    lastPrice: String(state.prices[symbol] ?? 100),
                    averagePurchasePrice: String(state.avgPrice),
                    profitLoss: { amount: '0' },
                })),
        }),
    ),
    api('get', '/api/v1/buying-power', () => ok({ cashBuyingPower: buyingPower().toFixed(2) })),
    api('get', '/api/v1/sellable-quantity', ({ url }) =>
        ok({ sellableQuantity: String(sellable(url.searchParams.get('symbol')!)) }),
    ),

    api('get', '/api/v1/orders', ({ url }) => {
        const symbol = url.searchParams.get('symbol');
        const open = url.searchParams.get('status') === 'OPEN';
        return ok({
            orders: state.orders
                .filter((o) => (!symbol || o.symbol === symbol) && isOpen(o) === open)
                .map(view),
            nextCursor: null,
            hasNext: false,
        });
    }),
    api('get', '/api/v1/orders/:id', ({ id }) => {
        const o = byId(id);
        if (!o) return notFound();
        advance(o);
        return ok(view(o));
    }),

    api('post', '/api/v1/orders', ({ body }) => {
        const { clientOrderId, symbol, side, orderType } = body as Record<string, string>;
        const quantity = Number(body.quantity);
        const price = orderType === 'LIMIT' ? readPrice(body.price) : null;
        const same = state.orders.find((o) => o.clientOrderId === clientOrderId);
        if (same) return ok({ orderId: same.orderId, clientOrderId });
        if (
            typeof body.quantity !== 'string' ||
            !(Number.isInteger(quantity) && quantity > 0) ||
            (orderType === 'LIMIT' ? price == null : body.price !== undefined)
        ) {
            return fail(400, 'invalid-request', '요청이 올바르지 않습니다.');
        }
        if (state.orders.some((o) => o.symbol === symbol && o.side !== side && isOpen(o))) {
            return fail(409, 'opposite-pending-order-exists', '반대 방향의 대기 주문이 있습니다.');
        }
        if (side === 'BUY' && quantity * (price ?? state.prices[symbol!]!) > buyingPower()) {
            return fail(422, 'insufficient-buying-power', '주문 가능 금액이 부족합니다.');
        }
        // 이때의 코드는 명세에 없다.
        if (side === 'SELL' && quantity > sellable(symbol!)) {
            return fail(422, 'insufficient-sellable-quantity', '매도 가능 수량이 부족합니다.');
        }
        const order = newOrder({
            clientOrderId: clientOrderId!,
            symbol: symbol!,
            side: side as Side,
            orderType: orderType as FakeOrder['orderType'],
            quantity,
            price,
        });
        if (price == null) fill(order, quantity, state.prices[symbol!]!);
        state.onOrder(order);
        return ok({ orderId: order.orderId, clientOrderId });
    }),

    api('post', '/api/v1/orders/:id/modify', ({ id, body }) => {
        const o = byId(id);
        if (!o) return notFound();
        if (body.quantity !== undefined) {
            return fail(400, 'us-modify-quantity-not-supported', '정정은 가격만 지원합니다.');
        }
        const price = body.orderType === 'LIMIT' ? readPrice(body.price) : null;
        if (price == null) return fail(400, 'invalid-request', '지정가가 필요합니다.');
        if (o.isOver || !['PENDING', 'PARTIAL_FILLED'].includes(o.status)) return ended(o);
        const next = newOrder({ symbol: o.symbol, side: o.side, quantity: o.quantity - o.filled });
        next.price = price;
        next.status = 'PENDING_REPLACE';
        o.status = 'PENDING_REPLACE';
        const settle = () => {
            delete o.settle;
            delete next.settle;
            if (state.rejectReplace || o.status === 'FILLED') {
                next.status = 'REPLACE_REJECTED';
                if (o.status === 'PENDING_REPLACE') {
                    o.status = o.filled > 0 ? 'PARTIAL_FILLED' : 'PENDING';
                }
                return;
            }
            next.quantity = o.quantity - o.filled;
            next.status = 'PENDING';
            o.status = 'REPLACED';
        };
        if (state.settleAfter === 0) settle();
        else o.settle = next.settle = settle;
        return ok({ orderId: next.orderId });
    }),

    api('post', '/api/v1/orders/:id/cancel', ({ id }) => {
        const o = byId(id);
        if (!o) return notFound();
        if (o.isOver || !['PENDING', 'PARTIAL_FILLED'].includes(o.status)) return ended(o);
        const settle = () => {
            if (o.status !== 'PENDING_CANCEL') return;
            o.status = 'CANCELED';
            o.canceledAt = new Date().toISOString();
        };
        o.status = 'PENDING_CANCEL';
        if (state.settleAfter === 0) settle();
        else o.settle = settle;
        // 취소에도 새 번호가 붙는다. 그 번호로는 아무것도 하지 않는다.
        return ok({ orderId: `C${state.nextId++}` });
    }),

    api('get', '/api/v1/market-calendar/US', ({ url }) =>
        ok({ today: { date: url.searchParams.get('date'), regularMarket: {} } }),
    ),
    api(
        'get',
        '/api/v1/prices',
        ({ url }) => {
            const symbols = url.searchParams.get('symbols')!.split(',');
            // 모르는 종목은 답에서 빠진다(2026-12-25 실측).
            return ok(
                symbols.flatMap((symbol) => {
                    const trade = state.trades[symbol];
                    return trade ? [{ symbol, currency: 'USD', ...trade }] : [];
                }),
            );
        },
        false,
    ),
    api(
        'get',
        '/api/v1/candles',
        ({ url }) => {
            const rows = state.candles[url.searchParams.get('symbol')!];
            if (!rows) return fail(404, 'stock-not-found', '종목을 찾을 수 없습니다.');
            const candles = rows
                .slice(0, Number(url.searchParams.get('count')))
                .map(([timestamp, openPrice, highPrice, lowPrice, closePrice, volume]) => ({
                    timestamp,
                    openPrice,
                    highPrice,
                    lowPrice,
                    closePrice,
                    volume,
                    currency: 'USD',
                }));
            return ok({ candles, nextBefore: null });
        },
        false,
    ),
    api(
        'get',
        '/api/v1/stocks',
        ({ url }) => {
            const symbol = url.searchParams.get('symbols')!;
            const [name, englishName] = state.names[symbol] ?? [];
            return name ? ok([{ symbol, name, englishName }]) : ok([]);
        },
        false,
    ),
    api('get', '/api/v1/orderbook', () => ok({ asks: [], bids: [] }), false),
];
