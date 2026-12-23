import crypto from 'node:crypto';
import type { Db } from '../../lib/db/index.js';
import { getLiveManualOrders, getManualNetBySymbol } from '../../lib/db/manual-orders.js';
import { hasUnbookedBotSell } from '../../lib/db/queries.js';
import { activeBroker } from '../../lib/broker-context.js';
import { getSellableQuantity } from '../../lib/trading/account.js';
import { executeSellOrder } from '../../lib/trading/orders.js';
import type { OrderOutcome } from '../../lib/trading/types.js';
import { cancelResting, claimsSince, inOrderQueue } from './manual-orders.js';
import { isAwaitingSplit } from './stock-splits.js';

/** 토스가 반대 방향의 대기 주문 때문에 거절할 때의 코드. */
const OPPOSITE = 'opposite-pending-order-exists';
/** 걸린 매수와 무관한 것이 분명한 사유: 호출 한도, 거래소를 못 찾음, 잔고나 수량 부족, 장 시간. */
const UNRELATED =
    /EGW00200|exchange not found|부족|장\s?(종료|마감|시작)|(주문|거래|영업|장)\s?시간/;

/**
 * 걸린 매수 때문에 거절됐을 수 있는가. 토스는 코드로 말한다. 메리츠는 사유를 글로 주고 이 경우의 글이 문서에 없어서, 무관한
 * 것이 분명할 때만 뺀다.
 */
const mayBeBlocked = (reason = '') =>
    reason === OPPOSITE || (activeBroker() === 'meritz' && !UNRELATED.test(reason));

/**
 * 걸어 둔 지정가 **매수** 때문에 거절된 매도면 그 매수를 취소하고 한 번 더 낸다. 아니면 앞의 결과를 그대로 돌려준다.
 * 이미 `inOrderQueue` 안에서 부른다.
 */
export async function sellPastRestingBuys(
    db: Db,
    symbol: string,
    quantity: number,
    outcome: OrderOutcome,
    reason: string,
): Promise<OrderOutcome> {
    if (outcome.status !== 'rejected' || !mayBeBlocked(outcome.rejectReason)) return outcome;
    // 거절된 주문의 멱등 키를 다시 쓰면 같은 거절이 돌아온다. 장부는 앞의 키를 그대로 쓴다.
    return (await cancelResting(db, symbol, 'buy', reason))
        ? executeSellOrder(symbol, quantity, crypto.randomUUID())
        : outcome;
}

/** 앱에서 산 내 주식 가운데 매도 가능 수량에 들어 있는 것. 걸어 둔 매도가 묶은 몫은 이미 빠져 있다. */
async function freeManualShares(db: Db, symbol: string): Promise<number> {
    const [net, live] = await Promise.all([
        getManualNetBySymbol(db),
        getLiveManualOrders(db, symbol),
    ]);
    const tied = live
        .filter((o) => o.side === 'sell')
        .reduce((sum, o) => sum + o.quantity - o.filledQuantity, 0);
    return Math.max(0, (net.get(symbol) ?? 0) - tied);
}

/**
 * 봇이 지금 팔 수 있는 수량. 못 읽었으면 null이고, 호출부는 가드 없이 낸다(청산을 막지 않는다, 루트 원칙 7).
 *
 * 앞에서 낸 매도의 결말을 모르면 봇의 주식은 이미 팔렸을 수 있다. 그때 계좌에 남은 것은 수동으로 산 주식이므로 빼고 센다
 * (`kept`). 수량까지 못 읽었으면 내지 않는다: 확인 없이 내면 그 주식을 판다. 앱에서 산 것만 안다. 증권사 앱에서 산 주식은
 * 봇의 것과 가를 수 없다.
 *
 * 증권사가 아직 분할을 반영하지 않았으면(`awaitingSplit`) 팔지 않는다. 새 가격에 옛 1주를 파는 셈이다.
 */
export async function botSellable(
    db: Db,
    symbol: string,
): Promise<{ quantity: number | null; kept: number; awaitingSplit?: true }> {
    if (await isAwaitingSplit(db, symbol).catch(() => false)) {
        return { quantity: 0, kept: 0, awaitingSplit: true };
    }
    const quantity = await getSellableQuantity(symbol).catch(() => null);
    // 앞선 매도가 있는지 못 읽었으면 없는 것으로 본다. 조회 한 번의 실패가 손절을 막으면 안 된다.
    const unsure = await hasUnbookedBotSell(db, symbol, claimsSince()).catch(() => false);
    const kept = unsure ? await freeManualShares(db, symbol) : 0;
    return kept > 0 ? { quantity: Math.max(0, (quantity ?? 0) - kept), kept } : { quantity, kept };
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
    return inOrderQueue(activeBroker(), symbol, () =>
        sellPastRestingBuys(db, symbol, quantity, outcome, 'canceled-for-bot'),
    );
}
