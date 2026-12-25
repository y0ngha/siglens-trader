import {
    etDateOf,
    lastRegularSession,
    regularSession,
    type SessionWindow,
} from '../market-session.js';
import type { RegularQuote } from './types.js';

/** 정규장 하루의 봉. 못 읽은 값은 null이다. */
export interface DailyBar {
    /** 거래일(ET) `YYYY-MM-DD`. */
    date: string;
    open: number | null;
    high: number | null;
    low: number | null;
    close: number | null;
    volume: number | null;
}

/**
 * 일봉과 마지막 체결로 정규장의 시세를 만든다. 두 증권사의 일봉은 정규장만의 것이고(시간외 체결이 섞이지 않는다) 분할은 지난 봉에까지
 * 반영돼 있다(2026-12-25 실측).
 *
 * `trade`는 지금 열려 있는 정규장의 체결이다. 없으면 끝난 장의 종가를 그 장의 마감 시각과 함께 준다. 그 장의 봉이 없으면 null이다: 하루
 * 묵은 종가를 마지막 것이라고 주지 않는다.
 */
export function regularQuoteOf(
    bars: readonly DailyBar[],
    trade: { price: number; at: number } | null,
    now: Date,
): RegularQuote | null {
    const barOf = ({ start }: SessionWindow) =>
        bars.find((b) => b.date === etDateOf(new Date(start)));
    const session = trade ? regularSession(now) : lastRegularSession(now);
    const bar = barOf(session);
    const price = trade?.price ?? bar?.close;
    if (price == null) return null;
    return {
        price,
        previousClose: barOf(lastRegularSession(new Date(session.start)))?.close ?? null,
        open: bar?.open ?? null,
        // 봉이 체결보다 조금 늦을 수 있다.
        dayHigh: bar?.high ? Math.max(bar.high, price) : null,
        dayLow: bar?.low ? Math.min(bar.low, price) : null,
        volume: bar?.volume ?? null,
        at: trade?.at ?? session.end,
    };
}
