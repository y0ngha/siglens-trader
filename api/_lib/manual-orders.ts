import crypto from 'node:crypto';
import type { Db } from '../../lib/db/index.js';
import {
    getUnresolvedManualOrders,
    hasReplacement,
    insertManualOrder,
    isLiveManualOrder,
    replacementPrefix,
    updateManualOrder,
    type ManualOrder,
} from '../../lib/db/manual-orders.js';
import { runWithBroker } from '../../lib/broker-context.js';
import { sleep } from '../../lib/sleep.js';
import { cancelOrder } from '../../lib/trading/account.js';
import { getOrder } from '../../lib/trading/orders.js';
import type { OrderDetail } from '../../lib/trading/types.js';

/** 한 번에 계좌마다 다시 물을 주문 수. */
const MAX_REFRESH = 20;
/** 주문은 모두 당일 유효다. 이만큼 지났는데도 브로커가 끝났다고 말하지 않으면 끝난 것으로 닫는다. */
const DAY_ORDER_MS = 24 * 60 * 60 * 1000;
/** 한 계좌의 주문을 다시 묻는 데 쓰는 시간. 넘으면 남은 것은 다음 호출이 묻는다 — 멈춘 브로커 하나가 목록을 붙잡으면 안 된다. */
const REFRESH_BUDGET_MS = 8000;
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
            : // 정정이 거절되면 정정 주문 쪽이 이 상태로 끝나고 원주문은 그대로 살아 있다(토스).
              ['REJECTED', 'REPLACE_REJECTED', 'CANCEL_REJECTED'].includes(detail.status)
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

/**
 * 주문 하나를 브로커에 다시 묻고 장부를 맞춘다. 그 주문의 계좌 컨텍스트 안에서 부른다. 조회 실패는 throw.
 *
 * 정정됐는데 그것을 잇는 주문이 장부에 없으면(정정 응답을 못 받았거나 증권사 앱에서 정정했다) "확인 필요"로 한 줄을 적는다.
 * 새 주문은 증권사에 살아 있을 수 있다 — 조용히 닫으면 운영자가 모르는 채로 체결된다.
 */
export async function syncManualOrder(
    db: Db,
    order: ManualOrder,
    options: {
        /** 방금 바꾸려던 가격. 없으면 원주문의 가격으로 적는다. */
        amendedTo?: number;
        /** 취소로 끝났을 때 남길 사유. */
        cancelReason?: string;
    } = {},
): Promise<ManualOrder> {
    const update = manualStatusFromDetail(await getOrder(order.brokerOrderId!));
    const latest =
        (await updateManualOrder(db, order.id, {
            ...update,
            ...(options.cancelReason &&
            (update.status === 'canceled' || update.status === 'partial')
                ? { rejectReason: options.cancelReason }
                : {}),
        })) ?? order;
    if (latest.status === 'replaced' && !(await hasReplacement(db, order.id))) {
        const rest = order.quantity - latest.filledQuantity;
        if (rest > 0) {
            await insertManualOrder(db, {
                symbol: order.symbol,
                side: order.side as 'buy' | 'sell',
                quantity: rest,
                clientOrderId: replacementKey(order.id),
                limitPrice: options.amendedTo ?? (Number(order.limitPrice) || undefined),
                status: 'error',
                rejectReason: 'replacement-unknown',
            });
        }
    }
    return latest;
}

/** 정정으로 생긴 주문의 `client_order_id`. 거절된 뒤 다시 정정할 수 있어 끝에 임의의 글자를 붙인다. */
export const replacementKey = (originalId: number) =>
    `${replacementPrefix(originalId)}${crypto.randomUUID()}`;

/** 취소가 확정될 때까지 잠깐 기다려 보는 횟수와 간격. */
const SETTLE_ATTEMPTS = 3;
const SETTLE_INTERVAL_MS = 700;

/**
 * 취소를 내고 확정까지 잠깐 기다린다. 확정 전이면 살아 있는 주문을 그대로 돌려준다(다음 조회가 맞춘다).
 * 그 주문의 계좌 컨텍스트 안에서 부른다. 브로커가 취소를 받지 않으면 throw.
 */
export async function cancelManualOrder(
    db: Db,
    order: ManualOrder,
    cancelReason?: string,
): Promise<ManualOrder> {
    await cancelOrder(order.brokerOrderId!);
    let latest = order;
    for (let i = 0; i < SETTLE_ATTEMPTS && isLiveManualOrder(latest); i++) {
        if (i > 0) await sleep(SETTLE_INTERVAL_MS);
        latest = await syncManualOrder(db, order, { cancelReason }).catch(() => latest);
    }
    return latest;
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
    const deadline = Date.now() + REFRESH_BUDGET_MS;
    await Promise.all(
        [...byBroker.values()].map(async (orders) => {
            for (const order of orders.slice(0, MAX_REFRESH)) {
                if (Date.now() > deadline) return;
                await refreshOne(db, order).catch((err) =>
                    console.warn('[manual-orders] 기록 실패', { id: order.id, error: String(err) }),
                );
            }
        }),
    );
}
