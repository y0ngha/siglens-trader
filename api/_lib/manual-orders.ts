import type { Db } from '../../lib/db/index.js';
import { cancelPriceExits, hasPriceExits } from '../../lib/db/conditional-orders.js';
import {
    getLiveManualOrders,
    getUnresolvedManualOrders,
    isLiveManualOrder,
    updateManualOrder,
    type ManualOrder,
} from '../../lib/db/manual-orders.js';
import {
    getBotClaimedBuyOrderIds,
    getBotClaimedBuyQuantities,
    getConfigValue,
    getOpenPositionBySymbol,
    getPendingSubmittedOrders,
} from '../../lib/db/queries.js';
import { runWithBroker } from '../../lib/broker-context.js';
import { sleep } from '../../lib/sleep.js';
import { cancelOrder, getHoldings, getSellableQuantity } from '../../lib/trading/account.js';
import { getOrder } from '../../lib/trading/orders.js';
import type { OrderDetail } from '../../lib/trading/types.js';
import { isAwaitingSplit } from './stock-splits.js';

/** 주문은 모두 당일 유효다. 이만큼 지났는데도 브로커가 끝났다고 말하지 않으면 끝난 것으로 닫는다. */
const DAY_ORDER_MS = 24 * 60 * 60 * 1000;
/** 접수 기록만 있고 주문 번호가 없는 채 이만큼 지났으면 결과를 적기 전에 서버가 멈춘 것이다. */
const LOST_SUBMIT_MS = 5 * 60 * 1000;

/** `needs_review`로 끝난 봇 주문을 아직 장부에 오르지 않은 것으로 보는 기간 — 보유 동기화(`positions/sync.ts`)와 같은 7일. */
const BOT_CLAIM_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const claimsSince = () => new Date(Date.now() - BOT_CLAIM_LOOKBACK_MS);
/** `dry_run`의 포지션은 모의라 계좌에 없다. */
const isDryRun = async (db: Db) =>
    ((await getConfigValue<string>(db, 'trading_mode')) ?? 'dry_run') === 'dry_run';
const botPosition = async (db: Db, symbol: string) =>
    (await getOpenPositionBySymbol(db, symbol))?.quantity ?? 0;

/** 이 계좌에서 봇의 것인 이 종목의 주식: 열린 포지션 + 아직 포지션이 되지 않은 봇 매수(미체결, 확인 필요). */
export async function botShares(db: Db, symbol: string): Promise<number> {
    if (await isDryRun(db)) return 0;
    const claimed = await getBotClaimedBuyQuantities(db, claimsSince());
    return (await botPosition(db, symbol)) + (claimed.get(symbol) ?? 0);
}

/**
 * 봇의 매도가 나갔는데 아직 장부에 오르지 않았는가. 그동안 증권사는 그 주식을 이미 뺐고 장부의 봇 포지션은 그대로라, 봇 몫을
 * 빼면 두 번 빼는 셈이다(내 주식이 없는 것처럼 보인다).
 */
export const isBotSelling = async (db: Db, symbol: string) =>
    (await getPendingSubmittedOrders(db)).some((o) => o.symbol === symbol && o.side === 'sell');

/**
 * 그 가운데 지금 계좌에 실제로 들어와 있는 것: 아직 포지션이 되지 않은 매수는 체결된 만큼만 센다. 미체결까지 빼면 내 주식이
 * 남았는데 없다고 보고, 하나도 빼지 않으면 봇의 주식을 내 것으로 본다. 체결 수량을 알 수 없으면 던진다.
 */
async function botSharesInAccount(db: Db, symbol: string): Promise<number> {
    if (await isDryRun(db)) return 0;
    if (await isBotSelling(db, symbol)) throw new Error('봇의 매도가 끝나지 않았습니다');
    const ids = await getBotClaimedBuyOrderIds(db, symbol, claimsSince());
    const filled = await Promise.all(
        ids.map(async (id) => {
            if (!id) throw new Error('주문 번호를 모르는 봇 매수가 있습니다');
            const { status, filledQuantity } = await getOrder(id);
            if (status === 'FILLED' && !(filledQuantity > 0)) {
                throw new Error('봇 매수의 체결 수량을 읽지 못했습니다');
            }
            return filledQuantity;
        }),
    );
    return filled.reduce((sum, n) => sum + n, await botPosition(db, symbol));
}

/**
 * 이 종목의 내 주식이 남지 않았으면 걸어 둔 손절, 익절을 취소한다: 남겨 두면 나중에 다시 산 주식을 앞 매매의 손절이 곧바로
 * 판다. 수동 매도가 체결됐을 때와, 다시 사기 직전에(증권사 앱에서 팔았으면 그때 남아 있다) 부른다. `placedBefore`를 주면 그
 * 전에 건 것만 본다: 방금 산 주식이 보유에 아직 안 보이는 사이 방금 건 손절을 지우면 안 된다.
 *
 * 남은 수량을 확실히 알 때만 한다. 못 읽었으면 그대로 둔다(걸어 둔 보호를 짐작으로 지우지 않는다). 그 계좌의 컨텍스트
 * 안에서 부른다.
 */
export async function cancelExitsIfSoldOut(
    db: Db,
    broker: string,
    symbol: string,
    placedBefore?: Date,
): Promise<void> {
    try {
        // 걸어 둔 것이 없으면 증권사에 묻지 않는다.
        if (!(await hasPriceExits(db, broker, symbol, placedBefore))) return;
        // 증권사가 아직 분할을 반영하지 않았으면 남은 수량을 장부와 견줄 수 없다.
        if (await isAwaitingSplit(db, symbol, (await botShares(db, symbol)) > 0)) return;
        // 읽지 못한 수량이 0으로 올 수 있다. 보유 목록과 매도 가능 수량이 둘 다 없다고 할 때만 없는 것이다.
        const [holdings, sellable] = await Promise.all([
            getHoldings(),
            getSellableQuantity(symbol),
        ]);
        if (sellable == null) throw new Error('매도 가능 수량을 읽지 못했습니다');
        const row = holdings.find(
            (h) => h.symbol.toUpperCase() === symbol && h.marketCountry === 'US',
        );
        const held = Math.max(row?.quantity ?? 0, sellable);
        // 앱은 정수 주만 판다. 1주가 안 되게 남은 것은 팔 수 없다.
        if (held - (await botSharesInAccount(db, symbol)) >= 1) return;
        await cancelPriceExits(db, broker, symbol, '주식을 모두 팔아 취소했습니다.', placedBefore);
    } catch (err) {
        console.warn('[manual-orders] 남은 예약을 정리하지 못함', {
            broker,
            symbol,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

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
    const latest = (await updateManualOrder(db, order.id, update)) ?? order;
    if (order.side === 'sell' && order.status !== 'filled' && latest.status === 'filled') {
        await cancelExitsIfSoldOut(db, order.broker, order.symbol);
    }
    return latest;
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

/**
 * 이 계좌, 이 종목에 걸어 둔 한쪽 방향의 수동 주문을 모두 취소한다. 하나라도 치웠으면 true. 이미 `inOrderQueue` 안에서 부른다:
 * 정정 중이면 끝난 뒤에 새 주문을 취소하고, 다시 파는 사이 새 주문이 끼지 않는다.
 */
export async function cancelResting(
    db: Db,
    symbol: string,
    side: 'buy' | 'sell',
    reason: string,
): Promise<boolean> {
    let cleared = false;
    try {
        for (const order of await getLiveManualOrders(db, symbol)) {
            if (order.side !== side) continue;
            const latest = await cancelManualOrder(db, order, reason)
                // 취소를 받지 않았으면 그사이 체결됐거나 끝난 것일 수 있다. 지금 상태로 판단한다.
                .catch(() => syncManualOrder(db, order))
                .catch(() => order);
            cleared ||= !isLiveManualOrder(latest);
        }
    } catch (err) {
        console.error('[manual-orders] 걸린 주문 취소 실패', { symbol, side, error: String(err) });
    }
    return cleared;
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
 * 체결됐는데 장부가 `pending`으로 남으면 그 주식이 "수동으로 산 주식"에서 빠져, 결과를 모르는 봇 주문의 것으로 알리거나 앱 밖
 * 매도의 몫을 잘못 센다. 한 건의 실패는 넘긴다 — 다음 호출이 다시 묻는다.
 *
 * 한 계좌의 주문은 차례로 묻는다. 지정가 여러 건을 한꺼번에 물으면 초당 호출 한도에 걸린다(메리츠는 주문 하나에
 * 당일 목록 전체를 읽는다). `budgetMs`와 `max`는 한 계좌에 쓰는 시간과 건수다. 없으면 다 묻는다.
 */
export async function refreshManualOrders(
    db: Db,
    { budgetMs = Infinity, max = Infinity } = {},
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
