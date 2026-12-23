import crypto from 'node:crypto';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { brokerScope } from './broker-scope.js';
import type { Db } from './index.js';
import { cronRuns, positions } from './schema.js';
import { openPosition } from './queries.js';

/**
 * 브로커 보유 → DB `positions` 동기화 (docs/specs/2026-11-06-holdings-sync-design.md).
 *
 * reconcile의 보유 대조와 대시보드의 "Toss 보유 동기화"가 **같은 비교**를 쓴다 — 두 벌이면
 * 메일이 말하는 불일치와 동기화가 고치는 불일치가 조용히 갈라진다.
 *
 * trades에는 쓰지 않는다: 동기화는 체결이 아니라 장부 교정이고, 가짜 거래는 실현 손익과
 * 일일 손실·거래 한도를 오염시킨다. 변경 전후는 호출부가 `cron_runs`에 남긴다.
 */

/** 브로커 보유의 최소 형태 — lib/db가 lib/trading 타입에 기대지 않도록 따로 둔다. */
export interface BrokerHoldingLike {
    symbol: string;
    quantity: number;
    avgPrice: number;
    currency: string;
    marketCountry: string;
}

export interface OpenPositionLike {
    id: number;
    symbol: string;
    quantity: number;
    avgPrice: string | number;
}

/** 수량 허용오차 — 소수 주(fractional US shares) 잡음. reconcile과 같은 값. */
export const HOLDINGS_QTY_EPSILON = 0.01;
/** 평단 허용오차 — 반 센트. 그보다 작은 차이는 표시 반올림이다. */
export const HOLDINGS_PRICE_EPSILON = 0.005;

export type HoldingsSyncItem =
    | {
          action: 'update';
          symbol: string;
          positionId: number;
          db: { quantity: number; avgPrice: number };
          broker: { quantity: number; avgPrice: number };
          /** 브로커 원 수량(소수 주 포함) — 경보 문구용. `broker.quantity`는 내린 값이다. */
          brokerQuantity: number;
          /** 수량이 어긋났는가 — reconcile 경보는 이것만 본다(평단 차이는 경보하지 않는다). */
          quantityMismatch: boolean;
      }
    | {
          action: 'close';
          symbol: string;
          positionId: number;
          db: { quantity: number; avgPrice: number };
          /** 브로커 원 수량(소수 주 포함). 0이 아니면 정수로 내린 값이 0이었다는 뜻이다. */
          brokerQuantity: number;
      }
    | {
          action: 'open';
          symbol: string;
          broker: { quantity: number; avgPrice: number };
      };

export function isUsHolding(h: Pick<BrokerHoldingLike, 'currency' | 'marketCountry'>): boolean {
    return h.currency === 'USD' || h.marketCountry === 'US';
}

/**
 * 브로커 보유에서 **앱에서 수동으로 산 주식**을 덜어낸다 — 남는 것이 봇 포지션과 대조할 수량이다.
 *
 * 수동 몫은 `manualNet`(수동 주문 장부의 순 체결 수량)이되, 실제로 봇 몫 위에 얹혀 있는 만큼만 인정한다:
 * `min(manualNet, 보유 − 봇 포지션)`. 수동으로 산 주식을 앱 밖에서 팔았으면 장부에는 남아 있어도 계좌에는 없다 —
 * 그만큼을 그대로 빼면 봇 포지션이 모자란 것처럼 보이고, 동기화가 봇 포지션을 줄여 버린다.
 *
 * 봇 포지션과 수동 몫이 섞인 종목은 브로커 평단이 두 몫의 평균이라 봇 포지션의 평단으로 쓸 수 없다 → 평단을 0으로
 * 내려 `diffHoldings`가 DB 평단을 유지하게 한다.
 */
export function excludeManualHoldings<H extends BrokerHoldingLike>(
    holdings: readonly H[],
    openPositions: readonly OpenPositionLike[],
    manualNet: ReadonlyMap<string, number>,
): H[] {
    const botQty = new Map(openPositions.map((p) => [p.symbol, Number(p.quantity)]));
    return holdings.map((h) => {
        const bot = botQty.get(h.symbol) ?? 0;
        const manual = Math.min(manualNet.get(h.symbol) ?? 0, Math.max(0, h.quantity - bot));
        if (manual <= 0) return h;
        // 봇 포지션이 없는 종목은 평단을 남긴다 — 남은 수량이 있으면 고아 체결로 보고돼야 한다.
        return { ...h, quantity: h.quantity - manual, avgPrice: bot > 0 ? 0 : h.avgPrice };
    });
}

/**
 * 수동 몫이 **가리는** 불일치 — 봇 포지션이 있는 종목에서 `브로커 보유 < 봇 포지션 + 앱에서 산 주식`인 경우.
 *
 * `excludeManualHoldings`는 그 차이를 "수동 주식을 앱 밖에서 팔았다"로 읽고 봇 수량을 그대로 둔다. 그런데 같은 숫자는
 * **장부에 오르지 않은 봇 매도**로도 나온다(봇 10주 · 수동 5주인데 브로커 11주: 봇 매도 4주가 빠졌을 수 있다) — 그대로 두면
 * 봇의 다음 청산이 운영자의 주식을 판다. 어느 쪽인지 장부만으로는 알 수 없으므로 알린다. 봇 포지션이 닫히면 사라진다.
 */
export function manualShortfallMessages(
    holdings: readonly BrokerHoldingLike[],
    openPositions: readonly OpenPositionLike[],
    manualNet: ReadonlyMap<string, number>,
): string[] {
    const botQty = new Map(openPositions.map((p) => [p.symbol, Number(p.quantity)]));
    return holdings.flatMap((h) => {
        const bot = botQty.get(h.symbol) ?? 0;
        const manual = manualNet.get(h.symbol) ?? 0;
        if (bot <= 0 || manual <= 0 || h.quantity + 1e-9 >= bot + manual) return [];
        return [
            `${h.symbol}: 브로커 ${h.quantity}주 < 봇 ${bot}주 + 앱에서 산 ${manual}주. 수동 주식을 앱 밖에서 팔았거나 봇 매도가 장부에 오르지 않았습니다`,
        ];
    });
}

/**
 * DB 열린 포지션과 브로커 보유의 차이. 순수 함수.
 *
 * - 열린 포지션은 **모두** 본다(봇 장부에 있으면 봇 소관).
 * - 브로커에만 있는 보유는 `managedSymbols`(봇이 살 수 있었던 심볼)만 — 운영자가 같은 계좌에
 *   손으로 산 종목은 장부 불일치가 아니다.
 * - `positions.quantity`가 정수라 브로커 소수 주는 내린다. 내린 값이 0이면 "없음"과 같다.
 */
export function diffHoldings(
    openPositions: readonly OpenPositionLike[],
    holdings: readonly BrokerHoldingLike[],
    managedSymbols: ReadonlySet<string>,
): HoldingsSyncItem[] {
    const usHoldings = holdings.filter(isUsHolding);
    const brokerBySymbol = new Map(usHoldings.map((h) => [h.symbol, h]));
    const items: HoldingsSyncItem[] = [];

    for (const pos of openPositions) {
        const dbQty = Number(pos.quantity);
        const dbAvg = Number(pos.avgPrice);
        const broker = brokerBySymbol.get(pos.symbol);
        const rawQty = broker ? broker.quantity : 0;
        const brokerQty = Math.floor(rawQty + 1e-9);
        if (!broker || brokerQty <= 0) {
            items.push({
                action: 'close',
                symbol: pos.symbol,
                positionId: pos.id,
                db: { quantity: dbQty, avgPrice: dbAvg },
                brokerQuantity: rawQty,
            });
            continue;
        }
        const quantityMismatch = Math.abs(dbQty - rawQty) > HOLDINGS_QTY_EPSILON;
        // 평단을 못 읽었으면(0) DB 값을 유지한다 — 0으로 덮으면 손익·노출이 깨진다.
        const targetAvg = broker.avgPrice > 0 ? broker.avgPrice : dbAvg;
        const priceMismatch = Math.abs(dbAvg - targetAvg) > HOLDINGS_PRICE_EPSILON;
        if (!quantityMismatch && !priceMismatch) continue;
        // 소수 주만 다른 경우(DB 3 vs 브로커 3.4)는 내린 값이 DB와 같아 정수 장부로 고칠 것이
        // 없다 — 항목은 남겨 경보(`quantityMismatch`)에 쓰고, 적용에서는 `actionableItems`가 뺀다.
        items.push({
            action: 'update',
            symbol: pos.symbol,
            positionId: pos.id,
            db: { quantity: dbQty, avgPrice: dbAvg },
            broker: { quantity: brokerQty, avgPrice: priceMismatch ? targetAvg : dbAvg },
            brokerQuantity: rawQty,
            quantityMismatch,
        });
    }

    const dbSymbols = new Set(openPositions.map((p) => p.symbol));
    for (const h of usHoldings) {
        if (dbSymbols.has(h.symbol) || !managedSymbols.has(h.symbol)) continue;
        const qty = Math.floor(h.quantity + 1e-9);
        if (qty <= 0 || !(h.avgPrice > 0)) continue;
        items.push({
            action: 'open',
            symbol: h.symbol,
            broker: { quantity: qty, avgPrice: h.avgPrice },
        });
    }

    return items.sort((a, b) => a.symbol.localeCompare(b.symbol));
}

/** 장부를 실제로 바꾸는 항목만 — 소수 주 차이뿐인 `update`는 적용할 것이 없다. */
export function actionableItems(items: readonly HoldingsSyncItem[]): HoldingsSyncItem[] {
    return items.filter(
        (it) =>
            it.action !== 'update' ||
            it.db.quantity !== it.broker.quantity ||
            it.db.avgPrice !== it.broker.avgPrice,
    );
}

/** reconcile 경보 문구 — 수량 불일치만(평단 차이는 경보하지 않는다). */
export function quantityMismatchMessages(items: readonly HoldingsSyncItem[]): string[] {
    const out: string[] = [];
    for (const it of items) {
        if (it.action === 'update' && it.quantityMismatch) {
            out.push(
                `${it.symbol}: DB ${it.db.quantity}주 vs 브로커 ${it.brokerQuantity}주 (불일치)`,
            );
        } else if (it.action === 'close') {
            out.push(
                `${it.symbol}: DB ${it.db.quantity}주 vs 브로커 ${it.brokerQuantity}주 (불일치)`,
            );
        } else if (it.action === 'open') {
            out.push(`${it.symbol}: 브로커 ${it.broker.quantity}주 보유 but DB 포지션 없음`);
        }
    }
    return out;
}

/** 미리보기와 적용 사이에 상태가 바뀌지 않았는지 확인하는 해시. 순서 무관. */
export function hashSyncItems(items: readonly HoldingsSyncItem[]): string {
    const canonical = actionableItems(items)
        .map((it) => JSON.stringify(it))
        .sort()
        .join('\n');
    return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export class HoldingsSyncConflictError extends Error {
    constructor(symbol: string) {
        super(`${symbol} 포지션이 동기화 도중 바뀌었습니다`);
        this.name = 'HoldingsSyncConflictError';
    }
}

/**
 * 항목을 한 트랜잭션으로 적용한다. 갱신·닫기는 `status = 'open'`이고 **DB 값이 미리보기와
 * 같을 때만** 맞는다 — 그 사이 execute가 같은 포지션을 바꿨으면 0행 → 전체 롤백.
 */
export async function applyHoldingsSync(
    db: Db,
    items: readonly HoldingsSyncItem[],
): Promise<{ applied: number }> {
    const todo = actionableItems(items);
    await db.transaction(async (tx) => {
        for (const it of todo) {
            if (it.action === 'update') {
                const rows = await tx
                    .update(positions)
                    .set({
                        quantity: it.broker.quantity,
                        avgPrice: String(it.broker.avgPrice),
                    })
                    .where(
                        and(
                            eq(positions.id, it.positionId),
                            eq(positions.status, 'open'),
                            eq(positions.quantity, it.db.quantity),
                        ),
                    )
                    .returning({ id: positions.id });
                if (rows.length === 0) throw new HoldingsSyncConflictError(it.symbol);
            } else if (it.action === 'close') {
                const rows = await tx
                    .update(positions)
                    .set({ status: 'closed', closedAt: new Date(), closePrice: null })
                    .where(
                        and(
                            eq(positions.id, it.positionId),
                            eq(positions.status, 'open'),
                            eq(positions.quantity, it.db.quantity),
                        ),
                    )
                    .returning({ id: positions.id });
                if (rows.length === 0) throw new HoldingsSyncConflictError(it.symbol);
            } else {
                // 같은 심볼의 열린 포지션이 그 사이 생겼으면 `idx_positions_symbol_open`이 막는다.
                try {
                    await openPosition(tx, {
                        symbol: it.symbol,
                        side: 'long',
                        quantity: it.broker.quantity,
                        avgPrice: it.broker.avgPrice,
                        stopPrice: null,
                    });
                } catch (err) {
                    if ((err as { code?: string } | null)?.code === '23505') {
                        throw new HoldingsSyncConflictError(it.symbol);
                    }
                    throw err;
                }
            }
        }
    });
    return { applied: todo.length };
}

/** 한 종목의 그때 보유. `ledger`는 앱이 사고판 것의 합이다(봇 포지션 + 수동 주문의 `flow`). 앱 밖에서 산 것이 있으면 보유가 더 많다. */
export interface HeldThen {
    quantity: number;
    avgPrice: number;
    ledger: number;
    /** 앞의 대조에서 넘겨받은 것이면 그때의 시각(ISO). 없으면 이 대조의 시각이다. */
    at?: string;
}
/** reconcile이 런마다 `cron_runs.summary.held`에 남기는 그 계좌의 보유. */
export type HeldSnapshot = Record<string, HeldThen>;

/** `at` 앞의 마지막 대조가 남긴 이 계좌의 보유. 보유를 읽지 못한 대조는 남기지 않는다. */
export async function heldBefore(
    db: Db,
    at: Date,
): Promise<{ at: Date; held: HeldSnapshot } | undefined> {
    const rows = await db
        .select({
            started: cronRuns.startedAt,
            finished: cronRuns.finishedAt,
            summary: cronRuns.summary,
        })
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
    const [run] = rows;
    if (!run) return undefined;
    // 그 런이 반영한 분할까지 이미 들어 있는 기록이다.
    const { held } = run.summary as { held: HeldSnapshot };
    return { at: run.finished ?? run.started, held };
}
