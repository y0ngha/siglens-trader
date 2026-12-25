import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import { isConditionMet, isTimed } from './_lib/condition-trigger.js';
import { tradedPrice } from './_lib/extended-price.js';
import {
    cancelReservation,
    inOrderQueue,
    inRequestQueue,
    settleRestingSoon,
} from './_lib/manual-orders.js';
import {
    amendReservation,
    readyToRest,
    rest,
    restAtOnce,
    restsAtBroker,
    restsFrom,
    WAITS_REGULAR,
    whereIs,
    type Whereabouts,
} from './_lib/resting.js';
import { regularQuote } from './_lib/regular-quote.js';
import { nextSession, OPEN_SETTLE_MINUTES, priceExpiry } from './_lib/session.js';
import { markPrice, splitRefusal } from './_lib/stock-splits.js';
import {
    CONDITIONS,
    expireConditionalOrders,
    getActiveConditionalOrders,
    getConditionalOrder,
    getConditionalOrderByRequest,
    getRecentConditionalOrders,
    insertConditionalOrder,
    noteCondition,
    TRIGGER_BASES,
    type Condition,
    type ConditionalOrder,
    type TriggerBasis,
} from '../lib/db/conditional-orders.js';
import type { Db } from '../lib/db/index.js';
import {
    getManualOrderByRequest,
    getReservationFills,
    getReservationOrders,
    isLiveManualOrder,
    type ManualOrder,
} from '../lib/db/manual-orders.js';
import { configuredBrokers, runWithBroker } from '../lib/broker-context.js';
import { openSession, orderSession } from '../lib/market-session.js';
import { UnknownOutcomeError } from '../lib/trading/types.js';

/**
 * 예약 주문(조건 주문) — 앱을 닫아도 유효한 **수동 주문**의 예약.
 *
 * - 익절과 싸게 사는 매수는 증권사에 **지정가로 걸어 둔다**: 열려 있는 장이면 지금, 닫혀 있으면 다음에 열리는 장(데이장)에
 *   (`_lib/resting.ts`).
 * - 손절과 돌파 매수는 증권사에 그런 주문이 없어(메리츠) 서버가 지켜보다 시장가로 낸다(`cron/conditions.ts`, 1분마다).
 * - 장 시작 · 장 마감 예약은 그 시각에 시장가로 나간다.
 *
 * 어느 것이든 매매 화면의 주문과 같은 함수로 나가므로 같은 규칙을 탄다: 봇의 주식은 팔지 않고, 봇의 장부에 닿지 않고,
 * `trading_mode`·킬 스위치와 무관하다(가상 계좌가 아니면 실제 주문이다).
 */
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const MAX_QUANTITY = 100_000;
const MAX_PRICE = 1_000_000;
/** 걸어 둘 수 있는 조건 수. 시세는 종목마다 1분에 한 번 읽는다. */
export const MAX_ACTIVE_CONDITIONS = 50;
/** 장마감 주문이 나가는 창 — 마감까지 이 분 이하로 남으면 낸다. */
export const AT_CLOSE_MINUTES = 5;
/** 장시작 주문을 낼 수 있는 시간. 서버가 멈췄다가 한낮에 살아나 "장 시작" 주문을 내면 안 된다. */
const AT_OPEN_MINUTES = 15;
const MINUTE_MS = 60_000;
const VALID_DAYS = [1, 30];
const PCT_MIN = -90;
const PCT_MAX = 100;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** 화면이 만든 묶음 번호(UUID). 손절과 익절을 한 짝으로 묶는다. */
const GROUP_ID = /^[a-z0-9-]{8,40}$/;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const validQuantity = (n: unknown): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= MAX_QUANTITY;
const validPrice = (n: unknown): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= MAX_PRICE;
/** 0%는 방향이 없다. 소수 둘째 자리까지 본다. */
const validPct = (n: unknown): n is number =>
    typeof n === 'number' &&
    Number.isFinite(n) &&
    n >= PCT_MIN &&
    n <= PCT_MAX &&
    Math.round(n * 100) !== 0;
const round2 = (n: number) => Math.round(n * 100) / 100;
/** 오르면(+) "이상이 되면", 내리면(−) "이하가 되면". */
const directionOf = (pct: number): Condition => (pct > 0 ? 'price_gte' : 'price_lte');

const BAD_PCT = `비율은 ${PCT_MIN}%에서 ${PCT_MAX}% 사이로 입력하세요(0 제외).`;

/** 화면에 주는 예약: 살아 있으면 지금 어디에 있는지 함께 말한다. 끝난 예약이면 `state`가 null이다. */
type ReservationView = ConditionalOrder & {
    state: Whereabouts | null;
    /** `scheduled`가 증권사로 나가는 때, `watching`이 지켜보기 시작하는 때(다음 정규장). 이미 지났으면 null. */
    startsAt: string | null;
    /**
     * 이 예약이 지금까지 체결한 수량. `quantity`는 남은 수량이고, 걸려 있으면 그 주문에 남은 수량이다: 건 뒤에 일부를 팔았으면 예약한
     * 것보다 적게 걸려 있고, 화면은 증권사 앱과 같은 수를 보여야 한다.
     */
    filledQuantity: number;
    /** 지금 나가 있는 주문이 시장가인가(값에 닿은 손절, 증권사가 지정가를 받지 않아 지켜보다 낸 익절). */
    atMarket: boolean;
};

/** 시각 예약의 만료는 그 장의 개장이나 마감에서 센 것이다(`create`). */
function startsAt(
    o: ConditionalOrder,
    orders: readonly ManualOrder[],
    state: Whereabouts | null,
    now: Date,
): string | null {
    if (state !== 'scheduled' && state !== 'watching') return null;
    const at =
        o.condition === 'at_open'
            ? o.expiresAt.getTime() - (AT_OPEN_MINUTES - 1) * MINUTE_MS
            : o.condition === 'at_close'
              ? o.expiresAt.getTime() - AT_CLOSE_MINUTES * MINUTE_MS
              : state === 'scheduled'
                ? restsFrom(o, orders, now)
                : isEtRegularSessionOpen(now)
                  ? now.getTime()
                  : nextSession(now, 'open').getTime() +
                    // 시가 · 전일 종가 대비 %는 그날의 기준을 믿을 수 있을 때부터다.
                    (o.triggerBasis == null ? 0 : OPEN_SETTLE_MINUTES * MINUTE_MS);
    // 끝난 뒤에 나간다고 하지 않는다. 더 낼 장이 없는 예약은 크론이 곧 끝낸다.
    return at > now.getTime() && at < o.expiresAt.getTime() ? new Date(at).toISOString() : null;
}

async function viewsOf(db: Db, rows: ConditionalOrder[], now: Date): Promise<ReservationView[]> {
    const sent = await getReservationOrders(db, new Date(openSession(now)?.start ?? now));
    const filled = await getReservationFills(
        db,
        rows.map((o) => o.id),
    );
    return rows.map((o) => {
        const orders = sent.get(o.id) ?? [];
        const state = o.status === 'active' ? whereIs(o, orders, now) : null;
        const live = state === 'placed' ? orders.find(isLiveManualOrder) : undefined;
        return {
            ...o,
            quantity: live ? live.quantity - live.filledQuantity : o.quantity,
            state,
            startsAt: startsAt(o, orders, state, now),
            filledQuantity: filled.get(o.id) ?? 0,
            atMarket: orders.some((x) => x.resolvedAt == null && x.limitPrice == null),
        };
    });
}
const viewOf = async (db: Db, o: ConditionalOrder, now: Date, duplicate?: true) =>
    json({ order: (await viewsOf(db, [o], now))[0], duplicate });

/** 답을 못 받은 앞의 요청이 건 예약이 그사이 체결되지 않고 끝났을 때의 답. */
const ALREADY_ENDED: Record<string, string> = {
    canceled: '앞에서 건 예약은 취소됐습니다. 새로 걸려면 한 번 더 누르세요.',
    expired: '앞에서 건 예약은 기간이 끝났습니다. 새로 걸려면 한 번 더 누르세요.',
    failed: '앞에서 건 예약은 주문을 내지 못하고 끝났습니다. 새로 걸려면 한 번 더 누르세요.',
};

/**
 * 가격 예약의 끝. "오늘만"인 지정가를 애프터장에 걸면 그 장이 끝날 때까지다: 지금 증권사에 걸리는데 다음 날 장까지 이어지면 오늘만이 아니다.
 */
function expiryOf(
    o: Pick<ConditionalOrder, 'broker' | 'side' | 'condition'> & { triggerBasis: unknown },
    validDays: unknown,
    now: Date,
): Date {
    const session = orderSession(o.broker, now);
    const isTonight = validDays !== 30 && o.triggerBasis == null && restsAtBroker(o);
    return isTonight && session?.kind === 'after'
        ? new Date(session.end)
        : priceExpiry(validDays, now);
}

async function create(body: Record<string, unknown>): Promise<Response> {
    const db = getDb();
    const { broker, side, quantity, condition, triggerPrice, triggerPct } = body;
    const triggerBasis = body.triggerBasis ?? null;
    const symbol = typeof body.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
    if (typeof broker !== 'string' || !(configuredBrokers() as string[]).includes(broker)) {
        return json({ error: '설정되지 않은 계좌입니다.' }, 400);
    }
    if (!SYMBOL.test(symbol)) return json({ error: '종목을 확인하세요.' }, 400);
    if (side !== 'buy' && side !== 'sell') return json({ error: '매수나 매도를 고르세요.' }, 400);
    if (!validQuantity(quantity)) return json({ error: '수량은 1 이상의 정수여야 합니다.' }, 400);
    if (typeof condition !== 'string' || !(CONDITIONS as readonly string[]).includes(condition)) {
        return json({ error: '조건을 확인하세요.' }, 400);
    }
    const timed = condition === 'at_open' || condition === 'at_close';
    if (!timed && triggerBasis === null && !validPrice(triggerPrice)) {
        return json({ error: '조건 가격을 확인하세요.' }, 400);
    }
    if (!timed && triggerBasis !== null) {
        if (!(TRIGGER_BASES as readonly unknown[]).includes(triggerBasis)) {
            return json({ error: '기준을 확인하세요.' }, 400);
        }
        if (!validPct(triggerPct)) return json({ error: BAD_PCT }, 400);
        if (condition !== directionOf(triggerPct))
            return json({ error: '조건을 확인하세요.' }, 400);
    }
    const groupId = body.groupId ?? null;
    if (groupId !== null && (typeof groupId !== 'string' || !GROUP_ID.test(groupId))) {
        return json({ error: '묶음 번호를 확인하세요.' }, 400);
    }
    // 짝 조건은 매도 가격 조건(손절, 익절)만 묶는다.
    if (groupId !== null && (side !== 'sell' || timed)) {
        return json({ error: '손절과 익절만 함께 묶을 수 있습니다.' }, 400);
    }
    const requestId = body.requestId ?? undefined;
    if (requestId !== undefined && !(typeof requestId === 'string' && UUID.test(requestId))) {
        return json({ error: '요청 번호를 확인하세요.' }, 400);
    }
    const validDays = body.validDays ?? 1;
    if (!timed && !VALID_DAYS.includes(validDays as number)) {
        return json({ error: '유효 기간은 당일 또는 30일입니다.' }, 400);
    }

    const now = new Date();
    const already = requestId && (await getConditionalOrderByRequest(db, requestId as string));
    if (already) {
        // 답을 받지 못해 다시 눌렀다. 앞에서 건 예약을 돌려준다.
        const isSame =
            already.broker === broker &&
            already.symbol === symbol &&
            already.side === side &&
            // 나눠 건 회차는 그사이 시세가 모두 지나치면 방향만 뒤집혀 온다. 하나 더 걸면 두 번 산다.
            (already.condition === condition || Number(already.triggerPrice) === triggerPrice);
        if (!isSame) return json({ error: '이미 쓴 요청 번호입니다.' }, 409);
        // 취소되거나 실패한 것을 돌려주면 화면은 걸었다고 말한다. 걸려 있지 않은 손절을 있는 줄 알면 안 된다. 화면은 이 답을 받으면 새
        // 번호를 쓰므로 한 번 더 누르면 새로 걸린다. 체결된 것은 그대로 돌려준다: 화면이 체결됐다고 말하고, 또 걸면 두 번 산다.
        const ended = ALREADY_ENDED[already.status];
        return ended ? json({ error: ended }, 409) : viewOf(db, already, now, true);
    }
    // 앞의 요청은 바로 내는 주문이었다. 그 뒤에 장이 닫혀 이번에는 예약으로 왔다.
    if (requestId && (await getManualOrderByRequest(db, requestId as string))) {
        const error =
            '앞에서 누른 것이 이미 주문으로 들어갔습니다. 대기와 내역을 확인하세요. 새로 걸려면 한 번 더 누르세요.';
        return json({ error }, 409);
    }
    // 누르는 사이 장이 열렸으면 "장 시작"은 다음 날이다. 화면이 적은 그 장이 아니면 걸지 않는다.
    if (timed && body.expects !== undefined) {
        const boundary = nextSession(now, condition === 'at_open' ? 'open' : 'close');
        if (boundary.getTime() !== Date.parse(String(body.expects))) {
            const error = `그사이 장이 ${condition === 'at_open' ? '열렸습니다' : '닫혔습니다'}. 다시 주문하세요.`;
            return json({ error }, 409);
        }
    }
    // "당일"은 지금 열려 있는 장이고, 닫혀 있으면 다음에 열리는 장이다. 한국 낮에 오늘 밤 장을 예약할 수 있다.
    const close = nextSession(now, 'close');
    if (
        condition === 'at_close' &&
        close.getTime() - now.getTime() <= AT_CLOSE_MINUTES * MINUTE_MS
    ) {
        return json({ error: '장 마감이 얼마 남지 않았습니다. 시장가로 주문하세요.' }, 409);
    }
    const expiresAt =
        condition === 'at_open'
            ? new Date(nextSession(now, 'open').getTime() + AT_OPEN_MINUTES * MINUTE_MS)
            : timed
              ? close
              : expiryOf({ broker, side, condition, triggerBasis }, validDays, now);
    if ((await getActiveConditionalOrders(db)).length >= MAX_ACTIVE_CONDITIONS) {
        return json({ error: `예약은 ${MAX_ACTIVE_CONDITIONS}개까지 걸 수 있습니다.` }, 409);
    }

    const refusal = await runWithBroker(broker, () => splitRefusal(db, symbol, side, now));
    if (refusal) return json({ error: refusal }, 409);
    // 걸려 있는 짝(익절)의 체결을 먼저 적는다. 건 뒤에 알게 되면, 지금 남은 주식에 맞춘 이 손절의 수량에서 빠진다.
    if (groupId !== null) await inOrderQueue(broker, symbol, () => settleRestingSoon(db, symbol));
    const insert = () =>
        insertConditionalOrder(db, {
            symbol,
            side,
            quantity,
            condition: condition as Condition,
            triggerPrice: timed || triggerBasis !== null ? null : (triggerPrice as number),
            triggerBasis: timed ? null : (triggerBasis as TriggerBasis | null),
            triggerPct: timed || triggerBasis === null ? null : round2(triggerPct as number),
            // 손절과 익절은 늘 묶음 번호를 갖는다. 나중에 반대쪽을 따로 걸어도 짝이 될 수 있다.
            groupId:
                (groupId as string | null) ??
                (side === 'sell' && !timed ? crypto.randomUUID() : null),
            expiresAt,
            requestId: requestId as string | undefined,
        });
    // 화면이 "지금"이라고 적은 지정가다. 누르는 사이 장이 닫혔으면 여느 예약이다: 다음에 열리는 장에 나간다.
    const isNow =
        body.direct === true &&
        orderSession(broker, now) != null &&
        triggerBasis === null &&
        restsAtBroker({ side, condition });
    if (isNow) {
        const { order, refusal } = await restAtOnce(db, { broker, symbol }, insert, now);
        if (refusal) return json({ error: refusal }, 409);
        return viewOf(db, (await getConditionalOrder(db, order.id)) ?? order, now);
    }
    const order = await runWithBroker(broker, insert);
    // 여기서부터는 못 해도 예약은 걸렸다. 증권사에 걸지 못했으면 크론이 1분 안에 다시 건다.
    try {
        const quote = await regularQuote(symbol);
        // 밤에 건 예약이 다음 날 분할을 만나도 견줄 가격이 있어야 한다.
        await markPrice(db, symbol, quote);
        const ready = await readyToRest(db, order, quote, now);
        if (ready === WAITS_REGULAR) await noteCondition(db, order.id, ready);
        else if (ready) await rest(db, order, ready.quote, now);
    } catch (err) {
        console.warn('[conditions] 예약한 뒤의 일을 마치지 못함', symbol, String(err));
    }
    const made = (await getConditionalOrder(db, order.id)) ?? order;
    // 증권사가 받지 않았고 오늘은 더 낼 장이 없다. 예약했다고 하면 안 된다.
    return made.status === 'failed' ? json({ error: made.note }, 409) : viewOf(db, made, now);
}

/** 이미 발동했거나 끝난 예약 — 고쳤다거나 취소했다고 답하면 운영자는 나간 주문을 모른다. */
const tooLate = () => json({ error: '이미 주문이 나갔거나 끝난 예약입니다.' }, 409);

async function amend(id: number, body: Record<string, unknown>): Promise<Response> {
    const db = getDb();
    const { quantity, triggerPrice, triggerPct, validDays, groupId, filled } = body;
    if (quantity === undefined && triggerPrice === undefined && triggerPct === undefined) {
        return json({ error: '바꿀 내용이 없습니다.' }, 400);
    }
    if (quantity !== undefined && !validQuantity(quantity)) {
        return json({ error: '수량은 1 이상의 정수여야 합니다.' }, 400);
    }
    if (filled !== undefined && filled !== 0 && !validQuantity(filled)) {
        return json({ error: '체결 수량을 확인하세요.' }, 400);
    }
    const row = await getConditionalOrder(db, id);
    if (!row) return json({ error: '없는 예약입니다.' }, 404);
    if (row.status !== 'active') return tooLate();
    if (triggerPrice !== undefined && (row.triggerPrice == null || !validPrice(triggerPrice))) {
        return json({ error: '조건 가격을 확인하세요.' }, 400);
    }
    if (triggerPct !== undefined && (row.triggerBasis == null || !validPct(triggerPct))) {
        return json({ error: BAD_PCT }, 400);
    }
    const timed = isTimed(row);
    if (validDays !== undefined && (timed || !VALID_DAYS.includes(validDays as number))) {
        return json({ error: '유효 기간은 당일 또는 30일입니다.' }, 400);
    }
    if (
        groupId !== undefined &&
        (typeof groupId !== 'string' || !GROUP_ID.test(groupId) || row.side !== 'sell' || timed)
    ) {
        return json({ error: '손절과 익절만 함께 묶을 수 있습니다.' }, 400);
    }
    const now = new Date();
    const refusal = await runWithBroker(row.broker, () =>
        splitRefusal(db, row.symbol, row.side, now),
    );
    if (refusal) return json({ error: refusal }, 409);
    // 오늘까지인 예약을 정규장이 끝난 뒤에(오늘 주문은 애프터장까지 살아 있다) 고쳤다. 끝난 시각 그대로 두면 고쳤다고 답하고 곧바로
    // 만료된다.
    const isOver = !timed && row.expiresAt <= now;
    const changes = {
        quantity,
        triggerPrice,
        groupId,
        expiresAt: validDays !== undefined || isOver ? expiryOf(row, validDays, now) : undefined,
        setAt: now,
        ...(triggerPct === undefined
            ? {}
            : { triggerPct: round2(triggerPct), condition: directionOf(triggerPct) }),
    };
    const quote = await regularQuote(row.symbol).catch(() => null);
    if (triggerPrice !== undefined || triggerPct !== undefined) {
        // 방향은 그대로라, 현재가 너머로 고치면 1분 안에(장이 닫혀 있으면 열리자마자) 주문이 체결된다. 걸 때처럼
        // 여기서도 막는다.
        if (quote?.price == null) {
            return json({ error: '시세를 읽지 못해 수정하지 않았습니다. 다시 시도하세요.' }, 502);
        }
        const next = {
            condition: changes.condition ?? row.condition,
            triggerPrice: triggerPrice === undefined ? row.triggerPrice : String(triggerPrice),
            triggerBasis: row.triggerBasis,
            triggerPct:
                changes.triggerPct === undefined ? row.triggerPct : String(changes.triggerPct),
        };
        const price = await tradedPrice(row.symbol, quote.price, now);
        // 시가와 전일 종가는 날마다 다시 정해진다. 장이 끝났으면 지금 아는 것은 지난 장의 기준이다.
        const knowable = row.triggerBasis == null || isEtRegularSessionOpen(now);
        if (knowable && isConditionMet(next, { ...quote, price }, now)) {
            return json(
                { error: '현재가가 이미 그 조건에 맞습니다. 바로 주문하려면 시장가를 쓰세요.' },
                409,
            );
        }
    }
    const ready = await readyToRest(db, row, quote, now);
    const amended = await amendReservation(db, row, changes, filled, ready, now);
    if (amended === 'gone') return tooLate();
    if (amended === 'busy') {
        const error =
            '증권사에 걸린 주문의 취소가 아직 확정되지 않아 고치지 않았습니다. 잠시 뒤 다시 시도하세요.';
        return json({ error }, 409);
    }
    if (amended.status === 'failed') {
        // 앞의 주문은 이미 거뒀고 오늘은 더 낼 장이 없다. 그대로 걸려 있는 줄 알면 안 된다.
        return json({ error: `고치지 못했고 이 예약은 끝났습니다. ${amended.note}` }, 409);
    }
    return viewOf(db, amended, now);
}

async function cancel(id: number): Promise<Response> {
    const db = getDb();
    let done: Awaited<ReturnType<typeof cancelReservation>>;
    try {
        done = await cancelReservation(db, id);
    } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        const error =
            err instanceof UnknownOutcomeError
                ? `취소됐는지 확인하지 못했습니다: ${why}. 목록에 남아 있으면 다시 취소하세요.`
                : `증권사에 걸린 주문을 취소하지 못했습니다: ${why}`;
        return json({ error }, 502);
    }
    // 취소가 늦어 다 체결됐으면 예약은 나간 것이다.
    if (!done || done.reservation.status !== 'canceled') return tooLate();
    const { reservation, order, isLost } = done;
    if (isLost) {
        // 증권사 앱에서 정정한 주문이 이어 살아 있는데 그 번호를 모른다. 취소했다고 하면 그것이 체결된다.
        const error =
            '예약은 취소했지만 증권사 앱에서 정정한 주문이 남아 있을 수 있습니다. 대기 목록을 확인하세요.';
        return json({ error }, 409);
    }
    // 걸려 있었으면 그 주문에서 거둔 수량이다. 그사이 체결된 것까지 취소했다고 하지 않는다.
    const quantity = order ? order.quantity - order.filledQuantity : reservation.quantity;
    return json({
        order: { ...reservation, quantity },
        // 확정되기 전이거나 걸렸는지 모르는 주문이 남아 있으면 "취소했다"고 하지 않는다.
        pending: order != null && order.resolvedAt == null,
        // 그 주문. 화면이 이것이 끝날 때까지 지켜본다.
        placedId: order?.id ?? null,
    });
}

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method === 'GET') {
        const db = getDb();
        const now = new Date();
        // 감시 크론은 장중에만 돈다. 밤에 끝난 예약이 다음 개장에 나갈 것처럼 보이면 안 된다.
        await expireConditionalOrders(db, now);
        return json(await viewsOf(db, await getRecentConditionalOrders(db), now));
    }
    if (req.method !== 'POST') return new Response(null, { status: 405 });

    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    if (body.action !== 'cancel' && body.action !== 'amend') {
        return inRequestQueue(body.requestId, () => create(body));
    }

    if (typeof body.id !== 'number' || !Number.isInteger(body.id)) {
        return json({ error: 'id가 필요합니다' }, 400);
    }
    return body.action === 'amend' ? amend(body.id, body) : cancel(body.id);
}

export const GET = handler;
export const POST = handler;
