import { describe, it, expect, vi, beforeEach } from 'vitest';
import { checkConsistency, autoRecoverFilledOrders } from '../recovery';
import {
    insertTrade,
    openPosition,
    closePosition,
    reducePositionQuantity,
    averageIntoPosition,
    getOpenPositionBySymbol,
    updateOrderTracking,
} from '../queries';

vi.mock('../queries', () => ({
    insertTrade: vi.fn().mockResolvedValue([{ id: 1 }]),
    openPosition: vi.fn().mockResolvedValue([{ id: 1 }]),
    closePosition: vi.fn().mockResolvedValue(true),
    reducePositionQuantity: vi.fn().mockResolvedValue(true),
    averageIntoPosition: vi.fn().mockResolvedValue(undefined),
    getOpenPositionBySymbol: vi.fn().mockResolvedValue(null),
    updateOrderTracking: vi.fn().mockResolvedValue(undefined),
}));
// 분할은 실제 DB로 따로 본다(`api/__tests__/stock-splits.integration.test.ts`).
vi.mock('../stock-splits', () => ({ splitsAppliedSince: async () => [] }));

// Flatten a drizzle SQL template (captured from a mock .where() call) to its
// literal text — including bound column references like client_order_id /
// executed_at — so we can assert which WHERE branch was built.
function sqlText(arg: unknown): string {
    const chunks = (arg as { queryChunks?: unknown[] } | undefined)?.queryChunks ?? [];
    return chunks
        .map((c) => {
            const cv = (c as { value?: unknown }).value;
            if (Array.isArray(cv)) return cv.join('');
            // Column reference chunks expose their underlying name.
            const col = c as { name?: string };
            return typeof col.name === 'string' ? col.name : '';
        })
        .join(' ');
}

const mockInsertTrade = vi.mocked(insertTrade);
const mockOpenPosition = vi.mocked(openPosition);
const mockClosePosition = vi.mocked(closePosition);
const mockReducePositionQuantity = vi.mocked(reducePositionQuantity);
const mockAverageIntoPosition = vi.mocked(averageIntoPosition);
// `averageIntoPosition`은 이제 행이 실제로 갱신됐는지를 boolean으로 돌려준다 —
// false면 그 사이 포지션이 닫힌 것이라 복구가 롤백된다.
mockAverageIntoPosition.mockResolvedValue(true);
const mockGetOpenPositionBySymbol = vi.mocked(getOpenPositionBySymbol);
const mockUpdateOrderTracking = vi.mocked(updateOrderTracking);

describe('checkConsistency', () => {
    let mockDb: {
        select: ReturnType<typeof vi.fn>;
        from: ReturnType<typeof vi.fn>;
        where: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
        mockDb = {
            select: vi.fn(),
            from: vi.fn(),
            where: vi.fn(),
        };
        // Chain: db.select().from(table).where(condition)
        mockDb.select.mockReturnValue(mockDb);
        mockDb.from.mockReturnValue(mockDb);
        mockDb.where.mockResolvedValue([]);
    });

    it('returns empty report when no filled orders exist', async () => {
        const report = await checkConsistency(mockDb as any);

        expect(report).toEqual({
            filledOrdersWithoutTrades: 0,
            filledOrdersWithoutPositions: 0,
            openPositionsWithoutTrades: 0,
            alerts: [],
        });
    });

    it('detects filled orders without matching trades', async () => {
        const filledOrders = [
            {
                id: 1,
                idempotencyKey: 'exec-abc-AAPL-buy',
                symbol: 'AAPL',
                side: 'buy',
                submittedAt: new Date('2026-05-24T10:00:00Z'),
            },
            {
                id: 2,
                idempotencyKey: 'exec-def-TSLA-sell',
                symbol: 'TSLA',
                side: 'sell',
                submittedAt: new Date('2026-05-24T11:00:00Z'),
            },
        ];

        // First call returns filled orders, subsequent calls return no matching trades
        mockDb.where
            .mockResolvedValueOnce(filledOrders) // filled orders query
            .mockResolvedValueOnce([]) // AAPL: no matching trade
            .mockResolvedValueOnce([]); // TSLA: no matching trade

        const report = await checkConsistency(mockDb as any);

        expect(report.filledOrdersWithoutTrades).toBe(2);
        expect(report.alerts).toHaveLength(2);
        expect(report.alerts[0]).toContain('exec-abc-AAPL-buy');
        expect(report.alerts[0]).toContain('AAPL');
        expect(report.alerts[1]).toContain('exec-def-TSLA-sell');
        expect(report.alerts[1]).toContain('TSLA');
    });

    it('does not generate alert when filled order has matching trade', async () => {
        const filledOrders = [
            {
                id: 1,
                idempotencyKey: 'exec-abc-AAPL-buy',
                symbol: 'AAPL',
                side: 'buy',
                submittedAt: new Date('2026-05-24T10:00:00Z'),
            },
        ];

        mockDb.where
            .mockResolvedValueOnce(filledOrders) // filled orders query
            .mockResolvedValueOnce([{ id: 10, symbol: 'AAPL', side: 'buy' }]); // matching trade

        const report = await checkConsistency(mockDb as any);

        expect(report.filledOrdersWithoutTrades).toBe(0);
        expect(report.alerts).toHaveLength(0);
    });

    it('order WITH clientOrderId + matching trade by client_order_id → consistent', async () => {
        const filledOrders = [
            {
                id: 1,
                idempotencyKey: 'exec-abc-AAPL-buy',
                symbol: 'AAPL',
                side: 'buy',
                clientOrderId: 'uuid-co-1',
                submittedAt: new Date('2026-05-24T10:00:00Z'),
            },
        ];

        mockDb.where
            .mockResolvedValueOnce(filledOrders) // filled orders query
            .mockResolvedValueOnce([{ id: 10, clientOrderId: 'uuid-co-1' }]); // precise match

        const report = await checkConsistency(mockDb as any);

        expect(report.filledOrdersWithoutTrades).toBe(0);
        expect(report.alerts).toHaveLength(0);
        // The matching-trade query must use a precise client_order_id WHERE clause.
        const matchSql = sqlText(mockDb.where.mock.calls[1]?.[0]);
        expect(matchSql).toContain('client_order_id');
        expect(matchSql).not.toContain('executed_at');
    });

    it('order WITHOUT clientOrderId → falls back to loose symbol+side+executedAt match', async () => {
        const filledOrders = [
            {
                id: 2,
                idempotencyKey: 'exec-def-TSLA-sell',
                symbol: 'TSLA',
                side: 'sell',
                clientOrderId: null,
                broker: 'toss',
                submittedAt: new Date('2026-05-24T11:00:00Z'),
            },
        ];

        mockDb.where.mockResolvedValueOnce(filledOrders).mockResolvedValueOnce([{ id: 11 }]); // loose match found

        const report = await checkConsistency(mockDb as any);

        expect(report.filledOrdersWithoutTrades).toBe(0);
        const matchSql = sqlText(mockDb.where.mock.calls[1]?.[0]);
        expect(matchSql).toContain('executed_at');
        expect(matchSql).not.toContain('client_order_id');
    });

    it('handles mixed results: some with trades, some without', async () => {
        const filledOrders = [
            {
                id: 1,
                idempotencyKey: 'exec-abc-AAPL-buy',
                symbol: 'AAPL',
                side: 'buy',
                submittedAt: new Date('2026-05-24T10:00:00Z'),
            },
            {
                id: 2,
                idempotencyKey: 'exec-def-TSLA-sell',
                symbol: 'TSLA',
                side: 'sell',
                submittedAt: new Date('2026-05-24T11:00:00Z'),
            },
        ];

        mockDb.where
            .mockResolvedValueOnce(filledOrders) // filled orders query
            .mockResolvedValueOnce([{ id: 10, symbol: 'AAPL', side: 'buy' }]) // AAPL: has trade
            .mockResolvedValueOnce([]); // TSLA: no trade

        const report = await checkConsistency(mockDb as any);

        expect(report.filledOrdersWithoutTrades).toBe(1);
        expect(report.alerts).toHaveLength(1);
        expect(report.alerts[0]).toContain('TSLA');
    });
});

// ---------------------------------------------------------------------------
// autoRecoverFilledOrders
// ---------------------------------------------------------------------------

describe('autoRecoverFilledOrders', () => {
    function createChainableMockDb() {
        const limitFn = vi.fn().mockResolvedValue([]);
        const chain = {
            select: vi.fn(),
            from: vi.fn(),
            where: vi.fn(),
            limit: limitFn,
            transaction: vi.fn(),
        };
        chain.select.mockReturnValue(chain);
        chain.from.mockReturnValue(chain);
        chain.where.mockReturnValue(chain);
        return chain;
    }

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('returns 0 recovered when no filled orders exist', async () => {
        const mockDb = createChainableMockDb();
        // First .where() call (filled orders query) returns empty
        mockDb.where.mockResolvedValueOnce([]);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result).toEqual({ recovered: 0, failed: 0, details: [] });
        expect(mockDb.transaction).not.toHaveBeenCalled();
    });

    it('skips filled order that already has matching trade', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 1,
            idempotencyKey: 'exec-abc-AAPL-buy',
            symbol: 'AAPL',
            side: 'buy',
            quantity: 5,
            filledPrice: '150.00',
            submittedAt: new Date('2026-05-24T10:00:00Z'),
            resolvedAt: new Date('2026-05-24T10:01:00Z'),
            cronRunId: 'run-1',
        };

        // First .where() → filled orders, then matching trade exists
        mockDb.where.mockResolvedValueOnce([filledOrder]);
        // .limit(1) for matching trades query → returns a match
        mockDb.limit.mockResolvedValueOnce([{ id: 10, symbol: 'AAPL', side: 'buy' }]);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result).toEqual({ recovered: 0, failed: 0, details: [] });
        expect(mockDb.transaction).not.toHaveBeenCalled();
    });

    it('recovers filled buy order without trade: creates trade + opens position', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 1,
            idempotencyKey: 'exec-abc-AAPL-buy',
            symbol: 'AAPL',
            side: 'buy',
            quantity: 5,
            filledPrice: '150.00',
            submittedAt: new Date('2026-05-24T10:00:00Z'),
            resolvedAt: new Date('2026-05-24T10:01:00Z'),
            cronRunId: 'run-1',
        };

        // First .where() → filled orders
        mockDb.where.mockResolvedValueOnce([filledOrder]);
        // .limit(1) → no matching trade
        mockDb.limit.mockResolvedValueOnce([]);

        // Mock transaction to execute the callback
        mockDb.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
            await fn(mockDb);
        });

        // getOpenPositionBySymbol → null (no existing position)
        mockGetOpenPositionBySymbol.mockResolvedValueOnce(null as any);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(1);
        expect(result.failed).toBe(0);
        expect(result.details[0]).toContain('AAPL');
        expect(result.details[0]).toContain('자동 복구 완료');

        expect(mockInsertTrade).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                symbol: 'AAPL',
                side: 'buy',
                orderType: 'market',
                quantity: 5,
                price: 150,
                mode: 'auto',
                cronRunId: 'run-1',
            }),
        );
        expect(mockOpenPosition).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                symbol: 'AAPL',
                side: 'long',
                quantity: 5,
                avgPrice: 150,
            }),
        );
        expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
            expect.anything(),
            'exec-abc-AAPL-buy',
            expect.objectContaining({ status: 'recovered' }),
        );
    });

    it('recovers filled buy order: averages into existing position', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 1,
            idempotencyKey: 'exec-abc-AAPL-buy',
            symbol: 'AAPL',
            side: 'buy',
            quantity: 3,
            filledPrice: '160.00',
            submittedAt: new Date('2026-05-24T10:00:00Z'),
            resolvedAt: new Date('2026-05-24T10:01:00Z'),
            cronRunId: 'run-1',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]);
        mockDb.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
            await fn(mockDb);
        });

        // Existing open position
        mockGetOpenPositionBySymbol.mockResolvedValueOnce({
            id: 42,
            symbol: 'AAPL',
            quantity: 10,
            avgPrice: '150.00',
            status: 'open',
        } as any);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(1);
        expect(mockAverageIntoPosition).toHaveBeenCalledWith(expect.anything(), 42, 3, 160);
        expect(mockOpenPosition).not.toHaveBeenCalled();
    });

    it('recovers filled sell order: closes position when quantity matches', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 2,
            idempotencyKey: 'exec-def-TSLA-sell',
            symbol: 'TSLA',
            side: 'sell',
            quantity: 10,
            filledPrice: '250.00',
            submittedAt: new Date('2026-05-24T11:00:00Z'),
            resolvedAt: new Date('2026-05-24T11:01:00Z'),
            cronRunId: 'run-2',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]);
        mockDb.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
            await fn(mockDb);
        });

        mockGetOpenPositionBySymbol.mockResolvedValueOnce({
            id: 7,
            symbol: 'TSLA',
            quantity: 10,
            avgPrice: '200.00',
            status: 'open',
        } as any);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(1);
        expect(mockClosePosition).toHaveBeenCalledWith(expect.anything(), 7, 250);
        expect(mockReducePositionQuantity).not.toHaveBeenCalled();
    });

    it('recovers filled sell order: reduces position when partial sell', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 2,
            idempotencyKey: 'exec-def-TSLA-sell',
            symbol: 'TSLA',
            side: 'sell',
            quantity: 3,
            filledPrice: '250.00',
            submittedAt: new Date('2026-05-24T11:00:00Z'),
            resolvedAt: new Date('2026-05-24T11:01:00Z'),
            cronRunId: 'run-2',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]);
        mockDb.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
            await fn(mockDb);
        });

        mockGetOpenPositionBySymbol.mockResolvedValueOnce({
            id: 7,
            symbol: 'TSLA',
            quantity: 10,
            avgPrice: '200.00',
            status: 'open',
        } as any);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(1);
        expect(mockReducePositionQuantity).toHaveBeenCalledWith(expect.anything(), 7, 3);
        expect(mockClosePosition).not.toHaveBeenCalled();
    });

    it('주문 이후 새로 열린 포지션에는 매도 복구를 적용하지 않는다. 재진입분을 닫아버린다', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 2,
            idempotencyKey: 'exec-def-AAPL-sell',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 10,
            filledPrice: '250.00',
            submittedAt: new Date('2026-05-24T11:00:00Z'),
            resolvedAt: new Date('2026-05-24T11:01:00Z'),
            cronRunId: 'run-2',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]);
        mockDb.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
            await fn(mockDb);
        });

        // 오후에 새로 연 포지션 — 오전에 판 그 주식이 아니다.
        mockGetOpenPositionBySymbol.mockResolvedValueOnce({
            id: 9,
            symbol: 'AAPL',
            quantity: 5,
            avgPrice: '200.00',
            status: 'open',
            openedAt: new Date('2026-05-24T15:00:00Z'),
        } as any);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(0);
        expect(result.failed).toBe(1);
        // 종전에는 `10 >= 5`로 이 새 포지션을 닫아, 브로커엔 5주가 남고 장부에서만 사라졌다.
        expect(mockClosePosition).not.toHaveBeenCalled();
        expect(mockReducePositionQuantity).not.toHaveBeenCalled();
        expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
            expect.anything(),
            'exec-def-AAPL-sell',
            expect.objectContaining({ status: 'needs_review' }),
        );
    });

    it('주문보다 먼저 열린 포지션이면 정상 복구한다', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 2,
            idempotencyKey: 'exec-def-AAPL-sell',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 10,
            filledPrice: '250.00',
            submittedAt: new Date('2026-05-24T11:00:00Z'),
            resolvedAt: new Date('2026-05-24T11:01:00Z'),
            cronRunId: 'run-2',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]);
        mockDb.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
            await fn(mockDb);
        });

        mockGetOpenPositionBySymbol.mockResolvedValueOnce({
            id: 7,
            symbol: 'AAPL',
            quantity: 10,
            avgPrice: '200.00',
            status: 'open',
            openedAt: new Date('2026-05-24T09:30:00Z'),
        } as any);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(1);
        expect(mockClosePosition).toHaveBeenCalledWith(expect.anything(), 7, 250);
    });

    it('fails the recovery when the partial reduce matches no rows', async () => {
        // The position was looked up outside the transaction; if it moved in between,
        // the UPDATE matches nothing and the recovery must abort rather than book a
        // sell (with realized PnL) against an untouched position.
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 2,
            idempotencyKey: 'exec-def-TSLA-sell',
            symbol: 'TSLA',
            side: 'sell',
            quantity: 3,
            filledPrice: '250.00',
            submittedAt: new Date('2026-05-24T11:00:00Z'),
            resolvedAt: new Date('2026-05-24T11:01:00Z'),
            cronRunId: 'run-2',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]);
        mockDb.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
            await fn(mockDb);
        });
        mockGetOpenPositionBySymbol.mockResolvedValueOnce({
            id: 7,
            symbol: 'TSLA',
            quantity: 10,
            avgPrice: '200.00',
            status: 'open',
        } as any);
        mockReducePositionQuantity.mockResolvedValueOnce(false);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(0);
        expect(result.failed).toBe(1);
        expect(result.details[0]).toContain('자동 복구 실패');
        // L-1: a failed recovery is parked as needs_review so the 10-minute reconcile
        // retry (and its alert) does not repeat for 24 hours.
        expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
            expect.anything(),
            expect.any(String),
            expect.objectContaining({ status: 'needs_review' }),
        );
    });

    it('fails the recovery when the full close matches no rows', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 2,
            idempotencyKey: 'exec-def-TSLA-sell',
            symbol: 'TSLA',
            side: 'sell',
            quantity: 10,
            filledPrice: '250.00',
            submittedAt: new Date('2026-05-24T11:00:00Z'),
            resolvedAt: new Date('2026-05-24T11:01:00Z'),
            cronRunId: 'run-2',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]);
        mockDb.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
            await fn(mockDb);
        });
        mockGetOpenPositionBySymbol.mockResolvedValueOnce({
            id: 7,
            symbol: 'TSLA',
            quantity: 10,
            avgPrice: '200.00',
            status: 'open',
        } as any);
        mockClosePosition.mockResolvedValueOnce(false);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(0);
        expect(result.failed).toBe(1);
        // L-1: a failed recovery is parked as needs_review so the 10-minute reconcile
        // retry (and its alert) does not repeat for 24 hours.
        expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
            expect.anything(),
            expect.any(String),
            expect.objectContaining({ status: 'needs_review' }),
        );
    });

    it('fails when filledPrice is missing or zero', async () => {
        const mockDb = createChainableMockDb();
        const orderNoPrice = {
            id: 3,
            idempotencyKey: 'exec-ghi-MSFT-buy',
            symbol: 'MSFT',
            side: 'buy',
            quantity: 5,
            filledPrice: null,
            submittedAt: new Date('2026-05-24T12:00:00Z'),
            resolvedAt: new Date('2026-05-24T12:01:00Z'),
            cronRunId: 'run-3',
        };

        mockDb.where.mockResolvedValueOnce([orderNoPrice]);
        mockDb.limit.mockResolvedValueOnce([]);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(0);
        expect(result.failed).toBe(1);
        expect(result.details[0]).toContain('체결가 없어 자동 복구 불가');
        expect(result.details[0]).toContain('MSFT');
        expect(mockDb.transaction).not.toHaveBeenCalled();
    });

    it('fails when filledPrice is non-numeric (NaN): Number.isFinite guard', async () => {
        const mockDb = createChainableMockDb();
        const orderBadPrice = {
            id: 4,
            idempotencyKey: 'exec-nan-AAPL-buy',
            symbol: 'AAPL',
            side: 'buy',
            quantity: 2,
            filledPrice: 'abc', // Number('abc') === NaN — <= 0 alone would pass
            submittedAt: new Date('2026-05-24T13:00:00Z'),
            resolvedAt: new Date('2026-05-24T13:01:00Z'),
            cronRunId: 'run-4',
        };

        mockDb.where.mockResolvedValueOnce([orderBadPrice]);
        mockDb.limit.mockResolvedValueOnce([]);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(0);
        expect(result.failed).toBe(1);
        expect(result.details[0]).toContain('체결가 없어 자동 복구 불가');
        expect(result.details[0]).toContain('AAPL');
        expect(mockDb.transaction).not.toHaveBeenCalled();
    });

    it('sell with non-finite avgPrice: realizedPnl is undefined, still recovers trade', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 5,
            idempotencyKey: 'exec-nan-avg-TSLA-sell',
            symbol: 'TSLA',
            side: 'sell',
            quantity: 5,
            filledPrice: '200.00',
            clientOrderId: null,
            submittedAt: new Date('2026-05-24T14:00:00Z'),
            resolvedAt: new Date('2026-05-24T14:01:00Z'),
            cronRunId: 'run-5',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]);
        mockDb.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
            await fn(mockDb);
        });

        // avgPrice is corrupt — Number('bad') === NaN
        mockGetOpenPositionBySymbol.mockResolvedValueOnce({
            id: 9,
            symbol: 'TSLA',
            quantity: 5,
            avgPrice: 'bad',
            status: 'open',
        } as any);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(1);
        // realizedPnl must NOT be a NaN value — guard must suppress it to undefined
        expect(mockInsertTrade).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({ realizedPnl: undefined }),
        );
    });

    it('increments failed count when DB transaction throws', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 1,
            idempotencyKey: 'exec-abc-AAPL-buy',
            symbol: 'AAPL',
            side: 'buy',
            quantity: 5,
            filledPrice: '150.00',
            submittedAt: new Date('2026-05-24T10:00:00Z'),
            resolvedAt: new Date('2026-05-24T10:01:00Z'),
            cronRunId: 'run-1',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]);

        // getOpenPositionBySymbol called before transaction
        mockGetOpenPositionBySymbol.mockResolvedValueOnce(null as any);

        // Transaction fails
        mockDb.transaction.mockRejectedValueOnce(new Error('DB connection lost'));

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(0);
        expect(result.failed).toBe(1);
        expect(result.details[0]).toContain('자동 복구 실패');
        expect(result.details[0]).toContain('DB connection lost');
        // L-1: a failed recovery is parked as needs_review so the 10-minute reconcile
        // retry (and its alert) does not repeat for 24 hours.
        expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
            expect.anything(),
            expect.any(String),
            expect.objectContaining({ status: 'needs_review' }),
        );
    });

    it('recovers sell order but warns when no open position exists', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 1,
            idempotencyKey: 'exec-abc-AAPL-sell',
            symbol: 'AAPL',
            side: 'sell',
            quantity: 5,
            filledPrice: '195.00',
            submittedAt: new Date('2026-05-24T10:00:00Z'),
            resolvedAt: new Date('2026-05-24T10:01:00Z'),
            cronRunId: 'run-1',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]);

        // No open position exists
        mockGetOpenPositionBySymbol.mockResolvedValueOnce(null as any);

        // Transaction succeeds (trade inserted, no position change)
        mockDb.transaction.mockImplementationOnce(async (fn: any) => fn(mockDb));

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(1);
        expect(result.failed).toBe(0);
        // Should have trade creation
        expect(mockInsertTrade).toHaveBeenCalled();
        // Should NOT have position close/reduce (no position)
        expect(mockClosePosition).not.toHaveBeenCalled();
        expect(mockReducePositionQuantity).not.toHaveBeenCalled();
        // Should have warning in details
        const warning = result.details.find((d) => d.includes('열린 포지션 없음'));
        expect(warning).toBeDefined();
        expect(warning).toContain('AAPL');
        expect(warning).toContain('브로커 확인 필요');
        // Should still be marked recovered
        expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
            mockDb,
            'exec-abc-AAPL-sell',
            expect.objectContaining({ status: 'recovered' }),
        );
    });

    it('order WITH clientOrderId + matching trade (precise) → skips, no double-book', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 1,
            idempotencyKey: 'exec-abc-AAPL-buy',
            symbol: 'AAPL',
            side: 'buy',
            quantity: 5,
            filledPrice: '150.00',
            clientOrderId: 'uuid-co-precise',
            submittedAt: new Date('2026-05-24T10:00:00Z'),
            resolvedAt: new Date('2026-05-24T10:01:00Z'),
            cronRunId: 'run-1',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        // precise client_order_id match found
        mockDb.limit.mockResolvedValueOnce([{ id: 10, clientOrderId: 'uuid-co-precise' }]);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result).toEqual({ recovered: 0, failed: 0, details: [] });
        expect(mockDb.transaction).not.toHaveBeenCalled();
        expect(mockInsertTrade).not.toHaveBeenCalled();
        // matching-trade pre-check used the precise client_order_id branch
        const matchSql = sqlText(mockDb.where.mock.calls[1]?.[0]);
        expect(matchSql).toContain('client_order_id');
        expect(matchSql).not.toContain('executed_at');
    });

    it('order WITH clientOrderId + NO match → books trade carrying clientOrderId + realizedPnl (sell)', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 2,
            idempotencyKey: 'exec-def-TSLA-sell',
            symbol: 'TSLA',
            side: 'sell',
            quantity: 10,
            filledPrice: '250.00',
            clientOrderId: 'uuid-co-sell',
            submittedAt: new Date('2026-05-24T11:00:00Z'),
            resolvedAt: new Date('2026-05-24T11:01:00Z'),
            cronRunId: 'run-2',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]); // no precise match
        mockDb.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
            await fn(mockDb);
        });

        // open long position @ 200 → realizedPnl = (250 - 200) * 10 = 500
        mockGetOpenPositionBySymbol.mockResolvedValueOnce({
            id: 7,
            symbol: 'TSLA',
            quantity: 10,
            avgPrice: '200.00',
            status: 'open',
        } as any);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(1);
        expect(mockInsertTrade).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                symbol: 'TSLA',
                side: 'sell',
                clientOrderId: 'uuid-co-sell',
                realizedPnl: 500,
            }),
        );
        expect(mockClosePosition).toHaveBeenCalledWith(expect.anything(), 7, 250);
        // pre-check used precise branch
        const matchSql = sqlText(mockDb.where.mock.calls[1]?.[0]);
        expect(matchSql).toContain('client_order_id');
    });

    it('recovered buy carries clientOrderId but no realizedPnl', async () => {
        const mockDb = createChainableMockDb();
        const filledOrder = {
            id: 3,
            idempotencyKey: 'exec-ghi-MSFT-buy',
            symbol: 'MSFT',
            side: 'buy',
            quantity: 4,
            filledPrice: '300.00',
            clientOrderId: 'uuid-co-buy',
            submittedAt: new Date('2026-05-24T12:00:00Z'),
            resolvedAt: new Date('2026-05-24T12:01:00Z'),
            cronRunId: 'run-3',
        };

        mockDb.where.mockResolvedValueOnce([filledOrder]);
        mockDb.limit.mockResolvedValueOnce([]);
        mockDb.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<void>) => {
            await fn(mockDb);
        });
        mockGetOpenPositionBySymbol.mockResolvedValueOnce(null as any);

        const result = await autoRecoverFilledOrders(mockDb as any);

        expect(result.recovered).toBe(1);
        expect(mockInsertTrade).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                side: 'buy',
                clientOrderId: 'uuid-co-buy',
                realizedPnl: undefined,
            }),
        );
    });
});
