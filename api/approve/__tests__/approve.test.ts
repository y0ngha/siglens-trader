import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { POST as handler } from '../[id]';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockIsAuthenticated = vi.fn<(req: Request) => Promise<boolean>>();
vi.mock('../../_lib/auth', () => ({
    isAuthenticated: (...args: [Request]) => mockIsAuthenticated(...args),
}));

const mockGetDb = vi.fn();
vi.mock('../../_lib/db', () => ({
    getDb: () => mockGetDb(),
}));

const mockApprovePendingOrder = vi.fn();
const mockRevertPendingOrder = vi.fn();
const mockRejectPendingOrder = vi.fn();
const mockGetPendingOrderById = vi.fn();
const mockInsertTrade = vi.fn();
const mockOpenPosition = vi.fn();
const mockGetOpenPositionBySymbol = vi.fn();
const mockClosePosition = vi.fn();
const mockGetConfigValue = vi.fn();
const mockCreateOrderTracking = vi.fn();
const mockUpdateOrderTracking = vi.fn();
const mockAverageIntoPosition = vi.fn();
const mockReducePositionQuantity = vi.fn();
vi.mock('../../../lib/db/queries', () => ({
    approvePendingOrder: (...args: unknown[]) => mockApprovePendingOrder(...args),
    revertPendingOrder: (...args: unknown[]) => mockRevertPendingOrder(...args),
    rejectPendingOrder: (...args: unknown[]) => mockRejectPendingOrder(...args),
    // 실제 행은 계좌(`broker`, NOT NULL)를 항상 갖는다 — 픽스처마다 쓰지 않고 여기서 채운다.
    getPendingOrderById: async (...args: unknown[]) => {
        const order = (await mockGetPendingOrderById(...args)) as object | null | undefined;
        return order ? { broker: 'toss', ...order } : order;
    },
    insertTrade: (...args: unknown[]) => mockInsertTrade(...args),
    openPosition: (...args: unknown[]) => mockOpenPosition(...args),
    getOpenPositionBySymbol: (...args: unknown[]) => mockGetOpenPositionBySymbol(...args),
    closePosition: (...args: unknown[]) => mockClosePosition(...args),
    reducePositionQuantity: (...args: unknown[]) => mockReducePositionQuantity(...args),
    getConfigValue: (...args: unknown[]) => mockGetConfigValue(...args),
    createOrderTracking: (...args: unknown[]) => mockCreateOrderTracking(...args),
    updateOrderTracking: (...args: unknown[]) => mockUpdateOrderTracking(...args),
    averageIntoPosition: (...args: unknown[]) => mockAverageIntoPosition(...args),
    getNotificationConfig: (...args: unknown[]) => mockGetNotificationConfig(...args),
    enqueueNotification: (...args: unknown[]) => mockEnqueueNotification(...args),
    getTodayRealizedPnl: (...args: unknown[]) => mockGetTodayRealizedPnl(...args),
    getTodayTradeCount: (...args: unknown[]) => mockGetTodayTradeCount(...args),
    getTodayInflightOrderCount: (...args: unknown[]) => mockGetTodayInflightOrderCount(...args),
    getLatestSizing: (...args: unknown[]) => mockGetLatestSizing(...args),
    hasUnbookedBotSell: async () => mockUnsure.on,
    getPendingSubmittedOrders: async () => mockInflight.orders,
}));
const { mockInflight } = vi.hoisted(() => ({ mockInflight: { orders: [] as object[] } }));
const { mockUnsure } = vi.hoisted(() => ({ mockUnsure: { on: false } }));
vi.mock('../../../lib/db/manual-orders', () => ({
    getManualNetBySymbol: async () => new Map([['AAPL', 2]]),
    getLiveManualOrders: async () => [],
}));
vi.mock('../../../lib/sleep', () => ({ sleep: async () => {} }));

// 승인 시점 리스크 차단기 재확인용. 기본값은 "여유 있음".
const mockGetTodayRealizedPnl = vi.fn().mockResolvedValue(0);
const mockGetTodayTradeCount = vi.fn().mockResolvedValue(0);
const mockGetTodayInflightOrderCount = vi.fn().mockResolvedValue(0);
// 손실 한도의 출처 — 대기 주문을 만든 판단 틱의 사이징 기록(총자산 $2,000 · 4칸 → $80).
const SIZING_RECORD = { sizing: { slots: 4, equity: 2000, dailyLossLimit: 80 }, at: new Date() };
const mockGetLatestSizing = vi.fn();

const mockExecuteBuyOrder = vi.fn();
const mockExecuteSellOrder = vi.fn();
vi.mock('../../../lib/trading/orders', () => ({
    executeBuyOrder: (...args: unknown[]) => mockExecuteBuyOrder(...args),
    executeSellOrder: (...args: unknown[]) => mockExecuteSellOrder(...args),
}));

const mockGetSellableQuantity = vi.fn();
vi.mock('../../../lib/trading/account', () => ({
    getSellableQuantity: (...args: unknown[]) => mockGetSellableQuantity(...args),
}));

const mockSessionOpen = vi.fn();
vi.mock('@y0ngha/siglens-core', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@y0ngha/siglens-core')>()),
    isEtRegularSessionOpen: (...args: unknown[]) => mockSessionOpen(...args),
}));

const mockSendErrorEmail = vi.fn();
const mockSendTradeExecutedEmail = vi.fn();
const mockBuildTradeExecutedEmail = vi.fn(() => ({ subject: 's', html: '<p>h</p>' }));
const mockBuildErrorEmail = vi.fn(() => ({ subject: 's', html: '<p>h</p>' }));
const mockGetNotificationConfig = vi.fn();
const mockEnqueueNotification = vi.fn();
vi.mock('../../../lib/notification/email', () => ({
    sendErrorEmail: (...args: unknown[]) => mockSendErrorEmail(...args),
    sendTradeExecutedEmail: (...args: unknown[]) => mockSendTradeExecutedEmail(...args),
    buildTradeExecutedEmail: () => mockBuildTradeExecutedEmail(),
    buildErrorEmail: () => mockBuildErrorEmail(),
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const fakeDb = {
    fake: 'db',
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(fakeDb),
};

// expiresAt must be in the future relative to the fake timer (2026-05-25T14:30:00.000Z)
const fakeBuyOrder = {
    id: 1,
    symbol: 'AAPL',
    side: 'buy',
    quantity: 5,
    priceLimit: '150',
    analysisSummary: 'Strong buy signal',
    status: 'pending',
    expiresAt: '2026-05-25T15:00:00.000Z',
};

const fakeSellOrder = {
    id: 2,
    symbol: 'AAPL',
    side: 'sell',
    quantity: 10,
    priceLimit: '155',
    analysisSummary: 'Take profit',
    status: 'pending',
    expiresAt: '2026-05-25T15:00:00.000Z',
};

const tenShares = { id: 1, symbol: 'AAPL', quantity: 10, avgPrice: '140', status: 'open' };

function makeApproveRequest(id: number, action: string): Request {
    return new Request(`https://example.com/api/approve/${id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
    });
}

function setupDefaults() {
    mockGetDb.mockReturnValue(fakeDb);
    // Email is enabled with every event checked, so notification gating never masks a
    // missing send in these tests — a silent fill is exactly the defect being guarded.
    mockGetNotificationConfig.mockResolvedValue([
        {
            channel: 'email',
            enabled: true,
            target: 'ops@example.com',
            events: ['trade_executed', 'order_pending', 'stop_loss', 'error'],
        },
    ]);
    mockEnqueueNotification.mockResolvedValue(undefined);
    mockSendTradeExecutedEmail.mockResolvedValue(undefined);
    mockIsAuthenticated.mockResolvedValue(true);
    mockApprovePendingOrder.mockResolvedValue(true);
    mockRevertPendingOrder.mockResolvedValue(true);
    mockRejectPendingOrder.mockResolvedValue(true);
    mockGetPendingOrderById.mockResolvedValue(fakeBuyOrder);
    mockInsertTrade.mockResolvedValue([]);
    mockOpenPosition.mockResolvedValue([]);
    mockGetOpenPositionBySymbol.mockResolvedValue(null);
    mockClosePosition.mockResolvedValue(true);
    mockGetConfigValue.mockResolvedValue(null);
    mockCreateOrderTracking.mockResolvedValue([]);
    mockUpdateOrderTracking.mockResolvedValue([]);
    mockAverageIntoPosition.mockResolvedValue(undefined);
    mockReducePositionQuantity.mockResolvedValue(true);
    mockSendErrorEmail.mockResolvedValue(undefined);
    // 브로커 매도가능 수량은 기본적으로 읽히지 않음(가드 비활성).
    mockGetSellableQuantity.mockResolvedValue(null);
    // 정규장 열림이 기본값 — 대부분의 테스트는 A5c 게이트와 무관하다.
    mockSessionOpen.mockReturnValue(true);
    mockGetLatestSizing.mockResolvedValue(SIZING_RECORD);
    mockGetTodayRealizedPnl.mockResolvedValue(0);
    mockExecuteBuyOrder.mockResolvedValue({
        orderId: 'ord-1',
        clientOrderId: 'approve-1',
        status: 'filled',
        filledQuantity: 5,
        avgFilledPrice: 150,
    });
    mockExecuteSellOrder.mockResolvedValue({
        orderId: 'ord-2',
        clientOrderId: 'approve-2',
        status: 'filled',
        filledQuantity: 10,
        avgFilledPrice: 155,
    });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('approve handler', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-05-25T14:30:00.000Z'));
        setupDefaults();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.resetAllMocks();
        vi.restoreAllMocks();
    });

    describe('buy approval re-checks the daily loss limit from the sizing record', () => {
        it('reads the latest priced sizing record and approves under the limit', async () => {
            mockGetTodayRealizedPnl.mockResolvedValue(-79.99);
            const res = await handler(makeApproveRequest(1, 'approve'));
            expect(res.status).toBe(200);
            expect(mockGetLatestSizing).toHaveBeenCalledWith(fakeDb, { pricedOnly: true });
            expect(mockGetConfigValue).not.toHaveBeenCalledWith(fakeDb, 'max_daily_loss_usd');
        });

        it('a realized loss beyond the record’s limit → 409 and the order is reverted', async () => {
            mockGetTodayRealizedPnl.mockResolvedValue(-80.01);
            const res = await handler(makeApproveRequest(1, 'approve'));
            expect(res.status).toBe(409);
            expect(((await res.json()) as { error: string }).error).toContain('$80.00');
            expect(mockRevertPendingOrder).toHaveBeenCalledWith(fakeDb, 1);
            expect(mockInsertTrade).not.toHaveBeenCalled();
        });

        it('the bot still queues 1x index entries on a loss-breaker day, so approving one must work', async () => {
            mockGetTodayRealizedPnl.mockResolvedValue(-500);
            mockGetConfigValue.mockResolvedValue(null);
            const approve = async (symbol: string) => {
                mockGetPendingOrderById.mockResolvedValue({ ...fakeBuyOrder, symbol });
                return (await handler(makeApproveRequest(1, 'approve'))).status;
            };
            expect(await approve('SPY')).toBe(200);
            // 3x has no exemption, and neither does a 1x symbol whose group places no orders (RSI(2) owns it then).
            expect(await approve('TQQQ')).toBe(409);
            mockGetConfigValue.mockImplementation(async (_: unknown, key: string) =>
                key === 'idx_orders_1x' ? false : null,
            );
            expect(await approve('SPY')).toBe(409);
            // the trade limit still applies to it
            mockGetConfigValue.mockResolvedValue(null);
            mockGetTodayTradeCount.mockResolvedValue(20);
            mockGetTodayInflightOrderCount.mockResolvedValue(0);
            expect(await approve('SPY')).toBe(409);
        });

        it.each([
            ['no record', () => mockGetLatestSizing.mockResolvedValue(null)],
            ['lookup failure', () => mockGetLatestSizing.mockRejectedValue(new Error('db'))],
        ])('%s → fail closed: 409 and reverted', async (_label, arrange) => {
            vi.spyOn(console, 'error').mockImplementation(() => {});
            arrange();
            const res = await handler(makeApproveRequest(1, 'approve'));
            expect(res.status).toBe(409);
            expect(((await res.json()) as { error: string }).error).toContain('사이징 기록 없음');
            expect(mockRevertPendingOrder).toHaveBeenCalledWith(fakeDb, 1);
            expect(mockExecuteBuyOrder).not.toHaveBeenCalled();
        });

        it('a sell approval does not need the record (risk reduction is never blocked)', async () => {
            mockGetPendingOrderById.mockResolvedValue(fakeSellOrder);
            mockGetOpenPositionBySymbol.mockResolvedValue({
                id: 9,
                symbol: 'AAPL',
                quantity: 10,
                avgPrice: '150',
            });
            mockGetLatestSizing.mockResolvedValue(null);
            const res = await handler(makeApproveRequest(2, 'approve'));
            expect(res.status).toBe(200);
            expect(mockGetLatestSizing).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // Order tracking in auto mode
    // -----------------------------------------------------------------------

    describe('order tracking in auto mode', () => {
        it('creates order tracking before Toss API call', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });

            await handler(makeApproveRequest(1, 'approve'));

            expect(mockCreateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                expect.objectContaining({
                    idempotencyKey: 'approve-1',
                    clientOrderId: 'approve-1',
                    symbol: 'AAPL',
                    side: 'buy',
                    quantity: 5,
                    status: 'submitted',
                }),
            );
        });

        it('passes the stable clientOrderId (approve-${id}) to the Toss facade', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });

            await handler(makeApproveRequest(1, 'approve'));

            expect(mockExecuteBuyOrder).toHaveBeenCalledWith('AAPL', 5, 'approve-1');
        });

        it('updates order tracking after Toss API responds', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });

            await handler(makeApproveRequest(1, 'approve'));

            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'approve-1',
                expect.objectContaining({
                    tossOrderId: 'ord-1',
                    status: 'filled',
                    filledPrice: 150,
                    resolvedAt: expect.any(Date),
                }),
            );
        });

        it('records trade at avgFilledPrice with integer order.quantity on clean full fill (filled)', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });
            // clean full fill: filledQuantity == order.quantity (5), price present → book at real fill price
            mockExecuteBuyOrder.mockResolvedValue({
                orderId: 'ord-1',
                clientOrderId: 'approve-1',
                status: 'filled',
                filledQuantity: 5,
                avgFilledPrice: 151.25,
            });

            const res = await handler(makeApproveRequest(1, 'approve'));

            expect(res.status).toBe(200);
            expect(mockInsertTrade).toHaveBeenCalledWith(
                fakeDb,
                expect.objectContaining({
                    symbol: 'AAPL',
                    quantity: 5,
                    price: 151.25,
                    side: 'buy',
                    // auto buy carries the facade clientOrderId but NO realizedPnl
                    clientOrderId: 'approve-1',
                }),
            );
            // BUY booking must not set realizedPnl
            expect(mockInsertTrade.mock.calls[0]?.[1]).not.toHaveProperty('realizedPnl');
            expect(mockOpenPosition).toHaveBeenCalledWith(
                fakeDb,
                expect.objectContaining({ quantity: 5, avgPrice: 151.25 }),
            );
        });

        it('does not create order tracking in non-auto mode', async () => {
            mockGetConfigValue.mockResolvedValue(null); // defaults to dry_run

            await handler(makeApproveRequest(1, 'approve'));

            expect(mockCreateOrderTracking).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // Kill switch (trading_enabled = false)
    // -----------------------------------------------------------------------

    describe('kill switch (trading_enabled)', () => {
        it('refuses approval and reverts order when trading_enabled is false', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_enabled') return Promise.resolve(false);
                return Promise.resolve(null);
            });

            const res = await handler(makeApproveRequest(1, 'approve'));
            const body = await res.json();

            // Must refuse with a clear error — not 200
            expect(res.status).toBe(409);
            expect(body.error).toContain('kill switch');

            // Order must NOT be placed
            expect(mockExecuteBuyOrder).not.toHaveBeenCalled();
            expect(mockExecuteSellOrder).not.toHaveBeenCalled();

            // No trade must be recorded
            expect(mockInsertTrade).not.toHaveBeenCalled();
            expect(mockOpenPosition).not.toHaveBeenCalled();

            // Order reverted to pending so user can re-approve once trading is re-enabled
            expect(mockRevertPendingOrder).toHaveBeenCalledWith(fakeDb, 1);
        });

        it('proceeds normally when trading_enabled is true', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_enabled') return Promise.resolve(true);
                return Promise.resolve(null); // trading_mode defaults to dry_run
            });

            const res = await handler(makeApproveRequest(1, 'approve'));
            const body = await res.json();

            expect(res.status).toBe(200);
            expect(body.success).toBe(true);
            // In dry_run (trading_mode=null=>dry_run) no Toss API should be called
            expect(mockExecuteBuyOrder).not.toHaveBeenCalled();
            // But trade must be recorded
            expect(mockInsertTrade).toHaveBeenCalled();
        });

        it('proceeds normally when trading_enabled is null (defaults to true)', async () => {
            // setupDefaults already sets mockGetConfigValue.mockResolvedValue(null) which
            // covers trading_enabled=null => true. Verify the default path still succeeds.
            const res = await handler(makeApproveRequest(1, 'approve'));
            const body = await res.json();

            expect(res.status).toBe(200);
            expect(body.success).toBe(true);
            expect(mockInsertTrade).toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // Rejected order reverts to pending
    // -----------------------------------------------------------------------

    describe('rejected order revert', () => {
        it('reverts pending order when Toss API rejects', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });
            mockExecuteBuyOrder.mockResolvedValue({
                orderId: '',
                clientOrderId: 'approve-1',
                status: 'rejected',
                rejectReason: 'insufficient-funds',
            });

            const res = await handler(makeApproveRequest(1, 'approve'));
            const body = await res.json();

            expect(res.status).toBe(422);
            expect(body.error).toContain('insufficient-funds');
            expect(mockRevertPendingOrder).toHaveBeenCalledWith(fakeDb, 1);
            expect(mockInsertTrade).not.toHaveBeenCalled();
        });

        it('reverts pending order when Toss API cancels', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });
            mockExecuteBuyOrder.mockResolvedValue({
                orderId: 'ord-1',
                clientOrderId: 'approve-1',
                status: 'canceled',
            });

            const res = await handler(makeApproveRequest(1, 'approve'));
            const body = await res.json();

            expect(res.status).toBe(422);
            expect(body.error).toBe('증권사에서 취소된 주문입니다.');
            expect(mockRevertPendingOrder).toHaveBeenCalledWith(fakeDb, 1);
            expect(mockInsertTrade).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // pending / partial: accepted (202), reconcile owns confirmation
    // -----------------------------------------------------------------------

    describe('booking fails after the approval', () => {
        it('worst: a filled live order is never put back to pending. A second approval would be a second real order', async () => {
            mockGetConfigValue.mockImplementation((_: unknown, key: string) =>
                key === 'trading_mode' ? 'semi_auto' : null,
            );
            mockExecuteBuyOrder.mockResolvedValue({
                orderId: 'broker-1',
                status: 'filled',
                filledQuantity: 5,
                avgFilledPrice: 151,
            });
            mockInsertTrade.mockRejectedValueOnce(new Error('connection lost'));
            const res = await handler(makeApproveRequest(1, 'approve'));
            expect(res.status).toBe(500);
            expect((await res.json()).error).toContain('다시 승인하지 마세요');
            expect(mockRevertPendingOrder).not.toHaveBeenCalled();
            // reconcile이 이 번호로 증권사에 물어 장부에 올린다.
            expect(mockUpdateOrderTracking).toHaveBeenLastCalledWith(fakeDb, 'approve-1', {
                tossOrderId: 'broker-1',
            });
        });

        it('a simulated approval goes back to pending so it can be approved again', async () => {
            mockGetConfigValue.mockImplementation((_: unknown, key: string) =>
                key === 'trading_mode' ? 'dry_run' : null,
            );
            mockInsertTrade.mockRejectedValueOnce(new Error('connection lost'));
            const res = await handler(makeApproveRequest(1, 'approve'));
            expect(res.status).toBe(500);
            expect(mockRevertPendingOrder).toHaveBeenCalledWith(fakeDb, 1);
            expect(mockExecuteBuyOrder).not.toHaveBeenCalled();
        });
    });

    describe('unconfirmed outcomes (pending/partial)', () => {
        it('returns 202 and records no trade when pending (not reverted)', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });
            mockExecuteBuyOrder.mockResolvedValue({
                orderId: 'ord-1',
                clientOrderId: 'approve-1',
                status: 'pending',
            });

            const res = await handler(makeApproveRequest(1, 'approve'));
            const body = await res.json();

            expect(res.status).toBe(202);
            expect(body.accepted).toBe(true);
            expect(body.status).toBe('pending');
            expect(mockInsertTrade).not.toHaveBeenCalled();
            expect(mockOpenPosition).not.toHaveBeenCalled();
            // order was submitted successfully — must NOT revert
            expect(mockRevertPendingOrder).not.toHaveBeenCalled();
            // tracking left unresolved (resolvedAt undefined)
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'approve-1',
                expect.objectContaining({ status: 'pending', resolvedAt: undefined }),
            );
        });

        it('returns 202 with partial message and records no trade when partial (not reverted)', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });
            mockExecuteBuyOrder.mockResolvedValue({
                orderId: 'ord-1',
                clientOrderId: 'approve-1',
                status: 'partial',
                filledQuantity: 3,
                avgFilledPrice: 150,
            });

            const res = await handler(makeApproveRequest(1, 'approve'));
            const body = await res.json();

            expect(res.status).toBe(202);
            expect(body.accepted).toBe(true);
            expect(body.status).toBe('partial');
            expect(body.message).toContain('3주 체결');
            expect(mockInsertTrade).not.toHaveBeenCalled();
            expect(mockOpenPosition).not.toHaveBeenCalled();
            expect(mockRevertPendingOrder).not.toHaveBeenCalled();
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'approve-1',
                expect.objectContaining({ status: 'partial', resolvedAt: undefined }),
            );
        });
    });

    // -----------------------------------------------------------------------
    // Clean-full-fill guard in auto mode (Blocker fix)
    // -----------------------------------------------------------------------

    describe('clean-full-fill guard in auto mode', () => {
        it('avgFilledPrice null → needs_review + 202 + NO trade recorded', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });
            mockExecuteBuyOrder.mockResolvedValue({
                orderId: 'ord-1',
                clientOrderId: 'approve-1',
                status: 'filled',
                filledQuantity: 5,
                avgFilledPrice: null,
            });

            const res = await handler(makeApproveRequest(1, 'approve'));

            expect(res.status).toBe(202);
            const body = await res.json();
            expect(body.accepted).toBe(true);
            expect(body.status).toBe('needs_review');
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'approve-1',
                expect.objectContaining({ status: 'needs_review' }),
            );
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                expect.stringContaining('체결 수동확인 필요'),
                expect.any(String),
                // The dispatcher now forwards the dashboard-configured recipient.
                'ops@example.com',
            );
            // NO trade must be booked
            expect(mockInsertTrade).not.toHaveBeenCalled();
            expect(mockOpenPosition).not.toHaveBeenCalled();
        });

        it('fractional filledQuantity (9.5 of 10) → needs_review + 202 + NO trade', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });
            mockGetPendingOrderById.mockResolvedValue({ ...fakeBuyOrder, quantity: 10 });
            mockExecuteBuyOrder.mockResolvedValue({
                orderId: 'ord-1',
                clientOrderId: 'approve-1',
                status: 'filled',
                filledQuantity: 9.5,
                avgFilledPrice: 150,
            });

            const res = await handler(makeApproveRequest(1, 'approve'));

            expect(res.status).toBe(202);
            const body = await res.json();
            expect(body.status).toBe('needs_review');
            expect(mockInsertTrade).not.toHaveBeenCalled();
            expect(mockOpenPosition).not.toHaveBeenCalled();
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                expect.stringContaining('체결 수동확인 필요'),
                expect.stringContaining('9.5'),
                'ops@example.com',
            );
        });

        it('short fill (filledQuantity 7 of 10) → needs_review + 202 + NO trade', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });
            mockGetPendingOrderById.mockResolvedValue({ ...fakeBuyOrder, quantity: 10 });
            mockExecuteBuyOrder.mockResolvedValue({
                orderId: 'ord-1',
                clientOrderId: 'approve-1',
                status: 'filled',
                filledQuantity: 7,
                avgFilledPrice: 150,
            });

            const res = await handler(makeApproveRequest(1, 'approve'));

            expect(res.status).toBe(202);
            const body = await res.json();
            expect(body.status).toBe('needs_review');
            expect(mockInsertTrade).not.toHaveBeenCalled();
            expect(mockOpenPosition).not.toHaveBeenCalled();
        });

        it('clean full fill (10/10 + price present) → trade booked at avgFilledPrice with integer quantity', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });
            mockGetPendingOrderById.mockResolvedValue({ ...fakeBuyOrder, quantity: 10 });
            mockExecuteBuyOrder.mockResolvedValue({
                orderId: 'ord-1',
                clientOrderId: 'approve-1',
                status: 'filled',
                filledQuantity: 10,
                avgFilledPrice: 153.75,
            });

            const res = await handler(makeApproveRequest(1, 'approve'));

            expect(res.status).toBe(200);
            const body = await res.json();
            expect(body.success).toBe(true);
            expect(mockInsertTrade).toHaveBeenCalledWith(
                fakeDb,
                expect.objectContaining({
                    symbol: 'AAPL',
                    quantity: 10, // integer order.quantity, not filledQuantity
                    price: 153.75,
                }),
            );
            expect(mockOpenPosition).toHaveBeenCalledWith(
                fakeDb,
                expect.objectContaining({ quantity: 10, avgPrice: 153.75 }),
            );
        });
    });

    // -----------------------------------------------------------------------
    // API error updates orderTracking to error
    // -----------------------------------------------------------------------

    describe('API error updates orderTracking', () => {
        it('marks orderTracking as error when Toss API throws', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });
            mockExecuteBuyOrder.mockRejectedValue(new Error('Network timeout'));

            const res = await handler(makeApproveRequest(1, 'approve'));

            expect(res.status).toBe(502);
            expect(mockUpdateOrderTracking).toHaveBeenCalledWith(
                fakeDb,
                'approve-1',
                expect.objectContaining({
                    status: 'error',
                    resolvedAt: expect.any(Date),
                }),
            );
            // 결말 미확정이므로 **되살리지 않는다** — 되살리면 운영자가 재승인할 수 있고,
            // 토스 멱등키는 10분만 유효해 그 뒤의 재승인이 실주문 2건이 된다.
            expect(mockRevertPendingOrder).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // Transaction safety: closePosition false
    // -----------------------------------------------------------------------

    describe('transaction safety: closePosition false', () => {
        it('returns success with position_already_closed note on full sell', async () => {
            mockGetPendingOrderById.mockResolvedValue(fakeSellOrder);
            mockGetOpenPositionBySymbol.mockResolvedValue({
                id: 1,
                symbol: 'AAPL',
                quantity: 10,
                avgPrice: '140',
                status: 'open',
            });
            mockClosePosition.mockResolvedValue(false);

            const res = await handler(makeApproveRequest(2, 'approve'));
            const body = await res.json();

            expect(body.note).toBe('position_already_closed');
            expect(mockInsertTrade).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // Partial sell: reducePositionQuantity
    // -----------------------------------------------------------------------

    describe('partial sell support', () => {
        it('reduces position quantity when sell quantity < position quantity', async () => {
            const partialSellOrder = {
                ...fakeSellOrder,
                quantity: 4, // selling 4 of 10 shares
            };
            mockGetPendingOrderById.mockResolvedValue(partialSellOrder);
            mockGetOpenPositionBySymbol.mockResolvedValue({
                id: 1,
                symbol: 'AAPL',
                quantity: 10,
                avgPrice: '140',
                status: 'open',
            });

            const res = await handler(makeApproveRequest(2, 'approve'));
            const body = await res.json();

            expect(body.success).toBe(true);
            expect(mockReducePositionQuantity).toHaveBeenCalledWith(fakeDb, 1, 4);
            expect(mockClosePosition).not.toHaveBeenCalled();
            expect(mockInsertTrade).toHaveBeenCalledWith(
                fakeDb,
                expect.objectContaining({
                    symbol: 'AAPL',
                    side: 'sell',
                    quantity: 4,
                    reason: expect.stringContaining('부분 매도'),
                    // (sellPrice 155 − avgPrice 140) × 4
                    realizedPnl: 60,
                    // semi_auto (default mode) → no facade order → no clientOrderId
                    clientOrderId: undefined,
                }),
            );
        });

        it('returns position_already_closed when the partial reduce matches no rows', async () => {
            // The position was read before the transaction; if execute/reconcile closed or
            // shrank it in between, the UPDATE matches nothing. Booking the trade anyway
            // would leave a sell with realized PnL against an untouched position.
            const partialSellOrder = { ...fakeSellOrder, quantity: 4 };
            mockGetPendingOrderById.mockResolvedValue(partialSellOrder);
            mockGetOpenPositionBySymbol.mockResolvedValue({
                id: 1,
                symbol: 'AAPL',
                quantity: 10,
                avgPrice: '140',
                status: 'open',
            });
            mockReducePositionQuantity.mockResolvedValue(false);

            const res = await handler(makeApproveRequest(2, 'approve'));
            const body = await res.json();

            expect(body.note).toBe('position_already_closed');
            expect(mockInsertTrade).not.toHaveBeenCalled();
        });

        it('worst: 앞선 매도가 체결됐을 수 있으면 직접 산 주식은 팔지 않는다. 대기 주문은 되돌린다', async () => {
            mockUnsure.on = true;
            try {
                mockGetConfigValue.mockResolvedValue('semi_auto');
                mockGetPendingOrderById.mockResolvedValue(fakeSellOrder);
                mockGetOpenPositionBySymbol.mockResolvedValue(tenShares);
                mockGetSellableQuantity.mockResolvedValue(2);

                const res = await handler(makeApproveRequest(2, 'approve'));

                expect(res.status).toBe(422);
                expect((await res.json()).error).toContain('2주는 직접 산 주식이라 팔지 않습니다');
                expect(mockExecuteSellOrder).not.toHaveBeenCalled();
            } finally {
                mockUnsure.on = false;
            }
        });

        it('closes position fully when sell quantity >= position quantity', async () => {
            mockGetPendingOrderById.mockResolvedValue(fakeSellOrder); // quantity: 10
            mockGetOpenPositionBySymbol.mockResolvedValue({
                id: 1,
                symbol: 'AAPL',
                quantity: 10,
                avgPrice: '140',
                status: 'open',
            });

            const res = await handler(makeApproveRequest(2, 'approve'));
            const body = await res.json();

            expect(body.success).toBe(true);
            expect(mockClosePosition).toHaveBeenCalledWith(fakeDb, 1, 155);
            expect(mockReducePositionQuantity).not.toHaveBeenCalled();
            expect(mockInsertTrade).toHaveBeenCalledWith(
                fakeDb,
                expect.objectContaining({
                    side: 'sell',
                    quantity: 10,
                    // (sellPrice 155 − avgPrice 140) × 10
                    realizedPnl: 150,
                    clientOrderId: undefined,
                }),
            );
        });

        it('auto-mode full close carries clientOrderId (approve-${id}) + realizedPnl', async () => {
            mockGetConfigValue.mockImplementation((_db: unknown, key: string) => {
                if (key === 'trading_mode') return Promise.resolve('auto');
                return Promise.resolve(null);
            });
            mockGetPendingOrderById.mockResolvedValue(fakeSellOrder); // id 2, qty 10
            mockGetOpenPositionBySymbol.mockResolvedValue({
                id: 1,
                symbol: 'AAPL',
                quantity: 10,
                avgPrice: '140',
                status: 'open',
            });
            // Toss fills cleanly at 155 (avgFilledPrice), full qty
            mockExecuteSellOrder.mockResolvedValue({
                orderId: 'toss-1',
                status: 'filled',
                avgFilledPrice: 155,
                filledQuantity: 10,
            });

            const res = await handler(makeApproveRequest(2, 'approve'));
            const body = await res.json();

            expect(body.success).toBe(true);
            expect(mockInsertTrade).toHaveBeenCalledWith(
                expect.anything(),
                expect.objectContaining({
                    side: 'sell',
                    quantity: 10,
                    mode: 'auto',
                    clientOrderId: 'approve-2',
                    realizedPnl: 150,
                }),
            );
        });
    });

    // -----------------------------------------------------------------------
    // No-position sell: record trade + alert
    // -----------------------------------------------------------------------

    describe('팔 포지션이 없는 매도 승인: 그대로 내면 운영자가 직접 산 주식을 판다', () => {
        const live = () =>
            mockGetConfigValue.mockImplementation(async (_db: unknown, key: string) =>
                key === 'trading_mode' ? 'semi_auto' : null,
            );
        beforeEach(() => {
            live();
            mockGetPendingOrderById.mockResolvedValue(fakeSellOrder);
            mockGetSellableQuantity.mockResolvedValue(500);
        });
        afterEach(() => {
            mockInflight.orders = [];
        });

        it.each(['semi_auto', 'dry_run'])(
            'worst: 승인을 기다리는 사이 직접 청산했다: 내지도 적지도 않고 승인 요청을 닫는다 (%s)',
            async (mode) => {
                mockGetConfigValue.mockResolvedValue(mode);
                mockGetOpenPositionBySymbol.mockResolvedValue(undefined);
                const res = await handler(makeApproveRequest(2, 'approve'));
                expect(res.status).toBe(409);
                expect((await res.json()).error).toBe('Position already closed');
                expect(mockExecuteSellOrder).not.toHaveBeenCalled();
                expect(mockInsertTrade).not.toHaveBeenCalled();
                expect(mockRejectPendingOrder).toHaveBeenCalledWith(fakeDb, 2);
            },
        );

        it.each(['submitted', 'pending', 'partial'])(
            'worst: 청산 주문이 나가 있다(%s): 한 번 더 내지 않고, 승인 요청은 그대로 둔다',
            async (status) => {
                mockGetOpenPositionBySymbol.mockResolvedValue(tenShares);
                mockInflight.orders = [{ symbol: 'AAPL', side: 'sell', status }];
                const res = await handler(makeApproveRequest(2, 'approve'));
                expect(res.status).toBe(409);
                expect((await res.json()).error).toContain('이미 진행 중입니다');
                expect(mockExecuteSellOrder).not.toHaveBeenCalled();
                expect(mockApprovePendingOrder).not.toHaveBeenCalled();
                expect(mockRejectPendingOrder).not.toHaveBeenCalled();
            },
        );

        it('다른 종목, 매수, 결말을 모르는 매도는 막지 않는다. 청산을 막는 것은 좁게 한다', async () => {
            mockGetOpenPositionBySymbol.mockResolvedValue(tenShares);
            mockInflight.orders = [
                { symbol: 'NVDA', side: 'sell', status: 'pending' },
                { symbol: 'AAPL', side: 'buy', status: 'pending' },
                { symbol: 'AAPL', side: 'sell', status: 'error' },
            ];
            mockExecuteSellOrder.mockResolvedValue({
                orderId: 'o',
                status: 'filled',
                avgFilledPrice: 155,
                filledQuantity: 10,
            });
            expect((await handler(makeApproveRequest(2, 'approve'))).status).toBe(200);
            expect(mockExecuteSellOrder).toHaveBeenCalledWith('AAPL', 10, 'approve-2');
        });

        it('그사이 일부를 팔았으면 남은 만큼만 판다', async () => {
            mockGetOpenPositionBySymbol.mockResolvedValue({ ...tenShares, quantity: 4 });
            mockExecuteSellOrder.mockResolvedValue({
                orderId: 'o',
                status: 'filled',
                avgFilledPrice: 155,
                filledQuantity: 4,
            });
            await handler(makeApproveRequest(2, 'approve'));
            expect(mockExecuteSellOrder).toHaveBeenCalledWith('AAPL', 4, 'approve-2');
            expect(mockClosePosition).toHaveBeenCalled();
        });
    });

    describe('no-position sell guard', () => {
        it('records trade with warning and sends error email when the position disappears while the order fills', async () => {
            mockGetPendingOrderById.mockResolvedValue(fakeSellOrder);
            mockGetOpenPositionBySymbol.mockResolvedValueOnce(tenShares).mockResolvedValue(null);

            const res = await handler(makeApproveRequest(2, 'approve'));
            const body = await res.json();

            expect(body.success).toBe(true);
            expect(mockInsertTrade).toHaveBeenCalledWith(
                fakeDb,
                expect.objectContaining({
                    symbol: 'AAPL',
                    side: 'sell',
                    reason: expect.stringContaining('포지션 미확인'),
                }),
            );
            expect(mockClosePosition).not.toHaveBeenCalled();
            expect(mockReducePositionQuantity).not.toHaveBeenCalled();
            expect(mockSendErrorEmail).toHaveBeenCalledWith(
                '포지션 미확인 매도: AAPL',
                expect.stringContaining('DB에 해당 포지션이 없습니다'),
                'ops@example.com',
            );
        });
    });

    // -----------------------------------------------------------------------
    // Position averaging on duplicate buy
    // -----------------------------------------------------------------------

    describe('position averaging on buy', () => {
        it('averages into existing position instead of opening a new one', async () => {
            mockGetOpenPositionBySymbol.mockResolvedValue({
                id: 1,
                symbol: 'AAPL',
                quantity: 10,
                avgPrice: '140',
                status: 'open',
            });

            const res = await handler(makeApproveRequest(1, 'approve'));
            const body = await res.json();

            expect(body.success).toBe(true);
            expect(mockAverageIntoPosition).toHaveBeenCalledWith(fakeDb, 1, 5, 150);
            expect(mockOpenPosition).not.toHaveBeenCalled();
            expect(mockInsertTrade).toHaveBeenCalledWith(
                fakeDb,
                expect.objectContaining({
                    reason: expect.stringContaining('기존 포지션에 추가'),
                }),
            );
        });

        it('opens new position when no existing position', async () => {
            mockGetOpenPositionBySymbol.mockResolvedValue(null);

            await handler(makeApproveRequest(1, 'approve'));

            expect(mockOpenPosition).toHaveBeenCalled();
            expect(mockAverageIntoPosition).not.toHaveBeenCalled();
        });
    });

    // -----------------------------------------------------------------------
    // Regular session gate (A5c)
    // -----------------------------------------------------------------------

    describe('regular session gate (A5c)', () => {
        it('refuses approval when the regular session is closed, without mutating the order', async () => {
            mockSessionOpen.mockReturnValue(false);

            const res = await handler(makeApproveRequest(1, 'approve'));
            const body = await res.json();

            expect(res.status).toBe(409);
            expect(body.error).toBeTruthy();
            expect(mockApprovePendingOrder).not.toHaveBeenCalled();
            expect(mockRevertPendingOrder).not.toHaveBeenCalled();
            expect(mockRejectPendingOrder).not.toHaveBeenCalled();
            expect(mockExecuteBuyOrder).not.toHaveBeenCalled();
            expect(mockInsertTrade).not.toHaveBeenCalled();
        });

        it('still allows reject when the session is closed', async () => {
            mockSessionOpen.mockReturnValue(false);

            const res = await handler(makeApproveRequest(1, 'reject'));
            const body = await res.json();

            expect(res.status).toBe(200);
            expect(body.success).toBe(true);
            expect(mockRejectPendingOrder).toHaveBeenCalledWith(fakeDb, 1);
        });

        it('proceeds normally when the session is open', async () => {
            mockSessionOpen.mockReturnValue(true);

            const res = await handler(makeApproveRequest(1, 'approve'));

            expect(res.status).toBe(200);
            expect(mockInsertTrade).toHaveBeenCalled();
        });
    });
});
