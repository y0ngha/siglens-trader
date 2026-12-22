import type { Db } from '../../lib/db/index.js';
import { getUnresolvedManualOrders, updateManualOrder } from '../../lib/db/manual-orders.js';
import { runWithBroker } from '../../lib/broker-context.js';
import { getOrder } from '../../lib/trading/orders.js';
import type { OrderDetail } from '../../lib/trading/types.js';

const MAX_REFRESH = 10;

/** 브로커가 돌려준 주문 상태 → 수동 주문 장부 상태. 일부 체결 뒤 취소는 `partial`로 끝난다(체결분이 있다). */
export function manualStatusFromDetail(detail: OrderDetail) {
    const filledQuantity = detail.filledQuantity;
    const status =
        detail.status === 'FILLED'
            ? // 체결 수량을 못 읽은 "체결"은 닫지 않는다 — 다음 조회가 다시 묻는다.
              filledQuantity > 0
                ? 'filled'
                : 'pending'
            : detail.status === 'REJECTED'
              ? 'rejected'
              : detail.status === 'CANCELED'
                ? filledQuantity > 0
                    ? 'partial'
                    : 'canceled'
                : detail.status === 'PARTIAL_FILLED'
                  ? 'partial'
                  : 'pending';
    const terminal = status === 'filled' || status === 'rejected' || detail.status === 'CANCELED';
    return {
        status,
        filledQuantity,
        filledPrice: detail.avgFilledPrice,
        resolvedAt: terminal ? new Date() : undefined,
    };
}

/**
 * 결말이 안 난 수동 주문을 브로커에 다시 묻는다 — 주문 목록 조회와 reconcile이 부른다.
 *
 * reconcile도 부르는 이유: 체결됐는데 장부가 `pending`으로 남으면 그 주식이 "수동으로 산 주식"에서 빠져
 * 봇 보유 대조가 불일치를 낸다. 한 건의 실패는 넘긴다 — 다음 호출이 다시 묻는다.
 */
export async function refreshManualOrders(db: Db): Promise<void> {
    const open = (await getUnresolvedManualOrders(db)).filter((o) => o.brokerOrderId);
    await Promise.all(
        open.slice(0, MAX_REFRESH).map(async (order) => {
            try {
                const detail = await runWithBroker(order.broker, () =>
                    getOrder(order.brokerOrderId!),
                );
                await updateManualOrder(db, order.id, manualStatusFromDetail(detail));
            } catch (err) {
                console.warn('[manual-orders] refresh failed', {
                    id: order.id,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }),
    );
}
