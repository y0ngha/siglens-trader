import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    auth: vi.fn(),
    fetchNews: vi.fn(),
    analyses: vi.fn(),
    cards: vi.fn(),
}));
vi.mock('../_lib/auth', () => ({ isAuthenticated: () => m.auth() }));
vi.mock('../_lib/db', () => ({ getDb: () => ({ fake: 'db' }) }));
vi.mock('../../lib/db/queries', () => ({
    getRecentAnalysisResults: (...a: unknown[]) => m.analyses(...a),
    getNewsCards: (_db: unknown, ids: string[]) => m.cards(ids),
}));
vi.mock('../../lib/data/fmp-news', () => ({
    MARKET_SYMBOL: 'MARKET',
    FmpNewsClient: class {
        fetchNews(...a: unknown[]) {
            return m.fetchNews(...a);
        }
    },
}));

import { GET } from '../news';

const get = (query = '?symbol=nvda', method = 'GET') =>
    GET(new Request(`http://localhost/api/news${query}`, { method }));
const item = (i: number, url = `https://example.com/${i}`) => ({
    id: `id-${i}`,
    symbol: 'NVDA',
    source: 'Wire',
    url,
    publishedAt: `2026-12-2${i % 10}T12:00:00Z`,
    titleEn: `title ${i}`,
    bodyEn: 'long body',
});

beforeEach(() => {
    vi.resetAllMocks();
    m.auth.mockResolvedValue(true);
    m.fetchNews.mockResolvedValue([item(1), item(2)]);
    m.analyses.mockResolvedValue([]);
    m.cards.mockResolvedValue(new Map());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('GET /api/news', () => {
    it('403 / 405 / 400', async () => {
        m.auth.mockResolvedValue(false);
        expect((await get()).status).toBe(403);
        m.auth.mockResolvedValue(true);
        expect((await get('?symbol=NVDA', 'POST')).status).toBe(405);
        expect((await get('')).status).toBe(400);
        expect((await get('?symbol=<script>')).status).toBe(400);
        expect(m.fetchNews).not.toHaveBeenCalled();
    });

    it('최근 7일 머리기사를 제목, 출처, 주소, 시각만 추려 준다(본문은 보내지 않는다)', async () => {
        const res = await get();
        expect(res.status).toBe(200);
        expect(m.fetchNews).toHaveBeenCalledWith('NVDA', '7d');
        expect(await res.json()).toEqual({
            symbol: 'NVDA',
            analyses: [],
            items: [
                {
                    id: 'id-1',
                    title: 'title 1',
                    source: 'Wire',
                    url: 'https://example.com/1',
                    publishedAt: '2026-12-21T12:00:00Z',
                },
                {
                    id: 'id-2',
                    title: 'title 2',
                    source: 'Wire',
                    url: 'https://example.com/2',
                    publishedAt: '2026-12-22T12:00:00Z',
                },
            ],
        });
    });

    it('8건까지만, http(s)가 아닌 주소는 버린다(화면이 링크로 건다)', async () => {
        m.fetchNews.mockResolvedValue([
            item(0, 'javascript:alert(1)'),
            item(1, 'ftp://example.com/x'),
            ...Array.from({ length: 12 }, (_, i) => item(i + 2)),
        ]);
        const { items } = await (await get()).json();
        expect(items).toHaveLength(8);
        expect(items[0].id).toBe('id-2');
    });

    it('AI가 읽은 기사는 한국어 제목으로 준다. 없거나 빈 제목이면 원문 그대로다', async () => {
        m.fetchNews.mockResolvedValue([item(1), item(2), item(3)]);
        m.cards.mockResolvedValue(
            new Map([
                ['id-1', { titleKo: '엔비디아 — 신용등급 AA–로 강등' }],
                ['id-2', { titleKo: '' }],
            ]),
        );
        const { items } = await (await get()).json();
        expect(m.cards).toHaveBeenCalledWith(['id-1', 'id-2', 'id-3']);
        expect(items.map((n: { title: string }) => n.title)).toEqual([
            '엔비디아, 신용등급 AA-로 강등',
            'title 2',
            'title 3',
        ]);
    });

    it.each([
        [
            "getting 'hit by a bus' — and Nvidia now has a plan",
            "getting 'hit by a bus', and Nvidia now has a plan",
        ],
        ['Nasdaq falls 2% – 5 stocks to watch', 'Nasdaq falls 2%, 5 stocks to watch'],
        ['Boeing 737–800 orders for 2026–27', 'Boeing 737-800 orders for 2026-27'],
        [
            'S&P cuts Nvidia from AA to AA– over controls',
            'S&P cuts Nvidia from AA to AA- over controls',
        ],
        ['Acme posts EPS of –$0.12', 'Acme posts EPS of -$0.12'],
        ['Chips—again', 'Chips, again'],
        ['A pre-market rally', 'A pre-market rally'],
    ])('영문 제목의 줄표를 걷어낸다. 숫자의 뜻은 바꾸지 않는다: %s', async (titleEn, shown) => {
        m.fetchNews.mockResolvedValue([{ ...item(1), titleEn }]);
        const { items } = await (await get()).json();
        expect(items[0].title).toBe(shown);
    });

    it('worst: 한국어 제목을 못 읽어도 원문 제목으로 준다', async () => {
        m.cards.mockRejectedValue(new Error('db down'));
        const { items } = await (await get()).json();
        expect(items[0].title).toBe('title 1');
    });

    it('시장 뉴스는 시장 전체를 말하는 기사가 먼저다. 종목 뉴스는 최신순 그대로다', async () => {
        const mixed = [
            { ...item(1), titleEn: 'Acme opens a store' },
            { ...item(2), titleEn: 'Stocks fall as yields climb' },
        ];
        m.fetchNews.mockResolvedValue(mixed);
        const ids = async (query: string) =>
            (await (await get(query)).json()).items.map((n: { id: string }) => n.id);
        expect(await ids('?symbol=MARKET')).toEqual(['id-2', 'id-1']);
        expect(await ids('?symbol=NVDA')).toEqual(['id-1', 'id-2']);
    });

    it('edge: 뉴스가 없으면 빈 목록', async () => {
        m.fetchNews.mockResolvedValue([]);
        expect(await (await get()).json()).toEqual({ symbol: 'NVDA', items: [], analyses: [] });
    });

    it.each([
        ['nvda', 'NVDA', 7],
        ['market', 'MARKET', 1],
    ])(
        '%s: 저장된 AI 요약을 같이 준다. %s은(는) %i일이 지난 것을 쓰지 않는다',
        async (query, symbol, days) => {
            m.analyses.mockResolvedValue([
                {
                    analysisType: 'news',
                    result: { overallSentiment: 'bearish', currentDriverKo: '칩 규제 — 하락' },
                    analyzedAt: new Date('2026-12-22T15:00:00Z'),
                },
            ]);
            const body = await (await get(`?symbol=${query}`)).json();
            expect(body.analyses).toHaveLength(1);
            expect(body.analyses[0]).toMatchObject({
                type: 'news',
                signal: 'bearish',
                summary: '칩 규제, 하락',
            });
            const asked = m.analyses.mock.calls[0][1];
            expect(asked).toMatchObject({ symbol, type: 'news', timeframe: '1Day', limit: 1 });
            const age = (Date.now() - asked.since.getTime()) / 86_400_000;
            expect(age).toBeCloseTo(days, 2);
            expect(m.fetchNews).toHaveBeenCalledWith(symbol, '7d');
        },
    );

    it('worst: 머리기사를 못 읽으면 null이다("없음"과 다르다). 요약은 그대로 준다. 거꾸로도 그렇다', async () => {
        m.fetchNews.mockRejectedValue(new Error('FMP 429'));
        m.analyses.mockResolvedValue([{ analysisType: 'news', result: {}, analyzedAt: null }]);
        const res = await get();
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ items: null, analyses: [{ type: 'news' }] });
        m.fetchNews.mockResolvedValue([item(1)]);
        m.analyses.mockRejectedValue(new Error('db down'));
        const body = await (await get()).json();
        expect(body.items).toHaveLength(1);
        expect(body.analyses).toBeNull();
    });
});
