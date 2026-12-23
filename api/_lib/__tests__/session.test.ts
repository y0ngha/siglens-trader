import { describe, expect, it } from 'vitest';
import { tradingDaysSince } from '../session';

describe('tradingDaysSince: 일봉 없이 세는 보유 거래일', () => {
    const at = (date: string) => new Date(`${date}T20:47:00Z`);
    it('진입일은 세지 않고 주말, 공휴일을 건너뛴다', () => {
        expect(tradingDaysSince(at('2026-01-05'), at('2026-01-05'))).toBe(0);
        expect(tradingDaysSince(at('2026-01-02'), at('2026-01-05'))).toBe(1);
        expect(tradingDaysSince(at('2025-12-26'), at('2026-01-05'))).toBe(5);
    });
    it('서머타임 전환을 끼어도 하루씩 센다', () => {
        // 2026-03-08 전환. 3-06(금) 진입 → 3-09 ~ 3-13 = 5거래일.
        expect(tradingDaysSince(at('2026-03-06'), new Date('2026-03-13T19:47:00Z'))).toBe(5);
    });
});
