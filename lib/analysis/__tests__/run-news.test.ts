import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RunAnalysisOptions } from '../types';

const mockFetchNews = vi.fn();
const mockGetEarningsReports = vi.fn();

vi.mock('@y0ngha/siglens-core', () => ({
    runNewsAnalysis: vi.fn(),
    runMarketNewsDigest: vi.fn(),
}));

vi.mock('@lib/data/fmp-news', () => ({
    MARKET_SYMBOL: 'MARKET',
    FmpNewsClient: vi.fn().mockImplementation(function () {
        return { fetchNews: mockFetchNews };
    }),
}));

vi.mock('@lib/data/fmp-fundamental', () => ({
    FmpFundamentalClient: vi.fn().mockImplementation(function () {
        return { getEarningsReports: mockGetEarningsReports };
    }),
}));

vi.mock('../enrich-news-cards', () => ({
    enrichNewsCards: vi.fn(),
}));

// 'runNewsAnalysis' from core — aliased to avoid collision with the local function under test.
const { runNewsAnalysis: coreRun, runMarketNewsDigest } = await import('@y0ngha/siglens-core');
const { enrichNewsCards } = await import('../enrich-news-cards');
const { runNewsAnalysis } = await import('../run-news');

const mockedCore = vi.mocked(coreRun);
const mockedEnrich = vi.mocked(enrichNewsCards);
const mockedDigest = vi.mocked(runMarketNewsDigest);

const enrichedFixture = [
    {
        id: 'n1',
        symbol: 'TSLA',
        source: 'site',
        url: 'https://x/n1',
        publishedAt: '2026-06-15T00:00:00Z',
        titleEn: 't',
        bodyEn: 'b',
        card: {
            titleKo: 't',
            bodyKo: null,
            summaryKo: 's',
            sentiment: 'neutral',
            category: 'other',
            priceImpact: 'low',
        },
    } as any,
];

const fakeCardStore = {
    getCards: vi.fn(async () => new Map()),
    upsertCards: vi.fn(async () => undefined),
};

const baseOptions: RunAnalysisOptions = {
    symbol: 'TSLA',
    companyName: 'Tesla Inc.',
    modelId: 'claude-sonnet-4-20250514' as any,
    cardStore: fakeCardStore,
};

describe('runNewsAnalysis', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('returns skipped when no news available', async () => {
        mockFetchNews.mockResolvedValue([]);

        const result = await runNewsAnalysis(baseOptions);

        expect(result).toEqual({ status: 'skipped' });
        expect(mockedCore).not.toHaveBeenCalled();
    });

    it('returns cached result from runNewsAnalysis (core)', async () => {
        mockFetchNews.mockResolvedValue([{ title: 'Tesla earnings beat' }]);
        mockedEnrich.mockResolvedValue(enrichedFixture);
        mockGetEarningsReports.mockResolvedValue([]);
        mockedCore.mockResolvedValue({
            status: 'cached',
            result: { sentiment: 'positive' },
        } as any);

        const result = await runNewsAnalysis(baseOptions);

        expect(result).toEqual({ status: 'cached', result: { sentiment: 'positive' } });
    });

    it('completes full flow: fetch news + earnings -> run -> done', async () => {
        mockFetchNews.mockResolvedValue([{ title: 'Breaking news' }]);
        mockedEnrich.mockResolvedValue(enrichedFixture);
        mockGetEarningsReports.mockResolvedValue([
            {
                symbol: 'TSLA',
                earningsDate: '2025-01-20',
                epsActual: 1.5,
                epsEstimated: 1.3,
                revenueActual: 25_000_000_000,
                revenueEstimated: 24_000_000_000,
                lastUpdated: '2025-01-15',
            },
        ]);
        mockedCore.mockResolvedValue({
            status: 'done',
            result: { overallSentiment: 'bullish' },
        } as any);

        const result = await runNewsAnalysis(baseOptions);

        expect(result).toEqual({ status: 'done', result: { overallSentiment: 'bullish' } });
        expect(mockedCore).toHaveBeenCalledWith(
            expect.objectContaining({
                symbol: 'TSLA',
                upcomingCalendar: [
                    expect.objectContaining({
                        symbol: 'TSLA',
                        earningsDate: '2025-01-20',
                        lastUpdated: '2025-01-15',
                    }),
                ],
            }),
        );
    });

    it('returns skipped when core returns miss_no_trigger', async () => {
        mockFetchNews.mockResolvedValue([{ title: 'Some news' }]);
        mockedEnrich.mockResolvedValue(enrichedFixture);
        mockGetEarningsReports.mockResolvedValue([]);
        mockedCore.mockResolvedValue({ status: 'miss_no_trigger' } as any);

        const result = await runNewsAnalysis(baseOptions);

        expect(result).toEqual({ status: 'skipped' });
    });

    it('returns error when core throws (LLM failure)', async () => {
        mockFetchNews.mockResolvedValue([{ title: 'Some news' }]);
        mockedEnrich.mockResolvedValue(enrichedFixture);
        mockGetEarningsReports.mockResolvedValue([]);
        mockedCore.mockRejectedValue(new Error('API timeout'));

        const result = await runNewsAnalysis(baseOptions);

        expect(result).toEqual({ status: 'error', error: 'Error: API timeout' });
    });

    it('returns error when core returns error status (usage limit)', async () => {
        mockFetchNews.mockResolvedValue([{ title: 'News item' }]);
        mockedEnrich.mockResolvedValue(enrichedFixture);
        mockGetEarningsReports.mockResolvedValue([]);
        mockedCore.mockResolvedValue({
            status: 'error',
            code: 'usage_limit_exceeded',
            error: {
                message: 'Daily limit exceeded',
                code: 'analysis_limit_exceeded',
                feature: 'analysisPerDay',
                tier: 'pro',
            },
        } as any);

        const result = await runNewsAnalysis(baseOptions);

        expect(result.status).toBe('error');
        // toErrStr은 AnalysisLimitError의 .message를 추출한다(B3).
        expect(result.error).toContain('Daily limit exceeded');
    });

    it('returns error when cardStore not provided', async () => {
        const optsNoStore: RunAnalysisOptions = { ...baseOptions };
        delete optsNoStore.cardStore;
        const result = await runNewsAnalysis(optsNoStore);
        expect(result.status).toBe('error');
        expect(result.error).toMatch(/cardStore not provided/);
        expect(mockFetchNews).not.toHaveBeenCalled();
    });

    it('뉴스는 있는데 카드를 하나도 못 읽었으면 오류다. "뉴스 없음"과 구분한다', async () => {
        mockFetchNews.mockResolvedValue([
            {
                id: 'n1',
                symbol: 'TSLA',
                source: 's',
                url: 'u',
                publishedAt: 'p',
                titleEn: 't',
                bodyEn: 'b',
            },
        ]);
        mockedEnrich.mockResolvedValue([]);
        const result = await runNewsAnalysis(baseOptions);
        expect(result).toEqual({
            status: 'error',
            error: '뉴스를 읽지 못했습니다. 잠시 뒤에 다시 시도하세요.',
        });
        expect(mockedCore).not.toHaveBeenCalled();
    });

    it('forwards deadlineMs to enrichNewsCards', async () => {
        const deadlineMs = Date.now() + 600_000;
        mockFetchNews.mockResolvedValue([{ title: 'news' }]);
        mockedEnrich.mockResolvedValue(enrichedFixture);
        mockGetEarningsReports.mockResolvedValue([]);
        mockedCore.mockResolvedValue({ status: 'done', result: { ok: true } } as any);

        await runNewsAnalysis({ ...baseOptions, deadlineMs });

        expect(mockedEnrich).toHaveBeenCalledWith(fakeCardStore, 'TSLA', expect.anything(), {
            deadlineMs,
        });
    });

    it('skips the aggregate submission when the deadline has passed', async () => {
        mockFetchNews.mockResolvedValue([{ title: 'news' }]);
        // enrich returns cards but no time remains for the aggregate LLM call
        mockedEnrich.mockResolvedValue(enrichedFixture);
        mockGetEarningsReports.mockResolvedValue([]);

        const result = await runNewsAnalysis({ ...baseOptions, deadlineMs: Date.now() - 1 });

        expect(result).toEqual({ status: 'skipped' });
        expect(mockGetEarningsReports).not.toHaveBeenCalled();
        expect(mockedCore).not.toHaveBeenCalled();
    });

    it.each([
        ['TSLA', undefined],
        ['TSLA', true],
        ['MARKET', undefined],
        ['MARKET', true],
    ])('%s: 새로 돌리라는 말(force: %s)을 core에 그대로 넘긴다', async (symbol, force) => {
        mockFetchNews.mockResolvedValue([{ id: 'n1', titleEn: 't' }]);
        mockedEnrich.mockResolvedValue(enrichedFixture);
        mockGetEarningsReports.mockResolvedValue([]);
        mockedCore.mockResolvedValue({ status: 'done', result: {} } as never);
        mockedDigest.mockResolvedValue({ status: 'done', result: {} } as never);
        await runNewsAnalysis({ ...baseOptions, symbol, force });
        const called = symbol === 'MARKET' ? mockedDigest : mockedCore;
        expect(called.mock.calls[0][0].force).toBe(force);
    });

    describe('시장 전체 (MARKET)', () => {
        const market = { ...baseOptions, symbol: 'MARKET' };
        beforeEach(() => {
            mockFetchNews.mockResolvedValue([{ id: 'n1' }]);
            mockedEnrich.mockResolvedValue(enrichedFixture);
        });

        it('하루치 시장 뉴스에서 시장 전체를 말하는 기사부터 넓게 읽고 core의 시장 요약을 돌린다. 실적 일정은 묻지 않는다', async () => {
            const digest = { currentDriverKo: '칩 수출 규제', keyEventsKo: [] };
            mockFetchNews.mockResolvedValue([
                { id: 'n1', titleEn: 'Acme opens a store' },
                { id: 'n2', titleEn: 'Stocks fall as yields climb' },
            ]);
            mockedDigest.mockResolvedValue({ status: 'done', result: digest } as never);
            expect(await runNewsAnalysis(market)).toEqual({ status: 'done', result: digest });
            expect(mockFetchNews).toHaveBeenCalledWith('MARKET', '24h');
            const [, symbol, news, options] = mockedEnrich.mock.calls[0];
            expect(symbol).toBe('MARKET');
            expect(news.map((n) => n.id)).toEqual(['n2', 'n1']);
            expect(options).toMatchObject({ limit: 20 });
            expect(mockedDigest).toHaveBeenCalledWith(
                expect.objectContaining({
                    category: 'general',
                    news: enrichedFixture,
                    modelId: baseOptions.modelId,
                    tier: 'pro',
                    reasoning: false,
                }),
            );
            expect(mockedCore).not.toHaveBeenCalled();
            expect(mockGetEarningsReports).not.toHaveBeenCalled();
        });

        it.each(['no_news', 'miss_no_trigger'])('core가 %s면 건너뛴다', async (status) => {
            mockedDigest.mockResolvedValue({ status } as never);
            expect(await runNewsAnalysis(market)).toEqual({ status: 'skipped' });
        });

        it('worst: core가 던지면 오류로 돌려준다', async () => {
            mockedDigest.mockRejectedValue(new Error('AI_SERVER_UNSTABLE'));
            expect(await runNewsAnalysis(market)).toEqual({
                status: 'error',
                error: 'Error: AI_SERVER_UNSTABLE',
            });
        });
    });
});
