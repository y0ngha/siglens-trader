import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { AnalysisPage } from '../Analysis';
import { api } from '@/lib/api';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: {
        getAnalysis: vi.fn(),
        triggerAnalysis: vi.fn(),
    },
}));

const mockedApi = vi.mocked(api);

function renderWithQuery(component: React.ReactElement) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    return render(<QueryClientProvider client={queryClient}>{component}</QueryClientProvider>);
}

describe('AnalysisPage', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('shows loading skeleton initially', () => {
        mockedApi.getAnalysis.mockReturnValue(new Promise(() => {}));
        renderWithQuery(<AnalysisPage />);
        expect(screen.getByLabelText('로딩 중')).toBeInTheDocument();
    });

    it('names the bars each technical analysis read: a five-minute reading is not the daily one', async () => {
        const entry = (id: number, symbol: string, timeframe?: string) => ({
            id,
            symbol,
            analysisType: 'technical',
            timeframe,
            result: { trend: 'bullish' },
            createdAt: new Date().toISOString(),
        });
        mockedApi.getAnalysis.mockResolvedValue([
            entry(1, 'AAPL', '1Day'),
            entry(2, 'NVDA', '5Min'),
            entry(3, 'LAES', '1Hour+ext'),
            entry(4, 'AMD', '1Month'),
            entry(5, 'TSLA'),
        ]);
        renderWithQuery(<AnalysisPage />);
        expect(await screen.findByText('기술적 (5분봉)')).toBeInTheDocument();
        expect(screen.getByText('기술적 (1시간봉, 시간외 포함)')).toBeInTheDocument();
        expect(screen.getByText('기술적 (1Month)')).toBeInTheDocument();
        expect(screen.getAllByText('기술적 (일봉)')).toHaveLength(2);
    });

    it('displays analysis entries grouped by symbol', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                analysisType: 'technical',
                result: JSON.stringify({ signal: 'bullish' }),
                createdAt: new Date(Date.now() - 2 * 60_000).toISOString(),
            },
            {
                id: 2,
                symbol: 'AAPL',
                analysisType: 'news',
                result: JSON.stringify({ signal: 'neutral' }),
                createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
            },
            {
                id: 3,
                symbol: 'TSLA',
                analysisType: 'technical',
                result: JSON.stringify({ signal: 'bearish' }),
                createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('분석 결과')).toBeInTheDocument();
        });

        expect(screen.getByText('AAPL')).toBeInTheDocument();
        expect(screen.getByText('TSLA')).toBeInTheDocument();
        expect(screen.getAllByText('기술적 (일봉)')).toHaveLength(2);
        expect(screen.getByText('뉴스')).toBeInTheDocument();
        expect(screen.getByText('강세')).toBeInTheDocument();
        expect(screen.getByText('약세')).toBeInTheDocument();
    });

    it('시장 전체의 뉴스 요약은 종목 이름 자리에 "시장"이라고 적는다', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'MARKET',
                analysisType: 'news',
                result: { overallSentiment: 'bearish' },
                createdAt: new Date().toISOString(),
            },
        ]);
        renderWithQuery(<AnalysisPage />);
        expect(await screen.findByRole('heading', { name: '시장' })).toBeInTheDocument();
        expect(screen.queryByText('MARKET')).not.toBeInTheDocument();
    });

    it('shows empty state when no analysis data', async () => {
        mockedApi.getAnalysis.mockResolvedValue([]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('분석 결과가 없습니다')).toBeInTheDocument();
        });
    });

    it('shows error message on failure', async () => {
        mockedApi.getAnalysis.mockRejectedValue(new Error('Failed to fetch'));

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByRole('alert')).toBeInTheDocument();
        });

        expect(screen.getByText('오류: Failed to fetch')).toBeInTheDocument();
    });

    it('handles malformed result JSON gracefully', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                analysisType: 'technical',
                result: 'not valid json',
                createdAt: new Date().toISOString(),
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        expect(screen.getByText('중립')).toBeInTheDocument();
    });

    // --- Staleness indicator tests (single 24h threshold for all types) ---

    it('shows "오래됨" badge for stale analysis (older than 24 hours)', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                analysisType: 'technical',
                result: JSON.stringify({ signal: 'bullish' }),
                createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('오래됨')).toBeInTheDocument();
        });
    });

    it('does not show "오래됨" badge for fresh analysis (less than 24 hours)', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                analysisType: 'technical',
                result: JSON.stringify({ signal: 'bullish' }),
                createdAt: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString(),
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        expect(screen.queryByText('오래됨')).not.toBeInTheDocument();
    });

    it('applies the same 24h staleness threshold to non-technical analysis', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                analysisType: 'news',
                result: JSON.stringify({ signal: 'neutral' }),
                createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('오래됨')).toBeInTheDocument();
        });
    });

    it('uses yellow border for stale analysis group', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                analysisType: 'technical',
                result: JSON.stringify({ signal: 'bullish' }),
                createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        const listItem = screen.getByText('AAPL').closest('li');
        expect(listItem).toHaveClass('border-yellow-500/30');
    });

    it('uses sourceAnalyzedAt before fresh analyzedAt and createdAt for display and staleness', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                analysisType: 'technical',
                result: JSON.stringify({ signal: 'bullish' }),
                createdAt: new Date().toISOString(),
                analyzedAt: new Date().toISOString(),
                sourceAnalyzedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('오래됨')).toBeInTheDocument();
        });
        expect(screen.getByText('1일 전')).toHaveClass('text-yellow-500');
    });

    it('falls back from null sourceAnalyzedAt to analyzedAt', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                analysisType: 'technical',
                result: JSON.stringify({ signal: 'bullish' }),
                createdAt: new Date().toISOString(),
                analyzedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
                sourceAnalyzedAt: null,
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('오래됨')).toBeInTheDocument();
        });
        expect(screen.getByText('1일 전')).toHaveClass('text-yellow-500');
    });

    // --- Re-analysis trigger visibility ---

    it('hides re-analysis buttons for symbol groups', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                analysisType: 'technical',
                result: JSON.stringify({ signal: 'bullish' }),
                createdAt: new Date().toISOString(),
            },
            {
                id: 2,
                symbol: 'TSLA',
                analysisType: 'news',
                result: JSON.stringify({ signal: 'neutral' }),
                createdAt: new Date().toISOString(),
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        expect(screen.queryByLabelText('AAPL 재분석')).not.toBeInTheDocument();
        expect(screen.queryByLabelText('TSLA 재분석')).not.toBeInTheDocument();
    });

    it('does not call triggerAnalysis from the analysis page', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                analysisType: 'technical',
                result: JSON.stringify({ signal: 'bullish' }),
                createdAt: new Date().toISOString(),
            },
        ]);
        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        expect(mockedApi.triggerAnalysis).not.toHaveBeenCalled();
    });

    // --- Signal extraction tests ---

    it('extracts trend field from result', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'MSFT',
                analysisType: 'technical',
                result: JSON.stringify({ trend: 'bearish' }),
                createdAt: new Date().toISOString(),
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('약세')).toBeInTheDocument();
        });
    });

    it('extracts overallSentiment field from result', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'MSFT',
                analysisType: 'news',
                result: JSON.stringify({ overallSentiment: 'bullish' }),
                createdAt: new Date().toISOString(),
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('강세')).toBeInTheDocument();
        });
    });

    // --- entry_review type + fallback label ---

    it('renders an entry_review row with the AI review note', async () => {
        mockedApi.getAnalysis.mockResolvedValue([
            {
                id: 1,
                symbol: 'AAPL',
                analysisType: 'entry_review',
                result: JSON.stringify({ signal: 'neutral' }),
                createdAt: new Date().toISOString(),
            },
        ]);

        renderWithQuery(<AnalysisPage />);

        await waitFor(() => {
            expect(screen.getByText('AAPL')).toBeInTheDocument();
        });

        // 새 타입 라벨이 없으므로 원문 그대로(fallback) 렌더된다.
        expect(screen.getByText('entry_review')).toBeInTheDocument();
    });
});
