import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GET as handler } from '../reconcile';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockVerifyCronSecret = vi.fn<(req: Request) => boolean>();
vi.mock('../../_lib/cron-auth', () => ({
    verifyCronSecret: (...args: [Request]) => mockVerifyCronSecret(...args),
}));

const mockGetDb = vi.fn();
vi.mock('../../_lib/db', () => ({
    getDb: () => mockGetDb(),
}));

const mockAcquireLockDetailed = vi.fn(async (...args: unknown[]) => {
    const token = await mockAcquireLock(...(args as []));
    return token ? { token } : { token: null, reason: 'contended' };
});
const mockAcquireLock = vi.fn<() => Promise<string | null>>();
const mockReleaseLock = vi.fn<() => Promise<void>>();
const mockClaimOnce = vi.fn();
vi.mock('../../../lib/lock', () => ({
    acquireLock: (...args: unknown[]) => mockAcquireLock(...(args as [])),
    // 경합/장애 구분 버전. 기본 구현은 기존 mock을 재사용하고 null이면 경합으로 본다.
    // 장애(Redis down) 경로는 이 mock을 직접 덮는 테스트가 검증한다.
    acquireLockDetailed: (...args: unknown[]) => mockAcquireLockDetailed(...(args as [])),
    releaseLock: (...args: unknown[]) => mockReleaseLock(...(args as [])),
    claimOnce: (...args: unknown[]) => mockClaimOnce(...args),
}));

const mockGetPendingSubmittedOrders = vi.fn();
const mockUpdateOrderTracking = vi.fn();
const mockGetOpenPositions = vi.fn();
const mockGetUnbookedBotQuantities = vi.fn();
const mockGetConfigValue = vi.fn();
const mockGetNotificationConfig = vi.fn();
const mockEnqueueNotification = vi.fn();
const mockStartCronRun = vi.fn();
const mockFinishCronRun = vi.fn();
const mockFinalizeStaleCronRuns = vi.fn();
const mockInsertCronDecisions = vi.fn();
vi.mock('../../../lib/db/queries', () => ({
    getPendingSubmittedOrders: (...args: unknown[]) => mockGetPendingSubmittedOrders(...args),
    updateOrderTracking: (...args: unknown[]) => mockUpdateOrderTracking(...args),
    getOpenPositions: (...args: unknown[]) => mockGetOpenPositions(...args),
    getUnbookedBotQuantities: (...args: unknown[]) => mockGetUnbookedBotQuantities(...args),
    getConfigValue: (...args: unknown[]) => mockGetConfigValue(...args),
    getNotificationConfig: (...args: unknown[]) => mockGetNotificationConfig(...args),
    enqueueNotification: (...args: unknown[]) => mockEnqueueNotification(...args),
    startCronRun: (...args: unknown[]) => mockStartCronRun(...args),
    finishCronRun: (...args: unknown[]) => mockFinishCronRun(...args),
    finalizeStaleCronRuns: (...args: unknown[]) => mockFinalizeStaleCronRuns(...args),
    insertCronDecisions: (...args: unknown[]) => mockInsertCronDecisions(...args),
    getTrackedTossOrderIds: (...args: unknown[]) => mockGetTrackedTossOrderIds(...args),
}));
const mockGetTrackedTossOrderIds = vi.fn();

const mockManualNet = vi.fn();
const mockManualBrokerIds = vi.fn();
const mockRefreshManualOrders = vi.fn();
vi.mock('../../../lib/db/manual-orders', () => ({
    getManualNetBySymbol: () => mockManualNet() ?? Promise.resolve(new Map()),
    getManualBrokerOrderIds: (...args: unknown[]) =>
        mockManualBrokerIds(...args) ?? Promise.resolve(new Set()),
}));
vi.mock('../../_lib/manual-orders', () => ({
    refreshManualOrders: (...args: unknown[]) =>
        mockRefreshManualOrders(...args) ?? Promise.resolve(),
    claimsSince: () => new Date(Date.now() - 7 * 86_400_000),
}));
// 분할은 실제 DB로 따로 본다(`api/__tests__/stock-splits.integration.test.ts`).
vi.mock('../../_lib/stock-splits', () => ({ settleSplitsByHoldings: async () => new Set() }));
// 증권사 앱에서 판 주식도(`api/__tests__/outside-sales.integration.test.ts`).
vi.mock('../../_lib/outside-sales', () => ({
    hasManualStake: async () => false,
    settleOutsideSales: async () => ({ lines: [], held: {} }),
    kstDate: (d: Date) => new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 10),
}));

const mockGetOrder = vi.fn();
const mockListBrokerOrders = vi.fn();
vi.mock('../../../lib/trading/orders', () => ({
    getOrder: (...args: unknown[]) => mockGetOrder(...args),
    listBrokerOrders: (...args: unknown[]) => mockListBrokerOrders(...args),
}));

const mockCancelOrder = vi.fn();
const mockGetHoldings = vi.fn();
vi.mock('../../../lib/trading/account', () => ({
    cancelOrder: (...args: unknown[]) => mockCancelOrder(...args),
    getHoldings: (...args: unknown[]) => mockGetHoldings(...args),
}));

const mockSendTradeExecutedEmail = vi.fn();
const mockSendErrorEmail = vi.fn();
vi.mock('../../../lib/notification/email', () => ({
    sendTradeExecutedEmail: (...args: unknown[]) => mockSendTradeExecutedEmail(...args),
    sendErrorEmail: (...args: unknown[]) => mockSendErrorEmail(...args),
}));

// Quiet-hours is always off in tests so dispatcher uses the immediate-send path.
vi.mock('../../../lib/notification/quiet-hours', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../lib/notification/quiet-hours')>()),
    isQuietHours: (...args: unknown[]) => mockIsQuietHours(...args),
}));
const mockIsQuietHours = vi.fn((..._args: unknown[]) => false);

const mockCheckConsistency = vi.fn();
const mockAutoRecoverFilledOrders = vi.fn();
vi.mock('../../../lib/db/recovery', () => ({
    checkConsistency: (...args: unknown[]) => mockCheckConsistency(...args),
    autoRecoverFilledOrders: (...args: unknown[]) => mockAutoRecoverFilledOrders(...args),
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const fakeDb = { fake: 'db' };

function makeRequest(authorized: boolean): Request {
    const headers = new Headers();
    if (authorized) {
        headers.set('authorization', 'Bearer test-secret');
    }
    return new Request('https://example.com/api/cron/reconcile', { headers });
}

function setupDefaults() {
    mockListBrokerOrders.mockResolvedValue([]);
    mockGetTrackedTossOrderIds.mockResolvedValue(new Set());
    mockGetDb.mockReturnValue(fakeDb);
    mockVerifyCronSecret.mockReturnValue(true);
    mockAcquireLock.mockResolvedValue('test-lock-token');
    mockReleaseLock.mockResolvedValue(undefined);
    mockGetPendingSubmittedOrders.mockResolvedValue([]);
    mockUpdateOrderTracking.mockResolvedValue([]);
    mockSendTradeExecutedEmail.mockResolvedValue(undefined);
    mockSendErrorEmail.mockResolvedValue(undefined);
    mockEnqueueNotification.mockResolvedValue([]);
    mockAutoRecoverFilledOrders.mockResolvedValue({
        recovered: 0,
        failed: 0,
        details: [],
    });
    mockCheckConsistency.mockResolvedValue({
        filledOrdersWithoutTrades: 0,
        filledOrdersWithoutPositions: 0,
        openPositionsWithoutTrades: 0,
        alerts: [],
    });
    mockGetOpenPositions.mockResolvedValue([]);
    mockGetUnbookedBotQuantities.mockResolvedValue(new Map());
    mockClaimOnce.mockResolvedValue(true);
    mockGetOrder.mockResolvedValue(null);
    mockCancelOrder.mockResolvedValue(undefined);
    mockGetHoldings.mockResolvedValue([]);
    // Default to 'auto' so existing holdings tests exercise the real broker path.
    mockGetConfigValue.mockResolvedValue('auto');
    // Default: email enabled with 'error' event so existing alert assertions fire.
    mockGetNotificationConfig.mockResolvedValue([
        { channel: 'email', enabled: true, target: 'test@example.com', events: ['error'] },
    ]);
    mockStartCronRun.mockResolvedValue(undefined);
    mockFinishCronRun.mockResolvedValue(undefined);
    mockFinalizeStaleCronRuns.mockResolvedValue(undefined);
    mockInsertCronDecisions.mockResolvedValue(undefined);
}

/** Order submitted 90 min ago (> 30 min timeout window). */
function oldOrderWith(overrides: Record<string, unknown> = {}) {
    return {
        id: 1,
        idempotencyKey: 'exec-abc-AAPL-buy',
        symbol: 'AAPL',
        side: 'buy',
        quantity: 10,
        tossOrderId: 'toss-1',
        submittedAt: new Date('2026-05-26T13:00:00.000Z'),
        ...overrides,
    };
}

/** Order submitted 10 min ago (within the 30 min window). */
function recentOrderWith(overrides: Record<string, unknown> = {}) {
    return {
        id: 2,
        idempotencyKey: 'exec-def-AAPL-buy',
        symbol: 'AAPL',
        side: 'buy',
        quantity: 10,
        tossOrderId: 'toss-2',
        submittedAt: new Date('2026-05-26T14:20:00.000Z'),
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('reconcile cron handler', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        // 2026-05-26(화)는 거래일이다. 종전 픽스처의 2026-05-24는 **일요일**이라,
        // 보유 비교가 "휴장일 + 처리할 주문 없음"에 걸려 건너뛰어진다.
        vi.setSystemTime(new Date('2026-05-26T14:30:00.000Z'));
        setupDefaults();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.resetAllMocks();
        vi.restoreAllMocks();
    });

    // -----------------------------------------------------------------------
    // Auth
    // -----------------------------------------------------------------------

    describe('auth', () => {
        it('returns 401 when cron secret is invalid', async () => {
            mockVerifyCronSecret.mockReturnValue(false);

            const res = await handler(makeRequest(false));

            expect(res.status).toBe(401);
            expect(await res.text()).toBe('Unauthorized');
            expect(mockGetPendingSubmittedOrders).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // Distributed lock
    // -----------------------------------------------------------------------

    describe('distributed lock', () => {
        it('returns skipped response when lock cannot be acquired', async () => {
            mockAcquireLock.mockResolvedValue(null);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(body).toEqual({ skipped: true, reason: 'locked' });
            expect(mockGetPendingSubmittedOrders).not.toHaveBeenCalled();
        });

        it('acquires lock with 780s TTL (< maxDuration 800s)', async () => {
            await handler(makeRequest(true));

            expect(mockAcquireLock).toHaveBeenCalledWith('cron:reconcile:lock:toss', 780);
        });

        it('releases lock after successful execution', async () => {
            await handler(makeRequest(true));

            expect(mockReleaseLock).toHaveBeenCalledWith(
                'cron:reconcile:lock:toss',
                'test-lock-token',
            );
        });

        it('releases lock even when handler throws', async () => {
            mockGetPendingSubmittedOrders.mockRejectedValue(new Error('DB error'));

            await expect(handler(makeRequest(true))).rejects.toThrow('DB error');

            expect(mockReleaseLock).toHaveBeenCalledWith(
                'cron:reconcile:lock:toss',
                'test-lock-token',
            );
        });
    });

    // -----------------------------------------------------------------------
    // Empty submitted orders
    // -----------------------------------------------------------------------

    describe('empty submitted orders', () => {
        it('returns empty results when no submitted orders exist', async () => {
            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(body.processed).toBe(0);
            expect(body.results).toEqual([]);
            expect(mockUpdateOrderTracking).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // Timeout processing
    // -----------------------------------------------------------------------

    describe('timeout processing', () => {
        it('marks orders older than 30 minutes as timeout', async () => {
            const oldOrder = {
                id: 1,
                idempotencyKey: 'exec-abc-AAPL-buy',
                symbol: 'AAPL',
                side: 'buy',
                quantity: 10,
                submittedAt: new Date('2026-05-26T13:00:00.000Z'), // 90 min ago
            };
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrder]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(fakeDb, 'exec-abc-AAPL-buy', {
                status: 'timeout',
                resolvedAt: expect.any(Date),
            });
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'timeout' }]);
        });

        it('sends standard alert email for buy order timeout', async () => {
            const oldBuyOrder = {
                id: 1,
                idempotencyKey: 'exec-abc-AAPL-buy',
                symbol: 'AAPL',
                side: 'buy',
                quantity: 5,
                submittedAt: new Date('2026-05-26T13:00:00.000Z'),
            };
            mockGetPendingSubmittedOrders.mockResolvedValue([oldBuyOrder]);

            await handler(makeRequest(true));

            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '미체결 주문 타임아웃: AAPL',
                expect.stringContaining('수동 확인이 필요합니다'),
                'test@example.com',
            );
        });

        it('sends urgent alert email for sell order timeout', async () => {
            const oldSellOrder = {
                id: 2,
                idempotencyKey: 'exec-def-TSLA-sell',
                symbol: 'TSLA',
                side: 'sell',
                quantity: 10,
                submittedAt: new Date('2026-05-26T13:00:00.000Z'),
            };
            mockGetPendingSubmittedOrders.mockResolvedValue([oldSellOrder]);

            await handler(makeRequest(true));

            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '[긴급] 매도 주문 타임아웃: TSLA',
                expect.stringContaining('브로커에 포지션이 남아 있을 수 있습니다'),
                'test@example.com',
            );
        });

        it('still marks the order timeout but skips the alert email when email is disabled', async () => {
            mockGetNotificationConfig.mockResolvedValue([
                { channel: 'email', enabled: false, target: 't@e.com', events: ['error'] },
            ]);
            const oldSellOrder = {
                id: 2,
                idempotencyKey: 'exec-def-TSLA-sell',
                symbol: 'TSLA',
                side: 'sell',
                quantity: 10,
                submittedAt: new Date('2026-05-26T13:00:00.000Z'),
            };
            mockGetPendingSubmittedOrders.mockResolvedValue([oldSellOrder]);

            await handler(makeRequest(true));

            // Order status transition still happens — only the email is suppressed.
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'exec-def-TSLA-sell',
                expect.objectContaining({ status: 'timeout' }),
            );
            expect(mockSendErrorEmail).not.toHaveBeenCalled();
        });

        it('skips the alert email when the error event is not selected', async () => {
            mockGetNotificationConfig.mockResolvedValue([
                { channel: 'email', enabled: true, target: 't@e.com', events: ['trade_executed'] },
            ]);
            const oldSellOrder = {
                id: 2,
                idempotencyKey: 'exec-def-TSLA-sell',
                symbol: 'TSLA',
                side: 'sell',
                quantity: 10,
                submittedAt: new Date('2026-05-26T13:00:00.000Z'),
            };
            mockGetPendingSubmittedOrders.mockResolvedValue([oldSellOrder]);

            await handler(makeRequest(true));

            expect(mockSendErrorEmail).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // Within-window waiting
    // -----------------------------------------------------------------------

    describe('within-window waiting', () => {
        it('marks recent orders as waiting without updating status', async () => {
            const recentOrder = {
                id: 3,
                idempotencyKey: 'exec-ghi-MSFT-buy',
                symbol: 'MSFT',
                side: 'buy',
                quantity: 3,
                submittedAt: new Date('2026-05-26T14:20:00.000Z'), // 10 min ago
            };
            mockGetPendingSubmittedOrders.mockResolvedValue([recentOrder]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockUpdateOrderTracking).not.toHaveBeenCalled();
            expect(mockSendErrorEmail).not.toHaveBeenCalled();
            expect(body.results).toEqual([{ id: 3, symbol: 'MSFT', action: 'waiting' }]);
        });
    });

    // -----------------------------------------------------------------------
    // Email alert error handling
    // -----------------------------------------------------------------------

    describe('email alert error handling', () => {
        it('does not crash when email send fails', async () => {
            const oldOrder = {
                id: 1,
                idempotencyKey: 'exec-abc-AAPL-buy',
                symbol: 'AAPL',
                side: 'buy',
                quantity: 10,
                submittedAt: new Date('2026-05-26T13:00:00.000Z'),
            };
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrder]);
            mockSendErrorEmail.mockRejectedValue(new Error('Email service down'));

            const res = await handler(makeRequest(true));
            const body = await res.json();

            // Should still succeed with results
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'timeout' }]);
            expect(mockListBrokerOrders).toHaveBeenCalledWith('AAPL', '2026-05-26', '2026-05-26');
        });
    });

    describe('no broker id: find the order in the broker list before closing it out', () => {
        const brokerOrder = (o: Record<string, unknown> = {}) => ({
            orderId: 'toss-found',
            symbol: 'AAPL',
            side: 'SELL',
            quantity: 10,
            status: 'FILLED',
            orderedAt: new Date('2026-05-26T13:00:20.000Z'),
            ...o,
        });
        const sellNoId = () => oldOrderWith({ tossOrderId: null, side: 'sell' });

        it('one matching broker order → adopt its id (status submitted), no timeout', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([sellNoId()]);
            mockListBrokerOrders.mockResolvedValue([
                brokerOrder(),
                brokerOrder({ orderId: 'other-side', side: 'BUY' }),
                brokerOrder({ orderId: 'other-qty', quantity: 3 }),
                brokerOrder({ orderId: 'too-late', orderedAt: new Date('2026-05-26T13:20:00Z') }),
                brokerOrder({ orderId: 'too-early', orderedAt: new Date('2026-05-26T12:50:00Z') }),
            ]);
            const body = await (await handler(makeRequest(true))).json();
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(fakeDb, 'exec-abc-AAPL-buy', {
                status: 'submitted',
                tossOrderId: 'toss-found',
            });
            expect(mockUpdateOrderTracking).not.toHaveBeenCalledWith(
                fakeDb,
                expect.anything(),
                expect.objectContaining({ status: 'timeout' }),
            );
            expect(body.results[0]).toMatchObject({ action: 'adopted_broker_order' });
        });

        it('a broker order already tracked by another row is not adopted → timeout', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([sellNoId()]);
            mockListBrokerOrders.mockResolvedValue([brokerOrder()]);
            mockGetTrackedTossOrderIds.mockResolvedValue(new Set(['toss-found']));
            const body = await (await handler(makeRequest(true))).json();
            expect(body.results[0]).toMatchObject({ action: 'timeout' });
        });

        it('운영자의 수동 주문은 봇 주문에 붙이지 않는다 → timeout', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([sellNoId()]);
            mockListBrokerOrders.mockResolvedValue([brokerOrder()]);
            mockManualBrokerIds.mockResolvedValueOnce(new Set(['toss-found']));
            const body = await (await handler(makeRequest(true))).json();
            expect(body.results[0]).toMatchObject({ action: 'timeout' });
        });

        it('several matches → needs_review with a mail, nothing adopted', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([sellNoId()]);
            mockListBrokerOrders.mockResolvedValue([brokerOrder(), brokerOrder({ orderId: 'b2' })]);
            const body = await (await handler(makeRequest(true))).json();
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'exec-abc-AAPL-buy',
                expect.objectContaining({ status: 'needs_review' }),
            );
            expect(body.results[0]).toMatchObject({ action: 'needs_review' });
            expect(mockSendErrorEmail).toHaveBeenCalled();
        });

        it('broker list failure keeps the row in flight (no timeout) and mails', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([sellNoId()]);
            mockListBrokerOrders.mockRejectedValue(new Error('toss 503'));
            const body = await (await handler(makeRequest(true))).json();
            expect(mockUpdateOrderTracking).not.toHaveBeenCalled();
            expect(body.results[0]).toMatchObject({ action: 'broker_lookup_failed' });
            expect(mockSendErrorEmail).toHaveBeenCalled();
        });

        it('broker list failure past the 6h limit → needs_review', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([
                oldOrderWith({
                    tossOrderId: null,
                    side: 'sell',
                    submittedAt: new Date('2026-05-26T07:00:00.000Z'),
                }),
            ]);
            mockListBrokerOrders.mockRejectedValue(new Error('toss 503'));
            const body = await (await handler(makeRequest(true))).json();
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'exec-abc-AAPL-buy',
                expect.objectContaining({ status: 'needs_review' }),
            );
            expect(body.results[0]).toMatchObject({ action: 'needs_review' });
        });
    });

    // -----------------------------------------------------------------------
    // DB consistency check
    // -----------------------------------------------------------------------

    describe('DB consistency check', () => {
        it('sends alert email when consistency issues are found', async () => {
            mockCheckConsistency.mockResolvedValue({
                filledOrdersWithoutTrades: 1,
                filledOrdersWithoutPositions: 0,
                openPositionsWithoutTrades: 0,
                alerts: ['Filled order exec-abc (AAPL buy) has no matching trade'],
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                'DB 정합성 경고 (1건)',
                'Filled order exec-abc (AAPL buy) has no matching trade',
                'test@example.com',
            );
            expect(body.consistency).toEqual({
                filledOrdersWithoutTrades: 1,
                alertCount: 1,
            });
        });

        it('does not send alert email when no consistency issues', async () => {
            const res = await handler(makeRequest(true));
            const body = await res.json();

            // sendErrorEmail should not be called for consistency (only for timeouts)
            expect(mockSendErrorEmail).not.toHaveBeenCalled();
            expect(body.consistency).toEqual({
                filledOrdersWithoutTrades: 0,
                alertCount: 0,
            });
        });

        it('includes consistency data in response', async () => {
            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(body).toHaveProperty('consistency');
            expect(body.consistency).toEqual({
                filledOrdersWithoutTrades: 0,
                alertCount: 0,
            });
        });
    });

    // -----------------------------------------------------------------------
    // Mixed orders (timeout + waiting)
    // -----------------------------------------------------------------------

    describe('mixed orders', () => {
        it('handles a mix of timed-out and waiting orders', async () => {
            const orders = [
                {
                    id: 1,
                    idempotencyKey: 'exec-old-AAPL-buy',
                    symbol: 'AAPL',
                    side: 'buy',
                    quantity: 5,
                    submittedAt: new Date('2026-05-26T12:00:00.000Z'), // 150 min ago
                },
                {
                    id: 2,
                    idempotencyKey: 'exec-new-TSLA-buy',
                    symbol: 'TSLA',
                    side: 'buy',
                    quantity: 3,
                    submittedAt: new Date('2026-05-26T14:25:00.000Z'), // 5 min ago
                },
            ];
            mockGetPendingSubmittedOrders.mockResolvedValue(orders);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(body.processed).toBe(2);
            expect(body.results).toEqual([
                { id: 1, symbol: 'AAPL', action: 'timeout' },
                { id: 2, symbol: 'TSLA', action: 'waiting' },
            ]);
            expect(mockUpdateOrderTracking).toHaveBeenCalledTimes(1);
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'exec-old-AAPL-buy',
                expect.objectContaining({ status: 'timeout' }),
            );
        });
    });

    // -----------------------------------------------------------------------
    // Broker resolution via getOrder
    // -----------------------------------------------------------------------

    describe('broker resolution', () => {
        it('FILLED clean full fill (filledQuantity == order.quantity) → marks tracking filled, action resolved_filled', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith()]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'FILLED',
                filledQuantity: 10,
                avgFilledPrice: 187.5,
                canceledAt: null,
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockGetOrder).toHaveBeenCalledWith('toss-1');
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(fakeDb, 'exec-abc-AAPL-buy', {
                status: 'filled',
                filledPrice: 187.5,
                resolvedAt: expect.any(Date),
            });
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'resolved_filled' }]);
            expect(mockCancelOrder).not.toHaveBeenCalled();
            expect(mockSendErrorEmail).not.toHaveBeenCalled();
        });

        it('FILLED but filledQuantity != order.quantity → needs_review + email, NOT filled', async () => {
            // Policy: broker FILLED but actual fill (8) != tracked intended integer qty (10)
            // ⇒ do NOT mark filled (autoRecover books integer order.quantity). needs_review.
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith({ quantity: 10 })]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'FILLED',
                filledQuantity: 8,
                avgFilledPrice: 187.5,
                canceledAt: null,
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(fakeDb, 'exec-abc-AAPL-buy', {
                status: 'needs_review',
                filledPrice: 187.5,
                resolvedAt: expect.any(Date),
            });
            expect(mockUpdateOrderTracking).not.toHaveBeenCalledWith(
                fakeDb,
                'exec-abc-AAPL-buy',
                expect.objectContaining({ status: 'filled' }),
            );
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '체결 수동확인 필요: AAPL',
                expect.stringContaining('체결수량(8)이 의도수량(10)'),
                'test@example.com',
            );
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'needs_review' }]);
        });

        it('FILLED with fractional filledQuantity → needs_review, NOT filled', async () => {
            // Policy: fractional fill ⇒ needs_review (integer column corruption guard).
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith({ quantity: 10 })]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'FILLED',
                filledQuantity: 9.5,
                avgFilledPrice: 187.5,
                canceledAt: null,
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'exec-abc-AAPL-buy',
                expect.objectContaining({ status: 'needs_review' }),
            );
            expect(mockUpdateOrderTracking).not.toHaveBeenCalledWith(
                fakeDb,
                'exec-abc-AAPL-buy',
                expect.objectContaining({ status: 'filled' }),
            );
            expect(mockSendErrorEmail).toHaveBeenCalled();
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'needs_review' }]);
        });

        it('FILLED with missing avgFilledPrice → needs_review, NOT filled', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith({ quantity: 10 })]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'FILLED',
                filledQuantity: 10,
                avgFilledPrice: null,
                canceledAt: null,
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'exec-abc-AAPL-buy',
                expect.objectContaining({ status: 'needs_review' }),
            );
            expect(mockUpdateOrderTracking).not.toHaveBeenCalledWith(
                fakeDb,
                'exec-abc-AAPL-buy',
                expect.objectContaining({ status: 'filled' }),
            );
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'needs_review' }]);
        });

        it('REJECTED → marks tracking rejected', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith()]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'REJECTED',
                filledQuantity: 0,
                avgFilledPrice: null,
                canceledAt: null,
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(fakeDb, 'exec-abc-AAPL-buy', {
                status: 'rejected',
                resolvedAt: expect.any(Date),
            });
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'resolved_rejected' }]);
        });

        it('CANCELED with filledQuantity 0 → marks tracking canceled', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith()]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'CANCELED',
                filledQuantity: 0,
                avgFilledPrice: null,
                canceledAt: '2026-05-26T13:05:00.000Z',
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(fakeDb, 'exec-abc-AAPL-buy', {
                status: 'canceled',
                resolvedAt: expect.any(Date),
            });
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'resolved_canceled' }]);
            expect(mockSendErrorEmail).not.toHaveBeenCalled();
        });

        it('CANCELED with filledQuantity > 0 → needs_review + email, NO auto-book', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith({ side: 'sell' })]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'CANCELED',
                filledQuantity: 4,
                avgFilledPrice: 190.25,
                canceledAt: '2026-05-26T13:05:00.000Z',
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(fakeDb, 'exec-abc-AAPL-buy', {
                status: 'needs_review',
                resolvedAt: expect.any(Date),
            });
            // NOT marked 'filled' → autoRecover never books it.
            expect(mockUpdateOrderTracking).not.toHaveBeenCalledWith(
                fakeDb,
                'exec-abc-AAPL-buy',
                expect.objectContaining({ status: 'filled' }),
            );
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '부분체결 후 취소, 수동 확인: AAPL',
                expect.stringContaining('4주 부분체결 후 취소됨'),
                'test@example.com',
            );
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'needs_review' }]);
        });

        it('PARTIAL_FILLED within window → waiting_partial, no cancel, no booking', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([recentOrderWith()]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-2',
                status: 'PARTIAL_FILLED',
                filledQuantity: 3,
                avgFilledPrice: 188.0,
                canceledAt: null,
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockCancelOrder).not.toHaveBeenCalled();
            expect(mockUpdateOrderTracking).not.toHaveBeenCalled();
            expect(body.results).toEqual([{ id: 2, symbol: 'AAPL', action: 'waiting_partial' }]);
        });

        it('PARTIAL_FILLED past window → cancelOrder + needs_review + email', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith({ side: 'sell' })]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'PARTIAL_FILLED',
                filledQuantity: 6,
                avgFilledPrice: 191.0,
                canceledAt: null,
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockCancelOrder).toHaveBeenCalledWith('toss-1');
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(fakeDb, 'exec-abc-AAPL-buy', {
                status: 'needs_review',
                resolvedAt: expect.any(Date),
            });
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '부분체결 타임아웃, 수동 확인: AAPL',
                expect.stringContaining('부분체결(6주 @ 191'),
                'test@example.com',
            );
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'needs_review' }]);
        });

        it('PENDING past window → cancelOrder + timeout + urgent email for sell', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith({ side: 'sell' })]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'PENDING',
                filledQuantity: 0,
                avgFilledPrice: null,
                canceledAt: null,
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockCancelOrder).toHaveBeenCalledWith('toss-1');
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(fakeDb, 'exec-abc-AAPL-buy', {
                status: 'timeout',
                resolvedAt: expect.any(Date),
            });
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '[긴급] 매도 주문 타임아웃: AAPL',
                expect.stringContaining('브로커에 포지션이 남아 있을 수 있습니다'),
                'test@example.com',
            );
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'timeout' }]);
        });

        it('PENDING within window → waiting, no cancel', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([recentOrderWith()]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-2',
                status: 'PENDING',
                filledQuantity: 0,
                avgFilledPrice: null,
                canceledAt: null,
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockCancelOrder).not.toHaveBeenCalled();
            expect(mockUpdateOrderTracking).not.toHaveBeenCalled();
            expect(body.results).toEqual([{ id: 2, symbol: 'AAPL', action: 'waiting' }]);
        });

        it('조회도 취소도 실패하면 상태를 유지한다. 살아 있는 주문을 종료 처리하지 않는다', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith()]);
            mockGetOrder.mockRejectedValue(new Error('broker down'));
            mockCancelOrder.mockRejectedValue(new Error('cancel failed'));

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockUpdateOrderTracking).not.toHaveBeenCalled();
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'cancel_failed' }]);
        });

        it('취소 실패가 6시간을 넘으면 needs_review로 종결한다. 영구 in-flight를 만들지 않는다', async () => {
            // 계속 in-flight로 두면 그 심볼의 신규 매수가 무기한 막히고 10분마다 메일이 나간다.
            mockGetPendingSubmittedOrders.mockResolvedValue([
                oldOrderWith({ submittedAt: new Date(Date.now() - 7 * 60 * 60 * 1000) }),
            ]);
            mockGetOrder.mockRejectedValue(new Error('broker down'));
            mockCancelOrder.mockRejectedValue(new Error('cancel failed'));

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'exec-abc-AAPL-buy',
                expect.objectContaining({ status: 'needs_review' }),
            );
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'needs_review' }]);
        });

        it('getOrder throws (null) → 취소를 확인한 뒤에만 age-based timeout으로 확정한다', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith()]);
            mockGetOrder.mockRejectedValue(new Error('broker down'));

            const res = await handler(makeRequest(true));
            const body = await res.json();

            // 조회가 실패했을 뿐 브로커에는 주문이 살아 있을 수 있다. 취소 없이
            // `timeout`(종료 상태)으로 확정하면 다시 조회되지 않고, 나중에 체결되면
            // 장부에 영영 안 잡힌다.
            expect(mockCancelOrder).toHaveBeenCalledWith('toss-1');
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(fakeDb, 'exec-abc-AAPL-buy', {
                status: 'timeout',
                resolvedAt: expect.any(Date),
            });
            expect(body.results).toEqual([
                {
                    id: 1,
                    symbol: 'AAPL',
                    action: 'timeout',
                    detail: {
                        brokerPoll: {
                            status: 'failed',
                            orderId: 'toss-1',
                            error: 'broker down',
                        },
                    },
                },
            ]);
        });

        it('order with no tossOrderId past window → timeout (existing path), getOrder not called', async () => {
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith({ tossOrderId: null })]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockGetOrder).not.toHaveBeenCalled();
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'exec-abc-AAPL-buy',
                expect.objectContaining({ status: 'timeout' }),
            );
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'timeout' }]);
        });
    });

    // -----------------------------------------------------------------------
    // dry_run broker gate
    // -----------------------------------------------------------------------

    describe('dry_run broker gate', () => {
        it('dry_run + timed-out order with tossOrderId: no broker calls, but timeoutOrder (DB+email) still runs', async () => {
            // The broker-polling block is gated on `tossOrderId && tradingMode !== 'dry_run'`,
            // so getOrder/cancelOrder are never called. The age-based fallback (DB update +
            // alert email) still runs because it touches no broker — it is the safety net
            // for sell-side positions that must not be silently ignored in dry_run.
            mockGetConfigValue.mockResolvedValue('dry_run');
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith({ side: 'sell' })]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            // Broker not touched.
            expect(mockGetOrder).not.toHaveBeenCalled();
            expect(mockCancelOrder).not.toHaveBeenCalled();
            // Age-based timeout fallback ran: DB updated + urgent sell alert emailed.
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(fakeDb, 'exec-abc-AAPL-buy', {
                status: 'timeout',
                resolvedAt: expect.any(Date),
            });
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '[긴급] 매도 주문 타임아웃: AAPL',
                expect.stringContaining('브로커에 포지션이 남아 있을 수 있습니다'),
                'test@example.com',
            );
            expect(body.results).toEqual([{ id: 1, symbol: 'AAPL', action: 'timeout' }]);
        });

        it('dry_run + recent order with tossOrderId (not timed out): no broker, result is waiting', async () => {
            // Within the 30-min window — the age-based fallback produces 'waiting'.
            // Still no broker call because the tossOrderId gate includes dry_run check.
            mockGetConfigValue.mockResolvedValue('dry_run');
            mockGetPendingSubmittedOrders.mockResolvedValue([recentOrderWith()]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockGetOrder).not.toHaveBeenCalled();
            expect(mockCancelOrder).not.toHaveBeenCalled();
            expect(mockUpdateOrderTracking).not.toHaveBeenCalled();
            expect(body.results).toEqual([{ id: 2, symbol: 'AAPL', action: 'waiting' }]);
        });

        it('dry_run: autoRecoverFilledOrders and checkConsistency still run (DB-only)', async () => {
            mockGetConfigValue.mockResolvedValue('dry_run');
            mockAutoRecoverFilledOrders.mockResolvedValue({
                recovered: 1,
                failed: 0,
                details: ['ok'],
            });
            mockCheckConsistency.mockResolvedValue({
                filledOrdersWithoutTrades: 1,
                filledOrdersWithoutPositions: 0,
                openPositionsWithoutTrades: 0,
                alerts: ['some-alert'],
            });

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockAutoRecoverFilledOrders).toHaveBeenCalled();
            expect(mockCheckConsistency).toHaveBeenCalled();
            expect(body.recovery).toEqual({ recovered: 1, failed: 0 });
            expect(body.consistency).toEqual({ filledOrdersWithoutTrades: 1, alertCount: 1 });
        });
    });

    // -----------------------------------------------------------------------
    // Holdings reconciliation
    // -----------------------------------------------------------------------

    describe('holdings reconciliation', () => {
        const usHolding = (symbol: string, quantity: number) => ({
            symbol,
            quantity,
            avgPrice: 180,
            currentPrice: 190,
            pnl: 0,
            marketCountry: 'US',
            currency: 'USD',
        });

        it('앱에서 수동으로 산 주식은 불일치가 아니다. 대조 전에 수동 주문을 다시 묻는다', async () => {
            mockGetOpenPositions.mockResolvedValue([{ symbol: 'AAPL', quantity: '10' }]);
            mockGetHoldings.mockResolvedValue([usHolding('AAPL', 13)]);
            mockManualNet.mockResolvedValueOnce(new Map([['AAPL', 3]]));

            const body = await (await handler(makeRequest(true))).json();

            expect(body.holdings).toEqual({ mismatchCount: 0 });
            expect(mockRefreshManualOrders).toHaveBeenCalled();
            expect(mockSendErrorEmail).not.toHaveBeenCalled();
        });

        it('worst: 증권사 앱에서 산 주식도 불일치가 아니다. 봇이 가진 종목이든 아니든 같다', async () => {
            mockGetOpenPositions.mockResolvedValue([{ symbol: 'AAPL', quantity: '10' }]);
            mockGetHoldings.mockResolvedValue([usHolding('AAPL', 15), usHolding('NVDA', 200)]);
            mockManualNet.mockResolvedValueOnce(new Map([['AAPL', 3]]));

            const body = await (await handler(makeRequest(true))).json();

            expect(body.holdings).toEqual({ mismatchCount: 0 });
            expect(mockSendErrorEmail).not.toHaveBeenCalled();
        });

        it('봇이 낸 주문의 결과를 모르면 그만큼은 알린다. 수동 주문 재조회가 실패해도 대조한다', async () => {
            mockGetOpenPositions.mockResolvedValue([{ symbol: 'AAPL', quantity: '10' }]);
            mockGetHoldings.mockResolvedValue([usHolding('AAPL', 15)]);
            mockManualNet.mockResolvedValueOnce(new Map([['AAPL', 3]]));
            mockGetUnbookedBotQuantities.mockResolvedValueOnce(new Map([['AAPL', 1]]));
            mockRefreshManualOrders.mockRejectedValueOnce(new Error('db down'));

            const body = await (await handler(makeRequest(true))).json();

            expect(body.holdings).toEqual({ mismatchCount: 1 });
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                expect.anything(),
                expect.stringContaining('봇 장부에 없는 주식 가운데 1주'),
                expect.anything(),
            );
        });

        it('worst: 수동 몫이 가리는 차이도 알린다. 브로커 11주 < 봇 10주 + 수동 5주(봇 매도 미기장일 수 있다)', async () => {
            mockGetOpenPositions.mockResolvedValue([{ symbol: 'AAPL', quantity: '10' }]);
            mockGetHoldings.mockResolvedValue([usHolding('AAPL', 11)]);
            mockManualNet.mockResolvedValueOnce(new Map([['AAPL', 5]]));

            const body = await (await handler(makeRequest(true))).json();

            expect(body.holdings).toEqual({ mismatchCount: 1 });
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                expect.anything(),
                expect.stringContaining('브로커 11주 < 봇 10주 + 앱에서 산 5주'),
                expect.anything(),
            );
        });

        it('alerts when DB position quantity differs from broker quantity', async () => {
            mockGetOpenPositions.mockResolvedValue([{ symbol: 'AAPL', quantity: '10' }]);
            mockGetHoldings.mockResolvedValue([
                {
                    symbol: 'AAPL',
                    quantity: 7,
                    avgPrice: 180,
                    currentPrice: 190,
                    pnl: 70,
                    marketCountry: 'US',
                    currency: 'USD',
                },
            ]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '보유 정합성 불일치 (1건)',
                expect.stringContaining('AAPL'),
                'test@example.com',
            );
            expect(body.holdings).toEqual({ mismatchCount: 1 });
        });

        it('alerts when a bot order is unresolved and the broker holds shares the ledger lacks', async () => {
            mockGetOpenPositions.mockResolvedValue([]);
            mockGetUnbookedBotQuantities.mockResolvedValue(new Map([['TSLA', 5]]));
            mockGetHoldings.mockResolvedValue([
                {
                    symbol: 'TSLA',
                    quantity: 5,
                    avgPrice: 200,
                    currentPrice: 210,
                    pnl: 50,
                    marketCountry: 'US',
                    currency: 'USD',
                },
            ]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '보유 정합성 불일치 (1건)',
                expect.stringContaining('TSLA'),
                'test@example.com',
            );
            expect(body.holdings).toEqual({ mismatchCount: 1 });
        });

        it('ignores broker holdings the bot never traded (operator bought them by hand)', async () => {
            mockGetOpenPositions.mockResolvedValue([]);
            mockGetHoldings.mockResolvedValue([
                {
                    symbol: 'RGTI',
                    quantity: 110,
                    avgPrice: 10,
                    currentPrice: 12,
                    pnl: 220,
                    marketCountry: 'US',
                    currency: 'USD',
                },
            ]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockSendErrorEmail).not.toHaveBeenCalledWith(
                expect.stringContaining('보유 정합성'),
                expect.anything(),
                expect.anything(),
            );
            expect(body.holdings).toEqual({ mismatchCount: 0 });
        });

        it('sends the same mismatch mail once per day (claim lost → no mail, count still reported)', async () => {
            mockGetUnbookedBotQuantities.mockResolvedValue(new Map([['TSLA', 5]]));
            mockGetOpenPositions.mockResolvedValue([]);
            mockGetHoldings.mockResolvedValue([
                {
                    symbol: 'TSLA',
                    quantity: 5,
                    avgPrice: 200,
                    currentPrice: 210,
                    pnl: 50,
                    marketCountry: 'US',
                    currency: 'USD',
                },
            ]);
            mockClaimOnce.mockResolvedValue(false);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockClaimOnce).toHaveBeenCalledWith(
                expect.stringMatching(
                    /^mail:holdings-mismatch:toss:\d{4}-\d{2}-\d{2}:[0-9a-f]{16}$/,
                ),
                86_400,
            );
            expect(mockSendErrorEmail).not.toHaveBeenCalledWith(
                expect.stringContaining('보유 정합성'),
                expect.anything(),
                expect.anything(),
            );
            expect(body.holdings).toEqual({ mismatchCount: 1 });
        });

        it('the dispatcher decides quiet hours with the configured digest hour', async () => {
            mockGetUnbookedBotQuantities.mockResolvedValue(new Map([['TSLA', 5]]));
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) =>
                Promise.resolve(key === 'digest_hour_kst' ? 7 : 'auto'),
            );
            mockGetOpenPositions.mockResolvedValue([]);
            mockGetHoldings.mockResolvedValue([
                {
                    symbol: 'TSLA',
                    quantity: 5,
                    avgPrice: 200,
                    currentPrice: 210,
                    pnl: 50,
                    marketCountry: 'US',
                    currency: 'USD',
                },
            ]);

            await handler(makeRequest(true));

            expect(mockIsQuietHours).toHaveBeenCalledWith(expect.any(Date), 7);
        });

        it('mismatch mail key is content-addressed: order-independent, quantity-sensitive', async () => {
            mockGetUnbookedBotQuantities.mockResolvedValue(
                new Map([
                    ['TSLA', 9],
                    ['NVDA', 9],
                ]),
            );
            const holding = (symbol: string, quantity: number) => ({
                symbol,
                quantity,
                avgPrice: 1,
                currentPrice: 1,
                pnl: 0,
                marketCountry: 'US',
                currency: 'USD',
            });
            mockGetOpenPositions.mockResolvedValue([]);
            const keyFor = async (holdings: ReturnType<typeof holding>[]) => {
                mockClaimOnce.mockClear();
                mockGetHoldings.mockResolvedValue(holdings);
                await handler(makeRequest(true));
                const call = mockClaimOnce.mock.calls.find((c) =>
                    String(c[0]).startsWith('mail:holdings-mismatch:toss:'),
                );
                return call?.[0];
            };
            const ab = await keyFor([holding('TSLA', 5), holding('NVDA', 3)]);
            const ba = await keyFor([holding('NVDA', 3), holding('TSLA', 5)]);
            const changed = await keyFor([holding('TSLA', 6), holding('NVDA', 3)]);
            expect(ab).toBeDefined();
            expect(ba).toBe(ab);
            expect(changed).not.toBe(ab);
        });

        it('worst: a failed mismatch mail releases the claim so the next run retries', async () => {
            mockGetUnbookedBotQuantities.mockResolvedValue(new Map([['TSLA', 5]]));
            mockGetOpenPositions.mockResolvedValue([]);
            mockGetHoldings.mockResolvedValue([
                {
                    symbol: 'TSLA',
                    quantity: 5,
                    avgPrice: 200,
                    currentPrice: 210,
                    pnl: 50,
                    marketCountry: 'US',
                    currency: 'USD',
                },
            ]);
            mockSendErrorEmail.mockRejectedValue(new Error('resend down'));

            await handler(makeRequest(true));

            const key = mockClaimOnce.mock.calls.find((c) =>
                String(c[0]).startsWith('mail:holdings-mismatch:toss:'),
            )?.[0];
            expect(key).toBeDefined();
            expect(mockReleaseLock).toHaveBeenCalledWith(key, '1');
        });

        it('does not alert when holdings match within epsilon (fractional)', async () => {
            mockGetOpenPositions.mockResolvedValue([{ symbol: 'AAPL', quantity: '10' }]);
            mockGetHoldings.mockResolvedValue([
                {
                    symbol: 'AAPL',
                    quantity: 10.005,
                    avgPrice: 180,
                    currentPrice: 190,
                    pnl: 0,
                    marketCountry: 'US',
                    currency: 'USD',
                },
            ]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockSendErrorEmail).not.toHaveBeenCalled();
            expect(body.holdings).toEqual({ mismatchCount: 0 });
        });

        it('skips holdings reconciliation gracefully when getHoldings throws', async () => {
            mockGetHoldings.mockRejectedValue(new Error('broker down'));

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockGetOpenPositions).not.toHaveBeenCalled();
            expect(body.holdings).toEqual({ mismatchCount: 0, checkFailed: true });
        });

        it('non-US holding (KRW/KR) with no DB position → NOT treated as mismatch (filtered out)', async () => {
            // Korean stock with no matching DB position should be silently ignored.
            mockGetOpenPositions.mockResolvedValue([]);
            mockGetHoldings.mockResolvedValue([
                {
                    symbol: '005930', // Samsung KRX
                    quantity: 100,
                    avgPrice: 70000,
                    currentPrice: 72000,
                    pnl: 200000,
                    marketCountry: 'KR',
                    currency: 'KRW',
                },
            ]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockSendErrorEmail).not.toHaveBeenCalled();
            expect(body.holdings).toEqual({ mismatchCount: 0 });
        });

        it('US holding with no DB position → still triggers mismatch alert', async () => {
            mockGetUnbookedBotQuantities.mockResolvedValue(
                new Map([
                    ['NVDA', 9],
                    ['005930', 50],
                ]),
            );
            // A US holding with no DB position is a genuine discrepancy and must alert.
            mockGetOpenPositions.mockResolvedValue([]);
            mockGetHoldings.mockResolvedValue([
                {
                    symbol: 'NVDA',
                    quantity: 3,
                    avgPrice: 900,
                    currentPrice: 920,
                    pnl: 60,
                    marketCountry: 'US',
                    currency: 'USD',
                },
                {
                    symbol: '005930', // non-US — must be filtered
                    quantity: 50,
                    avgPrice: 70000,
                    currentPrice: 72000,
                    pnl: 100000,
                    marketCountry: 'KR',
                    currency: 'KRW',
                },
            ]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            // Only NVDA (US) triggers the mismatch; Samsung must be silently dropped.
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '보유 정합성 불일치 (1건)',
                expect.stringContaining('NVDA'),
                'test@example.com',
            );
            expect(body.holdings).toEqual({ mismatchCount: 1 });
        });

        it('dry_run mode → getHoldings NOT called, no mismatch email, mismatchCount 0', async () => {
            // In dry_run the DB positions are simulated, so comparing them against
            // the real broker account would produce constant false-positive alerts.
            mockGetConfigValue.mockResolvedValue('dry_run');
            mockGetOpenPositions.mockResolvedValue([{ symbol: 'AAPL', quantity: '10' }]);
            mockGetHoldings.mockResolvedValue([
                {
                    symbol: 'AAPL',
                    quantity: 5, // would be a mismatch if the gate were absent
                    avgPrice: 180,
                    currentPrice: 190,
                    pnl: 50,
                    marketCountry: 'US',
                    currency: 'USD',
                },
            ]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockGetHoldings).not.toHaveBeenCalled();
            expect(mockSendErrorEmail).not.toHaveBeenCalled();
            expect(body.holdings).toEqual({ mismatchCount: 0 });
        });

        it('auto mode → getHoldings IS called and mismatch alert fires', async () => {
            mockGetConfigValue.mockResolvedValue('auto');
            mockGetOpenPositions.mockResolvedValue([{ symbol: 'AAPL', quantity: '10' }]);
            mockGetHoldings.mockResolvedValue([
                {
                    symbol: 'AAPL',
                    quantity: 7,
                    avgPrice: 180,
                    currentPrice: 190,
                    pnl: 70,
                    marketCountry: 'US',
                    currency: 'USD',
                },
            ]);

            const res = await handler(makeRequest(true));
            const body = await res.json();

            expect(mockGetHoldings).toHaveBeenCalled();
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '보유 정합성 불일치 (1건)',
                expect.stringContaining('AAPL'),
                'test@example.com',
            );
            expect(body.holdings).toEqual({ mismatchCount: 1 });
        });
    });

    // -----------------------------------------------------------------------
    // Audit logging (cron_runs + cron_decisions)
    // -----------------------------------------------------------------------

    describe('audit logging', () => {
        it('calls startCronRun with cronType reconcile before lock attempt', async () => {
            await handler(makeRequest(true));

            expect(mockStartCronRun).toHaveBeenCalledWith(
                fakeDb,
                expect.objectContaining({ cronType: 'reconcile' }),
            );
        });

        it('finalizes stale running rows before inserting the new audit row', async () => {
            await handler(makeRequest(true));

            expect(mockFinalizeStaleCronRuns).toHaveBeenCalledWith(fakeDb, expect.any(Date));
            // Must run BEFORE startCronRun so the new row isn't itself swept.
            expect(mockFinalizeStaleCronRuns.mock.invocationCallOrder[0]).toBeLessThan(
                mockStartCronRun.mock.invocationCallOrder[0],
            );
        });

        it('finalizeStaleCronRuns rejecting → reconcile still runs (best-effort)', async () => {
            mockFinalizeStaleCronRuns.mockRejectedValue(new Error('audit DB down'));

            const res = await handler(makeRequest(true));

            expect(res.status).toBe(200);
            expect(mockStartCronRun).toHaveBeenCalled();
        });

        it('normal run → finishCronRun called with status:completed, outcome:completed', async () => {
            await handler(makeRequest(true));

            expect(mockFinishCronRun).toHaveBeenCalledWith(
                fakeDb,
                expect.stringMatching(/^reconcile-/),
                expect.objectContaining({ status: 'completed', outcome: 'completed' }),
            );
        });

        it('normal run → insertCronDecisions called with reconcile and mapped results', async () => {
            const orders = [
                {
                    id: 1,
                    idempotencyKey: 'exec-abc-AAPL-buy',
                    symbol: 'AAPL',
                    side: 'buy',
                    quantity: 10,
                    submittedAt: new Date('2026-05-26T13:00:00.000Z'), // timed out
                },
            ];
            mockGetPendingSubmittedOrders.mockResolvedValue(orders);

            await handler(makeRequest(true));

            expect(mockInsertCronDecisions).toHaveBeenCalledWith(
                fakeDb,
                expect.stringMatching(/^reconcile-/),
                'reconcile',
                [{ symbol: 'AAPL', action: 'timeout' }],
            );
        });

        it('locked run → finishCronRun called with status:skipped, outcome:locked', async () => {
            mockAcquireLock.mockResolvedValue(null);

            await handler(makeRequest(true));

            expect(mockFinishCronRun).toHaveBeenCalledWith(
                fakeDb,
                expect.stringMatching(/^reconcile-/),
                expect.objectContaining({ status: 'skipped', outcome: 'locked' }),
            );
        });

        it('locked run → insertCronDecisions called with empty decisions array', async () => {
            mockAcquireLock.mockResolvedValue(null);

            await handler(makeRequest(true));

            expect(mockInsertCronDecisions).toHaveBeenCalledWith(
                fakeDb,
                expect.stringMatching(/^reconcile-/),
                'reconcile',
                [],
            );
        });

        it('thrown exception → finishCronRun called with status:error, exception re-thrown', async () => {
            mockGetPendingSubmittedOrders.mockRejectedValue(new Error('DB exploded'));

            await expect(handler(makeRequest(true))).rejects.toThrow('DB exploded');

            expect(mockFinishCronRun).toHaveBeenCalledWith(
                fakeDb,
                expect.stringMatching(/^reconcile-/),
                expect.objectContaining({ status: 'error', error: 'DB exploded' }),
            );
        });

        it('audit write rejects → reconcile still returns normally (best-effort)', async () => {
            mockFinishCronRun.mockRejectedValue(new Error('audit DB down'));
            mockInsertCronDecisions.mockRejectedValue(new Error('audit DB down'));

            const res = await handler(makeRequest(true));
            const body = await res.json();

            // Audit failure must not break normal reconcile response
            expect(res.status).toBe(200);
            expect(body.processed).toBe(0);
        });

        it('completed summary includes processed, recovered, consistencyAlerts, holdingsMismatches, actionsByType', async () => {
            const orders = [
                {
                    id: 1,
                    idempotencyKey: 'exec-abc-AAPL-buy',
                    symbol: 'AAPL',
                    side: 'buy',
                    quantity: 10,
                    submittedAt: new Date('2026-05-26T13:00:00.000Z'),
                },
                {
                    id: 2,
                    idempotencyKey: 'exec-def-TSLA-buy',
                    symbol: 'TSLA',
                    side: 'buy',
                    quantity: 5,
                    submittedAt: new Date('2026-05-26T14:20:00.000Z'), // recent → waiting
                },
            ];
            mockGetPendingSubmittedOrders.mockResolvedValue(orders);
            mockAutoRecoverFilledOrders.mockResolvedValue({ recovered: 1, failed: 0, details: [] });
            mockCheckConsistency.mockResolvedValue({
                filledOrdersWithoutTrades: 0,
                filledOrdersWithoutPositions: 0,
                openPositionsWithoutTrades: 0,
                alerts: ['some-alert'],
            });

            await handler(makeRequest(true));

            expect(mockFinishCronRun).toHaveBeenCalledWith(
                fakeDb,
                expect.any(String),
                expect.objectContaining({
                    status: 'completed',
                    outcome: 'completed',
                    summary: expect.objectContaining({
                        processed: 2,
                        recovered: 1,
                        recoveryFailed: 0,
                        consistencyAlerts: 1,
                        holdingsMismatches: 0,
                        actionsByType: { timeout: 1, waiting: 1 },
                    }),
                }),
            );
        });
    });

    // -----------------------------------------------------------------------
    // A5: trade-executed notification after reconcile books a late fill
    // -----------------------------------------------------------------------

    describe('A5: trade-executed notification on late-confirmed fill', () => {
        it('clean full fill + trade_executed event → sends sendTradeExecutedEmail', async () => {
            mockGetNotificationConfig.mockResolvedValue([
                {
                    channel: 'email',
                    enabled: true,
                    target: 'test@example.com',
                    events: ['error', 'trade_executed'],
                },
            ]);
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith()]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'FILLED',
                filledQuantity: 10,
                avgFilledPrice: 187.5,
                canceledAt: null,
            });

            await handler(makeRequest(true));

            expect(mockSendTradeExecutedEmail).toHaveBeenCalledWith(
                expect.objectContaining({
                    symbol: 'AAPL',
                    side: 'buy',
                    quantity: 10,
                    price: 187.5,
                }),
                'test@example.com',
            );
        });

        it('clean full fill but trade_executed NOT in events → no sendTradeExecutedEmail', async () => {
            // default config has only 'error' event; trade_executed gate blocks it
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith()]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'FILLED',
                filledQuantity: 10,
                avgFilledPrice: 187.5,
                canceledAt: null,
            });

            await handler(makeRequest(true));

            expect(mockSendTradeExecutedEmail).not.toHaveBeenCalled();
        });

        it('non-clean fill (quantity mismatch) → needs_review + error email, no trade notification', async () => {
            mockGetNotificationConfig.mockResolvedValue([
                {
                    channel: 'email',
                    enabled: true,
                    target: 'test@example.com',
                    events: ['error', 'trade_executed'],
                },
            ]);
            mockGetPendingSubmittedOrders.mockResolvedValue([oldOrderWith({ quantity: 10 })]);
            mockGetOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'FILLED',
                filledQuantity: 8,
                avgFilledPrice: 187.5,
                canceledAt: null,
            });

            await handler(makeRequest(true));

            // Mismatch → error email fires, trade notification does NOT fire.
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                expect.stringContaining('수동확인 필요'),
                expect.any(String),
                'test@example.com',
            );
            expect(mockSendTradeExecutedEmail).not.toHaveBeenCalled();
        });
    });
});

describe('reconcile cron handler: 휴장일 보유 비교', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        setupDefaults();
        mockGetConfigValue.mockImplementation((_db: unknown, key: string) =>
            Promise.resolve(key === 'trading_mode' ? 'auto' : null),
        );
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('휴장일에 처리할 주문이 없으면 브로커 보유 조회를 건너뛴다', async () => {
        // 2026-11-26 추수감사절 12:00 ET. 브로커 잔고는 체결로만 바뀌는데 그날은 체결이
        // 없으므로, 10분마다 39번 물어도 답이 같다.
        vi.setSystemTime(new Date('2026-11-26T17:00:00.000Z'));
        mockGetPendingSubmittedOrders.mockResolvedValue([]);

        const res = await handler(makeRequest(true));

        expect(res.status).toBe(200);
        expect(mockGetHoldings).not.toHaveBeenCalled();
        expect(mockFinishCronRun).toHaveBeenCalledWith(
            fakeDb,
            expect.any(String),
            expect.objectContaining({
                summary: expect.objectContaining({ holdingsCheckSkipped: 'market_closed' }),
            }),
        );
    });

    it('휴장일이어도 미체결 주문이 남아 있으면 비교한다', async () => {
        // 연휴 직전에 낸 주문이 그대로면 잔고가 움직였을 수 있다.
        vi.setSystemTime(new Date('2026-11-26T17:00:00.000Z'));
        mockGetPendingSubmittedOrders.mockResolvedValue([
            {
                id: 1,
                idempotencyKey: 'exec-abc-AAPL-buy',
                symbol: 'AAPL',
                side: 'buy',
                quantity: 5,
                status: 'submitted',
                tossOrderId: null,
                submittedAt: new Date('2026-11-25T20:00:00.000Z'),
            },
        ]);

        await handler(makeRequest(true));

        expect(mockGetHoldings).toHaveBeenCalled();
    });

    it('거래일에는 처리할 주문이 없어도 비교한다', async () => {
        vi.setSystemTime(new Date('2026-11-25T17:00:00.000Z')); // 수요일, 정규일
        mockGetPendingSubmittedOrders.mockResolvedValue([]);

        await handler(makeRequest(true));

        expect(mockGetHoldings).toHaveBeenCalled();
    });

    it('주말에도 같은 규칙이 적용된다. 스케줄이 평일이라 실제로는 거의 안 걸린다', async () => {
        vi.setSystemTime(new Date('2026-11-28T17:00:00.000Z')); // 토요일
        mockGetPendingSubmittedOrders.mockResolvedValue([]);

        await handler(makeRequest(true));

        expect(mockGetHoldings).not.toHaveBeenCalled();
    });
});
