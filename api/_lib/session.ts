import { nextRegularSessionBoundaryMs, US_EQUITY_SESSION } from '@y0ngha/siglens-core';
import { etDateOf, etMinutesOfDay } from '../../lib/analysis/daily-bars.js';
import type { LivePriceDetail } from '../../lib/data/live-price.js';

const SESSION = US_EQUITY_SESSION as Extract<typeof US_EQUITY_SESSION, { kind: 'scheduled' }>;

/** 다음에 오는 정규장 개장 / 마감. 장중의 마감은 오늘 마감이다. 휴장일을 건너뛰고 조기 마감을 안다. */
export const nextSession = (now: Date, boundary: 'open' | 'close'): Date =>
    // 미국 정규장 달력에는 늘 다음 거래일이 있다 — null은 잘못된 세션 스펙에서만 나온다.
    new Date(nextRegularSessionBoundaryMs(SESSION, now, boundary)!);

/** 정규장 개장 시각(ET 자정부터 지난 분). */
export const OPEN_MINUTE = 9 * 60 + 30;
/** 개장 뒤 이만큼은 시세 공급자의 시가가 어제 값일 수 있다고 본다. */
const OPEN_SETTLE_MINUTES = 5;

/**
 * 오늘 정규장의 시가. 확실하지 않으면 null이다 — 어제 시가를 오늘 것으로 읽으면 "시가보다 3% 내리면 매수"가 엉뚱한
 * 가격에 나간다. 개장 직후 몇 분은 보지 않고, 시세가 오늘 것인지와 시가가 오늘의 고가 · 저가 안에 있는지까지 본다.
 */
export function sessionOpen(quote: LivePriceDetail | null | undefined, now: Date): number | null {
    if (etMinutesOfDay(now) < OPEN_MINUTE + OPEN_SETTLE_MINUTES) return null;
    if (quote?.open == null || quote.at == null) return null;
    const at = new Date(quote.at);
    if (etDateOf(at) !== etDateOf(now) || etMinutesOfDay(at) < OPEN_MINUTE) return null;
    const { open, dayHigh, dayLow } = quote;
    if (dayHigh == null || dayLow == null || open > dayHigh || open < dayLow) return null;
    return open;
}
