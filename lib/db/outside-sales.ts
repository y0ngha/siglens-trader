import { and, eq, inArray, sql } from 'drizzle-orm';
import { activeBroker } from '../broker-context.js';
import { brokerScope } from './broker-scope.js';
import { cancelPriceExits } from './conditional-orders.js';
import type { Db } from './index.js';
import { manualOrders, positions } from './schema.js';

/** 증권사 앱에서 낸 매도 주문 하나에서 이번에 장부에 올리는 것. */
export interface OutsideSale {
    orderId: string;
    /** 이번에 올리는 수량과, 그 가운데 앱에서 산 몫(나머지는 봇의 주식이거나 앱 밖에서 산 것). */
    quantity: number;
    mine: number;
    /** 지금까지 이 주문이 체결된 수량. */
    filled: number;
    price: number | null;
    soldAt: Date;
}

/**
 * 이 주문들 가운데 수동 주문 장부에 있는 것. `quantity`는 앱이 낸 주문이면 주문한 수량이고, 앱 밖 매도면 지금까지 올린 수량이다.
 * `seen`은 마지막으로 올릴 때 체결돼 있던 수량이다. 걸어 둔 지정가는 나눠 체결되고 보유는 체결을 늦게 따라올 수 있어, 주문
 * 번호만으로는 다 올렸는지 알 수 없다.
 */
export async function getBookedSales(
    db: Db,
    orderIds: string[],
): Promise<Map<string, { quantity: number; seen: number }>> {
    if (orderIds.length === 0) return new Map();
    const rows = await db
        .select({
            id: manualOrders.brokerOrderId,
            quantity: manualOrders.quantity,
            fills: manualOrders.fills,
        })
        .from(manualOrders)
        .where(
            and(inArray(manualOrders.brokerOrderId, orderIds), brokerScope(manualOrders.broker)),
        );
    return new Map(
        rows.map(({ id, quantity, fills }) => [
            id!,
            { quantity, seen: Math.max(quantity, ...fills.map((f) => f.seen ?? 0)) },
        ]),
    );
}

/**
 * 앱 밖에서 판 것을 장부에 올린다: 봇 포지션을 줄이거나 닫고(`position`), 매도를 내역에 적고(수동 몫은 `mine`만큼 준다), 주인이
 * 없어진 손절과 익절을 취소한다(`exitsBefore`보다 먼저 건 것). 취소한 수를 돌려준다. 한 트랜잭션이라 일부만 남지 않는다: 포지션만
 * 줄면 같은 매도가 다음 차이의 근거로 또 쓰인다. 같은 주문이 더 체결됐으면 그 행에 더한다.
 */
export async function applyOutsideSales(
    db: Db,
    symbol: string,
    sales: readonly OutsideSale[],
    position: { id: number; from: number; to: number } | null,
    exitsBefore: Date | null,
): Promise<number> {
    const broker = activeBroker();
    return db.transaction(async (tx) => {
        if (position) {
            const { id, from, to } = position;
            const rows = await tx
                .update(positions)
                .set(to > 0 ? { quantity: to } : { status: 'closed', closedAt: new Date() })
                .where(
                    and(
                        eq(positions.id, id),
                        eq(positions.status, 'open'),
                        eq(positions.quantity, from),
                    ),
                )
                .returning({ id: positions.id });
            if (rows.length === 0) throw new Error('포지션이 그사이 바뀌었습니다');
        }
        for (const { orderId, quantity, mine, filled, price, soldAt } of sales) {
            await tx
                .insert(manualOrders)
                .values({
                    symbol,
                    side: 'sell',
                    quantity,
                    status: 'outside',
                    filledQuantity: mine,
                    // 판 때가 아니라 알게 된 때다. 산 체결도 알게 된 때로 적혀 있어, 판 때로 적으면 순서가 뒤바뀔 수 있다.
                    fills: [{ at: Date.now(), quantity: mine, seen: filled }],
                    filledPrice: price == null ? null : String(price),
                    brokerOrderId: orderId,
                    clientOrderId: `outside-${broker}-${orderId}`,
                    createdAt: soldAt,
                    resolvedAt: new Date(),
                    broker,
                })
                .onConflictDoUpdate({
                    target: manualOrders.clientOrderId,
                    set: {
                        quantity: sql`${manualOrders.quantity} + excluded.quantity`,
                        filledQuantity: sql`${manualOrders.filledQuantity} + excluded.filled_quantity`,
                        fills: sql`${manualOrders.fills} || excluded.fills`,
                        filledPrice: sql`excluded.filled_price`,
                    },
                });
        }
        const note = '주식을 모두 팔아 취소했습니다.';
        return exitsBefore ? cancelPriceExits(tx, broker, symbol, note, exitsBefore) : 0;
    });
}
