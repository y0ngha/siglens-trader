import crypto from 'node:crypto';
import type { Db } from '../../lib/db/index.js';
import { getLiveManualOrders, isLiveManualOrder } from '../../lib/db/manual-orders.js';
import { activeBroker } from '../../lib/broker-context.js';
import { executeSellOrder } from '../../lib/trading/orders.js';
import type { OrderOutcome } from '../../lib/trading/types.js';
import { cancelManualOrder, inOrderQueue, syncManualOrder } from './manual-orders.js';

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
    // 수동 주문과 같은 줄에 선다. 정정 중이면 끝난 뒤에 새 주문을 취소하고, 다시 파는 사이 새 매수가 끼지 않는다.
    return inOrderQueue(activeBroker(), symbol, async () => {
        let cleared = false;
        try {
            for (const order of await getLiveManualOrders(db, symbol)) {
                if (order.side !== 'buy') continue;
                const latest = await cancelManualOrder(db, order, 'canceled-for-bot')
                    // 취소를 받지 않았으면 그사이 체결됐거나 끝난 것일 수 있다. 지금 상태로 판단한다.
                    .catch(() => syncManualOrder(db, order))
                    .catch(() => order);
                cleared ||= !isLiveManualOrder(latest);
            }
        } catch (err) {
            console.error('[bot-sell] 걸린 수동 매수 취소 실패', symbol, err);
        }
        // 거절된 주문의 멱등 키를 다시 쓰면 같은 거절이 돌아온다. 장부는 앞의 키를 그대로 쓴다.
        return cleared ? executeSellOrder(symbol, quantity, crypto.randomUUID()) : outcome;
    });
}
