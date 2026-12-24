import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { CronRunsPage } from '../CronRuns';
import { api } from '@/lib/api';

vi.mock('@/lib/api', () => ({
    api: {
        getCronRuns: vi.fn(),
        getCronDecisions: vi.fn(),
    },
}));

const mockedApi = vi.mocked(api);

function renderWithQuery(component: React.ReactElement) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    return render(<QueryClientProvider client={queryClient}>{component}</QueryClientProvider>);
}

const mockRuns = [
    {
        id: 1,
        runId: 'run-abc-1',
        cronType: 'execute',
        status: 'completed',
        outcome: 'COMPLETED',
        startedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        finishedAt: new Date(Date.now() - 4 * 60_000).toISOString(),
        durationMs: 12345,
        summary: { symbolsEvaluated: 3, decisionsByAction: { buy: 1, hold: 2 } },
        error: null,
        createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    },
    {
        id: 2,
        runId: 'run-abc-2',
        cronType: 'technical',
        status: 'skipped',
        outcome: 'MARKET_CLOSED',
        startedAt: new Date(Date.now() - 65 * 60_000).toISOString(),
        finishedAt: new Date(Date.now() - 64 * 60_000).toISOString(),
        durationMs: 85,
        summary: { saved: 4, processed: 5 },
        error: null,
        createdAt: new Date(Date.now() - 65 * 60_000).toISOString(),
    },
    {
        id: 3,
        runId: 'run-abc-3',
        cronType: 'reconcile',
        status: 'error',
        outcome: null,
        startedAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
        finishedAt: null,
        durationMs: null,
        summary: { processed: 10, consistencyAlerts: 2 },
        error: 'DB timeout',
        createdAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
    },
];

const mockDecisions = [
    {
        id: 101,
        runId: 'run-abc-1',
        cronType: 'execute',
        symbol: 'AAPL',
        action: 'buy',
        executed: true,
        score: '78.5',
        reason: 'RSI oversold + technical breakout signal detected',
        detail: {},
        createdAt: new Date().toISOString(),
    },
    {
        id: 102,
        runId: 'run-abc-1',
        cronType: 'execute',
        symbol: 'TSLA',
        action: 'hold',
        executed: false,
        score: '52.0',
        reason: null,
        detail: {},
        createdAt: new Date().toISOString(),
    },
    {
        id: 103,
        runId: 'run-abc-1',
        cronType: 'execute',
        symbol: 'MSFT',
        action: 'entry_blocked',
        executed: false,
        score: '75.0',
        reason: '일일 손실 한도로 신규 진입 차단',
        detail: {},
        createdAt: new Date().toISOString(),
    },
];

describe('CronRunsPage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    // ─── loading state ──────────────────────────────────────────────────────

    it('shows loading skeleton initially', () => {
        mockedApi.getCronRuns.mockReturnValue(new Promise(() => {}));
        renderWithQuery(<CronRunsPage />);
        expect(screen.getByLabelText('로딩 중')).toBeInTheDocument();
    });

    // ─── data display ───────────────────────────────────────────────────────

    it('renders cron runs with type, outcome, duration and summary', async () => {
        mockedApi.getCronRuns.mockResolvedValue({ runs: mockRuns });

        renderWithQuery(<CronRunsPage />);

        // Wait for data to load — the run list renders after loading resolves
        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });

        // outcome tags
        expect(screen.getByText('MARKET_CLOSED')).toBeInTheDocument();
        // outcome fallback to status
        expect(screen.getByText('error')).toBeInTheDocument();
        // duration
        expect(screen.getByText('12.3s')).toBeInTheDocument();
        expect(screen.getByText('85ms')).toBeInTheDocument();
        // null duration
        expect(screen.getAllByText('-').length).toBeGreaterThanOrEqual(1);
        // summary: execute
        expect(screen.getByText(/3종목/)).toBeInTheDocument();
        // summary: technical
        expect(screen.getByText(/4\/5 분석/)).toBeInTheDocument();
        // summary: reconcile
        expect(screen.getByText(/처리 10/)).toBeInTheDocument();
    });

    it('displays run count in header', async () => {
        mockedApi.getCronRuns.mockResolvedValue({ runs: mockRuns });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('3건')).toBeInTheDocument();
        });
    });

    // ─── breaker-trip coloring (status='completed' but outcome is a tripped breaker) ──

    it('renders a completed run with a risk-breaker outcome in warning (orange) color, not green', async () => {
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    id: 10,
                    runId: 'run-risk-1',
                    cronType: 'execute',
                    status: 'completed',
                    outcome: 'daily_loss_limit',
                    startedAt: new Date().toISOString(),
                    finishedAt: new Date().toISOString(),
                    durationMs: 5000,
                    summary: {
                        exitOnly: true,
                        entriesBlockedBy: 'daily_loss_limit',
                        exitsForcedFull: true,
                    },
                    error: null,
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('daily_loss_limit')).toBeInTheDocument();
        });

        const outcomeEl = screen.getByText('daily_loss_limit');
        expect(outcomeEl).toHaveClass('text-orange-400');
        expect(outcomeEl).not.toHaveClass('text-green-400');

        const row = outcomeEl.closest('li');
        expect(row).not.toBeNull();
        expect(row).toHaveClass('border-l-orange-500');
        expect(row).not.toHaveClass('border-l-green-500');
        expect(row?.querySelector('[aria-hidden="true"]')).toHaveClass('bg-orange-500');
    });

    it('keeps a normal completed run green (regression: no false-positive warning color)', async () => {
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    id: 11,
                    runId: 'run-normal-1',
                    cronType: 'execute',
                    status: 'completed',
                    outcome: 'completed',
                    startedAt: new Date().toISOString(),
                    finishedAt: new Date().toISOString(),
                    durationMs: 5000,
                    summary: { symbolsEvaluated: 2 },
                    error: null,
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('completed')).toBeInTheDocument();
        });

        const outcomeEl = screen.getByText('completed');
        expect(outcomeEl).toHaveClass('text-green-400');

        const row = outcomeEl.closest('li');
        expect(row).toHaveClass('border-l-green-500');
        expect(row?.querySelector('[aria-hidden="true"]')).toHaveClass('bg-green-500');
    });

    it('shows exit-only breaker info in the summary line (visible without expanding)', async () => {
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    id: 12,
                    runId: 'run-exitonly-1',
                    cronType: 'execute',
                    status: 'completed',
                    outcome: 'daily_trade_limit',
                    startedAt: new Date().toISOString(),
                    finishedAt: new Date().toISOString(),
                    durationMs: 5000,
                    summary: {
                        exitOnly: true,
                        entriesBlockedBy: 'daily_trade_limit',
                        exitsForcedFull: false,
                        symbolsEvaluated: 4,
                    },
                    error: null,
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText(/청산전용/)).toBeInTheDocument();
        });

        expect(screen.getByText(/일일 체결 한도/)).toBeInTheDocument();
        expect(screen.getByText(/청산전용/)).toHaveClass('text-red-400');
    });

    it('renders an entry-window exit-only run in Korean without alert coloring', async () => {
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    id: 13,
                    runId: 'run-window-1',
                    cronType: 'execute',
                    status: 'completed',
                    outcome: 'outside_entry_window',
                    startedAt: new Date().toISOString(),
                    finishedAt: new Date().toISOString(),
                    durationMs: 5000,
                    summary: {
                        exitOnly: true,
                        entriesBlockedBy: 'outside_entry_window',
                        exitsForcedFull: false,
                        symbolsEvaluated: 2,
                    },
                    error: null,
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        // 영문 snake_case가 아니라 한글 라벨로 뜬다.
        const summaryEl = await screen.findByText(/진입 시간 창 밖/);
        expect(summaryEl).toHaveTextContent('청산전용');
        expect(summaryEl).not.toHaveTextContent('⚠');
        // 창은 정상 운영 상태 — 경보(빨강)로 칠하면 진짜 한도 트립이 묻힌다.
        expect(summaryEl).not.toHaveClass('text-red-400');
        expect(summaryEl).toHaveClass('text-neutral-400');
        // 리스크 사건이 아니므로 주황 warning 상태로도 승격되지 않는다.
        const row = summaryEl.closest('li');
        expect(row).toHaveClass('border-l-green-500');
        expect(row).not.toHaveClass('border-l-orange-500');
    });

    it('keeps a risk-breaker exit-only run in alert color (regression guard for the window carve-out)', async () => {
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    id: 14,
                    runId: 'run-risk-2',
                    cronType: 'execute',
                    status: 'completed',
                    outcome: 'daily_loss_limit',
                    startedAt: new Date().toISOString(),
                    finishedAt: new Date().toISOString(),
                    durationMs: 5000,
                    summary: {
                        exitOnly: true,
                        entriesBlockedBy: 'daily_loss_limit',
                        exitsForcedFull: true,
                        symbolsEvaluated: 2,
                    },
                    error: null,
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        const summaryEl = await screen.findByText(/일일 손실 한도/);
        expect(summaryEl).toHaveTextContent('⚠ 청산전용');
        expect(summaryEl).toHaveClass('text-red-400');
    });

    // ─── type filter ────────────────────────────────────────────────────────

    it('renders cron type filter group', async () => {
        mockedApi.getCronRuns.mockResolvedValue({ runs: [] });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByRole('group', { name: '크론 유형 필터' })).toBeInTheDocument();
        });

        const typeGroup = screen.getByRole('group', { name: '크론 유형 필터' });
        expect(within(typeGroup).getByRole('button', { name: '전체' })).toBeInTheDocument();
        expect(within(typeGroup).getByRole('button', { name: '실행' })).toBeInTheDocument();
        expect(within(typeGroup).getByRole('button', { name: 'AI 리뷰' })).toBeInTheDocument();
        expect(within(typeGroup).getByRole('button', { name: '정합' })).toBeInTheDocument();
        // 시간당 분석 크론(기술·뉴스·옵션·펀더멘털)은 스케줄에서 빠졌으니 필터에도 없다 —
        // 과거 행은 여전히 '전체'로 조회되고 화면에서 라벨링만 유지된다.
        expect(within(typeGroup).queryByRole('button', { name: '기술' })).not.toBeInTheDocument();
        expect(within(typeGroup).queryByRole('button', { name: '뉴스' })).not.toBeInTheDocument();
    });

    it('calls api.getCronRuns with type when type filter is clicked', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [] });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByRole('button', { name: '실행' })).toBeInTheDocument();
        });

        await user.click(screen.getByRole('button', { name: '실행' }));

        await waitFor(() => {
            const lastCall = mockedApi.getCronRuns.mock.calls.at(-1);
            expect(lastCall?.[0]).toMatchObject({ type: 'execute' });
        });
    });

    it('calls api.getCronRuns without type when 전체 type filter is selected', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [] });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByRole('button', { name: 'AI 리뷰' })).toBeInTheDocument();
        });

        const typeGroup = screen.getByRole('group', { name: '크론 유형 필터' });

        // Select review first
        await user.click(screen.getByRole('button', { name: 'AI 리뷰' }));

        await waitFor(() => {
            const lastCall = mockedApi.getCronRuns.mock.calls.at(-1);
            expect(lastCall?.[0]).toMatchObject({ type: 'review' });
        });

        // Then back to 전체 within the type group to disambiguate from status 전체
        await user.click(within(typeGroup).getByRole('button', { name: '전체' }));

        await waitFor(() => {
            const lastCall = mockedApi.getCronRuns.mock.calls.at(-1);
            // type should be absent or undefined when all types selected
            expect(lastCall?.[0]?.type).toBeUndefined();
        });
    });

    // ─── status filter ──────────────────────────────────────────────────────

    it('renders status filter group', async () => {
        mockedApi.getCronRuns.mockResolvedValue({ runs: [] });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByRole('group', { name: '상태 필터' })).toBeInTheDocument();
        });

        expect(screen.getByRole('button', { name: '완료' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '스킵' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '에러' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '실행중' })).toBeInTheDocument();
    });

    it('calls api.getCronRuns with status when status filter is clicked', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [] });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByRole('button', { name: '에러' })).toBeInTheDocument();
        });

        await user.click(screen.getByRole('button', { name: '에러' }));

        await waitFor(() => {
            const lastCall = mockedApi.getCronRuns.mock.calls.at(-1);
            expect(lastCall?.[0]).toMatchObject({ status: 'error' });
        });
    });

    // ─── date preset ────────────────────────────────────────────────────────

    it('renders date preset filter group with 7일 selected by default', async () => {
        mockedApi.getCronRuns.mockResolvedValue({ runs: [] });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByRole('group', { name: '기간 필터' })).toBeInTheDocument();
        });

        const btn7d = screen.getByRole('button', { name: '7일' });
        expect(btn7d).toHaveAttribute('aria-pressed', 'true');
    });

    // ─── expand row → decisions ─────────────────────────────────────────────

    it('fetches and shows decisions when a row is expanded', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({ decisions: mockDecisions });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });

        // Row is a button with aria-expanded=false
        const rowBtn = screen.getByRole('button', { expanded: false });
        await user.click(rowBtn);

        await waitFor(() => {
            expect(mockedApi.getCronDecisions).toHaveBeenCalledWith('run-abc-1', expect.anything());
        });

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        expect(screen.getByText('TSLA')).toBeInTheDocument();
        expect(screen.getByText('buy')).toBeInTheDocument();
        expect(screen.getByText('hold')).toBeInTheDocument();
        // EXEC badge for executed decision
        expect(screen.getByText('EXEC')).toBeInTheDocument();
        // reason shown
        expect(screen.getByText(/RSI oversold/)).toBeInTheDocument();
        // entry_blocked (breaker-blocked entry) gets the orange breaker chip, not gray default
        expect(screen.getByText('entry_blocked')).toHaveClass(
            'bg-orange-500/10',
            'text-orange-400',
        );
    });

    it('renders reason and structured score components when decision detail is present', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 201,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'NVDA',
                    action: 'hold',
                    executed: false,
                    score: '50.0',
                    reason: '신호 50/100: 대기',
                    detail: {
                        components: {
                            confluence: 50,
                            technical: 51,
                            news: 52,
                            options: 53,
                            fundamental: 54,
                            congress: 55,
                        },
                        signal: 'hold',
                        thresholds: { buy: 70, sell: 30 },
                        sourceAnalyzedAt: '2026-05-24T14:25:00.000Z',
                    },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });

        const rowBtn = screen.getByRole('button', { expanded: false });
        await user.click(rowBtn);

        await waitFor(() => {
            expect(screen.getByText('NVDA')).toBeInTheDocument();
        });

        // reason shown
        expect(screen.getByText(/대기/)).toBeInTheDocument();
        // structured component scores rendered (not raw JSON)
        const componentsLine = screen.getByText(/기술 51/);
        expect(componentsLine).toBeInTheDocument();
        // 컨플루언스가 가중치 최상위 축이라 맨 앞, 의회가 맨 뒤.
        expect(componentsLine).toHaveTextContent(
            '컨플루언스 50, 기술 51, 뉴스 52, 옵션 53, 펀더멘털 54, 의회 55',
        );
    });

    it('구 레코드(컨플루언스, 의회 없음)도 나머지 축만으로 렌더된다', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 204,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'NVDA',
                    action: 'hold',
                    executed: false,
                    score: '50.0',
                    reason: '구 레코드',
                    detail: {
                        components: { technical: 51, news: 52, options: 53, fundamental: 54 },
                    },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });

        await user.click(screen.getByRole('button', { expanded: false }));

        await waitFor(() => {
            expect(screen.getByText('NVDA')).toBeInTheDocument();
        });

        const componentsLine = screen.getByText(/기술 51/);
        expect(componentsLine).toHaveTextContent('기술 51, 뉴스 52, 옵션 53, 펀더멘털 54');
        expect(componentsLine).not.toHaveTextContent('컨플루언스');
        expect(componentsLine).not.toHaveTextContent('의회');
        expect(document.querySelector('pre')).toBeNull();
    });

    it('renders a decision with null detail without crashing and shows no component line', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 202,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'NVDA',
                    action: 'hold',
                    executed: false,
                    score: '0.0',
                    reason: '유지 (조건 미충족)',
                    detail: null,
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });

        const rowBtn = screen.getByRole('button', { expanded: false });
        await user.click(rowBtn);

        await waitFor(() => {
            expect(screen.getByText('NVDA')).toBeInTheDocument();
        });

        // reason still shown
        expect(screen.getByText(/유지/)).toBeInTheDocument();
        // no component-scores line, and no raw JSON <pre> fallback
        expect(screen.queryByText(/기술 /)).not.toBeInTheDocument();
        expect(document.querySelector('pre')).toBeNull();
    });

    it('falls back to raw JSON for a partial components object (missing keys)', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 203,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'NVDA',
                    action: 'hold',
                    executed: false,
                    score: '50.0',
                    reason: '부분 점수',
                    // Missing options/fundamental → readScoreComponents returns null
                    detail: { components: { technical: 50, news: 50 } },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });

        const rowBtn = screen.getByRole('button', { expanded: false });
        await user.click(rowBtn);

        await waitFor(() => {
            expect(screen.getByText('NVDA')).toBeInTheDocument();
        });

        // No structured component line (requires all five numeric keys)
        expect(screen.queryByText(/기술 50/)).not.toBeInTheDocument();
        // Falls back to raw JSON <pre> path
        const pre = document.querySelector('pre');
        expect(pre).not.toBeNull();
        expect(pre).toHaveTextContent('"technical": 50');
    });

    it('renders the gate block alongside score components (merged detail shape)', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 204,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'MSFT',
                    action: 'gate_error',
                    executed: false,
                    score: '78.0',
                    reason: '신호 78/100: 매수',
                    // Real shape from execute.ts: { ...scoreDetail, ...gateDetail } — both
                    // components and gate are present together.
                    detail: {
                        components: { technical: 80, news: 75, options: 78, fundamental: 79 },
                        gate: {
                            kind: 'entry',
                            source: 'error',
                            model: 'deepseek-v4.1-flash',
                            fraction: 0,
                            confidence: null,
                            reason: '게이트 호출 타임아웃',
                            fullBudget: 1000,
                            trancheBudget: null,
                            limitedBy: 'symbol',
                            quantity: 0,
                        },
                    },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });

        const rowBtn = screen.getByRole('button', { expanded: false });
        await user.click(rowBtn);

        await waitFor(() => {
            expect(screen.getByText('MSFT')).toBeInTheDocument();
        });

        // Score components still render
        expect(screen.getByText(/기술 80/)).toBeInTheDocument();
        // Gate block renders alongside — not replaced by it, and no raw JSON fallback
        expect(screen.getByText(/게이트 error/)).toBeInTheDocument();
        expect(screen.getByText(/한도 symbol/)).toBeInTheDocument();
        expect(screen.getByText('게이트 호출 타임아웃')).toBeInTheDocument();
        expect(document.querySelector('pre')).toBeNull();
        // gate_error action chip
        expect(screen.getByText('gate_error')).toBeInTheDocument();
    });

    it('renders the gate block alone when there are no score components (entry_deferred)', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 205,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'AMZN',
                    action: 'entry_deferred',
                    executed: false,
                    score: '71.0',
                    reason: '신호 71/100: 매수',
                    detail: {
                        gate: {
                            kind: 'entry',
                            source: 'ai',
                            model: 'deepseek-v4.1-flash',
                            fraction: 0,
                            confidence: 40,
                            reason: '현금 여유 부족으로 이번 틱 진입 보류',
                            fullBudget: 200,
                            trancheBudget: 0,
                            limitedBy: 'cash',
                            quantity: 0,
                        },
                    },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });

        const rowBtn = screen.getByRole('button', { expanded: false });
        await user.click(rowBtn);

        await waitFor(() => {
            expect(screen.getByText('AMZN')).toBeInTheDocument();
        });

        expect(screen.getByText(/게이트 ai/)).toBeInTheDocument();
        expect(screen.getByText(/한도 cash/)).toBeInTheDocument();
        expect(screen.getByText('현금 여유 부족으로 이번 틱 진입 보류')).toBeInTheDocument();
        expect(document.querySelector('pre')).toBeNull();
        expect(screen.getByText('entry_deferred')).toBeInTheDocument();
    });

    it('shows empty decisions message when decisions array is empty', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[1]] });
        mockedApi.getCronDecisions.mockResolvedValue({ decisions: [] });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('MARKET_CLOSED')).toBeInTheDocument();
        });

        const rowBtn = screen.getByRole('button', { expanded: false });
        await user.click(rowBtn);

        await waitFor(() => {
            expect(screen.getByText(/의사결정 기록 없음/)).toBeInTheDocument();
        });
    });

    // ─── daily mean-reversion decisions (mr_*) and review cron type ────────────

    it('labels a review cron run and its reviewed decision in Korean', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    id: 20,
                    runId: 'run-review-1',
                    cronType: 'review',
                    status: 'completed',
                    outcome: 'completed',
                    startedAt: new Date().toISOString(),
                    finishedAt: new Date().toISOString(),
                    durationMs: 5400,
                    summary: { pending: 1, processed: 1 },
                    error: null,
                    createdAt: new Date().toISOString(),
                },
            ],
        });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 301,
                    runId: 'run-review-1',
                    cronType: 'review',
                    symbol: 'AAPL',
                    action: 'reviewed',
                    executed: false,
                    score: null,
                    reason: '특이 하락 사유 없음',
                    detail: null,
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        // 요약: 대상 N · 처리 M
        await waitFor(() => {
            expect(screen.getByText(/대상 1/)).toBeInTheDocument();
        });
        expect(screen.getByText(/처리 1/)).toBeInTheDocument();

        await user.click(screen.getByRole('button', { expanded: false }));

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });
        // 액션 칩 라벨은 'reviewed' 원문이 아니라 한글 'AI 리뷰'다.
        expect(screen.getAllByText('AI 리뷰').length).toBeGreaterThanOrEqual(2);
    });

    it('labels an mr_buy decision and shows its RSI2/rank detail instead of score components', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 302,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'AAPL',
                    action: 'mr_buy',
                    executed: true,
                    score: null,
                    reason: 'RSI(2) 8.2 < 10, 가격 > SMA200',
                    detail: {
                        mr: {
                            price: 195.2,
                            rsi2: 8.2,
                            sma200: 180.1,
                            sma5: 190.0,
                            atr14: 3.1,
                            rank: 1,
                        },
                    },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });

        await user.click(screen.getByRole('button', { expanded: false }));

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        expect(screen.getByText('매수')).toBeInTheDocument();
        expect(screen.getByText(/RSI2 8\.2/)).toHaveTextContent('RSI2 8.2, 순위 1');
        // 구 컨플루언스 점수 분해나 raw JSON 폴백은 렌더되지 않는다.
        expect(document.querySelector('pre')).toBeNull();
    });

    it('shows the execute summary 판단 marker and unrealized change when decisionPhase is done', async () => {
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    id: 21,
                    runId: 'run-mr-exec-1',
                    cronType: 'execute',
                    status: 'completed',
                    outcome: 'completed',
                    startedAt: new Date().toISOString(),
                    finishedAt: new Date().toISOString(),
                    durationMs: 3210,
                    summary: {
                        symbolsEvaluated: 3,
                        decisionPhase: 'done',
                        todayUnrealizedChange: 42.5,
                    },
                    error: null,
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText(/판단/)).toBeInTheDocument();
        });
        expect(screen.getByText(/평가손익 \+42\.50/)).toBeInTheDocument();
    });

    it('진입은 막히지 않았는데 계좌의 손실 한도를 넘은 런도 드러난다(봇 예산 0)', async () => {
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                { ...mockRuns[0], summary: { symbolsEvaluated: 1, exitsForcedFull: true } },
                { ...mockRuns[0], id: 99, summary: { symbolsEvaluated: 2 } },
            ],
        });
        renderWithQuery(<CronRunsPage />);
        expect(await screen.findByText('⚠ 일일 손실 한도, 전량청산 / 1종목')).toHaveClass(
            'text-red-400',
        );
        expect(screen.getByText('2종목')).toBeInTheDocument();
    });

    it('renders the execute summary decision counts through the Korean label table (C7)', async () => {
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    ...mockRuns[0],
                    summary: {
                        symbolsEvaluated: 4,
                        decisionsByAction: { mr_buy: 1, mr_hold: 2, skip_bot_budget: 1 },
                    },
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText(/매수 1/)).toBeInTheDocument();
        });
        expect(screen.getByText(/신호 없음 2/)).toBeInTheDocument();
        expect(screen.getByText(/봇 예산 0: 매수 안 함 1/)).toBeInTheDocument();
        // raw action keys are gone from the summary line
        expect(screen.queryByText(/mr_buy 1/)).not.toBeInTheDocument();
    });

    it('renders the ⚠ 마감 임박 중단 marker when closeCutoffHit is set (C6)', async () => {
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    ...mockRuns[0],
                    summary: { symbolsEvaluated: 2, closeCutoffHit: true },
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText(/⚠ 마감 임박 중단/)).toBeInTheDocument();
        });
    });

    // ─── C7: partial mr detail (rows without rsi2) render readably, not raw JSON ──

    it('renders a mr_stop_atr row (price/stopPrice only, no rsi2) without a raw JSON fallback', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 401,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'AAPL',
                    action: 'mr_stop_atr',
                    executed: true,
                    score: '0',
                    reason: '재난 손절 (손절 $180.00, 현재 $175.00)',
                    detail: { mr: { price: 175.0, stopPrice: 180.0 } },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });
        await user.click(screen.getByRole('button', { expanded: false }));

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        expect(screen.getByText('재난 손절')).toBeInTheDocument();
        expect(screen.getByText(/가격 \$175\.00, 손절 \$180\.00/)).toBeInTheDocument();
        // raw score ('0') is suppressed for mr rows, and no raw JSON dump.
        expect(screen.queryByText('0')).not.toBeInTheDocument();
        expect(document.querySelector('pre')).toBeNull();
    });

    it('renders a mr_regime_off row (SPY-only detail, no rsi2) without a raw JSON fallback', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 402,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: null,
                    action: 'mr_regime_off',
                    executed: false,
                    score: '0',
                    reason: null,
                    detail: { mr: { spyPrice: 540.2, spySma200: 560.0, candidates: 3 } },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });
        await user.click(screen.getByRole('button', { expanded: false }));

        await waitFor(() => {
            expect(screen.getByText('국면 필터')).toBeInTheDocument();
        });

        expect(screen.getByText(/SPY \$540\.20/)).toBeInTheDocument();
        expect(screen.getByText(/SPY SMA200 \$560\.00/)).toBeInTheDocument();
        expect(document.querySelector('pre')).toBeNull();
    });

    it('지수 가상 매도 행을 사람이 읽는 문구로 보여 준다 (no raw JSON)', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 404,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'QQQ',
                    action: 'idx_sell',
                    executed: false,
                    score: null,
                    reason: null,
                    detail: {
                        idx: {
                            date: '2026-12-18',
                            price: 612.4,
                            ibs: 0.12,
                            rsi2: 21.3,
                            sma200: 560,
                            holdDays: 5,
                            entryDate: '2026-12-11',
                            entryPrice: 600,
                            netReturn: 0.0183,
                        },
                    },
                    createdAt: new Date().toISOString(),
                },
            ],
        });
        renderWithQuery(<CronRunsPage />);
        await waitFor(() => expect(screen.getByText('COMPLETED')).toBeInTheDocument());
        await user.click(screen.getByRole('button', { expanded: false }));

        expect(await screen.findByText('지수 가상 매도')).toBeInTheDocument();
        expect(screen.getByText(/당일 위치 12%.*보유 5일.*수익률 1\.83%/)).toBeInTheDocument();
        expect(document.querySelector('pre')).toBeNull();
    });

    it('renders a mr_skip_soft_regime row with the cap, open count and SPY SMA50 (no raw JSON)', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 403,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'NVDA',
                    action: 'mr_skip_soft_regime',
                    executed: false,
                    score: '4.2',
                    reason: null,
                    detail: {
                        mr: {
                            price: 120,
                            rsi2: 4.2,
                            spyPrice: 540.2,
                            spySma50: 552.1,
                            signal: true,
                            reason: 'soft_regime_cap',
                            softRegime: { active: true, cap: 4, openPositions: 4, room: 0 },
                        },
                    },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });
        await user.click(screen.getByRole('button', { expanded: false }));

        await waitFor(() => {
            expect(screen.getByText('보유 수 제한')).toBeInTheDocument();
        });
        expect(screen.getByText(/SPY SMA50 \$552\.10/)).toBeInTheDocument();
        expect(screen.getByText(/보유 제한 4\/4/)).toBeInTheDocument();
        expect(screen.getByText(/사유 soft_regime_cap/)).toBeInTheDocument();
        expect(document.querySelector('pre')).toBeNull();
    });

    // ─── C7: AI 리뷰(review) decision detail renders readably, not raw JSON ────────

    it("renders a reviewed decision's dropCause/fraction/confidence and afterClose tag", async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    id: 21,
                    runId: 'run-review-2',
                    cronType: 'review',
                    status: 'completed',
                    outcome: 'completed',
                    startedAt: new Date().toISOString(),
                    finishedAt: new Date().toISOString(),
                    durationMs: 4000,
                    summary: { pending: 1, processed: 1 },
                    error: null,
                    createdAt: new Date().toISOString(),
                },
            ],
        });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 501,
                    runId: 'run-review-2',
                    cronType: 'review',
                    symbol: 'AAPL',
                    action: 'reviewed',
                    executed: false,
                    score: null,
                    reason: null,
                    detail: { dropCause: 'noise', fraction: 1, confidence: 0.82, afterClose: true },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('completed')).toBeInTheDocument();
        });
        await user.click(screen.getByRole('button', { expanded: false }));

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        expect(screen.getByText(/사유 noise/)).toBeInTheDocument();
        expect(screen.getByText(/비중 1\.00/)).toBeInTheDocument();
        expect(screen.getByText(/확신도 0\.82/)).toBeInTheDocument();
        expect(screen.getByText(/장마감 후/)).toBeInTheDocument();
        expect(document.querySelector('pre')).toBeNull();
    });

    it('renders an mr_hold row with reason "sold_today" without a raw JSON fallback', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 701,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'AAPL',
                    action: 'mr_hold',
                    executed: false,
                    score: '0',
                    reason: null,
                    detail: { mr: { spyPrice: 540.0, spySma200: 500.0, reason: 'sold_today' } },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });
        await user.click(screen.getByRole('button', { expanded: false }));

        await waitFor(() => {
            expect(screen.getByText('신호 없음')).toBeInTheDocument();
        });
        expect(screen.getByText(/사유 sold_today/)).toBeInTheDocument();
        expect(document.querySelector('pre')).toBeNull();
    });

    it('renders a bare { reason } detail (no .mr) without a raw JSON fallback', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 702,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: null,
                    action: 'mr_data_error',
                    executed: false,
                    score: '0',
                    reason: null,
                    detail: { reason: 'sold_today_query_failed' },
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });
        await user.click(screen.getByRole('button', { expanded: false }));

        await waitFor(() => {
            expect(screen.getByText(/사유 sold_today_query_failed/)).toBeInTheDocument();
        });
        expect(document.querySelector('pre')).toBeNull();
    });

    // ─── C6: order-level action labels and colors ──────────────────────────────

    it('labels order-level outcomes in Korean with the right severity colors', async () => {
        const user = userEvent.setup();
        mockedApi.getCronRuns.mockResolvedValue({ runs: [mockRuns[0]] });
        mockedApi.getCronDecisions.mockResolvedValue({
            decisions: [
                {
                    id: 601,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'AAPL',
                    action: 'order_submitted',
                    executed: true,
                    score: '8.0',
                    reason: null,
                    detail: {},
                    createdAt: new Date().toISOString(),
                },
                {
                    id: 602,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'NVDA',
                    action: 'order_rejected',
                    executed: false,
                    score: '9.0',
                    reason: null,
                    detail: {},
                    createdAt: new Date().toISOString(),
                },
                {
                    id: 603,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'TSLA',
                    action: 'skipped_insufficient_cash',
                    executed: false,
                    score: '7.0',
                    reason: null,
                    detail: {},
                    createdAt: new Date().toISOString(),
                },
                {
                    id: 604,
                    runId: 'run-abc-1',
                    cronType: 'execute',
                    symbol: 'SOXL',
                    action: 'skipped_split',
                    executed: false,
                    score: '0',
                    reason: null,
                    detail: null,
                    createdAt: new Date().toISOString(),
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('COMPLETED')).toBeInTheDocument();
        });
        await user.click(screen.getByRole('button', { expanded: false }));

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        const submitted = screen.getByText('주문 제출');
        expect(submitted).toHaveClass('text-blue-400');

        const rejected = screen.getByText('주문 거부');
        expect(rejected).toHaveClass('text-red-400');

        const cashSkip = screen.getByText('현금 부족');
        expect(cashSkip).toHaveClass('text-yellow-400');
        expect(screen.getByText('분할 확인 중')).toHaveClass('text-yellow-400');
    });

    // ─── old-strategy rows keep rendering without crashing ─────────────────────

    it('still renders old-strategy summary keys (exitOnly/outside_entry_window) without crashing', async () => {
        mockedApi.getCronRuns.mockResolvedValue({
            runs: [
                {
                    ...mockRuns[0],
                    summary: {
                        exitOnly: true,
                        entriesBlockedBy: 'outside_entry_window',
                        decisionsByAction: { buy: 1, gate_blocked: 2 },
                    },
                },
            ],
        });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText(/청산전용/)).toBeInTheDocument();
        });
        // Old action keys have no label mapping — the raw key is kept as-is, unchanged.
        expect(screen.getByText(/buy 1/)).toBeInTheDocument();
        expect(screen.getByText(/gate_blocked 2/)).toBeInTheDocument();
    });

    // ─── empty state ────────────────────────────────────────────────────────

    it('shows empty state when no runs', async () => {
        mockedApi.getCronRuns.mockResolvedValue({ runs: [] });

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByText('해당 조건의 크론 실행 기록이 없습니다')).toBeInTheDocument();
        });
    });

    // ─── error state ────────────────────────────────────────────────────────

    it('shows error message on api failure', async () => {
        mockedApi.getCronRuns.mockRejectedValue(new Error('Network error'));

        renderWithQuery(<CronRunsPage />);

        await waitFor(() => {
            expect(screen.getByRole('alert')).toBeInTheDocument();
        });

        expect(screen.getByText('오류: Network error')).toBeInTheDocument();
    });
});
