import { isAuthenticated } from './_lib/auth.js';
import { NEWS_ANALYSIS_MAX_AGE_MS, summarizeAnalysis } from './_lib/analysis-summary.js';
import { getDb } from './_lib/db.js';
import { koreanTitles, toHeadlines } from './_lib/headlines.js';
import { tellingFirst } from '../lib/analysis/telling-news.js';
import { FmpNewsClient, MARKET_SYMBOL } from '../lib/data/fmp-news.js';
import { getRecentAnalysisResults } from '../lib/db/queries.js';

const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
/** 매매 화면에 보이는 머리기사 수. */
const MAX_ITEMS = 8;
/** 시장 요약은 하루가 지나면 어제 이야기다. */
const MARKET_ANALYSIS_MAX_AGE_MS = 24 * 3_600_000;
const client = new FmpNewsClient();

/**
 * 최근 뉴스 머리기사와 저장된 AI 뉴스 요약. 종목 자리에 `MARKET`을 넣으면 시장 전체의 것이다.
 *
 * 뉴스는 부가 정보다: 둘 중 하나를 못 읽어도 나머지를 준다. 머리기사를 못 읽었으면 `items`가 null이다("뉴스 없음"인
 * 빈 배열과 다르다).
 */
async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });

    const symbol = (new URL(req.url, 'http://localhost').searchParams.get('symbol') ?? '')
        .trim()
        .toUpperCase();
    if (!SYMBOL.test(symbol)) return Response.json({ error: 'Invalid symbol' }, { status: 400 });

    const maxAge = symbol === MARKET_SYMBOL ? MARKET_ANALYSIS_MAX_AGE_MS : NEWS_ANALYSIS_MAX_AGE_MS;
    const warn = (what: string) => (err: unknown) => {
        console.warn(`[news] ${what} 조회 실패`, symbol, String(err));
        return null;
    };
    const [news, analyses] = await Promise.all([
        client.fetchNews(symbol, '7d').catch(warn('머리기사')),
        getRecentAnalysisResults(getDb(), {
            symbol,
            type: 'news',
            timeframe: '1Day',
            limit: 1,
            since: new Date(Date.now() - maxAge),
        }).catch(warn('AI 요약')),
    ]);
    const items =
        news &&
        toHeadlines(symbol === MARKET_SYMBOL ? tellingFirst(symbol, news) : news, MAX_ITEMS);
    const inKorean = await koreanTitles(items ?? []);
    return Response.json({
        symbol,
        items: items && items.map(inKorean),
        analysis: analyses?.[0] ? summarizeAnalysis(analyses[0]) : null,
    });
}

export const GET = handler;
