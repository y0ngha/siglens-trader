// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/db/queries', () => ({ getConfigValue: vi.fn() }));

import { nextExitPrice } from '../exit-rules';

/** 종가 하나짜리 일봉들. */
const bars = (closes: Record<string, number>) =>
    Object.entries(closes).map(([date, close]) => ({
        date,
        open: close,
        high: close,
        low: close,
        close,
    }));
const at = (utc: string) => new Date(utc);

describe('nextExitPrice: 봇이 다음에 판단할 장의 5일선 청산가', () => {
    // 2026-12-22(화)까지의 일봉. 12-24(목)는 13:00에 마감하고 12-25(금)는 휴장이다.
    const week = bars({
        '2026-12-16': 10,
        '2026-12-17': 20,
        '2026-12-18': 30,
        '2026-12-21': 40,
        '2026-12-22': 50,
    });

    it.each([
        ['장중에는 오늘 봉을 빼고', '2026-12-22T17:00:00Z', 25],
        ['마감 뒤에는 오늘까지', '2026-12-22T21:30:00Z', 35],
        ['한국 아침(ET 밤)도 같다', '2026-12-23T02:00:00Z', 35],
        ['다음 날 개장 전도 같다', '2026-12-23T13:00:00Z', 35],
    ])('%s', (_name, now, price) => {
        expect(nextExitPrice(week, at(now))).toBe(price);
    });

    it('휴장일과 주말에는 마지막 거래일까지 센다', () => {
        const eve = [...week, ...bars({ '2026-12-23': 60, '2026-12-24': 70 })];
        for (const now of [
            '2026-12-24T19:00:00Z',
            '2026-12-25T17:00:00Z',
            '2026-12-27T17:00:00Z',
        ]) {
            expect(nextExitPrice(eve, at(now))).toBe(55);
        }
    });

    it('worst: 바로 앞 장의 봉이 빠졌으면 null이다. 한 장 묵은 기준을 지금 것처럼 보여주지 않는다', () => {
        // 마감 직후 공급자가 오늘 봉을 못 줬다.
        expect(nextExitPrice(week.slice(0, 4), at('2026-12-22T21:30:00Z'))).toBeNull();
        expect(nextExitPrice([], at('2026-12-22T21:30:00Z'))).toBeNull();
        // 봉이 모자라도 null이다.
        expect(nextExitPrice(week.slice(3), at('2026-12-22T21:30:00Z'))).toBeNull();
    });
});
