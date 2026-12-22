import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from './index.js';
import { manualOrders } from './schema.js';
import { brokerScope } from './broker-scope.js';
import { activeBroker } from '../broker-context.js';

/** 결말이 아직 정해지지 않은 상태 — 조회 때 브로커에 다시 묻는다. */
export const MANUAL_OPEN_STATUSES = ['submitted', 'pending', 'partial', 'error'] as const;

export type ManualOrder = typeof manualOrders.$inferSelect;

/**
 * 브로커에 살아 있는 주문인가 — 취소·정정할 수 있는 주문. `error`(결말 미확정)는 뺀다: 주문 번호를 몰라 손댈 수 없다.
 * 일부 체결(`partial`)은 잔량이 취소된 뒤에도 그 상태로 남으므로 `resolvedAt`까지 본다.
 */
export const isLiveManualOrder = (o: Pick<ManualOrder, 'status' | 'resolvedAt'>): boolean =>
    o.resolvedAt == null && ['submitted', 'pending', 'partial'].includes(o.status);

export async function insertManualOrder(
    db: Db,
    params: {
        symbol: string;
        side: 'buy' | 'sell';
        quantity: number;
        clientOrderId: string;
        /** 지정가. 없으면 시장가. */
        limitPrice?: number;
        /** 정정으로 생긴 주문처럼 브로커가 이미 접수한 주문을 적을 때만. */
        status?: string;
        brokerOrderId?: string;
        rejectReason?: string;
    },
): Promise<ManualOrder> {
    const rows = await db
        .insert(manualOrders)
        .values({
            ...params,
            limitPrice: params.limitPrice == null ? null : String(params.limitPrice),
            status: params.status ?? 'submitted',
            broker: activeBroker(),
        })
        .returning();
    return rows[0];
}

export async function getManualOrder(db: Db, id: number): Promise<ManualOrder | undefined> {
    const rows = await db.select().from(manualOrders).where(eq(manualOrders.id, id)).limit(1);
    return rows[0];
}

export async function updateManualOrder(
    db: Db,
    id: number,
    updates: {
        status: string;
        filledQuantity?: number;
        filledPrice?: number | null;
        brokerOrderId?: string;
        rejectReason?: string;
        resolvedAt?: Date;
    },
): Promise<ManualOrder | undefined> {
    const rows = await db
        .update(manualOrders)
        .set({
            ...updates,
            filledPrice: updates.filledPrice == null ? undefined : String(updates.filledPrice),
        })
        .where(eq(manualOrders.id, id))
        .returning();
    return rows[0];
}

/** 최근 수동 주문(계좌 컨텍스트 안이면 그 계좌만) — 살아 있는 주문이 먼저. */
export async function getRecentManualOrders(db: Db, limit = 30): Promise<ManualOrder[]> {
    return db
        .select()
        .from(manualOrders)
        .where(brokerScope(manualOrders.broker))
        .orderBy(
            sql`(${manualOrders.resolvedAt} is null and ${manualOrders.status} in ('submitted', 'pending', 'partial')) desc`,
            desc(manualOrders.id),
        )
        .limit(limit);
}

/**
 * 결말이 안 난 최근 이틀의 주문 — 조회 때 브로커에 다시 물을 대상. 주문은 모두 당일 유효라 하루면 끝나지만, 하루를
 * 넘긴 것을 닫으려면(`refreshManualOrders`) 그 뒤에도 한 번은 봐야 한다.
 */
export async function getUnresolvedManualOrders(db: Db): Promise<ManualOrder[]> {
    return db
        .select()
        .from(manualOrders)
        .where(
            and(
                inArray(manualOrders.status, [...MANUAL_OPEN_STATUSES]),
                isNull(manualOrders.resolvedAt),
                gt(manualOrders.createdAt, sql`now() - interval '48 hours'`),
                brokerScope(manualOrders.broker),
            ),
        );
}

/**
 * 종목별 "앱에서 수동으로 산 주식 수" — 체결을 **시간순으로** 더하되 0 아래로 내려가지 않는다.
 *
 * 앱 밖에서 산 주식을 앱에서 팔면 그 매도는 이 장부에 없던 주식의 것이다. 단순 합(매수 − 매도)으로 두면 그 음수가
 * 남아 나중에 앱에서 산 주식을 지워 버리고(−10 뒤 +10 = 0), 그 주식이 봇 보유 대조에 "장부에 없는 보유"로 잡혀
 * 동기화가 봇 포지션으로 흡수한다.
 */
export async function getManualNetBySymbol(db: Db): Promise<Map<string, number>> {
    const rows = await db
        .select({
            symbol: manualOrders.symbol,
            side: manualOrders.side,
            filledQuantity: manualOrders.filledQuantity,
        })
        .from(manualOrders)
        .where(and(gt(manualOrders.filledQuantity, 0), brokerScope(manualOrders.broker)))
        .orderBy(manualOrders.id);
    const net = new Map<string, number>();
    for (const row of rows) {
        const signed = row.side === 'buy' ? row.filledQuantity : -row.filledQuantity;
        net.set(row.symbol, Math.max(0, (net.get(row.symbol) ?? 0) + signed));
    }
    for (const [symbol, quantity] of net) if (quantity <= 0) net.delete(symbol);
    return net;
}

/** 이 브로커 주문 id 중 수동 주문의 것 — reconcile이 id 없는 봇 주문에 수동 주문을 잘못 붙이지 않게 한다. */
export async function getManualBrokerOrderIds(db: Db, orderIds: string[]): Promise<Set<string>> {
    if (orderIds.length === 0) return new Set();
    const rows = await db
        .select({ id: manualOrders.brokerOrderId })
        .from(manualOrders)
        .where(
            and(inArray(manualOrders.brokerOrderId, orderIds), brokerScope(manualOrders.broker)),
        );
    return new Set(rows.map((r) => r.id).filter((x): x is string => x != null));
}
