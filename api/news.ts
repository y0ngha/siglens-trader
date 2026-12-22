import { isAuthenticated } from './_lib/auth.js';
import { FmpNewsClient } from '../lib/data/fmp-news.js';

const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
/** 매매 화면에 보이는 머리기사 수. */
const MAX_ITEMS = 8;
const client = new FmpNewsClient();

/**
 * 종목의 최근 7일 뉴스 머리기사(원문 언어 그대로, AI 요약 없음). 매매 화면이 종목을 고르면 부른다.
 * 뉴스는 부가 정보다: 못 읽으면 502로 알리고, 화면은 주문을 막지 않는다.
 */
async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });

    const symbol = (new URL(req.url, 'http://localhost').searchParams.get('symbol') ?? '')
        .trim()
        .toUpperCase();
    if (!SYMBOL.test(symbol)) return Response.json({ error: 'Invalid symbol' }, { status: 400 });

    try {
        const items = await client.fetchNews(symbol, '7d');
        return Response.json({
            symbol,
            items: items
                // 화면이 링크로 건다: http(s)가 아닌 주소는 버린다.
                .filter((n) => /^https?:\/\//i.test(n.url))
                .slice(0, MAX_ITEMS)
                .map((n) => ({
                    id: n.id,
                    title: n.titleEn,
                    source: n.source,
                    url: n.url,
                    publishedAt: n.publishedAt,
                })),
        });
    } catch (err) {
        return Response.json(
            { error: `뉴스 조회 실패: ${err instanceof Error ? err.message : String(err)}` },
            { status: 502 },
        );
    }
}

export const GET = handler;
