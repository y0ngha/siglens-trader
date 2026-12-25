import { isUsMarketEarlyClose, isUsTradingDay, usMarketCloseMinute } from '@y0ngha/siglens-core';

const ET_DATE = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
});

/** ET 거래일 `YYYY-MM-DD`. 서머타임을 `Intl`이 처리한다. */
export function etDateOf(d: Date): string {
    return ET_DATE.format(d);
}

const ET_CLOCK = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
});

/** ET 자정부터 지난 분. */
export function etMinutesOfDay(d: Date): number {
    const parts = ET_CLOCK.formatToParts(d);
    const hour = Number(parts.find((p) => p.type === 'hour')?.value);
    const minute = Number(parts.find((p) => p.type === 'minute')?.value);
    return hour * 60 + minute;
}

/**
 * `now`가 속한 ET 날짜의 자정(UTC 시각). 서머타임이면 04:00Z, 아니면 05:00Z.
 * "오늘의 판단"(`hasDecisionPhaseSince`)과 "오늘의 신호"(리뷰 대상)의 시작점이다.
 */
export function etDayStart(now: Date): Date {
    const date = etDateOf(now);
    // ET 자정의 오프셋은 그날 2시 전환 **이전**의 것이다. 04:00Z가 ET 자정이면 EDT, 아니면 EST.
    const edtMidnight = new Date(Date.parse(`${date}T04:00:00Z`));
    return etMinutesOfDay(edtMidnight) === 0
        ? edtMidnight
        : new Date(Date.parse(`${date}T05:00:00Z`));
}

/** 장 하나: 데이장(주간거래), 프리장, 정규장, 애프터장. */
export interface SessionWindow {
    kind: 'day' | 'pre' | 'after' | 'regular';
    /** 그 장의 시작과 끝(epoch ms, 끝은 미포함). 체결이 이 장의 것인지 본다. */
    start: number;
    end: number;
}
export type MarketSession = SessionWindow | { kind: 'regular' | 'closed' };

/** 정규장 밖의 시세 한 건. */
export interface ExtendedPrice {
    price: number;
    /** 그 장의 누적 거래량. 모르면 null(0이 아니다). */
    volume: number | null;
    /** 체결 시각(epoch ms). */
    at: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** ET 자정부터의 분. 시그렌즈의 세션 시계(`usSessionClock`)와 같은 경계다. */
const PRE_OPEN = 4 * 60;
const REGULAR_OPEN = 9 * 60 + 30;
const AFTER_END = 20 * 60;
/** 13:00에 마감하는 날의 애프터장은 17:00까지다. */
const EARLY_AFTER_END = 17 * 60;
/** 토스의 애프터장은 이만큼 먼저 끝난다(장 운영 정보와 지난 주문에서 확인, 2026-12-25). 13:00에 마감하는 날은 다른 곳과 같다. */
const TOSS_ENDS_EARLY_MS = 10 * MINUTE_MS;

/**
 * 지금 열려 있는 장. 데이장은 전날 20:00부터 04:00(ET)까지이고, 새벽 쪽 날짜가 거래일일 때만 연다(일요일 밤은 열고 금요일
 * 밤은 열지 않는다).
 */
export function sessionAt(now: Date): MarketSession {
    const minute = etMinutesOfDay(now);
    const midnight = etDayStart(now).getTime();
    const day = (dawn: number): MarketSession => ({
        kind: 'day',
        start: dawn - 4 * HOUR_MS,
        end: dawn + 4 * HOUR_MS,
    });
    if (minute >= AFTER_END) {
        // 26시간 뒤는 서머타임이 바뀌는 날에도 다음 날 새벽이다.
        const next = etDayStart(new Date(midnight + 26 * HOUR_MS));
        return isUsTradingDay(new Date(next.getTime() + 12 * HOUR_MS))
            ? day(next.getTime())
            : { kind: 'closed' };
    }
    if (!isUsTradingDay(now)) return { kind: 'closed' };
    if (minute < PRE_OPEN) return day(midnight);
    const window = (kind: 'pre' | 'after', from: number, to: number): MarketSession => ({
        kind,
        start: midnight + from * MINUTE_MS,
        end: midnight + to * MINUTE_MS,
    });
    if (minute < REGULAR_OPEN) return window('pre', PRE_OPEN, REGULAR_OPEN);
    const close = usMarketCloseMinute(now);
    if (minute < close) return { kind: 'regular' };
    const afterEnd = isUsMarketEarlyClose(now) ? EARLY_AFTER_END : AFTER_END;
    return minute < afterEnd ? window('after', close, afterEnd) : { kind: 'closed' };
}

/** 그날(ET)의 정규장. 거래일에 부른다. */
export function regularSession(now: Date): SessionWindow {
    const midnight = etDayStart(now).getTime();
    return {
        kind: 'regular',
        start: midnight + REGULAR_OPEN * MINUTE_MS,
        end: midnight + usMarketCloseMinute(now) * MINUTE_MS,
    };
}

/** 지금 열려 있는 장. 닫혀 있으면 null. */
export function openSession(now: Date): SessionWindow | null {
    const session = sessionAt(now);
    if ('start' in session) return session;
    return session.kind === 'regular' ? regularSession(now) : null;
}

/** 이 증권사가 지금 주문을 받는 장. 닫혀 있으면 null. */
export function orderSession(broker: string, now: Date): SessionWindow | null {
    const session = openSession(now);
    if (session?.kind !== 'after') return session;
    const end = ordersEndAt(broker, now);
    return now.getTime() < end ? { ...session, end } : null;
}

/** 다음에 열리는 장. 지금 장에 이어지는 장이거나, 그 뒤가 닫혀 있으면 다음 거래일의 데이장이다. */
export function nextOpening(now: Date): SessionWindow {
    const open = openSession(now);
    const following = open && openSession(new Date(open.end));
    if (following) return following;
    for (let day = now; ; ) {
        // 26시간 뒤는 서머타임이 바뀌는 날에도 다음 날 새벽이다.
        day = new Date(etDayStart(day).getTime() + 26 * HOUR_MS);
        const evening = openSession(new Date(etDayStart(day).getTime() - 4 * HOUR_MS));
        if (evening && evening.start > now.getTime()) return evening;
    }
}

/** `at`보다 앞에 끝난 마지막 정규장. */
export function lastRegularSession(at: Date): SessionWindow {
    for (let t = at.getTime(); ; t -= 24 * HOUR_MS) {
        const day = new Date(t);
        if (!isUsTradingDay(day)) continue;
        const session = regularSession(day);
        if (session.end <= at.getTime()) return session;
    }
}

/** `at`이 속한 거래일이 끝나는 시각: 그 뒤 첫 거래일의 20:00(ET, 조기 마감일은 17:00). 당일 주문은 이때까지다. */
export function tradingDayEnd(at: Date): number {
    const evening = (day: Date) =>
        etDayStart(day).getTime() +
        (isUsMarketEarlyClose(day) ? EARLY_AFTER_END : AFTER_END) * MINUTE_MS;
    let end = evening(at);
    while (end <= at.getTime() || !isUsTradingDay(new Date(end))) {
        end = evening(new Date(end + 12 * HOUR_MS));
    }
    return end;
}

/** `at`이 속한 거래일의 당일 주문을 이 증권사가 거두는 때. */
export function ordersEndAt(broker: string, at: Date): number {
    const end = tradingDayEnd(at);
    return broker === 'toss' && !isUsMarketEarlyClose(new Date(end))
        ? end - TOSS_ENDS_EARLY_MS
        : end;
}

/** `at`이 속한 거래일의 정규장. 전날 저녁에 여는 데이장은 다음 날의 것이다. */
export const tradingDayOf = (at: Date): SessionWindow =>
    regularSession(new Date(tradingDayEnd(at)));

/** KST 달력 날짜 `YYYY-MM-DD`: 증권사 주문 목록의 기준. */
export const kstDate = (d: Date) => new Date(d.getTime() + 9 * HOUR_MS).toISOString().slice(0, 10);

/** 그 장에서 난 체결인가. 장이 열린 직후에는 앞 장의 마지막 체결이 그대로 온다. */
export const isWithin = (at: number, session: SessionWindow) =>
    at >= session.start && at < session.end;
