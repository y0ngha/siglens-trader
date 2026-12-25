import {
    and,
    desc,
    eq,
    gt,
    gte,
    inArray,
    isNotNull,
    isNull,
    like,
    lte,
    ne,
    or,
    sql,
    sum,
    type SQL,
} from 'drizzle-orm';
import type { Db, DbOrTx } from './index.js';
import { conditionalOrders, manualOrders, stockSplits } from './schema.js';
import { settleConditionGroup, type ConditionalOrder } from './conditional-orders.js';
import { brokerScope } from './broker-scope.js';
import { activeBroker } from '../broker-context.js';
import { ordersEndAt, tradingDayEnd, tradingDayOf } from '../market-session.js';

/** 결말이 아직 정해지지 않은 상태 — 조회 때 브로커에 다시 묻는다. */
export const MANUAL_OPEN_STATUSES = ['submitted', 'pending', 'partial', 'error'] as const;

export type ManualOrder = typeof manualOrders.$inferSelect;

/** 앱이 취소한 주문의 사유는 이렇게 시작한다. 예약이 건 주문이면 다시 건다. */
const BY_APP = 'canceled-for-';
/** 앱이 낸 취소는 이 안에 이루어진다. 더 뒤에 취소됐으면 사람이 거둔 것이다. */
const BY_APP_MS = 5 * 60_000;
/** 증권사 목록 어디에도 없는 주문의 사유: 접수되지 않았다. */
export const NOT_ACCEPTED = 'not-accepted';
/** 호출 한도에 걸려 증권사가 받지 않았다(메리츠는 `EGW00200`, 토스는 `rate-limited`). */
const isRateLimited = (reason: string | null | undefined) =>
    !!reason && /EGW00200|rate-limited/.test(reason);
/** 걸어 둔 주문이 막고 있는데 그 취소가 아직 확정되지 않아 나가지 못했다. */
export const STILL_BLOCKED = 'resting-order-canceling';
/** 증권사가 처리한 적이 없는 주문의 사유: 호출 한도, 또는 내기 전의 조회가 실패해 보내지 못했다(`not-sent`, 뒤에 까닭이 붙는다). */
export const isUnsent = (reason: string | null | undefined) =>
    isRateLimited(reason) || !!reason?.startsWith('not-sent');

/**
 * 브로커에 살아 있는 주문인가 — 취소·정정할 수 있는 주문. `error`(결말 미확정)는 뺀다: 주문 번호를 몰라 손댈 수 없다.
 * 일부 체결(`partial`)은 잔량이 취소된 뒤에도 그 상태로 남으므로 `resolvedAt`까지 본다.
 */
export const isLiveManualOrder = (o: Pick<ManualOrder, 'status' | 'resolvedAt'>): boolean =>
    o.resolvedAt == null && ['submitted', 'pending', 'partial'].includes(o.status);

/**
 * 낼 주문을 적는다. 내기 **전에** 적는다: 답을 못 받아도, 그사이 서버가 멈춰도 낸 것을 안다.
 *
 * 예약이 내는 주문이면 여기가 **한 예약이 두 번 나가지 않게 하는 관문**이다. 살아 있는 예약만, 판단할 때의 수량 그대로일 때만 낼 수 있고,
 * 예약 하나에 끝나지 않은 주문은 하나뿐이다(부분 유니크 인덱스). 하나라도 아니면 던지고, 아무것도 나가지 않는다.
 */
export async function insertManualOrder(
    db: Db,
    params: {
        symbol: string;
        side: 'buy' | 'sell';
        quantity: number;
        clientOrderId: string;
        /** 지정가. 없으면 시장가. */
        limitPrice?: number;
        /** 이 주문을 내는 예약. */
        conditionId?: number;
        /**
         * 값에 닿아 시장가로 나가는 예약이면: 그때 본 가격, 판단할 때의 수량, 다른 주문에 묶여 있어 이 주문에 담지 못한 수량.
         */
        fires?: { price: number | null; wanted: number; left: number };
        /** 정정으로 생긴 주문처럼 브로커가 이미 접수한 주문을 적을 때만. */
        status?: string;
        brokerOrderId?: string;
        rejectReason?: string;
    },
): Promise<ManualOrder> {
    const { fires, ...order } = params;
    return db.transaction(async (tx) => {
        if (order.conditionId != null) {
            const mine = eq(conditionalOrders.id, order.conditionId);
            const [c] = await tx.select().from(conditionalOrders).where(mine).for('update');
            const isSame = fires ? c?.quantity === fires.wanted : c?.quantity >= order.quantity;
            if (c?.status !== 'active' || !isSame) throw new Error('그사이 예약이 바뀌었습니다');
            if (fires) {
                const { price, left } = fires;
                await tx
                    .update(conditionalOrders)
                    .set({
                        quantity: order.quantity + left,
                        firedPrice: price == null ? null : String(price),
                        note:
                            left > 0
                                ? `${left}주는 다른 주문에 묶여 있어 풀리는 대로 팝니다.`
                                : null,
                    })
                    .where(mine);
            }
        }
        const [row] = await tx
            .insert(manualOrders)
            .values({
                ...order,
                limitPrice: order.limitPrice == null ? null : String(order.limitPrice),
                status: order.status ?? 'submitted',
                broker: activeBroker(),
            })
            .returning();
        return row;
    });
}

/** 이 계좌에서 그 요청 번호로 이미 낸 주문. */
export async function getManualOrderByRequest(
    db: DbOrTx,
    clientOrderId: string,
): Promise<ManualOrder | undefined> {
    const rows = await db
        .select()
        .from(manualOrders)
        .where(and(eq(manualOrders.clientOrderId, clientOrderId), brokerScope(manualOrders.broker)))
        .limit(1);
    return rows[0];
}

export async function getManualOrder(db: DbOrTx, id: number): Promise<ManualOrder | undefined> {
    const rows = await db.select().from(manualOrders).where(eq(manualOrders.id, id)).limit(1);
    return rows[0];
}

interface ManualOrderUpdate {
    status: string;
    /** 증권사 앱에서 일부만 취소해 줄어든 주문 수량. 늘지는 않는다. */
    quantity?: number;
    filledQuantity?: number;
    filledPrice?: number | null;
    brokerOrderId?: string;
    /** null이면 앞선 사유를 지운다. 앱이 취소하려고 적어 둔 것(`canceled-for-…`)은 체결로 끝날 때만 지운다. */
    rejectReason?: string | null;
    resolvedAt?: Date;
    /** 정정으로 이 주문을 잇는 새 주문. */
    replacedBy?: Replacement;
    /** 취소 주문이 있었다. 증권사가 스스로 거둔 것과 가르지 못하면 없다. */
    wasCanceled?: boolean;
    /** 아직 주문 번호를 모를 때만 적는다. 그사이 번호를 찾은 주문을 "접수되지 않았다"고 닫으면 안 된다. */
    ifNoNumber?: boolean;
}
/** 증권사가 새 번호로 이은 주문(`lib/trading`의 `OrderDetail.replacedBy`). */
interface Replacement {
    orderId: string;
    quantity: number;
    limitPrice: number;
}

/** 살아 있는 행만 고친다. 이미 끝났으면 undefined. */
async function updateLive(
    db: DbOrTx,
    id: number,
    {
        quantity,
        filledQuantity: filled,
        filledPrice,
        replacedBy: _next,
        wasCanceled: _canceled,
        ifNoNumber: _only,
        ...updates
    }: ManualOrderUpdate,
): Promise<ManualOrder | undefined> {
    const rows = await db
        .update(manualOrders)
        .set({
            ...updates,
            // 취소의 확정은 취소를 낸 쪽이 아니라 다른 조회가 먼저 볼 수 있다. 그때 까닭이 지워지면 사람이 거둔 것으로 읽힌다.
            ...(updates.rejectReason === null &&
                updates.status !== 'filled' && {
                    rejectReason: sql`case when ${manualOrders.rejectReason} like ${`${BY_APP}%`}::text then ${manualOrders.rejectReason} end`,
                }),
            quantity:
                quantity == null
                    ? undefined
                    : sql`least(${manualOrders.quantity}, ${quantity}::integer)`,
            filledPrice: filledPrice == null ? undefined : String(filledPrice),
            // 체결은 줄지 않는다(옛 조회가 늦게 도착할 수 있다). 늘어난 만큼은 지금 시각과 함께 남긴다.
            ...(filled == null
                ? {}
                : {
                      filledQuantity: sql`greatest(${manualOrders.filledQuantity}, ${filled}::integer)`,
                      fills: sql`case when ${filled}::integer > ${manualOrders.filledQuantity}
                          then ${manualOrders.fills} || jsonb_build_object(
                              'at', ${Date.now()}::bigint,
                              'quantity', ${filled}::integer - ${manualOrders.filledQuantity})
                          else ${manualOrders.fills} end`,
                  }),
        })
        .where(and(eq(manualOrders.id, id), isNull(manualOrders.resolvedAt)))
        .returning();
    return rows[0];
}

/**
 * 주문의 결과를 적는다. **끝난 주문(`resolvedAt`)은 고치지 않고** 지금 행을 돌려준다 — 화면이 몇 초마다 브로커에 다시
 * 묻기 때문에, 취소나 체결과 겹친 옛 조회가 늦게 도착할 수 있다. 그것이 "미체결, 0주"로 덮으면 체결 수량이 수동 몫에서
 * 사라져 그 주식이 봇의 것으로 보인다.
 *
 * 그 주문의 정정(`settleReplacement`)과 그것을 건 예약(`settleReservation`)까지 한 트랜잭션에서 맞춘다 — 끝난 행은 다시 묻지
 * 않으므로 뒤의 쓰기만 실패하면 영영 어긋난다. 같은 주문을 고치는 조회 둘은 행 잠금으로 한 줄로 세운다. 그래야 늘어난 체결을 한
 * 번만 센다.
 */
export async function updateManualOrder(
    db: Db,
    id: number,
    updates: ManualOrderUpdate,
): Promise<ManualOrder | undefined> {
    return db.transaction(async (tx) => {
        const [before] = await tx
            .select()
            .from(manualOrders)
            .where(eq(manualOrders.id, id))
            .for('update');
        if (!before || (updates.ifNoNumber && before.brokerOrderId)) return before;
        const after = await updateLive(tx, id, updates);
        const order = after ?? before;
        if (updates.resolvedAt) await settleReplacement(tx, order, updates.replacedBy);
        if (after) await settleReservation(tx, before, after, updates);
        return order;
    });
}

/** 앱이 이 주문을 왜, 언제 취소하려 했는가. */
export type CancelNote = Pick<ManualOrder, 'rejectReason' | 'cancelRequestedAt'>;

/**
 * 앱이 이 주문을 왜 취소하는지 적고, 앞에 적혀 있던 것을 돌려준다. 취소를 내기 **전에** 적고, 증권사가 받지 않았으면 앞의 것으로 되돌린다:
 * 앞에서 낸 취소가 접수돼 있으면 "이미 취소 중"이라 거절된 것이고, 그 까닭은 남아야 한다.
 */
export async function noteCancel(db: Db, id: number, note: CancelNote): Promise<CancelNote> {
    const before = await getManualOrder(db, id);
    await db
        .update(manualOrders)
        .set(note)
        .where(and(eq(manualOrders.id, id), isNull(manualOrders.resolvedAt)));
    return {
        rejectReason: before?.rejectReason ?? null,
        cancelRequestedAt: before?.cancelRequestedAt ?? null,
    };
}

/** 앱이 거둔 주문인가. 앱의 취소가 접수만 되고 이루어지지 않은 채 한참 뒤에 취소됐으면 아니다. */
export const isCanceledByApp = ({ rejectReason, cancelRequestedAt, resolvedAt }: ManualOrder) =>
    !!rejectReason?.startsWith(BY_APP) &&
    (!cancelRequestedAt ||
        !resolvedAt ||
        resolvedAt.getTime() - cancelRequestedAt.getTime() <= BY_APP_MS);

const MINUTE_MS = 60_000;
/** 낸 지 이만큼 안에 취소됐으면 사람이 한 것일 수 없다. 증권사가 받자마자 거뒀거나, 일부만 체결하고 나머지를 거뒀다. */
const INSTANT_MS = 5000;
/**
 * 이때 취소됐으면 증권사가 당일 주문을 거둔 것일 수 있는가. 넓게 잡으면 사람이 거둔 주문을 다시 건다.
 *
 * - 시장가는 정규장과 함께 끝난다.
 * - 메리츠는 취소 주문이 있었는지 말해 준다(`wasCanceled`). 있었으면 언제든 사람이 낸 것이다: 메리츠가 거둔 주문에는 그것이 없다.
 * - 토스는 말해 주지 않아 시각으로 가른다. 데이장에 낸 것도 애프터장이 끝날 때까지 두었다가 1분 남짓에 걸쳐 거둔다. 정규장이 끝날 때도 본다:
 *   API로 낸 것은 그때 거둔다고 명세에 적혀 있다.
 *
 * 두 증권사의 앱에서 낸 주문 2년치에서 확인했다(2026-12-25).
 */
function isCleanup(
    { broker, createdAt, limitPrice }: ManualOrder,
    at: number,
    wasCanceled?: boolean,
): boolean {
    const close = tradingDayOf(createdAt).end;
    if (limitPrice == null) return at >= close - MINUTE_MS;
    if (wasCanceled) return false;
    const placedAt = createdAt.getTime();
    if (at - placedAt < INSTANT_MS || at >= ordersEndAt(broker, createdAt) - MINUTE_MS) return true;
    return placedAt < close && at >= close - MINUTE_MS && at <= close + 30 * MINUTE_MS;
}

/** 앱 밖에서 사람이 거둔 주문이면 예약에 적을 말. 앱이 취소했거나, 증권사가 스스로 거뒀거나, 장이 끝나 사라진 것이면 null. */
function takenBack(order: ManualOrder, wasCanceled?: boolean): string | null {
    // 새 주문이 무엇인지 모르는 정정이다. 아는 정정이면 예약이 따라간다.
    if (order.status === 'replaced') return '증권사에서 주문이 정정돼 이 예약은 끝냈습니다.';
    const canceled = order.status === 'canceled' || order.status === 'partial';
    if (!canceled || wasCanceled === false || isCanceledByApp(order)) return null;
    return isCleanup(order, order.resolvedAt!.getTime(), wasCanceled)
        ? null
        : '증권사에서 주문이 취소돼 이 예약도 끝냈습니다.';
}

const RATE_LIMITED = '증권사가 바빠 받지 않았습니다. 1분 뒤 다시 냅니다.';
const BLOCKED = '걸어 둔 다른 주문의 취소를 기다립니다. 1분 뒤 다시 냅니다.';
const UNREACHABLE = '증권사에 연결하지 못했습니다. 1분 뒤 다시 냅니다.';
/** 토스는 같은 종목에 반대 방향의 주문이 걸려 있으면 받지 않는다. 몇 번을 거절돼도 그 주문이 없어지면 나간다. */
export const isBlockedByOpposite = (reason: string | null | undefined) =>
    !!reason?.startsWith('opposite-pending-order-exists');
export const BLOCKED_OUTSIDE =
    '증권사 앱에서 낸 매수 주문이 막고 있습니다. 그 주문을 취소하면 1분 안에 팝니다.';
export const PASSING_NOTES: readonly string[] = [
    RATE_LIMITED,
    BLOCKED,
    UNREACHABLE,
    BLOCKED_OUTSIDE,
];
/**
 * 나가지 못했을 뿐 증권사가 이 주문을 거절한 것은 아니면, 그 예약에 적을 말. 잠시 뒤 다시 내면 된다. 거절로 읽으면 연결이 한 번 끊긴
 * 것으로 30일짜리 손절이 끝난다.
 */
export const passingNote = (reason: string | null | undefined): string | null =>
    isRateLimited(reason)
        ? RATE_LIMITED
        : reason === STILL_BLOCKED
          ? BLOCKED
          : isUnsent(reason)
            ? UNREACHABLE
            : null;

/**
 * 예약이 낸 주문이 다 체결되지 못하고 끝났다. 예약을 어떻게 할 것인가: `status`가 있으면 예약도 끝나고, 없으면 남은 만큼 계속 살아 있다.
 *
 * - 사람이 증권사 앱에서 거뒀으면 끝난다. 다시 내면 안 된다. 시장가는 거래소도 나머지를 거두므로, 취소 주문이 있었다고 증권사가 말할
 *   때만 사람의 것으로 본다.
 * - 걸어 둔 지정가는 그 밖에는(하루가 지났다, 앱이 취소했다, 거절됐다) 살아 있다. 다시 걸지, 지켜볼지는 `api/_lib/resting.ts`가 정한다.
 * - 값에 닿아 낸 시장가를 증권사가 거절했으면 끝난다. 같은 주문을 매 분 두드리지 않고 사람이 본다. 접수된 적이 없거나 일부만 체결되고
 *   끝난(나머지가 거절된 것도) 매도는 살아 있다: 남은 주식을 아무도 지키지 않게 된다.
 * - 매수는 나가지 않은 것이 확실할 때만(호출 한도, 다른 주문이 막았다, 앱이 거뒀다) 다시 낸다. 목록에서 못 찾았을 뿐이면 두 번 산다(매도는
 *   가진 만큼만 나간다).
 */
function afterCut(order: ManualOrder, wasCanceled?: boolean): Partial<ConditionalOrder> {
    const { rejectReason: why, filledQuantity: filled } = order;
    const passing = passingNote(why);
    if (passing) return { note: passing };
    const isRefused = order.status === 'rejected' && why !== NOT_ACCEPTED && filled === 0;
    const isMarket = order.limitPrice == null;
    const byHand = !isMarket || wasCanceled || order.status === 'replaced';
    const note = byHand && takenBack(order, wasCanceled);
    if (note) return { status: 'canceled', note };
    // 막고 있던 이 앱의 주문은 거두고 다시 냈다(`resendPastResting`). 그래도 막혀 있으면 증권사 앱에서 낸 것이고, 사람이 치우면 나갈 수
    // 있다.
    if (isRefused && isMarket && order.side === 'sell' && isBlockedByOpposite(why)) {
        return { note: BLOCKED_OUTSIDE };
    }
    if (!isMarket) {
        if (isRefused) return { note: `증권사가 지정가를 받지 않았습니다: ${why ?? '사유 없음'}` };
        // 받아 놓고 거뒀다. 되풀이되면 이 장에는 다시 내지 않으므로(`api/_lib/resting.ts`) 왜 걸려 있지 않은지 적어 둔다.
        const isDropped = order.status === 'canceled' && wasCanceled === false;
        return isDropped ? { note: '증권사가 주문을 취소했습니다.' } : {};
    }
    if (isRefused) return { status: 'failed', note: `주문 거절: ${why ?? '사유 없음'}` };
    if (order.side === 'buy' && !isCanceledByApp(order)) {
        return filled > 0
            ? { status: 'triggered', note: null }
            : { status: 'failed', note: '주문이 체결되지 않았습니다. 증권사 앱에서 확인하세요.' };
    }
    return {
        note:
            why === NOT_ACCEPTED
                ? '보낸 주문이 증권사에 접수되지 않아 다시 지켜봅니다.'
                : filled > 0
                  ? `${filled}주만 팔리고 주문이 끝나 나머지를 다시 지켜봅니다.`
                  : '주문이 체결되지 않고 끝나 다시 지켜봅니다.',
    };
}

/**
 * 예약이 낸 주문의 소식을 그 예약에 옮긴다. 주문을 고친 쪽이 그 트랜잭션 안에서 부른다: 누가 먼저 알았든(화면, 크론,
 * reconcile) 한 번만 반영된다.
 *
 * **예약의 수량은 언제나 아직 체결되지 않은 수량이다.** 걸어 둔 지정가든 값에 닿아 낸 시장가든 같다. 다 체결돼야 끝나므로, 무엇이 어떤
 * 순서로 일어나도 남은 주식은 계속 지켜진다.
 *
 * - 체결된 만큼 예약과 짝을 **그때** 줄인다. 주문이 끝날 때 한꺼번에 빼면, 그사이 남은 수량에 맞춰 고친 손절에서 한 번 더 빠져 남은
 *   주식을 다 지키지 못한다.
 * - 다 체결됐으면 예약은 나간 것이다. 그사이 취소됐거나 만료됐어도 체결은 사실이다. 모자라게 냈던 것이면 나머지는 아직 남아 있다.
 * - 증권사 앱에서 일부만 거뒀거나 정정했으면 그 수량과 값을 따라간다. 가격만 정정했으면 수량은 그대로다: 모자라게 걸려 있던 것이면
 *   걸지 못한 나머지도 아직 이 예약의 것이다. 다 체결되지 못하고 끝난 것은 `afterCut`이 정한다.
 * - 이미 끝난 예약이어도 수량은 맞춘다. 취소하는 사이 알게 된 체결을 빼 두지 않으면, 증권사가 취소를 받지 않아 되살아났을 때 판 것을 또
 *   판다.
 */
async function settleReservation(
    tx: DbOrTx,
    before: ManualOrder,
    order: ManualOrder,
    { replacedBy: next, wasCanceled }: Pick<ManualOrderUpdate, 'replacedBy' | 'wasCanceled'>,
): Promise<void> {
    if (order.conditionId == null) return;
    const justFilled = order.filledQuantity - before.filledQuantity;
    const isShrunk = order.quantity < before.quantity;
    if (justFilled === 0 && !isShrunk && !order.resolvedAt) return;
    const [c] = await tx
        .select()
        .from(conditionalOrders)
        .where(eq(conditionalOrders.id, order.conditionId))
        .for('update');
    if (!c) return;
    if (justFilled > 0) await settleConditionGroup(tx, c, justFilled);
    const left = isShrunk ? order.quantity - order.filledQuantity : c.quantity - justFilled;
    const isActive = c.status === 'active';
    let changes: Partial<ConditionalOrder>;
    if (left <= 0 || (order.status === 'filled' && !isActive)) {
        changes = { status: 'triggered', note: null };
    } else if (!isActive) {
        changes = { quantity: left };
    } else {
        const follows = next && order.limitPrice != null && c.triggerPrice != null;
        const isCut = order.resolvedAt != null && order.status !== 'filled' && !next;
        const isFewer = next && next.quantity < order.quantity - order.filledQuantity;
        changes = {
            quantity: isFewer ? Math.min(left, next.quantity) : left,
            ...(follows && { triggerPrice: String(next.limitPrice), setAt: new Date() }),
            ...(isCut && afterCut(order, wasCanceled)),
        };
    }
    if (changes.status) {
        changes.manualOrderId = order.id;
        // 시장가면 낼 때 본 가격을 이미 적었다(`insertManualOrder`).
        if (order.limitPrice != null) changes.firedPrice = order.filledPrice;
        changes.resolvedAt = order.resolvedAt ?? new Date();
    }
    await tx.update(conditionalOrders).set(changes).where(eq(conditionalOrders.id, c.id));
}

/** 끝난 주문과 그 주문의 정정으로 적은 행들을 맞춘다. */
async function settleReplacement(
    tx: DbOrTx,
    order: ManualOrder,
    next?: Replacement,
): Promise<void> {
    const amends = like(manualOrders.clientOrderId, `${replacementPrefix(order.id)}%`);
    /**
     * 결과를 모르던 정정은 되지 않은 것이다. "확인 필요"로 남겨 두지 않는다. 지금 가는 중인 정정(`submitted`)은 건드리지
     * 않는다 — 닫으면 곧 받을 새 주문 번호를 적을 곳이 없다.
     */
    const closeUnknown = () =>
        tx
            .update(manualOrders)
            .set({ status: 'rejected', rejectReason: 'not-amended', resolvedAt: new Date() })
            .where(
                and(
                    amends,
                    eq(manualOrders.status, 'error'),
                    isNull(manualOrders.brokerOrderId),
                    isNull(manualOrders.resolvedAt),
                ),
            );
    // 정정되지 않은 채로 끝났다(체결, 취소).
    if (order.status !== 'replaced') {
        await closeUnknown();
        return;
    }
    const rest = order.quantity - order.filledQuantity;
    if (rest <= 0) return;
    // 새 주문은 남은 수량만 잇는다. 정정하는 사이 더 체결됐으면 적어 둔 것보다 적다. 거절된 정정은 잇지 못한 것이다.
    const successors = await tx
        .update(manualOrders)
        .set({ quantity: rest })
        .where(and(amends, ne(manualOrders.status, 'rejected')))
        .returning({ id: manualOrders.id, brokerOrderId: manualOrders.brokerOrderId });
    if (successors.some((o) => o.brokerOrderId)) {
        await closeUnknown();
        return;
    }
    const found = next && {
        status: 'pending',
        brokerOrderId: next.orderId,
        quantity: next.quantity,
        limitPrice: String(next.limitPrice),
        rejectReason: null,
    };
    const pending = successors.at(-1);
    if (pending) {
        // 앱에서 정정하고 답을 받지 못했다. 증권사가 새 번호를 말해 주면 그 행이 잇는다.
        if (!found) return;
        await tx.update(manualOrders).set(found).where(eq(manualOrders.id, pending.id));
        await closeUnknown();
        return;
    }
    // 증권사 앱에서 정정했다. 새 주문이 무엇인지 모르면 살아 있을 수 있어 "확인 필요"로 적는다.
    await tx.insert(manualOrders).values({
        broker: order.broker,
        symbol: order.symbol,
        side: order.side,
        clientOrderId: replacementKey(order.id),
        // 원주문과 같은 날의 주문이다. 알게 된 시각으로 적으면, 어제 정정한 것을 오늘 알았을 때 이미 끝난 주문이 오늘 것이 된다.
        createdAt: order.createdAt,
        ...(found
            ? { ...found, conditionId: order.conditionId }
            : {
                  quantity: rest,
                  limitPrice: order.limitPrice,
                  status: 'error',
                  rejectReason: REPLACEMENT_UNKNOWN,
              }),
    });
}

/** 접수된 정정은 이 안에 확정되거나 거절된다. */
const AMEND_SETTLES_MS = 60_000;
export type RecentManualOrder = ManualOrder & {
    /** 접수된 정정이 확정된 것을 아직 보지 못했다. 이 가격에 이 수량이 걸려 있다고 할 수 없다. */
    amending?: boolean;
    /** 가격 정정으로 이어진 앞 주문까지 모두 체결한 수량(`chainFilled`). 살아 있는 주문에만 있다. */
    chainFilled?: number;
};
/**
 * 이 주문과, 가격 정정으로 이어진 앞 주문들이 체결한 수량. 정정이 확정되기 전에 원주문이 체결되면 이 주문의 **수량이 줄 뿐** 이 주문의 체결
 * 수량은 그대로다. 화면이 수량을 고치는 사이 얼마나 체결됐는지는 이것으로 견준다: 이 주문의 것만 보면 그만큼을 더 사거나 판다.
 */
export async function chainFilled(db: DbOrTx, order: ManualOrder): Promise<number> {
    let filled = order.filledQuantity;
    for (let id = originalIdOf(order); id != null; ) {
        const before = await getManualOrder(db, id);
        if (!before) break;
        filled += before.filledQuantity;
        id = originalIdOf(before);
    }
    return filled;
}

/**
 * 최근 수동 주문(계좌 컨텍스트 안이면 그 계좌만). 살아 있는 주문이 먼저고, **그것은 몇 건이든 다 준다**: 예약이 여럿 걸리면 먼저 직접 건
 * 주문이 밀려나 보이지도, 취소되지도 않는다. `limit`은 끝난 것의 수다.
 */
export function getRecentManualOrders(db: Db, limit = 30): Promise<RecentManualOrder[]> {
    // 한 순간의 장부로 읽는다. 주문의 수량과 앞 주문의 체결(`chainFilled`)이 다른 때의 것이면 고칠 수량이 틀어진다.
    return db.transaction((tx) => recentManualOrders(tx, limit), {
        isolationLevel: 'repeatable read',
    });
}

async function recentManualOrders(tx: DbOrTx, limit: number): Promise<RecentManualOrder[]> {
    const isLive = sql`(${manualOrders.resolvedAt} is null and ${manualOrders.status} in ('submitted', 'pending', 'partial'))`;
    const list = (which: SQL) =>
        tx
            .select()
            .from(manualOrders)
            .where(and(brokerScope(manualOrders.broker), which))
            .orderBy(desc(manualOrders.id));
    const live = await list(isLive);
    const ended = await list(
        and(
            sql`not ${isLive}`,
            // 예약이 거는 지정가는 날마다 다시 걸려, 체결 없이 끝난 것이 쌓인다. 그 예약 한 줄이 대신한다.
            or(
                isNull(manualOrders.conditionId),
                isNull(manualOrders.limitPrice),
                isNull(manualOrders.resolvedAt),
                gt(manualOrders.filledQuantity, 0),
            ),
        )!,
    ).limit(limit);
    const byId = new Map(live.map((o) => [o.id, o]));
    const hidden = new Set<number>();
    const shown: RecentManualOrder[] = [];
    for (const order of live) {
        const original = byId.get(originalIdOf(order) ?? NaN);
        // 정정이 확정되기 전에는 원주문과 새 주문이 둘 다 살아 있다. 주문 하나가 두 줄로 보이면 두 번 산 줄 안다. 접수되기 전이면 원주문만,
        // 접수됐으면 새 주문만 준다. 오래도록 확정되지 않으면 어느 쪽이 걸려 있는지 모르므로 둘 다 준다.
        if (original && !order.brokerOrderId) hidden.add(order.id);
        else if (original && Date.now() - order.createdAt.getTime() < AMEND_SETTLES_MS) {
            hidden.add(original.id);
        }
        // 새 주문이 일부 체결됐어도 원주문이 끝난 것을 보기 전이면 확정 전이다. 원주문의 체결이 이 주문의 수량에서 아직 빠지지 않아, 이
        // 줄을 보고 고치면 그만큼을 더 사거나 판다.
        const amending = original != null;
        shown.push({ ...order, amending, chainFilled: await chainFilled(tx, order) });
    }
    return [...shown.filter((o) => !hidden.has(o.id)), ...ended];
}

/**
 * 목록의 한 줄처럼 읽는다. 정정의 답에 싣는다: 화면이 목록을 다시 읽기 전에 그 줄에 바로 넣고, 이어서 고칠 때 `chainFilled`를 돌려보낸다.
 * 수량과 앞 주문의 체결은 한 순간의 것이어야 한다: 정정하는 사이 체결된 3주가 `chainFilled`에만 있고 수량에서는 빠지지 않았으면, 그 줄을 보고
 * 고친 만큼을 더 산다.
 */
export const getListedOrder = (db: Db, id: number): Promise<RecentManualOrder | undefined> =>
    db.transaction(
        async (tx) => {
            const order = await getManualOrder(tx, id);
            if (!order) return undefined;
            const originalId = originalIdOf(order);
            const original = originalId == null ? undefined : await getManualOrder(tx, originalId);
            const amending = original != null && isLiveManualOrder(original);
            return { ...order, amending, chainFilled: await chainFilled(tx, order) };
        },
        { isolationLevel: 'repeatable read' },
    );

/** 정정으로 생긴 주문의 `client_order_id`. 앞부분이 원주문과 잇는 표시다. 거절된 뒤 다시 정정할 수 있어 끝은 매번 다르다. */
const replacementPrefix = (originalId: number) => `amend-${originalId}-`;
export const replacementKey = (originalId: number) =>
    `${replacementPrefix(originalId)}${crypto.randomUUID()}`;
/** 정정으로 생긴 행이면 원주문의 id. 아니면 null. */
export const originalIdOf = (o: Pick<ManualOrder, 'clientOrderId'>): number | null =>
    Number(/^amend-(\d+)-/.exec(o.clientOrderId)?.[1]) || null;
/** 증권사 앱에서 정정했는데 새 주문이 무엇인지 모른다. 그 행의 가격은 옛 가격이라 새 주문을 찾는 데 쓸 수 없다. */
export const REPLACEMENT_UNKNOWN = 'replacement-unknown';

/** 예약마다, 그것이 낸 주문 가운데 아직 끝나지 않은 것(하나뿐이다)과 `since` 뒤에 낸 것. 낸 순서대로다. */
export async function getReservationOrders(
    db: Db,
    since: Date,
): Promise<Map<number, ManualOrder[]>> {
    const rows = await db
        .select()
        .from(manualOrders)
        .where(
            and(
                isNotNull(manualOrders.conditionId),
                or(isNull(manualOrders.resolvedAt), gte(manualOrders.createdAt, since)),
                brokerScope(manualOrders.broker),
            ),
        )
        .orderBy(manualOrders.id);
    const byReservation = new Map<number, ManualOrder[]>();
    for (const row of rows) {
        const id = row.conditionId!;
        byReservation.set(id, [...(byReservation.get(id) ?? []), row]);
    }
    return byReservation;
}

/** 이 예약이 낸 주문 가운데 아직 끝나지 않은 것. */
export async function getOpenReservationOrder(
    db: Db,
    conditionId: number,
): Promise<ManualOrder | undefined> {
    const rows = await db
        .select()
        .from(manualOrders)
        .where(and(eq(manualOrders.conditionId, conditionId), isNull(manualOrders.resolvedAt)))
        .limit(1);
    return rows[0];
}

/** 이 계좌에 걸려 있는 이 종목의 수동 주문. 브로커에 물을 수 있는 것(주문 번호가 있는 것)만. */
export async function getLiveManualOrders(db: Db, symbol?: string): Promise<ManualOrder[]> {
    const rows = await db
        .select()
        .from(manualOrders)
        .where(
            and(
                symbol === undefined ? undefined : eq(manualOrders.symbol, symbol),
                isNull(manualOrders.resolvedAt),
                brokerScope(manualOrders.broker),
            ),
        )
        .orderBy(manualOrders.id);
    return rows.filter((o) => isLiveManualOrder(o) && o.brokerOrderId);
}

/** 예약마다 지금까지 스스로 체결한 수량. 여러 장에 걸쳐 다시 걸었어도 모두 더한다. */
export async function getReservationFills(
    db: Db,
    ids: readonly number[],
): Promise<Map<number, number>> {
    if (ids.length === 0) return new Map();
    const rows = await db
        .select({ id: manualOrders.conditionId, filled: sum(manualOrders.filledQuantity) })
        .from(manualOrders)
        .where(inArray(manualOrders.conditionId, [...ids]))
        .groupBy(manualOrders.conditionId);
    return new Map(rows.map((r) => [r.id!, Number(r.filled)]));
}

/**
 * 이 예약의 짝이 낸 주문 가운데 아직 끝나지 않았는데 거둘 수 없는 것이 있는가: 값에 닿아 낸 시장가와, 번호를 모르는 지정가(답을 잃었고
 * 목록에서도 찾지 못했다). 그것도 살아서 체결될 수 있다.
 */
export async function isPartnerSelling(
    db: Db,
    { id, groupId, broker }: Pick<ConditionalOrder, 'id' | 'groupId' | 'broker'>,
): Promise<boolean> {
    if (groupId == null) return false;
    const rows = await db
        .select({ id: manualOrders.id })
        .from(manualOrders)
        .innerJoin(conditionalOrders, eq(manualOrders.conditionId, conditionalOrders.id))
        .where(
            and(
                eq(conditionalOrders.groupId, groupId),
                ne(conditionalOrders.id, id),
                eq(manualOrders.broker, broker),
                or(isNull(manualOrders.limitPrice), isNull(manualOrders.brokerOrderId)),
                isNull(manualOrders.resolvedAt),
            ),
        )
        .limit(1);
    return rows.length > 0;
}

/** 이 예약의 짝(같은 묶음의 손절이나 익절)이 증권사에 걸어 둔 주문. */
export async function getPartnerOrders(
    db: Db,
    { id, groupId, broker, symbol }: Pick<ConditionalOrder, 'id' | 'groupId' | 'broker' | 'symbol'>,
): Promise<ManualOrder[]> {
    if (groupId == null) return [];
    const rows = await db
        .select({ order: manualOrders })
        .from(manualOrders)
        .innerJoin(conditionalOrders, eq(manualOrders.conditionId, conditionalOrders.id))
        .where(
            and(
                eq(conditionalOrders.groupId, groupId),
                ne(conditionalOrders.id, id),
                eq(manualOrders.broker, broker),
                eq(manualOrders.symbol, symbol),
                isNull(manualOrders.resolvedAt),
            ),
        );
    return rows.map((r) => r.order).filter((o) => isLiveManualOrder(o) && o.brokerOrderId);
}

/**
 * 결말이 안 난 주문 — 조회 때 브로커에 다시 물을 대상. 살아 있는 주문은 나이를 보지 않는다: 며칠 만에 앱을 열어도
 * 그사이의 체결이 장부에 올라야 한다(하루를 넘긴 것은 `refreshManualOrders`가 닫는다). 결말을 모르는 것(`error`)은 이틀까지만 묻는다.
 * 예약이 건 것이면 예약의 기간(30일)만큼 묻는다: 알 때까지 그 예약을 다시 걸 수 없다. 금요일의 조회 실패 한 번에 월요일의 익절이
 * 멈추면 안 된다.
 */
export async function getUnresolvedManualOrders(db: Db): Promise<ManualOrder[]> {
    return db
        .select()
        .from(manualOrders)
        .where(
            and(
                inArray(manualOrders.status, [...MANUAL_OPEN_STATUSES]),
                isNull(manualOrders.resolvedAt),
                or(
                    ne(manualOrders.status, 'error'),
                    gt(manualOrders.createdAt, sql`now() - interval '48 hours'`),
                    and(
                        isNotNull(manualOrders.conditionId),
                        gt(manualOrders.createdAt, sql`now() - interval '40 days'`),
                    ),
                ),
                brokerScope(manualOrders.broker),
            ),
        )
        .orderBy(manualOrders.id);
}

/**
 * 종목별 "앱에서 수동으로 산 주식 수" — 체결을 **시간순으로** 더하되 0 아래로 내려가지 않는다. 지정가는 낸 순서와
 * 체결된 순서가 다르고 나눠 체결되기도 하므로, 주문이 아니라 체결 하나하나(`fills`)를 늘어놓는다.
 * shortcut: `fills`의 시각은 체결된 때가 아니라 알게 된 때다. 두 조회 사이에 같은 종목의 매수와 매도가 모두 체결되면
 * 순서가 뒤바뀔 수 있다(걸어 둔 매수와 매도가 함께 있을 때뿐이다). 메리츠가 당일 목록에 체결 시각을 주면 그것으로 바꾼다.
 *
 * 분할이 있었으면 그 앞의 몫에 배수를 곱한다. 1주를 10주로 나눈 뒤에도 "앱에서 산 5주"라고 하면 나머지 45주가 봇의 것이 된다.
 * 남는 소수는 증권사가 현금으로 준다.
 *
 * 앱 밖에서 산 주식을 앱에서 팔면 그 매도는 이 장부에 없던 주식의 것이다. 단순 합(매수 − 매도)으로 두면 그 음수가
 * 남아 나중에 앱에서 산 주식을 지워 버린다(−10 뒤 +10 = 0). 그냥 더한 합은 `flow`로 따로 준다: 계좌의 보유가 앱 때문에 얼마나 움직였는지는 그쪽이 맞다.
 */
export async function getManualShares(
    db: Db,
    /** 주면 이때까지 낸 주문만 센다. */
    placedBy?: Date,
): Promise<Map<string, { net: number; flow: number }>> {
    const splits = await db
        .select({
            symbol: stockSplits.symbol,
            at: stockSplits.effectiveAt,
            factor: stockSplits.shareFactor,
        })
        .from(stockSplits);
    const rows = await db
        .select({
            symbol: manualOrders.symbol,
            side: manualOrders.side,
            filledQuantity: manualOrders.filledQuantity,
            fills: manualOrders.fills,
            createdAt: manualOrders.createdAt,
        })
        .from(manualOrders)
        .where(
            and(
                gt(manualOrders.filledQuantity, 0),
                placedBy && lte(manualOrders.createdAt, placedBy),
                brokerScope(manualOrders.broker),
            ),
        )
        .orderBy(manualOrders.id);
    const fills = rows.flatMap((row) => {
        const recorded = row.fills.reduce((sum, fill) => sum + fill.quantity, 0);
        // 체결 이력이 생기기 전(0025 이전)에 체결된 몫. 그때는 시장가뿐이라 낸 시각이 체결된 시각이다.
        const before = { at: row.createdAt.getTime(), quantity: row.filledQuantity - recorded };
        const over = tradingDayEnd(row.createdAt);
        return [before, ...row.fills].map((fill) => ({
            ...fill,
            // 당일 주문이라 그날의 장이 끝난 뒤에 체결됐을 수는 없다. 늦게 알았을 뿐이다.
            at: Math.min(fill.at, over),
            symbol: row.symbol,
            buy: row.side === 'buy',
        }));
    });
    const events = [
        ...fills.map(({ at, symbol, quantity, buy }) => ({
            at,
            symbol,
            added: buy ? quantity : -quantity,
            factor: 1,
        })),
        ...splits.map(({ at, symbol, factor }) => ({
            at: at.getTime(),
            symbol,
            added: 0,
            factor: Number(factor),
        })),
    ];
    const shares = new Map<string, { net: number; flow: number }>();
    for (const { symbol, added, factor } of events.sort((a, b) => a.at - b.at)) {
        const { net, flow } = shares.get(symbol) ?? { net: 0, flow: 0 };
        shares.set(symbol, {
            net: Math.max(0, Math.floor(net * factor + 1e-9) + added),
            flow: flow * factor + added,
        });
    }
    return shares;
}

/** 종목별 수동 몫(`getManualShares`의 `net`). 남은 것이 없는 종목은 빠진다. */
export async function getManualNetBySymbol(db: Db): Promise<Map<string, number>> {
    const shares = [...(await getManualShares(db))];
    return new Map(shares.flatMap(([symbol, { net }]) => (net > 0 ? [[symbol, net]] : [])));
}

/** 이 계좌의 수동 주문 가운데 증권사 주문 번호가 이 안에 있는 것. */
export async function getManualOrdersByBrokerIds(
    db: Db,
    orderIds: string[],
): Promise<ManualOrder[]> {
    if (orderIds.length === 0) return [];
    return db
        .select()
        .from(manualOrders)
        .where(
            and(inArray(manualOrders.brokerOrderId, orderIds), brokerScope(manualOrders.broker)),
        );
}

/** 이 브로커 주문 id 중 수동 주문의 것 — reconcile이 id 없는 봇 주문에 수동 주문을 잘못 붙이지 않게 한다. */
export const getManualBrokerOrderIds = async (db: Db, orderIds: string[]): Promise<Set<string>> =>
    new Set((await getManualOrdersByBrokerIds(db, orderIds)).map((o) => o.brokerOrderId!));
