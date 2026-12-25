import { isEtRegularSessionOpen } from '@y0ngha/siglens-core';
import {
    etDateOf,
    lastRegularSession,
    regularSession,
    type ExtendedPrice,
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

/** 봉은 묻기 시작한 때부터 이만큼만 기다린다. 부르는 곳은 증권사 하나를 1.5초까지만 기다린다: 그 전에 가격이라도 주어야 한다. */
const BARS_WAIT_MS = 1200;

/**
 * 봉과 오늘의 마지막 체결을 함께 읽어 정규장의 시세를 만든다. 오늘 체결을 읽었으면 봉이 늦거나 실패해도(초당 호출 한도) 그 가격은 준다: 손절은
 * 지금 거래되는 가격만 있으면 판단할 수 있다.
 */
export async function readRegularQuote(
    readBars: () => Promise<DailyBar[]>,
    readTrade: (session: SessionWindow) => Promise<ExtendedPrice | null>,
): Promise<RegularQuote | null> {
    const now = new Date();
    const bars = readBars();
    // 체결을 읽는 사이 봉이 먼저 실패해도 처리되지 않은 오류로 남지 않게 한다.
    bars.catch(() => {});
    const trade = isEtRegularSessionOpen(now) ? await readTrade(regularSession(now)) : null;
    if (!trade) return regularQuoteOf(await bars, null, now);
    let timer: ReturnType<typeof setTimeout>;
    const soon = Promise.race([
        bars.catch(() => []),
        new Promise<DailyBar[]>((resolve) => {
            timer = setTimeout(() => resolve([]), now.getTime() + BARS_WAIT_MS - Date.now());
        }),
    ]).finally(() => clearTimeout(timer));
    return regularQuoteOf(await soon, trade, now);
}
