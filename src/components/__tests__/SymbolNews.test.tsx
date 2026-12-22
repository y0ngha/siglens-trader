import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SymbolNews } from '../SymbolNews';
import { api, ApiError, type MoveDay } from '@/lib/api';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: {
        getNews: vi.fn(),
        getMoves: vi.fn(),
        triggerAnalysis: vi.fn(),
        getAnalysisStatus: vi.fn(),
    },
}));
const mocked = vi.mocked(api);

const headline = (id: string, title = `Nvidia headline ${id}`) => ({
    id,
    title,
    source: 'Wire',
    url: `https://example.com/${id}`,
    publishedAt: '2026-12-22T15:00:00Z',
});
const day = (over: Partial<MoveDay> = {}): MoveDay => ({
    date: '2026-12-22',
    changePct: -4.71,
    marketPct: -0.7,
    withMarket: false,
    items: [headline('d1', 'Nvidia drops 4%')],
    marketItems: [],
    ...over,
});
const analysis = {
    type: 'news',
    signal: 'bullish',
    summary: '신제품 수요가 주가를 끌어올렸다.',
    analyzedAt: '2026-12-22T15:00:00Z',
    events: ['신제품 발표', '목표가 상향'],
    upcoming: [],
    market: null,
    details: [],
};
const moves = (...days: MoveDay[]) => ({ symbol: 'NVDA', complete: true, days });
const news = (over: object = {}) => ({ symbol: 'NVDA', items: [], analyses: [], ...over });

const renderNews = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <SymbolNews symbol="NVDA" />
        </QueryClientProvider>,
    );
    return userEvent.setup();
};

beforeEach(() => {
    vi.resetAllMocks();
    mocked.getNews.mockResolvedValue(news());
    mocked.getMoves.mockResolvedValue(moves(day()));
    mocked.getAnalysisStatus.mockResolvedValue({ status: 'idle', error: null });
});

describe('크게 움직인 날', () => {
    it('그날의 등락, S&P 500 등락, 뉴스를 보여준다. 가장 최근 날만 펴 둔다', async () => {
        mocked.getMoves.mockResolvedValue({
            symbol: 'NVDA',
            complete: true,
            days: [
                day(),
                day({
                    date: '2026-12-10',
                    changePct: -5.46,
                    marketPct: -2.93,
                    withMarket: true,
                    items: [],
                    marketItems: [headline('m1', 'Stocks sharply lower following CPI report')],
                }),
            ],
        });
        renderNews();
        const latest = (await screen.findByText('Nvidia drops 4%')).closest('details')!;
        expect(latest).toHaveAttribute('open');
        expect(latest.querySelector('summary')).toHaveTextContent('12. 22.-4.71%S&P 500 -0.70%');
        const older = screen.getByText('Stocks sharply lower following CPI report');
        const row = older.closest('details')!;
        expect(row).not.toHaveAttribute('open');
        expect(row).toHaveTextContent('시장도 함께 하락');
        expect(row).toHaveTextContent('이날 나온 뉴스가 없습니다.');
        expect(within(row).getByText('시장 뉴스')).toBeInTheDocument();
        expect(latest).not.toHaveTextContent('시장도 함께');
    });

    it('worst: 못 읽은 것과 없는 것을 가른다', async () => {
        mocked.getMoves.mockResolvedValue(moves(day({ items: null, marketPct: null })));
        renderNews();
        const row = (await screen.findByText(/-4.71%/)).closest('details')!;
        expect(row).toHaveTextContent('뉴스를 불러오지 못했습니다.');
        expect(row).not.toHaveTextContent('S&P 500');
        expect(row).not.toHaveTextContent('시장 뉴스');
    });

    it('worst: 시장도 함께 움직였는데 시장 뉴스를 못 읽었으면 그렇게 말한다', async () => {
        mocked.getMoves.mockResolvedValue(moves(day({ withMarket: true, marketItems: null })));
        renderNews();
        const row = (await screen.findByText('Nvidia drops 4%')).closest('details')!;
        expect(row).toHaveTextContent('시장 뉴스를 불러오지 못했습니다.');
    });

    it('worst: 일봉을 못 읽으면 한 줄로 알리고 아래 뉴스는 그대로 보여준다', async () => {
        mocked.getMoves.mockRejectedValue(new ApiError(502, 'FMP 429'));
        mocked.getNews.mockResolvedValue(news({ items: [headline('1')] }));
        renderNews();
        expect(await screen.findByRole('alert')).toHaveTextContent('불러오지 못했습니다.');
        expect(await screen.findByRole('link', { name: /headline 1/ })).toBeInTheDocument();
    });

    it('edge: 새로 상장한 종목처럼 일봉이 없으면 없다고 말한다', async () => {
        mocked.getMoves.mockResolvedValue(moves());
        renderNews();
        expect(await screen.findByText('최근 2주의 일봉이 없습니다.')).toBeInTheDocument();
    });
});

describe('시장', () => {
    it('시장으로 바꾸면 같은 화면이 시장 전체의 것을 보여준다', async () => {
        const user = renderNews();
        await user.click(screen.getByRole('radio', { name: '시장' }));
        expect(mocked.getNews).toHaveBeenLastCalledWith('MARKET', expect.anything());
        expect(mocked.getMoves).toHaveBeenLastCalledWith('MARKET', expect.anything());
        expect(await screen.findByText(/시장이 움직인 이유를/)).toBeInTheDocument();
        const row = (await screen.findByText('Nvidia drops 4%')).closest('details')!;
        expect(row.querySelector('summary')).toHaveTextContent('12. 22.-4.71%S&P 500');
        mocked.triggerAnalysis.mockResolvedValue({ status: 'running' });
        mocked.getAnalysisStatus.mockResolvedValue({ status: 'idle', error: null });
        await user.click(screen.getByRole('button', { name: '분석 받기' }));
        expect(mocked.triggerAnalysis).toHaveBeenCalledWith(
            expect.objectContaining({ symbol: 'MARKET', type: 'news' }),
        );
        await user.click(screen.getByRole('radio', { name: 'NVDA' }));
        expect(await screen.findByText(/주가가 움직인 이유를/)).toBeInTheDocument();
    });
});

describe('AI 요약과 최근 뉴스', () => {
    it('머리기사를 새 탭으로 여는 링크로 보여준다', async () => {
        mocked.getMoves.mockResolvedValue(moves());
        mocked.getNews.mockResolvedValue(news({ items: [headline('1'), headline('2')] }));
        renderNews();
        expect(screen.getByText('뉴스를 불러오는 중…')).toBeInTheDocument();
        const link = await screen.findByRole('link', { name: /Nvidia headline 1/ });
        expect(link).toHaveAttribute('href', 'https://example.com/1');
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer');
        expect(link).toHaveTextContent('Wire');
        expect(screen.getAllByRole('link')).toHaveLength(2);
    });

    it('AI 요약: 주가를 움직이는 것, 주요 내용, 예정된 일정. 없는 칸은 뺀다', async () => {
        mocked.getNews.mockResolvedValue(news({ analyses: [analysis] }));
        renderNews();
        expect(await screen.findByText('신제품 수요가 주가를 끌어올렸다.')).toBeInTheDocument();
        expect(screen.getByText('강세')).toBeInTheDocument();
        expect(screen.getByText('주요 내용').nextSibling).toHaveTextContent(
            '신제품 발표목표가 상향',
        );
        expect(screen.queryByText('예정된 일정')).not.toBeInTheDocument();
    });

    it('분석 받기가 끝나면 뉴스를 다시 읽어 요약을 보여준다', async () => {
        mocked.triggerAnalysis.mockResolvedValue({ status: 'running' });
        mocked.getAnalysisStatus.mockResolvedValue({ status: 'idle', error: null });
        const user = renderNews();
        await screen.findByText('최근 7일 동안 뉴스가 없습니다.');
        mocked.getNews.mockResolvedValue(news({ analyses: [analysis] }));
        mocked.getMoves.mockResolvedValue(
            moves(day({ items: [headline('d1', '엔비디아 4% 하락')] })),
        );
        await user.click(screen.getByRole('button', { name: '분석 받기' }));
        expect(mocked.triggerAnalysis).toHaveBeenCalledWith(
            expect.objectContaining({ symbol: 'NVDA', type: 'news' }),
        );
        expect(await screen.findByText('신제품 수요가 주가를 끌어올렸다.')).toBeInTheDocument();
        // AI가 읽은 기사는 한국어 제목이 생긴다. 위의 등락 목록도 다시 읽는다.
        expect(await screen.findByText('엔비디아 4% 하락')).toBeInTheDocument();
    });

    it('요약을 받는 동안 시장을 보고 돌아와도, 그사이 끝난 요약이 바로 보인다', async () => {
        mocked.triggerAnalysis.mockResolvedValue({ status: 'running' });
        const user = renderNews();
        await screen.findByText('최근 7일 동안 뉴스가 없습니다.');
        mocked.getAnalysisStatus.mockResolvedValue({ status: 'running', error: null });
        await user.click(screen.getByRole('button', { name: '분석 받기' }));
        expect(await screen.findByRole('button', { name: '분석 중…' })).toBeDisabled();

        mocked.getAnalysisStatus.mockResolvedValue({ status: 'idle', error: null });
        await user.click(screen.getByRole('radio', { name: '시장' }));
        expect(await screen.findByRole('button', { name: '분석 받기' })).toBeEnabled();
        mocked.getNews.mockResolvedValue(news({ analyses: [analysis] }));
        await user.click(screen.getByRole('radio', { name: 'NVDA' }));
        expect(await screen.findByText('신제품 수요가 주가를 끌어올렸다.')).toBeInTheDocument();
    });

    it('worst: 분석이 실패하면 사유를 보여준다', async () => {
        mocked.triggerAnalysis.mockResolvedValue({ status: 'running' });
        mocked.getAnalysisStatus.mockResolvedValue({
            status: 'idle',
            error: '분석할 최근 뉴스가 없습니다.',
        });
        const user = renderNews();
        await user.click(screen.getByRole('button', { name: '분석 받기' }));
        expect(await screen.findByText(/분석할 최근 뉴스가 없습니다/)).toBeInTheDocument();
    });

    it('worst: 머리기사를 못 읽어도(items가 null) 저장된 요약은 보여준다', async () => {
        mocked.getNews.mockResolvedValue(news({ items: null, analyses: [analysis] }));
        renderNews();
        expect(await screen.findByText('신제품 수요가 주가를 끌어올렸다.')).toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('뉴스를 불러오지 못했습니다.');
    });

    it('worst: 저장된 요약을 못 읽었으면(null) 요약이 없는 것처럼 말하지 않는다. 돌아오면 다시 읽는다', async () => {
        mocked.getNews.mockResolvedValue(news({ items: [headline('1')], analyses: null }));
        const user = renderNews();
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '저장된 요약을 불러오지 못했습니다.',
        );
        expect(screen.queryByText(/움직인 이유를/)).not.toBeInTheDocument();
        expect(screen.getByRole('link', { name: /headline 1/ })).toBeInTheDocument();
        mocked.getNews.mockResolvedValue(news({ analyses: [analysis] }));
        await user.click(screen.getByRole('radio', { name: '시장' }));
        await user.click(screen.getByRole('radio', { name: 'NVDA' }));
        expect(await screen.findByText('신제품 수요가 주가를 끌어올렸다.')).toBeInTheDocument();
    });

    it('worst: 조회 자체가 실패하면 한 줄로 알린다', async () => {
        mocked.getNews.mockRejectedValue(new ApiError(500, 'x'));
        renderNews();
        expect(await screen.findByRole('alert')).toHaveTextContent('뉴스를 불러오지 못했습니다.');
    });

    it('worst: 일부를 못 읽은 답은 묵히지 않는다. 다른 것을 보고 돌아오면 바로 다시 읽는다', async () => {
        mocked.getNews.mockResolvedValue(news({ items: null }));
        mocked.getMoves.mockResolvedValue({ ...moves(day({ items: null })), complete: false });
        const user = renderNews();
        await screen.findByRole('alert');
        mocked.getNews.mockResolvedValue(news({ items: [headline('1')] }));
        mocked.getMoves.mockResolvedValue(moves(day()));
        await user.click(screen.getByRole('radio', { name: '시장' }));
        await user.click(screen.getByRole('radio', { name: 'NVDA' }));
        expect(await screen.findByRole('link', { name: /headline 1/ })).toBeInTheDocument();
        expect(await screen.findByText('Nvidia drops 4%')).toBeInTheDocument();
    });

    it('다 읽은 답은 5분 동안 다시 묻지 않는다', async () => {
        mocked.getNews.mockResolvedValue(news({ items: [headline('1')] }));
        const user = renderNews();
        await screen.findByRole('link', { name: /headline 1/ });
        await user.click(screen.getByRole('radio', { name: '시장' }));
        await user.click(screen.getByRole('radio', { name: 'NVDA' }));
        await screen.findByRole('link', { name: /headline 1/ });
        const asked = (fn: { mock: { calls: unknown[][] } }) =>
            fn.mock.calls.filter(([symbol]) => symbol === 'NVDA').length;
        expect(asked(mocked.getNews)).toBe(1);
        expect(asked(mocked.getMoves)).toBe(1);
    });
});
