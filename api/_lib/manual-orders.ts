import type { Db } from '../../lib/db/index.js';
import {
    getUnresolvedManualOrders,
    updateManualOrder,
    type ManualOrder,
} from '../../lib/db/manual-orders.js';
import { runWithBroker } from '../../lib/broker-context.js';
import { getOrder } from '../../lib/trading/orders.js';
import type { OrderDetail } from '../../lib/trading/types.js';

/** 한 번에 계좌마다 다시 물을 주문 수. */
const MAX_REFRESH = 20;
/** 주문은 모두 당일 유효다. 이만큼 지났는데도 브로커가 끝났다고 말하지 않으면 끝난 것으로 닫는다. */
const DAY_ORDER_MS = 24 * 60 * 60 * 1000;
/** 접수 기록만 있고 주문 번호가 없는 채 이만큼 지났으면 결과를 적기 전에 서버가 멈춘 것이다. */
const LOST_SUBMIT_MS = 5 * 60 * 1000;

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
              : detail.status === 'REPLACED'
                ? 'replaced'
                : detail.status === 'CANCELED'
                  ? filledQuantity > 0
                      ? 'partial'
                      : 'canceled'
                  : detail.status === 'PARTIAL_FILLED'
                    ? 'partial'
                    : 'pending';
    const terminal =
        status === 'filled' ||
        status === 'rejected' ||
        status === 'replaced' ||
        detail.status === 'CANCELED';
    return {
        status,
        filledQuantity,
        filledPrice: detail.avgFilledPrice,
        resolvedAt: terminal ? new Date() : undefined,
    };
}

/** 주문 하나를 브로커에 다시 묻고 장부를 맞춘다. 그 주문의 계좌 컨텍스트 안에서 부른다. 조회 실패는 throw. */
export async function syncManualOrder(db: Db, order: ManualOrder): Promise<ManualOrder> {
    const detail = await getOrder(order.brokerOrderId!);
    return (await updateManualOrder(db, order.id, manualStatusFromDetail(detail))) ?? order;
}

async function refreshOne(db: Db, order: ManualOrder): Promise<void> {
    const age = Date.now() - order.createdAt.getTime();
    if (!order.brokerOrderId) {
        // 주문을 내다가 서버가 멈췄다. 나갔는지 알 수 없으니 "미체결"로 두지 않고 확인을 안내한다.
        if (order.status === 'submitted' && age > LOST_SUBMIT_MS) {
            await updateManualOrder(db, order.id, { status: 'error', rejectReason: 'no-order-id' });
        }
        return;
    }
    const overdue = age > DAY_ORDER_MS;
    let latest: ManualOrder;
    try {
        latest = await runWithBroker(order.broker, () => syncManualOrder(db, order));
    } catch (err) {
        console.warn('[manual-orders] refresh failed', {
            id: order.id,
            error: err instanceof Error ? err.message : String(err),
        });
        // 하루가 지나도록 묻지 못했으면 결말을 모른다. "미체결"로 남겨 두지 않는다(조회가 되살아나면 다시 맞춰진다).
        if (overdue && order.status !== 'error') {
            await updateManualOrder(db, order.id, {
                status: 'error',
                rejectReason: 'lookup-failed',
            });
        }
        return;
    }
    if (overdue && !latest.resolvedAt) {
        await updateManualOrder(db, order.id, {
            status: latest.filledQuantity > 0 ? 'partial' : 'expired',
            resolvedAt: new Date(),
        });
    }
}

/**
 * 결말이 안 난 수동 주문을 브로커에 다시 묻는다 — 주문 목록 조회와 reconcile이 부른다.
 *
 * reconcile도 부르는 이유: 체결됐는데 장부가 `pending`으로 남으면 그 주식이 "수동으로 산 주식"에서 빠져
 * 봇 보유 대조가 불일치를 낸다. 한 건의 실패는 넘긴다 — 다음 호출이 다시 묻는다.
 *
 * 한 계좌의 주문은 차례로 묻는다. 지정가 여러 건을 한꺼번에 물으면 초당 호출 한도에 걸린다(메리츠는 주문 하나에
 * 당일 목록 전체를 읽는다).
 */
export async function refreshManualOrders(db: Db): Promise<void> {
    const byBroker = new Map<string, ManualOrder[]>();
    for (const order of await getUnresolvedManualOrders(db)) {
        byBroker.set(order.broker, [...(byBroker.get(order.broker) ?? []), order]);
    }
    await Promise.all(
        [...byBroker.values()].map(async (orders) => {
            for (const order of orders.slice(0, MAX_REFRESH)) {
                await refreshOne(db, order).catch((err) =>
                    console.warn('[manual-orders] 기록 실패', { id: order.id, error: String(err) }),
                );
            }
        }),
    );
}
