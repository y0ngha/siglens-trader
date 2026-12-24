import { MemoryRouter } from 'react-router';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, afterEach, beforeEach } from 'vitest';
import { StatusPage } from '../Status';
import { api } from '@/lib/api';

// 계좌 칸은 자기 테스트가 본다.
vi.mock('@/components/MyAccounts', () => ({ MyAccounts: () => null }));
vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: {
        getStatus: vi.fn(),
        getPositions: vi.fn(),
        getTrades: vi.fn(),
        getConfig: vi.fn(),
        dismissAlert: vi.fn(),
        getCronRuns: vi.fn(),
        getCronDecisions: vi.fn(),
    },
}));

const mockedApi = vi.mocked(api);

function renderWithQuery(component: React.ReactElement) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    return render(
        <QueryClientProvider client={queryClient}>
            <MemoryRouter>{component}</MemoryRouter>
        </QueryClientProvider>,
    );
}

const defaultStatus = {
    running: true,
    tradingMode: 'paper',
    activePositions: 3,
    todayTrades: 7,
};

const mockPositions = [
    {
        id: 1,
        symbol: 'AAPL',
        side: 'long',
        quantity: 5,
        avgPrice: '189.50',
        currentPrice: '195.20',
        stopPrice: '180.00',
        openedAt: '2026-05-21T10:00:00Z',
        status: 'open',
    },
    {
        id: 2,
        symbol: 'NVDA',
        side: 'long',
        quantity: 3,
        avgPrice: '875.20',
        currentPrice: '892.50',
        stopPrice: null,
        openedAt: '2026-05-19T10:00:00Z',
        status: 'open',
    },
];

const mockTrades = [
    {
        id: 1,
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        quantity: 5,
        price: '189.50',
        executedAt: '2026-05-24T14:30:00Z',
        reason: null,
        mode: 'paper',
        dismissedAt: null,
    },
    {
        id: 2,
        symbol: 'NVDA',
        side: 'buy',
        orderType: 'market',
        quantity: 3,
        price: '875.20',
        executedAt: '2026-05-23T10:00:00Z',
        reason: null,
        mode: 'paper',
        dismissedAt: null,
    },
    {
        id: 3,
        symbol: 'TSLA',
        side: 'sell',
        orderType: 'market',
        quantity: 5,
        price: '255.30',
        executedAt: '2026-05-22T15:00:00Z',
        reason: null,
        mode: 'paper',
        dismissedAt: null,
    },
    {
        id: 4,
        symbol: 'GOOGL',
        side: 'buy',
        orderType: 'market',
        quantity: 4,
        price: '176.30',
        executedAt: '2026-05-21T09:00:00Z',
        reason: null,
        mode: 'paper',
        dismissedAt: null,
    },
    {
        id: 5,
        symbol: 'GOOGL',
        side: 'sell',
        orderType: 'market',
        quantity: 4,
        price: '181.90',
        executedAt: '2026-05-20T12:00:00Z',
        reason: null,
        mode: 'paper',
        dismissedAt: null,
    },
];

describe('StatusPage', () => {
    afterEach(() => vi.useRealTimers());
    beforeEach(() => {
        // "10분 전의 판단"이 뉴욕 자정 바로 뒤에는 어제 것이 된다. 시계만 한낮에 세워 둔다.
        vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T17:00:00Z') });
        vi.clearAllMocks();
        mockedApi.getPositions.mockResolvedValue([]);
        mockedApi.getTrades.mockResolvedValue([]);
        mockedApi.getCronRuns.mockResolvedValue({ runs: [] });
        mockedApi.getCronDecisions.mockResolvedValue({ decisions: [] });
        mockedApi.getConfig.mockResolvedValue({
            config: [{ key: 'mr_max_hold_days', value: 10, updatedAt: '' }],
            watchlist: [
                { id: 1, symbol: 'AAPL', companyName: 'Apple Inc.', enabled: true, createdAt: '' },
                {
                    id: 2,
                    symbol: 'NVDA',
                    companyName: 'NVIDIA Corp.',
                    enabled: true,
                    createdAt: '',
                },
            ],
            analysis: [],
            notification: [],
        });
    });

    it('shows loading skeleton initially', () => {
        mockedApi.getStatus.mockReturnValue(new Promise(() => {}));
        renderWithQuery(<StatusPage />);
        expect(screen.getByLabelText('로딩 중')).toBeInTheDocument();
    });

    it('displays status data when loaded', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('시스템 상태')).toBeInTheDocument();
        });

        expect(screen.getByText('실행 중')).toBeInTheDocument();
        expect(screen.getByText('모의투자')).toBeInTheDocument();
        expect(screen.getByText('3')).toBeInTheDocument();
        expect(screen.getByText('7')).toBeInTheDocument();
    });

    it('지수 트랙의 가상 성과와 가상 보유를 보여 준다', async () => {
        mockedApi.getStatus.mockResolvedValue({
            ...defaultStatus,
            indexDip: {
                open: [{ symbol: 'QQQ', entryDate: '2026-12-16', entryPrice: 612.4 }],
                '1x': { closed: 12, winRate: 0.58, avgReturn: -0.0061 },
                '3x': { closed: 0, winRate: null, avgReturn: null },
            },
        });
        renderWithQuery(<StatusPage />);
        const card = await screen.findByTestId('index-dip');
        expect(card).toHaveTextContent('12건, 승률 58%, 평균 -0.61%');
        expect(card).toHaveTextContent('청산 기록 없음');
        expect(card).toHaveTextContent('QQQ $612.40');
    });

    it('지수 트랙 기록을 못 읽으면 카드를 그리지 않는다', async () => {
        mockedApi.getStatus.mockResolvedValue({ ...defaultStatus, indexDip: null });
        renderWithQuery(<StatusPage />);
        await screen.findByText('시스템 상태');
        expect(screen.queryByTestId('index-dip')).toBeNull();
    });

    describe('자동 사이징 (2026-10-05): 총자산에서 도출한 칸 수, 한도', () => {
        const sizing = {
            equity: 2000,
            slots: 4,
            slotsSource: 'prices' as const,
            coverage: 0.79,
            priceCount: 39,
            slotBudget: 500,
            maxPositionSize: 500,
            maxTotalExposure: 2000,
            dailyLossLimit: 80,
            at: '2026-10-05T19:45:00Z',
        };
        const row = async () => {
            renderWithQuery(<StatusPage />);
            return screen.findByTestId('auto-sizing');
        };

        it('칸 수, 칸당 금액, 손실 한도를 보여 준다', async () => {
            mockedApi.getStatus.mockResolvedValue({ ...defaultStatus, sizing });
            expect(await row()).toHaveTextContent('4칸, 칸당 $500.00, 손실 한도 $80.00');
        });

        it('시세로 계산한 런이 아니면 이전 판단의 칸 수임을 밝힌다', async () => {
            mockedApi.getStatus.mockResolvedValue({
                ...defaultStatus,
                sizing: { ...sizing, slotsSource: 'carried' },
            });
            expect(await row()).toHaveTextContent('이전 판단의 칸 수');
        });

        it('잔고를 못 읽은 런은 금액 없이 그 사실만', async () => {
            mockedApi.getStatus.mockResolvedValue({
                ...defaultStatus,
                sizing: {
                    ...sizing,
                    equity: null,
                    slotBudget: null,
                    maxPositionSize: null,
                    maxTotalExposure: null,
                    dailyLossLimit: null,
                    slotsSource: 'default',
                    slots: 8,
                },
            });
            const el = await row();
            expect(el).toHaveTextContent('8칸, 잔고 조회 실패');
            expect(el).not.toHaveTextContent('$');
        });

        it('기록이 없으면 그렇게 쓴다', async () => {
            mockedApi.getStatus.mockResolvedValue({ ...defaultStatus, sizing: null });
            expect(await row()).toHaveTextContent('아직 판단 기록 없음');
        });
    });

    it('displays stopped state correctly', async () => {
        mockedApi.getStatus.mockResolvedValue({
            running: false,
            tradingMode: 'auto',
            activePositions: 0,
            todayTrades: 0,
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('정지')).toBeInTheDocument();
        });

        expect(screen.getByText('자동')).toBeInTheDocument();
    });

    it('displays semi_auto mode label', async () => {
        mockedApi.getStatus.mockResolvedValue({
            running: true,
            tradingMode: 'semi_auto',
            activePositions: 1,
            todayTrades: 2,
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('반자동')).toBeInTheDocument();
        });
    });

    it('shows error message on failure', async () => {
        mockedApi.getStatus.mockRejectedValue(new Error('Network error'));

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByRole('alert')).toBeInTheDocument();
        });

        expect(screen.getByText('오류: Network error')).toBeInTheDocument();
    });

    // --- Health status indicator tests ---

    it('shows green "정상 운영" when system is running and has trades today', async () => {
        mockedApi.getStatus.mockResolvedValue({
            running: true,
            tradingMode: 'auto',
            activePositions: 2,
            todayTrades: 5,
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('정상 운영')).toBeInTheDocument();
        });
    });

    it('a day without trades is not a problem: running, no trades today', async () => {
        mockedApi.getStatus.mockResolvedValue({
            running: true,
            tradingMode: 'paper',
            activePositions: 1,
            todayTrades: 0,
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('정상, 오늘 거래 없음')).toBeInTheDocument();
        });
    });

    it('shows red "시스템 정지" when system is not running', async () => {
        mockedApi.getStatus.mockResolvedValue({
            running: false,
            tradingMode: 'paper',
            activePositions: 0,
            todayTrades: 0,
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('시스템 정지')).toBeInTheDocument();
        });
    });

    it('has health status aria-label for accessibility', async () => {
        mockedApi.getStatus.mockResolvedValue({
            running: true,
            tradingMode: 'paper',
            activePositions: 0,
            todayTrades: 3,
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByLabelText('전체 건강 상태')).toBeInTheDocument();
        });
    });

    it('displays dry_run mode as 모의투자', async () => {
        mockedApi.getStatus.mockResolvedValue({
            running: true,
            tradingMode: 'dry_run',
            activePositions: 0,
            todayTrades: 0,
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('모의투자')).toBeInTheDocument();
        });
    });

    // --- Portfolio (계좌 상태) tests ---

    it('calculates portfolio values from positions data', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue(mockPositions);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByTestId('total-invested')).toBeInTheDocument();
        });

        // totalInvested = (189.50 * 5) + (875.20 * 3) = 947.50 + 2625.60 = 3573.10
        expect(screen.getByTestId('total-invested')).toHaveTextContent('$3,573.10');
        // currentValue = (195.20 * 5) + (892.50 * 3) = 976.00 + 2677.50 = 3653.50
        expect(screen.getByTestId('current-value')).toHaveTextContent('$3,653.50');
        // pnl = (3653.50 - 3573.10) / 3573.10 * 100 = 2.25%
        expect(screen.getByTestId('pnl-percent')).toHaveTextContent('+2.25%');
    });

    it('shows $0.00 and 0% when no positions', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue([]);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByTestId('total-invested')).toBeInTheDocument();
        });

        expect(screen.getByTestId('total-invested')).toHaveTextContent('$0.00');
        expect(screen.getByTestId('current-value')).toHaveTextContent('$0.00');
        expect(screen.getByTestId('pnl-percent')).toHaveTextContent('0.00%');
    });

    it('uses avgPrice as fallback when currentPrice is missing', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                side: 'long',
                quantity: 10,
                avgPrice: '150.00',
                openedAt: '2026-05-20T10:00:00Z',
                status: 'open',
            },
        ]);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByTestId('total-invested')).toBeInTheDocument();
        });

        // Without currentPrice, both invested and current use avgPrice
        expect(screen.getByTestId('total-invested')).toHaveTextContent('$1,500.00');
        expect(screen.getByTestId('current-value')).toHaveTextContent('$1,500.00');
        expect(screen.getByTestId('pnl-percent')).toHaveTextContent('0.00%');
    });

    it('shows position symbols as compact chips', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue(mockPositions);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            // "2종목" appears for both holdings count and watchlist count
            expect(screen.getAllByText('2종목').length).toBeGreaterThanOrEqual(1);
        });

        // AAPL and NVDA appear in both holdings chips and watchlist chips
        expect(screen.getAllByText('AAPL').length).toBeGreaterThanOrEqual(1);
        expect(screen.getAllByText('NVDA').length).toBeGreaterThanOrEqual(1);
    });

    it('shows green pnl color for profit', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue(mockPositions);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByTestId('pnl-percent')).toBeInTheDocument();
        });

        expect(screen.getByTestId('pnl-percent')).toHaveClass('text-green-400');
    });

    it('shows red pnl color for loss', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                side: 'long',
                quantity: 10,
                avgPrice: '200.00',
                currentPrice: '180.00',
                openedAt: '2026-05-20T10:00:00Z',
                status: 'open',
            },
        ]);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByTestId('pnl-percent')).toBeInTheDocument();
        });

        expect(screen.getByTestId('pnl-percent')).toHaveClass('text-red-400');
        expect(screen.getByTestId('pnl-percent')).toHaveTextContent('-10.00%');
    });

    // --- Recent trades (최근 활동) tests ---

    it('displays multiple recent trades', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue(mockTrades);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getAllByText('AAPL').length).toBeGreaterThanOrEqual(1);
        });

        expect(screen.getAllByText('NVDA').length).toBeGreaterThanOrEqual(1);
        // TSLA only appears in trades, not in default watchlist mock
        expect(screen.getByText('TSLA')).toBeInTheDocument();
        // GOOGL appears in trades (2x: buy + sell)
        expect(screen.getAllByText('GOOGL').length).toBeGreaterThanOrEqual(2);
    });

    it('shows buy/sell badges for recent trades', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue(mockTrades);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getAllByText('AAPL').length).toBeGreaterThanOrEqual(1);
        });

        const buyBadges = screen.getAllByText('매수');
        const sellBadges = screen.getAllByText('매도');
        expect(buyBadges.length).toBe(3); // AAPL, NVDA, GOOGL
        expect(sellBadges.length).toBe(2); // TSLA, GOOGL
    });

    it('shows prices for recent trades', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue(mockTrades);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getAllByText('$189.50').length).toBeGreaterThanOrEqual(1);
        });

        expect(screen.getByText('$875.20')).toBeInTheDocument();
        expect(screen.getByText('$255.30')).toBeInTheDocument();
    });

    it('limits recent trades to max 10', async () => {
        const manyTrades = Array.from({ length: 15 }, (_, i) => ({
            id: i + 1,
            symbol: `SYM${i}`,
            side: 'buy' as const,
            orderType: 'market',
            quantity: 1,
            price: '100.00',
            executedAt: new Date(Date.now() - i * 3600000).toISOString(),
            reason: null,
            mode: 'paper',
            dismissedAt: null,
        }));
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue(manyTrades);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('SYM0')).toBeInTheDocument();
        });

        expect(screen.getByText('SYM9')).toBeInTheDocument();
        expect(screen.queryByText('SYM10')).not.toBeInTheDocument();
    });

    it('shows "거래 내역 없음" when no trades', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue([]);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('거래 내역 없음')).toBeInTheDocument();
        });
    });

    // --- Skipped trades alert tests ---

    it('displays skipped trades alert section when skipped trades exist', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue([
            {
                id: 10,
                symbol: 'META',
                side: 'buy',
                orderType: 'market',
                quantity: 0,
                price: '520.00',
                executedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(), // 1 hour ago (within 24h TTL)
                reason: '잔고 부족: 신호 75/100 매수 신호 발생했으나 최대 노출 한도 초과로 미실행',
                mode: 'skipped',
                dismissedAt: null,
            },
        ]);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('경고')).toBeInTheDocument();
        });

        // META appears in both alert section and recent trades section
        expect(screen.getAllByText('META')).toHaveLength(2);
        expect(screen.getByText('잔고 부족')).toBeInTheDocument();
        expect(
            screen.getByText(
                '잔고 부족: 신호 75/100 매수 신호 발생했으나 최대 노출 한도 초과로 미실행',
            ),
        ).toBeInTheDocument();
    });

    it('does not show alert section when no skipped trades', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue(mockTrades);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('시스템 상태')).toBeInTheDocument();
        });

        expect(screen.queryByText('경고')).not.toBeInTheDocument();
    });

    it('hides skipped trades older than 24 hours', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue([
            {
                id: 10,
                symbol: 'META',
                side: 'buy',
                orderType: 'market',
                quantity: 0,
                price: '520.00',
                executedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), // 25 hours ago (beyond 24h TTL)
                reason: '잔고 부족: 미실행',
                mode: 'skipped',
                dismissedAt: null,
            },
        ]);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('시스템 상태')).toBeInTheDocument();
        });

        // The skipped trade is older than 24h, so the alert section should not appear
        expect(screen.queryByText('경고')).not.toBeInTheDocument();
    });

    it('limits skipped trades alert to 5 items', async () => {
        const skippedTrades = Array.from({ length: 7 }, (_, i) => ({
            id: 100 + i,
            symbol: `SYM${i}`,
            side: 'buy',
            orderType: 'market',
            quantity: 0,
            price: '100.00',
            executedAt: new Date(Date.now() - i * 3600000).toISOString(),
            reason: '잔고 부족: 미실행',
            mode: 'skipped',
            dismissedAt: null,
        }));
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue(skippedTrades);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('경고')).toBeInTheDocument();
        });

        // SYM0-SYM4 appear in both alert (max 5) and recent trades (max 10)
        // SYM5, SYM6 only appear in recent trades (not in alert which is limited to 5)
        expect(screen.getAllByText('SYM0')).toHaveLength(2); // alert + recent trades
        expect(screen.getAllByText('SYM4')).toHaveLength(2); // alert + recent trades
        // SYM5 and SYM6 appear only in recent trades, not in the alert
        expect(screen.getAllByText('SYM5')).toHaveLength(1); // recent trades only
        expect(screen.getAllByText('SYM6')).toHaveLength(1); // recent trades only
    });

    // --- "오늘의 판단" — the execute run whose decisionPhase is 'done' today (§4.1, C1) ---
    //
    // The *latest* execute run is almost never the decision run (later risk-only ticks or
    // market_closed skips replace it). Counts come straight from that run's
    // summary.decisionsByAction — the separate cron-decisions call is gone.
    //
    // Timestamps are relative to the fixed clock above: minutes ago is "today", more than 24h
    // ago is "yesterday". Only `Date` is faked, so React Query's polling and waitFor still run.

    function decisionRun(overrides: Partial<Record<string, unknown>> = {}) {
        const startedAt = new Date(Date.now() - 10 * 60_000).toISOString();
        return {
            id: 1,
            runId: 'run-exec-1',
            cronType: 'execute',
            status: 'completed',
            outcome: 'completed',
            startedAt,
            finishedAt: startedAt,
            durationMs: 1000,
            summary: {
                symbolsEvaluated: 2,
                decisionPhase: 'done',
                decisionsByAction: {},
                ...overrides,
            },
            error: null,
            createdAt: startedAt,
        };
    }

    it('shows 오늘의 판단 counts from the decisionPhase:done run today', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [decisionRun({ decisionsByAction: { mr_buy: 1, mr_skip_budget: 1 } })],
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('오늘의 판단')).toBeInTheDocument();
        });

        expect(screen.getByText('매수 1')).toBeInTheDocument();
        expect(screen.getByText('예산 부족 1')).toBeInTheDocument();
        expect(screen.getByText('한도 차단 0')).toBeInTheDocument();
        expect(mockedApi.getCronDecisions).not.toHaveBeenCalled();
    });

    it('counts orders still waiting apart from buys: the action does not say which side they are', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                decisionRun({
                    decisionsByAction: {
                        mr_buy: 1,
                        order_submitted: 1,
                        order_partial: 1,
                        skipped_insufficient_cash: 1,
                        skipped_no_buying_power: 1,
                    },
                }),
            ],
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('매수 1')).toBeInTheDocument();
        });
        expect(screen.getByText('체결 대기 2')).toBeInTheDocument();
        expect(screen.getByText('예산 부족 2')).toBeInTheDocument();
    });

    it('adds up every account, index entries and sells included, and says when one has not decided yet', async () => {
        const accounts = ['toss', 'meritz'].map((broker) => ({
            broker,
            cashBalance: 100,
            activePositions: 0,
        }));
        mockedApi.getStatus.mockResolvedValue({ ...defaultStatus, accounts } as never);
        const toss = decisionRun({
            decisionsByAction: { mr_buy: 1, idx_entry: 2, mr_exit_ma5: 1, idx_skip_budget: 1 },
        });
        const meritz = decisionRun({
            decisionsByAction: { mr_buy: 1, mr_exit_time: 1, idx_exit: 1, idx_data_error: 1 },
        });
        mockedApi.getCronRuns.mockResolvedValue({ runs: [toss] });
        const view = renderWithQuery(<StatusPage />);
        expect(await screen.findByText('매수 3')).toBeInTheDocument();
        expect(screen.getByRole('heading', { name: /오늘의 판단/ })).toHaveTextContent(
            '오늘의 판단 (계좌 2개 중 1개)',
        );
        view.unmount();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [meritz, toss] });
        renderWithQuery(<StatusPage />);
        expect(await screen.findByText('매수 4')).toBeInTheDocument();
        for (const text of ['매도 3', '예산 부족 1', '데이터 오류']) {
            expect(screen.getByText(text)).toBeInTheDocument();
        }
        expect(screen.getByRole('heading', { name: '오늘의 판단' })).toBeInTheDocument();
    });

    it('says that the stops of the bot are off too when trading is off', async () => {
        mockedApi.getStatus.mockResolvedValue({ ...defaultStatus, tradingEnabled: false });
        renderWithQuery(<StatusPage />);
        expect(await screen.findByText(/봇 주식의 손절도 멈춰 있습니다/)).toBeInTheDocument();
    });

    it('names the rule that sells each position; without it, the default rule', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue([
            {
                ...mockPositions[0],
                symbol: 'SPY',
                exitRule: 'index',
                maxHoldDays: 5,
                holdDays: 2,
                // the RSI(2) rule filled these while the group was off; the index rule uses neither
                stopPrice: '610.00',
                targetPrice: '684.20',
            },
            mockPositions[1],
        ] as never);
        renderWithQuery(<StatusPage />);
        const mobile = await screen.findByTestId('position-targets-mobile');
        expect(mobile.children[0]).toHaveTextContent(/손절없음보유 기한2 \/ 5거래일$/);
        expect(mobile.children[1]).toHaveTextContent(
            /마감 때 매도5일선 넘으면손절계산 전보유 기한최대 10거래일$/,
        );
        expect(screen.queryByText(/684\.20/)).not.toBeInTheDocument();
        expect(screen.queryByText(/610\.00/)).not.toBeInTheDocument();
    });

    it('shows limits per account: the trade limit and the sizing are not shared between accounts', async () => {
        const sizing = (slots: number, dailyLossLimit: number) => ({
            slots,
            slotsSource: 'prices',
            equity: 10_000,
            slotBudget: 1_000,
            dailyLossLimit,
        });
        mockedApi.getStatus.mockResolvedValue({
            ...defaultStatus,
            todayTrades: 15,
            maxTradesPerDay: 20,
            sizing: sizing(5, 160),
            accounts: [
                { broker: 'toss', todayTrades: 12, sizing: sizing(5, 160) },
                { broker: 'meritz', todayTrades: 3, sizing: sizing(4, 143) },
            ],
        } as never);
        renderWithQuery(<StatusPage />);
        const trades = (await screen.findByText('오늘 봇 거래')).parentElement!;
        // the sum (15) next to a per-account limit (20) would read as "5 left"
        expect(trades).toHaveTextContent('오늘 봇 거래토스 12 / 20메리츠 3 / 20');
        const line = await screen.findByTestId('auto-sizing');
        expect(line).toHaveTextContent('토스 5칸, 칸당 $1,000.00, 손실 한도 $160.00');
        expect(line).toHaveTextContent('메리츠 4칸, 칸당 $1,000.00, 손실 한도 $143.00');
    });

    it('봇 예산이 있는 계좌가 있으면 지금 예산과 산 금액을 계좌별로 적는다', async () => {
        const account = (broker: string, limit: number | null, invested = 0) => ({
            broker,
            cashBalance: 9000,
            activePositions: 0,
            todayTrades: 0,
            sizing: null,
            invested,
            botBudget: limit === null ? null : { limit, realized: 0, since: '' },
        });
        mockedApi.getStatus.mockResolvedValue({
            ...defaultStatus,
            accounts: [
                account('toss', null, 500),
                account('meritz', 2700, 1000),
                account('paper', 0),
            ],
        } as never);
        renderWithQuery(<StatusPage />);
        expect(await screen.findByTestId('bot-budget')).toHaveTextContent(
            '토스 제한 없음메리츠 $1,000.00 / $2,700.00가상계좌 새로 사지 않음',
        );
    });

    it('총자산이 0인 계좌의 사이징은 칸 수를 늘어놓지 않는다', async () => {
        const sizing = { slots: 1, slotsSource: 'prices', slotBudget: 0, dailyLossLimit: 0 };
        mockedApi.getStatus.mockResolvedValue({
            ...defaultStatus,
            sizing: { ...sizing, equity: 0 },
        } as never);
        renderWithQuery(<StatusPage />);
        expect(await screen.findByTestId('auto-sizing')).toHaveTextContent(/^쓸 돈 없음$/);
    });

    it('봇 예산을 정한 계좌가 없으면 그 줄이 없다', async () => {
        mockedApi.getStatus.mockResolvedValue({
            ...defaultStatus,
            accounts: [{ broker: 'toss', cashBalance: 1, todayTrades: 0, botBudget: null }],
        } as never);
        renderWithQuery(<StatusPage />);
        await screen.findByTestId('auto-sizing');
        expect(screen.queryByTestId('bot-budget')).not.toBeInTheDocument();
    });

    it('shows the 국면 필터로 진입 없음 tag when mr_regime_off occurred', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [decisionRun({ decisionsByAction: { mr_regime_off: 1 } })],
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('국면 필터로 진입 없음')).toBeInTheDocument();
        });
    });

    it('shows the SPY 50일선 보유 제한 tag with the cut count when mr_skip_soft_regime occurred', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [decisionRun({ decisionsByAction: { mr_buy: 1, mr_skip_soft_regime: 2 } })],
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('SPY 50일선 보유 제한 2')).toBeInTheDocument();
        });
    });

    it('does not show the 보유 제한 tag when the cap cut nothing', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [decisionRun({ decisionsByAction: { mr_buy: 1 } })],
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('매수 1')).toBeInTheDocument();
        });
        expect(screen.queryByText(/SPY 50일선 보유 제한/)).not.toBeInTheDocument();
    });

    it('shows a neutral "오늘 판단 전" state when there is no execute run yet', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getCronRuns.mockResolvedValue({ runs: [] });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('오늘의 판단')).toBeInTheDocument();
        });

        expect(screen.getByText('오늘 판단 전')).toBeInTheDocument();
        expect(screen.queryByText(/매수 \d/)).not.toBeInTheDocument();
        expect(mockedApi.getCronDecisions).not.toHaveBeenCalled();
    });

    it('does not hide the decision run behind a later non-decision tick', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                // Newest first (matches backend order) — a later risk-only tick with no
                // decision, then the actual decision run earlier the same day.
                {
                    id: 2,
                    runId: 'run-exec-2',
                    cronType: 'execute',
                    status: 'completed',
                    outcome: 'completed',
                    startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
                    finishedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
                    durationMs: 500,
                    summary: { symbolsEvaluated: 2 },
                    error: null,
                    createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
                },
                decisionRun({ decisionsByAction: { mr_buy: 2 } }),
            ],
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('매수 2')).toBeInTheDocument();
        });
    });

    it("does not show yesterday's done run as today's decision", async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        // >24h ago always lands on a different NY calendar date than "now", regardless
        // of the host's timezone or the current time of day.
        const yesterday = new Date(Date.now() - 30 * 3600_000).toISOString();
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    ...decisionRun({ decisionsByAction: { mr_buy: 5 } }),
                    startedAt: yesterday,
                    finishedAt: yesterday,
                    createdAt: yesterday,
                },
            ],
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('오늘의 판단')).toBeInTheDocument();
        });

        expect(screen.getByText('오늘 판단 전')).toBeInTheDocument();
        expect(screen.queryByText('매수 5')).not.toBeInTheDocument();
    });

    // --- Dismiss alert tests ---

    it('shows dismiss button on skipped trade alerts', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue([
            {
                id: 10,
                symbol: 'META',
                side: 'buy',
                orderType: 'market',
                quantity: 0,
                price: '520.00',
                executedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
                reason: '잔고 부족',
                mode: 'skipped',
                dismissedAt: null,
            },
        ]);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('경고')).toBeInTheDocument();
        });

        expect(screen.getByRole('button', { name: '확인' })).toBeInTheDocument();
    });

    it('calls dismissAlert API when dismiss button is clicked', async () => {
        const user = userEvent.setup();
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue([
            {
                id: 10,
                symbol: 'META',
                side: 'buy',
                orderType: 'market',
                quantity: 0,
                price: '520.00',
                executedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
                reason: '잔고 부족',
                mode: 'skipped',
                dismissedAt: null,
            },
        ]);
        mockedApi.dismissAlert.mockResolvedValue({ success: true });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByRole('button', { name: '확인' })).toBeInTheDocument();
        });

        await user.click(screen.getByRole('button', { name: '확인' }));

        expect(mockedApi.dismissAlert).toHaveBeenCalledWith(10);
    });

    it('hides dismissed alerts from the alert section', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue([
            {
                id: 10,
                symbol: 'META',
                side: 'buy',
                orderType: 'market',
                quantity: 0,
                price: '520.00',
                executedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
                reason: '잔고 부족',
                mode: 'skipped',
                dismissedAt: '2026-05-25T00:00:00Z',
            },
        ]);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('시스템 상태')).toBeInTheDocument();
        });

        // The alert section should not appear since the only skipped trade is dismissed
        expect(screen.queryByText('경고')).not.toBeInTheDocument();
    });

    it('shows relative time on skipped trade alerts', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getTrades.mockResolvedValue([
            {
                id: 10,
                symbol: 'META',
                side: 'buy',
                orderType: 'market',
                quantity: 0,
                price: '520.00',
                executedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(), // 2 hours ago
                reason: '잔고 부족',
                mode: 'skipped',
                dismissedAt: null,
            },
        ]);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('경고')).toBeInTheDocument();
        });

        // "2시간 전" appears in both the alert section and recent trades section
        expect(screen.getAllByText('2시간 전')).toHaveLength(2);
    });

    // --- Position targets mobile/desktop render tests ---

    it('renders position-targets mobile cards and desktop table for open positions', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue(mockPositions);

        const { container } = renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByTestId('position-targets-mobile')).toBeInTheDocument();
        });

        expect(screen.getByTestId('position-targets-table')).toBeInTheDocument();

        // Mobile cards: each position shows the disaster stop and the exit rule text
        const mobileSection = container.querySelector('[data-testid="position-targets-mobile"]')!;
        expect(mobileSection).toHaveTextContent('AAPL');
        expect(mobileSection).toHaveTextContent('NVDA');
        expect(mobileSection).toHaveTextContent('매수가');
        expect(mobileSection).toHaveTextContent('현재가');
        expect(mobileSection).toHaveTextContent('마감 때 매도');
        expect(mobileSection).toHaveTextContent('보유');
    });

    it('lists every open position in the targets section, not just the first five', async () => {
        const symbols = ['QCOM', 'ARM', 'LRCX', 'AMAT', 'HOOD', 'MSTR', 'TSM', 'NVDA'];
        const manyPositions = symbols.map((symbol, i) => ({
            ...mockPositions[0],
            id: 100 + i,
            symbol,
        }));
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue(manyPositions);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByTestId('position-targets-table')).toBeInTheDocument();
        });

        const table = screen.getByTestId('position-targets-table');
        const mobile = screen.getByTestId('position-targets-mobile');
        expect(table.querySelectorAll('tbody tr')).toHaveLength(symbols.length);
        for (const symbol of symbols) {
            expect(table).toHaveTextContent(symbol);
            expect(mobile).toHaveTextContent(symbol);
        }
        expect(table).not.toHaveTextContent('개 포지션');
    });

    // --- Disaster stop display (from positions.stopPrice, §3/§6) ---

    it('shows the disaster stop price for a position with a stopPrice', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue(mockPositions);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByTestId('position-targets-mobile')).toBeInTheDocument();
        });

        expect(screen.getAllByText('$180.00')).toHaveLength(2);
    });

    it('shows "계산 전" for a null stopPrice when mr_stop_atr > 0 (C3)', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue(mockPositions);
        mockedApi.getConfig.mockResolvedValue({
            config: [
                { key: 'mr_max_hold_days', value: 10, updatedAt: '' },
                { key: 'mr_stop_atr', value: 5, updatedAt: '' },
            ],
            watchlist: [],
            analysis: [],
            notification: [],
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByTestId('position-targets-mobile')).toBeInTheDocument();
        });

        // NVDA has a null stopPrice but the disaster stop is still on — it's a position
        // opened via approval/recovery awaiting the next tick's backfill (§4.2), not one
        // where the stop is turned off.
        expect(screen.getAllByText('계산 전')).toHaveLength(2);
        expect(screen.getByTestId('position-targets-table')).not.toHaveTextContent('없음');
    });

    it('shows "없음" for a null stopPrice only when mr_stop_atr = 0 (C3)', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue(mockPositions);
        mockedApi.getConfig.mockResolvedValue({
            config: [
                { key: 'mr_max_hold_days', value: 10, updatedAt: '' },
                { key: 'mr_stop_atr', value: 0, updatedAt: '' },
            ],
            watchlist: [],
            analysis: [],
            notification: [],
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByTestId('position-targets-mobile')).toBeInTheDocument();
        });

        await waitFor(() =>
            expect(screen.getByTestId('position-targets-table')).toHaveTextContent('없음'),
        );
        expect(screen.queryByText('계산 전')).not.toBeInTheDocument();
    });

    it('shows the longest hold using mr_max_hold_days from config', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue(mockPositions);
        mockedApi.getConfig.mockResolvedValue({
            config: [{ key: 'mr_max_hold_days', value: 7, updatedAt: '' }],
            watchlist: [],
            analysis: [],
            notification: [],
        });

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getAllByText('최대 7거래일').length).toBeGreaterThanOrEqual(1);
        });
    });

    it('shows the MA5 target price, or a dash when it is missing', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);
        mockedApi.getPositions.mockResolvedValue([
            { ...mockPositions[0]!, targetPrice: '123.45' },
            { ...mockPositions[0]!, id: 999, symbol: 'ZZZ', targetPrice: null },
        ]);

        renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getAllByText('$123.45 넘으면').length).toBeGreaterThanOrEqual(1);
        });
        expect(screen.getAllByText('-').length).toBeGreaterThanOrEqual(1);
    });

    // --- Responsive layout tests ---

    it('has responsive grid classes', async () => {
        mockedApi.getStatus.mockResolvedValue(defaultStatus);

        const { container } = renderWithQuery(<StatusPage />);

        await waitFor(() => {
            expect(screen.getByText('시스템 상태')).toBeInTheDocument();
        });

        const grid = container.querySelector('.grid');
        expect(grid).toHaveClass('grid-cols-1');
        expect(grid).toHaveClass('md:grid-cols-[1fr_1fr]');
    });
});
