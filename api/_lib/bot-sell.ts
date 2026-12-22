import crypto from 'node:crypto';
import type { Db } from '../../lib/db/index.js';
import { getLiveManualBuys, isLiveManualOrder } from '../../lib/db/manual-orders.js';
import { executeSellOrder } from '../../lib/trading/orders.js';
import type { OrderOutcome } from '../../lib/trading/types.js';
import { cancelManualOrder } from './manual-orders.js';

const OPPOSITE = 'opposite-pending-order-exists';
/** 토스는 거절 사유를 코드로 준다. 메리츠는 글로 준다. */
const REASON_CODE = /^[a-z]+(?:-[a-z]+)+$/;

/**
 * 봇 주식의 매도(재난 손절, 규칙 청산, 승인, 수동 청산). 운영자가 같은 계좌, 같은 종목에 걸어 둔 지정가 **매수** 때문에
 * 거절되면 그 주문을 취소하고 한 번 더 낸다. 청산은 리스크를 줄이는 유일한 경로다 — 걸어 둔 수동 주문이 막으면 안 된다
 * (루트 원칙 7). 거절 사유를 코드로 알면 그 사유일 때만, 글로만 알면(메리츠) 걸린 매수가 있을 때 해 본다.
 */
export async function sellForBot(
    db: Db,
    symbol: string,
    quantity: number,
    clientOrderId: string,
): Promise<OrderOutcome> {
    const outcome = await executeSellOrder(symbol, quantity, clientOrderId);
    const reason = outcome.rejectReason ?? '';
    if (outcome.status !== 'rejected' || (REASON_CODE.test(reason) && reason !== OPPOSITE)) {
        return outcome;
    }
    let cleared = false;
    try {
        for (const order of await getLiveManualBuys(db, symbol)) {
            const latest = await cancelManualOrder(db, order, 'canceled-for-bot').catch(
                () => order,
            );
            cleared ||= !isLiveManualOrder(latest);
        }
    } catch (err) {
        console.error('[bot-sell] 걸린 수동 매수 취소 실패', symbol, err);
    }
    // 거절된 주문의 멱등 키를 다시 쓰면 같은 거절이 돌아온다. 장부는 앞의 키를 그대로 쓴다.
    return cleared ? executeSellOrder(symbol, quantity, crypto.randomUUID()) : outcome;
}
