import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { TickerSearch } from '../TickerSearch';
import { api } from '@/lib/api';

vi.mock('@/lib/api', () => ({
    api: {
        searchTickers: vi.fn(),
    },
}));

const mockedApi = vi.mocked(api);

function renderWithQuery(component: React.ReactElement) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    return render(<QueryClientProvider client={queryClient}>{component}</QueryClientProvider>);
}

const mockResults = [
    { symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ' },
    { symbol: 'AMZN', name: 'Amazon.com Inc.', exchange: 'NASDAQ' },
];

describe('TickerSearch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('renders search input with correct aria attributes', () => {
        const onSelect = vi.fn();
        renderWithQuery(<TickerSearch onSelect={onSelect} />);

        const input = screen.getByRole('combobox');
        expect(input).toBeInTheDocument();
        expect(input).toHaveAttribute('aria-label', '종목 검색');
        expect(input).toHaveAttribute('aria-autocomplete', 'list');
        expect(input).toHaveAttribute('aria-expanded', 'false');
    });

    it('shows dropdown when typing and results are available', async () => {
        const user = userEvent.setup();
        const onSelect = vi.fn();
        mockedApi.searchTickers.mockResolvedValue(mockResults);

        renderWithQuery(<TickerSearch onSelect={onSelect} />);

        const input = screen.getByRole('combobox');
        await user.type(input, 'AA');

        await waitFor(() => {
            expect(screen.getByRole('listbox')).toBeInTheDocument();
        });

        expect(screen.getByText('AAPL')).toBeInTheDocument();
        expect(screen.getByText('Apple Inc.')).toBeInTheDocument();
        expect(screen.getByText('AMZN')).toBeInTheDocument();
        expect(screen.getByText('Amazon.com Inc.')).toBeInTheDocument();
    });

    it('calls onSelect when an item is clicked', async () => {
        const user = userEvent.setup();
        const onSelect = vi.fn();
        mockedApi.searchTickers.mockResolvedValue(mockResults);

        renderWithQuery(<TickerSearch onSelect={onSelect} />);

        const input = screen.getByRole('combobox');
        await user.type(input, 'AA');

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        const aaplButton = screen.getByText('AAPL').closest('button')!;
        await user.click(aaplButton);

        expect(onSelect).toHaveBeenCalledWith({
            symbol: 'AAPL',
            name: 'Apple Inc.',
            exchange: 'NASDAQ',
        });
    });

    it('clears input and closes dropdown after selection', async () => {
        const user = userEvent.setup();
        const onSelect = vi.fn();
        mockedApi.searchTickers.mockResolvedValue(mockResults);

        renderWithQuery(<TickerSearch onSelect={onSelect} />);

        const input = screen.getByRole('combobox');
        await user.type(input, 'AA');

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        const aaplButton = screen.getByText('AAPL').closest('button')!;
        await user.click(aaplButton);

        expect(input).toHaveValue('');
        expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('hides dropdown on click outside', async () => {
        const user = userEvent.setup();
        const onSelect = vi.fn();
        mockedApi.searchTickers.mockResolvedValue(mockResults);

        renderWithQuery(
            <div>
                <TickerSearch onSelect={onSelect} />
                <button type="button">외부 버튼</button>
            </div>,
        );

        const input = screen.getByRole('combobox');
        await user.type(input, 'AA');

        await waitFor(() => {
            expect(screen.getByRole('listbox')).toBeInTheDocument();
        });

        // Changed from mousedown → pointerdown (covers touch + mouse)
        fireEvent.pointerDown(screen.getByText('외부 버튼'));

        expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('has mobile-friendly search input attributes', () => {
        const onSelect = vi.fn();
        renderWithQuery(<TickerSearch onSelect={onSelect} />);

        const input = screen.getByRole('combobox');
        expect(input).toHaveAttribute('type', 'search');
        expect(input).toHaveAttribute('inputMode', 'search');
        expect(input).toHaveAttribute('autoCapitalize', 'characters');
        expect(input).toHaveAttribute('autoCorrect', 'off');
        expect(input).toHaveAttribute('autoComplete', 'off');
        expect(input).toHaveAttribute('enterKeyHint', 'search');
    });

    it('shows empty state when no results found', async () => {
        const user = userEvent.setup();
        const onSelect = vi.fn();
        mockedApi.searchTickers.mockResolvedValue([]);

        renderWithQuery(<TickerSearch onSelect={onSelect} />);

        const input = screen.getByRole('combobox');
        await user.type(input, 'XYZ');

        expect(await screen.findByText(/^검색 결과가 없습니다./)).toBeInTheDocument();
    });

    it('찾는 동안과 실패를 "결과 없음"으로 보이지 않게 한다', async () => {
        const user = userEvent.setup();
        mockedApi.searchTickers.mockReturnValueOnce(new Promise(() => {}));
        renderWithQuery(<TickerSearch onSelect={vi.fn()} />);
        await user.type(screen.getByRole('combobox'), 'X');
        expect(await screen.findByText('찾는 중…')).toBeInTheDocument();
        mockedApi.searchTickers.mockRejectedValue(new Error('down'));
        await user.type(screen.getByRole('combobox'), 'Y');
        expect(
            await screen.findByText('검색하지 못했습니다. 다시 시도하세요.'),
        ).toBeInTheDocument();
    });

    it('sets aria-expanded to true when dropdown is visible', async () => {
        const user = userEvent.setup();
        const onSelect = vi.fn();
        mockedApi.searchTickers.mockResolvedValue(mockResults);

        renderWithQuery(<TickerSearch onSelect={onSelect} />);

        const input = screen.getByRole('combobox');
        await user.type(input, 'AA');

        await waitFor(() => {
            expect(input).toHaveAttribute('aria-expanded', 'true');
        });
    });

    it('검색어가 비어 있을 때 누르면 최근 본 종목을 보여준다. 고르면 닫힌다', async () => {
        const user = userEvent.setup();
        const onSelect = vi.fn();
        renderWithQuery(<TickerSearch onSelect={onSelect} recent={['NVDA', 'AAPL']} />);
        expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
        await user.click(screen.getByRole('combobox'));
        expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['NVDA', 'AAPL']);
        await user.click(screen.getByRole('option', { name: 'AAPL' }));
        expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ symbol: 'AAPL' }));
        expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('검색을 시작하면 최근 본 종목은 물러난다. 최근 본 것이 없으면 아무것도 띄우지 않는다', async () => {
        const user = userEvent.setup();
        renderWithQuery(<TickerSearch onSelect={vi.fn()} recent={['NVDA']} />);
        await user.type(screen.getByRole('combobox'), 'a');
        expect(screen.queryByRole('listbox', { name: '최근 본 종목' })).not.toBeInTheDocument();
        await user.clear(screen.getByRole('combobox'));
        expect(screen.getByRole('listbox', { name: '최근 본 종목' })).toBeInTheDocument();
    });

    it('uses custom placeholder when provided', () => {
        const onSelect = vi.fn();
        renderWithQuery(<TickerSearch onSelect={onSelect} placeholder="검색..." />);

        expect(screen.getByPlaceholderText('검색...')).toBeInTheDocument();
    });
});
