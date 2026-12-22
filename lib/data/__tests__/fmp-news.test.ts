import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { RawFmpNews, RawFmpEarningsReport } from '../fmp-types';

const mockFmpGet = vi.fn();
vi.mock('../fmp-http', () => ({
    fmpGet: (...args: unknown[]) => mockFmpGet(...args),
}));

describe('FmpNewsClient', () => {
    beforeEach(() => {
        mockFmpGet.mockReset();
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2025-06-01T12:00:00Z'));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    describe('fetchNews', () => {
        it('returns mapped NewsItem array', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            const client = new FmpNewsClient();
            const raw: RawFmpNews[] = [
                {
                    symbol: 'AAPL',
                    publishedDate: '2025-06-01 10:00:00',
                    title: 'Apple rises',
                    site: 'Reuters',
                    text: 'Article body',
                    url: 'https://example.com/article1',
                },
            ];
            mockFmpGet.mockResolvedValueOnce(raw);

            const result = await client.fetchNews('AAPL', '24h');

            expect(result).toHaveLength(1);
            expect(result[0]).toMatchObject({
                symbol: 'AAPL',
                source: 'Reuters',
                url: 'https://example.com/article1',
                titleEn: 'Apple rises',
                bodyEn: 'Article body',
            });
            expect(result[0].id).toBeDefined();
            expect(result[0].publishedAt).toBeDefined();
        });

        it('filters articles older than the time range cutoff', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            const client = new FmpNewsClient();
            const raw: RawFmpNews[] = [
                {
                    symbol: 'AAPL',
                    publishedDate: '2025-06-01 10:00:00',
                    title: 'Recent',
                    site: 'Bloomberg',
                    text: null,
                    url: 'https://example.com/recent',
                },
                {
                    symbol: 'AAPL',
                    publishedDate: '2025-05-01 10:00:00',
                    title: 'Old',
                    site: 'Bloomberg',
                    text: null,
                    url: 'https://example.com/old',
                },
            ];
            mockFmpGet.mockResolvedValueOnce(raw);

            const result = await client.fetchNews('AAPL', '24h');

            expect(result).toHaveLength(1);
            expect(result[0].titleEn).toBe('Recent');
        });

        it('returns empty array when FMP returns no articles', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            const client = new FmpNewsClient();
            mockFmpGet.mockResolvedValueOnce([]);

            const result = await client.fetchNews('AAPL', '7d');

            expect(result).toEqual([]);
        });

        it('passes correct limit per range', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            const client = new FmpNewsClient();
            mockFmpGet.mockResolvedValueOnce([]);

            await client.fetchNews('TSLA', '30d');

            expect(mockFmpGet).toHaveBeenCalledWith('news/stock', {
                symbols: 'TSLA',
                limit: '300',
            });
        });

        it('시장 뉴스는 다른 주소로, 하루치가 들어오게 넉넉히 읽는다. 종목이 없는 기사에 시장을 적고, 매체 이름이 있으면 그것을 쓴다', async () => {
            const { FmpNewsClient, MARKET_SYMBOL } = await import('../fmp-news');
            mockFmpGet.mockResolvedValueOnce([
                {
                    symbol: null,
                    publishedDate: '2025-06-01 07:00:00',
                    title: 'Stocks rally after CPI',
                    publisher: 'Reuters',
                    site: 'reuters.com',
                    text: null,
                    url: 'https://example.com/m',
                },
            ]);
            const [item] = await new FmpNewsClient().fetchNews(MARKET_SYMBOL, '24h');
            expect(mockFmpGet).toHaveBeenCalledWith('news/general-latest', { limit: '250' });
            expect(item).toMatchObject({ symbol: 'MARKET', source: 'Reuters' });
        });

        it('같은 기사라도 시장의 것과 종목의 것은 id가 다르다(AI 카드를 서로 돌려쓰지 않게)', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            const article = {
                symbol: null,
                publishedDate: '2025-06-01 07:00:00',
                title: 'Stocks rise, but Nvidia sinks',
                site: 'x',
                text: null,
                url: 'https://example.com/shared',
            };
            mockFmpGet.mockResolvedValue([article]);
            const id = async (symbol: string) =>
                (await new FmpNewsClient().fetchNews(symbol, '7d'))[0].id;
            expect(await id('MARKET')).not.toBe(await id('NVDA'));
            // 종목끼리는 지금처럼 같은 기사를 한 번만 읽는다.
            expect(await id('AMD')).toBe(await id('NVDA'));
        });

        it('로펌 광고와 날짜를 읽을 수 없는 기사는 버린다', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            vi.spyOn(console, 'warn').mockImplementation(() => {});
            const raw = (title: string, publishedDate = '2025-06-01 07:00:00') => ({
                symbol: 'NVDA',
                publishedDate,
                title,
                site: 'x',
                text: null,
                url: `https://example.com/${title}`,
            });
            mockFmpGet.mockResolvedValueOnce([
                raw('Pomerantz Law Firm Reminds Investors of Class Action'),
                raw('Nvidia rises', 'not a date'),
                raw('Nvidia drops 4%'),
            ]);
            const items = await new FmpNewsClient().fetchNews('NVDA', '7d');
            expect(items.map((n) => n.titleEn)).toEqual(['Nvidia drops 4%']);
        });
    });

    describe('fetchNewsBetween', () => {
        it('그 날짜들의 뉴스를 한 번에 받을 수 있는 만큼 읽는다. 오래된 날이어도 거르지 않는다', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            mockFmpGet.mockResolvedValueOnce([
                {
                    symbol: 'ARM',
                    publishedDate: '2025-04-02 09:00:00',
                    title: 'Arm soars',
                    site: 'x',
                    text: null,
                    url: 'https://example.com/a',
                },
            ]);
            const items = await new FmpNewsClient().fetchNewsBetween(
                'ARM',
                '2025-04-01',
                '2025-04-02',
            );
            expect(mockFmpGet).toHaveBeenCalledTimes(1);
            expect(mockFmpGet).toHaveBeenCalledWith('news/stock', {
                symbols: 'ARM',
                from: '2025-04-01',
                to: '2025-04-02',
                limit: '250',
                page: '0',
            });
            expect(items).toHaveLength(1);
        });

        const rows = (count: number, page: number) =>
            Array.from({ length: count }, (_, i) => ({
                symbol: null,
                publishedDate: '2025-04-02 09:00:00',
                title: `p${page} n${i}`,
                site: 'x',
                text: null,
                url: `https://example.com/${page}/${i}`,
            }));

        it('한 번에 다 오지 않으면 이어서 받는다. 한 건 모자란 쪽도 마지막으로 보지 않는다', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            mockFmpGet
                .mockResolvedValueOnce(rows(250, 0))
                .mockResolvedValueOnce(rows(249, 1))
                .mockResolvedValueOnce(rows(20, 2));
            const items = await new FmpNewsClient().fetchNewsBetween(
                'MARKET',
                '2025-04-01',
                '2025-04-02',
            );
            expect(items).toHaveLength(519);
            expect(mockFmpGet.mock.calls.map(([, params]) => params.page)).toEqual(['0', '1', '2']);
        });

        it('worst: 끝이 나지 않아도 네 번까지만 부른다', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            mockFmpGet.mockImplementation(async (_path, params) => rows(250, Number(params.page)));
            await new FmpNewsClient().fetchNewsBetween('MARKET', '2025-04-01', '2025-04-02');
            expect(mockFmpGet).toHaveBeenCalledTimes(4);
        });
    });

    describe('fetchEarningsReport', () => {
        it('returns earnings report when available', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            const client = new FmpNewsClient();
            const raw: RawFmpEarningsReport[] = [
                {
                    symbol: 'AAPL',
                    date: '2025-07-25',
                },
            ];
            mockFmpGet.mockResolvedValueOnce(raw);

            const result = await client.fetchEarningsReport('AAPL');

            expect(result).toEqual({
                symbol: 'AAPL',
                earningsDate: '2025-07-25',
            });
        });

        it('falls back to earningsDate field when date is missing', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            const client = new FmpNewsClient();
            const raw: RawFmpEarningsReport[] = [
                {
                    symbol: 'MSFT',
                    earningsDate: '2025-08-01',
                },
            ];
            mockFmpGet.mockResolvedValueOnce(raw);

            const result = await client.fetchEarningsReport('MSFT');

            expect(result).toEqual({
                symbol: 'MSFT',
                earningsDate: '2025-08-01',
            });
        });

        it('returns null when FMP returns empty array', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            const client = new FmpNewsClient();
            mockFmpGet.mockResolvedValueOnce([]);

            const result = await client.fetchEarningsReport('AAPL');

            expect(result).toBeNull();
        });

        it('returns null when both date fields are missing', async () => {
            const { FmpNewsClient } = await import('../fmp-news');
            const client = new FmpNewsClient();
            const raw: RawFmpEarningsReport[] = [{ symbol: 'NVDA' }];
            mockFmpGet.mockResolvedValueOnce(raw);

            const result = await client.fetchEarningsReport('NVDA');

            expect(result).toBeNull();
        });
    });
});

describe('normalizeFmpPublishedDate', () => {
    it('normalizes a zoneless date string as Eastern time', async () => {
        const { normalizeFmpPublishedDate } = await import('../fmp-news');
        // 2025-01-15 14:30:00 ET (EST = UTC-5) → 2025-01-15T19:30:00.000Z
        const result = normalizeFmpPublishedDate('2025-01-15 14:30:00');
        expect(result).toBe('2025-01-15T19:30:00.000Z');
    });

    it('returns ISO string as-is when already has timezone info', async () => {
        const { normalizeFmpPublishedDate } = await import('../fmp-news');
        const result = normalizeFmpPublishedDate('2025-06-01T10:00:00.000Z');
        expect(result).toBe('2025-06-01T10:00:00.000Z');
    });

    it('throws on completely invalid date string', async () => {
        const { normalizeFmpPublishedDate } = await import('../fmp-news');
        expect(() => normalizeFmpPublishedDate('not-a-date')).toThrow(
            'Invalid FMP publishedDate: not-a-date',
        );
    });
});

describe('hashUrlToId', () => {
    it('produces a stable 32-char base64url ID', async () => {
        const { hashUrlToId } = await import('../fmp-news');
        const id1 = hashUrlToId('https://example.com/article');
        const id2 = hashUrlToId('https://example.com/article');
        expect(id1).toBe(id2);
        expect(id1).toHaveLength(32);
    });

    it('produces different IDs for different URLs', async () => {
        const { hashUrlToId } = await import('../fmp-news');
        const id1 = hashUrlToId('https://example.com/a');
        const id2 = hashUrlToId('https://example.com/b');
        expect(id1).not.toBe(id2);
    });
});

describe('computeCutoff', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2025-06-01T12:00:00Z'));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('returns correct cutoff for 24h range', async () => {
        const { computeCutoff } = await import('../fmp-news');
        const cutoff = computeCutoff('24h');
        expect(cutoff.toISOString()).toBe('2025-05-31T12:00:00.000Z');
    });

    it('returns correct cutoff for 7d range', async () => {
        const { computeCutoff } = await import('../fmp-news');
        const cutoff = computeCutoff('7d');
        expect(cutoff.toISOString()).toBe('2025-05-25T12:00:00.000Z');
    });

    it('returns correct cutoff for 30d range', async () => {
        const { computeCutoff } = await import('../fmp-news');
        const cutoff = computeCutoff('30d');
        expect(cutoff.toISOString()).toBe('2025-05-02T12:00:00.000Z');
    });
});
