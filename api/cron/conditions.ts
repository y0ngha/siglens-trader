import { isEtRegularSessionOpen, minutesUntilUsMarketClose } from '@y0ngha/siglens-core';
import { verifyCronSecret } from '../_lib/cron-auth.js';
import { getDb } from '../_lib/db.js';
import { getReservationOrders } from '../../lib/db/manual-orders.js';
import {
    expireConditionalOrders,
    getActiveConditionalOrders,
    getConditionalOrder,
    reactivateConditionalOrder,
    recordConditionalOutcome,
    resolveConditionalOrder,
    type ConditionalOrder,
} from '../../lib/db/conditional-orders.js';
import type { Db } from '../../lib/db/index.js';
import { fetchLivePriceDetail, type LivePriceDetail } from '../../lib/data/live-price.js';
import { etDayStart, etMinutesOfDay } from '../../lib/analysis/daily-bars.js';
import { isConditionMet, isTimed } from '../_lib/condition-trigger.js';
import {
    adoptLostOrders,
    cancelPartner,
    inOrderQueue,
    isRateLimited,
} from '../_lib/manual-orders.js';
import { whereIs } from '../_lib/resting.js';
import { OPEN_MINUTE, todaysQuote } from '../_lib/session.js';
import { isSplitPending, NO_SPLITS, settleSplits, withPriorClose } from '../_lib/stock-splits.js';
import { AT_CLOSE_MINUTES } from '../conditions.js';
import { sendQueued } from '../orders.js';

/**
 * 예약 주문 감시 — 정규장 중 1분마다 걸려 있는 조건을 보고, 맞으면 수동 주문을 낸다.
 *
 * - 여기서 보는 것은 증권사에 걸어 둘 수 없는 것뿐이다: 손절과 돌파 매수, 장 시작과 장 마감, 그리고 증권사가 오늘 지정가를 받지
 *   않은 것. 나머지는 증권사에 걸려 있거나 곧 걸린다(`cron/resting.ts`). 여기서도 내면 두 번 나간다.
 * - % 조건은 틱마다 그날의 시가 · 전일 종가로 기준 가격을 다시 계산한다. 시가가 확실하지 않은 동안(개장 직후 몇 분)은
 *   판단하지 않는다.
 * - 가격 조건은 **두 번 읽어 둘 다 맞을 때만** 낸다. 깨진 시세 한 틱이 손절 조건을 건드려 실제 주문이 나가면 안 된다
 *   (execute의 재난 손절 재확인과 같은 이유). 시세를 못 읽거나 오늘 장의 시세가 아니면 그 틱은 넘긴다 — 0이나 직전 값으로
 *   판단하지 않는다. 시간외 가격은 보지 않는다.
 * - 판단하기 전에 주식 분할을 반영한다(`_lib/stock-splits.ts`). 10:1 분할로 가격이 1/10이 됐다고 손절이 나가면 안 되고,
 *   장 시작 예약도 새 수량으로 나가야 한다.
 * - 발동은 `active → triggered`의 원자적 전이를 먼저 잡고 주문을 낸다. 못 잡았으면(다른 틱·취소가 이겼다) 내지 않는다.
 * - 손절이 나가기 전에 짝(익절)의 주문을 거둔다(`claim`). 짝의 수량은 체결을 장부에 적을 때 줄어든다(`settleReservation`).
 * - 매도는 팔 수 있는 만큼만 낸다(`upTo`). 100주에 건 손절이 그사이 50주를 판 뒤에 발동하면 남은 50주를 판다. 계좌에 있는데
 *   다른 주문에 묶여 있는 것(`left`)은 예약에 남겨 다음 틱에 다시 판다. 일부가 묶였다고 전부 안 팔거나, 풀린 것만 팔고 끝내면 안 된다.
 * - 주문이 거부되면(팔 주식이 없다, 잔고 부족) `failed`로 남기고 **다시 시도하지 않는다** — 같은 조건이 매 분
 *   주문을 두드리는 것보다 운영자가 보고 다시 거는 쪽이 낫다. 주문을 내기 전의 일시 장애(5xx, 주문 없음)만 되돌려 다시 본다.
 * - 주문이 나갔을 수 있는데 결말을 모르면 실패로 적지 않는다(`triggered` + 사유) — 다시 걸면 두 번째 주문이 된다.
 * - 감사 행(`cron_runs`)은 쓰지 않는다. 조건 주문 행 자체가 기록이다(발동 가격·시각·낸 주문·사유).
 * - 알림은 보내지 않는다.
 */
const MINUTE_MS = 60_000;
/** 장 시작 예약이 오늘 첫 시세(와 분할인지)를 기다리는 시간. */
const QUOTE_WAIT_MS = 5 * MINUTE_MS;

const RATE_LIMITED = '증권사가 바빠 받지 않았습니다. 1분 뒤 다시 냅니다.';
/** 팔 주식이 없다고 처음 들었을 때의 사유. 이것이 적힌 채로 다음 분에도 없으면 끝낸다. */
const NO_SHARES = '팔 주식이 없습니다. 1분 뒤 한 번 더 확인합니다.';

/**
 * 조건이 맞은 예약의 발동을 잡는다. 못 잡았으면 undefined: 조건을 보는 사이 고쳤거나 끝났거나, 그사이 장이 닫혔다. 고친 것은 다음 틱이
 * 새 조건으로 다시 본다.
 *
 * 매도면 짝(익절)의 주문부터 거둔다. 그사이 체결된 만큼은 그때 이 예약에서 빠지므로 수량은 거둔 뒤의 것이다. 이미 `inOrderQueue`
 * 안에서 부른다.
 */
async function claim(
    db: Db,
    seen: ConditionalOrder,
    price: number | null,
): Promise<ConditionalOrder | undefined> {
    if (!isEtRegularSessionOpen(new Date())) return undefined;
    if (seen.side === 'sell') {
        await adoptLostOrders(db, seen.symbol);
        await cancelPartner(db, seen);
    }
    const now = await getConditionalOrder(db, seen.id);
    const isSame =
        now?.condition === seen.condition &&
        now.triggerPrice === seen.triggerPrice &&
        now.triggerPct === seen.triggerPct;
    return isSame ? resolveConditionalOrder(db, now.id, 'triggered', price, now) : undefined;
}

async function handler(req: Request): Promise<Response> {
    if (!verifyCronSecret(req)) return new Response('Unauthorized', { status: 401 });
    const db = getDb();
    const now = new Date();
    const expired = await expireConditionalOrders(db, now);
    if (!isEtRegularSessionOpen(now)) {
        return Response.json({ skipped: true, reason: 'market_closed', expired });
    }
    const waiting = await getActiveConditionalOrders(db);
    if (waiting.length === 0) return Response.json({ active: 0, expired, fired: 0 });

    const minutesLeft = minutesUntilUsMarketClose(now, etMinutesOfDay(now));
    const openedAt = new Date(etDayStart(now).getTime() + OPEN_MINUTE * MINUTE_MS);
    const quoteOf = (symbol: string): Promise<LivePriceDetail | null> =>
        fetchLivePriceDetail(symbol, { log: false }).catch(() => null);
    const todays = (quote: LivePriceDetail | null | undefined) => todaysQuote(quote, now);
    // 시각 예약은 가격을 보지 않지만, 나갈 때의 수량은 분할을 반영한 것이어야 한다. 증권사에 걸려 있는 예약의 종목도 읽는다: 오늘 본
    // 가격을 적어 두어야 내일 아침에 분할을 알아본다.
    const symbols = [
        ...new Set(
            waiting
                .filter((o) => o.condition !== 'at_close' || minutesLeft <= AT_CLOSE_MINUTES)
                .map((o) => o.symbol),
        ),
    ];
    const quotes = new Map(
        await Promise.all(symbols.map(async (s) => [s, await quoteOf(s)] as const)),
    );
    // 분할을 살피지 못했다고 손절까지 멈추지 않는다.
    const { hold, priorClose } = await settleSplits(db, quotes, now).catch((err) => {
        console.error('[conditions] 분할 확인 실패', err);
        return NO_SPLITS;
    });
    // 분할이 예약의 가격과 수량을 바꿨을 수 있다.
    const active = await getActiveConditionalOrders(db);
    const sent = await getReservationOrders(db, openedAt);

    let fired = 0;
    // 한 건씩 — 같은 계좌·종목의 조건 둘이 같은 주식을 두고 다투면 먼저 건 쪽이 먼저 나간다.
    for (const order of active) {
        if (!isTimed(order) && whereIs(order, sent.get(order.id) ?? [], now) !== 'watching') {
            continue;
        }
        let firedPrice: number | null = null;
        try {
            const unclear = hold.has(order.symbol);
            if (isTimed(order)) {
                if (order.condition === 'at_close') {
                    if (minutesLeft > AT_CLOSE_MINUTES) continue;
                } else {
                    // 장중에 건 "장 시작" 예약은 다음 장의 것이다. 열리는 순간에는 증권사가 아직 닫힌 것으로 보고 거절할 수
                    // 있고, 거절된 예약은 다시 나가지 않는다 — 1분 뒤에 낸다.
                    const sinceOpen = now.getTime() - openedAt.getTime();
                    if (order.createdAt >= openedAt || sinceOpen < MINUTE_MS) continue;
                    // 밤사이 분할이 있었으면 수량이 다르다. 오늘 체결을 보고 낸다.
                    const known = !unclear && todays(quotes.get(order.symbol));
                    if (!known && sinceOpen < QUOTE_WAIT_MS) continue;
                    // 오늘 체결을 못 봤으면 가격으로는 모른다. 오늘로 적힌 분할이 있으면 사지 않는다.
                    if (!known && order.side === 'buy') {
                        const { symbol } = order;
                        if (await isSplitPending(db, symbol, now).catch(() => false)) continue;
                    }
                }
                // 끝내 모르면 파는 것은 내고 사는 것은 내지 않는다. 1:10 병합이면 열 배를 산다.
                if (unclear && order.side === 'buy') continue;
            } else {
                if (unclear) continue;
                const met = (quote: LivePriceDetail | null) =>
                    quote != null &&
                    isConditionMet(order, withPriorClose(quote, priorClose.get(order.symbol)), now);
                if (!met(todays(quotes.get(order.symbol)))) continue;
                const again = todays(await quoteOf(order.symbol));
                if (!met(again)) continue;
                firedPrice = again!.price;
            }
        } catch (err) {
            console.error('[conditions] 조건 확인 실패', { id: order.id, error: String(err) });
            continue;
        }
        let outcome: Parameters<typeof recordConditionalOutcome>[2];
        let claimed: ConditionalOrder | undefined;
        try {
            // 짝을 거두고 발동을 잡고 주문을 내기까지 그 종목의 줄 하나에서 한다. 사이에 익절이 다시 걸리거나 다른 매도가 끼면
            // 둘 다 나간다.
            const res = await inOrderQueue(order.broker, order.symbol, async () => {
                claimed = await claim(db, order, firedPrice);
                return (
                    claimed &&
                    sendQueued(db, {
                        symbol: claimed.symbol,
                        side: claimed.side as 'buy' | 'sell',
                        quantity: claimed.quantity,
                        upTo: true,
                        conditionId: claimed.id,
                    })
                );
            });
            if (!res) continue;
            const body = (await res.json().catch(() => ({}))) as {
                error?: string;
                order?: { id?: number; status?: string; rejectReason?: string | null };
                /** 묶여 있어 팔지 못한 수량. */
                left?: number;
                /** 팔 주식이 모자라 거절했으면, 팔 수 있는 수량. */
                manualSellable?: number;
            };
            const note = body.error ?? `HTTP ${res.status}`;
            // 응답에 주문이 없으면 주문을 내기 전에 막힌 것이다(`sendQueued`는 장부에 적은 뒤의 응답에 늘 주문을 싣는다).
            if (!res.ok && !body.order && res.status >= 500) {
                // 일시 장애(매도 가능 수량 조회 실패 등) — 주문은 나가지 않았다. 30일짜리 손절 조건이 조회 한 번의
                // 실패로 죽으면 안 되므로 되돌려 다음 틱이 다시 본다.
                await reactivateConditionalOrder(db, order.id, `다시 시도합니다: ${note}`);
                continue;
            }
            // 잔고가 잠깐 비어 올 수 있다. 다음 분에도 없을 때만 끝낸다.
            if (!body.order && body.manualSellable === 0 && order.note !== NO_SHARES) {
                await reactivateConditionalOrder(db, order.id, NO_SHARES);
                continue;
            }
            const rejected = body.order?.status === 'rejected';
            if (rejected && isRateLimited(body.order?.rejectReason)) {
                await reactivateConditionalOrder(db, order.id, RATE_LIMITED);
                continue;
            }
            if (body.order && !rejected && body.left) {
                const rest = `${body.left}주는 다른 주문에 묶여 있어 풀리는 대로 팝니다.`;
                await reactivateConditionalOrder(db, order.id, rest, body.left);
                fired++;
                continue;
            }
            outcome = {
                // 주문이 실린 오류 응답은 "결말을 모른다"다(브로커 호출이 던졌다, 주문 번호를 못 받았다, 기록에 실패했다) —
                // 실패로 적으면 운영자가 다시 걸어 두 번째 주문이 나간다. `triggered`로 두고 사유만 남긴다.
                failed: rejected || (!res.ok && !body.order),
                manualOrderId: body.order?.id,
                note: res.ok
                    ? rejected
                        ? `주문 거절: ${body.order?.rejectReason ?? '사유 없음'}`
                        : undefined
                    : note,
            };
        } catch (err) {
            if (!claimed) {
                // 발동을 잡기 전의 실패 — 조건은 active로 남아 다음 틱이 다시 본다.
                console.error('[conditions] 발동하지 못함', { id: order.id, error: String(err) });
                continue;
            }
            outcome = { failed: true, note: err instanceof Error ? err.message : String(err) };
        }
        fired++;
        // 결과 기록의 실패를 "주문 실패"로 적지 않는다 — 주문은 이미 나갔을 수 있다. 행은 `triggered`로 남고
        // (다시 나가지 않는다) 주문 자체는 수동 주문 목록에 있다.
        await recordConditionalOutcome(db, order.id, outcome).catch((err) =>
            console.error('[conditions] 결과 기록 실패', {
                id: order.id,
                outcome,
                error: String(err),
            }),
        );
    }
    return Response.json({ active: active.length, expired, fired });
}

export const GET = handler;
