import {
    isUsTradingDay,
    nextRegularSessionBoundaryMs,
    US_EQUITY_SESSION,
} from '@y0ngha/siglens-core';
import { etDateOf, etDayStart, etMinutesOfDay } from '../../lib/analysis/daily-bars.js';
import type { LivePriceDetail } from '../../lib/data/live-price.js';
import { regularSession } from '../../lib/market-session.js';

const SESSION = US_EQUITY_SESSION as Extract<typeof US_EQUITY_SESSION, { kind: 'scheduled' }>;

/** 다음에 오는 정규장 개장 / 마감. 장중의 마감은 오늘 마감이다. 휴장일을 건너뛰고 조기 마감을 안다. */
export const nextSession = (now: Date, boundary: 'open' | 'close'): Date =>
    // 미국 정규장 달력에는 늘 다음 거래일이 있다 — null은 잘못된 세션 스펙에서만 나온다.
    new Date(nextRegularSessionBoundaryMs(SESSION, now, boundary)!);

const DAY_MS = 86_400_000;
/**
 * 가격 예약의 끝은 늘 정규장 마감이다: 지금 열려 있거나 다음에 열리는 장, 30일이면 30일 뒤의 장. 30일 뒤 같은 시각에 끝내면 한국
 * 낮에 건 손절은 화면에 적힌 마지막 날의 밤 장을 보지 않는다.
 */
export const priceExpiry = (validDays: unknown, now: Date) =>
    nextSession(validDays === 30 ? new Date(now.getTime() + 30 * DAY_MS) : now, 'close');

/** 정규장 개장 시각(ET 자정부터 지난 분). */
export const OPEN_MINUTE = 9 * 60 + 30;
/**
 * 오늘 정규장의 시세만. 열린 직후에는 어제 종가가 그대로 올 수 있다. 밤사이 오른 종목에 어제 종가보다 높게 건 손절이 그 값에 걸리면
 * 안 된다. 정규장이 열려 있을 때 부른다.
 */
export const todaysQuote = (
    quote: LivePriceDetail | null | undefined,
    now: Date,
): LivePriceDetail | null =>
    quote?.price == null || (quote.at != null && quote.at < regularSession(now).start)
        ? null
        : quote;

/** 개장 뒤 이만큼은 시세 공급자가 어제 값을 줄 수 있다고 본다. */
export const OPEN_SETTLE_MINUTES = 5;

/**
 * 오늘 정규장에서 나온 시세인가. 시가나 전일 종가를 기준으로 쓰기 전에 본다 — 개장 직후의 묵은 시세에는 어제 가격과
 * 그저께 종가가 들어 있어, 어제 4% 오른 종목이 "전일 종가보다 3% 오르면"에 개장하자마자 걸린다.
 */
function isSessionQuote(quote: LivePriceDetail, now: Date): boolean {
    if (quote.at == null || etMinutesOfDay(now) < OPEN_MINUTE + OPEN_SETTLE_MINUTES) return false;
    const at = new Date(quote.at);
    return etDateOf(at) === etDateOf(now) && etMinutesOfDay(at) >= OPEN_MINUTE;
}

/** 오늘 장이 견줄 전일 종가. 오늘 장의 시세가 아니면 null이다. */
export const sessionPreviousClose = (
    quote: LivePriceDetail | null | undefined,
    now: Date,
): number | null => (quote && isSessionQuote(quote, now) ? (quote.previousClose ?? null) : null);

/**
 * 오늘 정규장의 시가. 확실하지 않으면 null이다 — 어제 시가를 오늘 것으로 읽으면 "시가보다 3% 내리면 매수"가 엉뚱한
 * 가격에 나간다. 시가가 오늘의 고가 · 저가 안에 있는지까지 본다.
 */
export function sessionOpen(quote: LivePriceDetail | null | undefined, now: Date): number | null {
    if (quote?.open == null || !isSessionQuote(quote, now)) return null;
    const { open, dayHigh, dayLow } = quote;
    if (dayHigh == null || dayLow == null || open > dayHigh || open < dayLow) return null;
    return open;
}

/** 봇이 판단하는 때 — 마감까지 이 분 이하로 남은 창의 첫 틱(반일장은 12:40 ET). */
export const DECISION_WINDOW_MIN = 20;
/** `close`에 마감하는 장에서 봇이 판단하는 시각. */
export const decisionTimeOf = (close: Date): Date =>
    new Date(close.getTime() - DECISION_WINDOW_MIN * 60_000);

/** 진입 뒤 `days`번째 거래일의 마감. 봇이 보유 기간을 세는 방식(`tradingDaysSince`)과 같다. */
export function closeAfterTradingDays(openedAt: Date, days: number): Date {
    let at = openedAt.getTime();
    for (let left = days; left > 0; ) {
        at += DAY_MS;
        if (isUsTradingDay(new Date(at))) left--;
    }
    return nextSession(etDayStart(new Date(at)), 'close');
}

/** 진입 다음 날부터 오늘(ET)까지의 거래일 수 — 일봉 없이 보유 기간을 센다. */
export function tradingDaysSince(openedAt: Date, now: Date): number {
    const today = etDateOf(now);
    let days = 0;
    for (let t = openedAt.getTime() + DAY_MS; etDateOf(new Date(t)) <= today; t += DAY_MS) {
        if (isUsTradingDay(new Date(t))) days++;
    }
    return days;
}
