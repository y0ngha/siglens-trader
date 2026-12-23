import { and, asc, desc, eq, gte, inArray, isNull, lt, lte, sql } from 'drizzle-orm';
import { activeBroker } from '../broker-context.js';
import type { ConditionalOrder } from './conditional-orders.js';
import type { HoldingsSyncItem } from './holdings-sync.js';
import type { Db } from './index.js';
import { conditionalOrders, cronRuns, positions, priceMarks, stockSplits } from './schema.js';

export interface PriceMark {
    symbol: string;
    price: number;
    at: Date;
    priorClose: number | null;
}

/** 종목마다 정규장에서 본 마지막 가격. 적어 둔 적이 없으면 빠진다. */
export async function getPriceMarks(
    db: Db,
    symbols: readonly string[],
): Promise<Map<string, PriceMark>> {
    if (symbols.length === 0) return new Map();
    const rows = await db
        .select()
        .from(priceMarks)
        .where(inArray(priceMarks.symbol, [...symbols]));
    return new Map(
        rows.map((r) => [
            r.symbol,
            {
                symbol: r.symbol,
                price: Number(r.price),
                at: r.at,
                priorClose: r.priorClose == null ? null : Number(r.priorClose),
            },
        ]),
    );
}

export async function setPriceMarks(db: Db, marks: readonly PriceMark[]): Promise<void> {
    if (marks.length === 0) return;
    await db
        .insert(priceMarks)
        .values(
            marks.map((m) => ({
                ...m,
                price: String(m.price),
                priorClose: m.priorClose == null ? null : String(m.priorClose),
            })),
        )
        .onConflictDoUpdate({
            target: priceMarks.symbol,
            set: {
                price: sql`excluded.price`,
                at: sql`excluded.at`,
                priorClose: sql`excluded.prior_close`,
            },
        });
}

export interface SplitToApply {
    symbol: string;
    /** 목록에 적힌 날짜(ET `YYYY-MM-DD`). */
    date: string;
    numerator: number;
    denominator: number;
    priceFactor: number;
    shareFactor: number;
    /** 새 기준이 시작된 시각. 그 뒤에 연 포지션과 그 뒤의 체결은 이미 새 기준이다. */
    effectiveAt: Date;
    /** 옛 가격을 마지막으로 본 시각. 그 뒤에 한 보유 동기화는 증권사의 새 수량을 적었을 수 있다. */
    seenAt: Date | null;
}

interface Size {
    quantity: number;
    avgPrice: number;
    stopPrice: number | null;
}
export interface PositionChange {
    broker: string;
    from: Size;
    to: Size;
}
export type AppliedSplit = typeof stockSplits.$inferSelect;

/** 목록에 같은 분할이 이틀에 겹쳐 있을 수 있다. 이 안에 반영한 것이 있으면 같은 분할로 본다. */
const SAME_SPLIT_DAYS = 10;
const shiftDate = (date: string, days: number) =>
    new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

const wholeShares = (quantity: number, factor: number) => Math.floor(quantity * factor + 1e-9);
/** 화면에 적는 자리까지. 1달러가 안 되면 넷째 자리까지 본다. */
const centPrice = (price: number) => Number(price.toFixed(price >= 1 ? 2 : 4));
const exactPrice = (price: number) => Number(price.toFixed(6));

/**
 * 분할 하나를 장부에 반영한다: 봇 포지션(수량, 평단, 손절가)과 적어 둔 가격. 모든 계좌를 한 번에 고친다. 분할은 계좌의 일이
 * 아니라 종목의 일이다. 걸려 있는 예약은 다음 장에서 따로 바꾼다(`rescaleOrders`). 이미 반영한 분할이면 아무것도 바꾸지 않고
 * null이다.
 *
 * 수량은 정수로 내린다. 남는 소수는 증권사가 현금으로 준다. 1주가 되지 않는 포지션은 닫는다(체결이 아니므로 `trades`에 쓰지
 * 않는다, 보유 동기화와 같다).
 */
export async function applyStockSplit(db: Db, s: SplitToApply): Promise<PositionChange[] | null> {
    return db.transaction(async (tx) => {
        // 두 크론이 같은 분할을 다른 날짜로 골라도 하나만 반영한다. 늦은 쪽은 앞의 커밋을 기다렸다가 빈손으로 돌아간다.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`split:${s.symbol}`}))`);
        const same = await tx
            .select({ id: stockSplits.id })
            .from(stockSplits)
            .where(
                and(
                    eq(stockSplits.symbol, s.symbol),
                    gte(stockSplits.splitDate, shiftDate(s.date, -SAME_SPLIT_DAYS)),
                    lte(stockSplits.splitDate, shiftDate(s.date, SAME_SPLIT_DAYS)),
                ),
            )
            .limit(1);
        if (same.length > 0) return null;

        const syncs = await tx
            .select({ summary: cronRuns.summary })
            .from(cronRuns)
            .where(
                and(
                    eq(cronRuns.cronType, 'holdings_sync'),
                    eq(cronRuns.status, 'completed'),
                    gte(cronRuns.startedAt, s.seenAt ?? s.effectiveAt),
                ),
            )
            .orderBy(asc(cronRuns.startedAt));
        const items = syncs.flatMap(
            (run) => (run.summary as { items?: HoldingsSyncItem[] } | null)?.items ?? [],
        );
        const off = (a: number, b: number) => Math.abs(Math.log(a / b));
        /** 보유 동기화가 증권사의 새 수량으로 덮은 포지션이면, 덮기 전의 장부. 그것에 곱해야 두 번 곱하지 않는다. */
        const beforeSync = (id: number) =>
            items.flatMap((i) => {
                if (i.action !== 'update' || i.positionId !== id) return [];
                const grew = i.broker.quantity / i.db.quantity;
                return off(grew, s.shareFactor) < off(grew, 1) ? [i.db] : [];
            })[0];

        const open = await tx
            .select()
            .from(positions)
            .where(
                and(
                    eq(positions.symbol, s.symbol),
                    eq(positions.status, 'open'),
                    lt(positions.openedAt, s.effectiveAt),
                ),
            )
            .for('update');
        const changes: PositionChange[] = [];
        for (const p of open) {
            const from = {
                quantity: p.quantity,
                avgPrice: Number(p.avgPrice),
                stopPrice: p.stopPrice == null ? null : Number(p.stopPrice),
            };
            const old = beforeSync(p.id) ?? from;
            const to = {
                quantity: wholeShares(old.quantity, s.shareFactor),
                avgPrice: exactPrice(old.avgPrice * s.priceFactor),
                stopPrice:
                    from.stopPrice == null ? null : exactPrice(from.stopPrice * s.priceFactor),
            };
            await tx
                .update(positions)
                .set(
                    to.quantity > 0
                        ? {
                              quantity: to.quantity,
                              avgPrice: String(to.avgPrice),
                              stopPrice: to.stopPrice == null ? null : String(to.stopPrice),
                          }
                        : { status: 'closed', closedAt: new Date() },
                )
                .where(eq(positions.id, p.id));
            changes.push({ broker: p.broker, from, to });
        }

        // 새 기준에서 본 가격은 그대로 둔다.
        const factor = sql`${String(s.priceFactor)}::numeric`;
        await tx
            .update(priceMarks)
            .set({
                price: sql`${priceMarks.price} * ${factor}`,
                priorClose: sql`${priceMarks.priorClose} * ${factor}`,
            })
            .where(and(eq(priceMarks.symbol, s.symbol), lte(priceMarks.at, s.effectiveAt)));
        await tx.insert(stockSplits).values({
            symbol: s.symbol,
            splitDate: s.date,
            numerator: String(s.numerator),
            denominator: String(s.denominator),
            shareFactor: String(s.shareFactor),
            effectiveAt: s.effectiveAt,
            detail: { positions: changes },
        });
        return changes;
    });
}

/** 걸려 있던 예약을 아직 바꾸지 않은 분할 가운데 `before`보다 먼저 시작한 것. */
export async function splitsWithOldOrders(db: Db, before: Date): Promise<AppliedSplit[]> {
    return db
        .select()
        .from(stockSplits)
        .where(and(isNull(stockSplits.ordersAt), lt(stockSplits.effectiveAt, before)));
}

/**
 * 분할 앞의 기준으로 건 예약(`isOld`)의 가격과 수량을 새 기준으로 바꾼다. 분할 하나에 한 번만 한다. 1주가 되지 않는 것은
 * 취소한다.
 */
export async function rescaleOrders(
    db: Db,
    split: AppliedSplit,
    priceFactor: number,
    name: string,
    isOld: (order: ConditionalOrder) => boolean,
): Promise<{ changed: number; canceled: number }> {
    return db.transaction(async (tx) => {
        const now = new Date();
        const counts = { changed: 0, canceled: 0 };
        // 다른 크론이 먼저 바꿨으면 손대지 않는다.
        const mine = await tx
            .update(stockSplits)
            .set({ ordersAt: now })
            .where(and(eq(stockSplits.id, split.id), isNull(stockSplits.ordersAt)))
            .returning({ id: stockSplits.id });
        if (mine.length === 0) return counts;
        const waiting = await tx
            .select()
            .from(conditionalOrders)
            .where(
                and(
                    eq(conditionalOrders.symbol, split.symbol),
                    eq(conditionalOrders.status, 'active'),
                ),
            )
            .for('update');
        for (const order of waiting.filter(isOld)) {
            const quantity = wholeShares(order.quantity, Number(split.shareFactor));
            await tx
                .update(conditionalOrders)
                .set(
                    quantity > 0
                        ? {
                              quantity,
                              triggerPrice:
                                  order.triggerPrice == null
                                      ? null
                                      : String(centPrice(Number(order.triggerPrice) * priceFactor)),
                              setAt: now,
                              refPrice: null,
                              note: `${name}에 맞춰 바꿨습니다.`,
                          }
                        : {
                              status: 'canceled',
                              resolvedAt: now,
                              note: `${name} 뒤 1주가 되지 않아 취소했습니다.`,
                          },
                )
                .where(eq(conditionalOrders.id, order.id));
            counts[quantity > 0 ? 'changed' : 'canceled']++;
        }
        return counts;
    });
}

/** `since` 뒤로 장부에 반영한 분할(최근 것부터). */
export async function splitsAppliedSince(db: Db, since: Date): Promise<AppliedSplit[]> {
    return db
        .select()
        .from(stockSplits)
        .where(gte(stockSplits.appliedAt, since))
        .orderBy(desc(stockSplits.appliedAt));
}

/** 지금 계좌의 증권사가 새 수량을 반영한 것을 보았다고 적는다. */
export async function markBrokerSettled(db: Db, id: number): Promise<void> {
    const broker = JSON.stringify([activeBroker()]);
    await db
        .update(stockSplits)
        .set({ settledBrokers: sql`${stockSplits.settledBrokers} || ${broker}::jsonb` })
        .where(eq(stockSplits.id, id));
}

/** 이 종목에 마지막으로 분할을 반영한 시각. 그 앞의 분석은 옛 기준의 가격으로 말한다. */
export async function lastSplitAt(db: Db, symbol: string): Promise<Date | null> {
    const rows = await db
        .select({ at: sql<string | null>`max(${stockSplits.appliedAt})` })
        .from(stockSplits)
        .where(eq(stockSplits.symbol, symbol));
    return rows[0]?.at == null ? null : new Date(rows[0].at);
}
