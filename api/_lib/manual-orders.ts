import type { Db } from '../../lib/db/index.js';
import {
    getUnresolvedManualOrders,
    isLiveManualOrder,
    updateManualOrder,
    type ManualOrder,
} from '../../lib/db/manual-orders.js';
import { runWithBroker } from '../../lib/broker-context.js';
import { sleep } from '../../lib/sleep.js';
import { cancelOrder } from '../../lib/trading/account.js';
import { getOrder } from '../../lib/trading/orders.js';
import type { OrderDetail } from '../../lib/trading/types.js';

/** 다시 묻는 데 한 계좌에 쓰는 시간. 보유 동기화가 잡는 크론 락(120초)보다 짧아야 한다. */
const REFRESH_BUDGET_MS = 60_000;
/** 주문은 모두 당일 유효다. 이만큼 지났는데도 브로커가 끝났다고 말하지 않으면 끝난 것으로 닫는다. */
const DAY_ORDER_MS = 24 * 60 * 60 * 1000;
/** 접수 기록만 있고 주문 번호가 없는 채 이만큼 지났으면 결과를 적기 전에 서버가 멈춘 것이다. */
const LOST_SUBMIT_MS = 5 * 60 * 1000;

const queues = new Map<string, Promise<unknown>>();
/**
 * 같은 계좌·종목의 주문을 한 줄로 세우고 그 계좌의 컨텍스트에서 돌린다 — 매도 가능 수량 확인과 주문 사이에 다른 매도가
 * 끼면(두 탭, 두 기기) 둘 다 같은 수량을 보고 나가 봇의 주식까지 판다. 정정과 취소, 봇이 걸린 매수를 치우는 일도 같은
 * 줄에 선다.
 * shortcut: 프로세스 안에서만 줄 세운다, 서버가 여러 대가 되면 Redis 락으로 올린다.
 */
export function inOrderQueue<T>(broker: string, symbol: string, fn: () => Promise<T>): Promise<T> {
    const key = `${broker}:${symbol}`;
    const turnOf = () => runWithBroker(broker, fn);
    const run = (queues.get(key) ?? Promise.resolve()).then(turnOf, turnOf);
    const tail = run.catch(() => undefined);
    queues.set(key, tail);
    void tail.then(() => {
        if (queues.get(key) === tail) queues.delete(key);
    });
    return run;
}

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
 * `cancelReason`은 취소로 끝났을 때 남길 사유다.
 */
export async function syncManualOrder(
    db: Db,
    order: ManualOrder,
    cancelReason?: string,
): Promise<ManualOrder> {
    const detail = await getOrder(order.brokerOrderId!);
    if (detail.status === 'FILLED' && !(detail.filledQuantity > 0)) {
        // 몇 주가 체결됐는지 모르는 "체결"은 못 읽은 것과 같다. 0주로 적으면 그 주식이 봇의 것으로 보인다.
        throw new Error('체결 수량을 읽지 못했습니다');
    }
    const update = {
        ...manualStatusFromDetail(detail),
        // 상태를 읽었으니 앞선 조회가 남긴 "조회 실패"는 지운다.
        rejectReason: (detail.status === 'CANCELED' && cancelReason) || null,
    };
    return (await updateManualOrder(db, order.id, update)) ?? order;
}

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
        latest = await syncManualOrder(db, order, cancelReason).catch(() => latest);
    }
    return latest;
}

/** 지금 상태를 알게 됐으면 true. */
async function refreshOne(db: Db, order: ManualOrder): Promise<boolean> {
    const age = Date.now() - order.createdAt.getTime();
    if (!order.brokerOrderId) {
        // 주문을 내다가 서버가 멈췄다. 나갔는지 알 수 없으니 "미체결"로 두지 않고 확인을 안내한다.
        if (order.status === 'submitted' && age > LOST_SUBMIT_MS) {
            await updateManualOrder(db, order.id, { status: 'error', rejectReason: 'no-order-id' });
        }
        return false;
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
        return false;
    }
    if (overdue && !latest.resolvedAt) {
        await updateManualOrder(db, order.id, {
            status: latest.filledQuantity > 0 ? 'partial' : 'expired',
            resolvedAt: new Date(),
        });
    }
    return true;
}

let turn = 0;
/**
 * 결말이 안 난 수동 주문을 브로커에 다시 묻는다 — 주문 목록 조회, 보유 동기화, reconcile이 부른다. **지금 상태를 알지 못한
 * 종목**을 돌려준다(조회 실패, 주문 번호 없음, 시간이 넘어 못 물음): 그 종목의 수동 몫은 옛 값일 수 있다.
 *
 * 체결됐는데 장부가 `pending`으로 남으면 그 주식이 "수동으로 산 주식"에서 빠져 봇 보유 대조가 불일치를 내고, 동기화가 봇
 * 포지션으로 흡수한다. 한 건의 실패는 넘긴다 — 다음 호출이 다시 묻는다.
 *
 * 한 계좌의 주문은 차례로 묻는다. 지정가 여러 건을 한꺼번에 물으면 초당 호출 한도에 걸린다(메리츠는 주문 하나에
 * 당일 목록 전체를 읽는다).
 */
export async function refreshManualOrders(
    db: Db,
    { budgetMs = REFRESH_BUDGET_MS, max = Infinity } = {},
): Promise<Set<string>> {
    const byBroker = new Map<string, ManualOrder[]>();
    for (const order of await getUnresolvedManualOrders(db)) {
        byBroker.set(order.broker, [...(byBroker.get(order.broker) ?? []), order]);
    }
    const deadline = Date.now() + budgetMs;
    const unknown = new Set<string>();
    turn++;
    await Promise.all(
        [...byBroker.values()].map(async (orders) => {
            // 부를 때마다 한 칸씩 밀어 시작한다. 늘 시간이 넘는 주문 하나가 뒤의 주문을 계속 가리면 안 된다.
            const first = turn % orders.length;
            const asked = [...orders.slice(first), ...orders.slice(0, first)];
            for (const [i, order] of asked.entries()) {
                const known =
                    i < max &&
                    Date.now() <= deadline &&
                    (await refreshOne(db, order).catch((err) => {
                        console.warn('[manual-orders] 기록 실패', {
                            id: order.id,
                            error: String(err),
                        });
                        return false;
                    }));
                if (!known) unknown.add(order.symbol);
            }
        }),
    );
    return unknown;
}
