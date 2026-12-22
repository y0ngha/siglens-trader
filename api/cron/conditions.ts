import { isEtRegularSessionOpen, minutesUntilUsMarketClose } from '@y0ngha/siglens-core';
import { verifyCronSecret } from '../_lib/cron-auth.js';
import { getDb } from '../_lib/db.js';
import {
    expireConditionalOrders,
    getActiveConditionalOrders,
    cancelConditionGroup,
    reactivateConditionalOrder,
    recordConditionalOutcome,
    resolveConditionalOrder,
    type ConditionalOrder,
} from '../../lib/db/conditional-orders.js';
import { fetchLivePriceDetail, type LivePriceDetail } from '../../lib/data/live-price.js';
import { etDayStart, etMinutesOfDay } from '../../lib/analysis/daily-bars.js';
import { OPEN_MINUTE, sessionOpen, sessionPreviousClose } from '../_lib/session.js';
import { AT_CLOSE_MINUTES } from '../conditions.js';
import { submitManualOrder } from '../orders.js';

/**
 * 예약 주문 감시 — 정규장 중 1분마다 걸려 있는 조건을 보고, 맞으면 수동 주문을 낸다.
 *
 * - % 조건은 틱마다 그날의 시가 · 전일 종가로 기준 가격을 다시 계산한다. 시가가 확실하지 않은 동안(개장 직후 몇 분)은
 *   판단하지 않는다.
 * - 가격 조건은 **두 번 읽어 둘 다 맞을 때만** 낸다. 깨진 시세 한 틱이 손절 조건을 건드려 실제 주문이 나가면 안 된다
 *   (execute의 재난 손절 재확인과 같은 이유). 시세를 못 읽으면 그 틱은 넘긴다 — 0이나 직전 값으로 판단하지 않는다.
 * - 발동은 `active → triggered`의 원자적 전이를 먼저 잡고 주문을 낸다. 못 잡았으면(다른 틱·취소가 이겼다) 내지 않는다.
 * - 주문이 거부되면(봇의 주식, 잔고 부족) `failed`로 남기고 **다시 시도하지 않는다** — 같은 조건이 매 분
 *   주문을 두드리는 것보다 운영자가 보고 다시 거는 쪽이 낫다. 주문을 내기 전의 일시 장애(5xx, 주문 없음)만 되돌려 다시 본다.
 * - 주문이 나갔을 수 있는데 결말을 모르면 실패로 적지 않는다(`triggered` + 사유) — 다시 걸면 두 번째 주문이 된다.
 * - 감사 행(`cron_runs`)은 쓰지 않는다. 조건 주문 행 자체가 기록이다(발동 가격·시각·낸 주문·사유).
 * - 알림은 보내지 않는다.
 */
const MINUTE_MS = 60_000;

const quoteOf = (symbol: string): Promise<LivePriceDetail | null> =>
    fetchLivePriceDetail(symbol, { log: false }).catch(() => null);

/** 이 조건이 지금 보는 가격. 기준(시가 · 전일 종가)을 모르면 null. */
function triggerPriceOf(
    order: ConditionalOrder,
    quote: LivePriceDetail | null,
    now: Date,
): number | null {
    if (order.triggerBasis == null) return Number(order.triggerPrice);
    const basis = (order.triggerBasis === 'open' ? sessionOpen : sessionPreviousClose)(quote, now);
    return basis == null ? null : basis * (1 + Number(order.triggerPct) / 100);
}

function met(order: ConditionalOrder, quote: LivePriceDetail | null, now: Date): boolean {
    const price = quote?.price;
    const trigger = triggerPriceOf(order, quote, now);
    if (price == null || trigger == null || !Number.isFinite(trigger)) return false;
    return order.condition === 'price_gte' ? price >= trigger : price <= trigger;
}

const isTimed = (order: ConditionalOrder) =>
    order.condition === 'at_close' || order.condition === 'at_open';

async function handler(req: Request): Promise<Response> {
    if (!verifyCronSecret(req)) return new Response('Unauthorized', { status: 401 });
    const db = getDb();
    const now = new Date();
    const expired = await expireConditionalOrders(db, now);
    if (!isEtRegularSessionOpen(now)) {
        return Response.json({ skipped: true, reason: 'market_closed', expired });
    }
    const active = await getActiveConditionalOrders(db);
    if (active.length === 0) return Response.json({ active: 0, expired, fired: 0 });

    const minutesLeft = minutesUntilUsMarketClose(now, etMinutesOfDay(now));
    const openedAt = new Date(etDayStart(now).getTime() + OPEN_MINUTE * MINUTE_MS);
    const symbols = [...new Set(active.filter((o) => !isTimed(o)).map((o) => o.symbol))];
    const quotes = new Map(
        await Promise.all(symbols.map(async (s) => [s, await quoteOf(s)] as const)),
    );

    let fired = 0;
    // 한 건씩 — 같은 계좌·종목의 조건 둘이 같은 주식을 두고 다투면 먼저 건 쪽이 먼저 나간다.
    for (const order of active) {
        try {
            let firedPrice: number | null = null;
            if (order.condition === 'at_close') {
                if (minutesLeft > AT_CLOSE_MINUTES) continue;
            } else if (order.condition === 'at_open') {
                // 장중에 건 "장 시작" 예약은 다음 장의 것이다. 열리는 순간에는 증권사가 아직 닫힌 것으로 보고 거절할 수
                // 있고, 거절된 예약은 다시 나가지 않는다 — 1분 뒤에 낸다.
                if (order.createdAt >= openedAt || now.getTime() - openedAt.getTime() < MINUTE_MS)
                    continue;
            } else {
                if (!met(order, quotes.get(order.symbol) ?? null, now)) continue;
                const again = await quoteOf(order.symbol);
                if (!met(order, again, now)) continue;
                firedPrice = again!.price;
            }
            if (!(await resolveConditionalOrder(db, order.id, 'triggered', firedPrice))) continue;
        } catch (err) {
            // 발동을 잡기 전의 실패 — 조건은 active로 남아 다음 틱이 다시 본다.
            console.error('[conditions] 조건 확인 실패', { id: order.id, error: String(err) });
            continue;
        }
        let outcome: Parameters<typeof recordConditionalOutcome>[2];
        try {
            const res = await submitManualOrder(db, {
                broker: order.broker,
                symbol: order.symbol,
                side: order.side as 'buy' | 'sell',
                quantity: order.quantity,
            });
            const body = (await res.json().catch(() => ({}))) as {
                error?: string;
                order?: { id?: number; status?: string; rejectReason?: string | null };
            };
            const note = body.error ?? `HTTP ${res.status}`;
            // 응답에 주문이 없으면 주문을 내기 전에 막힌 것이다(`submitManualOrder`는 장부에 적은 뒤의 응답에 늘 주문을 싣는다).
            if (!res.ok && !body.order && res.status >= 500) {
                // 일시 장애(매도 가능 수량 조회 실패 등) — 주문은 나가지 않았다. 30일짜리 손절 조건이 조회 한 번의
                // 실패로 죽으면 안 되므로 되돌려 다음 틱이 다시 본다.
                await reactivateConditionalOrder(db, order.id, `다시 시도합니다: ${note}`);
                continue;
            }
            const rejected = body.order?.status === 'rejected';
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
        // 짝 조건(손절 + 익절): 주문이 나갔거나 나갔을 수 있으면 나머지를 취소한다. 나가지 않은 것이 확실하면
        // (failed) 짝을 남긴다. 한쪽이 거절됐다고 다른 쪽 보호까지 사라지면 안 된다.
        if (order.groupId && !outcome.failed) {
            await cancelConditionGroup(db, order.groupId, order.id).catch((err) =>
                console.error('[conditions] 짝 조건 취소 실패', {
                    id: order.id,
                    error: String(err),
                }),
            );
        }
    }
    return Response.json({ active: active.length, expired, fired });
}

export const GET = handler;
