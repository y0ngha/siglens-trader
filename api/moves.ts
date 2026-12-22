import { alignNewsWithPriceMoves, US_EQUITY_SESSION, type NewsItem } from '@y0ngha/siglens-core';
import { isAuthenticated } from './_lib/auth.js';
import { koreanTitles, toHeadlines } from './_lib/headlines.js';
import { tellingFirst } from '../lib/analysis/telling-news.js';
import { getMarketDataProvider } from '../lib/data/fmp-market-data-provider.js';
import { FmpNewsClient, MARKET_SYMBOL } from '../lib/data/fmp-news.js';
import { isFinitePositive } from '../lib/validation.js';

/**
 * "무엇 때문에 움직였나" — 오늘과, 최근 두 주에 크게 움직인 날마다 종목의 등락 · 시장의 등락 · 그날의 뉴스를 한 줄에 놓는다.
 *
 * AI를 부르지 않는다. 어느 날이 큰 움직임인지, 어느 기사가 어느 장의 것인지(전날 마감 뒤의 기사는 다음 장의 것이다)는
 * siglens-core `alignNewsWithPriceMoves`가 정한다. 뉴스가 원인이라고 말하지 않는다 — 그날 나온 뉴스를 보여줄 뿐이다.
 */
const SYMBOL = /^[A-Z][A-Z0-9.-]{0,9}$/;
const BENCHMARK = 'SPY';
const DAY_MS = 86_400_000;
const WINDOW_DAYS = 14;
/** 창의 첫날 등락을 재려면 그 앞의 종가가 있어야 한다(긴 연휴까지). */
const BASE_DAYS = 10;
const MAX_HEADLINES = 3;
const MAX_MARKET_HEADLINES = 2;
/** 한 번에 FMP를 여러 번 부른다. 종목을 오가도 다시 부르지 않게 이만큼 돌려쓴다. */
const CACHE_MS = 5 * 60_000;

const client = new FmpNewsClient();
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

interface Close {
    date: string;
    close: number;
}

async function dailyCloses(symbol: string, from: string): Promise<Close[]> {
    const bars = await getMarketDataProvider().getBars({ symbol, timeframe: '1Day', from });
    // 거래가 멈춘 종목은 오늘 봉의 가격이 0이나 null로 온다. 그대로 쓰면 −100%가 된다.
    return bars
        .filter((b) => isFinitePositive(b.close))
        .map((b) => ({ date: dateOf(b.time * 1000), close: b.close }));
}

/** 그날의 등락(%)과 앞 거래일. 앞 종가가 없으면 null. */
function moveOn(closes: Close[], date: string): { pct: number; previous: string } | null {
    const i = closes.findIndex((c) => c.date === date);
    const before = closes[i - 1];
    return i > 0 && before
        ? {
              pct: Math.round((closes[i].close / before.close - 1) * 10_000) / 100,
              previous: before.date,
          }
        : null;
}

/** 어느 날이 큰 움직임이고 어느 기사가 어느 장의 것인지. `windowStart`보다 앞선 기사는 어느 장에도 들지 않는다. */
const align = (closes: Close[], items: NewsItem[], windowStart: string) =>
    alignNewsWithPriceMoves({
        closes,
        publishedAt: items.map((n) => n.publishedAt),
        session: US_EQUITY_SESSION,
        windowStart,
    });

const failed = (what: string) => (err: unknown) => {
    console.warn(`[moves] ${what} 조회 실패`, String(err));
    return null;
};

/** `complete`가 false면 일부를 못 읽은 답이다. */
async function read(symbol: string) {
    const now = Date.now();
    const from = dateOf(now - (WINDOW_DAYS + BASE_DAYS) * DAY_MS);
    const windowStart = dateOf(now - WINDOW_DAYS * DAY_MS);
    const isMarket = symbol === MARKET_SYMBOL;
    const [closes, benchmark] = await Promise.all([
        dailyCloses(isMarket ? BENCHMARK : symbol, from),
        // 시장과 견주는 것은 덤이다. 못 읽어도 종목의 등락과 뉴스는 보여준다.
        isMarket ? [] : dailyCloses(BENCHMARK, from).catch(failed('시장 일봉')),
    ]);
    const moves = align(closes, [], windowStart);
    const latest = closes.at(-1)?.date;
    if (!moves || !latest) return { days: [], complete: benchmark !== null };
    const usualMarketMove =
        align(benchmark ?? [], [], windowStart)?.medianAbsDailyChangePct ?? null;

    /** 그 장에 속하는 기사. 조회 실패는 null(뉴스가 없는 것과 다르다). */
    const newsOf = async (about: string, date: string, previous: string) => {
        const items = await client
            .fetchNewsBetween(about, previous, date)
            .catch(failed(`뉴스 ${about} ${date}`));
        if (!items) return null;
        // 창의 첫날이면 전날 저녁 기사가 창 밖이다. 그것까지 들어오게 더 앞에서부터 맞춘다.
        const sessions = align(closes, items, from)?.itemSessions;
        return tellingFirst(
            about,
            items.filter((_, i) => sessions?.[i] === date),
        );
    };

    const dates = [...new Set([latest, ...moves.moveDays.map((d) => d.date)])].sort().reverse();
    const rows = await Promise.all(
        dates.map(async (date) => {
            const own = moveOn(closes, date);
            if (!own) return null;
            const market = moveOn(benchmark ?? [], date)?.pct ?? null;
            // 시장이 평소보다 크게, 같은 방향으로 움직인 날. 그때만 시장 뉴스를 같이 놓는다.
            const withMarket =
                market != null &&
                usualMarketMove != null &&
                Math.abs(market) > usualMarketMove &&
                Math.sign(market) === Math.sign(own.pct);
            const [items, marketItems] = await Promise.all([
                newsOf(symbol, date, own.previous),
                withMarket ? newsOf(MARKET_SYMBOL, date, own.previous) : [],
            ]);
            return {
                date,
                changePct: own.pct,
                marketPct: market,
                withMarket,
                items: items && toHeadlines(items, MAX_HEADLINES),
                marketItems: marketItems && toHeadlines(marketItems, MAX_MARKET_HEADLINES),
            };
        }),
    );
    const days = rows.filter((d) => d !== null);
    return {
        days,
        complete: benchmark !== null && days.every((d) => d.items && d.marketItems),
    };
}

const cache = new Map<string, { at: number; result: ReturnType<typeof read> }>();

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });
    const symbol = (new URL(req.url).searchParams.get('symbol') ?? '').trim().toUpperCase();
    if (!SYMBOL.test(symbol)) return Response.json({ error: 'Invalid symbol' }, { status: 400 });

    let hit = cache.get(symbol);
    if (!hit || Date.now() - hit.at >= CACHE_MS) {
        hit = { at: Date.now(), result: read(symbol) };
        cache.set(symbol, hit);
        // 실패와 일부 실패는 돌려쓰지 않는다.
        void hit.result.catch(() => cache.delete(symbol));
    }
    try {
        const { days, complete } = await hit.result;
        if (!complete) cache.delete(symbol);
        // 한국어 제목은 돌려쓰는 값에 넣지 않는다. 뉴스 요약을 받으면 바로 바뀌어야 한다.
        const inKorean = await koreanTitles(
            days.flatMap((d) => [...(d.items ?? []), ...(d.marketItems ?? [])]),
        );
        return Response.json({
            symbol,
            // false면 일부를 못 읽은 답이다. 화면이 묵히지 않고 다시 읽는다.
            complete,
            days: days.map((d) => ({
                ...d,
                items: d.items && d.items.map(inKorean),
                marketItems: d.marketItems && d.marketItems.map(inKorean),
            })),
        });
    } catch (err) {
        return Response.json(
            { error: `일봉 조회 실패: ${err instanceof Error ? err.message : String(err)}` },
            { status: 502 },
        );
    }
}

export const GET = handler;
