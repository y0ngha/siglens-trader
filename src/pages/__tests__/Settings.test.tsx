import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { SettingsPage } from '../Settings';
import { api, ApiError } from '@/lib/api';
import { humanUser } from '@/test-utils/human-user';

// `ApiError` is imported for real (via importOriginal) so Settings.tsx's
// `err instanceof ApiError` check still works when a mocked call rejects with one (C5).
vi.mock('@/lib/api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/api')>();
    return {
        ...actual,
        api: {
            getConfig: vi.fn(),
            updateConfig: vi.fn(),
            searchTickers: vi.fn(),
            // 계좌 목록을 못 읽은 상태가 기본이다. 봇 예산 시험에서만 준다.
            getStatus: vi.fn(async () => ({})),
        },
    };
});

const mockedApi = vi.mocked(api);

function renderWithQuery(component: React.ReactElement) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    return render(<QueryClientProvider client={queryClient}>{component}</QueryClientProvider>);
}

const mockConfig = {
    config: [
        { key: 'trading_mode', value: 'dry_run', updatedAt: '2026-01-01T00:00:00Z' },
        { key: 'trading_enabled', value: true, updatedAt: '2026-01-01T00:00:00Z' },
        { key: 'max_trades_per_day', value: 20, updatedAt: '2026-01-01T00:00:00Z' },
        { key: 'execute_interval_min', value: 10, updatedAt: '2026-01-01T00:00:00Z' },
        { key: 'mr_rsi_entry', value: 10, updatedAt: '2026-01-01T00:00:00Z' },
        { key: 'mr_max_hold_days', value: 10, updatedAt: '2026-01-01T00:00:00Z' },
        { key: 'mr_stop_atr', value: 5, updatedAt: '2026-01-01T00:00:00Z' },
        { key: 'mr_regime_filter', value: true, updatedAt: '2026-01-01T00:00:00Z' },
        { key: 'dry_run_cash_usd', value: 25000, updatedAt: '2026-01-01T00:00:00Z' },
        { key: 'dry_run_cost_bps', value: 10, updatedAt: '2026-01-01T00:00:00Z' },
    ],
    watchlist: [
        {
            id: 1,
            symbol: 'AAPL',
            companyName: 'Apple Inc.',
            enabled: true,
            createdAt: '2026-01-01T00:00:00Z',
        },
        {
            id: 2,
            symbol: 'TSLA',
            companyName: 'Tesla Inc.',
            enabled: false,
            createdAt: '2026-01-01T00:00:00Z',
        },
    ],
    analysis: [
        {
            id: 1,
            analysisType: 'technical',
            enabled: true,
            modelId: 'gemini-3.8-flash',
            useByok: false,
            updatedAt: '2026-01-01T00:00:00Z',
        },
        {
            id: 2,
            analysisType: 'news',
            enabled: true,
            modelId: 'claude-sonnet-5-5',
            useByok: false,
            updatedAt: '2026-01-01T00:00:00Z',
        },
        {
            id: 3,
            analysisType: 'fundamental',
            enabled: true,
            modelId: 'gemini-4-hydrogen',
            useByok: false,
            updatedAt: '2026-01-01T00:00:00Z',
        },
        {
            id: 4,
            analysisType: 'entry_review',
            enabled: true,
            modelId: 'gpt-6.2-sol',
            useByok: false,
            updatedAt: '2026-01-01T00:00:00Z',
        },
    ],
    notification: [
        {
            id: 1,
            channel: 'email',
            enabled: true,
            target: 'user@example.com',
            events: ['trade_executed', 'stop_loss'],
        },
    ],
};

describe('SettingsPage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('shows loading skeleton initially', () => {
        mockedApi.getConfig.mockReturnValue(new Promise(() => {}));
        renderWithQuery(<SettingsPage />);
        expect(screen.getByLabelText('로딩 중')).toBeInTheDocument();
    });

    it('renders all config sections when loaded', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        expect(screen.getByText('시스템 제어')).toBeInTheDocument();
        expect(screen.getByText('일반')).toBeInTheDocument();
        expect(screen.getByText('전략 설정')).toBeInTheDocument();
        expect(screen.getByText('손절 확인 주기')).toBeInTheDocument();
        expect(screen.getByText('감시 종목')).toBeInTheDocument();
        expect(screen.getByText('분석 설정')).toBeInTheDocument();
        expect(screen.getByText('투자 관리')).toBeInTheDocument();
        expect(screen.getByText('알림')).toBeInTheDocument();
    });

    it('displays watchlist items', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        expect(screen.getByText('Apple Inc.')).toBeInTheDocument();
        expect(screen.getByText('TSLA')).toBeInTheDocument();
        expect(screen.getByText('Tesla Inc.')).toBeInTheDocument();
    });

    it('does not auto-save trading mode on select change', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        const select = screen.getByDisplayValue('모의투자');
        await user.selectOptions(select, 'semi_auto');

        expect(mockedApi.updateConfig).not.toHaveBeenCalled();
    });

    it('shows save/cancel buttons when trading mode is changed', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        // No save/cancel buttons initially
        expect(screen.queryByText('저장')).not.toBeInTheDocument();
        expect(screen.queryByText('취소')).not.toBeInTheDocument();

        const select = screen.getByDisplayValue('모의투자');
        await user.selectOptions(select, 'semi_auto');

        // Save/cancel buttons appear
        expect(screen.getByText('저장')).toBeInTheDocument();
        expect(screen.getByText('취소')).toBeInTheDocument();
    });

    it('saves trading mode when save button is clicked', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        const select = screen.getByDisplayValue('모의투자');
        await user.selectOptions(select, 'semi_auto');

        const saveButton = screen.getByText('저장');
        await user.click(saveButton);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'trading_mode',
            value: 'semi_auto',
        });
    });

    it('reverts trading mode when cancel button is clicked', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        const select = screen.getByDisplayValue('모의투자');
        await user.selectOptions(select, 'semi_auto');

        // Buttons visible
        expect(screen.getByText('저장')).toBeInTheDocument();

        const cancelButton = screen.getByText('취소');
        await user.click(cancelButton);

        // Buttons should disappear and mode should revert
        expect(screen.queryByText('저장')).not.toBeInTheDocument();
        expect(screen.queryByText('취소')).not.toBeInTheDocument();
        expect(mockedApi.updateConfig).not.toHaveBeenCalled();
    });

    it('says what semi-auto costs: an unapproved stop never goes out', async () => {
        mockedApi.getConfig.mockResolvedValue({
            ...mockConfig,
            config: mockConfig.config.map((c) =>
                c.key === 'trading_mode' ? { ...c, value: 'semi_auto' } : c,
            ),
        });

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        expect(
            screen.getByText(/손절도 15분 안에 승인하지 않으면 나가지 않습니다/),
        ).toBeInTheDocument();
    });

    it('adds a new symbol to the watchlist via ticker search', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);
        mockedApi.searchTickers.mockResolvedValue([
            { symbol: 'NVDA', name: 'NVIDIA Corporation', exchange: 'NASDAQ' },
        ]);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('감시 종목')).toBeInTheDocument();
        });

        const searchInput = screen.getByLabelText('종목 검색');
        await user.type(searchInput, 'NV');

        await waitFor(() => {
            expect(screen.getByText('NVDA')).toBeInTheDocument();
        });

        const nvdaButton = screen.getByText('NVDA').closest('button')!;
        await user.click(nvdaButton);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'watchlist',
            action: 'add',
            symbol: 'NVDA',
            companyName: 'NVIDIA Corporation',
        });
    });

    it('optimistically shows the new symbol before the request resolves', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        // Never resolves: the new item must appear from the optimistic update alone.
        mockedApi.updateConfig.mockReturnValue(new Promise(() => {}));
        mockedApi.searchTickers.mockResolvedValue([
            { symbol: 'NVDA', name: 'NVIDIA Corporation', exchange: 'NASDAQ' },
        ]);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('감시 종목')).toBeInTheDocument();
        });

        await user.type(screen.getByLabelText('종목 검색'), 'NV');
        await waitFor(() => {
            expect(screen.getByText('NVDA')).toBeInTheDocument();
        });
        await user.click(screen.getByText('NVDA').closest('button')!);

        // The new symbol is inserted into the watchlist immediately (it now has a
        // 삭제 button), without waiting for the server round-trip or a refetch.
        await waitFor(() => {
            expect(screen.getByLabelText('NVDA 삭제')).toBeInTheDocument();
        });
        expect(mockedApi.getConfig).toHaveBeenCalledTimes(1);
    });

    it('removes a symbol from watchlist using id', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        const deleteButton = screen.getByLabelText('AAPL 삭제');
        await user.click(deleteButton);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'watchlist',
            action: 'remove',
            id: 1,
        });
    });

    it('shows error message on failure', async () => {
        mockedApi.getConfig.mockRejectedValue(new Error('Config unavailable'));

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByRole('alert')).toBeInTheDocument();
        });

        expect(screen.getByText('오류: Config unavailable')).toBeInTheDocument();
    });

    it('shows save error feedback', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockRejectedValue(new Error('Save failed'));

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        // Use semi_auto to test error without confirmation step
        const select = screen.getByDisplayValue('모의투자');
        await user.selectOptions(select, 'semi_auto');

        const saveButton = screen.getByText('저장');
        await user.click(saveButton);

        await waitFor(() => {
            expect(screen.getByText('오류: Save failed')).toBeInTheDocument();
        });
    });

    it('shows success feedback after save', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        const select = screen.getByDisplayValue('모의투자');
        await user.selectOptions(select, 'semi_auto');

        const saveButton = screen.getByText('저장');
        await user.click(saveButton);

        await waitFor(() => {
            expect(screen.getByText('저장되었습니다')).toBeInTheDocument();
        });
    });

    // -----------------------------------------------------------------------
    // Auto mode confirmation dialog
    // -----------------------------------------------------------------------

    it('shows confirmation dialog when saving auto mode', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        const select = screen.getByDisplayValue('모의투자');
        await user.selectOptions(select, 'auto');

        const saveButton = screen.getByText('저장');
        await user.click(saveButton);

        // Should show confirmation dialog, not save yet
        expect(screen.getByText('승인 없이 실제 주문이 나갑니다.')).toBeInTheDocument();
        expect(screen.getByText('확인, 자동 모드 활성화')).toBeInTheDocument();
        expect(mockedApi.updateConfig).not.toHaveBeenCalled();
    });

    it('saves auto mode after confirmation', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        const select = screen.getByDisplayValue('모의투자');
        await user.selectOptions(select, 'auto');

        await user.click(screen.getByText('저장'));

        // Confirm
        await user.click(screen.getByText('확인, 자동 모드 활성화'));

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'trading_mode',
            value: 'auto',
        });
    });

    it('cancels auto mode confirmation and reverts', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        const select = screen.getByDisplayValue('모의투자');
        await user.selectOptions(select, 'auto');

        await user.click(screen.getByText('저장'));

        // Cancel the confirmation
        await user.click(screen.getByText('취소'));

        // Confirmation dialog should disappear
        expect(
            screen.queryByText(/자동 모드에서는 매매 신호 발생 시 즉시 주문이 실행됩니다/),
        ).not.toBeInTheDocument();
        expect(mockedApi.updateConfig).not.toHaveBeenCalled();
    });

    it('does not show confirmation for semi_auto mode', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('설정')).toBeInTheDocument();
        });

        const select = screen.getByDisplayValue('모의투자');
        await user.selectOptions(select, 'semi_auto');

        await user.click(screen.getByText('저장'));

        // Should directly save without confirmation
        expect(
            screen.queryByText(/자동 모드에서는 매매 신호 발생 시 즉시 주문이 실행됩니다/),
        ).not.toBeInTheDocument();
        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'trading_mode',
            value: 'semi_auto',
        });
    });

    it('rejects duplicate symbol and shows error message', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);
        mockedApi.searchTickers.mockResolvedValue([
            { symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ' },
        ]);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('감시 종목')).toBeInTheDocument();
        });

        const searchInput = screen.getByLabelText('종목 검색');
        await user.type(searchInput, 'AAPL');

        await waitFor(() => {
            expect(screen.getByRole('listbox')).toBeInTheDocument();
        });

        // Select the AAPL result from the dropdown (which is already in the watchlist)
        const aaplOption = screen
            .getAllByText('AAPL')
            .find((el) => el.closest('[role="option"]') != null)!;
        await user.click(aaplOption.closest('button')!);

        await waitFor(() => {
            expect(screen.getByText('이미 등록된 종목입니다')).toBeInTheDocument();
        });

        expect(mockedApi.updateConfig).not.toHaveBeenCalled();
    });

    it('blocks adding a 51st symbol once the watchlist is at the 50-symbol cap', async () => {
        const user = userEvent.setup();
        const fullWatchlist = Array.from({ length: 50 }, (_, i) => ({
            id: i + 1,
            symbol: `SYM${i}`,
            companyName: `Company ${i}`,
            enabled: true,
            createdAt: '2026-01-01T00:00:00Z',
        }));
        mockedApi.getConfig.mockResolvedValue({ ...mockConfig, watchlist: fullWatchlist });
        mockedApi.updateConfig.mockResolvedValue(undefined);
        mockedApi.searchTickers.mockResolvedValue([
            { symbol: 'NVDA', name: 'NVIDIA Corporation', exchange: 'NASDAQ' },
        ]);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('감시 종목')).toBeInTheDocument();
        });

        await user.type(screen.getByLabelText('종목 검색'), 'NV');
        await waitFor(() => {
            expect(screen.getByText('NVDA')).toBeInTheDocument();
        });
        await user.click(screen.getByText('NVDA').closest('button')!);

        await waitFor(() => {
            expect(
                screen.getByText('감시 종목은 최대 50개까지 설정 가능합니다'),
            ).toBeInTheDocument();
        });
        expect(mockedApi.updateConfig).not.toHaveBeenCalled();
    });

    it('allows adding the 30th symbol when the watchlist has 29 items', async () => {
        const user = userEvent.setup();
        const almostFullWatchlist = Array.from({ length: 29 }, (_, i) => ({
            id: i + 1,
            symbol: `SYM${i}`,
            companyName: `Company ${i}`,
            enabled: true,
            createdAt: '2026-01-01T00:00:00Z',
        }));
        mockedApi.getConfig.mockResolvedValue({ ...mockConfig, watchlist: almostFullWatchlist });
        mockedApi.updateConfig.mockResolvedValue(undefined);
        mockedApi.searchTickers.mockResolvedValue([
            { symbol: 'NVDA', name: 'NVIDIA Corporation', exchange: 'NASDAQ' },
        ]);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('감시 종목')).toBeInTheDocument();
        });

        await user.type(screen.getByLabelText('종목 검색'), 'NV');
        await waitFor(() => {
            expect(screen.getByText('NVDA')).toBeInTheDocument();
        });
        await user.click(screen.getByText('NVDA').closest('button')!);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'watchlist',
            action: 'add',
            symbol: 'NVDA',
            companyName: 'NVIDIA Corporation',
        });
    });

    it('changing analysis model dropdown calls API with analysisType', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('분석 설정')).toBeInTheDocument();
        });

        const modelSelects = screen.getAllByDisplayValue('gemini-3.8-flash');
        await user.selectOptions(modelSelects[0], 'claude-sonnet-5-5');

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'analysis',
            analysisType: 'technical',
            updates: { modelId: 'claude-sonnet-5-5' },
        });
    });

    it('renders the entry_review row and its note, and changing its model calls the API', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        const entryReviewItem = (await screen.findByText('AI 진입 리뷰')).closest('li');
        expect(entryReviewItem).not.toBeNull();

        expect(
            within(entryReviewItem!).getByText('기록만 하고 주문에는 쓰지 않습니다'),
        ).toBeInTheDocument();

        const modelSelect = within(entryReviewItem!).getByRole('combobox');
        expect(modelSelect).toHaveValue('gpt-6.2-sol');

        await user.selectOptions(modelSelect, 'claude-opus-5-5');

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'analysis',
            analysisType: 'entry_review',
            updates: { modelId: 'claude-opus-5-5' },
        });
    });

    it('offers flash lite while preserving the configured technical analysis model', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        const technicalItem = (await screen.findByText('기술적 분석')).closest('li');
        expect(technicalItem).not.toBeNull();

        const modelSelect = within(technicalItem!).getByRole('combobox');
        expect(modelSelect).toHaveValue('gemini-3.8-flash');
        expect(
            within(modelSelect).getByRole('option', { name: 'gemini-3.5-flash-lite' }),
        ).toBeInTheDocument();
    });

    it('defaults all synthesized analysis configurations to deepseek flash', async () => {
        mockedApi.getConfig.mockResolvedValue({
            ...mockConfig,
            analysis: [],
        });

        renderWithQuery(<SettingsPage />);

        const analysisHeading = await screen.findByText('분석 설정');
        const analysisList = analysisHeading.closest('section')?.querySelector('ul');
        expect(analysisList).not.toBeNull();

        // technical, news, fundamental, entry_review
        const modelSelects = within(analysisList!).getAllByRole('combobox');
        expect(modelSelects).toHaveLength(4);
        modelSelects.forEach((select) => {
            expect(select).toHaveValue('deepseek-v4.1-flash');
        });
    });

    it('toggling BYOK button calls API with analysisType', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('분석 설정')).toBeInTheDocument();
        });

        const byokButtons = screen.getAllByText('BYOK');
        // Click the first BYOK button (technical analysis - currently false)
        await user.click(byokButtons[0]);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'analysis',
            analysisType: 'technical',
            updates: { useByok: true },
        });
    });

    it('does not save risk values on blur', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('투자 관리')).toBeInTheDocument();
        });

        const positionSizeInput = screen.getByDisplayValue('25000');
        await user.clear(positionSizeInput);
        await user.type(positionSizeInput, '7000');
        await user.tab();

        expect(mockedApi.updateConfig).not.toHaveBeenCalled();
    });

    it('shows save button when risk values are changed', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('투자 관리')).toBeInTheDocument();
        });

        const positionSizeInput = screen.getByDisplayValue('25000');
        await user.clear(positionSizeInput);
        await user.type(positionSizeInput, '7000');

        // Save button should appear (floating below sections)
        expect(screen.getByRole('button', { name: '저장' })).toBeInTheDocument();
    });

    it('saves all changed risk values when save button is clicked', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('투자 관리')).toBeInTheDocument();
        });

        const positionSizeInput = screen.getByDisplayValue('25000');
        await user.clear(positionSizeInput);
        await user.type(positionSizeInput, '7000');

        const tradesInput = strategyInput('일일 최대 거래 횟수');
        await user.clear(tradesInput);
        await user.type(tradesInput, '30');

        await user.click(screen.getByRole('button', { name: '저장' }));

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'dry_run_cash_usd',
            value: 7000,
        });
        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'max_trades_per_day',
            value: 30,
        });
    });

    it('notification event checkbox toggle calls API with channel', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('알림')).toBeInTheDocument();
        });

        // 'order_pending' is not in the initial events, so check it
        const orderPendingCheckbox = screen.getByLabelText('주문 승인 대기');
        await user.click(orderPendingCheckbox);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'notification',
            channel: 'email',
            updates: {
                events: ['trade_executed', 'stop_loss', 'order_pending'],
            },
        });
    });

    it('toggles email notification on/off', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('이메일 알림')).toBeInTheDocument();
        });

        // The email toggle is the ON button next to "이메일 알림" text
        const emailLabel = screen.getByText('이메일 알림');
        const emailToggle = emailLabel.parentElement!.querySelector('button')!;
        await user.click(emailToggle);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'notification',
            channel: 'email',
            updates: { enabled: false },
        });
    });

    it('toggles watchlist symbol enabled state using id', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        const toggleButton = screen.getByLabelText('AAPL 비활성화');
        await user.click(toggleButton);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'watchlist',
            action: 'toggle',
            id: 1,
            enabled: false,
        });
    });

    it('toggles analysis type enabled state', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('분석 설정')).toBeInTheDocument();
        });

        // Toggle the 'entry_review' analysis (currently enabled) OFF
        const entryReviewToggle = screen.getByLabelText('AI 진입 리뷰 비활성화');
        await user.click(entryReviewToggle);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'analysis',
            analysisType: 'entry_review',
            updates: { enabled: false },
        });
    });

    it('unchecking a notification event removes it', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('알림')).toBeInTheDocument();
        });

        // 'trade_executed' is in the initial events, so uncheck it
        const tradeExecutedCheckbox = screen.getByLabelText('거래 체결');
        await user.click(tradeExecutedCheckbox);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'notification',
            channel: 'email',
            updates: {
                events: ['stop_loss'],
            },
        });
    });

    it('risk cancel button reverts changes and hides buttons', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('투자 관리')).toBeInTheDocument();
        });

        const positionSizeInput = screen.getByDisplayValue('25000');
        await user.clear(positionSizeInput);
        await user.type(positionSizeInput, '8000');

        await user.click(screen.getByRole('button', { name: '취소' }));

        // Save/cancel buttons should disappear
        expect(screen.queryByRole('button', { name: '저장' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '취소' })).not.toBeInTheDocument();

        expect(mockedApi.updateConfig).not.toHaveBeenCalled();
    });

    it('renders ticker search input in watchlist section', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('감시 종목')).toBeInTheDocument();
        });

        expect(screen.getByLabelText('종목 검색')).toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // Kill switch (trading_enabled)
    // -----------------------------------------------------------------------

    it('shows kill switch toggle in system control section as ON', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('시스템 제어')).toBeInTheDocument();
        });

        expect(screen.getByText('자동매매 활성화')).toBeInTheDocument();
        // 끄면 봇 주식의 손절까지 멈춘다는 것을 누르기 전에 말한다.
        expect(screen.getByText(/봇 주식의 손절과 청산도 멈춥니다/)).toBeInTheDocument();
        expect(screen.getByLabelText('자동매매 비활성화')).toHaveTextContent('ON');
    });

    it('toggles kill switch off and calls API', async () => {
        const user = humanUser();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('시스템 제어')).toBeInTheDocument();
        });

        const toggleButton = screen.getByLabelText('자동매매 비활성화');
        await user.click(toggleButton);
        expect(mockedApi.updateConfig).not.toHaveBeenCalled();
        await user.click(toggleButton);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'trading_enabled',
            value: false,
        });
        vi.useRealTimers();
    });

    it('shows kill switch as OFF when trading_enabled is false', async () => {
        const disabledConfig = {
            ...mockConfig,
            config: mockConfig.config.map((c) =>
                c.key === 'trading_enabled' ? { ...c, value: false } : c,
            ),
        };
        mockedApi.getConfig.mockResolvedValue(disabledConfig);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('시스템 제어')).toBeInTheDocument();
        });

        expect(screen.getByLabelText('자동매매 활성화')).toHaveTextContent('OFF');
    });

    // -----------------------------------------------------------------------
    // Circuit breaker config fields
    // -----------------------------------------------------------------------

    it('shows max_trades_per_day; sizing limits are automatic, not inputs (2026-10-05)', async () => {
        // 운영 DB에 옛 행이 남아 있어도 입력란으로 그리지 않는다 — 아무 코드도 읽지 않는 값이다.
        mockedApi.getConfig.mockResolvedValue({
            ...mockConfig,
            config: [
                ...mockConfig.config,
                { key: 'max_position_size', value: 5000, updatedAt: '2026-01-01T00:00:00Z' },
                { key: 'max_daily_loss_usd', value: 500, updatedAt: '2026-01-01T00:00:00Z' },
                { key: 'mr_slots', value: 8, updatedAt: '2026-01-01T00:00:00Z' },
            ],
        });

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('투자 관리')).toBeInTheDocument();
        });

        expect(screen.getByText('일일 최대 거래 횟수')).toBeInTheDocument();
        for (const label of [
            '일일 최대 손실 한도 ($)',
            '종목당 최대 투자 금액 ($)',
            '전체 투자 한도 ($)',
            '동시 보유 칸 수',
        ]) {
            expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
        }
        expect(screen.queryByDisplayValue('5000')).not.toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // L15 — risk save partial failure surfacing
    // -----------------------------------------------------------------------

    it('shows error message when a risk field save fails server-side', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        // Simulate a server 400: updateConfig rejects on any call
        mockedApi.updateConfig.mockRejectedValue(new Error('dry_run_cash_usd validation failed'));

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('투자 관리')).toBeInTheDocument();
        });

        const positionSizeInput = screen.getByDisplayValue('25000');
        await user.clear(positionSizeInput);
        await user.type(positionSizeInput, '8000');

        await user.click(screen.getByRole('button', { name: '저장' }));

        await waitFor(() => {
            const msg = screen.getByRole('status');
            expect(msg.textContent).toMatch(/오류/);
        });
    });

    /** 저장한 값을 돌려주는 서버. `refuse`에 있는 칸은 거절한다. */
    const liveConfig = (refuse: string[] = []) => {
        const values: Record<string, unknown> = {};
        mockedApi.getConfig.mockImplementation(async () => ({
            ...mockConfig,
            config: [
                ...mockConfig.config.filter((c) => !(c.key in values)),
                ...Object.entries(values).map(([key, value]) => ({ key, value, updatedAt: '' })),
            ],
        }));
        mockedApi.updateConfig.mockImplementation(async (body) => {
            const { key, value } = body as { key: string; value: unknown };
            if (refuse.includes(key)) {
                throw new ApiError(400, JSON.stringify({ error: `${key} 범위를 벗어났습니다` }));
            }
            values[key] = value;
        });
    };
    const typeRisk = async (label: string, value: string) => {
        const input = await screen.findByLabelText(label);
        fireEvent.change(input, { target: { value } });
        return input;
    };

    it('worst: 여러 칸을 한 번에 저장해도 저장됐다고 말하고 버튼이 사라진다', async () => {
        liveConfig();
        renderWithQuery(<SettingsPage />);
        const rsi = await typeRisk('매수 기준 RSI(2)', '8');
        const days = await typeRisk('최대 보유 거래일', '7');
        const trades = await typeRisk('일일 최대 거래 횟수', '15');
        fireEvent.click(screen.getByRole('button', { name: '저장' }));
        expect(await screen.findByRole('button', { name: '저장 중…' })).toBeDisabled();
        expect(await screen.findByText('설정이 저장되었습니다')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^저장/ })).not.toBeInTheDocument();
        expect([rsi, days, trades].map((i) => (i as HTMLInputElement).value)).toEqual([
            '8',
            '7',
            '15',
        ]);
    });

    it('worst: 하나만 거절되면 그 칸만 적은 그대로 남기고 무엇이 왜 안 됐는지 말한다', async () => {
        liveConfig(['mr_max_hold_days']);
        renderWithQuery(<SettingsPage />);
        await typeRisk('매수 기준 RSI(2)', '8');
        const days = await typeRisk('최대 보유 거래일', '99');
        fireEvent.click(screen.getByRole('button', { name: '저장' }));
        expect(
            await screen.findByText('오류: 최대 보유 거래일: mr_max_hold_days 범위를 벗어났습니다'),
        ).toBeInTheDocument();
        expect(days).toHaveValue(99);
        // 남은 것은 그 칸 하나다. 다시 누르면 그것만 보낸다.
        mockedApi.updateConfig.mockClear();
        fireEvent.click(screen.getByRole('button', { name: '저장' }));
        await waitFor(() => expect(mockedApi.updateConfig).toHaveBeenCalledTimes(1));
    });

    it('worst: 저장하는 사이 다시 고친 칸은 지우지 않는다', async () => {
        liveConfig();
        let release!: () => void;
        const save = mockedApi.updateConfig.getMockImplementation()!;
        mockedApi.updateConfig.mockImplementation(async (body) => {
            await new Promise<void>((resolve) => (release = resolve));
            return save(body);
        });
        renderWithQuery(<SettingsPage />);
        const rsi = await typeRisk('매수 기준 RSI(2)', '8');
        fireEvent.click(screen.getByRole('button', { name: '저장' }));
        await screen.findByRole('button', { name: '저장 중…' });
        await typeRisk('매수 기준 RSI(2)', '9');
        release();
        await screen.findByText('설정이 저장되었습니다');
        expect(rsi).toHaveValue(9);
        expect(screen.getByRole('button', { name: '저장' })).toBeEnabled();
    });

    it('worst: 연달아 켜고 끄다 앞의 것이 실패했으면 그렇다고 말한다. 늦게 온 "저장되었습니다"가 덮지 않는다', async () => {
        liveConfig(['mr_weekend_entry_block']);
        const save = mockedApi.updateConfig.getMockImplementation()!;
        let release!: () => void;
        const later = new Promise<void>((resolve) => (release = resolve));
        mockedApi.updateConfig.mockImplementation(async (body) => {
            if ((body as { key: string }).key === 'idx_track_enabled') await later;
            return save(body);
        });
        renderWithQuery(<SettingsPage />);
        const first = '휴장 전날 신규 매수 금지';
        fireEvent.click(await screen.findByRole('button', { name: `${first} 비활성화` }));
        fireEvent.click(screen.getByRole('button', { name: '지수 저가 마감 비활성화' }));
        const failed = '오류: mr_weekend_entry_block 범위를 벗어났습니다';
        expect(await screen.findByText(failed)).toBeInTheDocument();
        const reads = mockedApi.getConfig.mock.calls.length;
        release();
        // 뒤의 것까지 끝나 다시 읽었다. 실패한 것은 되돌아오고, 된 것은 그대로다.
        await waitFor(() => expect(mockedApi.getConfig.mock.calls.length).toBeGreaterThan(reads));
        await screen.findByRole('button', { name: `${first} 비활성화` });
        await screen.findByRole('button', { name: '지수 저가 마감 활성화' });
        expect(screen.getByRole('status')).toHaveTextContent(failed);
        // 다음 것을 누르면 앞의 말은 지운다.
        fireEvent.click(screen.getByRole('button', { name: '지수 저가 마감 활성화' }));
        expect(await screen.findByText('저장되었습니다')).toBeInTheDocument();
    });

    it('worst: 설정을 바꾸면 상태도 바로 다시 읽는다. 다른 화면은 거기서 자동매매가 꺼졌는지 본다', async () => {
        liveConfig();
        renderWithQuery(<SettingsPage />);
        await screen.findByRole('button', { name: '지수 저가 마감 비활성화' });
        await waitFor(() => expect(mockedApi.getStatus).toHaveBeenCalledTimes(1));
        fireEvent.click(screen.getByRole('button', { name: '지수 저가 마감 비활성화' }));
        await waitFor(() => expect(mockedApi.getStatus).toHaveBeenCalledTimes(2));
    });

    it('shows success when all risk field saves succeed', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('투자 관리')).toBeInTheDocument();
        });

        const positionSizeInput = screen.getByDisplayValue('25000');
        await user.clear(positionSizeInput);
        await user.type(positionSizeInput, '8000');

        await user.click(screen.getByRole('button', { name: '저장' }));

        await waitFor(() => {
            expect(screen.getByText('설정이 저장되었습니다')).toBeInTheDocument();
        });
    });

    // -----------------------------------------------------------------------
    // dollar-amount inputs have no 0-100 cap
    // -----------------------------------------------------------------------

    it('dollar-amount inputs (dry_run_cash_usd) do NOT have max=100 cap', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('투자 관리')).toBeInTheDocument();
        });

        const positionSizeInput = screen.getByDisplayValue('25000');
        expect(positionSizeInput).not.toHaveAttribute('max', '100');
    });

    // -----------------------------------------------------------------------
    // dry_run_cash_usd / dry_run_cost_bps
    // -----------------------------------------------------------------------

    it('displays dry_run_cash_usd and dry_run_cost_bps with their helper text', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('투자 관리')).toBeInTheDocument();
        });

        expect(strategyInput('모의 계좌 예치금 ($)')).toHaveValue(25000);
        expect(strategyInput('모의 체결 비용 (bp, 편도)')).toHaveValue(10);
    });

    // -----------------------------------------------------------------------
    // 매매 실행 주기 — only 5/10 minutes
    // -----------------------------------------------------------------------

    it('실행 주기 선택지는 5분, 10분뿐이다', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        const select = await screen.findByLabelText('손절 확인 주기');
        const options = Array.from((select as HTMLSelectElement).options).map((option) => ({
            label: option.textContent,
            value: option.value,
        }));

        expect(options).toEqual([
            { label: '5분', value: '5' },
            { label: '10분', value: '10' },
        ]);
    });

    it('실행 주기는 저장된 값을 보여주고, 바꾸면 즉시 저장한다', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue({
            ...mockConfig,
            config: mockConfig.config.map((c) =>
                c.key === 'execute_interval_min' ? { ...c, value: 5 } : c,
            ),
        });
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        const select = await screen.findByLabelText('손절 확인 주기');
        expect(select).toHaveValue('5');

        await user.selectOptions(select, '10');

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'execute_interval_min',
            value: 10,
        });
    });

    // -----------------------------------------------------------------------
    // 아침 요약 발송 시각 (digest_hour_kst)
    // -----------------------------------------------------------------------

    it('발송 시각 설정이 없으면 10:00과 00:00~09:59 수면 모드를 보여준다', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        const select = await screen.findByLabelText('아침 요약 발송 시각');
        expect(select).toHaveValue('10');
        expect((select as HTMLSelectElement).options).toHaveLength(23);
        expect(
            screen.getByText('00:00~09:59의 알림은 모아서 10:00에 한 통으로 보냅니다.'),
        ).toBeInTheDocument();
    });

    it('발송 시각은 저장된 값을 보여주고, 바꾸면 즉시 저장한다', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue({
            ...mockConfig,
            config: [
                ...mockConfig.config,
                { key: 'digest_hour_kst', value: 7, updatedAt: '2026-01-01T00:00:00Z' },
            ],
        });
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        const select = await screen.findByLabelText('아침 요약 발송 시각');
        expect(select).toHaveValue('7');
        expect(screen.getByText(/^00:00~06:59의 알림은 모아서 07:00에/)).toBeInTheDocument();

        await user.selectOptions(select, '8');

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'digest_hour_kst',
            value: 8,
        });
    });

    it('실행 주기 설정이 없으면 기본 10분을 보여준다', async () => {
        mockedApi.getConfig.mockResolvedValue({
            ...mockConfig,
            config: mockConfig.config.filter((c) => c.key !== 'execute_interval_min'),
        });

        renderWithQuery(<SettingsPage />);

        expect(await screen.findByLabelText('손절 확인 주기')).toHaveValue('10');
    });

    // -----------------------------------------------------------------------
    // 전략 설정 — mr_rsi_entry / mr_max_hold_days / mr_stop_atr / mr_regime_filter
    // -----------------------------------------------------------------------

    /** Strategy/investment fields now have htmlFor+id (C4) — this still works via the
     * shared wrapper div, kept so the many existing call sites below don't need churn.
     * New tests use `getByLabelText` directly to pin the accessibility fix itself. */
    function strategyInput(labelText: string): HTMLInputElement {
        const label = screen.getByText(labelText);
        const input = label.closest('div')!.querySelector('input');
        expect(input).not.toBeNull();
        return input!;
    }

    it('전략 설정 입력이 기본값으로 렌더된다', async () => {
        mockedApi.getConfig.mockResolvedValue({
            ...mockConfig,
            config: mockConfig.config.filter((c) => !c.key.startsWith('mr_')),
        });

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('전략 설정')).toBeInTheDocument();
        });

        expect(strategyInput('매수 기준 RSI(2)')).toHaveValue(10);
        expect(strategyInput('최대 보유 거래일')).toHaveValue(10);
        expect(strategyInput('재난 손절 ATR 배수')).toHaveValue(10);
        expect(screen.getByLabelText('SPY 200일선 신규 매수 금지 비활성화')).toHaveTextContent(
            'ON',
        );
    });

    it('전략 설정 입력을 바꾸고 저장 버튼으로 저장한다', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('전략 설정')).toBeInTheDocument();
        });

        const rsiInput = strategyInput('매수 기준 RSI(2)');
        await user.clear(rsiInput);
        await user.type(rsiInput, '15');

        await user.click(screen.getByRole('button', { name: '저장' }));

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'mr_rsi_entry',
            value: 15,
        });
    });

    it('mr_stop_atr 입력은 0~20, step 0.5 범위를 갖는다', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        await waitFor(() => {
            expect(screen.getByText('재난 손절 ATR 배수')).toBeInTheDocument();
        });

        const stopAtrInput = screen.getByDisplayValue('5');
        expect(stopAtrInput).toHaveAttribute('min', '0');
        expect(stopAtrInput).toHaveAttribute('max', '20');
        expect(stopAtrInput).toHaveAttribute('step', '0.5');
    });

    it('SPY 200일선 필터 토글은 즉시 저장된다', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        const toggle = await screen.findByLabelText('SPY 200일선 신규 매수 금지 비활성화');
        await user.click(toggle);

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'mr_regime_filter',
            value: false,
        });
    });

    it('SPY 200일선 필터가 꺼져 있으면 OFF로 표시된다', async () => {
        mockedApi.getConfig.mockResolvedValue({
            ...mockConfig,
            config: mockConfig.config.map((c) =>
                c.key === 'mr_regime_filter' ? { ...c, value: false } : c,
            ),
        });

        renderWithQuery(<SettingsPage />);

        expect(await screen.findByLabelText('SPY 200일선 신규 매수 금지 활성화')).toHaveTextContent(
            'OFF',
        );
    });

    // -----------------------------------------------------------------------
    // 소프트 국면 캡 — SPY 50일선 아래면 동시 보유 제한 (옵션, 기본 OFF)
    // -----------------------------------------------------------------------

    it('소프트 국면 캡은 행이 없으면 OFF, 최대 보유 수 4로 보인다', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        expect(await screen.findByText('SPY 50일선 아래면 동시 보유 제한')).toBeInTheDocument();
        expect(screen.getByLabelText('SPY 50일선 동시 보유 제한 활성화')).toHaveTextContent('OFF');
        expect(screen.getByLabelText('최대 보유 수')).toHaveValue(4);
    });

    it('소프트 국면 캡 토글은 즉시 저장된다', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        await user.click(await screen.findByLabelText('SPY 50일선 동시 보유 제한 활성화'));

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'mr_soft_regime_enabled',
            value: true,
        });
    });

    it.each([
        ['mr_enabled', 'RSI(2) 눌림매수 비활성화'],
        ['idx_track_enabled', '지수 저가 마감 비활성화'],
        ['idx_orders_1x', '지수 주문: 1배 ETF 비활성화'],
        ['idx_orders_3x', '지수 주문: 3배 ETF 비활성화'],
        ['mr_weekend_entry_block', '휴장 전날 신규 매수 금지 비활성화'],
        ['alloc_cash_bracket', '현금 구간 자동 배분 비활성화'],
    ])('전략 트랙 %s는 행이 없으면 ON이고 끌 수 있다', async (key, label) => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);
        renderWithQuery(<SettingsPage />);

        await user.click(await screen.findByLabelText(label));

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({ type: 'config', key, value: false });
    });

    it('자금 배분 몫은 기본 50, 15로 보이고 바꿔 저장할 수 있다', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);
        renderWithQuery(<SettingsPage />);

        const etf = await screen.findByLabelText('1배 ETF 몫 (%)');
        expect(etf).toHaveValue(50);
        expect(screen.getByLabelText('3배 ETF 몫 (%)')).toHaveValue(15);

        await user.clear(etf);
        await user.type(etf, '40');
        await user.click(screen.getByRole('button', { name: '저장' }));

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'alloc_etf_pct',
            value: 40,
        });
    });

    it('두 몫의 합이 100을 넘으면 저장하지 않는다', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);
        renderWithQuery(<SettingsPage />);

        const etf = await screen.findByLabelText('1배 ETF 몫 (%)');
        await user.clear(etf);
        await user.type(etf, '90');
        await user.click(screen.getByRole('button', { name: '저장' }));

        expect(mockedApi.updateConfig).not.toHaveBeenCalled();
        expect(
            screen.getByText('오류: 1배 ETF 몫과 3배 ETF 몫의 합은 100 이하여야 합니다'),
        ).toBeInTheDocument();
    });

    it('소프트 국면 캡이 켜져 있으면 ON으로 표시되고 끌 수 있다', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue({
            ...mockConfig,
            config: [
                ...mockConfig.config,
                { key: 'mr_soft_regime_enabled', value: true, updatedAt: '2026-01-01T00:00:00Z' },
                {
                    key: 'mr_soft_regime_max_positions',
                    value: 6,
                    updatedAt: '2026-01-01T00:00:00Z',
                },
            ],
        });
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        const toggle = await screen.findByLabelText('SPY 50일선 동시 보유 제한 비활성화');
        expect(toggle).toHaveTextContent('ON');
        expect(screen.getByLabelText('최대 보유 수')).toHaveValue(6);
        await user.click(toggle);
        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'mr_soft_regime_enabled',
            value: false,
        });
    });

    it('최대 보유 수 입력은 1~8 정수 범위를 갖고 저장 버튼으로 저장된다', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        const input = await screen.findByLabelText('최대 보유 수');
        expect(input).toHaveAttribute('min', '1');
        expect(input).toHaveAttribute('max', '8');
        expect(input).toHaveAttribute('step', '1');

        await user.clear(input);
        await user.type(input, '3');
        await user.click(screen.getByRole('button', { name: '저장' }));

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'mr_soft_regime_max_positions',
            value: 3,
        });
    });

    it('최대 보유 수를 비우고 저장하면 요청 없이 인라인 오류를 보인다', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        const input = await screen.findByLabelText('최대 보유 수');
        await user.clear(input);
        await user.click(screen.getByRole('button', { name: '저장' }));

        expect(mockedApi.updateConfig).not.toHaveBeenCalled();
        expect(input).toHaveAttribute('aria-invalid', 'true');
        expect(screen.getByText(/최대 보유 수에 숫자를 입력하세요/)).toBeInTheDocument();
    });

    it('범위를 벗어난 최대 보유 수는 서버 거부 문구를 보이고 입력값을 유지한다', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockRejectedValue(
            new ApiError(
                400,
                JSON.stringify({
                    error: 'mr_soft_regime_max_positions must be an integer between 1 and 8',
                }),
            ),
        );

        renderWithQuery(<SettingsPage />);

        const input = await screen.findByLabelText('최대 보유 수');
        await user.clear(input);
        await user.type(input, '9');
        await user.click(screen.getByRole('button', { name: '저장' }));

        await waitFor(() => {
            expect(
                screen.getByText(/mr_soft_regime_max_positions must be an integer between 1 and 8/),
            ).toBeInTheDocument();
        });
        expect(input).toHaveValue(9);
    });

    // -----------------------------------------------------------------------
    // 분석 설정 섹션 helper copy
    // -----------------------------------------------------------------------

    it('분석 설정에 언제 도는지 적는다', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        expect(await screen.findByText('매수 신호가 난 종목만, 장 마감 직후')).toBeInTheDocument();
    });

    // -----------------------------------------------------------------------
    // C2 — clearing a numeric field blocks its save instead of sending 0
    // -----------------------------------------------------------------------

    it('clearing mr_stop_atr and saving sends no request for that key and shows an inline error', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        const stopAtrInput = await screen.findByLabelText('재난 손절 ATR 배수');
        await user.clear(stopAtrInput);

        await user.click(screen.getByRole('button', { name: '저장' }));

        // Never sent as 0 — the field is excluded from the save entirely.
        expect(mockedApi.updateConfig).not.toHaveBeenCalledWith(
            expect.objectContaining({ key: 'mr_stop_atr' }),
        );
        expect(screen.getByText('숫자를 입력하세요')).toBeInTheDocument();
        // The typed (empty) value is kept, not reverted to the last saved 5.
        expect(stopAtrInput).toHaveValue(null);
    });

    it('a non-finite risk value also blocks its own save while other valid fields still save', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockResolvedValue(undefined);

        renderWithQuery(<SettingsPage />);

        const stopAtrInput = await screen.findByLabelText('재난 손절 ATR 배수');
        await user.clear(stopAtrInput);

        const rsiInput = screen.getByLabelText('매수 기준 RSI(2)');
        await user.clear(rsiInput);
        await user.type(rsiInput, '15');

        await user.click(screen.getByRole('button', { name: '저장' }));

        expect(mockedApi.updateConfig).toHaveBeenCalledWith({
            type: 'config',
            key: 'mr_rsi_entry',
            value: 15,
        });
        expect(mockedApi.updateConfig).not.toHaveBeenCalledWith(
            expect.objectContaining({ key: 'mr_stop_atr' }),
        );
    });

    // -----------------------------------------------------------------------
    // C4 — strategy/investment inputs are properly labelled (id + htmlFor)
    // -----------------------------------------------------------------------

    it('exposes strategy and investment inputs via getByLabelText (C4)', async () => {
        mockedApi.getConfig.mockResolvedValue(mockConfig);

        renderWithQuery(<SettingsPage />);

        expect(await screen.findByLabelText('매수 기준 RSI(2)')).toHaveValue(10);
        expect(screen.getByLabelText('최대 보유 거래일')).toHaveValue(10);
        expect(screen.getByLabelText('재난 손절 ATR 배수')).toHaveValue(5);
        expect(screen.getByLabelText('모의 체결 비용 (bp, 편도)')).toHaveValue(10);
        expect(screen.getByLabelText('일일 최대 거래 횟수')).toHaveValue(20);
    });

    // -----------------------------------------------------------------------
    // C5 — failed risk saves show the server's message and keep typed values
    // -----------------------------------------------------------------------

    it('shows the server error message and keeps the typed value on a failed risk save (C5)', async () => {
        const user = userEvent.setup();
        mockedApi.getConfig.mockResolvedValue(mockConfig);
        mockedApi.updateConfig.mockRejectedValue(
            new ApiError(400, JSON.stringify({ error: 'mr_stop_atr must be between 0 and 20' })),
        );

        renderWithQuery(<SettingsPage />);

        const stopAtrInput = await screen.findByLabelText('재난 손절 ATR 배수');
        await user.clear(stopAtrInput);
        await user.type(stopAtrInput, '25');

        await user.click(screen.getByRole('button', { name: '저장' }));

        await waitFor(() => {
            expect(screen.getByText(/mr_stop_atr must be between 0 and 20/)).toBeInTheDocument();
        });
        // Typed value stays — it is not silently cleared back to the last saved 5.
        expect(stopAtrInput).toHaveValue(25);
    });

    describe('봇 예산', () => {
        const account = (broker: string, botBudget: object | null = null) => ({
            broker,
            cashBalance: 9000,
            activePositions: 0,
            todayTrades: 0,
            sizing: null,
            botBudget,
        });
        const open = async (config: object[], accounts: object[]) => {
            mockedApi.getConfig.mockResolvedValue({
                ...mockConfig,
                config: [...mockConfig.config, ...config],
            });
            mockedApi.getStatus.mockResolvedValue({ accounts } as never);
            renderWithQuery(<SettingsPage />);
            return screen.findByRole('textbox', { name: '메리츠' });
        };

        it('계좌마다 지금 예산을 보여주고, 저장하면 알린다', async () => {
            mockedApi.updateConfig.mockResolvedValue(undefined);
            const meritz = await open(
                [{ key: 'bot_budget_meritz', value: 5000, updatedAt: '2026-01-01T00:00:00Z' }],
                [
                    account('toss'),
                    account('meritz', {
                        limit: 4700,
                        realized: -300,
                        since: '2026-01-01T00:00:00Z',
                    }),
                ],
            );
            expect(meritz).toHaveValue('4700');
            expect(screen.getByRole('textbox', { name: '토스' })).toHaveValue('');
            expect(screen.getByText('$5,000.00에서 손익 -$300.00.')).toBeInTheDocument();
            await userEvent.clear(meritz);
            await userEvent.type(meritz, '4000');
            await userEvent.click(screen.getByRole('button', { name: '저장' }));
            expect(await screen.findByText('설정이 저장되었습니다')).toBeInTheDocument();
            expect(mockedApi.updateConfig).toHaveBeenCalledWith({
                type: 'config',
                key: 'bot_budget_meritz',
                value: 4000,
            });
        });

        it('worst: 상태가 아직 앞의 금액을 말하면 그 손익을 지금 것처럼 적지 않는다', async () => {
            // 같은 5,000을 다시 저장해도 손익은 처음부터 센다.
            const meritz = await open(
                [{ key: 'bot_budget_meritz', value: 5000, updatedAt: '2026-01-02T00:00:00Z' }],
                [
                    account('meritz', {
                        limit: 4700,
                        realized: -300,
                        since: '2026-01-01T00:00:00Z',
                    }),
                ],
            );
            expect(meritz).toHaveValue('5000');
            expect(screen.queryByText(/에서 손익/)).not.toBeInTheDocument();
        });

        it('현금 구간을 껐으면 작은 예산이 ETF만 산다고 적지 않는다', async () => {
            const saved = {
                key: 'bot_budget_meritz',
                value: 1000,
                updatedAt: '2026-01-01T00:00:00Z',
            };
            const levOnly = '지금 남은 $1,000.00로는 3배 ETF만 삽니다. 손절이 없습니다.';
            await open([saved], [account('meritz')]);
            expect(screen.getByText(levOnly)).toBeInTheDocument();
            cleanup();
            await open(
                [saved, { key: 'alloc_cash_bracket', value: false, updatedAt: '' }],
                [account('meritz')],
            );
            expect(screen.queryByText(levOnly)).not.toBeInTheDocument();
        });

        it('봇이 이미 산 만큼은 남은 돈이 아니다', async () => {
            await open(
                [{ key: 'bot_budget_meritz', value: 2000, updatedAt: '2026-01-01T00:00:00Z' }],
                [{ ...account('meritz'), invested: 700 }],
            );
            expect(screen.getByText(/^지금 남은 \$1,300.00로는 3배 ETF만/)).toBeInTheDocument();
        });

        it('worst: 저장된 값이 손상됐으면 봇이 보는 대로(0) 보여준다. 제한 없음이라고 하지 않는다', async () => {
            const updatedAt = '2026-01-01T00:00:00Z';
            const meritz = await open(
                [{ key: 'bot_budget_meritz', value: '3000', updatedAt }],
                [account('meritz', { limit: 0, realized: 0, since: updatedAt })],
            );
            expect(meritz).toHaveValue('0');
        });

        it('worst: 어느 계좌가 있는지 못 읽었으면 칸을 지어내지 않는다', async () => {
            mockedApi.getConfig.mockResolvedValue(mockConfig);
            mockedApi.getStatus.mockResolvedValue({} as never);
            renderWithQuery(<SettingsPage />);
            await screen.findByText('시스템 제어');
            expect(screen.queryByText('봇 예산 ($)')).not.toBeInTheDocument();
        });
    });
});
