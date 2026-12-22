import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ auth: vi.fn(), fetchNews: vi.fn() }));
vi.mock('../_lib/auth', () => ({ isAuthenticated: () => m.auth() }));
vi.mock('../../lib/data/fmp-news', () => ({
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

    it('edge: 뉴스가 없으면 빈 목록', async () => {
        m.fetchNews.mockResolvedValue([]);
        expect(await (await get()).json()).toEqual({ symbol: 'NVDA', items: [] });
    });

    it.each([
        [new Error('FMP 429'), 'FMP 429'],
        ['boom', 'boom'],
    ])('worst: 조회가 던지면 502로 사유를 준다 (%s)', async (thrown, text) => {
        m.fetchNews.mockRejectedValue(thrown);
        const res = await get();
        expect(res.status).toBe(502);
        expect((await res.json()).error).toContain(text);
    });
});
