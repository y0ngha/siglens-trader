import {
    amendConditionalOrder,
    endConditionalOrder,
    getActiveConditionalOrders,
    getConditionalOrder,
    noteCondition,
    type ConditionalOrder,
} from '../../lib/db/conditional-orders.js';
import type { Db } from '../../lib/db/index.js';
import {
    getLiveManualOrders,
    getOpenReservationOrder,
    getReservationFills,
    getReservationOrders,
    isCanceledByApp,
    isLiveManualOrder,
    isPartnerSelling,
    isUnsent,
    NOT_ACCEPTED,
    passingNote,
    type ManualOrder,
} from '../../lib/db/manual-orders.js';
import type { LivePriceDetail } from '../../lib/data/live-price.js';
import {
    nextOpening,
    orderSession,
    tradingDayEnd,
    type SessionWindow,
} from '../../lib/market-session.js';
import { limitPriceText } from '../../lib/trading/_util.js';
import { getBuyingPower } from '../../lib/trading/account.js';
import { sendQueued } from '../orders.js';
import { isConditionMet, isTimed, triggerPriceOf } from './condition-trigger.js';
import {
    botShares,
    cancelManualOrder,
    inOrderQueue,
    openOrderOf,
    REPLACE_ATTEMPTS,
    settleRestingSoon,
    sharesHeld,
    syncManualOrder,
} from './manual-orders.js';
import { nextSession, OPEN_SETTLE_MINUTES, todaysQuote } from './session.js';
import { mayBeSplit } from './stock-splits.js';

/**
 * 예약을 증권사에 지정가로 걸어 둔다. **장을 가리지 않는다**: 데이장(전날 20:00 ET)부터 애프터장까지 늘 걸려 있게 한다. 거는 때는 셋이다: 예약을
 * 걸거나 고친 바로 그때(`api/conditions.ts`), 장이 열린 뒤, 앞의 주문이 사라진 뒤(`cron/resting.ts`, 1분마다). 당일 주문이라 예약의 기간이
 * 남았으면 날마다 다시 건다.
 *
 * 증권사가 받지 않았으면 다음 장에 다시 낸다. 정규장에서 받지 않은 예약은 그날은 감시 크론(`cron/conditions.ts`)이 지켜보다 시장가로 낸다.
 * 걸지 못했다고 보호가 사라지지 않는다.
 *
 * 정규장 밖에서는 걸어 두기만 한다. 다른 주문을 거두지 않고, 주식 분할일 수 있으면 정규장을 기다린다(`mayBeSplit`).
 */
const MINUTE_MS = 60_000;
/** 열리는 순간에는 증권사가 아직 닫힌 것으로 보고 거절할 수 있다. 거절되면 그 장에는 걸지 않으므로 이만큼 뒤에 낸다. */
const REST_AFTER_MS = MINUTE_MS;

/** 지정가로 걸어 둘 수 있는 예약: 지금보다 비싸게 팔거나(익절) 싸게 사는 것. 손절과 돌파 매수는 그 값에 닿은 뒤에야 낼 수 있다. */
export const restsAtBroker = ({ side, condition }: Pick<ConditionalOrder, 'side' | 'condition'>) =>
    condition === (side === 'sell' ? 'price_gte' : 'price_lte');

/** 한 장에 이만큼 냈는데도 끝나지 않으면 무언가 잘못된 것이다. 더 내지 않는다. */
export const MAX_PER_SESSION = 20;
/** 증권사가 한 장에 이만큼 거뒀으면 이 장에서는 받지 않는 것이다. 한 번은 다시 걸어 본다. */
const MAX_DROPS = 2;

/** 증권사가 받지 않았다. 접수된 적이 없거나 호출 한도에 걸린 것처럼 나가지 못했을 뿐이면 다시 걸어 본다. */
const isRefused = ({ status, rejectReason }: ManualOrder) =>
    status === 'rejected' && rejectReason !== NOT_ACCEPTED && !passingNote(rejectReason);

/**
 * 살아 있는 예약이 지금 어디에 있는가.
 * - `placed` 증권사에 걸려 있다. `checking` 냈는데 걸렸는지 모른다.
 * - `scheduled` 때가 되면(다음 개장, 정한 시각) 증권사로 나간다.
 * - `watching` 앱이 가격을 지켜보다 시장가로 낸다: 지정가로 걸 수 없는 것과, 증권사가 오늘 받지 않은 것.
 */
export type Whereabouts = 'placed' | 'checking' | 'scheduled' | 'watching';

/** 분할일 수 있어 정규장을 기다린다. 이 사유가 적혀 있으면 화면도 그때 나간다고 말한다. */
export const WAITS_REGULAR =
    '밤사이 가격이 크게 달라졌거나 주식 분할이 있어, 정규장에서 확인하고 주문합니다.';

/** 증권사가 받아 놓고 거뒀다. 사람이 거뒀으면 예약이 끝나 여기까지 오지 않는다. */
const isDropped = (o: ManualOrder) => o.status === 'canceled' && !isCanceledByApp(o);

/** 이 장에서 이미 내 봤는데 증권사가 받지 않았는가. 고친 뒤면 앞선 거절은 옛 가격과 수량의 것이다. */
function isRefusedIn(
    session: SessionWindow,
    o: ConditionalOrder,
    orders: readonly ManualOrder[],
): boolean {
    const since = Math.max(session.start, (o.setAt ?? o.createdAt).getTime());
    const tried = orders.filter((x) => x.createdAt.getTime() >= since);
    const sent = tried.filter((x) => !isUnsent(x.rejectReason));
    return (
        tried.some(isRefused) ||
        tried.filter(isDropped).length >= MAX_DROPS ||
        sent.length >= MAX_PER_SESSION
    );
}

/** `orders`는 이 예약이 낸 주문 가운데 끝나지 않은 것과 지금 장에 낸 것이다(`getReservationOrders`). */
export function whereIs(
    o: ConditionalOrder,
    orders: readonly ManualOrder[],
    now: Date,
): Whereabouts {
    const open = orders.find((x) => x.resolvedAt == null);
    if (open) {
        // 하루가 끝났는데 증권사가 끝났다고 말하지 않는다. 늦게 보이는 체결을 기다리는 동안이다(`refreshManualOrders`).
        const isOver = now.getTime() >= tradingDayEnd(open.createdAt);
        return open.brokerOrderId && open.status !== 'error' && !isOver ? 'placed' : 'checking';
    }
    if (isTimed(o)) return 'scheduled';
    if (!restsAtBroker(o)) return 'watching';
    const session = orderSession(o.broker, now);
    return session?.kind === 'regular' && isRefusedIn(session, o, orders)
        ? 'watching'
        : 'scheduled';
}

/** 걸려 있지 않은(`scheduled`) 이 지정가 예약을 언제 증권사에 내는가(epoch ms). 이미 지났으면 지금 낸다. */
export function restsFrom(o: ConditionalOrder, orders: readonly ManualOrder[], now: Date): number {
    const session = orderSession(o.broker, now);
    const isRegular = session?.kind === 'regular';
    // 시가 · 전일 종가 대비 %는 그날의 기준을 믿을 수 있을 때부터다.
    const wait = o.triggerBasis == null ? REST_AFTER_MS : OPEN_SETTLE_MINUTES * MINUTE_MS;
    if (!isRegular && (o.triggerBasis != null || o.note === WAITS_REGULAR)) {
        return nextSession(now, 'open').getTime() + wait;
    }
    const isHere = session && !isRefusedIn(session, o, orders);
    return (isHere ? session : nextOpening(now)).start + wait;
}

/**
 * 같은 주식을 지금 팔아야 하는 다른 예약이 있는가: 닿은 손절, 시각이 된 매도. 익절을 걸면 그것이 팔 주식을 또 묶는다. 손절은 익절을
 * 취소하고 나가는데, 취소가 늦어 다음 분에 다시 나가는 사이 익절을 다시 걸면 서로 되풀이한다.
 */
const isSellDue = async (db: Db, o: ConditionalOrder, quote: LivePriceDetail | null, now: Date) =>
    o.side === 'sell' &&
    (await getActiveConditionalOrders(db)).some(
        (x) =>
            x.symbol === o.symbol &&
            x.side === 'sell' &&
            !restsAtBroker(x) &&
            // 장 시작 예약은 개장 15분 뒤, 장 마감 예약은 마감에 끝난다.
            (isTimed(x)
                ? x.expiresAt.getTime() - now.getTime() <= 15 * MINUTE_MS
                : isConditionMet(x, quote, now)),
    );

/** 주문이 나가지 못했으면 그 까닭. 걸렸거나, 걸렸는지 모르거나, 아직 낼 때가 아니면 null이다. */
type Refusal = string | null;

/** `rest`의 본체. 이미 그 계좌·종목의 줄(`inOrderQueue`)에 서 있을 때 부른다. */
async function restQueued(
    db: Db,
    o: ConditionalOrder,
    /** 오늘 정규장의 시세. 정규장 밖이거나 지금 내는 것(`isDirect`)이면 없다: 적은 가격 그대로 나간다. */
    quote: LivePriceDetail | null,
    now: Date,
    {
        isDirect = false,
        ...released
    }: {
        /** 고치느라 방금 취소한 주문에서 풀린 것. */
        freed?: number;
        expectedCash?: number;
        /** 사람이 지금 내는 지정가다. 직접 내는 주문처럼 직접 건 다른 주문을 거두지 않고, 모자라면 그만큼만 걸지도 않는다. */
        isDirect?: boolean;
    } = {},
): Promise<Refusal> {
    const at = triggerPriceOf(o, quote, now);
    if (at == null || !(at > 0)) return null;
    const session = orderSession(o.broker, now);
    if (!session || (!isDirect && now.getTime() < session.start + REST_AFTER_MS)) return null;
    // 줄을 서는 사이 끝났거나, 고쳤거나, 이미 걸렸으면 내지 않는다.
    const fresh = await getConditionalOrder(db, o.id);
    if (
        fresh?.status !== 'active' ||
        // 만료를 처리하는 크론보다 먼저 왔을 수 있다. 어제까지였던 예약을 오늘 걸면 안 된다.
        fresh.expiresAt <= now ||
        fresh.triggerPrice !== o.triggerPrice ||
        fresh.triggerPct !== o.triggerPct ||
        (await getOpenReservationOrder(db, o.id)) ||
        (!isDirect && (await isSellDue(db, o, quote, now))) ||
        // 짝인 손절이 낸 시장가의 결말을 아직 모른다. 지금 걸면 둘 다 나갈 수 있다.
        (await isPartnerSelling(db, fresh))
    ) {
        return null;
    }
    // 이미 그 값이면 지금 나가야 하니 막고 있는 주문을 치운다. 아니면 걸어 두기만 하는 것이라 다른 주문을 건드리지 않는다.
    const touched = isConditionMet(o, quote, now);
    const res = await sendQueued(db, {
        symbol: o.symbol,
        side: o.side as 'buy' | 'sell',
        quantity: fresh.quantity,
        limitPrice: Number(limitPriceText(at)),
        upTo: !isDirect,
        clears: isDirect ? 'reserved' : touched ? undefined : 'none',
        conditionId: o.id,
        ...released,
    });
    const { error, order } = (await res.json()) as { error?: string; order?: ManualOrder };
    // 증권사가 받지 않은 까닭은 주문을 닫을 때 적혔다(`settleReservation`). 호출 한도처럼 나가지 못했을 뿐이면 적힌 것은 다시 낸다는 말이다.
    if (order?.status === 'rejected') {
        const refused = isRefused(order);
        const noted = refused && (await getConditionalOrder(db, o.id))?.note;
        const why = noted || (order.rejectReason ?? 'rejected');
        // 애프터장에 건 "오늘만"은 이 장이 마지막이다. 다음 장에 다시 낸다고 하면 안 된다. 정규장에서 받지 않은 것은 앱이 지켜본다.
        if (refused && session.kind !== 'regular' && fresh.expiresAt.getTime() <= session.end) {
            await endConditionalOrder(db, o.id, 'failed', why);
        }
        return why;
    }
    // 주문을 내지 못했으면(팔 주식이 없다, 다른 주문이 묶고 있다) 까닭을 적는다. 증권사 앱에 왜 없는지 화면이 말해야 한다.
    const note = order ? null : (error ?? `HTTP ${res.status}`);
    if (note !== fresh.note) await noteCondition(db, o.id, note);
    return note;
}

/** 예약 하나를 증권사에 지정가로 건다. `quote`는 오늘 정규장의 시세다(밖이면 null). 못 걸었으면 크론이 다음 분에 다시 본다. */
export const rest = (db: Db, o: ConditionalOrder, quote: LivePriceDetail | null, now: Date) =>
    inOrderQueue(o.broker, o.symbol, () => restQueued(db, o, quote, now));

/** 걸 때 볼 시세. 정규장 밖이면 null이다. */
type Ready = { quote: LivePriceDetail | null };
/**
 * 방금 걸거나 고친 예약을 바로 걸 수 있는가. 분할일 수 있으면 `WAITS_REGULAR`이고, %로 정한 것과 오늘 시세를 못 받은 것은 null이다: 크론이
 * 1분 안에 다시 본다.
 */
export async function readyToRest(
    db: Db,
    o: ConditionalOrder,
    quote: LivePriceDetail | null,
    now: Date,
): Promise<Ready | typeof WAITS_REGULAR | null> {
    const session = orderSession(o.broker, now);
    if (!session || !restsAtBroker(o) || o.triggerBasis != null) return null;
    if (session.kind === 'regular') {
        const todays = todaysQuote(quote, now);
        return todays && { quote: todays };
    }
    const isUnclear = await mayBeSplit(db, o.symbol, now).catch(() => null);
    return isUnclear ? WAITS_REGULAR : isUnclear === false ? { quote: null } : null;
}

/**
 * 지금 나가는 지정가를 30일로 낸다(장이 열려 있을 때만). 직접 내는 주문이라, 내지 못했거나 증권사가 받지 않았으면 예약으로 남기지 않고 그
 * 까닭(`refusal`)을 준다: 남기면 1분 뒤 직접 건 주문을 거두고 나가거나 시장가로 나간다. 누른 것이 아니다.
 *
 * 적고, 내고, 닫는 것까지 그 종목의 줄 하나에서 한다. 사이에 크론이 먼저 집으면 여느 예약처럼 직접 건 주문까지 거둔다.
 */
export const restAtOnce = (
    db: Db,
    { broker, symbol }: Pick<ConditionalOrder, 'broker' | 'symbol'>,
    insert: () => Promise<ConditionalOrder>,
    now: Date,
): Promise<{ order: ConditionalOrder; refusal: Refusal }> =>
    inOrderQueue(broker, symbol, async () => {
        const order = await insert();
        try {
            const refusal = await restQueued(db, order, null, now, { isDirect: true });
            if (refusal) await endConditionalOrder(db, order.id, 'failed', refusal);
            return { order, refusal };
        } catch (err) {
            // 예약은 걸렸고 주문은 나갔을 수도 있다. 못 냈다고 하지 않는다.
            console.warn('[resting] 낸 뒤의 일을 마치지 못함', order.id, String(err));
            return { order, refusal: null };
        }
    });

/**
 * 예약을 고친다. 증권사에 걸어 둔 주문이 있으면 취소가 확정된 뒤에 고치고 다시 건다. 확정되지 않았는데 고치면 둘 다 체결될 수 있다
 * (`busy`: 고치지 않았다). 이미 나갔거나 끝났으면 `gone`이다.
 *
 * `filled`는 화면이 그 수량을 보여줄 때 이 예약이 체결한 수량이다. 그 뒤로 이 예약이 더 판 만큼은 바꾸려던 수량에서 뺀다. 짝(익절)이
 * 판 만큼은 빼지 않는다: 짝의 체결을 먼저 적고 고치므로, 적은 수량이 곧 남길 수량이다.
 */
export function amendReservation(
    db: Db,
    o: ConditionalOrder,
    changes: Parameters<typeof amendConditionalOrder>[2],
    filled: number | undefined,
    ready: Awaited<ReturnType<typeof readyToRest>>,
    now: Date,
): Promise<ConditionalOrder | 'gone' | 'busy'> {
    return inOrderQueue(o.broker, o.symbol, async () => {
        const filledNow = async () => (await getReservationFills(db, [o.id])).get(o.id) ?? 0;
        const seen = filled ?? (await filledNow());
        // 짝(익절)의 체결을 먼저 적는다. 고친 뒤에 알게 되면 고친 수량에서 빠진다.
        if (!restsAtBroker(o)) await settleRestingSoon(db, o.symbol);
        const live = await openOrderOf(db, o.id);
        /** 취소로 풀린 주식과, 취소한 뒤에 돼 있어야 할 현금. 둘 다 조금 늦게 돌아온다. */
        let freed = 0;
        let cash = 0;
        if (live) {
            if (!live.brokerOrderId) return 'busy';
            if (o.side === 'buy') cash = await getBuyingPower('USD').catch(() => 0);
            const why = 'canceled-for-change';
            const latest = await cancelManualOrder(db, live, why, REPLACE_ATTEMPTS)
                // 취소를 받지 않았으면 그사이 체결됐거나 끝난 것일 수 있다. 지금 상태로 판단한다.
                .catch(() => syncManualOrder(db, live))
                .catch(() => live);
            if (isLiveManualOrder(latest)) return 'busy';
            freed = latest.quantity - latest.filledQuantity;
            cash += freed * Number(live.limitPrice ?? 0);
        }
        // 체결된 만큼은 예약에서 이미 빠졌다(`settleReservation`).
        const left = await getConditionalOrder(db, o.id);
        if (left?.status !== 'active') return 'gone';
        const filledSince = Math.max(0, (await filledNow()) - seen);
        const quantity = changes.quantity && changes.quantity - filledSince;
        if (quantity != null && quantity <= 0) {
            return (await endConditionalOrder(db, o.id, 'canceled')) ?? 'gone';
        }
        const note = ready === WAITS_REGULAR ? ready : null;
        const amended = await amendConditionalOrder(db, o.id, { ...changes, quantity, note });
        if (!amended) return 'gone';
        if (ready && ready !== WAITS_REGULAR) {
            const cost = amended.quantity * Number(amended.triggerPrice ?? 0);
            const released =
                o.side === 'sell' ? { freed } : { expectedCash: Math.min(cost, live ? cash : 0) };
            await restQueued(db, amended, ready.quote, now, released);
        }
        return (await getConditionalOrder(db, o.id)) ?? amended;
    });
}

/**
 * 예약과 어긋난 채 걸려 있는 주문을 취소하고, 그 예약의 번호를 돌려준다. 예약이 살아 있으면 다음 분에 맞는 수량과 값으로 다시 건다.
 *
 * - 예약이 끝났다(짝이 먼저 나갔다, 취소할 때 주문 번호를 몰랐다), 수량이 줄었다, 값이 바뀌었다.
 * - 모자라게 걸려 있다: 걸 때는 다른 주문에 묶여 있던 주식을 이제 팔 수 있다(500주 익절인데 300주만 걸려 있다).
 * - 넘치게 걸려 있다: 증권사 앱에서 내 주식을 팔아, 걸어 둔 매도가 봇의 주식까지 묶고 있다. 두면 봇의 청산이 막히고 봇의 주식이 팔린다.
 *
 * 취소한 분에는 다시 걸지 않는다. 풀린 주식이 매도 가능 수량에 늦게 돌아오면 모자라게 걸고 또 취소하는 일이 되풀이된다.
 *
 * 그 계좌의 컨텍스트 안에서 부른다. 한 증권사가 답하지 않는다고 다른 계좌가 기다리면 안 된다.
 */
export async function cancelStray(db: Db, now: Date): Promise<Set<number>> {
    const canceled = new Set<number>();
    const open = [...(await getReservationOrders(db, now)).values()].flat();
    const check = ({ broker, symbol }: Pick<ManualOrder, 'broker' | 'symbol'>) =>
        inOrderQueue(broker, symbol, async () => {
            const session = orderSession(broker, now);
            const live = await getLiveManualOrders(db, symbol);
            const remaining = (x: ManualOrder) => x.quantity - x.filledQuantity;
            const sells = live.filter((x) => x.side === 'sell');
            const tied = sells.reduce((sum, x) => sum + remaining(x), 0);
            // 수량을 확실히 셀 수 없으면(봇의 주문이 나가 있다) 수량은 보지 않는다.
            const stock =
                session && sells.some((x) => x.conditionId != null)
                    ? await sharesHeld(db, symbol).catch(() => null)
                    : null;
            // 묶인 것보다 적게 있다는 답은 잘못 읽은 것이다.
            const mine = stock && stock.total >= tied ? stock.mine : null;
            // 다시 걸 때와 같은 셈이라야 한다(`manualSellable`). 다르면 취소하고 같은 수량으로 거는 일이 되풀이된다. 다시 걸 다음 분이
            // 이 장에 없으면 모자란 채로 둔다. 다음 장까지 걸려 있을 것이 사라진다.
            const canAdd =
                session != null &&
                stock != null &&
                session.end - now.getTime() > 2 * MINUTE_MS &&
                Math.floor(stock.sellable + 1e-9) > (await botShares(db, symbol));
            for (const order of live) {
                if (order.conditionId == null) continue;
                const o = await getConditionalOrder(db, order.conditionId);
                // 값에 닿아 낸 시장가는 예약이 살아 있으면 그대로 둔다. 끝났으면(취소했는데 그 주문은 거두지 못했다) 거둔다.
                if (order.limitPrice == null && o?.status === 'active') continue;
                const fits =
                    o?.status === 'active' &&
                    remaining(order) <= o.quantity &&
                    (o.triggerPrice == null ||
                        limitPriceText(Number(o.triggerPrice)) ===
                            limitPriceText(Number(order.limitPrice)));
                const isMissized =
                    order.side === 'sell' &&
                    mine != null &&
                    (tied > mine || (canAdd && remaining(order) < (o?.quantity ?? 0)));
                if (fits && !isMissized) continue;
                canceled.add(order.conditionId);
                await cancelManualOrder(db, order, 'canceled-for-change').catch((err) =>
                    console.warn('[resting] 취소하지 못함', { id: order.id, error: String(err) }),
                );
            }
        }).catch((err) =>
            console.warn('[resting] 걸린 주문을 살피지 못함', {
                broker,
                symbol,
                error: String(err),
            }),
        );
    const places = new Map(open.map((x) => [`${x.broker}:${x.symbol}`, x]));
    for (const place of places.values()) await check(place);
    return canceled;
}
