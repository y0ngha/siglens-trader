import { createHash } from 'crypto';
import type { EarningsReport, NewsItem, NewsTimeRange } from '@y0ngha/siglens-core';
import { fmpGet } from './fmp-http.js';
import type { RawFmpEarningsReport, RawFmpNews } from './fmp-types.js';
import { isLawFirmSolicitation } from './law-firm-ads.js';

/**
 * 시장 전체를 종목 자리에 놓는 이름. 시장 뉴스가 종목 뉴스와 같은 길(조회, AI 분석, 저장)을 탄다. 미국 티커는 이렇게
 * 길지 않아 겹치지 않는다.
 */
export const MARKET_SYMBOL = 'MARKET';

const MS_PER_HOUR = 3_600_000;

/** Maximum article count to request per `NewsTimeRange` value. */
const RANGE_TO_LIMIT: Record<NewsTimeRange, number> = {
    '24h': 30,
    '7d': 100,
    '30d': 300,
};

const HOURS_PER_DAY = 24;

/** Hours to subtract from `Date.now()` to compute the cutoff per `NewsTimeRange`. */
const RANGE_TO_HOURS: Record<NewsTimeRange, number> = {
    '24h': HOURS_PER_DAY,
    '7d': 7 * HOURS_PER_DAY,
    '30d': 30 * HOURS_PER_DAY,
};

const ZONELESS_DATE_TIME_RE =
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/;
const FMP_NEWS_TIME_ZONE = 'America/New_York';
const FMP_NEWS_TIME_FORMATTER = new Intl.DateTimeFormat('en-US', {
    timeZone: FMP_NEWS_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
});

/** Cutoff `Date` for filtering articles older than the given `NewsTimeRange`. */
export function computeCutoff(range: NewsTimeRange): Date {
    const hours = RANGE_TO_HOURS[range];
    return new Date(Date.now() - hours * MS_PER_HOUR);
}

/**
 * FMP stock news commonly returns `publishedDate` without a timezone
 * (`YYYY-MM-DD HH:mm:ss`). Those values are Eastern-market local time, so
 * normalize them through America/New_York before storing UTC in the DB.
 */
export function normalizeFmpPublishedDate(value: string): string {
    const match = ZONELESS_DATE_TIME_RE.exec(value);
    if (!match) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) {
            throw new Error(`Invalid FMP publishedDate: ${value}`);
        }
        return date.toISOString();
    }

    const [, year, month, day, hour, minute, second, ms = '0'] = match;
    const localUtcMs = Date.UTC(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second),
        Number(ms.padEnd(3, '0')),
    );
    const utcMs = convertEasternLocalToUtcMs(localUtcMs);
    return new Date(utcMs).toISOString();
}

/**
 * Module-level flag that throttles `tryNormalizeFmpPublishedDate` warn logs
 * to a single occurrence per process. A bad FMP batch can contain dozens of
 * malformed rows in one response, and emitting a `console.warn` for each
 * would spam server logs without adding signal — one warning is enough to
 * surface the issue to operators.
 */
let hasWarnedNormalizeFailure = false;

function tryNormalizeFmpPublishedDate(value: string): string | null {
    try {
        return normalizeFmpPublishedDate(value);
    } catch {
        if (!hasWarnedNormalizeFailure) {
            hasWarnedNormalizeFailure = true;
            console.warn(`[newsClient] failed to normalize date: ${value}`);
        }
        return null;
    }
}

function convertEasternLocalToUtcMs(localUtcMs: number): number {
    const firstPass = localUtcMs - getEasternOffsetMs(localUtcMs);
    const secondPass = localUtcMs - getEasternOffsetMs(firstPass);
    return secondPass;
}

function getEasternOffsetMs(utcMs: number): number {
    const parts = FMP_NEWS_TIME_FORMATTER.formatToParts(new Date(utcMs));
    const values = Object.fromEntries(
        parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]),
    );

    const easternAsUtcMs = Date.UTC(
        Number(values.year),
        Number(values.month) - 1,
        Number(values.day),
        Number(values.hour),
        Number(values.minute),
        Number(values.second),
    );
    return easternAsUtcMs - utcMs;
}

/**
 * Stable URL-safe 32-char ID from a news article URL via SHA-256.
 *
 * SHA-256 hashes the full URL so collision is virtually impossible,
 * unlike base64url which only depends on the first 24 bytes.
 */
export function hashUrlToId(url: string): string {
    return createHash('sha256').update(url).digest('base64url').slice(0, 32);
}

function toEarningsDate(value: RawFmpEarningsReport): string | null {
    return typeof value.date === 'string'
        ? value.date
        : typeof value.earningsDate === 'string'
          ? value.earningsDate
          : null;
}

/** FMP가 한 번에 주는 최대 기사 수. */
const MAX_ARTICLES = 250;
/** 이보다 적게 온 쪽이 마지막이다. 뒤에 더 있어도 한두 건 모자라게 오는 일이 있어 꽉 찼는지로 보지 않는다. */
const LAST_PAGE_BELOW = 200;
const MAX_PAGES = 4;

function mapRawToNewsItem(raw: RawFmpNews, symbol: string, publishedAt: string): NewsItem {
    return {
        // AI 카드는 "이 종목에 무슨 뜻인가"이고 id로 저장된다. 시장의 것을 종목 분석이 돌려쓰지 않게 가른다.
        id: hashUrlToId(symbol === MARKET_SYMBOL ? `${MARKET_SYMBOL} ${raw.url}` : raw.url),
        symbol: raw.symbol ?? symbol,
        source: raw.publisher ?? raw.site,
        url: raw.url,
        publishedAt,
        titleEn: raw.title,
        bodyEn: raw.text,
    };
}

/** 날짜를 읽을 수 없는 기사와 로펌 광고는 버린다. */
const toNewsItems = (symbol: string, raw: RawFmpNews[]): NewsItem[] =>
    raw.flatMap((n) => {
        const publishedAt = tryNormalizeFmpPublishedDate(n.publishedDate);
        return publishedAt === null || isLawFirmSolicitation(n.title)
            ? []
            : [mapRawToNewsItem(n, symbol, publishedAt)];
    });

/** FMP adapter for news and earnings data. Uses `fmpGet` for all HTTP calls. */
export class FmpNewsClient {
    /** Fetch news articles for a symbol within the given time window (most recent first). */
    async fetchNews(symbol: string, range: NewsTimeRange): Promise<NewsItem[]> {
        const cutoff = computeCutoff(range);
        // 시장 뉴스는 평일 하루에 100건 넘게 나온다. 종목의 건수로 자르면 몇 시간치만 남는다.
        const limit = symbol === MARKET_SYMBOL ? MAX_ARTICLES : RANGE_TO_LIMIT[range];
        const items = toNewsItems(symbol, await this.request(symbol, { limit: String(limit) }));
        return items.filter((n) => new Date(n.publishedAt) >= cutoff);
    }

    /** 그 날짜들(ET, `YYYY-MM-DD`, 양 끝 포함)의 뉴스, 최신순. 연휴를 낀 시장 뉴스는 한 번에 다 오지 않아 이어서 받는다. */
    async fetchNewsBetween(symbol: string, from: string, to: string): Promise<NewsItem[]> {
        const all: RawFmpNews[] = [];
        for (let page = 0; page < MAX_PAGES; page++) {
            const rows = await this.request(symbol, {
                from,
                to,
                limit: String(MAX_ARTICLES),
                page: String(page),
            });
            all.push(...rows);
            if (rows.length < LAST_PAGE_BELOW) break;
        }
        return toNewsItems(symbol, all);
    }

    private request(symbol: string, params: Record<string, string>): Promise<RawFmpNews[]> {
        return symbol === MARKET_SYMBOL
            ? fmpGet<RawFmpNews[]>('news/general-latest', params)
            : fmpGet<RawFmpNews[]>('news/stock', { symbols: symbol, ...params });
    }

    /** Fetch the latest earnings report for a symbol; returns `null` when unavailable. */
    async fetchEarningsReport(symbol: string): Promise<EarningsReport | null> {
        const raw = await fmpGet<RawFmpEarningsReport[]>('earnings', {
            symbol,
        });
        const r = raw[0];
        if (!r) return null;
        const earningsDate = toEarningsDate(r);
        if (earningsDate === null) return null;
        return {
            symbol: r.symbol,
            earningsDate,
        };
    }
}
