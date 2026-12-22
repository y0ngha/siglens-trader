import {
    alignNewsWithPriceMoves,
    isUsTradingDay,
    US_EQUITY_SESSION,
    type NewsItem,
} from '@y0ngha/siglens-core';
import { isAuthenticated } from './_lib/auth.js';
import { koreanTitles, toHeadlines } from './_lib/headlines.js';
import { OPEN_MINUTE } from './_lib/session.js';
import { etDateOf, etMinutesOfDay } from '../lib/analysis/daily-bars.js';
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
/** 일봉과 마지막 장의 기사를 돌려쓰는 시간. */
const CACHE_MS = 5 * 60_000;

const client = new FmpNewsClient();
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * 읽은 것을 조각마다 돌려쓴다. 이 화면은 봇의 시세 조회와 같은 FMP 통로를 쓰므로, 다시 읽을 때는 묵었거나 실패한 조각만
 * 읽는다. 실패는 남기지 않고, 읽는 중이면 같이 기다린다.
 */
const memo = new Map<string, { until: number; value: Promise<unknown> }>();
const MEMO_MAX = 500;
function cached<T>(key: string, load: () => Promise<T>, ttl: (value: T) => number): Promise<T> {
    const hit = memo.get(key);
    if (hit && Date.now() < hit.until) return hit.value as Promise<T>;
    if (memo.size >= MEMO_MAX) memo.clear();
    const value = load();
    const entry = { until: Infinity, value };
    memo.set(key, entry);
    value.then(
        (loaded) => {
            entry.until = Date.now() + ttl(loaded);
        },
        () => memo.delete(key),
    );
    return value;
}

interface Close {
    date: string;
    close: number;
}

const dailyCloses = (symbol: string, from: string): Promise<Close[]> =>
    cached(
        `bars ${symbol}`,
        async () => {
            const bars = await getMarketDataProvider().getBars({ symbol, timeframe: '1Day', from });
            // 거래가 멈춘 종목은 오늘 봉의 가격이 0이나 null로 온다. 그대로 쓰면 −100%가 된다.
            return bars
                .filter((b) => isFinitePositive(b.close))
                .map((b) => ({ date: dateOf(b.time * 1000), close: b.close }));
        },
        (closes) => (lacksToday(closes) ? 0 : CACHE_MS),
    );

/** 장이 열린 날인데 오늘 봉이 없다. 일봉 공급자는 오늘 시세를 못 읽으면 말없이 어제까지만 준다. */
function lacksToday(closes: Close[]): boolean {
    const now = new Date();
    return (
        isUsTradingDay(now) &&
        etMinutesOfDay(now) >= OPEN_MINUTE &&
        closes.at(-1)?.date !== etDateOf(now)
    );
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
        dailyCloses(BENCHMARK, from).catch(failed('시장 일봉')),
    ]);
    const barsComplete = !lacksToday(closes) && benchmark !== null && !lacksToday(benchmark);
    const moves = align(closes, [], windowStart);
    const latest = closes.at(-1)?.date;
    if (!moves || !latest) return { days: [], complete: barsComplete };
    const usualMarketMove =
        (benchmark && align(benchmark, [], windowStart)?.medianAbsDailyChangePct) ?? null;

    /** 그 장에 속하는 머리기사. 조회 실패는 null(뉴스가 없는 것과 다르다). */
    const headlinesOf = (about: string, sessions: Close[], date: string, previous: string) =>
        cached(
            `news ${about} ${date}`,
            async () => {
                const items = await client.fetchNewsBetween(about, previous, date);
                // 창의 첫날이면 전날 저녁 기사가 창 밖이다. 그것까지 들어오게 더 앞에서부터 맞춘다.
                const sessionOf = align(sessions, items, from)?.itemSessions;
                const ofDay = items.filter((_, i) => sessionOf?.[i] === date);
                return toHeadlines(tellingFirst(about, ofDay), MAX_HEADLINES);
            },
            // 지난 장의 기사는 더 늘지 않는다.
            () => (date === latest ? CACHE_MS : DAY_MS),
        ).catch(failed(`뉴스 ${about} ${date}`));

    const dates = [...new Set([latest, ...moves.moveDays.map((d) => d.date)])].sort().reverse();
    const days = [];
    // 하루씩 차례로 읽는다. 한꺼번에 읽으면 봇의 시세 조회가 뒤에서 기다린다.
    for (const date of dates) {
        const own = moveOn(closes, date);
        if (!own) continue;
        const market = isMarket || !benchmark ? null : moveOn(benchmark, date);
        // 시장이 평소보다 크게, 같은 방향으로 움직인 날. 그때만 시장 뉴스를 같이 놓는다.
        const together =
            market &&
            usualMarketMove != null &&
            Math.abs(market.pct) > usualMarketMove &&
            Math.sign(market.pct) === Math.sign(own.pct);
        const [items, marketItems] = await Promise.all([
            headlinesOf(symbol, closes, date, own.previous),
            together ? headlinesOf(MARKET_SYMBOL, benchmark!, date, market.previous) : [],
        ]);
        days.push({
            date,
            changePct: own.pct,
            marketPct: market?.pct ?? null,
            withMarket: Boolean(together),
            items,
            marketItems: marketItems && marketItems.slice(0, MAX_MARKET_HEADLINES),
        });
    }
    return { days, complete: barsComplete && days.every((d) => d.items && d.marketItems) };
}

async function handler(req: Request): Promise<Response> {
    if (!(await isAuthenticated(req))) return new Response('Forbidden', { status: 403 });
    if (req.method !== 'GET') return new Response(null, { status: 405 });
    const symbol = (new URL(req.url).searchParams.get('symbol') ?? '').trim().toUpperCase();
    if (!SYMBOL.test(symbol)) return Response.json({ error: 'Invalid symbol' }, { status: 400 });

    try {
        const { days, complete } = await read(symbol);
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
