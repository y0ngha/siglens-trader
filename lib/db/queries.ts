import { eq, ne, desc, asc, and, or, gte, lte, sql, inArray, isNull } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Db, DbOrTx } from './index.js';
import type { NewsCardAnalysis } from '@y0ngha/siglens-core';
import { MODEL_SPECS } from '@y0ngha/siglens-core';
import {
    watchlist,
    analysisModelConfig,
    analysisResults,
    positions,
    trades,
    tradeAudit,
    pendingOrders,
    config,
    notificationConfig,
    orderTracking,
    cronRuns,
    cronDecisions,
    newsCards,
    notificationQueue,
} from './schema.js';
import { activeBroker } from '../broker-context.js';
import { brokerScope } from './broker-scope.js';

// ---------------------------------------------------------------------------
// Watchlist
// ---------------------------------------------------------------------------

export async function getEnabledWatchlist(db: Db) {
    return db.select().from(watchlist).where(eq(watchlist.enabled, true));
}

export async function getAllWatchlist(db: Db) {
    return db.select().from(watchlist);
}

export async function addToWatchlist(db: Db, symbol: string, companyName: string) {
    return db.insert(watchlist).values({ symbol, companyName }).returning();
}

export async function removeFromWatchlist(db: Db, id: number) {
    return db.delete(watchlist).where(eq(watchlist.id, id));
}

export async function toggleWatchlistItem(db: Db, id: number, enabled: boolean) {
    return db.update(watchlist).set({ enabled }).where(eq(watchlist.id, id));
}

// ---------------------------------------------------------------------------
// Analysis config
// ---------------------------------------------------------------------------

// Default model when no analysis_model_config row exists. Keep in sync with src/pages/Settings.tsx MODELS[0].
const DEFAULT_ANALYSIS_MODEL = 'deepseek-v4.1-flash';

/**
 * 저장된 모델 ID를 현재 레지스트리 기준으로 정규화한다.
 *
 * `analysis_model_config.modelId`는 `text` 컬럼이라 예전에 고른 모델이 그대로
 * 남는다. core가 모델을 삭제하거나 개명하면(0.60.0에서 9개 삭제 + DeepSeek
 * V4→V4.1 개명) 그 행은 레지스트리에 없는 ID를 가리키게 되고,
 * `MODEL_SPECS[model]`이 `undefined`가 되어 분석 호출이 통째로 실패한다.
 * `runTradeGate`처럼 try/catch로 감싼 경로에서는 그 실패가 조용히 삼켜져
 * "게이트가 매번 error"인 상태로만 드러난다.
 *
 * 그래서 읽는 지점에서 한 번 거른다 — DB 마이그레이션보다 안전하다. 마이그레이션은
 * 한 번 돌고 끝이지만, 이 가드는 다음 레지스트리 변경에도 계속 동작한다.
 *
 * 알 수 없는 ID는 기본 모델로 접는다. 사용자가 고른 값을 말없이 바꾸는 셈이지만,
 * 대안은 그 분석 타입이 영구히 실패하는 것이다.
 */
function normalizeModelId(stored: string): string {
    return stored in MODEL_SPECS ? stored : DEFAULT_ANALYSIS_MODEL;
}

export async function getAnalysisConfig(db: Db, type: string) {
    const rows = await db
        .select()
        .from(analysisModelConfig)
        .where(eq(analysisModelConfig.analysisType, type))
        .limit(1);
    // No row = never configured → default to enabled with the default model (matches the
    // schema's `enabled.default(true)` and the dashboard's empty-state). This is fail-open by
    // design; live trading remains separately gated by trading_enabled (kill switch) + trading_mode
    // (defaults to dry_run), so a missing analysis row never causes unintended real orders.
    const row = rows[0];
    if (row) {
        return { ...row, modelId: normalizeModelId(row.modelId) };
    }
    return {
        id: 0,
        analysisType: type,
        enabled: true,
        modelId: DEFAULT_ANALYSIS_MODEL,
        useByok: false,
        updatedAt: new Date(),
    };
}

export async function getAllAnalysisConfigs(db: Db) {
    const rows = await db.select().from(analysisModelConfig);
    return rows.map((row) => ({
        ...row,
        modelId: normalizeModelId(row.modelId),
    }));
}

export async function updateAnalysisConfig(
    db: Db,
    type: string,
    updates: { modelId?: string; enabled?: boolean; useByok?: boolean },
) {
    const setValues = Object.fromEntries(
        Object.entries(updates).filter(([, v]) => v !== undefined),
    ) as Partial<typeof analysisModelConfig.$inferInsert>;
    return db
        .insert(analysisModelConfig)
        .values({
            analysisType: type,
            enabled: updates.enabled ?? true,
            modelId: updates.modelId ?? DEFAULT_ANALYSIS_MODEL,
            useByok: updates.useByok ?? false,
            updatedAt: new Date(),
        })
        .onConflictDoUpdate({
            target: analysisModelConfig.analysisType,
            set: { ...setValues, updatedAt: new Date() },
        });
}

// ---------------------------------------------------------------------------
// Config (key-value)
// ---------------------------------------------------------------------------

export async function getConfigValue<T>(db: Db, key: string): Promise<T | null> {
    const rows = await db.select().from(config).where(eq(config.key, key)).limit(1);
    if (!rows[0]) return null;
    return rows[0].value as T;
}

/** 설정 한 줄의 값과 저장한 때. 행이 없으면 null. */
export async function getConfigRow(
    db: Db,
    key: string,
): Promise<{ value: unknown; updatedAt: Date } | null> {
    const rows = await db
        .select({ value: config.value, updatedAt: config.updatedAt })
        .from(config)
        .where(eq(config.key, key))
        .limit(1);
    return rows[0] ?? null;
}

/** 설정을 저장한 적 없는 상태로 되돌린다. */
export async function deleteConfigValue(db: Db, key: string) {
    return db.delete(config).where(eq(config.key, key));
}

export async function setConfigValue(db: Db, key: string, value: unknown) {
    return db
        .insert(config)
        .values({ key, value, updatedAt: new Date() })
        .onConflictDoUpdate({
            target: config.key,
            set: { value, updatedAt: new Date() },
        });
}

export async function getAllConfig(db: Db) {
    return db.select().from(config);
}

// ---------------------------------------------------------------------------
// Analysis results
// ---------------------------------------------------------------------------

export async function saveAnalysisResult(
    db: Db,
    params: {
        symbol: string;
        analysisType: string;
        result: unknown;
        modelId: string;
        /**
         * 이 결과가 생성될 때 적용 중이던 `analysis_timeframe` 값.
         *
         * `appVersion`과 달리 함수 내부에서 유도하지 않고 호출부가 명시적으로 넘긴다 —
         * 호출부(`api/cron/review.ts`)는 이미 어떤 타임프레임으로 분석을
         * 돌렸는지 알고 있고, 여기서 기본값을 두면 새 호출부 하나가 빠뜨려도 컴파일이
         * 통과해 그 행만 조용히 잘못된 타임프레임으로 라벨링된다.
         */
        timeframe: string;
        analyzedAt: Date;
        sourceAnalyzedAt?: Date;
        cronRunId?: string;
    },
) {
    return db
        .insert(analysisResults)
        .values({
            ...params,
            // 호출부에서 받지 않고 여기서 붙인다 — 분석 축이 다섯이고 저장 경로는 하나뿐이라,
            // 인자로 만들면 축 하나가 빠뜨려도 컴파일이 통과하고 그 축만 세대 미상이 된다.
            appVersion: process.env.APP_VERSION ?? null,
        })
        .returning();
}

export async function getLatestAnalysisResult(db: Db, symbol: string, type: string) {
    const rows = await db
        .select()
        .from(analysisResults)
        .where(and(eq(analysisResults.symbol, symbol), eq(analysisResults.analysisType, type)))
        .orderBy(desc(analysisResults.analyzedAt))
        .limit(1);
    return rows[0] ?? null;
}

/**
 * Prior-analysis history for one symbol + analysis type + timeframe, newest first.
 *
 * `timeframe` is an equality filter, not a hint — see the `timeframe` column doc in
 * `schema.ts`. `analyzedAt` is the *original* analysis time (not `createdAt`, the row's
 * insert time), which is what lets the caller anchor these rows against historical bars.
 *
 * `since` / `limit` are meant to come from siglens-core's `analysisHistoryQuery(timeframe)` —
 * a deliberately generous coarse pre-filter that core re-cuts twice afterwards. Narrowing
 * below what that returns silently starves the feature; this function does not second-guess
 * the caller's bounds.
 */
export async function getRecentAnalysisResults(
    db: Db,
    params: { symbol: string; type: string; timeframe: string; limit: number; since: Date },
) {
    return db
        .select()
        .from(analysisResults)
        .where(
            and(
                eq(analysisResults.symbol, params.symbol),
                eq(analysisResults.analysisType, params.type),
                eq(analysisResults.timeframe, params.timeframe),
                gte(analysisResults.analyzedAt, params.since),
            ),
        )
        .orderBy(desc(analysisResults.analyzedAt))
        .limit(params.limit);
}

export async function getLatestAnalysisResults(db: Db, symbol: string, limit = 50) {
    return db
        .select()
        .from(analysisResults)
        .where(eq(analysisResults.symbol, symbol))
        .orderBy(desc(analysisResults.analyzedAt))
        .limit(limit);
}

export async function getAllLatestAnalysisResults(db: Db) {
    // PostgreSQL DISTINCT ON으로 (symbol, analysis_type)별 최신 1행만 DB에서 직접 추출.
    // 전체 스캔/메모리 dedup을 피해 누적 시 OOM·네트워크 폭증 방지.
    // idx_analysis_symbol_type_date 인덱스가 ORDER BY와 일치하여 효율적.
    return db
        .selectDistinctOn([analysisResults.symbol, analysisResults.analysisType])
        .from(analysisResults)
        .orderBy(
            analysisResults.symbol,
            analysisResults.analysisType,
            desc(analysisResults.analyzedAt),
        );
}

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

export async function getOpenPositions(db: Db) {
    return db
        .select()
        .from(positions)
        .where(and(eq(positions.status, 'open'), brokerScope(positions.broker)));
}

export async function getOpenPositionBySymbol(db: Db, symbol: string) {
    const rows = await db
        .select()
        .from(positions)
        .where(
            and(
                eq(positions.symbol, symbol),
                eq(positions.status, 'open'),
                brokerScope(positions.broker),
            ),
        )
        .limit(1);
    return rows[0] ?? null;
}

export async function openPosition(
    db: DbOrTx,
    params: {
        symbol: string;
        side: string;
        quantity: number;
        avgPrice: number;
        /** 재난 손절가. 생략·null이면 NULL — execute가 다음 틱에 채운다(`setPositionStopPrice`). */
        stopPrice?: number | null;
        /** 뒤늦게 장부에 올리는 매수면 주문을 낸 시각. 생략하면 지금이다. */
        openedAt?: Date;
    },
) {
    return db
        .insert(positions)
        .values({
            symbol: params.symbol,
            side: params.side,
            quantity: params.quantity,
            avgPrice: String(params.avgPrice),
            stopPrice: params.stopPrice == null ? null : String(params.stopPrice),
            openedAt: params.openedAt ?? new Date(),
            status: 'open',
            broker: activeBroker(),
        })
        .returning();
}

/**
 * 비어 있는 재난 손절가만 채운다 — 이미 있는 값은 덮지 않는다(진입 시점에 정한 손절선이 나중의
 * 변동성으로 움직이면 안 된다). semi_auto 승인·reconcile 복구처럼 ATR 맥락 없이 열린 포지션을
 * execute가 채우는 경로다. 채웠으면 true.
 */
export async function setPositionStopPrice(db: DbOrTx, id: number, stopPrice: number) {
    const rows = await db
        .update(positions)
        .set({ stopPrice: String(stopPrice) })
        .where(and(eq(positions.id, id), eq(positions.status, 'open'), isNull(positions.stopPrice)))
        .returning({ id: positions.id });
    return rows.length > 0;
}

export async function closePosition(db: DbOrTx, id: number, closePrice: number) {
    const result = await db
        .update(positions)
        .set({
            status: 'closed',
            closedAt: new Date(),
            closePrice: String(closePrice),
        })
        .where(and(eq(positions.id, id), eq(positions.status, 'open')))
        .returning({ id: positions.id });
    return result.length > 0;
}

/**
 * Reduce an open position's quantity after a partial sell.
 * Only updates if the position is open and has **strictly more** shares than `soldQuantity`.
 * Returns true if the update matched a row, false otherwise.
 *
 * 동수량(`quantity === soldQuantity`)을 일부러 매칭하지 않는다. 종전 `>=`는 수량 0짜리
 * `open` 행을 남겼고, 그 행은 `planExit`이 항상 0을 돌려줘 `exit_deferred`가 영구
 * 반복되는 데다 `idx_positions_symbol_open` 때문에 그 심볼의 새 포지션도 열 수 없었다.
 * 호출부는 전부 동수량을 `closePosition`으로 보내며, 경합으로 그 사이 동수량이 된
 * 경우는 0행 → `POSITION_ALREADY_CLOSED` 롤백·재시도 경로가 받는다.
 */
export async function reducePositionQuantity(
    db: DbOrTx,
    id: number,
    soldQuantity: number,
): Promise<boolean> {
    const result = await db.execute(sql`
        UPDATE positions
        SET quantity = quantity - ${soldQuantity}::integer
        WHERE id = ${id}::integer AND status = 'open' AND quantity > ${soldQuantity}::integer
        RETURNING id
    `);
    return ((result as { rowCount?: number } | null)?.rowCount ?? 0) > 0;
}

/**
 * Average into an existing open position by adding quantity at a new price.
 * Uses a single atomic SQL UPDATE with full NUMERIC precision to avoid
 * read-then-write race conditions.
 *
 * 파라미터마다 타입을 명시한다. 드라이버는 값을 타입 없는(unknown) 문자열로 보내므로
 * `$2 * $3`처럼 파라미터끼리 맞붙으면 Postgres가 연산자를 고르지 못해
 * `42725 operator is not unique: unknown * unknown`으로 실패한다. 컬럼과 맞붙은
 * 파라미터는 컬럼 타입으로 추론되지만, 같은 이유로 모두 캐스트해 둔다.
 * `avg_price`는 numeric 컬럼이라 결과를 그대로 넣는다(`::text`는 numeric에 대입되지 않는다).
 */
export async function averageIntoPosition(
    db: DbOrTx,
    positionId: number,
    additionalQuantity: number,
    additionalPrice: number,
): Promise<boolean> {
    const result = await db.execute(sql`
        UPDATE positions
        SET quantity = quantity + ${additionalQuantity}::integer,
            avg_price = (quantity * avg_price + ${additionalQuantity}::numeric * ${additionalPrice}::numeric)
                / (quantity + ${additionalQuantity}::integer)
        WHERE id = ${positionId}::integer AND status = 'open'
        RETURNING id
    `);
    // 0행 매칭 = 조회와 UPDATE 사이에 포지션이 닫혔다(수동 청산·reconcile 복구·동시 실행).
    // 매도 경로는 예전부터 이걸 검사해 롤백하는데 매수만 빠져 있었다. 검사하지 않으면
    // trade 행과 order_tracking은 기록되고 포지션만 없는 상태가 되어, 그 주식은
    // `getOpenPositions`에 안 잡혀 **손절선도 익절선도 영원히 작동하지 않는다.**
    return ((result as { rowCount?: number } | null)?.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Trades
// ---------------------------------------------------------------------------

export async function insertTrade(
    db: DbOrTx,
    params: {
        symbol: string;
        side: string;
        orderType: string;
        quantity: number;
        price: number;
        executedAt: Date;
        reason?: string;
        mode: string;
        cronRunId?: string;
        clientOrderId?: string;
        realizedPnl?: number;
    },
) {
    return db
        .insert(trades)
        .values({
            symbol: params.symbol,
            side: params.side,
            orderType: params.orderType,
            quantity: params.quantity,
            price: String(params.price),
            executedAt: params.executedAt,
            reason: params.reason,
            mode: params.mode,
            cronRunId: params.cronRunId,
            clientOrderId: params.clientOrderId,
            realizedPnl: params.realizedPnl != null ? String(params.realizedPnl) : undefined,
            broker: activeBroker(),
        })
        .returning();
}

/**
 * 사이징 게이트 호출 1건의 원문을 남긴다 — 나간 프롬프트, 받은 응답, 파싱 결과.
 *
 * 주문이 나가지 않은 호출(fraction 0, 게이트 오류, 브로커 거절)도 기록한다. 그쪽이
 * "왜 안 샀나"를 되짚을 때 유일한 단서이고, 트레이드 행이 없다는 이유로 버릴 근거가 없다.
 * 상관 키는 `cronRunId` + `symbol` + `kind` — `trades.cron_run_id`와 같은 값이다.
 *
 * **호출부는 실패를 삼켜야 한다.** 감사 기록이 실패해서 매매가 막히면 본말전도다.
 */
export async function insertTradeAudit(
    db: DbOrTx,
    params: {
        symbol: string;
        /** `entry_review` = 기록 전용 AI 리뷰(`api/cron/review.ts`). 주문에 영향이 없다. */
        kind: 'entry' | 'exit' | 'entry_review';
        modelId: string;
        systemPrompt: string;
        userPrompt: string;
        rawResponse: string | null;
        status: 'ok' | 'error';
        gateError?: string;
        fraction?: number;
        confidence?: number;
        cronRunId?: string;
        correlationId?: string;
    },
) {
    return db.insert(tradeAudit).values({
        symbol: params.symbol,
        kind: params.kind,
        modelId: params.modelId,
        systemPrompt: params.systemPrompt,
        userPrompt: params.userPrompt,
        rawResponse: params.rawResponse,
        status: params.status,
        gateError: params.gateError,
        fraction: params.fraction != null ? String(params.fraction) : undefined,
        confidence: params.confidence,
        cronRunId: params.cronRunId,
        correlationId: params.correlationId,
    });
}

/**
 * `dry_run` 모의 계좌의 **순현금흐름** (매도 대금 − 매수 대금).
 *
 * 잔고를 컬럼에 저장하지 않고 체결 원장에서 매번 도출한다. 저장 잔고는 (1) 갱신 누락이나
 * 롤백으로 원장과 어긋날 수 있고, (2) 동시 갱신에 경합이 있으며, (3) 한 번 틀어지면 스스로
 * 복구되지 않는다. 도출값은 셋 다 구조적으로 없다 — `trades`가 이미 유일한 진실이다.
 *
 * **노출을 따로 빼면 안 된다.** 매수는 이 합계에서 이미 차감됐고, 노출은 그 현금이 형태를
 * 바꾼 것이다. 둘 다 빼면 같은 돈을 두 번 세는 셈이다.
 * (예치금 $5,000 → $1,000어치 매수 → 현금 $4,000 + 노출 $1,000 = 총액 $5,000.)
 *
 * 손익이 반영된다는 점이 종전 `예치금 − 노출` 공식과의 실질적 차이다. 그 공식은 현금이
 * 예치금을 넘을 수 없어 이익이 난 계좌를 표현하지 못했다.
 *
 * `mode='dry_run'` 행만 센다 — `skipped`(예산 0 감사 행)·`auto`·`semi_auto`는 모의 계좌와
 * 무관하다.
 */
export async function getDryRunCashFlowUsd(db: Db): Promise<number> {
    const rows = await db
        .select({
            flow: sql<string>`coalesce(sum(
                case when ${trades.side} = 'sell'
                     then ${trades.price}::numeric * ${trades.quantity}
                     else -${trades.price}::numeric * ${trades.quantity}
                end
            ), 0)`,
        })
        .from(trades)
        .where(and(eq(trades.mode, 'dry_run'), brokerScope(trades.broker)));
    const flow = Number(rows[0]?.flow ?? 0);
    return Number.isFinite(flow) ? flow : 0;
}

export async function getRecentTrades(db: Db, limit = 50) {
    return db.select().from(trades).orderBy(desc(trades.executedAt)).limit(limit);
}

/**
 * 심볼별 마지막 **실제 체결** 시각 (`since` 이후). 재진입 쿨다운 전용.
 *
 * 종전에는 `getRecentTrades(db, 200)`를 받아 `mode='skipped'` 행을 코드에서 걸렀다.
 * 그런데 그 감사 행들은 200 슬롯을 그대로 차지한다 — 예산 0인 매수 신호는 종목마다
 * 매 틱 `quantity:0, mode:'skipped'` 행을 남기므로, 종목이 여럿이면 한 시간도 안 돼
 * 진짜 체결이 조회 창 밖으로 밀리고 쿨다운이 **조용히 꺼진다.** 집계를 DB로 내려
 * 슬롯 경쟁 자체를 없앤다.
 */
export async function getLastFillTimeBySymbol(db: Db, since: Date): Promise<Map<string, number>> {
    const rows = await db
        .select({
            symbol: trades.symbol,
            lastAt: sql<string>`max(${trades.executedAt})`,
        })
        .from(trades)
        .where(
            sql`${trades.mode} != 'skipped' AND ${trades.quantity} > 0 AND ${trades.executedAt} >= ${since}`,
        )
        .groupBy(trades.symbol);

    const map = new Map<string, number>();
    for (const row of rows) {
        const at = new Date(row.lastAt).getTime();
        if (Number.isFinite(at)) map.set(row.symbol, at);
    }
    return map;
}

export async function dismissTrade(db: Db, id: number) {
    return db.update(trades).set({ dismissedAt: new Date() }).where(eq(trades.id, id));
}

export async function getTodayTradeCount(db: Db) {
    const rows = await db
        .select({ count: sql<number>`count(*)` })
        .from(trades)
        .where(
            and(
                sql`${trades.executedAt} AT TIME ZONE 'America/New_York' >= date_trunc('day', now() AT TIME ZONE 'America/New_York')
                AND ${trades.mode} != 'skipped'`,
                brokerScope(trades.broker),
            ),
        );
    return Number(rows[0]?.count ?? 0);
}

/**
 * Counts order_tracking rows created today (NY timezone) whose status is
 * 'submitted', 'pending', or 'partial'. These are orders that have been
 * submitted to the broker but not yet settled — they represent "in-flight"
 * orders that will eventually become trades but haven't been counted yet.
 * Used alongside getTodayTradeCount to prevent exceeding the daily trade limit.
 */
export async function getTodayInflightOrderCount(db: Db): Promise<number> {
    const rows = await db
        .select({ count: sql<number>`count(*)` })
        .from(orderTracking)
        .where(
            and(
                sql`${orderTracking.submittedAt} AT TIME ZONE 'America/New_York' >= date_trunc('day', now() AT TIME ZONE 'America/New_York')
                AND ${orderTracking.status} IN ('submitted', 'pending', 'partial', 'error')`,
                brokerScope(orderTracking.broker),
            ),
        );
    return Number(rows[0]?.count ?? 0);
}

/**
 * Returns today's realized PnL by summing the `realized_pnl` recorded on each
 * of today's sell trades.
 *
 * Realized PnL is now recorded per-sell-trade at execution time as
 * `(sellPrice − cost basis) × soldQuantity`, where cost basis is the closing
 * position's avgPrice at the moment of the sell. This function simply sums those
 * per-trade values for today's non-dry/non-skipped sells.
 *
 * This replaces the prior two-query approach (closed-position PnL + a
 * trades⋈positions join for partial sells), which could:
 *   - double-count a sell that both closed a position AND matched the open-join, and
 *   - misattribute PnL when a symbol was sold then re-opened the same day (the
 *     join picked up the *new* position's avgPrice).
 * Recording PnL at the sell site eliminates both classes of error.
 *
 * Excludes 'skipped' and 'dry_run' trades. Rows with a null `realized_pnl`
 * (sells booked before this column existed, or anomaly sells with no known
 * position) are excluded.
 *
 * Deploy-day caveat: sell trades booked before the realized_pnl column was
 * populated carry null and are skipped — a negligible one-day edge.
 *
 * Uses the typed Drizzle select builder (not db.execute) to ensure a stable
 * typed-array return shape regardless of the underlying driver. db.execute()
 * return shape varies by driver (raw array vs {rows:[...]}), which caused
 * rows[0] to be undefined → PnL silently always 0 → daily-loss breaker never
 * trips.
 */
/**
 * 오늘(뉴욕 기준) 실현 손익.
 *
 * `tradingMode`를 받는 이유: dry_run에서는 dry_run 체결이 **유일한** 실현 손익이다.
 * 이걸 제외하면 `todayPnl`이 항상 0이라 일일 손실 차단기의 실현 절반이 죽고, 리허설이
 * 실전보다 관대해진다 — 미실현 차단기는 dry_run에서도 도는데(의도된 설계) 실현만 빠지는
 * 비대칭이었다. 라이브 모드에서는 시뮬레이션 체결이 실계좌 차단기를 오염시키면 안 되므로
 * 종전대로 제외한다.
 */
export async function getTodayRealizedPnl(db: Db, tradingMode?: string): Promise<number> {
    return sumRealizedPnl(
        db,
        tradingMode === 'dry_run'
            ? sql`${trades.mode} != 'skipped'`
            : sql`${trades.mode} NOT IN ('skipped', 'dry_run')`,
        sql`${trades.executedAt} AT TIME ZONE 'America/New_York' >= date_trunc('day', now() AT TIME ZONE 'America/New_York')`,
    );
}

/**
 * `since`부터의 봇 실현 손익. 계좌의 봇 예산이 손익을 반영하는 데 쓴다. 모의투자면 모의 체결만 센다: 실거래에서 잃은 돈이 모의 예산을
 * 줄이면 안 된다.
 */
export async function getRealizedPnlSince(
    db: Db,
    tradingMode: string,
    since: Date,
): Promise<number> {
    return sumRealizedPnl(
        db,
        tradingMode === 'dry_run'
            ? sql`${trades.mode} = 'dry_run'`
            : sql`${trades.mode} NOT IN ('skipped', 'dry_run')`,
        gte(trades.executedAt, since),
    );
}

async function sumRealizedPnl(db: Db, modeFilter: SQL, during: SQL): Promise<number> {
    const rows = await db
        .select({
            pnl: sql<number>`COALESCE(SUM(${trades.realizedPnl}::numeric), 0)`,
        })
        .from(trades)
        .where(
            and(
                eq(trades.side, 'sell'),
                modeFilter,
                sql`${trades.realizedPnl} IS NOT NULL`,
                // NaN이 한 행이라도 섞이면 SUM 전체가 NaN이 되고, `NaN < -limit`은 항상
                // false라 그날 내내 차단기가 침묵한다. 손상된 행은 합계에서 뺀다.
                // (Postgres numeric은 IEEE와 달리 `'NaN' = 'NaN'`이 참이므로 등호로 거른다.)
                sql`${trades.realizedPnl}::numeric != 'NaN'::numeric`,
                during,
                brokerScope(trades.broker),
            ),
        );
    return Number(rows[0]?.pnl ?? 0);
}

// ---------------------------------------------------------------------------
// Pending orders
// ---------------------------------------------------------------------------

export async function insertPendingOrder(
    db: Db,
    params: {
        symbol: string;
        side: string;
        quantity: number;
        priceLimit?: number;
        analysisSummary?: string;
        signalScore?: number;
        expiresAt: Date;
    },
) {
    return db
        .insert(pendingOrders)
        .values({
            symbol: params.symbol,
            side: params.side,
            quantity: params.quantity,
            priceLimit: params.priceLimit != null ? String(params.priceLimit) : undefined,
            analysisSummary: params.analysisSummary,
            signalScore: params.signalScore != null ? String(params.signalScore) : undefined,
            expiresAt: params.expiresAt,
            status: 'pending',
            broker: activeBroker(),
        })
        .returning();
}

export async function getPendingOrders(db: Db) {
    return db
        .select()
        .from(pendingOrders)
        .where(
            and(
                eq(pendingOrders.status, 'pending'),
                sql`${pendingOrders.expiresAt} > now()`,
                brokerScope(pendingOrders.broker),
            ),
        )
        .orderBy(desc(pendingOrders.createdAt));
}

export async function getPendingOrderById(db: Db, id: number) {
    const rows = await db.select().from(pendingOrders).where(eq(pendingOrders.id, id)).limit(1);
    return rows[0] ?? null;
}

export async function approvePendingOrder(db: Db, id: number) {
    const result = await db
        .update(pendingOrders)
        .set({ status: 'approved' })
        .where(and(eq(pendingOrders.id, id), eq(pendingOrders.status, 'pending')))
        .returning({ id: pendingOrders.id });
    return result.length > 0;
}

export async function revertPendingOrder(db: Db, id: number) {
    const result = await db
        .update(pendingOrders)
        .set({ status: 'pending' })
        .where(and(eq(pendingOrders.id, id), eq(pendingOrders.status, 'approved')))
        .returning({ id: pendingOrders.id });
    return result.length > 0;
}

export async function rejectPendingOrder(db: Db, id: number) {
    const result = await db
        .update(pendingOrders)
        .set({ status: 'rejected' })
        .where(and(eq(pendingOrders.id, id), eq(pendingOrders.status, 'pending')))
        .returning({ id: pendingOrders.id });
    return result.length > 0;
}

export async function expireOldPendingOrders(db: Db) {
    return db
        .update(pendingOrders)
        .set({ status: 'expired' })
        .where(and(eq(pendingOrders.status, 'pending'), sql`${pendingOrders.expiresAt} <= now()`));
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

export async function getNotificationConfig(db: Db) {
    return db.select().from(notificationConfig);
}

// Defaults used when a notification channel row does not yet exist (e.g. a fresh
// deploy where the seed never ran). Keep event keys in sync with the dashboard
// (src/pages/Settings.tsx NOTIFICATION_EVENTS).
const DEFAULT_NOTIFICATION_TARGET = 'dev.y0ngha@gmail.com';
// `cron_health`(크론 침묵·실패 감지)가 빠져 있으면 "시스템이 죽었다"는 유일한 경보가
// 기본 OFF다. 조용한 날과 전면 장애를 구분하려고 만든 기능이므로 기본에 넣는다.
const DEFAULT_NOTIFICATION_EVENTS = [
    'trade_executed',
    'order_pending',
    'stop_loss',
    'error',
    'cron_health',
];

export async function updateNotificationConfig(
    db: Db,
    channel: string,
    updates: { enabled?: boolean; target?: string; events?: string[] },
) {
    // Empty updates would make `DO UPDATE SET` empty (SQL error). Unreachable from
    // the dashboard (always ≥1 field), but guard against future regressions.
    if (Object.keys(updates).length === 0) return;
    // Upsert: a plain UPDATE silently no-ops when the row is missing, which made
    // the dashboard toggle appear broken. Insert a complete row on first write;
    // on conflict only the provided fields are written (partial update preserved).
    return db
        .insert(notificationConfig)
        .values({
            channel,
            enabled: updates.enabled ?? true,
            target: updates.target ?? DEFAULT_NOTIFICATION_TARGET,
            events: updates.events ?? DEFAULT_NOTIFICATION_EVENTS,
        })
        .onConflictDoUpdate({
            target: notificationConfig.channel,
            set: updates,
        });
}

// ---------------------------------------------------------------------------
// Order tracking
// ---------------------------------------------------------------------------

export async function createOrderTracking(
    db: Db,
    params: {
        idempotencyKey: string;
        symbol: string;
        side: string;
        quantity: number;
        tossOrderId?: string;
        clientOrderId?: string;
        status: string;
        cronRunId?: string;
    },
) {
    // upsert인 이유: `approve/[id].ts`는 `approve-{id}`라는 **고정** 멱등키를 쓴다. 1차 승인이
    // 브로커 오류로 실패해 대기 주문이 `pending`으로 되돌아가면, 재승인 시 순수 insert는
    // 유니크 위반으로 터지고 catch가 "Toss API 주문 실행 실패" 502를 반환한다 — Toss를
    // 호출조차 하지 않았는데. 그러면 그 주문은 TTL 만료까지 승인이 영구 불가다.
    // 같은 키의 재시도는 같은 주문의 새 시도이므로 행을 갱신하는 것이 맞다.
    return db
        .insert(orderTracking)
        .values({
            idempotencyKey: params.idempotencyKey,
            symbol: params.symbol,
            side: params.side,
            quantity: params.quantity,
            tossOrderId: params.tossOrderId,
            clientOrderId: params.clientOrderId,
            status: params.status,
            cronRunId: params.cronRunId,
            broker: activeBroker(),
        })
        .onConflictDoUpdate({
            target: orderTracking.idempotencyKey,
            set: {
                symbol: params.symbol,
                side: params.side,
                quantity: params.quantity,
                tossOrderId: params.tossOrderId,
                clientOrderId: params.clientOrderId,
                status: params.status,
                cronRunId: params.cronRunId,
                submittedAt: new Date(),
                resolvedAt: null,
            },
        })
        .returning();
}

export async function updateOrderTracking(
    db: DbOrTx,
    idempotencyKey: string,
    updates: {
        status?: string;
        tossOrderId?: string;
        filledPrice?: number;
        resolvedAt?: Date;
    },
) {
    return db
        .update(orderTracking)
        .set({
            ...updates,
            filledPrice: updates.filledPrice != null ? String(updates.filledPrice) : undefined,
        })
        .where(eq(orderTracking.idempotencyKey, idempotencyKey));
}

/**
 * 아직 결말이 확정되지 않은 주문 상태.
 *
 * `error`가 포함된 이유가 중요하다. Toss POST가 타임아웃되거나 `idempotency-key-conflict`를
 * 내면 execute는 `error`로 기록하고 끝나는데, **그 둘은 "브로커가 주문을 받지 않았다"는
 * 뜻이 아니다** — 특히 멱등키 충돌은 브로커가 이미 그 주문을 갖고 있다는 신호다. `error`를
 * 종료 상태로 빼 두면 (1) reconcile이 다시 묻지 않아 체결이 장부에서 사라지고
 * (2) 다음 틱이 in-flight 주문이 없다고 보고 **같은 심볼에 두 번째 주문**을 낸다.
 * 확정될 때까지는 in-flight로 취급하는 쪽이 양쪽 모두를 막는다.
 */
/** 이 브로커 주문 id 중 이미 어느 주문 행에든 붙어 있는 것 — reconcile이 같은 브로커 주문을 두 행에 붙이지 않게. */
export async function getTrackedTossOrderIds(db: Db, orderIds: string[]): Promise<Set<string>> {
    if (orderIds.length === 0) return new Set();
    const rows = await db
        .select({ tossOrderId: orderTracking.tossOrderId })
        .from(orderTracking)
        .where(
            and(inArray(orderTracking.tossOrderId, orderIds), brokerScope(orderTracking.broker)),
        );
    return new Set(rows.map((r) => r.tossOrderId).filter((x): x is string => x != null));
}

export const INFLIGHT_ORDER_STATUSES = ['submitted', 'pending', 'partial', 'error'] as const;

/**
 * 최근 `needs_review`로 종결된 주문의 심볼 목록.
 *
 * `needs_review`는 "브로커와 장부가 어긋났고 자동으로는 못 맞춘다"는 뜻이다 — 부분 체결
 * 타임아웃, 체결가 없는 복구 실패 등. 이 상태는 in-flight가 아니므로 다음 execute 틱은
 * 그 심볼을 **아무 주문도 없었던 것처럼** 본다: `existingSymbolExposure`가 0이고 체결 행이
 * 없어 `entry_cooldown`도 걸리지 않아, 이미 브로커에 주식이 있는 종목에 종목 예산 전액으로
 * 다시 매수한다. 사람이 정리할 때까지 신규 진입만 막는다(청산은 막지 않는다).
 */
export async function getNeedsReviewSymbols(db: Db, since: Date): Promise<string[]> {
    const rows = await db
        .selectDistinct({ symbol: orderTracking.symbol })
        .from(orderTracking)
        .where(
            and(
                sql`${orderTracking.status} = 'needs_review' AND ${orderTracking.submittedAt} >= ${since}`,
                brokerScope(orderTracking.broker),
            ),
        );
    return rows.map((r) => r.symbol);
}

/**
 * 아직 장부에 오르지 않은 봇 주문: 미체결이거나 결말을 모르는 주문과, `since` 뒤의 확인 필요(`needs_review`) 주문. 매도는 시간이
 * 넘어 취소한 것(`timeout`)도 센다: 취소하기 전에 일부가 팔렸을 수 있다. 매수의 `timeout`은 세지 않는다. 하나도 못 산 주문이
 * 며칠씩 운영자가 팔 수 있는 수량을 깎는다.
 */
const unbooked = (side: 'buy' | 'sell', since: Date) =>
    and(
        eq(orderTracking.side, side),
        or(
            inArray(orderTracking.status, [...INFLIGHT_ORDER_STATUSES]),
            and(
                inArray(
                    orderTracking.status,
                    side === 'sell' ? ['needs_review', 'timeout'] : ['needs_review'],
                ),
                gte(orderTracking.submittedAt, since),
            ),
        ),
        brokerScope(orderTracking.broker),
    );

/**
 * 아직 포지션이 되지 않았지만 **봇의 것일 수 있는** 매수 수량(종목별) — 결말이 안 난 매수 주문과 `since` 이후의
 * `needs_review` 매수 주문의 주문 수량 합.
 *
 * 수동 매도가 본다: 봇 매수가 체결됐는데 아직 장부에 안 올랐으면(`pending`), 또는 일부 체결로 `needs_review`에 가
 * 자동으로는 오르지 않으면, 그 주식은 포지션 수량에 없다 — 그것만 빼면 봇이 방금 산 주식이 "수동으로 팔 수 있는 주식"이 된다.
 * 체결 수량이 아니라 주문 수량을 쓴다(보수적으로 — 덜 파는 쪽).
 */
export async function getBotClaimedBuyQuantities(
    db: Db,
    since: Date,
): Promise<Map<string, number>> {
    const rows = await db
        .select({
            symbol: orderTracking.symbol,
            quantity: sql<string>`sum(${orderTracking.quantity})`,
        })
        .from(orderTracking)
        .where(unbooked('buy', since))
        .groupBy(orderTracking.symbol);
    return new Map(rows.map((r) => [r.symbol, Number(r.quantity)]));
}

/** 그 주문들의 증권사 주문 번호(모르면 null). 얼마나 체결됐는지는 증권사만 안다. */
export async function getBotClaimedBuyOrderIds(
    db: Db,
    symbol: string,
    since: Date,
): Promise<Array<string | null>> {
    const rows = await db
        .select({ id: orderTracking.tossOrderId })
        .from(orderTracking)
        .where(and(unbooked('buy', since), eq(orderTracking.symbol, symbol)));
    return rows.map((r) => r.id);
}

/** 이 종목의 봇 매도 가운데 아직 장부에 오르지 않은 것이 있는가. */
export async function hasUnbookedBotSell(db: Db, symbol: string, since: Date): Promise<boolean> {
    const rows = await db
        .select({ id: orderTracking.id })
        .from(orderTracking)
        .where(and(unbooked('sell', since), eq(orderTracking.symbol, symbol)))
        .limit(1);
    return rows.length > 0;
}

/**
 * 장부에 오르지 않은 봇 주문의 수량(종목별, 매수와 매도 모두): 결말이 안 난 주문과, `since` 뒤에 확인하지 못한 채 끝낸 주문
 * (`needs_review`, `timeout`). 봇이 사는 경로(execute · 승인)는 모두 주문 기록을 남기므로, 봇 포지션보다 많이 있는 주식이 봇의
 * 것일 수 있는 것은 이만큼뿐이다. 나머지는 운영자가 직접 산 것이다.
 */
export async function getUnbookedBotQuantities(db: Db, since: Date): Promise<Map<string, number>> {
    const rows = await db
        .select({
            symbol: orderTracking.symbol,
            quantity: sql<string>`sum(${orderTracking.quantity})`,
        })
        .from(orderTracking)
        .where(
            and(
                or(
                    inArray(orderTracking.status, [...INFLIGHT_ORDER_STATUSES]),
                    and(
                        inArray(orderTracking.status, ['needs_review', 'timeout']),
                        gte(orderTracking.submittedAt, since),
                    ),
                ),
                brokerScope(orderTracking.broker),
            ),
        )
        .groupBy(orderTracking.symbol);
    return new Map(rows.map((r) => [r.symbol, Number(r.quantity)]));
}

export async function getPendingSubmittedOrders(db: Db) {
    // 'pending'/'partial' are unfilled-in-flight states (not yet resolved) — treat as in-flight alongside 'submitted'.
    return db
        .select()
        .from(orderTracking)
        .where(
            and(
                inArray(orderTracking.status, [...INFLIGHT_ORDER_STATUSES]),
                brokerScope(orderTracking.broker),
            ),
        )
        .orderBy(orderTracking.submittedAt);
}

/**
 * 이 시각 이후 매도된(또는 매도 진행 중인) 심볼 집합 — 같은 날 재매수 가드(스펙 §3 "물타기 없음",
 * A1).
 *
 * `exitedSymbols`(execute 한 런 안에서 청산한 종목)만으로는 부족하다: 14:07 위험 단계에서
 * 재난 손절로 나간 종목, 또는 판단 단계 도중 죽어 `finishCronRun` 전에 끊긴 런이 이미 낸 매도
 * 주문은 **이번 런의 `exitedSymbols`에 없다.** 그 상태에서 15:47 판단 틱이 같은 심볼을 다시
 * 사면 청산 당일 재진입 금지가 깨진다(백테스트는 청산 다음 날부터만 재진입했다).
 *
 * 세 출처를 합친다 — 닫힌 포지션(증권사 앱에서 판 것을 장부에 맞추면 체결 행 없이 닫힌다),
 * `trades`의 실제 체결 매도(`side='sell'`), `order_tracking`의 아직 결말이
 * 확정되지 않았거나 확정된 매도 주문(`rejected`/`canceled`만 제외 — 그 둘은 브로커가 받지 않았다는
 * 뜻이다). 후자가 필요한 이유는 `submitted`/`error` 같은 in-flight 매도가 아직 `trades`에
 * 반영되지 않았을 수 있어서다.
 */
export async function getSymbolsSoldSince(db: Db, since: Date): Promise<Set<string>> {
    const [closedRows, tradeRows, orderRows] = await Promise.all([
        db
            .selectDistinct({ symbol: positions.symbol })
            .from(positions)
            .where(and(gte(positions.closedAt, since), brokerScope(positions.broker))),
        db
            .selectDistinct({ symbol: trades.symbol })
            .from(trades)
            .where(
                and(
                    eq(trades.side, 'sell'),
                    gte(trades.executedAt, since),
                    brokerScope(trades.broker),
                ),
            ),
        db
            .selectDistinct({ symbol: orderTracking.symbol })
            .from(orderTracking)
            .where(
                and(
                    eq(orderTracking.side, 'sell'),
                    gte(orderTracking.submittedAt, since),
                    sql`${orderTracking.status} NOT IN ('rejected', 'canceled')`,
                    brokerScope(orderTracking.broker),
                ),
            ),
    ]);
    return new Set([...closedRows, ...tradeRows, ...orderRows].map((r) => r.symbol));
}

// ---------------------------------------------------------------------------
// Cron audit log
// ---------------------------------------------------------------------------

export type CronType =
    | 'technical'
    | 'news'
    | 'options'
    | 'fundamental'
    | 'congress'
    | 'execute'
    | 'reconcile'
    | 'digest'
    | 'review'
    /** 크론이 아니라 대시보드의 "Toss 보유 동기화" — 장부 교정의 감사 행으로 같은 테이블을 쓴다. */
    | 'holdings_sync';

export type CronOutcome =
    | 'completed'
    | 'market_closed'
    | 'us_market_holiday'
    | 'trading_disabled'
    | 'empty_watchlist'
    | 'locked'
    | 'disabled'
    | 'market_status_unavailable'
    | 'daily_trade_limit'
    | 'daily_loss_limit'
    | 'outside_entry_window'
    | 'timeout'
    | 'queue_empty';

/**
 * A cron audit row left in `running` for longer than this is considered stale
 * (its function timed out / was killed mid-run before it could write a finish
 * row). The reliability finalizer rewrites such rows to error/timeout so the
 * audit log never shows a perpetually-running invocation.
 *
 * Must stay greater than the longest a cron tick can run — the analysis crons stop
 * starting new work at their run deadlines (execute 900s, review 1200s) and then finish in flight —
 * otherwise a live, still-running invocation could be swept mid-execution.
 */
/**
 * 45분인 이유: 이 값은 **가장 오래 걸릴 수 있는 크론 실행보다 커야 한다.** execute 한 번은
 * FMP가 429를 지속하면(호출당 최악 50초) 20분을 넘길 수 있다. 15분이던 시절에는 아직
 * 살아 있는 실행의 감사 행을 다음 크론이 `error/timeout`으로 덮어썼고, 그 실행이 끝나면
 * `finishCronRun`이 다시 `completed`로 덮어 `timeout` 값 자체가 신뢰할 수 없게 됐다.
 *
 * 30분은 분석 크론의 락 TTL(1800초)과 **같은 값**이라 그 버그가 되살아났다: 30분을 넘긴
 * 분석 실행은 락이 만료되는 바로 그 시점에 다른 크론(execute는 5분마다 이 함수를 부른다)이
 * 자기 행을 `error/timeout`으로 덮는다. 이 UPDATE에는 `cron_type` 필터가 없다. 두 값을
 * 벌려 둔다.
 */
export const CRON_STALE_AFTER_MS = 45 * 60_000;

/**
 * Atomically finalize any `running` cron audit rows whose `started_at` is older
 * than {@link CRON_STALE_AFTER_MS}. Such rows belong to invocations that timed
 * out (Vercel maxDuration) before writing their own finish row, so they would
 * otherwise stay `running` forever.
 *
 * Best-effort: callers wrap this in their `[cron-audit]` safe() helper so a
 * failure never aborts the current cron. Concurrent calls are safe — after the
 * first UPDATE commits, no rows match the `status = 'running'` predicate.
 */
export async function finalizeStaleCronRuns(db: Db, now = new Date()): Promise<void> {
    const cutoff = new Date(now.getTime() - CRON_STALE_AFTER_MS);
    await db.execute(sql`
        UPDATE cron_runs
        SET status = 'error',
            outcome = 'timeout',
            finished_at = ${now},
            duration_ms = FLOOR(EXTRACT(EPOCH FROM (${now} - started_at)) * 1000),
            error = 'Cron exceeded maximum execution time'
        WHERE status = 'running'
          AND started_at < ${cutoff}
    `);
}

export async function startCronRun(
    db: Db,
    params: { runId: string; cronType: CronType; startedAt: Date },
) {
    return db
        .insert(cronRuns)
        .values({
            runId: params.runId,
            cronType: params.cronType,
            status: 'running',
            startedAt: params.startedAt,
            broker: activeBroker(),
        })
        .onConflictDoNothing();
}

export type CronRunFinish =
    | {
          status: 'completed';
          outcome: CronOutcome;
          summary?: unknown;
          durationMs?: number;
          finishedAt: Date;
      }
    | {
          status: 'skipped';
          outcome: CronOutcome;
          /** A skipped run can still have something worth recording — e.g. the digest
              finding cron-health issues on an otherwise empty queue. */
          summary?: unknown;
          durationMs?: number;
          finishedAt: Date;
      }
    | {
          status: 'error';
          error: string;
          /** `timeout`(스톨 종료) 외에 `locked`(락 백엔드 장애)도 실패로 기록된다. */
          outcome?: CronOutcome;
          /**
           * 실패한 런에도 구조화된 내역을 남긴다.
           *
           * 종전에는 이 변형에만 `summary`가 없었는데, 그게 곧 "사후 조사가 필요한 유일한
           * 런에 조사할 재료가 없다"였다. `error` 문자열 한 줄은 집계치라 심볼별 원인을
           * 담지 못한다 — 실측(2026-08-19)에서 analysis cron 9회 연속 전면 실패가
           * "모든 심볼 실패 (4/4)"로만 남아 원인 규명이 불가능했다.
           */
          summary?: unknown;
          durationMs?: number;
          finishedAt: Date;
      };

export async function finishCronRun(db: Db, runId: string, p: CronRunFinish) {
    const set: Partial<typeof cronRuns.$inferInsert> = {
        status: p.status,
        durationMs: p.durationMs,
        finishedAt: p.finishedAt,
    };
    if (p.status === 'error') {
        set.error = p.error;
        // Error rows may carry a machine-readable outcome (e.g. 'timeout') so the
        // dashboard/alerts can distinguish a finalized stale run from a crash.
        if (p.outcome !== undefined) set.outcome = p.outcome;
    } else {
        set.outcome = p.outcome;
    }
    // summary는 상태와 무관하게 쓴다. 종전에는 `else` 안에 있어 실패한 런의 내역이
    // 조용히 버려졌다 — 호출부가 채워 보내도 저장되지 않는 쪽이라, 타입만 열고 여기를
    // 안 고치면 같은 증상이 그대로 남는다.
    if (p.summary !== undefined) {
        set.summary = p.summary as (typeof cronRuns.$inferInsert)['summary'];
    }
    return db.update(cronRuns).set(set).where(eq(cronRuns.runId, runId));
}

export interface CronDecisionInput {
    symbol?: string;
    action: string;
    executed?: boolean;
    score?: number;
    reason?: string;
    detail?: unknown;
}

export async function insertCronDecisions(
    db: Db,
    runId: string,
    cronType: CronType,
    decisions: CronDecisionInput[],
) {
    if (decisions.length === 0) return;
    return db.insert(cronDecisions).values(
        decisions.map((d) => ({
            runId,
            cronType,
            symbol: d.symbol,
            action: d.action,
            executed: d.executed ?? false,
            score: d.score != null && Number.isFinite(d.score) ? String(d.score) : null,
            reason: d.reason,
            detail: d.detail,
        })),
    );
}

/**
 * 이 시각 이후 **판단 단계를 끝낸** execute 런이 있는가 — 하루 1회 멱등의 기록이다
 * (docs/specs/2026-09-24-daily-mean-reversion-design.md §4.1). 런이 판단 도중 죽으면 이 요약이
 * 남지 않으므로 다음 틱이 재시도한다.
 */
export async function hasDecisionPhaseSince(db: Db, since: Date): Promise<boolean> {
    const rows = await db
        .select({ id: cronRuns.id })
        .from(cronRuns)
        .where(
            and(
                eq(cronRuns.cronType, 'execute'),
                gte(cronRuns.startedAt, since),
                sql`${cronRuns.summary}->>'decisionPhase' = 'done'`,
                brokerScope(cronRuns.broker),
            ),
        )
        .limit(1);
    return rows.length > 0;
}

/**
 * execute 런이 `cron_runs.summary.sizing`에 남긴 사이징(docs/specs/2026-10-05-equity-scaled-sizing-design.md §4).
 * `lib/strategy/sizing.ts`의 `Sizing`과 같은 모양이지만 lib/db는 lib/strategy에 의존하지 않으므로 구조로 둔다.
 * 총자산을 몰랐던 런은 `equity`·한도가 null이다.
 */
export interface SizingRecord {
    equity: number | null;
    slots: number;
    slotsSource: 'prices' | 'carried' | 'default';
    coverage: number | null;
    priceCount: number;
    slotBudget: number | null;
    maxPositionSize: number | null;
    maxTotalExposure: number | null;
    dailyLossLimit: number | null;
    /** 봇 예산이 걸린 런이면, 예산이 없을 때의 총자산과 칸 수. 강제 청산의 문턱은 여기서 나온다. */
    account?: { equity: number; slots: number };
}

const SIZING_SOURCES = new Set(['prices', 'carried', 'default']);
const numOrNull = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

const isSlots = (v: unknown): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 20;

/** 손상된 jsonb는 null — 호출자가 "기록 없음"으로 처리한다. */
function parseSizingRecord(raw: unknown): SizingRecord | null {
    if (!raw || typeof raw !== 'object') return null;
    const r = raw as Record<string, unknown>;
    const slots = r.slots;
    if (!isSlots(slots)) return null;
    if (typeof r.slotsSource !== 'string' || !SIZING_SOURCES.has(r.slotsSource)) return null;
    const account = (r.account ?? {}) as Record<string, unknown>;
    const accountEquity = numOrNull(account.equity);
    return {
        equity: numOrNull(r.equity),
        slots,
        slotsSource: r.slotsSource as SizingRecord['slotsSource'],
        coverage: numOrNull(r.coverage),
        priceCount: numOrNull(r.priceCount) ?? 0,
        slotBudget: numOrNull(r.slotBudget),
        maxPositionSize: numOrNull(r.maxPositionSize),
        maxTotalExposure: numOrNull(r.maxTotalExposure),
        dailyLossLimit: numOrNull(r.dailyLossLimit),
        ...(accountEquity !== null && isSlots(account.slots)
            ? { account: { equity: accountEquity, slots: account.slots } }
            : {}),
    };
}

/**
 * 가장 최근 execute 런의 사이징 기록. `pricedOnly`면 시세로 칸 수를 계산한 런(판단 틱)만 본다 —
 * 위험 틱이 이어 쓸 K와 semi_auto 승인이 다시 볼 손실 한도의 출처다. 이 경우 총자산을 몰랐던 기록은
 * 쓸 수 없으므로 null로 거른다(시세 계산 런은 정의상 총자산을 안다).
 */
export async function getLatestSizing(
    db: Db,
    opts: { pricedOnly?: boolean } = {},
): Promise<{ sizing: SizingRecord; at: Date } | null> {
    const conds: SQL[] = [
        eq(cronRuns.cronType, 'execute'),
        sql`${cronRuns.summary}->'sizing' is not null`,
    ];
    const scope = brokerScope(cronRuns.broker);
    if (scope) conds.push(scope);
    if (opts.pricedOnly) {
        conds.push(sql`${cronRuns.summary}->'sizing'->>'slotsSource' = 'prices'`);
    }
    const rows = await db
        .select({ summary: cronRuns.summary, startedAt: cronRuns.startedAt })
        .from(cronRuns)
        .where(and(...conds))
        .orderBy(desc(cronRuns.startedAt))
        .limit(1);
    const row = rows[0];
    if (!row) return null;
    const sizing = parseSizingRecord((row.summary as Record<string, unknown> | null)?.sizing);
    if (!sizing) return null;
    if (opts.pricedOnly && (sizing.equity === null || sizing.dailyLossLimit === null)) return null;
    return { sizing, at: row.startedAt };
}

/**
 * 오늘(`since` 이후) 첫 execute 런이 **실제 SPY 판독으로** 남긴 소프트 국면 캡의 `active`.
 * 판단 재시도 틱이 같은 날 SPY가 50일선 경계를 넘나든다고 캡을 켰다 껐다 하지 않게 하려는 것이다.
 * SPY를 못 읽어 "활성으로 가정"한 런(`assumed: true`)은 판독이 아니므로 건너뛴다. 없으면 null.
 */
export async function getFirstSoftRegimeActiveSince(db: Db, since: Date): Promise<boolean | null> {
    const rows = await db
        .select({ summary: cronRuns.summary })
        .from(cronRuns)
        .where(
            and(
                eq(cronRuns.cronType, 'execute'),
                gte(cronRuns.startedAt, since),
                sql`${cronRuns.summary}->'softRegime' is not null`,
                sql`coalesce(${cronRuns.summary}->'softRegime'->>'assumed', 'false') <> 'true'`,
                brokerScope(cronRuns.broker),
            ),
        )
        .orderBy(asc(cronRuns.startedAt))
        .limit(1);
    const soft = (rows[0]?.summary as Record<string, unknown> | null | undefined)?.softRegime;
    if (typeof soft !== 'object' || soft === null) return null;
    const active = (soft as Record<string, unknown>).active;
    return typeof active === 'boolean' ? active : null;
}

/**
 * AI 리뷰 대상 — 판단 단계가 남긴 **신호 결정 전부**. 체결된 것만이 아니라 예산·한도로 못 산
 * 신호도 포함한다: 못 산 신호도 전진 수익률로 평가할 수 있고, 리뷰가 가치를 내는지 재려면 표본이
 * 많아야 한다(스펙 §5).
 */
export const MR_SIGNAL_ACTIONS = ['mr_buy', 'mr_skip_budget', 'mr_skip_breaker'] as const;

/**
 * `action`만으로는 신호 전부를 못 잡는다(A10) — `executeEntry`가 최종 결정 행동을 주문 결과로
 * 덮어쓴다(`order_submitted`·`order_partial`·`needs_review`·`order_rejected`·
 * `skipped_insufficient_cash`·`skipped_no_buying_power`·`already_open` 등). `MR_SIGNAL_ACTIONS`만
 * 보면 그 행들이 리뷰 대상에서 빠진다. execute는 진입 신호로 평가된 모든 결정 행에
 * `detail.mr.signal = true`를 남기므로(최종 action과 무관하게), 그 마커도 함께 본다.
 */
/**
 * 이 심볼의 시세가 **직전 execute 런들에서 연속으로** 비어 있었던 횟수(최근 런부터 센다, 최대 `maxRuns`).
 * 한도 초과 중 가격 없는 포지션의 강제 청산은 이 연속이 쌓였을 때만 한다 — 한 틱의 429로 판
 * 사고(2026-10-16 ARM·LRCX·AMAT) 뒤에 넣었다. 그 런에서 이 심볼을 평가하지 않았으면 연속이 끊긴다.
 */
export async function getNoPriceStreak(
    db: Db,
    symbol: string,
    currentRunId: string,
    before: Date,
    maxRuns: number,
): Promise<number> {
    const runs = await db
        .select({ runId: cronRuns.runId })
        .from(cronRuns)
        .where(
            and(
                eq(cronRuns.cronType, 'execute'),
                ne(cronRuns.runId, currentRunId),
                lte(cronRuns.startedAt, before),
                gte(cronRuns.startedAt, new Date(before.getTime() - 2 * 3_600_000)),
                brokerScope(cronRuns.broker),
            ),
        )
        .orderBy(desc(cronRuns.startedAt))
        .limit(maxRuns);
    const prior = runs.map((r) => r.runId);
    if (prior.length === 0) return 0;
    const hits = new Set(
        (
            await db
                .select({ runId: cronDecisions.runId })
                .from(cronDecisions)
                .where(
                    and(
                        inArray(cronDecisions.runId, prior),
                        eq(cronDecisions.symbol, symbol),
                        eq(cronDecisions.action, 'skipped_no_price'),
                    ),
                )
        ).map((r) => r.runId),
    );
    let streak = 0;
    for (const id of prior) {
        if (!hits.has(id)) break;
        streak++;
    }
    return streak;
}

export async function getMrSignalDecisionsSince(db: Db, since: Date) {
    return db
        .select()
        .from(cronDecisions)
        .where(
            and(
                eq(cronDecisions.cronType, 'execute'),
                gte(cronDecisions.createdAt, since),
                or(
                    inArray(cronDecisions.action, [...MR_SIGNAL_ACTIONS]),
                    sql`${cronDecisions.detail}->'mr'->>'signal' = 'true'`,
                ),
            ),
        )
        .orderBy(asc(cronDecisions.id));
}

/** 이 상관 키의 감사 행이 이미 있는가 — 리뷰 멱등 키(`review-<ET 날짜 YYYY-MM-DD>-<심볼>`, 심볼 없는 결정은 `review-<decisionId>`). */
export async function hasTradeAuditCorrelation(db: Db, correlationId: string): Promise<boolean> {
    const rows = await db
        .select({ id: tradeAudit.id })
        .from(tradeAudit)
        .where(eq(tradeAudit.correlationId, correlationId))
        .limit(1);
    return rows.length > 0;
}

export async function getCronRuns(
    db: Db,
    filters: {
        cronType?: string;
        status?: string;
        from?: Date;
        to?: Date;
        limit?: number;
    } = {},
) {
    const conds = [];
    if (filters.cronType) conds.push(eq(cronRuns.cronType, filters.cronType));
    if (filters.status) conds.push(eq(cronRuns.status, filters.status));
    if (filters.from) conds.push(gte(cronRuns.startedAt, filters.from));
    if (filters.to) conds.push(lte(cronRuns.startedAt, filters.to));
    return db
        .select()
        .from(cronRuns)
        .where(conds.length ? and(...conds) : undefined)
        .orderBy(desc(cronRuns.startedAt))
        .limit(Math.min(filters.limit ?? 200, 500));
}

/**
 * 지수 저가 마감 트랙의 가상 매수·매도 행 전부, 오래된 순 — 장부를 여기서 복원한다(별도 테이블이 없다).
 * 심볼을 받는 것은 `(symbol, created_at)` 인덱스를 타기 위해서다.
 */
export async function getIndexDipRows(db: Db, symbols: readonly string[]) {
    return db
        .select({
            symbol: cronDecisions.symbol,
            action: cronDecisions.action,
            detail: cronDecisions.detail,
        })
        .from(cronDecisions)
        .where(
            and(
                inArray(cronDecisions.symbol, [...symbols]),
                inArray(cronDecisions.action, ['idx_buy', 'idx_sell']),
            ),
        )
        .orderBy(asc(cronDecisions.id));
}

export async function getCronDecisions(db: Db, runId: string) {
    return db
        .select()
        .from(cronDecisions)
        .where(eq(cronDecisions.runId, runId))
        .orderBy(desc(cronDecisions.createdAt));
}

// ---------------------------------------------------------------------------
// News cards (dedup persistence; PK newsId = URL SHA-256 from FmpNewsClient)
// ---------------------------------------------------------------------------

export async function getNewsCards(
    db: Db,
    newsIds: string[],
): Promise<Map<string, NewsCardAnalysis>> {
    if (newsIds.length === 0) return new Map();
    const rows = await db
        .select({ newsId: newsCards.newsId, card: newsCards.card })
        .from(newsCards)
        .where(inArray(newsCards.newsId, newsIds));
    return new Map(rows.map((r) => [r.newsId, r.card as NewsCardAnalysis]));
}

export async function upsertNewsCards(
    db: Db,
    rows: { newsId: string; symbol: string; card: NewsCardAnalysis; modelId: string }[],
): Promise<void> {
    if (rows.length === 0) return;
    await db.insert(newsCards).values(rows).onConflictDoNothing();
}

// ---------------------------------------------------------------------------
// Notification queue (quiet-hours deferrals → morning digest)
// ---------------------------------------------------------------------------

export async function enqueueNotification(
    db: Db,
    params: { kind: string; subject: string; html: string },
) {
    return db.insert(notificationQueue).values(params).returning();
}

/** Returns all rows with sentAt IS NULL (unsent), ordered by createdAt ascending. */
export async function getPendingNotifications(db: Db) {
    return db
        .select()
        .from(notificationQueue)
        .where(isNull(notificationQueue.sentAt))
        .orderBy(notificationQueue.createdAt);
}

/** Stamps sentAt on the given row ids so the digest cron won't re-send them. */
export async function markNotificationsSent(db: Db, ids: number[]) {
    if (ids.length === 0) return;
    return db
        .update(notificationQueue)
        .set({ sentAt: new Date() })
        .where(inArray(notificationQueue.id, ids));
}
