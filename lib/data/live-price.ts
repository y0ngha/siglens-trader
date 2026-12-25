import { fmpGet } from './fmp-http.js';
import { isFinitePositive } from '../validation.js';
import type { BrokerName } from '../broker-context.js';
import { isWithin, type ExtendedPrice, type SessionWindow } from '../market-session.js';

interface FmpQuote {
    price: number;
    symbol: string;
    name?: string;
    previousClose?: number;
    open?: number;
    dayHigh?: number;
    dayLow?: number;
    volume?: number;
    /** 마지막 갱신 시각(초). */
    timestamp?: number;
}

/** 정규장의 시세. 증권사의 것도 이 모양으로 쓴다(`api/_lib/regular-quote.ts`). */
export interface LivePriceDetail {
    source: 'fmp_quote' | BrokerName;
    price: number | null;
    /**
     * 전일 종가. 일일 손실 차단기가 보유 포지션의 **오늘 변동분**을 재는 기준가다
     * (`lib/strategy/daily-loss.ts`). 값이 없거나 비정상이면 null — 호출자가 진입가로 대체한다.
     * 가격 조회 자체가 실패한 응답에는 없다.
     */
    previousClose?: number | null;
    /**
     * 그날의 시가 · 고가 · 저가와 시세의 시각(epoch ms). 읽을 수 있을 때만 있다. 개장 직후의 `open`은 아직 어제 값일 수
     * 있다 — 주문의 기준으로 쓰려면 `sessionOpen`(`api/_lib/session.ts`)을 거친다.
     */
    open?: number | null;
    dayHigh?: number | null;
    dayLow?: number | null;
    at?: number;
    /** 회사 이름. */
    name?: string;
    /** 그날 정규장의 누적 거래량. */
    volume?: number | null;
    reason?:
        | 'empty_response'
        | 'malformed_response'
        | 'invalid_price'
        | 'request_failed'
        /** execute 판단 틱: 전일 종가에서 크게 벗어났고 재조회 값과도 맞지 않았다. */
        | 'unconfirmed_divergence';
    error?: string;
}

function unavailable(
    symbol: string,
    reason: NonNullable<LivePriceDetail['reason']>,
    error: string,
    log: boolean,
): LivePriceDetail {
    const detail: LivePriceDetail = { source: 'fmp_quote', price: null, reason, error };
    if (log) {
        console.warn('[live-price] price unavailable', { symbol, ...detail });
    }
    return detail;
}

/**
 * Fetches the current market price for a symbol from FMP's quote endpoint.
 * Returns null if the price is unavailable, invalid, or the request fails.
 */
export async function fetchLivePrice(symbol: string): Promise<number | null> {
    return (await fetchLivePriceDetail(symbol, { log: false })).price;
}

/**
 * Fetches the current market price and preserves the reason when it cannot be used.
 * Cron callers use this diagnostic payload in audit decisions.
 */
export async function fetchLivePriceDetail(
    symbol: string,
    options: { log?: boolean } = {},
): Promise<LivePriceDetail> {
    const log = options.log ?? true;
    try {
        const data = await fmpGet<FmpQuote[]>('quote', { symbol });
        if (!Array.isArray(data)) {
            return unavailable(
                symbol,
                'malformed_response',
                'FMP quote response was not an array',
                log,
            );
        }
        const quote = data[0];
        if (!quote) {
            return unavailable(symbol, 'empty_response', 'FMP quote response was empty', log);
        }
        // 응답이 요청한 심볼인지 확인한다. 이 가격은 손절 판정가·dry_run 체결가로 쓰이므로,
        // 매핑이 어긋나면 A의 가격으로 B를 손절한다.
        if (
            typeof quote.symbol === 'string' &&
            quote.symbol.toUpperCase() !== symbol.toUpperCase()
        ) {
            return unavailable(
                symbol,
                'malformed_response',
                `FMP quote returned a different symbol: ${quote.symbol}`,
                log,
            );
        }
        if (typeof quote.price !== 'number' || !Number.isFinite(quote.price) || quote.price <= 0) {
            return unavailable(
                symbol,
                'invalid_price',
                `FMP quote returned invalid price: ${String(quote.price)}`,
                log,
            );
        }
        const previousClose =
            typeof quote.previousClose === 'number' &&
            Number.isFinite(quote.previousClose) &&
            quote.previousClose > 0
                ? quote.previousClose
                : null;
        const positive = (key: 'open' | 'dayHigh' | 'dayLow' | 'volume') =>
            isFinitePositive(quote[key]) ? { [key]: quote[key] } : {};
        return {
            source: 'fmp_quote',
            price: quote.price,
            previousClose,
            ...positive('open'),
            ...positive('dayHigh'),
            ...positive('dayLow'),
            ...positive('volume'),
            ...(isFinitePositive(quote.timestamp) ? { at: quote.timestamp * 1000 } : {}),
            ...(typeof quote.name === 'string' && quote.name ? { name: quote.name } : {}),
        };
    } catch (err) {
        return unavailable(
            symbol,
            'request_failed',
            err instanceof Error ? err.message : String(err),
            log,
        );
    }
}

/**
 * 프리장과 애프터장의 마지막 체결. 그 장의 것이 아니면(장이 열린 직후에는 앞 장의 체결이 온다) null, 조회 실패는 throw한다.
 * 데이장(주간거래)은 FMP에 없다.
 */
export async function fetchAftermarketTrade(
    symbol: string,
    session: SessionWindow,
): Promise<ExtendedPrice | null> {
    const data = await fmpGet<Array<{ symbol?: string; price?: number; timestamp?: number }>>(
        'aftermarket-trade',
        { symbol },
    );
    const trade = Array.isArray(data) ? data[0] : undefined;
    if (trade?.symbol?.toUpperCase() !== symbol.toUpperCase()) return null;
    const { price, timestamp: at } = trade;
    return isFinitePositive(price) && isFinitePositive(at) && isWithin(at, session)
        ? { price, volume: null, at }
        : null;
}
