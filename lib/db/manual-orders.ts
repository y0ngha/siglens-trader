import { and, desc, eq, gt, inArray, isNull, like, lte, ne, or, sql } from 'drizzle-orm';
import type { Db, DbOrTx } from './index.js';
import { manualOrders, stockSplits } from './schema.js';
import { brokerScope } from './broker-scope.js';
import { activeBroker } from '../broker-context.js';
import { tradingDayEnd } from '../market-session.js';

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
    filledQuantity?: number;
    filledPrice?: number | null;
    brokerOrderId?: string;
    /** null이면 지운다. */
    rejectReason?: string | null;
    resolvedAt?: Date;
}

/** 살아 있는 행만 고친다. 이미 끝났으면 undefined. */
async function updateLive(
    db: DbOrTx,
    id: number,
    { filledQuantity: filled, filledPrice, ...updates }: ManualOrderUpdate,
): Promise<ManualOrder | undefined> {
    const rows = await db
        .update(manualOrders)
        .set({
            ...updates,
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
 * 주문을 끝낼 때는 그 주문의 정정까지 한 트랜잭션에서 맞춘다(`settleReplacement`) — 끝난 행은 다시 묻지 않으므로 뒤의
 * 쓰기만 실패하면 영영 어긋난다. 같은 주문을 끝내려는 조회 둘은 행 잠금으로 한 줄로 세운다.
 */
export async function updateManualOrder(
    db: Db,
    id: number,
    updates: ManualOrderUpdate,
): Promise<ManualOrder | undefined> {
    if (!updates.resolvedAt) {
        return (await updateLive(db, id, updates)) ?? getManualOrder(db, id);
    }
    return db.transaction(async (tx) => {
        await tx
            .select({ id: manualOrders.id })
            .from(manualOrders)
            .where(eq(manualOrders.id, id))
            .for('update');
        await updateLive(tx, id, updates);
        const order = await getManualOrder(tx, id);
        if (order) await settleReplacement(tx, order);
        return order;
    });
}

/** 끝난 주문과 그 주문의 정정으로 적은 행들을 맞춘다. */
async function settleReplacement(tx: DbOrTx, order: ManualOrder): Promise<void> {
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
        .returning({ brokerOrderId: manualOrders.brokerOrderId });
    if (successors.some((o) => o.brokerOrderId)) {
        await closeUnknown();
    } else if (successors.length === 0) {
        // 잇는 주문이 장부에 없다(증권사 앱에서 정정했다). 새 주문은 증권사에 살아 있을 수 있어 "확인 필요"로 적는다.
        await tx.insert(manualOrders).values({
            broker: order.broker,
            symbol: order.symbol,
            side: order.side,
            quantity: rest,
            limitPrice: order.limitPrice,
            clientOrderId: replacementKey(order.id),
            status: 'error',
            rejectReason: 'replacement-unknown',
        });
    }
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

/** 정정으로 생긴 주문의 `client_order_id`. 앞부분이 원주문과 잇는 표시다. 거절된 뒤 다시 정정할 수 있어 끝은 매번 다르다. */
const replacementPrefix = (originalId: number) => `amend-${originalId}-`;
export const replacementKey = (originalId: number) =>
    `${replacementPrefix(originalId)}${crypto.randomUUID()}`;

/** 이 계좌에 걸려 있는 이 종목의 수동 주문. 브로커에 물을 수 있는 것(주문 번호가 있는 것)만. */
export async function getLiveManualOrders(db: Db, symbol: string): Promise<ManualOrder[]> {
    const rows = await db
        .select()
        .from(manualOrders)
        .where(
            and(
                eq(manualOrders.symbol, symbol),
                isNull(manualOrders.resolvedAt),
                brokerScope(manualOrders.broker),
            ),
        )
        .orderBy(manualOrders.id);
    return rows.filter((o) => isLiveManualOrder(o) && o.brokerOrderId);
}

/**
 * 결말이 안 난 주문 — 조회 때 브로커에 다시 물을 대상. 살아 있는 주문은 나이를 보지 않는다: 며칠 만에 앱을 열어도
 * 그사이의 체결이 장부에 올라야 한다(하루를 넘긴 것은 `refreshManualOrders`가 닫는다). 결말을 모르는 것(`error`)은 이틀까지만 묻는다.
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
 * 남아 나중에 앱에서 산 주식을 지워 버리고(−10 뒤 +10 = 0), 그 주식이 봇 보유 대조에 "장부에 없는 보유"로 잡혀
 * 동기화가 봇 포지션으로 흡수한다. 그냥 더한 합은 `flow`로 따로 준다: 계좌의 보유가 앱 때문에 얼마나 움직였는지는 그쪽이 맞다.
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
