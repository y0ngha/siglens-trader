import { and, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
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
    /** 새 기준이 시작된 시각. 그 뒤에 연 포지션은 이미 새 기준이다. */
    effectiveAt: Date;
    /** 그 뒤 첫 정규장이 열리는 시각. 그 뒤에 정한 예약은 새 기준이다. */
    firstOpenAt: Date;
    /** 분할 전에 본 마지막 가격. 모르면 null. */
    before: number | null;
    /** 예약에 남길 이름("10:1 분할"). */
    name: string;
}

export interface SplitChanges {
    positions: Array<{
        broker: string;
        from: { quantity: number; avgPrice: number; stopPrice: number | null };
        to: { quantity: number; avgPrice: number; stopPrice: number | null };
    }>;
    /** 가격이나 수량을 바꾼 예약의 수. */
    orders: number;
    /** 1주가 되지 않아 취소한 예약의 수. */
    canceled: number;
}

/** 목록에 같은 분할이 이틀에 겹쳐 있을 수 있다. 이 안에 반영한 것이 있으면 같은 분할로 본다. */
const SAME_SPLIT_DAYS = 10;
const shiftDate = (date: string, days: number) =>
    new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

const wholeShares = (quantity: number, factor: number) => Math.floor(quantity * factor + 1e-9);
/** 화면에 적는 자리까지. 1달러가 안 되면 넷째 자리까지 본다. */
const centPrice = (price: number) => Number(price.toFixed(price >= 1 ? 2 : 4));
const exactPrice = (price: number) => Number(price.toFixed(6));
/** `price`가 `a`보다 `b`에 가까운가. 두 배와 절반을 같은 거리로 본다. */
const nearer = (price: number, a: number, b: number) =>
    Math.abs(Math.log(price / b)) < Math.abs(Math.log(price / a));

/** 예약을 걸 때의 가격은 우리가 아는 가격과 하룻밤의 움직임만큼 다를 수 있다. */
const SLACK = 1.1;
/**
 * 새 기준이 시작되고 첫 정규장이 열리기 전에 정한 예약의 가격이 옛 기준의 것인가. 그사이에는 앱에 아직 옛 종가가 보인다.
 * 이미 지난 가격으로는 예약을 걸지 않으므로, 어느 기준에서 걸 수 있었던 가격인지로 가른다. 둘 다 되면 가까운 쪽이다.
 */
function isOldPrice(condition: string, price: number, before: number, after: number): boolean {
    const possible = (then: number) =>
        condition === 'price_lte' ? price <= then * SLACK : price >= then / SLACK;
    const old = possible(before);
    return old === possible(after) ? nearer(price, after, before) : old;
}

/**
 * 분할 하나를 장부에 반영한다: 봇 포지션(수량, 평단, 손절가), 걸려 있는 예약(가격, 수량), 적어 둔 가격. 모든 계좌를 한 번에
 * 고친다. 분할은 계좌의 일이 아니라 종목의 일이다. 이미 반영한 분할이면 아무것도 바꾸지 않고 null이다.
 *
 * 수량은 정수로 내린다. 남는 소수는 증권사가 현금으로 준다. 1주가 되지 않는 포지션은 닫고(체결이 아니므로 `trades`에 쓰지
 * 않는다, 보유 동기화와 같다) 예약은 취소한다.
 */
export async function applyStockSplit(db: Db, s: SplitToApply): Promise<SplitChanges | null> {
    return db.transaction(async (tx) => {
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
        // 두 크론이 동시에 와도 하나만 잡는다. 늦은 쪽은 앞의 커밋을 기다렸다가 빈손으로 돌아간다.
        const [record] = await tx
            .insert(stockSplits)
            .values({
                symbol: s.symbol,
                splitDate: s.date,
                numerator: String(s.numerator),
                denominator: String(s.denominator),
                shareFactor: String(s.shareFactor),
                effectiveAt: s.effectiveAt,
                detail: {},
            })
            .onConflictDoNothing()
            .returning({ id: stockSplits.id });
        if (!record) return null;

        const changes: SplitChanges = { positions: [], orders: 0, canceled: 0 };
        const after = s.before == null ? null : s.before * s.priceFactor;
        // 분할 뒤에 보유 동기화를 한 계좌는 수량과 평단이 이미 새 기준일 수 있다. 손절가는 동기화가 건드리지 않는다.
        const syncs = await tx
            .select({ broker: cronRuns.broker })
            .from(cronRuns)
            .where(
                and(
                    eq(cronRuns.cronType, 'holdings_sync'),
                    eq(cronRuns.status, 'completed'),
                    gte(cronRuns.startedAt, s.effectiveAt),
                    sql`${cronRuns.summary} -> 'items' @> ${JSON.stringify([{ symbol: s.symbol }])}::jsonb`,
                ),
            );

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
        for (const p of open) {
            const from = {
                quantity: p.quantity,
                avgPrice: Number(p.avgPrice),
                stopPrice: p.stopPrice == null ? null : Number(p.stopPrice),
            };
            const synced =
                s.before != null &&
                after != null &&
                nearer(from.avgPrice, s.before, after) &&
                syncs.some((run) => run.broker === p.broker);
            const to = {
                quantity: synced ? from.quantity : wholeShares(from.quantity, s.shareFactor),
                avgPrice: synced ? from.avgPrice : exactPrice(from.avgPrice * s.priceFactor),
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
            changes.positions.push({ broker: p.broker, from, to });
        }

        const waiting = await tx
            .select()
            .from(conditionalOrders)
            .where(
                and(eq(conditionalOrders.symbol, s.symbol), eq(conditionalOrders.status, 'active')),
            )
            .for('update');
        for (const c of waiting) {
            const price = c.triggerPrice == null ? null : Number(c.triggerPrice);
            const old =
                c.setAt < s.effectiveAt ||
                (c.setAt < s.firstOpenAt &&
                    price != null &&
                    s.before != null &&
                    after != null &&
                    isOldPrice(c.condition, price, s.before, after));
            if (!old) continue;
            const quantity = wholeShares(c.quantity, s.shareFactor);
            if (quantity === 0) {
                await tx
                    .update(conditionalOrders)
                    .set({
                        status: 'canceled',
                        resolvedAt: new Date(),
                        note: `${s.name} 뒤 1주가 되지 않아 취소했습니다.`,
                    })
                    .where(eq(conditionalOrders.id, c.id));
                changes.canceled++;
            } else if (price != null || quantity !== c.quantity) {
                await tx
                    .update(conditionalOrders)
                    .set({
                        quantity,
                        triggerPrice:
                            price == null ? null : String(centPrice(price * s.priceFactor)),
                        note: `${s.name}에 맞춰 바꿨습니다.`,
                    })
                    .where(eq(conditionalOrders.id, c.id));
                changes.orders++;
            }
        }

        // 앞 장의 가격은 언제나 분할 전의 것이다. 마지막으로 본 가격은 새 기준에서 본 것이면 그대로 둔다.
        const factor = sql`${String(s.priceFactor)}::numeric`;
        const old = lte(priceMarks.at, s.effectiveAt);
        await tx
            .update(priceMarks)
            .set({
                price: sql`${priceMarks.price} * case when ${old} then ${factor} else 1 end`,
                priorClose: sql`${priceMarks.priorClose} * ${factor}`,
            })
            .where(eq(priceMarks.symbol, s.symbol));
        await tx.update(stockSplits).set({ detail: changes }).where(eq(stockSplits.id, record.id));
        return changes;
    });
}

/** 이 종목에 최근 반영한 분할이 있는가. */
export async function hasRecentSplit(db: Db, symbol: string, since: Date): Promise<boolean> {
    const rows = await db
        .select({ id: stockSplits.id })
        .from(stockSplits)
        .where(and(eq(stockSplits.symbol, symbol), gte(stockSplits.appliedAt, since)))
        .limit(1);
    return rows.length > 0;
}

/** 이 종목에 마지막으로 반영한 분할의 시각. 그 앞에 적은 가격은 옛 기준이다. */
export async function lastSplitAt(db: Db, symbol: string): Promise<Date | null> {
    const rows = await db
        .select({ at: sql<string | null>`max(${stockSplits.effectiveAt})` })
        .from(stockSplits)
        .where(eq(stockSplits.symbol, symbol));
    return rows[0]?.at == null ? null : new Date(rows[0].at);
}
