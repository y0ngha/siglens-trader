import type { Db } from '../../lib/db/index.js';
import {
    cancelPriceExits,
    endConditionalOrder,
    getConditionalOrder,
    hasPriceExits,
    reopenConditionalOrder,
    type ConditionalOrder,
} from '../../lib/db/conditional-orders.js';
import {
    getLiveManualOrders,
    getManualBrokerOrderIds,
    getManualOrder,
    getOpenReservationOrder,
    getPartnerOrders,
    getUnresolvedManualOrders,
    isLiveManualOrder,
    NOT_ACCEPTED,
    noteCancel,
    originalIdOf,
    REPLACEMENT_UNKNOWN,
    updateManualOrder,
    type ManualOrder,
} from '../../lib/db/manual-orders.js';
import {
    getBotClaimedBuyOrderIds,
    getBotClaimedBuyQuantities,
    getConfigValue,
    getOpenPositionBySymbol,
    getPendingSubmittedOrders,
    getTrackedTossOrderIds,
    hasUnbookedBotSell,
} from '../../lib/db/queries.js';
import { runWithBroker } from '../../lib/broker-context.js';
import { kstDate, tradingDayEnd } from '../../lib/market-session.js';
import { sleep } from '../../lib/sleep.js';
import { dateOrNull, limitPriceText } from '../../lib/trading/_util.js';
import { cancelOrder, getHoldings, getSellableQuantity } from '../../lib/trading/account.js';
import { getOrder, listBrokerOrders, listOpenOrders } from '../../lib/trading/orders.js';
import {
    OrderNotFoundError,
    UnknownOutcomeError,
    type BrokerOrderSummary,
    type OpenOrder,
    type OrderDetail,
} from '../../lib/trading/types.js';
import { nextSession } from './session.js';
import { isAwaitingSplit } from './stock-splits.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** 접수된 주문이면 이때까지는 증권사의 목록에 오른다. 그래도 없으면 접수되지 않은 것이다. */
const LOST_SUBMIT_MS = 5 * 60 * 1000;
/** 증권사가 적은 주문 시각이 우리 기록과 이만큼 안이면 같은 주문일 수 있다. reconcile이 봇 주문을 찾을 때와 같다. */
const LOST_BEFORE_MS = 2 * 60 * 1000;
const LOST_AFTER_MS = 10 * 60 * 1000;
/**
 * 하루가 끝났는데 증권사가 끝났다고 말하지 않는 주문을 이만큼 더 두고 본다. 마지막 순간의 체결이 늦게 보일 수 있다. 곧바로 끝난 것으로 닫으면
 * 그 체결을 잃고, 이어서 열리는 데이장에 같은 예약을 한 번 더 낸다.
 */
const LATE_FILL_MS = 5 * 60 * 1000;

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

/** 결말을 모르는 봇의 주문이 있어 내 주식을 셀 수 없다. 조회가 실패한 것과 달리 다시 물어도 같다. */
class UncountableError extends Error {}
/**
 * 그 가운데 지금 계좌에 실제로 들어와 있는 것: 아직 포지션이 되지 않은 매수는 체결된 만큼만 센다. 미체결까지 빼면 내 주식이
 * 남았는데 없다고 보고, 하나도 빼지 않으면 봇의 주식을 내 것으로 본다. 체결 수량을 알 수 없으면 던진다.
 */
async function botSharesInAccount(db: Db, symbol: string): Promise<number> {
    if (await isDryRun(db)) return 0;
    // 팔렸는데 장부에 오르지 않은 것이 있으면 봇의 포지션은 이미 없는 주식이다. 그대로 빼면 내 것이 모자라 보인다.
    if (await hasUnbookedBotSell(db, symbol, claimsSince())) {
        throw new UncountableError('봇의 매도가 장부에 오르지 않았습니다');
    }
    const ids = await getBotClaimedBuyOrderIds(db, symbol, claimsSince());
    const filled = await Promise.all(
        ids.map(async (id) => {
            if (!id) throw new UncountableError('주문 번호를 모르는 봇 매수가 있습니다');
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
 * 계좌에 있는 이 종목의 주식(`total`)과 그 가운데 내 것(`mine`). 주문에 묶인 것까지 센다. `sellable`은 묶이지 않은 것이다(봇의 것
 * 포함). 앱은 정수 주만 판다. 확실히 셀 수 없으면 던진다. 그 계좌의 컨텍스트 안에서 부른다.
 */
export async function sharesHeld(
    db: Db,
    symbol: string,
): Promise<{ total: number; mine: number; sellable: number }> {
    // 읽지 못한 수량이 0으로 올 수 있다. 보유 목록과 매도 가능 수량 가운데 큰 쪽을 믿는다.
    const [holdings, sellable] = await Promise.all([getHoldings(), getSellableQuantity(symbol)]);
    if (sellable == null) throw new Error('매도 가능 수량을 읽지 못했습니다');
    const row = holdings.find((h) => h.symbol.toUpperCase() === symbol && h.marketCountry === 'US');
    const total = Math.max(row?.quantity ?? 0, sellable);
    const mine = Math.floor(total - (await botSharesInAccount(db, symbol)) + 1e-9);
    return { total, mine: Math.max(0, mine), sellable };
}

/** 잔고가 잠깐 비어 오는 일이 있다. 다시 물어보기까지의 시간. */
const SOLD_OUT_CONFIRM_MS = 1000;
/** 증권사 앱에서 판 것은 reconcile이 10분마다 맞춘다. 그것이 며칠 밀렸어도 찾을 만큼 뒤까지 본다. */
const SALE_LOOKBACK_MS = 7 * DAY_MS;

/** 이 계좌에서 이 종목을 마지막으로 판 때. 증권사의 목록에는 앱에서 판 것도, 증권사 앱에서 판 것도 있다. 없으면 null. */
async function lastSoldAt(symbol: string): Promise<Date | null> {
    const from = kstDate(new Date(Date.now() - SALE_LOOKBACK_MS));
    const sold = (await listBrokerOrders(symbol, from, kstDate(new Date())))
        .filter((o) => o.side === 'SELL' && o.filledQuantity > 0)
        .map((o) => (o.filledAt ?? o.orderedAt).getTime());
    return sold.length > 0 ? new Date(Math.max(...sold)) : null;
}

/**
 * 이 종목의 내 주식이 남지 않았으면 걸어 둔 손절, 익절을 취소한다: 남겨 두면 나중에 다시 산 주식을 앞 매매의 손절이 곧바로
 * 판다. 수동 매도가 체결됐을 때와, 다시 사기 직전에(증권사 앱에서 팔았으면 그때 남아 있다) 부른다.
 *
 * 사기 직전에는 `placedBefore`를 준다. 그 전에 건 것만 보고(방금 산 주식이 보유에 아직 안 보이는 사이 방금 건 손절을 지우면 안 된다),
 * 그것을 건 뒤에 판 기록이 있어야 옛것이다: 아직 없는 주식에 미리 건 손절은 두어야 한다.
 *
 * 두 번 물어 두 번 다 없다고 할 때만 한다. 못 읽었으면 그대로 두고(걸어 둔 보호를 짐작으로 지우지 않는다) false를 준다. 그 계좌의
 * 컨텍스트 안에서 부른다.
 */
export async function cancelExitsIfSoldOut(
    db: Db,
    broker: string,
    symbol: string,
    placedBefore?: Date,
): Promise<boolean> {
    try {
        // 걸어 둔 것이 없으면 증권사에 묻지 않는다.
        if (!(await hasPriceExits(db, broker, symbol, placedBefore))) return true;
        // 증권사가 아직 분할을 반영하지 않았으면 남은 수량을 장부와 견줄 수 없다.
        if (await isAwaitingSplit(db, symbol, (await botShares(db, symbol)) > 0)) return true;
        if ((await sharesHeld(db, symbol)).mine > 0) return true;
        const soldAt = placedBefore && (await lastSoldAt(symbol));
        if (soldAt === null) return true;
        await sleep(SOLD_OUT_CONFIRM_MS);
        if ((await sharesHeld(db, symbol)).mine > 0) return true;
        const before = soldAt && placedBefore && (soldAt < placedBefore ? soldAt : placedBefore);
        await cancelPriceExits(db, broker, symbol, '주식을 모두 팔아 취소했습니다.', before);
        return true;
    } catch (err) {
        console.warn('[manual-orders] 남은 예약을 정리하지 못함', {
            broker,
            symbol,
            error: err instanceof Error ? err.message : String(err),
        });
        return err instanceof UncountableError;
    }
}

const queues = new Map<string, Promise<unknown>>();
/** 이름이 같은 일을 한 줄로 세운다. 앞의 것이 실패해도 다음 것은 돈다. */
function inLine<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    queues.set(key, tail);
    void tail.then(() => {
        if (queues.get(key) === tail) queues.delete(key);
    });
    return run;
}

/**
 * 같은 요청 번호로 온 것을 한 줄로 세운다. 답을 잃은 화면이 다시 눌렀을 때 앞의 요청이 아직 돌고 있을 수 있다. 장부에 적기 전이면 없는
 * 것으로 읽어, 앞의 것은 예약으로 뒤의 것은 주문으로 두 번 나간다.
 */
export const inRequestQueue = <T>(requestId: unknown, fn: () => Promise<T>): Promise<T> =>
    typeof requestId === 'string' ? inLine(`request:${requestId}`, fn) : fn();

/**
 * 같은 계좌·종목의 주문을 한 줄로 세우고 그 계좌의 컨텍스트에서 돌린다 — 매도 가능 수량 확인과 주문 사이에 다른 매도가
 * 끼면(두 탭, 두 기기) 둘 다 같은 수량을 보고 나가 봇의 주식까지 판다. 정정과 취소, 봇이 걸린 매수를 치우는 일도 같은
 * 줄에 선다.
 * shortcut: 프로세스 안에서만 줄 세운다, 서버가 여러 대가 되면 Redis 락으로 올린다.
 */
export const inOrderQueue = <T>(broker: string, symbol: string, fn: () => Promise<T>): Promise<T> =>
    inLine(`${broker}:${symbol}`, () => runWithBroker(broker, fn));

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
        quantity: detail.quantity,
        filledQuantity,
        filledPrice: detail.avgFilledPrice,
        replacedBy: detail.replacedBy,
        wasCanceled: detail.wasCanceled,
        // 취소는 그 시각이 뜻을 가른다. 장중이면 사람이 거둔 것이고, 장이 끝난 뒤면 당일 주문이 사라진 것이다.
        resolvedAt: terminal
            ? (detail.status === 'CANCELED' && dateOrNull(detail.canceledAt)) || new Date()
            : undefined,
    };
}

/**
 * 취소하려던 주문이 취소되지 않고 끝났는가: 늦어서 다 체결됐거나, 그사이 증권사 앱에서 정정됐다(또는 앞서 낸 정정이 이제 확정됐다).
 * 정정됐으면 **이은 주문이 살아 있다.** 취소된 것으로 읽고 새 주문을 내면 둘 다 체결될 수 있다.
 */
export const slippedAway = ({ status }: Pick<ManualOrder, 'status'>): boolean =>
    status === 'filled' || status === 'replaced';

/** 이미 끝난 주문을 취소하거나 정정하려 했을 때: 무엇으로 끝났는지(장부의 상태). */
export const endedText = (status: string): string =>
    status === 'filled'
        ? '이미 체결된 주문입니다.'
        : status === 'canceled' || status === 'partial'
          ? '이미 취소된 주문입니다.'
          : status === 'replaced'
            ? '이미 정정된 주문입니다.'
            : '이미 끝난 주문입니다.';

/** 주문 하나를 브로커에 다시 묻고 장부를 맞춘다. 그 주문의 계좌 컨텍스트 안에서 부른다. 조회 실패는 throw. */
export async function syncManualOrder(db: Db, order: ManualOrder): Promise<ManualOrder> {
    const detail = await getOrder(order.brokerOrderId!);
    if (detail.status === 'FILLED' && !(detail.filledQuantity > 0)) {
        // 몇 주가 체결됐는지 모르는 "체결"은 못 읽은 것과 같다. 0주로 적으면 그 주식이 봇의 것으로 보인다.
        throw new Error('체결 수량을 읽지 못했습니다');
    }
    const update = {
        ...manualStatusFromDetail(detail),
        // 상태를 읽었으니 앞선 조회가 남긴 "조회 실패"는 지운다. 앱이 취소하려고 적어 둔 까닭은 남는다(`updateManualOrder`).
        rejectReason: (detail.status === 'REJECTED' && detail.rejectReason) || null,
    };
    const latest = (await updateManualOrder(db, order.id, update)) ?? order;
    if (order.side === 'sell' && order.status !== 'filled' && latest.status === 'filled') {
        await cancelExitsIfSoldOut(db, order.broker, order.symbol);
    }
    return latest;
}

/** 취소가 확정되고 묶인 주식이 풀릴 때까지 잠깐 기다려 보는 횟수와 간격. */
export const SETTLE_ATTEMPTS = 3;
export const SETTLE_INTERVAL_MS = 700;
/**
 * 취소한 뒤 이어서 새 주문을 내야 할 때는 더 기다린다(약 6초). 그만두면 앞 주문만 사라지고 끝난다. 증권사가 취소를 확정하는 데 얼마나
 * 걸리는지는 명세에 없다.
 */
export const REPLACE_ATTEMPTS = 10;
/**
 * `ask`가 true를 줄 때까지 몇 번 묻는다. **횟수와 함께 시간도 잰다**: 증권사가 느릴 때 횟수만 세면 그 종목의 줄을 수십 초씩 잡는다. 예약
 * 감시는 한 건씩 돌아서, 같은 줄에 선 손절과 그 뒤의 손절이 모두 그만큼 늦는다.
 */
export async function askUntil(attempts: number, ask: () => Promise<boolean>): Promise<void> {
    const end = Date.now() + attempts * SETTLE_INTERVAL_MS + SETTLE_WAIT_MS;
    for (let i = 0; i < attempts && (i === 0 || Date.now() < end); i++) {
        if (i > 0) await sleep(SETTLE_INTERVAL_MS);
        if (await ask()) return;
    }
}

/**
 * 취소를 내고 확정까지 잠깐 기다린다. 확정 전이면 살아 있는 주문을 그대로 돌려준다(다음 조회가 맞춘다).
 * 그 주문의 계좌 컨텍스트 안에서 부른다. 브로커가 취소를 받지 않으면 throw.
 * `cancelReason`은 앱이 무엇을 위해 취소하는지다. 사람이 시킨 취소면 없다.
 *
 * 취소의 답만 잃은 것은 거절이 아니다. 똑같이 확정을 기다려 보고, 그래도 살아 있을 때만 `UnknownOutcomeError`를 던진다: 거절로 읽으면
 * 이루어진 취소를 두고 "하지 못했다"고 답하고, 그 주문은 곧 목록에서 사라진다.
 */
export async function cancelManualOrder(
    db: Db,
    order: ManualOrder,
    cancelReason?: string,
    attempts = SETTLE_ATTEMPTS,
): Promise<ManualOrder> {
    const lost = await requestCancel(db, order, cancelReason).then(
        () => null,
        (err: unknown) => {
            if (err instanceof UnknownOutcomeError) return err;
            throw err;
        },
    );
    let latest = order;
    await askUntil(attempts, async () => {
        latest = await syncManualOrder(db, order).catch(() => latest);
        return !isLiveManualOrder(latest);
    });
    if (lost && isLiveManualOrder(latest)) throw lost;
    return latest;
}

/**
 * 취소를 낸다. 앱이 스스로 내는 취소면 까닭과 시각을 **먼저** 적는다: 취소됐는데 까닭이 없으면 사람이 거둔 것으로 읽고 예약을 끝낸다.
 * 증권사가 받지 않은 것이 확실하면 앞의 것으로 되돌린다: 남겨 두면 나중에 사람이 거둔 것을 앱이 거둔 것으로 읽고 다시 걸고, 다 지우면
 * 앞에서 낸 취소가 늦게 이루어졌을 때 사람이 거둔 것으로 읽는다.
 */
async function requestCancel(db: Db, order: ManualOrder, reason?: string): Promise<void> {
    const note = reason && { rejectReason: reason, cancelRequestedAt: new Date() };
    const before = note && (await noteCancel(db, order.id, note));
    try {
        await cancelOrder(order.brokerOrderId!);
    } catch (err) {
        if (before && !(err instanceof UnknownOutcomeError)) {
            await noteCancel(db, order.id, before);
        }
        throw err;
    }
}

interface Cleared {
    /** 하나라도 사라졌는가(취소됐거나 그사이 체결됐다). */
    cleared: boolean;
    /** 취소돼 풀린 수량. */
    freed: number;
    /** 아직 살아 있을 수 있는 것이 남았는가. */
    stuck: boolean;
}

/**
 * 이 계좌, 이 종목에 걸어 둔 한쪽 방향의 수동 주문을 모두 취소한다. 이미 `inOrderQueue` 안에서 부른다: 정정 중이면 끝난 뒤에 새
 * 주문을 취소하고, 다시 파는 사이 새 주문이 끼지 않는다. `reservedOnly`면 예약이 건 것만이다. 그것은 앱이 다시 건다.
 *
 * 시장가 매도는 두고 본다. 거래가 멈춰 기다리는 것뿐이라 거두고 다시 내도 빨라지지 않는다. 손절 둘이 매 분 서로의 것을 거두며 돈다.
 */
export const cancelResting = (
    db: Db,
    symbol: string,
    side: 'buy' | 'sell',
    reason: string,
    reservedOnly = false,
): Promise<Cleared> =>
    cancelAll(
        db,
        async () =>
            (await getLiveManualOrders(db, symbol)).filter(
                (o) =>
                    o.side === side &&
                    (side === 'buy' || o.limitPrice != null) &&
                    (!reservedOnly || o.conditionId != null),
            ),
        reason,
    );

/**
 * 이 계좌에서 예약이 걸어 둔 매수를 종목을 가리지 않고 모두 취소해 묶인 현금을 푼다. 지금 나가야 하는 매수가 현금이 모자라 거절됐을
 * 때다: 예약은 값에 닿은 것이 먼저다. 취소한 것은 앱이 남은 현금으로 다시 건다. 이미 값에 닿아 나간 시장가는 거두지 않는다.
 *
 * 다른 종목의 줄에는 서지 않는다. 두 종목이 서로의 줄을 기다리면 둘 다 멈춘다. 취소는 새 주문을 만들지 않아 줄 밖에서도 안전하다.
 */
export const freeReservedCash = (db: Db): Promise<Cleared> =>
    cancelAll(
        db,
        async () =>
            (await getLiveManualOrders(db)).filter(
                (o) => o.side === 'buy' && o.conditionId != null && o.limitPrice != null,
            ),
        'canceled-for-order',
    );

/**
 * 이 예약의 짝(손절의 익절)이 걸어 둔 주문을 취소한다. 체결된 만큼은 그 자리에서 이 예약에서 빠진다. 풀린 주식이 넉넉해도 거둔다:
 * 한쪽이 나간 뒤에도 다른 쪽이 살아 있으면 짝으로 건 수량보다 많이 팔린다.
 */
export const cancelPartner = (db: Db, o: ConditionalOrder): Promise<Cleared> =>
    cancelAll(db, () => getPartnerOrders(db, o), 'canceled-for-exit');

/** 취소부터 모두 내고 확정은 함께 기다린다. 나눠 건 익절을 하나씩 기다리면 그동안 손절이 나가지 못한다. */
async function cancelAll(
    db: Db,
    pick: () => Promise<ManualOrder[]>,
    reason: string,
): Promise<Cleared> {
    let cleared = false;
    let freed = 0;
    /** 증권사 앱에서 정정돼, 이은 주문이 살아 있다. 다음에 부를 때 그것을 취소한다. */
    let moved = false;
    try {
        let live = await pick();
        for (const order of live) {
            // 받지 않았으면 그사이 체결됐거나 끝난 것일 수 있다. 아래에서 지금 상태로 판단한다.
            await requestCancel(db, order, reason).catch(() => undefined);
        }
        // 손절은 여기서 확인하지 못하면 1분을 더 기다린다.
        const attempts = reason === 'canceled-for-exit' ? 2 * SETTLE_ATTEMPTS : SETTLE_ATTEMPTS;
        for (let i = 0; i < attempts && live.length > 0; i++) {
            if (i > 0) await sleep(SETTLE_INTERVAL_MS);
            const still: ManualOrder[] = [];
            for (const order of live) {
                const latest = await syncManualOrder(db, order).catch(() => order);
                if (isLiveManualOrder(latest)) {
                    still.push(latest);
                    continue;
                }
                if (latest.status === 'replaced') {
                    moved = true;
                    continue;
                }
                cleared = true;
                freed += latest.quantity - latest.filledQuantity;
            }
            live = still;
        }
        return { cleared, freed, stuck: moved || live.length > 0 };
    } catch (err) {
        console.error('[manual-orders] 걸린 주문 취소 실패', { reason, error: String(err) });
        return { cleared, freed, stuck: true };
    }
}

/**
 * 이 예약이 낸 주문을 증권사에 다시 묻고, 아직 끝나지 않았으면 그것을 준다. 하루가 지난 주문은 여기서 닫힌다: 장부만 보면 어제
 * 주문이 살아 있는 것으로 보여, 이미 사라진 것의 취소를 기다리게 된다. 묻지 못했으면 아는 대로 준다. 이미 `inOrderQueue` 안에서
 * 부른다.
 */
export async function openOrderOf(db: Db, conditionId: number): Promise<ManualOrder | undefined> {
    const known = await getOpenReservationOrder(db, conditionId);
    if (!known) return undefined;
    const order = known.brokerOrderId ? known : await adoptLost(db, known).catch(() => null);
    // 번호가 없는 주문을 넘기면 지금 서 있는 줄을 다시 기다린다.
    if (order?.brokerOrderId) await refreshOne(db, order).catch(() => false);
    return getOpenReservationOrder(db, conditionId);
}

/**
 * 예약을 취소한다. 증권사에 걸어 둔 주문이 있으면 그것도 취소한다. 없는 예약이거나 이미 나갔거나 끝났으면 null이다.
 *
 * 예약부터 닫는다. 그래야 취소하는 사이 크론이 다시 걸지 않는다. 늦어서 다 체결됐으면 예약은 `triggered`로 돌아온다
 * (`settleReservation`). 증권사가 취소를 받지 않아 주문이 살아 있으면 예약을 되돌리고 throw한다.
 *
 * `isLost`: 걸어 둔 주문이 증권사 앱에서 정정됐는데 이어진 주문의 번호를 모른다. 그것은 취소하지 못했고 살아 있을 수 있다.
 */
export async function cancelReservation(
    db: Db,
    id: number,
): Promise<{ reservation: ConditionalOrder; order: ManualOrder | null; isLost: boolean } | null> {
    const found = await getConditionalOrder(db, id);
    if (!found) return null;
    return inOrderQueue(found.broker, found.symbol, async () => {
        const canceled = await endConditionalOrder(db, id, 'canceled');
        if (!canceled) return null;
        const known = await getOpenReservationOrder(db, id);
        let order = (await openOrderOf(db, id)) ?? null;
        // 번호를 모르는 주문은 취소할 수 없다. 나중에 찾으면 크론이 취소한다(`_lib/resting.ts`).
        if (order?.brokerOrderId) {
            const live = order;
            try {
                order = await cancelManualOrder(db, live);
            } catch (err) {
                order = await syncManualOrder(db, live).catch(() => live);
                if (isLiveManualOrder(order)) {
                    await reopenConditionalOrder(db, id);
                    throw err;
                }
            }
        }
        const last = known && (await getManualOrder(db, known.id));
        return {
            reservation: (await getConditionalOrder(db, id)) ?? canceled,
            order,
            isLost: last?.status === 'replaced' && (!order || order.id === last.id),
        };
    });
}

const priceKey = (price: string | number | null) =>
    price == null ? null : limitPriceText(Number(price));
/** 증권사의 이 주문이 번호를 모르는 우리 주문(`lost`)일 수 있는가: 종목, 방향, 수량, 지정가가 같고 그 무렵에 냈다. */
export function couldBe(
    lost: Pick<ManualOrder, 'symbol' | 'side' | 'quantity' | 'limitPrice' | 'createdAt'>,
    o: Pick<OpenOrder, 'symbol' | 'side' | 'quantity' | 'limitPrice' | 'orderedAt'>,
): boolean {
    const later = (o.orderedAt?.getTime() ?? NaN) - lost.createdAt.getTime();
    return (
        o.symbol === lost.symbol &&
        o.side === (lost.side === 'buy' ? 'BUY' : 'SELL') &&
        Math.abs(o.quantity - lost.quantity) < 1e-6 &&
        priceKey(o.limitPrice) === priceKey(lost.limitPrice) &&
        later >= -LOST_BEFORE_MS &&
        later <= LOST_AFTER_MS
    );
}

/**
 * 번호를 모르는 이 주문일 수 있는 것을 증권사의 목록에서 찾는다. 장부에 이미 있는 것은 뺀다. 조회 실패는 throw. 봇이 지금 내고
 * 있는 같은 주문이 있으면 그것과 가를 수 없어 null이다.
 *
 * 정정으로 생긴 행은 **원주문이 정정된 것으로 끝난 뒤에만** 찾는다. 그 전에는 정정이 됐는지부터 모른다. 토스는 새 번호를 말해 주지 않아,
 * 답을 잃으면 여기서 찾지 않는 한 살아 있는 주문이 어디에도 보이지 않는다(메리츠는 원주문이 끝날 때 잇는다 — `settleReplacement`).
 */
async function findLost(db: Db, order: ManualOrder): Promise<BrokerOrderSummary[] | null> {
    const originalId = originalIdOf(order);
    if (originalId != null) {
        if (order.rejectReason === REPLACEMENT_UNKNOWN) return null;
        if ((await getManualOrder(db, originalId))?.status !== 'replaced') return null;
    }
    const from = kstDate(new Date(order.createdAt.getTime() - DAY_MS));
    // 정정이 이루어졌으니 이은 주문은 거절된 것이 아니다. 앞서 거절된 같은 정정을 함께 세면 둘이 되어 잇지 못한다.
    const isCandidate = (o: BrokerOrderSummary) =>
        originalId == null
            ? !o.amended
            : o.status !== 'REJECTED' && o.status !== 'REPLACE_REJECTED';
    const near = (await listBrokerOrders(order.symbol, from, kstDate(new Date()))).filter(
        (o) => isCandidate(o) && couldBe(order, o),
    );
    const ids = near.map((o) => o.orderId);
    const [bot, manual] = await Promise.all([
        getTrackedTossOrderIds(db, ids),
        getManualBrokerOrderIds(db, ids),
    ]);
    const free = near.filter((o) => !bot.has(o.orderId) && !manual.has(o.orderId));
    const isBotSending = async () =>
        (await getPendingSubmittedOrders(db)).some(
            (o) =>
                !o.tossOrderId &&
                o.symbol === order.symbol &&
                o.side === order.side &&
                o.quantity === order.quantity,
        );
    return free.length > 0 && order.limitPrice == null && (await isBotSending()) ? null : free;
}

/**
 * 주문 번호를 모르는 주문(답을 못 받았다, 번호를 못 읽었다, 적기 전에 서버가 멈췄다)을 증권사의 목록에서 찾아 잇는다. 하나뿐이면
 * 그 주문이고, 하나도 없으면 접수되지 않은 것이다. 목록을 못 읽었거나 둘 이상이면 짐작하지 않고 확인을 안내한다. 둘 이상인 채로 그날이
 * 끝났으면 가장 많이 체결된 것으로 본다: 그 예약이 며칠이고 멈춰 있으면 안 되고, 체결된 것을 안 된 것으로 읽으면 두 번 산다.
 *
 * 이미 `inOrderQueue` 안에서 부른다. 지금 나가고 있는 같은 주문을 제 것으로 잇거나, 조회 둘이 겹쳐 한쪽이 방금 이은 것을 다른 쪽이
 * "접수되지 않았다"고 닫으면 안 된다.
 */
export async function adoptLost(db: Db, seen: ManualOrder): Promise<ManualOrder | null> {
    const order = await getManualOrder(db, seen.id);
    if (!order || order.brokerOrderId || order.resolvedAt) return order ?? null;
    const waited = Date.now() - order.createdAt.getTime() > LOST_SUBMIT_MS;
    const found = await findLost(db, order).catch((err) => {
        console.warn('[manual-orders] 주문을 찾지 못함', { id: order.id, error: String(err) });
        return null;
    });
    const isOver = nextOpenAfter(order) <= Date.now();
    const isSure = found?.length === 1 || isOver;
    const mine = isSure && found?.sort((a, b) => b.filledQuantity - a.filledQuantity)[0];
    const originalId = originalIdOf(order);
    if (mine) {
        const update = { status: 'pending', brokerOrderId: mine.orderId, rejectReason: null };
        const adopted = await updateManualOrder(db, order.id, { ...update, ifNoNumber: true });
        const original = originalId != null && (await getManualOrder(db, originalId));
        // 이은 주문은 하나다. 원주문을 다시 맞추면 앞서 답을 잃은 다른 정정이 되지 않은 것으로 닫힌다(`settleReplacement`).
        if (original) await syncManualOrder(db, original).catch(() => undefined);
        return adopted ?? null;
    }
    // 원주문이 정정됐으면 이은 주문이 어딘가 살아 있을 수 있다. 그날이 끝나기 전에는 못 찾았다고 닫지 않는다.
    if (found?.length === 0 && (originalId != null ? isOver : waited)) {
        const rejectReason = originalId != null ? 'not-amended' : NOT_ACCEPTED;
        const update = { status: 'rejected', rejectReason, resolvedAt: new Date() };
        return (await updateManualOrder(db, order.id, { ...update, ifNoNumber: true })) ?? null;
    }
    if (order.status === 'submitted' && waited) {
        await updateManualOrder(db, order.id, { status: 'error', rejectReason: 'no-order-id' });
    }
    return null;
}

/** 이 종목에서 번호를 모르는 주문을 지금 찾아 잇는다. 그래야 그것이 묶은 주식을 풀 수 있다. 이미 `inOrderQueue` 안에서 부른다. */
export async function adoptLostOrders(db: Db, symbol: string): Promise<void> {
    for (const order of await getUnresolvedManualOrders(db)) {
        if (order.symbol === symbol && !order.brokerOrderId) {
            await adoptLost(db, order).catch(() => null);
        }
    }
}

/** 지금 상태를 알게 됐으면 true. 번호를 모르는 주문은 그 종목의 줄에 서서 찾는다. */
async function refreshOne(db: Db, row: ManualOrder): Promise<boolean> {
    const order = row.brokerOrderId
        ? row
        : await inOrderQueue(row.broker, row.symbol, () => adoptLost(db, row));
    if (!order?.brokerOrderId || order.resolvedAt) return order != null;
    // 주문은 모두 당일 유효다. 그 거래일이 지났는데도 브로커가 끝났다고 말하지 않으면 끝난 것으로 닫는다.
    const overdue = Date.now() >= tradingDayEnd(order.createdAt) + LATE_FILL_MS;
    let latest: ManualOrder;
    try {
        latest = await runWithBroker(order.broker, () => syncManualOrder(db, order));
    } catch (err) {
        console.warn('[manual-orders] refresh failed', {
            id: order.id,
            error: err instanceof Error ? err.message : String(err),
        });
        // 당일 주문은 그 거래일을 넘겨 살아 있을 수 없고, 체결됐으면 내역에 있다. 다음 장이 열리도록 어느 목록에도 없으면 체결되지
        // 않고 사라진 것이다. 닫지 않으면 그 예약은 다시 걸리지도, 지켜보지도 않는다.
        if (overdue && err instanceof OrderNotFoundError && nextOpenAfter(order) <= Date.now()) {
            await updateManualOrder(db, order.id, closedUnfilled(order));
            return true;
        }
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
        await runWithBroker(order.broker, () => closeUnlessResting(db, latest));
    }
    return true;
}

/**
 * 하루가 지났는데 끝났다고 하지 않는 주문을 닫는다. 정말 걸려 있는데 닫으면 같은 예약을 하나 더 내 둘 다 체결되고, 끝났는데 두면 남은 주식을
 * 아무도 지키지 않는다(토스의 명세는 일부만 체결되고 끝난 주문이 `PARTIAL_FILLED`로 남을 수 있다고 한다). 대기 목록이 답이다. 목록에 없으면 두 번
 * 묻는 사이 체결된 것일 수 있어 한 번 더 본다. 메리츠는 끝난 것을 말하지 않아 시각으로만 안다. 못 읽으면 던진다: 다음 조회가 다시 본다.
 */
async function closeUnlessResting(db: Db, seen: ManualOrder): Promise<void> {
    let order = seen;
    if (order.broker !== 'meritz') {
        if ((await listOpenOrders()).some((o) => o.orderId === order.brokerOrderId)) return;
        order = await syncManualOrder(db, order);
    }
    if (!order.resolvedAt) await updateManualOrder(db, order.id, closedUnfilled(order));
}

/** 그날이 끝나 사라진 당일 주문. 그때까지 체결된 것은 남는다. */
const closedUnfilled = ({ filledQuantity }: ManualOrder) => ({
    status: filledQuantity > 0 ? 'partial' : 'expired',
    resolvedAt: new Date(),
});
/** 이 주문의 거래일이 끝난 뒤 처음 열리는 정규장. */
const nextOpenAfter = ({ createdAt }: ManualOrder) =>
    nextSession(new Date(tradingDayEnd(createdAt)), 'open').getTime();

/**
 * 이 종목에 걸어 둔 주문을 증권사에 다시 물어 그사이의 체결을 적는다. 못 물어도 던지지 않는다. 그 계좌의 컨텍스트 안에서 부른다.
 * 수동 몫과 예약의 수량을 바꾸기 전에 부른다: 앞선 체결을 나중에 알게 되면 셈이 틀어진다.
 */
export async function settleResting(db: Db, symbol: string): Promise<void> {
    try {
        for (const resting of await getLiveManualOrders(db, symbol)) {
            await syncManualOrder(db, resting).catch(() => undefined);
        }
    } catch (err) {
        console.warn('[manual-orders] 걸린 주문을 읽지 못함', { symbol, error: String(err) });
    }
}

/** `work`를 이 시간까지만 기다린다. 넘으면 undefined이고 `work`는 뒤에서 이어 간다. `work`는 던지지 않아야 한다. */
export function waitUpTo<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([
        work,
        new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), ms);
        }),
    ]).finally(() => clearTimeout(timer));
}
/** 앞선 체결을 적느라 기다리는 시간. 증권사가 멈췄다고 손절을 내거나 거는 일이 그 뒤에 서 있으면 안 된다. */
export const SETTLE_WAIT_MS = 3000;
export const settleRestingSoon = (db: Db, symbol: string) =>
    waitUpTo(settleResting(db, symbol), SETTLE_WAIT_MS);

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
