import crypto from 'node:crypto';
import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import { getDb } from './_lib/db.js';
import { isAuthenticated } from './_lib/auth.js';
import { getConditionalOrder, getConditionalOrderByRequest } from '../lib/db/conditional-orders.js';
import {
    chainFilled,
    getListedOrder,
    getManualOrder,
    getManualOrderByRequest,
    getRecentManualOrders,
    insertManualOrder,
    isLiveManualOrder,
    getLiveManualOrders,
    originalIdOf,
    replacementKey,
    STILL_BLOCKED,
    updateManualOrder,
    type ManualOrder,
} from '../lib/db/manual-orders.js';
import {
    adoptLost,
    askUntil,
    botShares,
    cancelExitsIfSoldOut,
    cancelManualOrder,
    cancelResting,
    endedText,
    freeReservedCash,
    inOrderQueue,
    inRequestQueue,
    isBotSelling,
    refreshManualOrders,
    REPLACE_ATTEMPTS,
    SETTLE_ATTEMPTS,
    SETTLE_INTERVAL_MS,
    SETTLE_WAIT_MS,
    slippedAway,
    settleRestingSoon,
    sharesHeld,
    syncManualOrder,
    waitUpTo,
} from './_lib/manual-orders.js';
import { resendPastResting } from './_lib/bot-sell.js';
import { AWAITING_SPLIT, isAwaitingSplit } from './_lib/stock-splits.js';
import { activeBroker, configuredBrokers } from '../lib/broker-context.js';
import { executeBuyOrder, executeSellOrder, modifyOrder } from '../lib/trading/orders.js';
import { getBuyingPower, getSellableQuantity } from '../lib/trading/account.js';
import { UnknownOutcomeError, type OrderOutcome } from '../lib/trading/types.js';
import { limitPriceText } from '../lib/trading/_util.js';
import { sleep } from '../lib/sleep.js';

/**
 * 수동 주문 — 운영자가 매매 화면에서 직접 내는 시장가 · 지정가 주문과 그 취소 · 정정.
 *
 * - **봇과 분리**: 장부는 `manual_orders`뿐이다. `trades`·`positions`·`order_tracking`에 쓰지 않으므로 봇의 일일 한도·
 *   손실 차단기·포지션에 닿지 않는다. 매도는 그 계좌의 봇 포지션 수량을 뺀 만큼만 받는다 — 봇의 주식을 팔면 봇의 청산이 깨진다.
 * - **`trading_mode`·킬 스위치와 무관**: 그 둘은 봇의 설정이다. 여기서 나가는 주문은 `dry_run`이어도 그 계좌의 실제 주문이다
 *   (가상 계좌 `paper`만 가짜 돈).
 * - 시장가는 미국 정규장에서만 받는다. 지정가는 가격이 정해져 있으므로 장 시간을 보지 않고 넘긴다 — 받을 수 없는
 *   시간이면 브로커가 거절한다. 주문은 모두 당일 유효다.
 */
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_QUANTITY = 100_000;
const MAX_PRICE = 1_000_000;
const DEFAULT_LIST = 30;
const MAX_LIST = 200;
const CHECK_APP = '다시 누르지 말고 증권사 앱에서 체결 여부를 확인하세요.';
/** 지정가를 받자마자 증권사가 거뒀을 때의 사유. */
const DROPPED_AT_ONCE = '받자마자 취소됐습니다';
/** 현금을 견줄 때의 반올림 오차(USD). */
const CENT = 0.005;

type Db = ReturnType<typeof getDb>;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

const validQuantity = (n: unknown): n is number =>
    typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= MAX_QUANTITY;
const validPrice = (n: unknown): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= MAX_PRICE;

/**
 * 답을 잃은 앞의 요청은 예약이었다: 누른 뒤에 장이 열려, 같은 것이 이번에는 주문으로 왔다. 그대로 내면 두 번 산다. 화면은 이 답을 받으면
 * 새 번호를 쓰므로 한 번 더 누르면 나간다.
 */
const RESERVED_BEFORE: Record<string, string> = {
    active: '앞에서 누른 것이 예약으로 걸려 있습니다. 대기 목록을 확인하세요.',
    triggered: '앞에서 누른 것이 예약으로 나가 체결됐습니다. 내역을 확인하세요.',
};

async function place(db: Db, body: Record<string, unknown> | null): Promise<Response> {
    const broker = body?.broker;
    const symbol = typeof body?.symbol === 'string' ? body.symbol.trim().toUpperCase() : '';
    const side = body?.side;
    const quantity = body?.quantity;
    const limitPrice = body?.limitPrice ?? undefined;
    const requestId = body?.requestId ?? undefined;
    if (typeof broker !== 'string' || !(configuredBrokers() as string[]).includes(broker)) {
        return json({ error: '설정되지 않은 계좌입니다.' }, 400);
    }
    if (!SYMBOL.test(symbol)) return json({ error: '종목을 확인하세요.' }, 400);
    if (side !== 'buy' && side !== 'sell') return json({ error: '매수나 매도를 고르세요.' }, 400);
    if (!validQuantity(quantity)) {
        return json({ error: '수량은 1 이상의 정수여야 합니다.' }, 400);
    }
    if (limitPrice !== undefined && !validPrice(limitPrice)) {
        return json({ error: '지정가를 확인하세요.' }, 400);
    }
    if (requestId !== undefined && !(typeof requestId === 'string' && UUID.test(requestId))) {
        return json({ error: '요청 번호를 확인하세요.' }, 400);
    }
    const reserved = requestId && (await getConditionalOrderByRequest(db, requestId));
    if (reserved) {
        const before =
            RESERVED_BEFORE[reserved.status] ?? '앞에서 누른 예약은 체결되지 않고 끝났습니다.';
        return json({ error: `${before} 새로 내려면 한 번 더 누르세요.` }, 409);
    }
    return submitManualOrder(db, { broker, symbol, side, quantity, limitPrice, requestId });
}

interface NewOrder {
    symbol: string;
    side: 'buy' | 'sell';
    quantity: number;
    /** 없으면 시장가. */
    limitPrice?: number;
    /**
     * 매도 수량이 팔 수 있는 것보다 많으면 거절하지 않고 팔 수 있는 만큼만 판다(예약 매도). 걸어 둔 뒤 일부를 먼저 팔았을 수
     * 있는데, 거절하면 손절이 아무것도 팔지 않고 끝난다.
     */
    upTo?: boolean;
    /**
     * 이 주문을 막는 지정가 가운데 취소해도 되는 것: 주식을 묶고 있는 매도, 토스가 거절하는 반대 방향의 주문. 예약 매도는 무엇이든
     * 치우고 나간다(`all`). 나머지는 예약이 건 것만 치운다(`reserved`). 그것은 앱이 다시 건다.
     */
    clears?: 'all' | 'reserved' | 'none';
    /** 방금 다른 주문을 취소해 풀린 수량. 매도 가능 수량에 조금 늦게 돌아온다. */
    freed?: number;
    /** 매수면, 방금 다른 주문을 취소해 곧 이만큼은 돼야 하는 주문 가능 금액(USD). 이것도 늦게 돌아온다. */
    expectedCash?: number;
    /** 이 주문을 내는 예약과, 값에 닿은 것을 볼 때의 가격(시각 예약이면 없다). */
    conditionId?: number;
    firedPrice?: number | null;
    /**
     * 화면이 만든 요청 번호. 같은 번호가 다시 오면(앞의 응답이 화면에 닿지 못해 다시 눌렀다) 또 내지 않고 앞의 주문을
     * 돌려준다.
     */
    requestId?: string;
}

/**
 * 검증이 끝난 수동 주문 한 건을 낸다 — 매매 화면의 주문과 예약(`cron/conditions.ts`, `_lib/resting.ts`)이 같이 쓴다.
 * 정규장 확인, 계좌·종목별 직렬화, 매도 가드, 장부 기록이 모두 여기 있어 어느 경로든 같은 규칙을 탄다.
 */
export function submitManualOrder(db: Db, order: NewOrder & { broker: string }): Promise<Response> {
    if (order.limitPrice === undefined && !isEtRegularSessionOpen(new Date())) {
        return Promise.resolve(
            json(
                {
                    error: '미국 정규장이 아닙니다. 시장가는 정규장에서만 주문할 수 있습니다.',
                },
                409,
            ),
        );
    }
    return inOrderQueue(order.broker, order.symbol, () => sendQueued(db, order));
}

/**
 * 수동으로 팔 수 있는 수량 = 브로커의 매도 가능 수량(대기 중인 매도 주문이 묶은 주식은 이미 빠져 있다) − 봇 몫.
 * 못 읽으면 throw — 봇의 주식과 경계를 모르는 채로 팔지 않는다.
 */
export async function manualSellable(
    db: Db,
    symbol: string,
): Promise<{ quantity: number; botQuantity: number }> {
    // 봇 몫은 장부에서, 팔 수 있는 수량은 증권사에서 온다. 분할로 한쪽만 바뀌어 있으면 빼는 셈이 틀린다.
    if (await isAwaitingSplit(db, symbol, (await botShares(db, symbol)) > 0)) {
        throw new Error(AWAITING_SPLIT);
    }
    const sellable = await getSellableQuantity(symbol);
    if (sellable == null) throw new Error('증권사가 수량을 주지 않았습니다');
    const botQuantity = await botShares(db, symbol);
    return { quantity: Math.max(0, Math.floor(sellable + 1e-9) - botQuantity), botQuantity };
}

const overSellable = (symbol: string, sellable: { quantity: number; botQuantity: number }) =>
    json(
        {
            error:
                (sellable.quantity > 0
                    ? `${symbol}은(는) ${sellable.quantity}주까지 팔 수 있습니다`
                    : `팔 수 있는 ${symbol} 주식이 없습니다`) +
                (sellable.botQuantity > 0 ? ` (봇 ${sellable.botQuantity}주 제외).` : '.'),
            manualSellable: sellable.quantity,
        },
        409,
    );

/** 이보다 나중에 건 손절, 익절은 옛것이 아니다. 산 주식이 보유에 보이기까지의 시간을 넉넉히 둔다. */
const FRESH_EXIT_MS = 10 * 60 * 1000;
/** 사기 전에 옛 손절, 익절을 치우는 데 기다리는 시간. 증권사에 여러 번 묻고 1초를 두고 다시 확인한다. */
const OLD_EXITS_WAIT_MS = 10_000;
/** 현금이 모자라 거절됐는가. 토스와 가상 계좌는 코드로, 메리츠는 글로 말한다. */
const isShortOfCash = ({ status, rejectReason = '' }: OrderOutcome) =>
    status === 'rejected' &&
    /insufficient-(buying-power|cash)|(금액|예수금|증거금|잔고).{0,12}(부족|초과)/.test(
        rejectReason,
    );

/** `submitManualOrder`의 본체. 이미 그 계좌·종목의 줄(`inOrderQueue`)에 서 있을 때 부른다. */
export async function sendQueued(
    db: Db,
    {
        symbol,
        side,
        quantity: wanted,
        limitPrice,
        upTo = false,
        clears = upTo && side === 'sell' ? 'all' : 'reserved',
        freed = 0,
        expectedCash = 0,
        conditionId,
        firedPrice = null,
        requestId,
    }: NewOrder,
): Promise<Response> {
    const why = clears === 'all' ? 'canceled-for-exit' : 'canceled-for-order';
    const reservedOnly = clears !== 'all';
    /** 값에 닿아 나가는 예약 매도(손절). 주식이 묶여 있으면 풀린 것부터 팔고 나머지는 계속 지킨다. */
    const isExit = upTo && side === 'sell' && limitPrice === undefined;
    /** 계좌에는 있는데 다른 주문에 묶여 있어 이 주문에 담지 못한 수량. */
    let left = 0;
    if (requestId) {
        const already = await getManualOrderByRequest(db, requestId);
        if (already) {
            if (already.symbol !== symbol || already.side !== side || already.quantity !== wanted) {
                return json({ error: '이미 쓴 요청 번호입니다.' }, 409);
            }
            // 결말을 모르는 주문을 "냈다"고 답하지 않는다. 처음 답과 같아야 한다.
            return already.status === 'error'
                ? json(
                      {
                          error: `주문 결과를 확인하지 못했습니다. ${CHECK_APP}`,
                          order: already,
                      },
                      502,
                  )
                : json({ order: already, duplicate: true });
        }
    }
    let quantity = wanted;
    // 수동 몫은 체결된 순서로 세므로(`getManualNetBySymbol`) 앞선 체결을 먼저 적는다. 못 물어도 주문은 낸다. 걸어 두기만 하는
    // 주문은 크론이 방금 다 물은 뒤다. 나눠 건 예약마다 서로를 다시 물으면 호출이 제곱으로 는다.
    if (clears !== 'none') await settleRestingSoon(db, symbol);
    if (side === 'buy') {
        // 증권사 앱에서 다 팔았으면 옛 손절, 익절이 남아 있다. 두면 지금 사는 주식을 1분 안에 판다. 확인이 끝나기 전에 사면, 늦게 온
        // 답은 방금 산 주식을 보고 옛 손절을 남겨 둔다.
        const old = new Date(Date.now() - FRESH_EXIT_MS);
        const checking = cancelExitsIfSoldOut(db, activeBroker(), symbol, old);
        if (!(await waitUpTo(checking, OLD_EXITS_WAIT_MS))) {
            const error =
                '이 종목에 걸어 둔 손절, 익절이 앞서 판 주식의 것인지 확인하지 못해 사지 않았습니다. 다시 시도하거나 그 예약을 먼저 취소하세요.';
            return json({ error }, 502);
        }
        await waitForCash(expectedCash);
    }
    if (side === 'sell') {
        let sellable: Awaited<ReturnType<typeof manualSellable>>;
        let stuck = false;
        try {
            sellable = await manualSellable(db, symbol);
            /** 취소가 확정돼도 풀린 주식은 매도 가능 수량에 조금 늦게 돌아올 수 있다. 손절이면 1분 뒤로 미루느니 조금 더 기다린다. */
            const waitFor = async (expected: number) => {
                const attempts = isExit || freed > 0 ? 2 * SETTLE_ATTEMPTS : SETTLE_ATTEMPTS;
                for (let i = 0; i < attempts && sellable.quantity < expected; i++) {
                    if (i > 0) await sleep(SETTLE_INTERVAL_MS);
                    sellable = await manualSellable(db, symbol);
                }
            };
            if (freed > 0) await waitFor(Math.min(wanted, sellable.quantity + freed));
            if (clears !== 'none' && sellable.quantity < wanted) {
                // 걸어 둔 지정가 매도가 주식을 묶고 있으면 이 매도가 나갈 수 없다. 그 주문을 취소하고 다시 센다.
                const canceled = await cancelResting(db, symbol, 'sell', why, reservedOnly);
                stuck = canceled.stuck;
                const expected = Math.min(wanted, sellable.quantity + canceled.freed);
                await waitFor(expected);
                if (!isExit && sellable.quantity < (stuck ? wanted : expected)) {
                    // 주문이 없는 502라 예약은 다음 틱이 다시 본다.
                    throw new Error(
                        '먼저 걸어 둔 매도를 취소하는 중입니다. 잠시 뒤 다시 시도하세요',
                    );
                }
            }
            // 손절이면 봇의 매도가 어떻게 됐든 확실히 내 것인 만큼은 판다.
            const canSome = isExit && sellable.quantity > 0;
            if (sellable.quantity < wanted && !canSome && (await isBotSelling(db, symbol))) {
                // 주문이 없는 502라 예약은 다음 틱이 다시 본다. 409로 답하면 손절이 여기서 끝난다.
                throw new Error('봇의 매도가 끝나지 않았습니다. 잠시 뒤 다시 시도하세요');
            }
            if (isExit && sellable.quantity < wanted) {
                // 계좌에는 있는데 팔 수 없다: 취소가 늦는 주문이나, 증권사 앱에서 건 주문이 묶고 있다. 409로 답하면 손절이 끝난다.
                // 몇 주가 있는지 셀 수 없으면(봇의 매도가 나가 있다) 아직 있는 것으로 본다. 그래도 지금 팔 수 있는 것은 판다.
                const held = stuck
                    ? wanted
                    : await sharesHeld(db, symbol).then(
                          ({ mine }) => mine,
                          () => wanted,
                      );
                left = Math.max(0, Math.min(wanted, held) - sellable.quantity);
                if (left > 0 && sellable.quantity === 0) {
                    return json({ error: '다른 주문이 주식을 묶고 있습니다.' }, 502);
                }
            }
        } catch (err) {
            return json({ error: `매도 가능 수량을 확인하지 못했습니다: ${message(err)}` }, 502);
        }
        if (upTo && sellable.quantity > 0) quantity = Math.min(wanted, sellable.quantity);
        if (quantity > sellable.quantity) return overSellable(symbol, sellable);
    }

    const clientOrderId = requestId ?? crypto.randomUUID();
    let row: ManualOrder;
    try {
        row = await insertManualOrder(db, {
            symbol,
            side,
            quantity,
            clientOrderId,
            limitPrice,
            conditionId,
            ...(conditionId != null &&
                limitPrice === undefined && { fires: { price: firedPrice, wanted, left } }),
        });
    } catch (err) {
        // 던지지 않는다. 주문이 없는 502라야 예약 감시가 "나가지 않았다"로 알고 되돌린다 — 던지면 30일짜리 손절이 끝난다.
        return json({ error: `주문을 기록하지 못해 내지 않았습니다: ${message(err)}` }, 502);
    }
    let outcome;
    try {
        outcome = await (side === 'buy' ? executeBuyOrder : executeSellOrder)(
            symbol,
            quantity,
            clientOrderId,
            limitPrice,
        );
        if (clears !== 'none') {
            // 토스는 같은 종목에 반대 방향의 대기 주문이 있으면 거절한다. 예약 매도나, 예약이 건 주문 때문에 여기서 끝나면 안 된다.
            const order = { symbol, side, quantity, limitPrice };
            outcome = await resendPastResting(db, order, outcome, why, reservedOnly);
            // 걸어 두기만 한 매수 예약이 현금을 묶고 있다. 예약은 값에 닿은 것이, 그보다 직접 낸 것이 먼저다.
            if (side === 'buy' && isShortOfCash(outcome)) {
                const had = await getBuyingPower('USD').catch(() => 0);
                const { cleared, stuck } = await freeReservedCash(db);
                if (cleared || stuck) {
                    // 풀린 현금도 늦게 돌아온다. 먼저 내면 또 거절된다. 시장가는 얼마가 들지 몰라 늘어난 것만 본다.
                    if (cleared) {
                        await waitForCash(limitPrice ? quantity * limitPrice : had + 2 * CENT);
                    }
                    const key = crypto.randomUUID();
                    outcome = await executeBuyOrder(symbol, quantity, key, limitPrice);
                }
                // 취소가 확정되지 않아 현금이 아직 묶여 있다. 모자란 것으로 끝내지 않는다.
                if (stuck && isShortOfCash(outcome)) {
                    outcome = { ...outcome, rejectReason: STILL_BLOCKED };
                }
            }
        }
    } catch (err) {
        // 예외는 "주문이 안 나갔다"가 아니라 "결말을 모른다"다 — 거절로 닫지 않는다.
        const order = await updateManualOrder(db, row.id, {
            status: 'error',
            rejectReason: message(err),
        }).catch(() => undefined);
        return json(
            {
                error: `주문 결과를 확인하지 못했습니다: ${message(err)}. ${CHECK_APP}`,
                order: order ?? row,
            },
            502,
        );
    }

    // 지정가를 받자마자 거뒀다(메리츠의 `DFD`). 사람이 그사이 취소했을 수는 없다: 이 장에서는 받지 않는 것이다.
    if (limitPrice != null && outcome.status === 'canceled') {
        outcome = { ...outcome, status: 'rejected' as const, rejectReason: DROPPED_AT_ONCE };
    }
    const filledQuantity =
        outcome.filledQuantity ?? (outcome.status === 'filled' ? quantity : undefined);
    // "체결"인데 체결 수량이 0이면 읽지 못한 것이다 — 0주 체결로 닫으면 그 주식이 수동 몫에서 영영 빠진다.
    const status =
        outcome.status === 'filled' && !(filledQuantity && filledQuantity > 0)
            ? 'pending'
            : outcome.status;
    const open = status === 'pending' || status === 'partial';
    // 결말이 안 났는데 브로커 주문 id도 없으면 다시 물을 길이 없다(메리츠: 접수 응답을 못 읽은 경우) —
    // "처리 중"으로 두면 영영 그대로다. 결말 미확정(`error`)으로 남기고 화면이 증권사 앱 확인을 안내한다.
    const unresolvable = open && !outcome.orderId;
    try {
        const order = await updateManualOrder(db, row.id, {
            status: unresolvable ? 'error' : status,
            filledQuantity,
            filledPrice: outcome.avgFilledPrice,
            brokerOrderId: outcome.orderId || undefined,
            rejectReason: unresolvable ? 'no-order-id' : outcome.rejectReason,
            resolvedAt: open ? undefined : new Date(),
        });
        if (side === 'sell' && status === 'filled') {
            await waitUpTo(cancelExitsIfSoldOut(db, row.broker, symbol), SETTLE_WAIT_MS);
        }
        if (unresolvable) {
            return json(
                {
                    error: `주문은 접수됐을 수 있지만 주문 번호를 받지 못했습니다. ${CHECK_APP}`,
                    order: order ?? row,
                },
                502,
            );
        }
        return json({ order: order ?? row });
    } catch (err) {
        // 주문은 이미 나갔다 — 기록 실패를 평범한 오류로 돌려주면 운영자가 다시 눌러 두 번째 주문이 나간다.
        console.error('[orders] 주문 결과 기록 실패', {
            id: row.id,
            status,
            error: message(err),
        });
        return json(
            {
                error: `주문은 나갔지만 결과를 기록하지 못했습니다. ${CHECK_APP}`,
                order: row,
            },
            502,
        );
    }
}

/** 취소로 풀린 현금이 돌아올 때까지 잠깐 기다린다. 먼저 내면 모자란 것으로 거절되고, 앞 주문만 사라진다. 못 읽으면 기다리지 않는다. */
async function waitForCash(expected: number): Promise<void> {
    if (!(expected > 0)) return;
    await askUntil(2 * SETTLE_ATTEMPTS, async () => {
        const cash = await getBuyingPower('USD').catch(() => null);
        return cash == null || cash >= expected - CENT;
    });
}

/** 끝난 주문에 손대려 한 경우의 답 — 무엇으로 끝났는지 말한다. */
const alreadyDone = (order: ManualOrder) => json({ error: endedText(order.status), order }, 409);

/** 취소·정정할 주문을 찾아 그 계좌·종목의 줄에 세운다(같은 종목의 다른 주문과 엇갈리지 않게). */
async function withLiveOrder(
    db: Db,
    id: unknown,
    fn: (order: ManualOrder) => Promise<Response>,
): Promise<Response> {
    if (typeof id !== 'number' || !Number.isInteger(id)) {
        return json({ error: 'id가 필요합니다' }, 400);
    }
    const found = await getManualOrder(db, id);
    if (!found) return json({ error: '없는 주문입니다.' }, 404);
    // 예약이 건 주문만 손대면 예약이 옛 조건으로 다시 건다.
    const owner = found.conditionId && (await getConditionalOrder(db, found.conditionId));
    if (owner && owner.status === 'active') {
        const error = '예약이 건 주문입니다. 그 예약을 수정하거나 취소하세요.';
        return json({ error, order: found }, 409);
    }
    return inOrderQueue(found.broker, found.symbol, async () => {
        // 줄을 서는 동안 끝났을 수 있다 — 다시 읽는다.
        const order = (await getManualOrder(db, id)) ?? found;
        if (!isLiveManualOrder(order)) return alreadyDone(order);
        if (!order.brokerOrderId) {
            return json({ error: `주문 번호를 받지 못한 주문입니다. ${CHECK_APP}`, order }, 409);
        }
        return fn(order);
    });
}

/** 브로커가 취소·정정을 거절했다. 대부분 그사이 체결된 것이라 지금 상태를 다시 읽어 사실대로 답한다. */
async function refused(
    db: Db,
    order: ManualOrder,
    what: '취소' | '정정',
    err: unknown,
): Promise<Response> {
    const latest = await syncManualOrder(db, order).catch(() => order);
    if (!isLiveManualOrder(latest)) return alreadyDone(latest);
    return json({ error: `${what}하지 못했습니다: ${message(err)}`, order: latest }, 502);
}

const cancel = (db: Db, id: unknown) =>
    withLiveOrder(db, id, async (order) => {
        try {
            const latest = await cancelManualOrder(db, order);
            // 0주를 취소했다고 하거나, 이은 주문이 살아 있는데 취소했다고 하면 안 된다.
            return slippedAway(latest) ? alreadyDone(latest) : json({ order: latest });
        } catch (err) {
            if (!(err instanceof UnknownOutcomeError)) return refused(db, order, '취소', err);
            const error = `취소됐는지 확인하지 못했습니다: ${message(err)}. 목록에 남아 있으면 다시 취소하세요.`;
            return json({ error, order }, 502);
        }
    });

/**
 * 정정. 가격만 바꾸면 브로커의 정정을 쓴다. 수량까지 바꾸면 취소하고 새로 낸다 — 토스는 미국 주식의 수량 정정을
 * 받지 않고, 메리츠는 정정 수량의 뜻이 문서에 없다.
 *
 * `quantity`는 화면이 보여준 남은 수량을 몇 주로 바꿀지다. 고치는 사이 체결된 만큼은 뺀다 — 남은 5주를 4주로 바꾸는 동안 2주가
 * 체결됐으면 2주를 더 내야 한다. 4주를 내면 모두 6주를 산다. 그사이의 체결은 그때 화면이 알던 체결 수량(`filled`, 목록의 `chainFilled`)에서
 * 센다: 남은 수량이 준 것으로 세면 증권사 앱에서 일부만 취소한 것까지 산 것으로 센다. `filled`가 없으면(옛 화면) 그때 보여준 남은
 * 수량(`remaining`)으로 센다.
 */
const amend = (db: Db, body: Record<string, unknown>) => {
    const { limitPrice, quantity, remaining: seen, filled } = body;
    if (!validPrice(limitPrice)) return json({ error: '지정가를 확인하세요.' }, 400);
    if (
        (quantity !== undefined && !validQuantity(quantity)) ||
        (seen !== undefined && !validQuantity(seen)) ||
        (filled !== undefined && filled !== 0 && !validQuantity(filled))
    ) {
        return json({ error: '수량은 1 이상의 정수여야 합니다.' }, 400);
    }
    return withLiveOrder(db, body.id, async (stale) => {
        if (stale.limitPrice == null) {
            return json({ error: '지정가 주문만 정정할 수 있습니다.', order: stale }, 409);
        }
        let order: ManualOrder;
        try {
            const originalId = originalIdOf(stale);
            let original = originalId == null ? undefined : await getManualOrder(db, originalId);
            if (original && isLiveManualOrder(original)) {
                // 앞서 낸 정정이 확정됐는지부터 본다. 그사이 원주문이 체결된 만큼은 이 주문의 수량에 아직 반영되지 않았다.
                original = await syncManualOrder(db, original);
                if (isLiveManualOrder(original)) {
                    const error = '앞서 낸 정정이 아직 확정되지 않았습니다. 잠시 뒤 다시 하세요.';
                    return json({ error, order: stale }, 409);
                }
            }
            order = await syncManualOrder(db, stale);
        } catch (err) {
            return json(
                { error: `주문 상태를 확인하지 못했습니다: ${message(err)}`, order: stale },
                502,
            );
        }
        if (!isLiveManualOrder(order)) return alreadyDone(order);
        const remaining = order.quantity - order.filledQuantity;
        const filledSince = Math.max(
            0,
            filled === undefined
                ? (seen ?? remaining) - remaining
                : (await chainFilled(db, order)) - filled,
        );
        const target = quantity === undefined ? remaining : quantity - filledSince;
        // 증권사 앱에서 이미 그만큼 줄여 놓았다. 바꿀 것이 없는 정정은 증권사가 거절한다.
        if (target === remaining && limitPrice === Number(order.limitPrice)) return json({ order });
        return target === remaining
            ? modifyPrice(db, order, remaining, limitPrice)
            : replaceOrder(db, order, remaining, target, limitPrice);
    });
};

/**
 * 증권사의 가격 정정. 원주문은 닫히고 새 번호의 주문이 남은 수량을 잇는다 — 장부에도 새 행이다. 그 행을 정정을 내기 **전에**
 * 적는다(주문과 같다): 서버가 멈추거나 응답을 못 받아도 바꾸려던 가격의 주문이 장부에 남고, 그사이 목록 조회가 원주문을
 * "정정됨"으로 읽어도 잇는 주문이 이미 있다.
 *
 * **접수된 것은 된 것이 아니다.** 토스는 접수한 뒤에 거절할 수 있고, 그때 원주문은 원래 가격으로 돌아온다. 원주문이 정정된 것으로 끝나는
 * 것까지 보고 답한다. 잠깐 기다려도 확정되지 않으면 `pending: true`다(화면은 "요청했습니다"라고 말한다). 답을 잃었거나 새 번호를 못
 * 받았어도 원주문이 정정된 것으로 끝났으면 이은 주문을 찾는다.
 */
async function modifyPrice(
    db: Db,
    order: ManualOrder,
    remaining: number,
    limitPrice: number,
): Promise<Response> {
    const row = await insertManualOrder(db, {
        symbol: order.symbol,
        side: order.side as 'buy' | 'sell',
        quantity: remaining,
        clientOrderId: replacementKey(order.id),
        limitPrice,
    });
    const settle = (update: Parameters<typeof updateManualOrder>[2]) =>
        updateManualOrder(db, row.id, update).catch((e) => {
            console.error('[orders] 정정 기록 실패', { id: row.id, error: String(e) });
            return undefined;
        });
    const notAmended = (rejectReason: string) =>
        settle({ status: 'rejected', rejectReason, resolvedAt: new Date() });
    let orderId = '';
    /** 정정의 답을 잃었으면 그 까닭. */
    let lost: string | null = null;
    try {
        const side = order.side === 'sell' ? 'SELL' : 'BUY';
        ({ orderId } = await modifyOrder(order.brokerOrderId!, limitPrice, side));
    } catch (err) {
        if (!(err instanceof UnknownOutcomeError)) {
            // 이 행부터 닫는다. 원주문이 증권사 앱에서 이미 정정된 것이라면 그래야 "잇는 주문이 없다"가 드러난다.
            await notAmended(message(err));
            return refused(db, order, '정정', err);
        }
        lost = message(err);
    }
    let next = row;
    let original = order;
    try {
        if (orderId) {
            const update = { status: 'pending', brokerOrderId: orderId };
            next = (await updateManualOrder(db, row.id, update)) ?? row;
        }
        await askUntil(SETTLE_ATTEMPTS, async () => {
            if (next.brokerOrderId) next = await syncManualOrder(db, next).catch(() => next);
            original = await syncManualOrder(db, order).catch(() => original);
            if (!next.brokerOrderId && original.status === 'replaced') {
                next = (await adoptLost(db, next)) ?? next;
            }
            // 정정됐는데 이은 주문이 아직 목록에 없으면 조금 더 찾는다.
            const isMissing = original.status === 'replaced' && !next.brokerOrderId;
            return next.status === 'rejected' || (original.resolvedAt != null && !isMissing);
        });
    } catch (err) {
        console.error('[orders] 정정 기록 실패', { id: order.id, orderId, error: message(err) });
        const error = `정정은 됐지만 결과를 기록하지 못했습니다. ${CHECK_APP}`;
        return json({ error, order }, 502);
    }
    if (next.status === 'rejected') {
        // 접수된 뒤 거절됐다. 원주문은 원래 가격으로 살아 있거나, 그사이 체결됐다.
        if (!isLiveManualOrder(original)) return alreadyDone(original);
        const error = '정정이 거절됐습니다. 기존 주문은 그대로 걸려 있습니다.';
        return json({ error, order: original }, 409);
    }
    if (original.resolvedAt != null && original.status !== 'replaced') {
        // 정정이 확정되기 전에 원주문이 끝났다(체결, 취소). 새 주문이 이을 것이 없다. 번호를 받은 행은 다음 조회가 닫는다.
        if (!next.brokerOrderId) await notAmended('not-amended');
        return alreadyDone(original);
    }
    if (next.brokerOrderId) {
        // 답을 잃은 사이 증권사 앱에서 다른 가격으로 정정했다. 이은 주문은 그것이고, 우리가 낸 정정은 되지 않았다.
        const isOurs = limitPriceText(Number(next.limitPrice)) === limitPriceText(limitPrice);
        if (!isOurs) return alreadyDone(original);
        // 새 주문이 체결됐으면 확정된 것이다.
        const pending = original.resolvedAt == null && next.filledQuantity === 0;
        return json({ order: await asListed(db, next), pending });
    }
    await settle({
        status: 'error',
        rejectReason: lost == null ? 'no-order-id' : 'amend-unknown',
        ifNoNumber: true,
    });
    const error =
        lost == null
            ? `정정은 접수됐지만 새 주문 번호를 받지 못했습니다. ${CHECK_APP}`
            : `정정됐는지 확인하지 못했습니다: ${lost}. ${CHECK_APP}`;
    return json({ error, order: original }, 502);
}

/** 이은 주문을 목록의 한 줄처럼. 못 읽었으면 정정 확인 중이라고 한다: 몇 주가 남았는지 모르는 줄을 고치면 그만큼을 더 사거나 판다. */
const asListed = async (db: Db, next: ManualOrder) =>
    (await getListedOrder(db, next.id).catch(() => null)) ?? { ...next, amending: true };

/**
 * 매수를 고친 대로 다시 낼 현금이 있는가: 지금 쓸 수 있는 것 + 이 주문이 묶은 것 + 예약이 건 매수가 묶은 것(직접 내는 주문이 먼저라
 * 그것을 취소하고 낸다 — `sendQueued`). 모자라면 그 답이고, 되면 취소한 뒤 돌아와 있어야 할 현금이다. 못 읽으면 throw.
 */
async function cashFor(
    db: Db,
    order: ManualOrder,
    remaining: number,
    quantity: number,
    limitPrice: number,
): Promise<Response | { expectedCash: number }> {
    const tied = remaining * Number(order.limitPrice);
    const cost = quantity * limitPrice;
    if (cost <= tied + CENT) return { expectedCash: cost };
    const cash = (await getBuyingPower('USD')) + tied;
    const reserved = (await getLiveManualOrders(db))
        .filter((o) => o.id !== order.id && o.side === 'buy' && o.conditionId != null)
        .reduce((sum, o) => sum + (o.quantity - o.filledQuantity) * Number(o.limitPrice ?? 0), 0);
    if (cost <= cash + reserved + CENT) return { expectedCash: Math.min(cost, cash) };
    const most = Math.floor((cash + reserved + CENT) / limitPrice);
    const error = `현금이 모자라 바꾸지 않았습니다.${most > 0 ? ` ${most}주까지 살 수 있습니다.` : ''}`;
    return json({ error, order }, 409);
}

/**
 * 수량까지 바꾸는 정정: 취소하고, **취소가 확정된 뒤에** 새로 낸다. 새 주문이 거부될 것이 뻔하면(팔 주식이나 현금이 모자란다) 멀쩡한
 * 주문을 취소하기 전에 막는다. 이 주문이 묶은 것은 취소하면 풀리지만 조금 늦게 돌아온다(`freed`, `expectedCash`).
 */
async function replaceOrder(
    db: Db,
    order: ManualOrder,
    remaining: number,
    quantity: number,
    limitPrice: number,
): Promise<Response> {
    const side = order.side as 'buy' | 'sell';
    let expectedCash: number | undefined;
    if (side === 'sell' && quantity > remaining) {
        try {
            const sellable = await manualSellable(db, order.symbol);
            // 예약이 건 매도가 묶은 주식도 쓸 수 있다: 직접 내는 주문이 먼저라 그것을 취소하고 낸다(`sendQueued`).
            const reserved = (await getLiveManualOrders(db, order.symbol))
                .filter((o) => o.side === 'sell' && o.conditionId != null && o.limitPrice != null)
                .reduce((sum, o) => sum + o.quantity - o.filledQuantity, 0);
            const quantityAfterCancel = sellable.quantity + remaining + reserved;
            if (quantity > quantityAfterCancel) {
                return overSellable(order.symbol, { ...sellable, quantity: quantityAfterCancel });
            }
        } catch (err) {
            return json(
                { error: `매도 가능 수량을 확인하지 못했습니다: ${message(err)}`, order },
                502,
            );
        }
    }
    if (side === 'buy') {
        try {
            const cash = await cashFor(db, order, remaining, quantity, limitPrice);
            if (cash instanceof Response) return cash;
            ({ expectedCash } = cash);
        } catch (err) {
            const error = `주문 가능 금액을 확인하지 못해 바꾸지 않았습니다: ${message(err)}`;
            return json({ error, order }, 502);
        }
    }
    let canceled: ManualOrder;
    try {
        canceled = await cancelManualOrder(db, order, undefined, REPLACE_ATTEMPTS);
    } catch (err) {
        if (!(err instanceof UnknownOutcomeError)) return refused(db, order, '정정', err);
        const error =
            '취소됐는지 확인하지 못해 새 주문을 내지 않았습니다. 기존 주문이 곧 취소될 수 있으니 목록을 확인하고 다시 주문하세요.';
        return json({ error, order }, 502);
    }
    if (slippedAway(canceled)) return alreadyDone(canceled);
    if (isLiveManualOrder(canceled)) {
        // 취소가 확정되기 전에 새 주문을 내면 둘 다 체결될 수 있다.
        return json(
            {
                error: '취소가 아직 확정되지 않아 새 주문을 내지 않았습니다. 기존 주문이 곧 취소될 수 있으니 목록을 확인하고 다시 주문하세요.',
                order: canceled,
            },
            409,
        );
    }
    // 취소하는 사이 체결된 만큼은 새 주문에서 뺀다.
    const rest = quantity - (canceled.filledQuantity - order.filledQuantity);
    if (rest <= 0) return json({ order: canceled });
    const res = await sendQueued(db, {
        symbol: order.symbol,
        side,
        quantity: rest,
        limitPrice,
        freed: canceled.quantity - canceled.filledQuantity,
        expectedCash: expectedCash && Math.min(expectedCash, rest * limitPrice),
    });
    const body = (await res.json()) as { error?: string; order?: ManualOrder };
    // 증권사의 거절은 200으로 온다(주문의 상태로 말한다). 기존 주문은 이미 취소됐으니 "정정했다"로 읽히면 안 된다.
    const refusedNew = body.order && ['rejected', 'canceled'].includes(body.order.status);
    if (res.ok && !refusedNew) return json(body);
    const why = body.error ?? body.order?.rejectReason ?? '사유 없음';
    return json(
        { ...body, error: `기존 주문은 취소됐고 새 주문은 실패했습니다: ${why}` },
        res.ok ? 409 : res.status,
    );
}

/** 목록을 주기 전에 브로커의 답을 기다려 주는 시간. */
const REFRESH_WAIT_MS = 3000;
/** 목록 조회 한 번이 한 계좌에 쓰는 시간과 건수. 넘으면 남은 것은 다음 조회가 묻는다. */
const LIST_REFRESH = { budgetMs: 8000, max: 20 };
let refreshing: Promise<unknown> | null = null;
/**
 * 결말이 안 난 주문을 다시 묻되 오래 기다리지 않는다 — 한 증권사가 멈춰도 목록은 나가야 다른 계좌의 주문을 취소할 수
 * 있다. 다 못 물었으면 뒤에서 이어 가고, 화면의 다음 조회가 그 결과를 본다. 여러 탭이 물어도 한 번에 하나만 돈다.
 */
function refreshSoon(db: Db): Promise<unknown> {
    refreshing ??= refreshManualOrders(db, LIST_REFRESH)
        .catch((err) => console.warn('[orders] refresh failed', err))
        .finally(() => {
            refreshing = null;
        });
    return waitUpTo(refreshing, REFRESH_WAIT_MS);
}

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    const db = getDb();
    if (req.method === 'POST') {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (body?.action === 'cancel') return cancel(db, body.id);
        if (body?.action === 'amend') return amend(db, body);
        return inRequestQueue(body?.requestId, () => place(db, body));
    }
    if (req.method !== 'GET') return new Response(null, { status: 405 });
    await refreshSoon(db);
    const limit = Number(new URL(req.url).searchParams.get('limit') ?? DEFAULT_LIST);
    return json(
        await getRecentManualOrders(
            db,
            Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_LIST) : DEFAULT_LIST,
        ),
    );
}

export const GET = handler;
export const POST = handler;
