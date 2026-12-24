import { describe, it, expect, vi, beforeEach } from 'vitest';
import { and, desc, eq, gte, inArray, isNull } from 'drizzle-orm';
import { analysisResults, orderTracking, positions, cronRuns, tradeAudit } from '../schema';
import {
    getEnabledWatchlist,
    getAllWatchlist,
    addToWatchlist,
    removeFromWatchlist,
    toggleWatchlistItem,
    getAnalysisConfig,
    getAllAnalysisConfigs,
    updateAnalysisConfig,
    getConfigValue,
    setConfigValue,
    getConfigRow,
    deleteConfigValue,
    getAllConfig,
    saveAnalysisResult,
    getLatestAnalysisResult,
    getLatestAnalysisResults,
    getAllLatestAnalysisResults,
    getRecentAnalysisResults,
    getOpenPositions,
    getOpenPositionBySymbol,
    openPosition,
    closePosition,
    reducePositionQuantity,
    averageIntoPosition,
    insertTrade,
    insertTradeAudit,
    getDryRunCashFlowUsd,
    getRecentTrades,
    getLastFillTimeBySymbol,
    getNeedsReviewSymbols,
    getTodayTradeCount,
    getTodayInflightOrderCount,
    getTodayRealizedPnl,
    getRealizedPnlSince,
    insertPendingOrder,
    getPendingOrders,
    expireOldPendingOrders,
    approvePendingOrder,
    rejectPendingOrder,
    getNotificationConfig,
    updateNotificationConfig,
    createOrderTracking,
    updateOrderTracking,
    getPendingSubmittedOrders,
    startCronRun,
    finishCronRun,
    finalizeStaleCronRuns,
    CRON_STALE_AFTER_MS,
    insertCronDecisions,
    getCronRuns,
    getCronDecisions,
    getNewsCards,
    upsertNewsCards,
    setPositionStopPrice,
    hasDecisionPhaseSince,
    getNoPriceStreak,
    getIndexDipRows,
    getTrackedTossOrderIds,
    getLatestSizing,
    getFirstSoftRegimeActiveSince,
    getMrSignalDecisionsSince,
    hasTradeAuditCorrelation,
    MR_SIGNAL_ACTIONS,
    getSymbolsSoldSince,
} from '../queries';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { Db } from '../index';

/**
 * Creates a mock Drizzle db instance with chainable builder pattern.
 * Each chain terminates differently depending on the query type:
 * - select chains end at .limit() or .from()/.where()/.orderBy() (returns array)
 * - insert chains end at .returning(), or at .onConflictDoUpdate()/.onConflictDoNothing()
 *   when the caller awaits them directly. upsert + returning도 가능하므로 두 충돌 핸들러는
 *   체인을 이어가면서 동시에 thenable이다.
 * - update chains end at .where()
 * - delete chains end at .where()
 */
function createMockDb(resolvedValue: unknown = []) {
    const chainMethods = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        groupBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue(resolvedValue),
        values: vi.fn().mockReturnThis(),
        set: vi.fn().mockReturnThis(),
        returning: vi.fn().mockResolvedValue(resolvedValue),
        onConflictDoNothing: vi.fn().mockReturnThis(),
        onConflictDoUpdate: vi.fn().mockReturnThis(),
    };

    // For queries that don't call .limit() or .returning(), the chain itself
    // resolves as a thenable (Drizzle's query builders are PromiseLike).
    // We make .from(), .where(), .orderBy() also resolve when awaited.
    const makeThennable = (obj: Record<string, unknown>) => {
        (obj as Record<string, unknown>).then = (resolve: (v: unknown) => unknown) =>
            Promise.resolve(resolvedValue).then(resolve);
        return obj;
    };

    makeThennable(chainMethods);

    const db = {
        select: vi.fn().mockReturnValue(chainMethods),
        selectDistinct: vi.fn().mockReturnValue(chainMethods),
        selectDistinctOn: vi.fn().mockReturnValue(chainMethods),
        insert: vi.fn().mockReturnValue(chainMethods),
        update: vi.fn().mockReturnValue(chainMethods),
        delete: vi.fn().mockReturnValue(chainMethods),
        execute: vi.fn().mockResolvedValue(resolvedValue),
        _chain: chainMethods,
    };

    return db as unknown as Db & { _chain: typeof chainMethods; execute: ReturnType<typeof vi.fn> };
}

/**
 * drizzle `sql` 조각의 **리터럴 텍스트만** 이어 붙인다.
 * 컬럼 객체는 순환 참조라 `JSON.stringify`가 던진다.
 */
function renderSqlText(fragment: unknown): string {
    const chunks = (fragment as { queryChunks?: unknown[] }).queryChunks ?? [];
    return chunks
        .map((chunk) =>
            typeof chunk === 'string'
                ? chunk
                : (chunk as { value?: unknown }).value instanceof Array
                  ? ((chunk as { value: unknown[] }).value as string[]).join('')
                  : '',
        )
        .join(' ');
}

// ---------------------------------------------------------------------------
// Watchlist
// ---------------------------------------------------------------------------

describe('Watchlist queries', () => {
    let db: ReturnType<typeof createMockDb>;

    beforeEach(() => {
        db = createMockDb([]);
    });

    describe('getEnabledWatchlist', () => {
        it('calls select().from(watchlist).where(enabled=true)', async () => {
            const mockRows = [{ id: 1, symbol: 'AAPL', enabled: true }];
            db = createMockDb(mockRows);

            const result = await getEnabledWatchlist(db as unknown as Db);

            expect(db._chain.from).toHaveBeenCalled();
            expect(db._chain.where).toHaveBeenCalled();
            expect(result).toEqual(mockRows);
        });
    });

    describe('getAllWatchlist', () => {
        it('calls select().from(watchlist) without where', async () => {
            const mockRows = [
                { id: 1, symbol: 'AAPL' },
                { id: 2, symbol: 'MSFT' },
            ];
            db = createMockDb(mockRows);

            const result = await getAllWatchlist(db as unknown as Db);

            expect(
                (db as unknown as { select: ReturnType<typeof vi.fn> }).select,
            ).toHaveBeenCalled();
            expect(db._chain.from).toHaveBeenCalled();
            expect(result).toEqual(mockRows);
        });
    });

    describe('addToWatchlist', () => {
        it('calls insert().values().returning() with correct params', async () => {
            const mockReturned = [{ id: 3, symbol: 'TSLA', companyName: 'Tesla' }];
            db = createMockDb(mockReturned);

            const result = await addToWatchlist(db as unknown as Db, 'TSLA', 'Tesla');

            expect(
                (db as unknown as { insert: ReturnType<typeof vi.fn> }).insert,
            ).toHaveBeenCalled();
            expect(db._chain.values).toHaveBeenCalledWith({
                symbol: 'TSLA',
                companyName: 'Tesla',
            });
            expect(db._chain.returning).toHaveBeenCalled();
            expect(result).toEqual(mockReturned);
        });
    });

    describe('removeFromWatchlist', () => {
        it('calls delete().where() with correct id', async () => {
            await removeFromWatchlist(db as unknown as Db, 5);

            expect(
                (db as unknown as { delete: ReturnType<typeof vi.fn> }).delete,
            ).toHaveBeenCalled();
            expect(db._chain.where).toHaveBeenCalled();
        });
    });

    describe('toggleWatchlistItem', () => {
        it('calls update().set().where() with correct params', async () => {
            await toggleWatchlistItem(db as unknown as Db, 2, false);

            expect(
                (db as unknown as { update: ReturnType<typeof vi.fn> }).update,
            ).toHaveBeenCalled();
            expect(db._chain.set).toHaveBeenCalledWith({ enabled: false });
            expect(db._chain.where).toHaveBeenCalled();
        });
    });
});

// ---------------------------------------------------------------------------
// Analysis config
// ---------------------------------------------------------------------------

describe('Analysis config queries', () => {
    describe('getAnalysisConfig', () => {
        it('returns first row when exists', async () => {
            const mockRow = {
                id: 1,
                analysisType: 'technical',
                modelId: 'claude-sonnet-5-5',
            };
            const db = createMockDb([mockRow]);

            const result = await getAnalysisConfig(db as unknown as Db, 'technical');

            expect(db._chain.from).toHaveBeenCalled();
            expect(db._chain.where).toHaveBeenCalled();
            expect(db._chain.limit).toHaveBeenCalledWith(1);
            expect(result).toEqual(mockRow);
        });

        it('folds a stored model that no longer exists back to the default', async () => {
            // `modelId`는 text 컬럼이라 예전에 고른 모델이 그대로 남는다. core가
            // 그 모델을 지우면 `MODEL_SPECS[model]`이 undefined가 되어 분석 호출이
            // 통째로 실패하고, try/catch로 감싼 경로에서는 조용히 삼켜진다.
            const db = createMockDb([{ id: 1, analysisType: 'technical', modelId: 'gpt-5.4' }]);

            const result = await getAnalysisConfig(db as unknown as Db, 'technical');

            expect(result.modelId).toBe('deepseek-v4.1-flash');
        });

        it('leaves a stored model that still exists untouched', async () => {
            const db = createMockDb([{ id: 1, analysisType: 'technical', modelId: 'gpt-6.2-sol' }]);

            const result = await getAnalysisConfig(db as unknown as Db, 'technical');

            expect(result.modelId).toBe('gpt-6.2-sol');
        });

        it('returns default-enabled config when no rows exist', async () => {
            const db = createMockDb([]);

            const result = await getAnalysisConfig(db as unknown as Db, 'nonexistent');

            expect(result).toEqual({
                id: 0,
                analysisType: 'nonexistent',
                enabled: true,
                modelId: 'deepseek-v4.1-flash',
                useByok: false,
                updatedAt: expect.any(Date),
            });
        });
    });

    describe('getAllAnalysisConfigs', () => {
        it('returns all rows', async () => {
            const mockRows = [
                {
                    id: 1,
                    analysisType: 'technical',
                    modelId: 'deepseek-v4.1-flash',
                },
                {
                    id: 2,
                    analysisType: 'fundamental',
                    modelId: 'claude-sonnet-5-5',
                },
            ];
            const db = createMockDb(mockRows);

            const result = await getAllAnalysisConfigs(db as unknown as Db);

            expect(db._chain.from).toHaveBeenCalled();
            expect(result).toEqual(mockRows);
        });

        it('normalizes every row, not just the first', async () => {
            const db = createMockDb([
                { id: 1, analysisType: 'technical', modelId: 'gpt-6.2-sol' },
                { id: 2, analysisType: 'news', modelId: 'gemini-2.5-pro' },
            ]);

            const result = await getAllAnalysisConfigs(db as unknown as Db);

            expect(result.map((r) => r.modelId)).toEqual(['gpt-6.2-sol', 'deepseek-v4.1-flash']);
        });
    });

    describe('updateAnalysisConfig', () => {
        it('upserts: inserts a full row and on conflict updates only the provided fields + updatedAt', async () => {
            const db = createMockDb([]);

            await updateAnalysisConfig(db as unknown as Db, 'technical', {
                modelId: 'claude-4',
                enabled: true,
            });

            // Must use insert (not update) for upsert path
            expect(
                (db as unknown as { insert: ReturnType<typeof vi.fn> }).insert,
            ).toHaveBeenCalled();
            // Insert supplies a complete row with defaults for missing fields
            expect(db._chain.values).toHaveBeenCalledWith({
                analysisType: 'technical',
                enabled: true,
                modelId: 'claude-4',
                useByok: false,
                updatedAt: expect.any(Date),
            });
            // On conflict, only the provided updates + updatedAt are written
            expect(db._chain.onConflictDoUpdate).toHaveBeenCalledWith(
                expect.objectContaining({
                    set: expect.objectContaining({
                        modelId: 'claude-4',
                        enabled: true,
                        updatedAt: expect.any(Date),
                    }),
                }),
            );
        });

        it('partial update: missing fields use defaults on insert but are excluded from conflict set', async () => {
            const db = createMockDb([]);

            await updateAnalysisConfig(db as unknown as Db, 'news', { enabled: false });

            // Insert fills defaults for modelId and useByok
            expect(db._chain.values).toHaveBeenCalledWith({
                analysisType: 'news',
                enabled: false,
                modelId: 'deepseek-v4.1-flash',
                useByok: false,
                updatedAt: expect.any(Date),
            });
            // On conflict, only enabled + updatedAt written (modelId/useByok untouched)
            expect(db._chain.onConflictDoUpdate).toHaveBeenCalledWith(
                expect.objectContaining({
                    set: expect.objectContaining({ enabled: false, updatedAt: expect.any(Date) }),
                }),
            );
        });

        it('undefined fields are filtered from conflict set to prevent NOT NULL violation', async () => {
            const db = createMockDb([]);

            await updateAnalysisConfig(db as unknown as Db, 'options', {
                enabled: false,
                modelId: undefined,
            });

            // Insert still uses defaults for the undefined field
            expect(db._chain.values).toHaveBeenCalledWith({
                analysisType: 'options',
                enabled: false,
                modelId: 'deepseek-v4.1-flash',
                useByok: false,
                updatedAt: expect.any(Date),
            });
            // On conflict: modelId must NOT appear in set (undefined filtered out)
            const setArg = db._chain.onConflictDoUpdate.mock.calls[0][0].set as Record<
                string,
                unknown
            >;
            expect(setArg).not.toHaveProperty('modelId');
            expect(setArg).toMatchObject({ enabled: false, updatedAt: expect.any(Date) });
        });
    });
});

// ---------------------------------------------------------------------------
// Config (key-value)
// ---------------------------------------------------------------------------

describe('Config queries', () => {
    describe('getConfigValue', () => {
        it('returns value when key exists', async () => {
            const db = createMockDb([{ key: 'theme', value: 'dark' }]);

            const result = await getConfigValue<string>(db as unknown as Db, 'theme');

            expect(db._chain.where).toHaveBeenCalled();
            expect(db._chain.limit).toHaveBeenCalledWith(1);
            expect(result).toBe('dark');
        });

        it('returns null when key does not exist', async () => {
            const db = createMockDb([]);

            const result = await getConfigValue<string>(db as unknown as Db, 'missing');

            expect(result).toBeNull();
        });

        it('returns complex object values', async () => {
            const complexValue = { nested: { data: [1, 2, 3] } };
            const db = createMockDb([{ key: 'settings', value: complexValue }]);

            const result = await getConfigValue<typeof complexValue>(
                db as unknown as Db,
                'settings',
            );

            expect(result).toEqual(complexValue);
        });
    });

    describe('getConfigRow', () => {
        it('값과 저장한 때를 함께 준다. 행이 없으면 null이다', async () => {
            const updatedAt = new Date('2026-12-24T05:00:00Z');
            const db = createMockDb([{ value: 3000, updatedAt }]);
            expect(await getConfigRow(db as unknown as Db, 'bot_budget_meritz')).toEqual({
                value: 3000,
                updatedAt,
            });
            expect(
                await getConfigRow(createMockDb([]) as unknown as Db, 'bot_budget_meritz'),
            ).toBeNull();
        });
    });

    describe('deleteConfigValue', () => {
        it('그 키의 행만 지운다', async () => {
            const db = createMockDb(undefined);
            await deleteConfigValue(db as unknown as Db, 'bot_budget_meritz');
            const query = new PgDialect().sqlToQuery(db._chain.where.mock.calls[0]![0]);
            expect(query.sql).toBe('"config"."key" = $1');
            expect(query.params).toEqual(['bot_budget_meritz']);
        });
    });

    describe('setConfigValue', () => {
        it('calls insert().values().onConflictDoUpdate()', async () => {
            const db = createMockDb(undefined);

            await setConfigValue(db as unknown as Db, 'theme', 'dark');

            expect(
                (db as unknown as { insert: ReturnType<typeof vi.fn> }).insert,
            ).toHaveBeenCalled();
            expect(db._chain.values).toHaveBeenCalledWith(
                expect.objectContaining({
                    key: 'theme',
                    value: 'dark',
                    updatedAt: expect.any(Date),
                }),
            );
            expect(db._chain.onConflictDoUpdate).toHaveBeenCalledWith(
                expect.objectContaining({
                    set: expect.objectContaining({
                        value: 'dark',
                        updatedAt: expect.any(Date),
                    }),
                }),
            );
        });
    });

    describe('getAllConfig', () => {
        it('returns all config rows', async () => {
            const mockRows = [
                { key: 'a', value: 1 },
                { key: 'b', value: 2 },
            ];
            const db = createMockDb(mockRows);

            const result = await getAllConfig(db as unknown as Db);

            expect(db._chain.from).toHaveBeenCalled();
            expect(result).toEqual(mockRows);
        });
    });
});

// ---------------------------------------------------------------------------
// Analysis results
// ---------------------------------------------------------------------------

describe('Analysis results queries', () => {
    describe('saveAnalysisResult', () => {
        it('calls insert().values().returning() with correct params', async () => {
            const params = {
                symbol: 'AAPL',
                analysisType: 'technical',
                result: { score: 85 },
                modelId: 'claude-4',
                timeframe: '1Hour',
                analyzedAt: new Date('2026-01-15'),
                sourceAnalyzedAt: new Date('2026-01-15T01:23:45Z'),
                cronRunId: 'run-123',
            };
            const mockReturned = [{ id: 1, ...params }];
            const db = createMockDb(mockReturned);

            const result = await saveAnalysisResult(db as unknown as Db, params);

            expect(
                (db as unknown as { insert: ReturnType<typeof vi.fn> }).insert,
            ).toHaveBeenCalled();
            expect(db._chain.values).toHaveBeenCalledWith({ ...params, appVersion: null });
            expect(db._chain.returning).toHaveBeenCalled();
            expect(result).toEqual(mockReturned);
        });

        it('APP_VERSION을 프롬프트 세대로 붙인다. 호출부가 넘기지 않아도', async () => {
            // 프롬프트를 바꾼 전후를 데이터만으로 가르려면 어느 세대가 만든 행인지가 필요하다.
            // 인자가 아니라 여기서 붙이는 이유는 축 하나가 빠뜨려도 컴파일이 통과하기 때문이다.
            vi.stubEnv('APP_VERSION', 'v0.28.4');
            const db = createMockDb([]);

            await saveAnalysisResult(db as unknown as Db, {
                symbol: 'AAPL',
                analysisType: 'news',
                result: {},
                modelId: 'm',
                timeframe: '1Hour',
                analyzedAt: new Date('2026-01-15'),
            });

            expect(db._chain.values).toHaveBeenCalledWith(
                expect.objectContaining({ appVersion: 'v0.28.4' }),
            );
            vi.unstubAllEnvs();
        });
    });

    describe('getLatestAnalysisResult', () => {
        it('returns first row when exists', async () => {
            const mockRow = { id: 1, symbol: 'AAPL', analysisType: 'technical' };
            const db = createMockDb([mockRow]);

            const result = await getLatestAnalysisResult(db as unknown as Db, 'AAPL', 'technical');

            expect(db._chain.where).toHaveBeenCalled();
            expect(db._chain.orderBy).toHaveBeenCalled();
            expect(db._chain.limit).toHaveBeenCalledWith(1);
            expect(result).toEqual(mockRow);
        });

        it('returns null when no results', async () => {
            const db = createMockDb([]);

            const result = await getLatestAnalysisResult(db as unknown as Db, 'AAPL', 'technical');

            expect(result).toBeNull();
        });
    });

    describe('getLatestAnalysisResults', () => {
        it('returns all results for symbol ordered desc', async () => {
            const mockRows = [
                { id: 2, symbol: 'AAPL', analysisType: 'fundamental' },
                { id: 1, symbol: 'AAPL', analysisType: 'technical' },
            ];
            const db = createMockDb(mockRows);

            const result = await getLatestAnalysisResults(db as unknown as Db, 'AAPL');

            expect(db._chain.where).toHaveBeenCalled();
            expect(db._chain.orderBy).toHaveBeenCalled();
            expect(result).toEqual(mockRows);
        });
    });

    describe('getRecentAnalysisResults', () => {
        it('symbol + type + timeframe로 걸러 analyzedAt desc, limit개까지 반환한다', async () => {
            const mockRows = [
                { id: 3, symbol: 'AAPL', analysisType: 'technical', timeframe: '1Hour' },
                { id: 2, symbol: 'AAPL', analysisType: 'technical', timeframe: '1Hour' },
            ];
            const db = createMockDb(mockRows);
            const since = new Date('2026-05-01T00:00:00.000Z');

            const result = await getRecentAnalysisResults(db as unknown as Db, {
                symbol: 'AAPL',
                type: 'technical',
                timeframe: '1Hour',
                limit: 21,
                since,
            });

            // 술어를 **같은 방식으로 조립해 깊은 비교**한다.
            // `toHaveBeenCalled()`만 보면 `timeframe` 조건을 빼거나
            // `gte`↔`lte`를 바꿔도 통과한다 — 모킹된 체인이 어떤 쿼리를
            // 받든 같은 스텁을 돌려주기 때문이다.
            expect(db._chain.where.mock.calls[0]![0]).toEqual(
                and(
                    eq(analysisResults.symbol, 'AAPL'),
                    eq(analysisResults.analysisType, 'technical'),
                    eq(analysisResults.timeframe, '1Hour'),
                    gte(analysisResults.analyzedAt, since),
                ),
            );
            // 정렬이 뒤집히면(desc→asc) 최신이 아니라 **가장 오래된** 이력이
            // 프롬프트에 실린다.
            expect(db._chain.orderBy.mock.calls[0]![0]).toEqual(desc(analysisResults.analyzedAt));

            expect(db._chain.limit).toHaveBeenCalledWith(21);
            expect(result).toEqual(mockRows);
        });

        it('빈 결과는 빈 배열', async () => {
            const db = createMockDb([]);

            const result = await getRecentAnalysisResults(db as unknown as Db, {
                symbol: 'AAPL',
                type: 'technical',
                timeframe: '1Hour',
                limit: 21,
                since: new Date('2026-05-01T00:00:00.000Z'),
            });

            expect(result).toEqual([]);
        });
    });

    describe('getAllLatestAnalysisResults', () => {
        it('빈 테이블 → 빈 배열', async () => {
            const db = createMockDb([]);

            const result = await getAllLatestAnalysisResults(db as unknown as Db);

            // DB 측 DISTINCT ON 호출 — 메모리 dedup 회귀 방지
            expect(
                (db as unknown as { selectDistinctOn: ReturnType<typeof vi.fn> }).selectDistinctOn,
            ).toHaveBeenCalledTimes(1);
            expect(db._chain.from).toHaveBeenCalled();
            expect(db._chain.orderBy).toHaveBeenCalled();
            expect(result).toEqual([]);
        });

        it('selectDistinctOn은 (symbol, analysisType) 컬럼으로, orderBy는 동일 컬럼+analyzedAt desc로 호출', async () => {
            const dedupedRows = [
                {
                    id: 12,
                    symbol: 'NVDA',
                    analysisType: 'technical',
                    result: { v: 'new' },
                    analyzedAt: '2026-06-15T19:00:00Z',
                },
                {
                    id: 11,
                    symbol: 'NVDA',
                    analysisType: 'news',
                    result: {},
                    analyzedAt: '2026-06-15T18:00:00Z',
                },
            ];
            const db = createMockDb(dedupedRows);

            const result = await getAllLatestAnalysisResults(db as unknown as Db);

            const distinctOnMock = (db as unknown as { selectDistinctOn: ReturnType<typeof vi.fn> })
                .selectDistinctOn;
            expect(distinctOnMock).toHaveBeenCalledTimes(1);
            // 첫 인자: distinct 컬럼 배열 (symbol, analysisType)
            const distinctCols = distinctOnMock.mock.calls[0][0] as unknown[];
            expect(distinctCols).toHaveLength(2);
            // orderBy: distinct 컬럼 + analyzedAt desc — 3 인자
            const orderArgs = db._chain.orderBy.mock.calls[0];
            expect(orderArgs).toHaveLength(3);
            // DB가 이미 dedup된 결과를 반환하므로 핸들러는 그대로 통과
            expect(result).toEqual(dedupedRows);
        });
    });
});

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------

describe('Positions queries', () => {
    describe('getOpenPositions', () => {
        it('filters by status=open', async () => {
            const mockRows = [{ id: 1, symbol: 'AAPL', status: 'open' }];
            const db = createMockDb(mockRows);

            const result = await getOpenPositions(db as unknown as Db);

            expect(db._chain.where).toHaveBeenCalled();
            expect(result).toEqual(mockRows);
        });
    });

    describe('getOpenPositionBySymbol', () => {
        it('returns position when exists', async () => {
            const mockRow = { id: 1, symbol: 'AAPL', status: 'open' };
            const db = createMockDb([mockRow]);

            const result = await getOpenPositionBySymbol(db as unknown as Db, 'AAPL');

            expect(db._chain.where).toHaveBeenCalled();
            expect(db._chain.limit).toHaveBeenCalledWith(1);
            expect(result).toEqual(mockRow);
        });

        it('returns null when no open position for symbol', async () => {
            const db = createMockDb([]);

            const result = await getOpenPositionBySymbol(db as unknown as Db, 'AAPL');

            expect(result).toBeNull();
        });
    });

    describe('openPosition', () => {
        it('inserts with avgPrice as string and status=open', async () => {
            const mockReturned = [{ id: 1, symbol: 'AAPL', status: 'open' }];
            const db = createMockDb(mockReturned);

            const result = await openPosition(db as unknown as Db, {
                symbol: 'AAPL',
                side: 'buy',
                quantity: 10,
                avgPrice: 150.5,
            });

            expect(
                (db as unknown as { insert: ReturnType<typeof vi.fn> }).insert,
            ).toHaveBeenCalled();
            expect(db._chain.values).toHaveBeenCalledWith(
                expect.objectContaining({
                    symbol: 'AAPL',
                    side: 'buy',
                    quantity: 10,
                    avgPrice: '150.5',
                    status: 'open',
                    openedAt: expect.any(Date),
                }),
            );
            expect(db._chain.returning).toHaveBeenCalled();
            expect(result).toEqual(mockReturned);
        });
    });

    describe('openPosition stopPrice', () => {
        it('stores the stop as a string and NULL when omitted or null', async () => {
            const db = createMockDb([]);
            await openPosition(db as unknown as Db, {
                symbol: 'AAPL',
                side: 'long',
                quantity: 1,
                avgPrice: 100,
                stopPrice: 90,
            });
            expect(db._chain.values).toHaveBeenLastCalledWith(
                expect.objectContaining({ stopPrice: '90' }),
            );
            await openPosition(db as unknown as Db, {
                symbol: 'AAPL',
                side: 'long',
                quantity: 1,
                avgPrice: 100,
            });
            expect(db._chain.values).toHaveBeenLastCalledWith(
                expect.objectContaining({ stopPrice: null }),
            );
            await openPosition(db as unknown as Db, {
                symbol: 'AAPL',
                side: 'long',
                quantity: 1,
                avgPrice: 100,
                stopPrice: null,
            });
            expect(db._chain.values).toHaveBeenLastCalledWith(
                expect.objectContaining({ stopPrice: null }),
            );
        });
    });

    describe('setPositionStopPrice', () => {
        it('fills only an empty stop on an open position and reports whether it did', async () => {
            const db = createMockDb([{ id: 7 }]);
            expect(await setPositionStopPrice(db as unknown as Db, 7, 90)).toBe(true);
            expect(db._chain.set).toHaveBeenCalledWith({ stopPrice: '90' });
            expect(db._chain.where).toHaveBeenCalledWith(
                and(eq(positions.id, 7), eq(positions.status, 'open'), isNull(positions.stopPrice)),
            );
            const none = createMockDb([]);
            expect(await setPositionStopPrice(none as unknown as Db, 7, 90)).toBe(false);
        });
    });

    describe('closePosition', () => {
        it('updates with status=closed, closePrice as string, and closedAt', async () => {
            const db = createMockDb([]);

            await closePosition(db as unknown as Db, 1, 175.25);

            expect(
                (db as unknown as { update: ReturnType<typeof vi.fn> }).update,
            ).toHaveBeenCalled();
            expect(db._chain.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    status: 'closed',
                    closePrice: '175.25',
                    closedAt: expect.any(Date),
                }),
            );
            expect(db._chain.where).toHaveBeenCalled();
        });
    });

    describe('reducePositionQuantity', () => {
        it('executes atomic SQL update to reduce quantity (rowCount=1 → true)', async () => {
            // node-postgres db.execute returns QueryResult with rowCount, not an array
            const db = createMockDb({ rowCount: 1 } as any);

            const result = await reducePositionQuantity(db as unknown as Db, 1, 3);

            expect(db.execute).toHaveBeenCalledTimes(1);
            expect(result).toBe(true);
        });

        it('casts every bound parameter (lib/db/CLAUDE.md raw-sql rule)', async () => {
            const db = createMockDb({ rowCount: 1 } as any);

            await reducePositionQuantity(db as unknown as Db, 4, 3);

            const query = new PgDialect().sqlToQuery(db.execute.mock.calls[0]![0]);
            expect(query.sql.match(/\$\d+(::\w+)?/g)).toEqual([
                '$1::integer',
                '$2::integer',
                '$3::integer',
            ]);
            expect(query.params).toEqual([3, 4, 3]);
        });

        it('returns false when no rows matched (rowCount=0)', async () => {
            const db = createMockDb({ rowCount: 0 } as any);

            const result = await reducePositionQuantity(db as unknown as Db, 999, 5);

            expect(db.execute).toHaveBeenCalledTimes(1);
            expect(result).toBe(false);
        });

        it('동수량은 매칭하지 않는다 (`>`): 수량 0짜리 open 행을 남기지 않는다', async () => {
            const db = createMockDb({ rowCount: 1 } as any);

            await reducePositionQuantity(db as unknown as Db, 1, 3);

            // `>=`면 경합으로 동수량이 됐을 때 quantity 0인 open 행이 남고,
            // `planExit`이 항상 0을 돌려줘 `exit_deferred`가 영구 반복된다.
            const sqlText = renderSqlText(db.execute.mock.calls[0]![0]);
            expect(sqlText).toContain('quantity >');
            expect(sqlText).not.toContain('quantity >=');
        });

        it('returns false when rowCount is undefined (defensive)', async () => {
            const db = createMockDb({} as any);

            const result = await reducePositionQuantity(db as unknown as Db, 1, 2);

            expect(result).toBe(false);
        });
    });

    describe('averageIntoPosition', () => {
        it('executes atomic SQL update with correct parameters', async () => {
            const db = createMockDb();

            await averageIntoPosition(db as unknown as Db, 1, 5, 150);

            // Should use db.execute for atomic SQL update
            expect(db.execute).toHaveBeenCalledTimes(1);
            // No select/update chain should be used
            expect(db.select).not.toHaveBeenCalled();
        });

        it('executes atomic update even when position may not exist (WHERE clause handles it)', async () => {
            const db = createMockDb();

            await averageIntoPosition(db as unknown as Db, 999, 5, 150);

            // Should still call execute — the WHERE clause filters non-existent/closed positions
            expect(db.execute).toHaveBeenCalledTimes(1);
        });

        // 드라이버는 파라미터를 타입 없는(unknown) 값으로 보낸다. `$2 * $3`처럼 타입이 없는
        // 파라미터가 맞붙으면 Postgres가 `42725 operator is not unique`로 거부한다(운영 Neon에서
        // 재현). 목 DB로는 이 실패가 안 보이므로, 렌더된 SQL의 모든 파라미터에 캐스트가 있는지 본다.
        it('casts every bound parameter so Postgres can resolve the operators', async () => {
            const db = createMockDb();

            await averageIntoPosition(db as unknown as Db, 7, 5, 150.25);

            const query = new PgDialect().sqlToQuery(db.execute.mock.calls[0]![0]);
            // 모든 자리표시자(캐스트 유무와 무관하게)를 모아 정확한 타입·순서를 단언한다 —
            // 캐스트가 빠지거나 `::text`처럼 연산이 안 되는 타입으로 바뀌면 깨진다.
            expect(query.sql.match(/\$\d+(::\w+)?/g)).toEqual([
                '$1::integer',
                '$2::numeric',
                '$3::numeric',
                '$4::integer',
                '$5::integer',
            ]);
            expect(query.params).toEqual([5, 5, 150.25, 5, 7]);
            // avg_price는 numeric 컬럼이라 결과를 text로 바꿔 넣으면 대입이 실패한다.
            expect(query.sql).not.toMatch(/::text/);
        });
    });
});

// ---------------------------------------------------------------------------
// Trades
// ---------------------------------------------------------------------------

describe('Trades queries', () => {
    describe('getDryRunCashFlowUsd', () => {
        it('SUM 결과를 숫자로 돌려준다 (numeric은 문자열로 온다)', async () => {
            const db = createMockDb([{ flow: '-472.8013' }]);
            await expect(getDryRunCashFlowUsd(db as unknown as Db)).resolves.toBeCloseTo(-472.8013);
        });

        it('체결이 없으면 0', async () => {
            const db = createMockDb([{ flow: '0' }]);
            await expect(getDryRunCashFlowUsd(db as unknown as Db)).resolves.toBe(0);
        });

        it('행이 없어도 0: 잔고 계산이 NaN으로 번지면 안 된다', async () => {
            const db = createMockDb([]);
            await expect(getDryRunCashFlowUsd(db as unknown as Db)).resolves.toBe(0);
        });

        it('파싱 불가값도 0으로 흡수한다', async () => {
            const db = createMockDb([{ flow: 'nonsense' }]);
            await expect(getDryRunCashFlowUsd(db as unknown as Db)).resolves.toBe(0);
        });
    });

    describe('insertTradeAudit', () => {
        it('게이트 원문을 그대로 적재하고 fraction만 문자열로 바꾼다', async () => {
            const db = createMockDb(undefined);

            await insertTradeAudit(db as unknown as Db, {
                symbol: 'AAPL',
                kind: 'entry',
                modelId: 'deepseek-v4.1-pro',
                systemPrompt: 'SYS',
                userPrompt: 'USER',
                rawResponse: '{"fraction":0.3}',
                status: 'ok',
                fraction: 0.3,
                confidence: 60,
                cronRunId: 'exec-1',
            });

            expect(db._chain.values).toHaveBeenCalledWith({
                symbol: 'AAPL',
                kind: 'entry',
                modelId: 'deepseek-v4.1-pro',
                systemPrompt: 'SYS',
                userPrompt: 'USER',
                rawResponse: '{"fraction":0.3}',
                status: 'ok',
                gateError: undefined,
                // numeric 컬럼 — 다른 금액 컬럼과 같은 규칙이다.
                fraction: '0.3',
                confidence: 60,
                cronRunId: 'exec-1',
            });
        });

        it('fraction 0도 적재한다. 0과 미상은 다르다', async () => {
            const db = createMockDb(undefined);

            await insertTradeAudit(db as unknown as Db, {
                symbol: 'AAPL',
                kind: 'entry',
                modelId: 'm',
                systemPrompt: 'S',
                userPrompt: 'U',
                rawResponse: 'R',
                status: 'ok',
                fraction: 0,
            });

            expect(db._chain.values).toHaveBeenCalledWith(
                expect.objectContaining({ fraction: '0' }),
            );
        });

        it('호출 자체가 실패한 경우 rawResponse는 null로 남는다', async () => {
            const db = createMockDb(undefined);

            await insertTradeAudit(db as unknown as Db, {
                symbol: 'TSLA',
                kind: 'exit',
                modelId: 'm',
                systemPrompt: 'S',
                userPrompt: 'U',
                rawResponse: null,
                status: 'error',
                gateError: 'provider 500',
            });

            expect(db._chain.values).toHaveBeenCalledWith(
                expect.objectContaining({
                    rawResponse: null,
                    status: 'error',
                    gateError: 'provider 500',
                    fraction: undefined,
                    confidence: undefined,
                }),
            );
        });
    });

    describe('insertTrade', () => {
        it('inserts trade with price converted to string', async () => {
            const executedAt = new Date('2026-01-15T10:00:00Z');
            const mockReturned = [{ id: 1 }];
            const db = createMockDb(mockReturned);

            const result = await insertTrade(db as unknown as Db, {
                symbol: 'AAPL',
                side: 'buy',
                orderType: 'market',
                quantity: 5,
                price: 150.75,
                executedAt,
                reason: 'Signal triggered',
                mode: 'auto',
                cronRunId: 'run-456',
            });

            expect(db._chain.values).toHaveBeenCalledWith({
                symbol: 'AAPL',
                side: 'buy',
                orderType: 'market',
                quantity: 5,
                price: '150.75',
                executedAt,
                reason: 'Signal triggered',
                mode: 'auto',
                cronRunId: 'run-456',
                clientOrderId: undefined,
                realizedPnl: undefined,
                broker: 'toss',
            });
            expect(db._chain.returning).toHaveBeenCalled();
            expect(result).toEqual(mockReturned);
        });

        it('handles undefined optional fields', async () => {
            const executedAt = new Date('2026-01-15T10:00:00Z');
            const db = createMockDb([{ id: 1 }]);

            await insertTrade(db as unknown as Db, {
                symbol: 'MSFT',
                side: 'sell',
                orderType: 'limit',
                quantity: 3,
                price: 400.0,
                executedAt,
                mode: 'manual',
            });

            expect(db._chain.values).toHaveBeenCalledWith({
                symbol: 'MSFT',
                side: 'sell',
                orderType: 'limit',
                quantity: 3,
                price: '400',
                executedAt,
                reason: undefined,
                mode: 'manual',
                cronRunId: undefined,
                clientOrderId: undefined,
                realizedPnl: undefined,
                broker: 'toss',
            });
        });

        it('inserts clientOrderId and realizedPnl when provided, realizedPnl as string', async () => {
            const executedAt = new Date('2026-01-15T10:00:00Z');
            const mockReturned = [{ id: 2 }];
            const db = createMockDb(mockReturned);

            const result = await insertTrade(db as unknown as Db, {
                symbol: 'NVDA',
                side: 'sell',
                orderType: 'market',
                quantity: 10,
                price: 900.0,
                executedAt,
                mode: 'auto',
                cronRunId: 'run-789',
                clientOrderId: 'uuid-client-order-123',
                realizedPnl: 250.75,
            });

            expect(db._chain.values).toHaveBeenCalledWith({
                symbol: 'NVDA',
                side: 'sell',
                orderType: 'market',
                quantity: 10,
                price: '900',
                executedAt,
                reason: undefined,
                mode: 'auto',
                cronRunId: 'run-789',
                clientOrderId: 'uuid-client-order-123',
                realizedPnl: '250.75',
                broker: 'toss',
            });
            expect(db._chain.returning).toHaveBeenCalled();
            expect(result).toEqual(mockReturned);
        });

        it('stores realizedPnl as undefined when null/undefined (not string)', async () => {
            const executedAt = new Date('2026-01-15T10:00:00Z');
            const db = createMockDb([{ id: 3 }]);

            await insertTrade(db as unknown as Db, {
                symbol: 'AAPL',
                side: 'buy',
                orderType: 'market',
                quantity: 5,
                price: 150.0,
                executedAt,
                mode: 'auto',
                clientOrderId: 'uuid-client-order-456',
            });

            expect(db._chain.values).toHaveBeenCalledWith(
                expect.objectContaining({
                    clientOrderId: 'uuid-client-order-456',
                    realizedPnl: undefined,
                }),
            );
        });
    });

    describe('getRecentTrades', () => {
        it('orders desc and uses default limit of 50', async () => {
            const mockRows = [{ id: 1 }, { id: 2 }];
            const db = createMockDb(mockRows);

            const result = await getRecentTrades(db as unknown as Db);

            expect(db._chain.orderBy).toHaveBeenCalled();
            expect(db._chain.limit).toHaveBeenCalledWith(50);
            expect(result).toEqual(mockRows);
        });

        it('uses custom limit when provided', async () => {
            const db = createMockDb([]);

            await getRecentTrades(db as unknown as Db, 10);

            expect(db._chain.limit).toHaveBeenCalledWith(10);
        });
    });

    describe('getLastFillTimeBySymbol', () => {
        it('심볼별 마지막 체결 시각을 ms로 접어 돌려준다', async () => {
            const db = createMockDb([
                { symbol: 'AAPL', lastAt: '2026-08-18T13:20:00.000Z' },
                { symbol: 'TSLA', lastAt: '2026-08-18T14:05:00.000Z' },
            ]);

            const result = await getLastFillTimeBySymbol(
                db as unknown as Db,
                new Date('2026-08-18T13:00:00.000Z'),
            );

            expect(db._chain.groupBy).toHaveBeenCalled();
            expect(result.get('AAPL')).toBe(Date.parse('2026-08-18T13:20:00.000Z'));
            expect(result.get('TSLA')).toBe(Date.parse('2026-08-18T14:05:00.000Z'));
        });

        it('집계는 SQL에서 skipped, 수량0 행을 빼고 창을 자른다. 감사 행이 실체결을 밀어내지 못한다', async () => {
            const db = createMockDb([]);

            await getLastFillTimeBySymbol(
                db as unknown as Db,
                new Date('2026-08-18T13:00:00.000Z'),
            );

            const sqlText = renderSqlText(db._chain.where.mock.calls[0]![0]);
            expect(sqlText).toContain('skipped');
            expect(sqlText).toContain('> 0');
            // side 필터가 없어야 한다 — **매도도 쿨다운을 건다.** 매수만 보면 손절
            // 10분 뒤 같은 분석으로 재매수가 가능하다.
            expect(sqlText).not.toContain("'buy'");
            expect(sqlText).not.toContain("'sell'");
        });

        it('파싱 불가한 시각은 버린다', async () => {
            const db = createMockDb([{ symbol: 'AAPL', lastAt: 'not-a-date' }]);

            const result = await getLastFillTimeBySymbol(db as unknown as Db, new Date());

            expect(result.size).toBe(0);
        });
    });

    describe('getNeedsReviewSymbols', () => {
        it('needs_review 상태의 심볼만 중복 없이 돌려준다', async () => {
            const db = createMockDb([{ symbol: 'AAPL' }, { symbol: 'NVDA' }]);

            const result = await getNeedsReviewSymbols(
                db as unknown as Db,
                new Date('2026-08-17T00:00:00.000Z'),
            );

            expect(db.selectDistinct).toHaveBeenCalled();
            expect(result).toEqual(['AAPL', 'NVDA']);
            // 계좌 컨텍스트 밖이라 조건은 and()로 한 겹 싸인 채 그대로다.
            const cond = db._chain.where.mock.calls[0]![0] as { queryChunks: unknown[] };
            expect(renderSqlText(cond.queryChunks[0])).toContain('needs_review');
        });

        it('없으면 빈 배열', async () => {
            const db = createMockDb([]);

            expect(await getNeedsReviewSymbols(db as unknown as Db, new Date())).toEqual([]);
        });
    });

    describe('getTodayTradeCount', () => {
        it('returns count of today trades', async () => {
            const mockRows = [{ count: 3 }];
            const db = createMockDb(mockRows);

            const result = await getTodayTradeCount(db as unknown as Db);

            expect(db._chain.where).toHaveBeenCalled();
            expect(result).toBe(3);
        });

        it('returns 0 when no trades today', async () => {
            const db = createMockDb([{ count: 0 }]);

            const result = await getTodayTradeCount(db as unknown as Db);

            expect(result).toBe(0);
        });
    });

    describe('getTodayInflightOrderCount', () => {
        it('returns count of today in-flight order_tracking rows', async () => {
            const db = createMockDb([{ count: 3 }]);

            const result = await getTodayInflightOrderCount(db as unknown as Db);

            expect(db._chain.where).toHaveBeenCalled();
            expect(result).toBe(3);
        });

        it('returns 0 when no in-flight orders today', async () => {
            const db = createMockDb([{ count: 0 }]);

            const result = await getTodayInflightOrderCount(db as unknown as Db);

            expect(result).toBe(0);
        });

        it('returns 0 when result row is missing (empty array)', async () => {
            const db = createMockDb([]);

            const result = await getTodayInflightOrderCount(db as unknown as Db);

            expect(result).toBe(0);
        });
    });

    describe('getTodayRealizedPnl', () => {
        // getTodayRealizedPnl now uses the typed drizzle select builder
        // (db.select().from().where()) to avoid db.execute() driver-shape
        // ambiguity (raw array vs {rows:[...]}) that silently returned 0.
        // Tests mirror the pattern used by getTodayTradeCount above.

        it('sums today realized_pnl over non-dry/non-skipped sell trades', async () => {
            const db = createMockDb([{ pnl: 450 }]);

            const result = await getTodayRealizedPnl(db as unknown as Db);

            expect(result).toBe(450);
            // Uses typed select builder — NOT db.execute
            expect(db.execute).not.toHaveBeenCalled();
            expect(db._chain.from).toHaveBeenCalled();
            expect(db._chain.where).toHaveBeenCalled();
        });

        it('returns 0 when sum is zero', async () => {
            const db = createMockDb([{ pnl: 0 }]);

            const result = await getTodayRealizedPnl(db as unknown as Db);

            expect(result).toBe(0);
        });

        it('returns 0 when pnl value is null (COALESCE default)', async () => {
            const db = createMockDb([{ pnl: null }]);

            const result = await getTodayRealizedPnl(db as unknown as Db);

            expect(result).toBe(0);
        });

        it('returns 0 when result row is missing (empty array)', async () => {
            const db = createMockDb([]);

            const result = await getTodayRealizedPnl(db as unknown as Db);

            expect(result).toBe(0);
        });

        it('handles negative realized PnL from losing sells', async () => {
            const db = createMockDb([{ pnl: -500 }]);

            const result = await getTodayRealizedPnl(db as unknown as Db);

            expect(result).toBe(-500);
        });
    });

    describe('getRealizedPnlSince', () => {
        const since = new Date('2026-12-24T05:00:00Z');
        const queryOf = async (mode: string) => {
            const db = createMockDb([{ pnl: '-300.5' }]);
            expect(await getRealizedPnlSince(db as unknown as Db, mode, since)).toBe(-300.5);
            return new PgDialect().sqlToQuery(db._chain.where.mock.calls[0]![0]);
        };

        it('그 시각부터의 매도만 센다. 모의 체결은 실거래 손익에 섞지 않는다', async () => {
            const { sql, params } = await queryOf('auto');
            expect(sql).toContain('"trades"."executed_at" >= $2');
            expect(params).toEqual(['sell', since.toISOString()]);
            expect(sql).toContain("NOT IN ('skipped', 'dry_run')");
            expect(sql).toContain("!= 'NaN'::numeric");
            expect(sql).not.toContain('date_trunc');
        });

        it('모의투자에서는 모의 체결만 손익이다. 실거래에서 잃은 돈이 모의 예산을 줄이지 않는다', async () => {
            const { sql } = await queryOf('dry_run');
            expect(sql).toContain(`"trades"."mode" = 'dry_run'`);
            expect(sql).not.toContain("!= 'skipped'");
        });
    });
});

// ---------------------------------------------------------------------------
// Pending orders
// ---------------------------------------------------------------------------

describe('Pending orders queries', () => {
    describe('insertPendingOrder', () => {
        it('inserts with numeric fields converted to strings', async () => {
            const expiresAt = new Date('2026-01-16T00:00:00Z');
            const mockReturned = [{ id: 1 }];
            const db = createMockDb(mockReturned);

            const result = await insertPendingOrder(db as unknown as Db, {
                symbol: 'AAPL',
                side: 'buy',
                quantity: 10,
                priceLimit: 155.5,
                analysisSummary: 'Strong buy signal',
                signalScore: 0.85,
                expiresAt,
            });

            expect(db._chain.values).toHaveBeenCalledWith({
                symbol: 'AAPL',
                side: 'buy',
                quantity: 10,
                priceLimit: '155.5',
                analysisSummary: 'Strong buy signal',
                signalScore: '0.85',
                expiresAt,
                status: 'pending',
                broker: 'toss',
            });
            expect(db._chain.returning).toHaveBeenCalled();
            expect(result).toEqual(mockReturned);
        });

        it('handles undefined optional numeric fields', async () => {
            const expiresAt = new Date('2026-01-16T00:00:00Z');
            const db = createMockDb([{ id: 1 }]);

            await insertPendingOrder(db as unknown as Db, {
                symbol: 'MSFT',
                side: 'sell',
                quantity: 5,
                expiresAt,
            });

            expect(db._chain.values).toHaveBeenCalledWith({
                symbol: 'MSFT',
                side: 'sell',
                quantity: 5,
                priceLimit: undefined,
                analysisSummary: undefined,
                signalScore: undefined,
                expiresAt,
                status: 'pending',
                broker: 'toss',
            });
        });
    });

    describe('getPendingOrders', () => {
        it('filters by status=pending and excludes expired, ordered by createdAt desc', async () => {
            const mockRows = [{ id: 1, status: 'pending' }];
            const db = createMockDb(mockRows);

            const result = await getPendingOrders(db as unknown as Db);

            expect(db._chain.where).toHaveBeenCalled();
            expect(db._chain.orderBy).toHaveBeenCalled();
            expect(result).toEqual(mockRows);
        });
    });

    describe('expireOldPendingOrders', () => {
        it('updates expired pending orders to status=expired', async () => {
            const db = createMockDb([]);

            await expireOldPendingOrders(db as unknown as Db);

            expect(
                (db as unknown as { update: ReturnType<typeof vi.fn> }).update,
            ).toHaveBeenCalled();
            expect(db._chain.set).toHaveBeenCalledWith({ status: 'expired' });
            expect(db._chain.where).toHaveBeenCalled();
        });
    });

    describe('approvePendingOrder', () => {
        it('updates status to approved', async () => {
            const db = createMockDb([]);

            await approvePendingOrder(db as unknown as Db, 7);

            expect(
                (db as unknown as { update: ReturnType<typeof vi.fn> }).update,
            ).toHaveBeenCalled();
            expect(db._chain.set).toHaveBeenCalledWith({ status: 'approved' });
            expect(db._chain.where).toHaveBeenCalled();
        });
    });

    describe('rejectPendingOrder', () => {
        it('updates status to rejected', async () => {
            const db = createMockDb([]);

            await rejectPendingOrder(db as unknown as Db, 9);

            expect(
                (db as unknown as { update: ReturnType<typeof vi.fn> }).update,
            ).toHaveBeenCalled();
            expect(db._chain.set).toHaveBeenCalledWith({ status: 'rejected' });
            expect(db._chain.where).toHaveBeenCalled();
        });
    });
});

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

describe('Notification config queries', () => {
    describe('getNotificationConfig', () => {
        it('returns all notification config rows', async () => {
            const mockRows = [
                { id: 1, channel: 'email', enabled: true },
                { id: 2, channel: 'slack', enabled: false },
            ];
            const db = createMockDb(mockRows);

            const result = await getNotificationConfig(db as unknown as Db);

            expect(db._chain.from).toHaveBeenCalled();
            expect(result).toEqual(mockRows);
        });
    });

    describe('updateNotificationConfig', () => {
        it('upserts by channel: only the given fields update on conflict', async () => {
            const db = createMockDb([]);

            await updateNotificationConfig(db as unknown as Db, 'email', {
                enabled: false,
                target: 'user@example.com',
                events: ['trade', 'signal'],
            });

            // Insert path supplies a complete row (so a missing row is created)...
            expect(
                (db as unknown as { insert: ReturnType<typeof vi.fn> }).insert,
            ).toHaveBeenCalled();
            expect(db._chain.values).toHaveBeenCalledWith({
                channel: 'email',
                enabled: false,
                target: 'user@example.com',
                events: ['trade', 'signal'],
            });
            // ...and on conflict, only the provided updates are written.
            expect(db._chain.onConflictDoUpdate).toHaveBeenCalledWith(
                expect.objectContaining({
                    set: {
                        enabled: false,
                        target: 'user@example.com',
                        events: ['trade', 'signal'],
                    },
                }),
            );
        });

        it('partial update preserves other columns (set contains only given fields)', async () => {
            const db = createMockDb([]);

            await updateNotificationConfig(db as unknown as Db, 'email', {
                enabled: true,
            });

            // Missing-row insert fills defaults for the unspecified columns.
            expect(db._chain.values).toHaveBeenCalledWith(
                expect.objectContaining({ channel: 'email', enabled: true }),
            );
            // On conflict, target/events are NOT touched — only enabled.
            expect(db._chain.onConflictDoUpdate).toHaveBeenCalledWith(
                expect.objectContaining({ set: { enabled: true } }),
            );
        });
    });
});

// ---------------------------------------------------------------------------
// Order tracking
// ---------------------------------------------------------------------------

describe('Order tracking queries', () => {
    describe('createOrderTracking', () => {
        it('inserts order tracking record with correct params', async () => {
            const mockReturned = [{ id: 1, idempotencyKey: 'exec-abc-AAPL-buy' }];
            const db = createMockDb(mockReturned);

            const result = await createOrderTracking(db as unknown as Db, {
                idempotencyKey: 'exec-abc-AAPL-buy',
                symbol: 'AAPL',
                side: 'buy',
                quantity: 5,
                status: 'submitted',
                cronRunId: 'exec-abc',
            });

            expect(
                (db as unknown as { insert: ReturnType<typeof vi.fn> }).insert,
            ).toHaveBeenCalled();
            expect(db._chain.values).toHaveBeenCalledWith({
                idempotencyKey: 'exec-abc-AAPL-buy',
                symbol: 'AAPL',
                side: 'buy',
                quantity: 5,
                tossOrderId: undefined,
                status: 'submitted',
                cronRunId: 'exec-abc',
                broker: 'toss',
            });
            expect(db._chain.returning).toHaveBeenCalled();
            expect(result).toEqual(mockReturned);
        });

        it('includes tossOrderId when provided', async () => {
            const db = createMockDb([{ id: 1 }]);

            await createOrderTracking(db as unknown as Db, {
                idempotencyKey: 'exec-abc-TSLA-sell',
                symbol: 'TSLA',
                side: 'sell',
                quantity: 10,
                tossOrderId: 'ORD-123',
                status: 'filled',
                cronRunId: 'exec-abc',
            });

            expect(db._chain.values).toHaveBeenCalledWith(
                expect.objectContaining({
                    tossOrderId: 'ORD-123',
                }),
            );
        });

        it('includes clientOrderId when provided', async () => {
            const db = createMockDb([{ id: 1 }]);

            await createOrderTracking(db as unknown as Db, {
                idempotencyKey: 'exec-abc-AAPL-buy',
                symbol: 'AAPL',
                side: 'buy',
                quantity: 3,
                clientOrderId: 'uuid-client-order-id',
                status: 'submitted',
                cronRunId: 'exec-abc',
            });

            expect(db._chain.values).toHaveBeenCalledWith(
                expect.objectContaining({
                    clientOrderId: 'uuid-client-order-id',
                }),
            );
        });
    });

    describe('updateOrderTracking', () => {
        it('updates order tracking with status and tossOrderId', async () => {
            const db = createMockDb([]);

            await updateOrderTracking(db as unknown as Db, 'exec-abc-AAPL-buy', {
                status: 'filled',
                tossOrderId: 'ORD-456',
            });

            expect(
                (db as unknown as { update: ReturnType<typeof vi.fn> }).update,
            ).toHaveBeenCalled();
            expect(db._chain.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    status: 'filled',
                    tossOrderId: 'ORD-456',
                }),
            );
            expect(db._chain.where).toHaveBeenCalled();
        });

        it('converts filledPrice to string', async () => {
            const db = createMockDb([]);

            await updateOrderTracking(db as unknown as Db, 'exec-abc-AAPL-buy', {
                filledPrice: 150.5,
            });

            expect(db._chain.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    filledPrice: '150.5',
                }),
            );
        });

        it('does not convert filledPrice when undefined', async () => {
            const db = createMockDb([]);

            await updateOrderTracking(db as unknown as Db, 'exec-abc-AAPL-buy', {
                status: 'rejected',
            });

            expect(db._chain.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    filledPrice: undefined,
                }),
            );
        });

        it('passes resolvedAt when provided', async () => {
            const db = createMockDb([]);
            const resolvedAt = new Date('2026-05-25T10:00:00Z');

            await updateOrderTracking(db as unknown as Db, 'exec-abc-AAPL-buy', {
                status: 'filled',
                resolvedAt,
            });

            expect(db._chain.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    resolvedAt,
                }),
            );
        });
    });

    describe('getPendingSubmittedOrders', () => {
        it('returns all in-flight orders (submitted/pending/partial/error) ordered by submittedAt', async () => {
            const mockRows = [
                { id: 1, status: 'submitted', symbol: 'AAPL' },
                { id: 2, status: 'pending', symbol: 'TSLA' },
                { id: 3, status: 'partial', symbol: 'MSFT' },
                // `error`도 in-flight다 — POST 타임아웃·멱등키 충돌은 "브로커가 주문을 받지
                // 않았다"는 뜻이 아니라서, 확정 전까지 중복 주문을 막아야 한다.
                { id: 4, status: 'error', symbol: 'NVDA' },
            ];
            const db = createMockDb(mockRows);

            const result = await getPendingSubmittedOrders(db as unknown as Db);

            expect(db._chain.from).toHaveBeenCalled();
            expect(db._chain.where).toHaveBeenCalled();
            // where() must be called with an inArray() over all unfilled-in-flight statuses
            const expectedWhere = and(
                inArray(orderTracking.status, ['submitted', 'pending', 'partial', 'error']),
            );
            expect(db._chain.where).toHaveBeenCalledWith(expectedWhere);
            expect(db._chain.orderBy).toHaveBeenCalled();
            expect(result).toEqual(mockRows);
        });
    });
});

// ---------------------------------------------------------------------------
// Cron audit log
// ---------------------------------------------------------------------------

describe('Cron audit log queries', () => {
    describe('startCronRun', () => {
        it('calls insert().values().onConflictDoNothing() with status=running', async () => {
            const startedAt = new Date('2026-06-12T13:00:00Z');
            const db = createMockDb(undefined);

            await startCronRun(db as unknown as Db, {
                runId: 'run-technical-abc123',
                cronType: 'technical',
                startedAt,
            });

            expect(
                (db as unknown as { insert: ReturnType<typeof vi.fn> }).insert,
            ).toHaveBeenCalled();
            expect(db._chain.values).toHaveBeenCalledWith({
                runId: 'run-technical-abc123',
                cronType: 'technical',
                status: 'running',
                startedAt,
                broker: 'toss',
            });
            expect(db._chain.onConflictDoNothing).toHaveBeenCalled();
        });
    });

    describe('finishCronRun', () => {
        it('calls update().set().where() with all finish fields', async () => {
            const finishedAt = new Date('2026-06-12T13:01:30Z');
            const db = createMockDb(undefined);

            await finishCronRun(db as unknown as Db, 'run-technical-abc123', {
                status: 'completed',
                outcome: 'completed',
                summary: { analyzed: 5, skipped: 0 },
                durationMs: 1500,
                finishedAt,
            });

            expect(
                (db as unknown as { update: ReturnType<typeof vi.fn> }).update,
            ).toHaveBeenCalled();
            expect(db._chain.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    status: 'completed',
                    outcome: 'completed',
                    summary: { analyzed: 5, skipped: 0 },
                    durationMs: 1500,
                    finishedAt,
                }),
            );
            expect(db._chain.where).toHaveBeenCalled();
        });

        it('persists a summary on a skipped run', async () => {
            // The digest records health findings on an otherwise-skipped (empty queue)
            // run; dropping the summary there would erase the only audit trail of it.
            const finishedAt = new Date('2026-06-12T13:01:00Z');
            const db = createMockDb(undefined);

            await finishCronRun(db as unknown as Db, 'digest-skipped-with-summary', {
                status: 'skipped',
                outcome: 'queue_empty',
                summary: { healthIssues: 2 },
                finishedAt,
            });

            expect(db._chain.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    status: 'skipped',
                    outcome: 'queue_empty',
                    summary: { healthIssues: 2 },
                }),
            );
        });

        it('handles skipped status with no summary or error', async () => {
            const finishedAt = new Date('2026-06-12T13:01:00Z');
            const db = createMockDb(undefined);

            await finishCronRun(db as unknown as Db, 'run-execute-xyz', {
                status: 'skipped',
                outcome: 'market_closed',
                finishedAt,
            });

            expect(db._chain.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    status: 'skipped',
                    outcome: 'market_closed',
                    finishedAt,
                }),
            );
        });

        it('persists a summary on an error run', async () => {
            // 실패한 런이야말로 사후 조사가 필요한 유일한 런이다. 종전에는 summary 쓰기가
            // `else` 안에 있어 호출부가 채워 보내도 조용히 버려졌고, 실측(2026-08-19)에서
            // analysis cron 9회 연속 전면 실패가 "모든 심볼 실패 (4/4)"로만 남았다.
            const finishedAt = new Date('2026-08-19T19:45:04Z');
            const db = createMockDb(undefined);

            await finishCronRun(db as unknown as Db, 'technical-all-failed', {
                status: 'error',
                error: '모든 심볼 실패 (4/4)',
                summary: {
                    processed: 4,
                    saved: 0,
                    results: [{ symbol: 'AAPL', status: 'error', error: 'AI_SERVER_UNSTABLE' }],
                },
                finishedAt,
            });

            expect(db._chain.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    status: 'error',
                    error: '모든 심볼 실패 (4/4)',
                    summary: expect.objectContaining({
                        results: [{ symbol: 'AAPL', status: 'error', error: 'AI_SERVER_UNSTABLE' }],
                    }),
                }),
            );
        });

        it('handles error status with error message', async () => {
            const finishedAt = new Date('2026-06-12T14:00:00Z');
            const db = createMockDb(undefined);

            await finishCronRun(db as unknown as Db, 'run-execute-err', {
                status: 'error',
                error: 'DB connection timeout',
                finishedAt,
            });

            expect(db._chain.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    status: 'error',
                    error: 'DB connection timeout',
                    finishedAt,
                }),
            );
        });

        it('writes outcome on the error variant when provided (e.g. timeout)', async () => {
            const finishedAt = new Date('2026-06-12T14:15:00Z');
            const db = createMockDb(undefined);

            await finishCronRun(db as unknown as Db, 'run-execute-timeout', {
                status: 'error',
                outcome: 'timeout',
                error: 'Cron exceeded maximum execution time',
                finishedAt,
            });

            expect(db._chain.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    status: 'error',
                    outcome: 'timeout',
                    error: 'Cron exceeded maximum execution time',
                    finishedAt,
                }),
            );
        });
    });

    describe('finalizeStaleCronRuns', () => {
        it('exposes a 45-minute stale threshold constant', () => {
            // 실행 시간 상한(execute 최악 ~20분)보다 커야 하고, **분석 크론의 락
            // TTL(1800초)과 같아서는 안 된다** — 같으면 TTL이 만료되는 시점에 다른
            // 크론이 살아 있는 실행의 감사 행을 error/timeout으로 덮는다
            // (이 UPDATE에는 cron_type 필터가 없다).
            expect(CRON_STALE_AFTER_MS).toBe(45 * 60_000);
            expect(CRON_STALE_AFTER_MS).toBeGreaterThan(1800 * 1000);
        });

        it('executes a single atomic UPDATE marking running rows older than the cutoff as error/timeout', async () => {
            const db = createMockDb({ rowCount: 2 } as any);
            const now = new Date('2026-06-18T15:00:00.000Z');

            await finalizeStaleCronRuns(db as unknown as Db, now);

            // Atomic SQL path — no select/update builder chain
            expect(db.execute).toHaveBeenCalledTimes(1);
            expect(db.select).not.toHaveBeenCalled();

            // Inspect the interpolated SQL: status/outcome/error literals + the cutoff
            // and finished_at bind values must all be present.
            const sqlArg = db.execute.mock.calls[0][0] as {
                queryChunks?: unknown[];
                strings?: string[];
            };
            const rendered = JSON.stringify(sqlArg);
            expect(rendered).toContain('cron_runs');
            expect(rendered).toContain("'error'");
            expect(rendered).toContain("'timeout'");
            expect(rendered).toContain('Cron exceeded maximum execution time');
            expect(rendered).toContain("'running'");
            // cutoff = now - 15 minutes
            const cutoff = new Date(now.getTime() - CRON_STALE_AFTER_MS);
            expect(rendered).toContain(cutoff.toISOString());
            // finished_at = now
            expect(rendered).toContain(now.toISOString());
        });

        it('defaults now to the current time when omitted', async () => {
            const db = createMockDb({ rowCount: 0 } as any);

            await finalizeStaleCronRuns(db as unknown as Db);

            expect(db.execute).toHaveBeenCalledTimes(1);
        });
    });

    describe('getIndexDipRows', () => {
        it('지수 트랙 심볼의 가상 매수, 매도 행만 오래된 순으로 읽는다', async () => {
            const rows = [{ symbol: 'QQQ', action: 'idx_buy', detail: {} }];
            const db = createMockDb(rows);
            expect(await getIndexDipRows(db as unknown as Db, ['QQQ', 'SPY'])).toEqual(rows);
            const { sql, params } = new PgDialect().sqlToQuery(
                db._chain.where.mock.calls[0]![0] as Parameters<PgDialect['sqlToQuery']>[0],
            );
            expect(sql).toContain('"symbol" in');
            expect(params).toEqual(['QQQ', 'SPY', 'idx_buy', 'idx_sell']);
        });
    });

    describe('insertCronDecisions', () => {
        it('returns early without calling insert when decisions array is empty', async () => {
            const db = createMockDb(undefined);

            await insertCronDecisions(db as unknown as Db, 'run-execute-abc', 'execute', []);

            expect(
                (db as unknown as { insert: ReturnType<typeof vi.fn> }).insert,
            ).not.toHaveBeenCalled();
        });

        it('calls insert().values() with correctly mapped rows', async () => {
            const db = createMockDb(undefined);

            await insertCronDecisions(db as unknown as Db, 'run-execute-abc', 'execute', [
                {
                    symbol: 'AAPL',
                    action: 'buy',
                    executed: true,
                    score: 75,
                    reason: 'Strong technical signal',
                    detail: { technical: 85, news: 60 },
                },
                {
                    symbol: 'MSFT',
                    action: 'hold',
                    executed: false,
                    score: 55,
                    reason: 'Below threshold',
                },
            ]);

            expect(
                (db as unknown as { insert: ReturnType<typeof vi.fn> }).insert,
            ).toHaveBeenCalled();
            expect(db._chain.values).toHaveBeenCalledWith([
                {
                    runId: 'run-execute-abc',
                    cronType: 'execute',
                    symbol: 'AAPL',
                    action: 'buy',
                    executed: true,
                    score: '75',
                    reason: 'Strong technical signal',
                    detail: { technical: 85, news: 60 },
                },
                {
                    runId: 'run-execute-abc',
                    cronType: 'execute',
                    symbol: 'MSFT',
                    action: 'hold',
                    executed: false,
                    score: '55',
                    reason: 'Below threshold',
                    detail: undefined,
                },
            ]);
        });

        it('converts score=0 to "0" (falsy-zero boundary)', async () => {
            const db = createMockDb(undefined);

            await insertCronDecisions(db as unknown as Db, 'run-technical-abc', 'technical', [
                { action: 'analyze', score: 0 },
            ]);

            expect(db._chain.values).toHaveBeenCalledWith([
                expect.objectContaining({ score: '0' }),
            ]);
        });

        it('maps score=NaN to null (NaN-defense guard)', async () => {
            const db = createMockDb(undefined);

            await insertCronDecisions(db as unknown as Db, 'run-technical-abc', 'technical', [
                { action: 'analyze', score: NaN },
            ]);

            expect(db._chain.values).toHaveBeenCalledWith([
                expect.objectContaining({ score: null }),
            ]);
        });

        it('sets score to null when score is omitted', async () => {
            const db = createMockDb(undefined);

            await insertCronDecisions(db as unknown as Db, 'run-technical-abc', 'technical', [
                { action: 'analyze' },
            ]);

            expect(db._chain.values).toHaveBeenCalledWith([
                expect.objectContaining({ score: null }),
            ]);
        });

        it('defaults executed to false when omitted', async () => {
            const db = createMockDb(undefined);

            await insertCronDecisions(db as unknown as Db, 'run-execute-abc', 'execute', [
                { symbol: 'TSLA', action: 'buy' },
            ]);

            expect(db._chain.values).toHaveBeenCalledWith([
                expect.objectContaining({ executed: false }),
            ]);
        });

        it('preserves explicit executed=true', async () => {
            const db = createMockDb(undefined);

            await insertCronDecisions(db as unknown as Db, 'run-execute-abc', 'execute', [
                { symbol: 'NVDA', action: 'buy', executed: true },
            ]);

            expect(db._chain.values).toHaveBeenCalledWith([
                expect.objectContaining({ executed: true }),
            ]);
        });

        it('handles decision without symbol (e.g. global action)', async () => {
            const db = createMockDb(undefined);

            await insertCronDecisions(db as unknown as Db, 'run-reconcile-abc', 'reconcile', [
                { action: 'consistency_check', reason: 'Detected orphaned order' },
            ]);

            expect(db._chain.values).toHaveBeenCalledWith([
                expect.objectContaining({ symbol: undefined, action: 'consistency_check' }),
            ]);
        });
    });
});

// ---------------------------------------------------------------------------
// getCronRuns / getCronDecisions
// ---------------------------------------------------------------------------

describe('getCronRuns', () => {
    it('returns all runs ordered desc with default limit when no filters given', async () => {
        const mockRows = [{ id: 2 }, { id: 1 }];
        const db = createMockDb(mockRows);

        const result = await getCronRuns(db as unknown as Db);

        expect(db._chain.from).toHaveBeenCalled();
        // where() is always called — with undefined when no conditions are given (Drizzle no-op)
        expect(db._chain.where).toHaveBeenCalledWith(undefined);
        expect(db._chain.orderBy).toHaveBeenCalled();
        expect(db._chain.limit).toHaveBeenCalledWith(200); // default limit
        expect(result).toEqual(mockRows);
    });

    it('applies cronType filter via eq when cronType is provided', async () => {
        const db = createMockDb([]);

        await getCronRuns(db as unknown as Db, { cronType: 'execute' });

        expect(db._chain.where).toHaveBeenCalled();
        expect(db._chain.orderBy).toHaveBeenCalled();
        expect(db._chain.limit).toHaveBeenCalled();
    });

    it('applies status filter via eq when status is provided', async () => {
        const db = createMockDb([]);

        await getCronRuns(db as unknown as Db, { status: 'error' });

        expect(db._chain.where).toHaveBeenCalled();
    });

    it('applies from filter via gte when from is provided', async () => {
        const db = createMockDb([]);
        const from = new Date('2026-06-12T00:00:00Z');

        await getCronRuns(db as unknown as Db, { from });

        expect(db._chain.where).toHaveBeenCalled();
    });

    it('applies to filter via lte when to is provided', async () => {
        const db = createMockDb([]);
        const to = new Date('2026-06-12T23:59:59Z');

        await getCronRuns(db as unknown as Db, { to });

        expect(db._chain.where).toHaveBeenCalled();
    });

    it('combines multiple filters with and(...) when several filters given', async () => {
        const db = createMockDb([]);
        const from = new Date('2026-06-12T13:00:00Z');
        const to = new Date('2026-06-12T21:00:00Z');

        await getCronRuns(db as unknown as Db, {
            cronType: 'technical',
            status: 'completed',
            from,
            to,
        });

        // where() must be called once (and() wraps all conditions)
        expect(db._chain.where).toHaveBeenCalledTimes(1);
        expect(db._chain.orderBy).toHaveBeenCalled();
    });

    it('caps limit at 500 when caller requests more', async () => {
        const db = createMockDb([]);

        await getCronRuns(db as unknown as Db, { limit: 9999 });

        expect(db._chain.limit).toHaveBeenCalledWith(500);
    });

    it('uses provided limit when within allowed range', async () => {
        const db = createMockDb([]);

        await getCronRuns(db as unknown as Db, { limit: 50 });

        expect(db._chain.limit).toHaveBeenCalledWith(50);
    });

    it('orders by startedAt desc', async () => {
        const db = createMockDb([]);

        await getCronRuns(db as unknown as Db);

        expect(db._chain.orderBy).toHaveBeenCalled();
    });
});

describe('getCronDecisions', () => {
    it('calls select().from(cronDecisions).where(runId).orderBy(desc(createdAt))', async () => {
        const mockRows = [
            { id: 2, runId: 'run-execute-abc', action: 'buy', createdAt: new Date() },
            { id: 1, runId: 'run-execute-abc', action: 'hold', createdAt: new Date() },
        ];
        const db = createMockDb(mockRows);

        const result = await getCronDecisions(db as unknown as Db, 'run-execute-abc');

        expect(db._chain.from).toHaveBeenCalled();
        expect(db._chain.where).toHaveBeenCalled();
        expect(db._chain.orderBy).toHaveBeenCalled();
        expect(result).toEqual(mockRows);
    });

    it('returns empty array when no decisions exist for runId', async () => {
        const db = createMockDb([]);

        const result = await getCronDecisions(db as unknown as Db, 'run-nonexistent');

        expect(db._chain.where).toHaveBeenCalled();
        expect(result).toEqual([]);
    });
});

// ---------------------------------------------------------------------------
// News cards (dedup persistence)
// ---------------------------------------------------------------------------

describe('getNewsCards', () => {
    it('빈 id 배열 입력 시 빈 Map 반환 (DB 호출 없음)', async () => {
        const db = createMockDb([]);

        const result = await getNewsCards(db as unknown as Db, []);

        expect(result.size).toBe(0);
        expect(
            (db as unknown as { select: ReturnType<typeof vi.fn> }).select,
        ).not.toHaveBeenCalled();
    });

    it('id 배열에 대해 inArray 조회 후 Map(id→card) 반환', async () => {
        const cardA = {
            sentiment: 'bullish',
            summaryKo: 'A',
            titleKo: 't',
            bodyKo: null,
            category: 'general',
            priceImpact: 'low',
        };
        const cardB = {
            sentiment: 'neutral',
            summaryKo: 'B',
            titleKo: 't',
            bodyKo: null,
            category: 'general',
            priceImpact: 'low',
        };
        const db = createMockDb([
            { newsId: 'a', card: cardA },
            { newsId: 'b', card: cardB },
        ]);

        const result = await getNewsCards(db as unknown as Db, ['a', 'b', 'c']);

        expect(db._chain.from).toHaveBeenCalled();
        expect(db._chain.where).toHaveBeenCalled();
        expect(result.get('a')).toEqual(cardA);
        expect(result.get('b')).toEqual(cardB);
        expect(result.has('c')).toBe(false);
    });
});

describe('upsertNewsCards', () => {
    it('빈 배열 입력 시 no-op (insert 호출 없음)', async () => {
        const db = createMockDb([]);

        await upsertNewsCards(db as unknown as Db, []);

        expect(
            (db as unknown as { insert: ReturnType<typeof vi.fn> }).insert,
        ).not.toHaveBeenCalled();
    });

    it('rows 전달 시 onConflictDoNothing 호출', async () => {
        const db = createMockDb([]);

        await upsertNewsCards(db as unknown as Db, [
            {
                newsId: 'x',
                symbol: 'NVDA',
                card: { sentiment: 'bullish' } as never,
                modelId: 'gemini-3.5-flash-lite',
            },
        ]);

        expect((db as unknown as { insert: ReturnType<typeof vi.fn> }).insert).toHaveBeenCalled();
        expect(db._chain.values).toHaveBeenCalledWith([
            {
                newsId: 'x',
                symbol: 'NVDA',
                card: { sentiment: 'bullish' },
                modelId: 'gemini-3.5-flash-lite',
            },
        ]);
        expect(db._chain.onConflictDoNothing).toHaveBeenCalled();
    });
});

describe('mean-reversion decision/review queries', () => {
    it('hasDecisionPhaseSince: execute runs since the cutoff with summary.decisionPhase = done', async () => {
        const since = new Date('2026-01-05T05:00:00Z');
        const db = createMockDb([{ id: 1 }]);
        expect(await hasDecisionPhaseSince(db as unknown as Db, since)).toBe(true);
        expect(db.select).toHaveBeenCalledWith({ id: cronRuns.id });
        const query = new PgDialect().sqlToQuery(db._chain.where.mock.calls[0]![0]);
        expect(query.sql).toContain(`"cron_runs"."cron_type" = $1`);
        expect(query.sql).toContain(`"cron_runs"."started_at" >= $2`);
        expect(query.sql).toContain(`"cron_runs"."summary"->>'decisionPhase' = 'done'`);
        expect(query.params[0]).toBe('execute');
        expect(db._chain.limit).toHaveBeenCalledWith(1);
        const empty = createMockDb([]);
        expect(await hasDecisionPhaseSince(empty as unknown as Db, since)).toBe(false);
    });

    it('getTrackedTossOrderIds: ids already on any order row; empty input skips the query', async () => {
        const db = createMockDb([{ tossOrderId: 'a' }, { tossOrderId: null }]);
        expect(await getTrackedTossOrderIds(db as unknown as Db, ['a', 'b'])).toEqual(
            new Set(['a']),
        );
        const q = new PgDialect().sqlToQuery(db._chain.where.mock.calls[0]![0]);
        expect(q.sql).toContain(`"order_tracking"."toss_order_id" in`);
        const empty = createMockDb([]);
        expect(await getTrackedTossOrderIds(empty as unknown as Db, [])).toEqual(new Set());
        expect(empty.select).not.toHaveBeenCalled();
    });

    describe('getNoPriceStreak (forced exit needs consecutive price gaps)', () => {
        const before = new Date('2026-10-16T18:27:00Z');
        const streak = async (runs: string[], hits: string[]) => {
            const db = createMockDb(hits.map((runId) => ({ runId })));
            db._chain.limit.mockResolvedValueOnce(runs.map((runId) => ({ runId })));
            return {
                n: await getNoPriceStreak(db as unknown as Db, 'ARM', 'exec-now', before, 2),
                db,
            };
        };

        it('counts the most recent prior runs that recorded skipped_no_price, excluding this run', async () => {
            const { n, db } = await streak(['r2', 'r1'], ['r2', 'r1']);
            expect(n).toBe(2);
            const runsQ = new PgDialect().sqlToQuery(db._chain.where.mock.calls[0]![0]);
            expect(runsQ.sql).toContain(`"cron_runs"."cron_type" = $1`);
            expect(runsQ.sql).toContain(`"cron_runs"."run_id" <> $2`);
            expect(runsQ.params.slice(0, 2)).toEqual(['execute', 'exec-now']);
            expect(db._chain.limit).toHaveBeenCalledWith(2);
            const hitsQ = new PgDialect().sqlToQuery(db._chain.where.mock.calls[1]![0]);
            expect(hitsQ.sql).toContain(`"cron_decisions"."run_id" in`);
            expect(hitsQ.params).toEqual(expect.arrayContaining(['ARM', 'skipped_no_price']));
        });

        it('a priced run in between breaks the streak', async () => {
            expect((await streak(['r2', 'r1'], ['r1'])).n).toBe(0);
            expect((await streak(['r2', 'r1'], ['r2'])).n).toBe(1);
        });

        it('edge: no prior runs → 0 without a second query', async () => {
            const { n, db } = await streak([], []);
            expect(n).toBe(0);
            expect(db.select).toHaveBeenCalledTimes(1);
        });
    });

    describe('getFirstSoftRegimeActiveSince', () => {
        const since = new Date('2026-10-22T04:00:00Z');

        it('earliest real reading of the day: execute runs since the day start, assumed readings skipped', async () => {
            const db = createMockDb([{ summary: { softRegime: { active: true } } }]);
            expect(await getFirstSoftRegimeActiveSince(db as unknown as Db, since)).toBe(true);
            const query = new PgDialect().sqlToQuery(db._chain.where.mock.calls[0]![0]);
            expect(query.sql).toContain(`"cron_runs"."cron_type" = $1`);
            expect(query.sql).toContain(`"cron_runs"."started_at" >= $2`);
            expect(query.sql).toContain(`"cron_runs"."summary"->'softRegime' is not null`);
            expect(query.sql).toContain(
                `coalesce("cron_runs"."summary"->'softRegime'->>'assumed', 'false') <> 'true'`,
            );
            expect(query.params[0]).toBe('execute');
            expect(db._chain.orderBy).toHaveBeenCalledTimes(1);
            expect(db._chain.limit).toHaveBeenCalledWith(1);
        });

        it('returns false for an inactive reading', async () => {
            const db = createMockDb([{ summary: { softRegime: { active: false } } }]);
            expect(await getFirstSoftRegimeActiveSince(db as unknown as Db, since)).toBe(false);
        });

        it.each([
            ['no row', []],
            ['null summary', [{ summary: null }]],
            ['no softRegime', [{ summary: {} }]],
            ['softRegime not an object', [{ summary: { softRegime: 'x' } }]],
            ['softRegime null', [{ summary: { softRegime: null } }]],
            ['active not a boolean', [{ summary: { softRegime: { active: 'yes' } } }]],
        ])('%s → null', async (_label, rows) => {
            const db = createMockDb(rows);
            expect(await getFirstSoftRegimeActiveSince(db as unknown as Db, since)).toBeNull();
        });
    });

    describe('getLatestSizing: 봇 예산이 걸린 기록', () => {
        const read = async (account: unknown) => {
            const sizing = { equity: 1000, slots: 7, slotsSource: 'prices', account };
            const db = createMockDb([{ summary: { sizing }, startedAt: new Date() }]);
            return (await getLatestSizing(db as unknown as Db))?.sizing.account;
        };

        it('예산이 없을 때의 총자산과 칸 수를 같이 읽는다', async () => {
            expect(await read({ equity: 25000, slots: 8 })).toEqual({ equity: 25000, slots: 8 });
        });

        it.each([
            [undefined],
            [null],
            ['x'],
            [{ equity: 'x', slots: 8 }],
            [{ equity: 1, slots: 0 }],
        ])('worst: 없거나 손상됐으면(%j) 없는 것이다', async (account) => {
            expect(await read(account)).toBeUndefined();
        });
    });

    describe('getLatestSizing (equity-scaled sizing §4)', () => {
        const sizing = {
            equity: 2000,
            slots: 4,
            slotsSource: 'prices',
            coverage: 0.79,
            priceCount: 39,
            slotBudget: 500,
            maxPositionSize: 500,
            maxTotalExposure: 2000,
            dailyLossLimit: 80,
        };
        const at = new Date('2026-10-05T19:45:00Z');

        it('latest execute run with summary.sizing, newest first', async () => {
            const db = createMockDb([{ summary: { sizing }, startedAt: at }]);
            expect(await getLatestSizing(db as unknown as Db)).toEqual({ sizing, at });
            const query = new PgDialect().sqlToQuery(db._chain.where.mock.calls[0]![0]);
            expect(query.sql).toContain(`"cron_runs"."cron_type" = $1`);
            expect(query.sql).toContain(`"cron_runs"."summary"->'sizing' is not null`);
            expect(query.sql).not.toContain('slotsSource');
            expect(query.params[0]).toBe('execute');
            expect(db._chain.limit).toHaveBeenCalledWith(1);
        });

        it('pricedOnly filters to slotsSource = prices', async () => {
            const db = createMockDb([{ summary: { sizing }, startedAt: at }]);
            expect(await getLatestSizing(db as unknown as Db, { pricedOnly: true })).toEqual({
                sizing,
                at,
            });
            const query = new PgDialect().sqlToQuery(db._chain.where.mock.calls[0]![0]);
            expect(query.sql).toContain(
                `"cron_runs"."summary"->'sizing'->>'slotsSource' = 'prices'`,
            );
        });

        it('no row → null', async () => {
            expect(await getLatestSizing(createMockDb([]) as unknown as Db)).toBeNull();
        });

        it.each([
            ['missing sizing', { summary: {} }],
            ['null summary', { summary: null }],
            ['sizing not an object', { summary: { sizing: 'x' } }],
            ['slots 0', { summary: { sizing: { ...sizing, slots: 0 } } }],
            ['slots fractional', { summary: { sizing: { ...sizing, slots: 2.5 } } }],
            ['slots string', { summary: { sizing: { ...sizing, slots: '4' } } }],
            ['unknown source', { summary: { sizing: { ...sizing, slotsSource: 'db' } } }],
        ])('corrupt record (%s) → null', async (_label, row) => {
            const db = createMockDb([{ ...row, startedAt: at }]);
            expect(await getLatestSizing(db as unknown as Db)).toBeNull();
        });

        it('non-finite numbers become null; unknown equity is kept for the dashboard', async () => {
            const raw = {
                ...sizing,
                equity: null,
                coverage: 'x',
                priceCount: undefined,
                slotBudget: null,
                maxPositionSize: null,
                maxTotalExposure: null,
                dailyLossLimit: null,
                slotsSource: 'carried',
            };
            const db = createMockDb([{ summary: { sizing: raw }, startedAt: at }]);
            expect((await getLatestSizing(db as unknown as Db))?.sizing).toEqual({
                equity: null,
                slots: 4,
                slotsSource: 'carried',
                coverage: null,
                priceCount: 0,
                slotBudget: null,
                maxPositionSize: null,
                maxTotalExposure: null,
                dailyLossLimit: null,
            });
        });

        it('pricedOnly rejects a record without equity or loss limit', async () => {
            for (const patch of [{ equity: null }, { dailyLossLimit: Number.NaN }]) {
                const db = createMockDb([
                    { summary: { sizing: { ...sizing, ...patch } }, startedAt: at },
                ]);
                expect(await getLatestSizing(db as unknown as Db, { pricedOnly: true })).toBeNull();
            }
        });
    });

    it('getMrSignalDecisionsSince: execute rows with a signal action OR the detail.mr.signal marker (A10), oldest first', async () => {
        const since = new Date('2026-01-05T05:00:00Z');
        const rows = [{ id: 1, action: 'mr_buy' }];
        const db = createMockDb(rows);
        expect(await getMrSignalDecisionsSince(db as unknown as Db, since)).toEqual(rows);
        const query = new PgDialect().sqlToQuery(db._chain.where.mock.calls[0]![0]);
        expect(query.sql).toContain(`"cron_decisions"."cron_type" = $1`);
        expect(query.sql).toContain(`"cron_decisions"."created_at" >= $2`);
        expect(query.sql).toContain(`"cron_decisions"."action" in ($3, $4, $5)`);
        expect(query.sql).toContain(`"cron_decisions"."detail"->'mr'->>'signal' = 'true'`);
        expect(query.params[0]).toBe('execute');
        expect(MR_SIGNAL_ACTIONS).toEqual(['mr_buy', 'mr_skip_budget', 'mr_skip_breaker']);
    });

    it('hasTradeAuditCorrelation: true only when a row with that key exists', async () => {
        const db = createMockDb([{ id: 3 }]);
        expect(await hasTradeAuditCorrelation(db as unknown as Db, 'review-9')).toBe(true);
        expect(db._chain.where).toHaveBeenCalledWith(eq(tradeAudit.correlationId, 'review-9'));
        expect(await hasTradeAuditCorrelation(createMockDb([]) as unknown as Db, 'review-9')).toBe(
            false,
        );
    });

    describe('getSymbolsSoldSince (A1)', () => {
        it('unions closed positions, sold-trade symbols and non-terminal sell order symbols since a cutoff', async () => {
            const since = new Date('2026-01-05T05:00:00Z');
            const db = createMockDb([{ symbol: 'NVDA' }]);
            const result = await getSymbolsSoldSince(db as unknown as Db, since);
            expect(result).toEqual(new Set(['NVDA']));
            expect(db.selectDistinct).toHaveBeenCalledTimes(3);

            const closedQuery = new PgDialect().sqlToQuery(db._chain.where.mock.calls[0]![0]);
            expect(closedQuery.sql).toContain(`"positions"."closed_at" >= $1`);

            const tradesQuery = new PgDialect().sqlToQuery(db._chain.where.mock.calls[1]![0]);
            expect(tradesQuery.sql).toContain(`"trades"."side" = $1`);
            expect(tradesQuery.sql).toContain(`"trades"."executed_at" >= $2`);

            const orderQuery = new PgDialect().sqlToQuery(db._chain.where.mock.calls[2]![0]);
            expect(orderQuery.sql).toContain(`"order_tracking"."side" = $1`);
            expect(orderQuery.sql).toContain(`"order_tracking"."submitted_at" >= $2`);
            expect(orderQuery.sql).toContain(`NOT IN ('rejected', 'canceled')`);
        });

        it('returns an empty set when nothing sold', async () => {
            const db = createMockDb([]);
            expect(await getSymbolsSoldSince(db as unknown as Db, new Date())).toEqual(new Set());
        });
    });
});
