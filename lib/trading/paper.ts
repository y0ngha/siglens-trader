import crypto from 'node:crypto';
import { fetchLivePrice } from '../data/live-price.js';
import { getTradingRedis, validateOrderInputs } from './_util.js';
import type {
    Broker,
    BrokerOrderSummary,
    OrderDetail,
    OrderOutcome,
    OrderSide,
    TossHolding,
} from './types.js';

/**
 * 가상 계좌 — 실제 증권사 없이 `Broker` 계약 전체를 흉내 낸다.
 *
 * `dry_run` 모드와 다른 점: dry_run은 이 계층을 아예 부르지 않는다(주문 추적·reconcile·보유 대조가 돌지 않는다).
 * 가상 계좌는 `auto`·`semi_auto`의 **실주문 경로를 그대로** 태운다 — 돈만 가짜다. 실계좌 옆에 나란히 둘 수도 있다
 * (`BROKER=toss,paper`).
 *
 * 주문은 FMP 실시간 가격에 **즉시 전량 체결**된다. 가격을 못 읽으면 체결가를 지어내지 않고 거절한다.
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
    price: number;
    orderedAt: string;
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

const filled = (order: PaperOrder): OrderOutcome => ({
    orderId: order.orderId,
    clientOrderId: order.clientOrderId,
    status: 'filled',
    filledQuantity: order.quantity,
    avgFilledPrice: order.price,
});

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
): Promise<OrderOutcome> {
    validateOrderInputs(symbol, quantity);
    const account = await load();
    // 같은 멱등키는 같은 주문이다(승인 경로의 `approve-{id}`) — 두 번 체결하지 않는다.
    const seen = account.orders.find((o) => o.clientOrderId === clientOrderId);
    if (seen) return filled(seen);

    const reject = (rejectReason: string): OrderOutcome => ({
        orderId: '',
        clientOrderId,
        status: 'rejected',
        rejectReason,
    });
    const price = await fetchLivePrice(symbol).catch(() => null);
    if (price == null || !(price > 0)) return reject('no-price');

    const held = account.holdings[symbol];
    if (side === 'BUY') {
        const cost = price * quantity;
        if (cost > account.cash) return reject('insufficient-cash');
        account.cash -= cost;
        const prevQty = held?.quantity ?? 0;
        account.holdings[symbol] = {
            quantity: prevQty + quantity,
            avgPrice: (prevQty * (held?.avgPrice ?? 0) + cost) / (prevQty + quantity),
        };
    } else {
        if (!held || held.quantity < quantity) return reject('insufficient-holdings');
        account.cash += price * quantity;
        if (held.quantity === quantity) delete account.holdings[symbol];
        else held.quantity -= quantity;
    }

    const order: PaperOrder = {
        orderId: `paper-${crypto.randomUUID()}`,
        clientOrderId,
        symbol,
        side,
        quantity,
        price,
        orderedAt: new Date().toISOString(),
    };
    account.orders.push(order);
    await save(account);
    return filled(order);
}

const kstDate = (iso: string): string =>
    new Date(new Date(iso).getTime() + 9 * 3_600_000).toISOString().slice(0, 10);

export const paperBroker: Broker = {
    executeBuyOrder: (symbol, quantity, clientOrderId) =>
        serialized(() => execute('BUY', symbol, quantity, clientOrderId)),
    executeSellOrder: (symbol, quantity, clientOrderId) =>
        serialized(() => execute('SELL', symbol, quantity, clientOrderId)),

    async getOrder(orderId): Promise<OrderDetail> {
        const order = (await load()).orders.find((o) => o.orderId === orderId);
        if (!order) throw new Error(`paper: order not found: ${orderId}`);
        return {
            orderId,
            status: 'FILLED',
            filledQuantity: order.quantity,
            avgFilledPrice: order.price,
            canceledAt: null,
        };
    },

    async listBrokerOrders(symbol, fromKst, toKst): Promise<BrokerOrderSummary[]> {
        return (await load()).orders
            .filter((o) => {
                const day = kstDate(o.orderedAt);
                return o.symbol === symbol && day >= fromKst && day <= toKst;
            })
            .map((o) => ({
                orderId: o.orderId,
                symbol: o.symbol,
                side: o.side,
                quantity: o.quantity,
                status: 'FILLED',
                orderedAt: new Date(o.orderedAt),
            }));
    },

    async cancelOrder(orderId): Promise<void> {
        // 접수 즉시 체결되므로 취소할 미체결 주문이 없다. 조용히 성공하면 reconcile이 "취소됨"으로 읽는다.
        throw new Error(`paper: nothing to cancel (orders fill at once): ${orderId}`);
    },

    async getHoldings(): Promise<TossHolding[]> {
        // 평가는 하지 않는다 — 호출부(reconcile·동기화)는 수량과 평단만 본다.
        return Object.entries((await load()).holdings).map(([symbol, h]) => ({
            symbol,
            quantity: h.quantity,
            avgPrice: h.avgPrice,
            currentPrice: h.avgPrice,
            pnl: 0,
            marketCountry: 'US',
            currency: 'USD',
        }));
    },

    async getBuyingPower(currency): Promise<number> {
        return currency === 'USD' ? (await load()).cash : 0;
    },

    async getSellableQuantity(symbol): Promise<number | null> {
        return (await load()).holdings[symbol]?.quantity ?? 0;
    },

    // 임시 휴장을 알 방법이 없다. 정규장 달력은 execute의 세션 게이트가 먼저 본다.
    async isUsMarketOpen(): Promise<boolean> {
        return true;
    },
};

/** 테스트용 — 프로세스 메모리 장부를 비운다. */
export function resetPaperAccount(): void {
    memo = null;
}
