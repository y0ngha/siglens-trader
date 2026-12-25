import crypto from 'node:crypto';
import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { fetchLivePrice } from '../data/live-price.js';
import { kstDate, tradingDayEnd } from '../market-session.js';
import { getTradingRedis, limitPriceText, validateOrderInputs } from './_util.js';
import { OrderNotFoundError } from './types.js';
import type {
    Broker,
    BrokerOrderSummary,
    OpenOrder,
    OrderDetail,
    OrderOutcome,
    OrderSide,
    TossHolding,
    TossOrderStatus,
} from './types.js';

/**
 * 가상 계좌 — 실제 증권사 없이 `Broker` 계약 전체를 흉내 낸다.
 *
 * `dry_run` 모드와 다른 점: dry_run은 이 계층을 아예 부르지 않는다(주문 추적·reconcile·보유 대조가 돌지 않는다).
 * 가상 계좌는 `auto`·`semi_auto`의 **실주문 경로를 그대로** 태운다 — 돈만 가짜다. 실계좌 옆에 나란히 둘 수도 있다
 * (`BROKER=toss,paper`).
 *
 * 시장가 주문은 FMP 실시간 가격에 **즉시 전량 체결**된다. 가격을 못 읽으면 체결가를 지어내지 않고 거절한다.
 * 지정가 주문은 정규장에서 가격이 닿으면 전량 체결되고, 그때까지 현금(매수)이나 주식(매도)을 묶는다. 대기 중인 주문은
 * 장부를 읽을 때마다 시세와 맞춰 본다(`settle`) — 따로 도는 체결 엔진은 없다. 그 거래일이 끝나면(20:00 ET) 취소된다.
 * 장부(현금·보유·주문)는 Redis `paper:account` 한 키에 둔다(Redis가 없으면 프로세스 메모리 — 재시작하면 초기화).
 * 시작 현금은 `PAPER_CASH_USD`(기본 $10,000).
 *
 * shortcut: 주문을 프로세스 안에서만 줄 세운다(`serialized`), 서버가 여러 대가 되면 Redis 락으로 올린다.
 */
const KEY = 'paper:account';
const DEFAULT_CASH_USD = 10_000;
const MAX_ORDERS_KEPT = 500;

interface PaperOrder {
    orderId: string;
    clientOrderId: string;
    symbol: string;
    side: OrderSide;
    quantity: number;
    /** 체결가. 지정가 주문이 대기 중이면 null. */
    price: number | null;
    orderedAt: string;
    /** 지정가 주문만. */
    limitPrice?: number;
    /** 없으면 체결된 주문이다(지정가가 생기기 전에 저장된 장부). */
    status?: TossOrderStatus;
    canceledAt?: string;
}

interface PaperAccount {
    cash: number;
    holdings: Record<string, { quantity: number; avgPrice: number }>;
    orders: PaperOrder[];
}

let memo: PaperAccount | null = null;

async function load(): Promise<PaperAccount> {
    const redis = getTradingRedis();
    const stored = redis ? await redis.get<PaperAccount>(KEY) : memo;
    if (stored) return stored;
    const cash = Number(process.env.PAPER_CASH_USD);
    return {
        cash:
            process.env.PAPER_CASH_USD && Number.isFinite(cash) && cash >= 0
                ? cash
                : DEFAULT_CASH_USD,
        holdings: {},
        orders: [],
    };
}

async function save(account: PaperAccount): Promise<void> {
    account.orders = account.orders.slice(-MAX_ORDERS_KEPT);
    const redis = getTradingRedis();
    if (redis) await redis.set(KEY, account);
    else memo = account;
}

const statusOf = (o: PaperOrder): TossOrderStatus => o.status ?? 'FILLED';
const isOpen = (o: PaperOrder) => statusOf(o) === 'PENDING';
const filledQuantity = (o: PaperOrder) => (statusOf(o) === 'FILLED' ? o.quantity : 0);

const outcomeOf = (order: PaperOrder): OrderOutcome => ({
    orderId: order.orderId,
    clientOrderId: order.clientOrderId,
    status: isOpen(order) ? 'pending' : statusOf(order) === 'FILLED' ? 'filled' : 'canceled',
    filledQuantity: filledQuantity(order),
    avgFilledPrice: order.price ?? undefined,
});

/** 대기 중인 지정가 매수가 묶은 현금, 매도가 묶은 주식. */
const reservedCash = (a: PaperAccount) =>
    a.orders
        .filter((o) => isOpen(o) && o.side === 'BUY')
        .reduce((sum, o) => sum + o.quantity * o.limitPrice!, 0);
const reservedShares = (a: PaperAccount, symbol: string) =>
    a.orders
        .filter((o) => isOpen(o) && o.side === 'SELL' && o.symbol === symbol)
        .reduce((sum, o) => sum + o.quantity, 0);

/** 체결 한 건을 현금과 보유에 옮긴다. */
function book(account: PaperAccount, order: PaperOrder, price: number): void {
    const { symbol, quantity } = order;
    const held = account.holdings[symbol];
    if (order.side === 'BUY') {
        const cost = price * quantity;
        const prevQty = held?.quantity ?? 0;
        account.cash -= cost;
        account.holdings[symbol] = {
            quantity: prevQty + quantity,
            avgPrice: (prevQty * (held?.avgPrice ?? 0) + cost) / (prevQty + quantity),
        };
    } else {
        account.cash += price * quantity;
        if (held!.quantity === quantity) delete account.holdings[symbol];
        else held!.quantity -= quantity;
    }
    order.price = price;
    order.status = 'FILLED';
}

const crosses = (order: PaperOrder, price: number) =>
    order.side === 'BUY' ? price <= order.limitPrice! : price >= order.limitPrice!;

function cancel(order: PaperOrder, at: number): void {
    order.status = 'CANCELED';
    order.canceledAt = new Date(at).toISOString();
}

/**
 * 장부를 읽고, 대기 중인 지정가 주문을 지금 시세로 체결하거나 그 거래일이 끝났으면 취소한다. 시세는 `asks`가 고른 주문의 종목만 묻는다:
 * 주문 하나를 볼 때마다 걸린 종목을 다 물으면, 예약이 많을 때 호출이 제곱으로 늘어 다른 계좌의 손절이 볼 시세까지 막힌다.
 */
async function settle(asks: (o: PaperOrder) => boolean = () => true): Promise<PaperAccount> {
    const account = await load();
    const open = account.orders.filter(isOpen);
    if (open.length === 0) return account;
    const now = Date.now();
    let changed = false;
    for (const o of open) {
        const end = tradingDayEnd(new Date(o.orderedAt));
        if (now < end) continue;
        cancel(o, end);
        changed = true;
    }
    if (isEtRegularSessionOpen(new Date(now))) {
        const prices = new Map<string, number | null>();
        for (const o of open.filter((x) => isOpen(x) && asks(x))) {
            if (!prices.has(o.symbol)) {
                prices.set(o.symbol, await fetchLivePrice(o.symbol).catch(() => null));
            }
            const price = prices.get(o.symbol) ?? null;
            if (price == null || !(price > 0) || !crosses(o, price)) continue;
            // 대기하던 주문은 걸어 둔 가격에 체결된 것으로 본다.
            book(account, o, o.limitPrice!);
            changed = true;
        }
    }
    if (changed) await save(account);
    return account;
}

// 크론과 수동 주문이 같은 장부를 동시에 읽고-고쳐-쓰면 한쪽 체결이 사라진다 — 주문을 한 줄로 세운다.
let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.catch(() => undefined);
    return run;
}

async function execute(
    side: OrderSide,
    symbol: string,
    quantity: number,
    clientOrderId: string = crypto.randomUUID(),
    limitPrice?: number,
): Promise<OrderOutcome> {
    validateOrderInputs(symbol, quantity);
    const limit = limitPrice == null ? undefined : Number(limitPriceText(limitPrice));
    const account = await settle((o) => o.symbol === symbol);
    // 같은 멱등키는 같은 주문이다(승인 경로의 `approve-{id}`) — 두 번 체결하지 않는다.
    const seen = account.orders.find((o) => o.clientOrderId === clientOrderId);
    if (seen) return outcomeOf(seen);

    const reject = (rejectReason: string): OrderOutcome => ({
        orderId: '',
        clientOrderId,
        status: 'rejected',
        rejectReason,
    });
    const price = await fetchLivePrice(symbol).catch(() => null);
    const live = price != null && price > 0 ? price : null;
    if (limit == null && live == null) return reject('no-price');

    const cash = account.cash - reservedCash(account);
    const shares = (account.holdings[symbol]?.quantity ?? 0) - reservedShares(account, symbol);
    if (side === 'BUY' && (limit ?? live!) * quantity > cash) return reject('insufficient-cash');
    if (side === 'SELL' && shares < quantity) return reject('insufficient-holdings');

    const order: PaperOrder = {
        orderId: `paper-${crypto.randomUUID()}`,
        clientOrderId,
        symbol,
        side,
        quantity,
        price: null,
        orderedAt: new Date().toISOString(),
        ...(limit == null ? {} : { limitPrice: limit, status: 'PENDING' }),
    };
    // 지금 살(팔) 수 있는 지정가는 시장 가격에 바로 체결된다. 시장가는 장 시간을 보지 않는다(호출부가 본다).
    if (
        limit == null ||
        (live != null && crosses(order, live) && isEtRegularSessionOpen(new Date()))
    ) {
        book(account, order, live!);
    }
    account.orders.push(order);
    await save(account);
    return outcomeOf(order);
}

/** 대기 중인 지정가 주문을 찾는다. 이미 끝났으면 throw — 조용히 성공하면 호출부가 취소·정정된 것으로 읽는다. */
async function openOrder(orderId: string): Promise<{ account: PaperAccount; order: PaperOrder }> {
    const account = await settle((o) => o.orderId === orderId);
    const order = account.orders.find((o) => o.orderId === orderId);
    if (!order) throw new Error(`paper: order not found: ${orderId}`);
    if (!isOpen(order))
        throw new Error(`paper: order is not open (${statusOf(order)}): ${orderId}`);
    return { account, order };
}

export const paperBroker: Broker = {
    executeBuyOrder: (symbol, quantity, clientOrderId, limitPrice) =>
        serialized(() => execute('BUY', symbol, quantity, clientOrderId, limitPrice)),
    executeSellOrder: (symbol, quantity, clientOrderId, limitPrice) =>
        serialized(() => execute('SELL', symbol, quantity, clientOrderId, limitPrice)),

    // 장부를 읽는 것도 줄을 세운다 — 읽으면서 대기 주문을 체결하고 쓰기 때문이다.
    getOrder: (orderId) =>
        serialized(async (): Promise<OrderDetail> => {
            const isIt = (o: PaperOrder) => o.orderId === orderId;
            const order = (await settle(isIt)).orders.find(isIt);
            if (!order) throw new OrderNotFoundError(`paper: order not found: ${orderId}`);
            return {
                orderId,
                status: statusOf(order),
                filledQuantity: filledQuantity(order),
                avgFilledPrice: order.price,
                canceledAt: order.canceledAt ?? null,
            };
        }),

    listBrokerOrders: (symbol, fromKst, toKst) =>
        serialized(
            async (): Promise<BrokerOrderSummary[]> =>
                (await settle((o) => o.symbol === symbol)).orders
                    .filter((o) => {
                        const day = kstDate(new Date(o.orderedAt));
                        return o.symbol === symbol && day >= fromKst && day <= toKst;
                    })
                    .map((o) => ({
                        orderId: o.orderId,
                        symbol: o.symbol,
                        side: o.side,
                        quantity: o.quantity,
                        limitPrice: o.limitPrice ?? null,
                        filledQuantity: filledQuantity(o),
                        avgFilledPrice: o.price,
                        status: statusOf(o),
                        orderedAt: new Date(o.orderedAt),
                        filledAt: null,
                    })),
        ),

    listOpenOrders: () =>
        serialized(
            async (): Promise<OpenOrder[]> =>
                (await settle()).orders.filter(isOpen).map((o) => ({
                    orderId: o.orderId,
                    symbol: o.symbol,
                    side: o.side,
                    type: 'limit',
                    quantity: o.quantity,
                    filledQuantity: filledQuantity(o),
                    limitPrice: o.limitPrice ?? null,
                    orderedAt: new Date(o.orderedAt),
                })),
        ),
    listReservedOrders: async () => [],

    cancelOrder: (orderId) =>
        serialized(async () => {
            const { account, order } = await openOrder(orderId);
            cancel(order, Date.now());
            await save(account);
        }),

    /** 실제 증권사처럼 원주문을 닫고 새 주문을 만든다. */
    modifyOrder: (orderId, limitPrice) =>
        serialized(async () => {
            const { account, order } = await openOrder(orderId);
            const limit = Number(limitPriceText(limitPrice));
            const cash = account.cash - reservedCash(account) + order.quantity * order.limitPrice!;
            if (order.side === 'BUY' && limit * order.quantity > cash) {
                throw new Error('paper: insufficient-cash');
            }
            order.status = 'REPLACED';
            const next: PaperOrder = {
                ...order,
                orderId: `paper-${crypto.randomUUID()}`,
                clientOrderId: crypto.randomUUID(),
                limitPrice: limit,
                status: 'PENDING',
                orderedAt: new Date().toISOString(),
            };
            account.orders.push(next);
            await save(account);
            return { orderId: next.orderId };
        }),

    // 가상 계좌에는 호가도 시세도 없다. 지어내지 않는다.
    async getOrderbook() {
        return null;
    },
    async getExtendedPrice() {
        return undefined;
    },
    async getRegularQuote() {
        return null;
    },
    async getStockName() {
        return null;
    },

    getHoldings: () =>
        serialized(
            async (): Promise<TossHolding[]> =>
                // 평가는 하지 않는다 — 호출부(reconcile·동기화)는 수량과 평단만 본다.
                Object.entries((await settle()).holdings).map(([symbol, h]) => ({
                    symbol,
                    quantity: h.quantity,
                    avgPrice: h.avgPrice,
                    currentPrice: h.avgPrice,
                    pnl: 0,
                    marketCountry: 'US',
                    currency: 'USD',
                })),
        ),

    getBuyingPower: (currency) =>
        serialized(async () => {
            if (currency !== 'USD') return 0;
            const account = await settle();
            return account.cash - reservedCash(account);
        }),

    getSellableQuantity: (symbol) =>
        serialized(async () => {
            const account = await settle((o) => o.symbol === symbol);
            return (account.holdings[symbol]?.quantity ?? 0) - reservedShares(account, symbol);
        }),

    // 임시 휴장을 알 방법이 없다. 정규장 달력은 execute의 세션 게이트가 먼저 본다.
    async isUsMarketOpen(): Promise<boolean> {
        return true;
    },
};

/** 실제 증권사처럼 주식 분할을 보유에 반영한다. 1주가 되지 않는 몫은 현금으로 주고, 옛 가격에 걸어 둔 주문은 취소한다. */
export const splitPaperHolding = (
    symbol: string,
    priceFactor: number,
    shareFactor: number,
): Promise<void> =>
    serialized(async () => {
        const account = await load();
        for (const o of account.orders) {
            if (isOpen(o) && o.symbol === symbol) cancel(o, Date.now());
        }
        const held = account.holdings[symbol];
        if (held) {
            const shares = held.quantity * shareFactor;
            const quantity = Math.floor(shares + 1e-9);
            const avgPrice = held.avgPrice * priceFactor;
            account.cash += (shares - quantity) * avgPrice;
            if (quantity > 0) account.holdings[symbol] = { quantity, avgPrice };
            else delete account.holdings[symbol];
        }
        await save(account);
    });

/** 테스트용 — 프로세스 메모리 장부를 비운다. */
export function resetPaperAccount(): void {
    memo = null;
}
