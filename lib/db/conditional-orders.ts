import {
    and,
    desc,
    eq,
    gt,
    inArray,
    isNull,
    lt,
    lte,
    ne,
    notExists,
    sql,
    type SQL,
} from 'drizzle-orm';
import type { Db } from './index.js';
import { conditionalOrders, manualOrders } from './schema.js';
import { brokerScope } from './broker-scope.js';
import { activeBroker } from '../broker-context.js';

export const CONDITIONS = ['price_gte', 'price_lte', 'at_open', 'at_close'] as const;
export type Condition = (typeof CONDITIONS)[number];
/** % 조건의 기준. 날마다 그날 값으로 다시 계산한다. */
export const TRIGGER_BASES = ['open', 'prev_close'] as const;
export type TriggerBasis = (typeof TRIGGER_BASES)[number];
export type ConditionalOrder = typeof conditionalOrders.$inferSelect;

export async function insertConditionalOrder(
    db: Db,
    params: {
        symbol: string;
        side: 'buy' | 'sell';
        quantity: number;
        condition: Condition;
        triggerPrice: number | null;
        triggerBasis?: TriggerBasis | null;
        triggerPct?: number | null;
        expiresAt: Date;
        groupId?: string | null;
        /** 이미 쓴 요청 번호면 새로 걸지 않고 앞의 예약을 준다. */
        requestId?: string;
    },
): Promise<ConditionalOrder> {
    const rows = await db
        .insert(conditionalOrders)
        .values({
            ...params,
            triggerPrice: params.triggerPrice == null ? null : String(params.triggerPrice),
            triggerPct: params.triggerPct == null ? null : String(params.triggerPct),
            broker: activeBroker(),
        })
        .onConflictDoNothing({ target: conditionalOrders.requestId })
        .returning();
    return rows[0] ?? (await getConditionalOrderByRequest(db, params.requestId!))!;
}

/** 그 요청 번호로 이미 건 예약. */
export async function getConditionalOrderByRequest(
    db: Db,
    requestId: string,
): Promise<ConditionalOrder | undefined> {
    const rows = await db
        .select()
        .from(conditionalOrders)
        .where(eq(conditionalOrders.requestId, requestId))
        .limit(1);
    return rows[0];
}

/** 최근 조건 주문(계좌 컨텍스트 안이면 그 계좌만) — 걸려 있는 것이 먼저. */
export async function getRecentConditionalOrders(db: Db, limit = 100): Promise<ConditionalOrder[]> {
    return db
        .select()
        .from(conditionalOrders)
        .where(brokerScope(conditionalOrders.broker))
        .orderBy(sql`(${conditionalOrders.status} = 'active') desc`, desc(conditionalOrders.id))
        .limit(limit);
}

/** 걸려 있는 조건 주문 — 감시 크론은 컨텍스트 밖에서 불러 전 계좌의 것을 본다. */
export async function getActiveConditionalOrders(db: Db): Promise<ConditionalOrder[]> {
    return db
        .select()
        .from(conditionalOrders)
        .where(and(eq(conditionalOrders.status, 'active'), brokerScope(conditionalOrders.broker)))
        .orderBy(conditionalOrders.id);
}

/**
 * active → `status`. 이미 다른 상태면 undefined — 한 조건이 두 번 나가지 않게 하는 유일한 관문이다
 * (감시 틱이 겹치거나, 발동과 취소가 같은 순간에 와도 하나만 이긴다).
 */
export async function resolveConditionalOrder(
    db: Db,
    id: number,
    status: 'triggered' | 'canceled',
    firedPrice?: number | null,
    /** 판단할 때 본 행. 그사이 고쳤으면 잡지 않는다 — 고치기 전의 조건과 수량으로 주문이 나가면 안 된다. */
    seen?: Pick<ConditionalOrder, 'condition' | 'quantity' | 'triggerPrice' | 'triggerPct'>,
): Promise<ConditionalOrder | undefined> {
    const rows = await db
        .update(conditionalOrders)
        .set({
            status,
            resolvedAt: new Date(),
            firedPrice: firedPrice == null ? undefined : String(firedPrice),
            // "증권사가 받지 않았습니다" 같은 앞의 까닭은 끝난 예약의 것이 아니다.
            note: null,
        })
        .where(
            and(
                eq(conditionalOrders.id, id),
                eq(conditionalOrders.status, 'active'),
                ...(seen
                    ? [
                          eq(conditionalOrders.condition, seen.condition),
                          eq(conditionalOrders.quantity, seen.quantity),
                          sql`${conditionalOrders.triggerPrice} is not distinct from ${seen.triggerPrice}`,
                          sql`${conditionalOrders.triggerPct} is not distinct from ${seen.triggerPct}`,
                      ]
                    : []),
            ),
        )
        .returning();
    return rows[0];
}

export async function getConditionalOrder(
    db: Db,
    id: number,
): Promise<ConditionalOrder | undefined> {
    const rows = await db
        .select()
        .from(conditionalOrders)
        .where(eq(conditionalOrders.id, id))
        .limit(1);
    return rows[0];
}

/**
 * 걸려 있는 조건을 고친다. 발동 · 취소와 같은 관문(`status = 'active'`)이라, 고치는 사이 발동했으면 undefined다 —
 * 이미 나간 주문을 고쳤다고 답하지 않는다.
 */
export async function amendConditionalOrder(
    db: Db,
    id: number,
    changes: {
        quantity?: number;
        triggerPrice?: number;
        triggerPct?: number;
        condition?: Condition;
        expiresAt?: Date;
        groupId?: string;
        /** 고친 시각. */
        setAt?: Date;
    },
): Promise<ConditionalOrder | undefined> {
    const rows = await db
        .update(conditionalOrders)
        .set({
            quantity: changes.quantity,
            condition: changes.condition,
            expiresAt: changes.expiresAt,
            groupId: changes.groupId,
            triggerPrice: changes.triggerPrice == null ? undefined : String(changes.triggerPrice),
            triggerPct: changes.triggerPct == null ? undefined : String(changes.triggerPct),
            // 앞선 시도의 사유("다시 시도합니다")는 고친 조건의 것이 아니다.
            note: null,
            setAt: changes.setAt,
        })
        .where(and(eq(conditionalOrders.id, id), eq(conditionalOrders.status, 'active')))
        .returning();
    return rows[0];
}

/** 발동한 조건의 결과 — 낸 수동 주문, 또는 주문이 거부·실패한 사유(`failed`). */
export async function recordConditionalOutcome(
    db: Db,
    id: number,
    outcome: { failed: boolean; manualOrderId?: number; note?: string },
): Promise<void> {
    await db
        .update(conditionalOrders)
        .set({
            status: outcome.failed ? 'failed' : 'triggered',
            manualOrderId: outcome.manualOrderId,
            note: outcome.note,
        })
        .where(eq(conditionalOrders.id, id));
}

/**
 * triggered → active. 발동을 잡았지만 주문을 **내기 전에** 일시 장애로 막힌 조건을 다음 틱이 다시 보게 한다.
 * 주문이 나갔을 수 있는 수량에는 부르지 않는다 — 두 번째 주문이 된다. 일부만 나갔으면 `quantity`는 내지 못한 나머지다.
 */
export async function reactivateConditionalOrder(
    db: Db,
    id: number,
    note: string,
    quantity?: number,
): Promise<void> {
    await db
        .update(conditionalOrders)
        .set({ status: 'active', resolvedAt: null, firedPrice: null, note, quantity })
        .where(and(eq(conditionalOrders.id, id), eq(conditionalOrders.status, 'triggered')));
}

/** canceled → active. 증권사가 취소를 받지 않아 걸어 둔 주문이 살아 있다. 취소했다고 적어 두면 화면에서 사라진다. */
export async function reopenConditionalOrder(db: Db, id: number): Promise<void> {
    await db
        .update(conditionalOrders)
        .set({ status: 'active', resolvedAt: null })
        .where(and(eq(conditionalOrders.id, id), eq(conditionalOrders.status, 'canceled')));
}

/** 살아 있는 예약을 증권사에 걸지 못한 까닭. 걸었으면 null로 지운다. */
export async function noteCondition(db: Db, id: number, note: string | null): Promise<void> {
    await db
        .update(conditionalOrders)
        .set({ note })
        .where(and(eq(conditionalOrders.id, id), eq(conditionalOrders.status, 'active')));
}

/**
 * 유효 기간이 지난 조건을 닫는다. 닫은 건수. 증권사에 걸어 둔 주문이 아직 살아 있으면 그것이 끝난 뒤에 닫는다: 당일 주문은 정규장이
 * 끝난 뒤에도 체결될 수 있고, 닫은 예약은 화면에서 사라진다.
 */
export async function expireConditionalOrders(db: Db, now: Date): Promise<number> {
    const resting = db
        .select({ id: manualOrders.id })
        .from(manualOrders)
        .where(
            and(
                eq(manualOrders.conditionId, conditionalOrders.id),
                isNull(manualOrders.resolvedAt),
                ne(manualOrders.status, 'error'),
            ),
        );
    const rows = await db
        .update(conditionalOrders)
        .set({ status: 'expired', resolvedAt: now })
        .where(
            and(
                eq(conditionalOrders.status, 'active'),
                lt(conditionalOrders.expiresAt, now),
                notExists(resting),
            ),
        )
        .returning({ id: conditionalOrders.id });
    return rows.length;
}

/**
 * 짝 조건(손절 + 익절)의 하나가 `sold`주 체결됐다. 같은 묶음의 걸려 있는 나머지는 그만큼 필요 없다: 수량이
 * `sold` 이하면 취소하고, 더 크면(100주 손절에 50주 익절) 판 만큼만 줄여 남은 주식을 계속 지킨다.
 * `WHERE status = 'active'`라 이미 발동한 짝은 건드리지 않는다.
 */
export async function settleConditionGroup(
    db: Pick<Db, 'update'>,
    fired: Pick<ConditionalOrder, 'id' | 'groupId' | 'broker' | 'symbol'>,
    sold: number,
): Promise<void> {
    const { groupId } = fired;
    if (groupId == null) return;
    const partner = (size: SQL) =>
        and(
            eq(conditionalOrders.groupId, groupId),
            // 묶음 번호는 화면이 보낸 것이다. 다른 계좌나 종목의 예약에는 손대지 않는다.
            eq(conditionalOrders.broker, fired.broker),
            eq(conditionalOrders.symbol, fired.symbol),
            ne(conditionalOrders.id, fired.id),
            eq(conditionalOrders.status, 'active'),
            size,
        );
    await db
        .update(conditionalOrders)
        .set({
            status: 'canceled',
            resolvedAt: new Date(),
            note: '다른 한쪽이 먼저 체결돼 취소했습니다.',
        })
        .where(partner(lte(conditionalOrders.quantity, sold)));
    await db
        .update(conditionalOrders)
        .set({ quantity: sql`${conditionalOrders.quantity} - ${sold}` })
        .where(partner(gt(conditionalOrders.quantity, sold)));
}

/** 그 계좌, 그 종목에 걸려 있는 **가격** 매도 예약(손절, 익절). `placedBefore`를 주면 그 전에 건 것만. 시각 예약은 아니다. */
const priceExits = (broker: string, symbol: string, placedBefore?: Date) =>
    and(
        // 컨텍스트가 아니라 받은 계좌로 거른다. 컨텍스트 밖에서 불려도 다른 계좌의 예약을 지우면 안 된다.
        eq(conditionalOrders.broker, broker),
        eq(conditionalOrders.symbol, symbol),
        eq(conditionalOrders.side, 'sell'),
        inArray(conditionalOrders.condition, ['price_gte', 'price_lte']),
        eq(conditionalOrders.status, 'active'),
        placedBefore && lte(conditionalOrders.createdAt, placedBefore),
    );

export async function hasPriceExits(
    db: Db,
    broker: string,
    symbol: string,
    placedBefore?: Date,
): Promise<boolean> {
    const rows = await db
        .select({ id: conditionalOrders.id })
        .from(conditionalOrders)
        .where(priceExits(broker, symbol, placedBefore))
        .limit(1);
    return rows.length > 0;
}

/** 그것들을 취소한다. 이미 발동한 것은 건드리지 않는다. 취소한 행 수를 돌려준다. */
export async function cancelPriceExits(
    db: Pick<Db, 'update'>,
    broker: string,
    symbol: string,
    note: string,
    placedBefore?: Date,
): Promise<number> {
    const rows = await db
        .update(conditionalOrders)
        .set({ status: 'canceled', resolvedAt: new Date(), note })
        .where(priceExits(broker, symbol, placedBefore))
        .returning({ id: conditionalOrders.id });
    return rows.length;
}
