import { isEtRegularSessionOpen, minutesUntilUsMarketClose } from '@y0ngha/siglens-core';
import { verifyCronSecret } from '../_lib/cron-auth.js';
import { getDb } from '../_lib/db.js';
import {
    BLOCKED_OUTSIDE,
    getReservationOrders,
    isBlockedByOpposite,
    isPartnerSelling,
    isUnsent,
    PASSING_NOTES,
} from '../../lib/db/manual-orders.js';
import {
    endConditionalOrder,
    expireConditionalOrders,
    getActiveConditionalOrders,
    getConditionalOrder,
    noteCondition,
    type ConditionalOrder,
} from '../../lib/db/conditional-orders.js';
import type { Db } from '../../lib/db/index.js';
import type { LivePriceDetail } from '../../lib/data/live-price.js';
import { etDayStart, etMinutesOfDay } from '../../lib/analysis/daily-bars.js';
import { regularSession } from '../../lib/market-session.js';
import { isConditionMet, isTimed } from '../_lib/condition-trigger.js';
import { perBroker } from '../_lib/brokers.js';
import { adoptLostOrders, cancelPartner, inOrderQueue } from '../_lib/manual-orders.js';
import { hasOutsideBuy } from '../_lib/open-orders.js';
import { regularQuote } from '../_lib/regular-quote.js';
import { MAX_PER_SESSION, whereIs } from '../_lib/resting.js';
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
 * - **예약은 다 팔릴 때까지 살아 있다.** 증권사에 걸어 둔 익절과 같다. 여기서는 주문을 내기만 하고, 그 결과를 예약에 옮기는 것은 주문을
 *   장부에 적는 트랜잭션이다(`settleReservation`): 체결된 만큼 수량이 줄고, 다 체결되면 끝나고, 거절되면 실패다. 접수되지 않았거나 일부만
 *   체결되고 끝났으면 남은 만큼을 다음 틱이 다시 판다. 어디서 서버가 멈춰도 같다.
 * - 한 예약이 두 번 나가지 않게 하는 것은 주문을 적는 관문(`insertManualOrder`)이다. 낸 주문의 결말이 나기 전에는 또 내지 않는다.
 * - 손절을 내기 전에 짝(익절)의 주문을 거둔다(`ready`). 짝의 수량은 체결을 장부에 적을 때 줄어든다.
 * - 매도는 팔 수 있는 만큼만 낸다(`upTo`). 100주에 건 손절이 그사이 50주를 판 뒤에 발동하면 남은 50주를 판다. 계좌에 있는데
 *   다른 주문에 묶여 있는 것은 예약에 남아 다음 틱에 다시 판다. 일부가 묶였다고 전부 안 팔거나, 풀린 것만 팔고 끝내면 안 된다.
 * - 주문을 내기 전에 막히면(팔 주식이 없다) `failed`로 남기고 **다시 시도하지 않는다** — 같은 조건이 매 분 주문을 두드리는 것보다
 *   운영자가 보고 다시 거는 쪽이 낫다. 일시 장애(5xx)면 까닭만 적고 다음 틱이 다시 본다.
 * - 계좌마다 따로 건 틱이다(`perBroker`). 한 증권사가 답하지 않는다고 다른 계좌의 손절이 기다리면 안 된다.
 * - 감사 행(`cron_runs`)은 쓰지 않는다. 조건 주문 행 자체가 기록이다(발동 가격·시각·낸 주문·사유).
 * - 알림은 보내지 않는다.
 */
const MINUTE_MS = 60_000;
/** 장 시작 예약이 오늘 첫 시세(와 분할인지)를 기다리는 시간. */
const QUOTE_WAIT_MS = 5 * MINUTE_MS;

const NO_SHARES = '팔 주식이 없습니다. 1분 뒤 한 번 더 확인합니다.';
const PARTNER_ALIVE = '걸어 둔 익절을 취소하는 중입니다. 1분 뒤 팝니다.';
const RETRY = '다시 시도합니다: ';
/** 조건이 다시 풀리면 지우는 사유. 며칠 뒤에도 "1분 뒤"라고 적혀 있으면 안 된다. */
const isPassing = (note: string | null) =>
    note != null &&
    ([...PASSING_NOTES, NO_SHARES, PARTNER_ALIVE].includes(note) ||
        note.startsWith(RETRY) ||
        /^\d+주는 /.test(note));

/** 한 번의 답으로 정하면 안 되는 일을 예약마다 마지막으로 본 것. 조건이 풀리거나 주문을 내면 지운다. */
const lastSeen = new Map<number, { what: Doubt; at: number }>();
/** 팔 주식이 없다고 한다, 익절을 거두지 못했다. */
type Doubt = 'empty' | 'partner';
/**
 * 앞에 봤을 때도 같았는가. 장이 바뀌었거나 서버가 다시 떴으면 처음 본 것이다. 몇 분 전인지로 세지 않는다: 증권사가 느려 한 틱이 몇 분씩
 * 걸리면 늘 처음 본 것이 되어 손절이 나가지 않는다.
 */
function isRepeated(id: number, what: Doubt): boolean {
    const last = lastSeen.get(id);
    lastSeen.set(id, { what, at: Date.now() });
    return last?.what === what && last.at >= regularSession(new Date()).start;
}

/**
 * 조건이 맞은 예약을 지금 내도 되는가. 되면 낼 수량과, 짝을 거두면서 풀린 수량이다. undefined면 내지 않는다: 조건을 보는 사이 고쳤거나
 * 끝났거나, 그사이 장이 닫혔다. 고친 것은 다음 틱이 새 조건으로 다시 본다.
 *
 * 매도면 짝(익절)의 주문부터 거둔다. 그사이 체결된 만큼은 그때 이 예약에서 빠지므로 수량은 거둔 뒤의 것이다. 거두지 못했으면 한 번은
 * 기다린다(`waits`): 둘 다 나가면 짝으로 건 것보다 많이 팔린다. 다음 분에도 거두지 못했으면 판다. 취소 하나가 손절을 계속 막으면 안 된다.
 * 이미 `inOrderQueue` 안에서 부른다.
 */
async function ready(
    db: Db,
    seen: ConditionalOrder,
): Promise<{ quantity: number; freed: number } | 'waits' | undefined> {
    if (!isEtRegularSessionOpen(new Date())) return undefined;
    let freed = 0;
    if (seen.side === 'sell') {
        await adoptLostOrders(db, seen.symbol);
        const partner = await cancelPartner(db, seen);
        // 짝이 낸 시장가가 어떻게 됐는지, 익절이 걸렸는지 모르는 것도 거두지 못한 것이다.
        const isAlive = partner.stuck || (await isPartnerSelling(db, seen));
        if (isAlive && !isRepeated(seen.id, 'partner')) return 'waits';
        freed = partner.freed;
    }
    const now = await getConditionalOrder(db, seen.id);
    const isSame =
        now?.status === 'active' &&
        now.condition === seen.condition &&
        now.triggerPrice === seen.triggerPrice &&
        now.triggerPct === seen.triggerPct;
    return isSame ? { quantity: now.quantity, freed } : undefined;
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
        regularQuote(symbol).catch(() => null);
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
    // 한 건씩. 같은 종목의 조건 둘이 같은 주식을 두고 다투면 먼저 건 쪽이 먼저 나간다.
    for (const order of active) {
        const tried = sent.get(order.id) ?? [];
        // 증권사에 걸려 있거나 걸 것이다. 이 예약이 낸 시장가의 결말이 아직이면 그것부터 기다린다.
        if (whereIs(order, tried, now) !== (isTimed(order) ? 'scheduled' : 'watching')) continue;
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
                if (!met(todays(quotes.get(order.symbol)))) {
                    lastSeen.delete(order.id);
                    if (isPassing(order.note)) await noteCondition(db, order.id, null);
                    continue;
                }
                const again = todays(await quoteOf(order.symbol));
                if (!met(again)) continue;
                firedPrice = again!.price;
            }
        } catch (err) {
            console.error('[conditions] 조건 확인 실패', { id: order.id, error: String(err) });
            continue;
        }
        try {
            const sentBefore = tried.filter(
                ({ limitPrice, rejectReason }) =>
                    limitPrice == null &&
                    !isUnsent(rejectReason) &&
                    !isBlockedByOpposite(rejectReason),
            );
            if (sentBefore.length >= MAX_PER_SESSION) {
                // 낼 때마다 다 체결되지 않고 끝난다. 끝없이 내지 않고 사람이 보게 한다.
                const note = `오늘 ${MAX_PER_SESSION}번 냈는데도 다 팔리지 않아 그만뒀습니다. 증권사 앱에서 확인하세요.`;
                await endConditionalOrder(db, order.id, 'failed', note);
                continue;
            }
            // 증권사 앱에서 낸 매수에 막혔던 손절이다. 그것이 아직 있으면 내지 않는다: 거절만 쌓인다.
            const { broker, symbol, note } = order;
            if (note === BLOCKED_OUTSIDE && (await hasOutsideBuy(db, broker, symbol))) continue;
            // 짝을 거두고 주문을 내기까지 그 종목의 줄 하나에서 한다. 사이에 익절이 다시 걸리거나 다른 매도가 끼면 둘 다 나간다.
            const res = await inOrderQueue(order.broker, order.symbol, async () => {
                const go = await ready(db, order);
                if (go === 'waits') {
                    await noteCondition(db, order.id, PARTNER_ALIVE);
                    return undefined;
                }
                return (
                    go &&
                    sendQueued(db, {
                        symbol: order.symbol,
                        side: order.side as 'buy' | 'sell',
                        quantity: go.quantity,
                        upTo: true,
                        freed: go.freed,
                        conditionId: order.id,
                        firedPrice,
                    })
                );
            });
            if (!res) continue;
            const body = (await res.json().catch(() => ({}))) as {
                error?: string;
                /** 냈으면 실려 있다. 됐는지 모르는 것도 그렇다. */
                order?: unknown;
                /** 팔 주식이 모자라 거절했으면, 팔 수 있는 수량. */
                manualSellable?: number;
            };
            if (res.ok || body.order) {
                // 냈다. 그 뒤는 주문을 장부에 적는 쪽이 맡는다.
                lastSeen.delete(order.id);
                fired++;
                continue;
            }
            const why = body.error ?? `HTTP ${res.status}`;
            if (res.status >= 500) {
                // 일시 장애(매도 가능 수량 조회 실패 등). 30일짜리 손절이 조회 한 번의 실패로 끝나면 안 된다.
                await noteCondition(db, order.id, `${RETRY}${why}`);
            } else if (body.manualSellable === 0 && !isRepeated(order.id, 'empty')) {
                // 잔고가 잠깐 비어 올 수 있다. 다음 분에도 없을 때만 끝낸다.
                await noteCondition(db, order.id, NO_SHARES);
            } else {
                await endConditionalOrder(db, order.id, 'failed', why);
            }
        } catch (err) {
            // 나갔으면 주문이 적혀 있고, 아니면 예약이 그대로다. 어느 쪽이든 다음 틱이 이어서 본다.
            console.error('[conditions] 내지 못함', { id: order.id, error: String(err) });
        }
    }
    return Response.json({ active: active.length, expired, fired });
}

export const GET = perBroker(handler);
