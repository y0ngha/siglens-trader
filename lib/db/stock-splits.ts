import { and, asc, desc, eq, gte, inArray, lt, lte, sql } from 'drizzle-orm';
import { activeBroker } from '../broker-context.js';
import { brokerScope } from './broker-scope.js';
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

interface SplitToApply {
    symbol: string;
    /** 목록에 적힌 날짜(ET `YYYY-MM-DD`). */
    date: string;
    numerator: number;
    denominator: number;
    priceFactor: number;
    shareFactor: number;
    /** 메일과 예약의 메모에 적는 이름. */
    name: string;
    /** 새 기준이 시작된 시각. 그 뒤에 연 포지션과 그 뒤의 체결은 이미 새 기준이다. */
    effectiveAt: Date;
    /** 그 뒤의 첫 정규장이 열리는 시각. */
    opensAt: Date;
    /** 옛 가격을 마지막으로 본 시각. 그 뒤에 한 보유 동기화는 증권사의 새 수량을 적었을 수 있다. */
    seenAt: Date | null;
}

interface Size {
    quantity: number;
    avgPrice: number;
    stopPrice: number | null;
}
interface SplitChanges {
    id: number;
    positions: Array<{ broker: string; from: Size; to: Size }>;
    /** 가격과 수량을 바꾼 예약과 취소한 예약의 수. */
    orders: { changed: number; canceled: number };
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
 * 분할 하나를 장부에 반영한다: 봇 포지션(수량, 평단, 손절가), 걸려 있는 예약(가격, 수량), 적어 둔 가격. 모든 계좌를 한 번에
 * 고친다. 분할은 계좌의 일이 아니라 종목의 일이다. 이미 반영한 분할이면 아무것도 바꾸지 않고 null이다.
 *
 * 수량은 정수로 내린다. 남는 소수는 증권사가 현금으로 준다. 1주가 되지 않으면 포지션은 닫고(체결이 아니므로 `trades`에 쓰지
 * 않는다, 보유 동기화와 같다) 예약은 취소한다.
 *
 * 새 기준이 시작되고 장이 열리기 전에 정한 예약도 취소한다. 그때는 화면의 가격과 수량이 따로 바뀌어, 어느 기준으로 정했는지 알 수
 * 없다. 분할이 목록에 있으면 그 시간에는 예약을 받지 않으므로(`splitRefusal`), 목록에 늦게 오른 분할에만 있는 일이다.
 */
export async function applyStockSplit(db: Db, s: SplitToApply): Promise<SplitChanges | null> {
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
        const changes: SplitChanges['positions'] = [];
        for (const p of open) {
            const from = {
                quantity: p.quantity,
                avgPrice: Number(p.avgPrice),
                stopPrice: p.stopPrice == null ? null : Number(p.stopPrice),
            };
            const synced = beforeSync(p.id);
            const old = synced ?? from;
            const shares = wholeShares(old.quantity, s.shareFactor);
            const to = {
                // 동기화한 뒤에 팔아 줄어든 것을 되살리지 않는다. 지금 수량은 이미 새 기준이다.
                quantity: synced ? Math.min(shares, p.quantity) : shares,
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

        const waiting = await tx
            .select()
            .from(conditionalOrders)
            .where(
                and(eq(conditionalOrders.symbol, s.symbol), eq(conditionalOrders.status, 'active')),
            )
            .for('update');
        const orders = { changed: 0, canceled: 0 };
        for (const o of waiting) {
            const setAt = o.setAt ?? o.createdAt;
            if (setAt >= s.opensAt) continue;
            const unclear = setAt >= s.effectiveAt;
            const quantity = unclear ? 0 : wholeShares(o.quantity, s.shareFactor);
            const triggerPrice =
                o.triggerPrice == null
                    ? null
                    : String(centPrice(Number(o.triggerPrice) * s.priceFactor));
            await tx
                .update(conditionalOrders)
                .set(
                    quantity > 0
                        ? { quantity, triggerPrice, note: `${s.name}에 맞춰 바꿨습니다.` }
                        : {
                              status: 'canceled',
                              resolvedAt: new Date(),
                              note: unclear
                                  ? `${s.name} 직전에 걸어 취소했습니다. 다시 걸어 주세요.`
                                  : `${s.name} 뒤 1주가 되지 않아 취소했습니다.`,
                          },
                )
                .where(eq(conditionalOrders.id, o.id));
            orders[quantity > 0 ? 'changed' : 'canceled']++;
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
        const [{ id }] = await tx
            .insert(stockSplits)
            .values({
                symbol: s.symbol,
                splitDate: s.date,
                numerator: String(s.numerator),
                denominator: String(s.denominator),
                shareFactor: String(s.shareFactor),
                effectiveAt: s.effectiveAt,
                detail: { positions: changes, orders },
            })
            .returning({ id: stockSplits.id });
        return { id, positions: changes, orders };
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

/** 한 종목의 그때 보유. `ledger`는 그때 장부에 있던 수량(봇 + 앱에서 산 몫)이다. */
export interface HeldThen {
    quantity: number;
    avgPrice: number;
    ledger: number;
}
/** reconcile이 `cron_runs.summary.held`에 남기는 그 계좌의 보유. */
export type HeldSnapshot = Record<string, HeldThen>;

/** `at` 앞의 마지막 대조 때 이 계좌에 있던 이 종목. 없던 종목이면 undefined, 대조한 적이 없어도 undefined. */
export async function heldBefore(db: Db, symbol: string, at: Date): Promise<HeldThen | undefined> {
    const rows = await db
        .select({ summary: cronRuns.summary })
        .from(cronRuns)
        .where(
            and(
                eq(cronRuns.cronType, 'reconcile'),
                lt(cronRuns.startedAt, at),
                brokerScope(cronRuns.broker),
                sql`${cronRuns.summary} ? 'held'`,
            ),
        )
        .orderBy(desc(cronRuns.startedAt))
        .limit(1);
    return (rows[0]?.summary as { held: HeldSnapshot } | undefined)?.held[symbol];
}

/** 이 종목에 마지막으로 분할을 반영한 시각. 그 앞의 분석은 옛 기준의 가격으로 말한다. */
export async function lastSplitAt(db: Db, symbol: string): Promise<Date | null> {
    const rows = await db
        .select({ at: sql<string | null>`max(${stockSplits.appliedAt})` })
        .from(stockSplits)
        .where(eq(stockSplits.symbol, symbol));
    return rows[0]?.at == null ? null : new Date(rows[0].at);
}
