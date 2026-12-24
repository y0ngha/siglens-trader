import crypto from 'node:crypto';
import type { Db } from '../../lib/db/index.js';
import {
    getLiveManualOrders,
    getManualNetBySymbol,
    STILL_BLOCKED,
} from '../../lib/db/manual-orders.js';
import { hasUnbookedBotSell } from '../../lib/db/queries.js';
import { activeBroker } from '../../lib/broker-context.js';
import { getHoldings, getSellableQuantity } from '../../lib/trading/account.js';
import { executeBuyOrder, executeSellOrder } from '../../lib/trading/orders.js';
import { sleep } from '../../lib/sleep.js';
import type { OrderOutcome } from '../../lib/trading/types.js';
import {
    cancelResting,
    claimsSince,
    inOrderQueue,
    SETTLE_ATTEMPTS,
    SETTLE_INTERVAL_MS,
} from './manual-orders.js';
import { isAwaitingSplit } from './stock-splits.js';

/** 토스가 반대 방향의 대기 주문 때문에 거절할 때의 코드. */
const OPPOSITE = 'opposite-pending-order-exists';
/** 걸린 주문과 무관한 것이 분명한 사유: 호출 한도, 거래소를 못 찾음, 잔고나 수량 부족, 장 시간. */
const UNRELATED =
    /EGW00200|exchange not found|부족|초과|장\s?(종료|마감|시작)|(주문|거래|영업|장)\s?시간/;

/**
 * 반대 방향으로 걸린 주문 때문에 거절됐을 수 있는가. 토스는 코드로 말한다. 메리츠는 사유를 글로 주고 이 경우의 글이 문서에
 * 없어서, 무관한 것이 분명할 때만 뺀다.
 */
const mayBeBlocked = (reason = '') =>
    reason === OPPOSITE || (activeBroker() === 'meritz' && !UNRELATED.test(reason));

/**
 * 반대 방향으로 걸어 둔 지정가 때문에 거절된 주문이면 그것을 취소하고 한 번 더 낸다. 아니면 앞의 결과를 그대로 돌려준다.
 * `reservedOnly`면 예약이 건 것만 치운다. 이미 `inOrderQueue` 안에서 부른다.
 *
 * 취소가 확정되기 전이어도 내 본다. 그래도 막혀 있으면 사유를 `STILL_BLOCKED`로 바꾼다: 풀리면 나갈 수 있는 주문이라 손절을 여기서
 * 끝내면 안 된다.
 */
export async function resendPastResting(
    db: Db,
    order: { symbol: string; side: 'buy' | 'sell'; quantity: number; limitPrice?: number },
    outcome: OrderOutcome,
    reason: string,
    reservedOnly: boolean,
): Promise<OrderOutcome> {
    if (outcome.status !== 'rejected' || !mayBeBlocked(outcome.rejectReason)) return outcome;
    const { symbol, side, quantity, limitPrice } = order;
    const opposite = side === 'sell' ? 'buy' : 'sell';
    const { cleared, stuck } = await cancelResting(db, symbol, opposite, reason, reservedOnly);
    if (!cleared && !stuck) return outcome;
    // 거절된 주문의 멱등 키를 다시 쓰면 같은 거절이 돌아온다. 장부는 앞의 키를 그대로 쓴다.
    const send = side === 'sell' ? executeSellOrder : executeBuyOrder;
    const again = await send(symbol, quantity, crypto.randomUUID(), limitPrice);
    const isBlocked = stuck && again.status === 'rejected' && mayBeBlocked(again.rejectReason);
    return isBlocked ? { ...again, rejectReason: STILL_BLOCKED } : again;
}

/** 걸어 둔 수동 매도가 묶은 수량. */
const tiedShares = async (db: Db, symbol: string): Promise<number> =>
    (await getLiveManualOrders(db, symbol))
        .filter((o) => o.side === 'sell')
        .reduce((sum, o) => sum + o.quantity - o.filledQuantity, 0);

/** 앱에서 산 내 주식 가운데 매도 가능 수량에 들어 있는 것. 걸어 둔 매도가 묶은 몫은 이미 빠져 있다. */
async function freeManualShares(db: Db, symbol: string): Promise<number> {
    const [net, tied] = await Promise.all([getManualNetBySymbol(db), tiedShares(db, symbol)]);
    return Math.max(0, (net.get(symbol) ?? 0) - tied);
}

/** 걸어 둔 매도보다 적게 있다는 답은 잘못 읽은 것이다: 증권사는 없는 주식의 매도를 받지 않는다. */
async function isMisread(db: Db, symbol: string, sellable: number): Promise<boolean> {
    const [tied, holdings] = await Promise.all([tiedShares(db, symbol), getHoldings()]);
    const row = holdings.find((h) => h.symbol.toUpperCase() === symbol && h.marketCountry === 'US');
    return Math.max(sellable, row?.quantity ?? 0) < tied;
}

/**
 * 봇이 지금 팔 수 있는 수량. 못 읽었으면 null이고, 호출부는 가드 없이 낸다(청산을 막지 않는다, 루트 원칙 7).
 *
 * 앞에서 낸 매도의 결말을 모르면 봇의 주식은 이미 팔렸을 수 있다. 그때 계좌에 남은 것은 수동으로 산 주식이므로 빼고 센다
 * (`kept`). 수량까지 못 읽었으면 내지 않는다: 확인 없이 내면 그 주식을 판다. 앱에서 산 것만 안다. 증권사 앱에서 산 주식은
 * 봇의 것과 가를 수 없다.
 *
 * 증권사가 아직 분할을 반영하지 않았으면(`awaitingSplit`) 팔지 않는다. 새 가격에 옛 1주를 파는 셈이다.
 *
 * `needed`보다 모자라면 걸어 둔 수동 매도가 봇의 주식까지 묶고 있을 수 있다(증권사 앱에서 내 주식을 팔면 그렇게 된다). 그 주문을
 * 취소하고 다시 센다. 예약이 건 것은 앱이 맞는 수량으로 다시 걸지만 직접 건 것은 되돌려 놓지 못하므로, 두 번 물어 두 번 다 모자라고
 * 잔고를 제대로 읽었을 때만 취소한다.
 */
export async function botSellable(
    db: Db,
    symbol: string,
    needed: number,
): Promise<{ quantity: number | null; kept: number; awaitingSplit?: true }> {
    if (await isAwaitingSplit(db, symbol).catch(() => false)) {
        return { quantity: 0, kept: 0, awaitingSplit: true };
    }
    const read = () => getSellableQuantity(symbol).catch(() => null);
    let quantity = await read();
    // 앞선 매도가 있는지 못 읽었으면 없는 것으로 본다. 조회 한 번의 실패가 손절을 막으면 안 된다.
    const unsure = await hasUnbookedBotSell(db, symbol, claimsSince()).catch(() => false);
    if (unsure) {
        const kept = await freeManualShares(db, symbol);
        if (kept > 0) return { quantity: Math.max(0, (quantity ?? 0) - kept), kept };
        return { quantity, kept };
    }
    if (quantity != null && quantity < needed) {
        await sleep(SETTLE_INTERVAL_MS);
        const again = await read();
        quantity = again == null ? null : Math.max(quantity, again);
        if (quantity != null && quantity < needed) {
            const isWrong = await isMisread(db, symbol, quantity).catch(() => false);
            if (isWrong) quantity = null;
        }
    }
    // 예약이 건 것부터 푼다. 그것은 앱이 다시 건다.
    for (const reservedOnly of [true, false]) {
        if (quantity == null || quantity >= needed) break;
        const { freed } = await inOrderQueue(activeBroker(), symbol, () =>
            cancelResting(db, symbol, 'sell', 'canceled-for-bot', reservedOnly),
        );
        // 풀린 주식은 매도 가능 수량에 조금 늦게 돌아올 수 있다.
        const expected = Math.min(needed, quantity + freed);
        for (let i = 0; i < SETTLE_ATTEMPTS && quantity != null && quantity < expected; i++) {
            if (i > 0) await sleep(SETTLE_INTERVAL_MS);
            quantity = await read();
        }
    }
    return { quantity, kept: 0 };
}

/**
 * 봇 주식의 매도(재난 손절, 규칙 청산, 승인, 수동 청산). 운영자가 같은 계좌, 같은 종목에 걸어 둔 지정가 **매수** 때문에
 * 거절되면 그 주문을 취소하고 한 번 더 낸다. 청산은 리스크를 줄이는 유일한 경로다 — 걸어 둔 수동 주문이 막으면 안 된다
 * (루트 원칙 7).
 */
export async function sellForBot(
    db: Db,
    symbol: string,
    quantity: number,
    clientOrderId: string,
): Promise<OrderOutcome> {
    const outcome = await executeSellOrder(symbol, quantity, clientOrderId);
    if (outcome.status !== 'rejected' || !mayBeBlocked(outcome.rejectReason)) return outcome;
    const order = { symbol, side: 'sell', quantity } as const;
    return inOrderQueue(activeBroker(), symbol, () =>
        resendPastResting(db, order, outcome, 'canceled-for-bot', false),
    );
}

/**
 * 봇의 매수. 운영자의 **예약**이 걸어 둔 지정가 매도(익절) 때문에 거절되면 그것을 취소하고 한 번 더 낸다. 익절은 앱이 다시 건다.
 * 운영자가 직접 건 매도는 그대로 두고 거절을 받아들인다.
 */
export async function buyForBot(
    db: Db,
    symbol: string,
    quantity: number,
    clientOrderId: string,
): Promise<OrderOutcome> {
    const outcome = await executeBuyOrder(symbol, quantity, clientOrderId);
    if (outcome.status !== 'rejected' || !mayBeBlocked(outcome.rejectReason)) return outcome;
    const order = { symbol, side: 'buy', quantity } as const;
    return inOrderQueue(activeBroker(), symbol, () =>
        resendPastResting(db, order, outcome, 'canceled-for-bot', true),
    );
}
