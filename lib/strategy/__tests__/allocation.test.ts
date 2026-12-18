import { describe, expect, it } from 'vitest';
import {
    DEFAULT_ETF_PCT,
    DEFAULT_LEV_PCT,
    allocationShares,
    cashBracket,
    indexSleeve,
    largestIndexSlotShare,
} from '../allocation';
import { indexGroupOf } from '../index-dip';
import { ABS_MAX_POSITION_USD, deriveSizing } from '../sizing';

const both = { '1x': true, '3x': true };

describe('cashBracket — 현금 구간', () => {
    const live = { '1x': true, '3x': true };

    it.each([
        [0, '3x'],
        [1499.99, '3x'],
        [1500, '1x'],
        [2999.99, '1x'],
        [3000, null],
        [24448.4, null],
    ])('현금 %s → %s', (cash, group) => {
        expect(cashBracket(cash, live)).toBe(group);
    });

    it('현금을 모르면 구간이 없다', () => {
        for (const cash of [null, undefined, NaN, Infinity, '1000']) {
            expect(cashBracket(cash, live)).toBeNull();
        }
    });

    it('구간의 묶음이 주문을 내지 않으면 다른 묶음으로 넘기지 않고 구간을 쓰지 않는다', () => {
        expect(cashBracket(1000, { '1x': true, '3x': false })).toBeNull();
        expect(cashBracket(2000, { '1x': false, '3x': true })).toBeNull();
        expect(cashBracket(2000, { '1x': true, '3x': false })).toBe('1x');
    });
});

describe('allocationShares — 세 묶음의 몫', () => {
    it('기본값은 1배 50% · 3배 15% · 개별종목 35%', () => {
        expect(allocationShares({ etfPct: null, levPct: null, live: both })).toEqual({
            stock: 0.35,
            '1x': DEFAULT_ETF_PCT / 100,
            '3x': DEFAULT_LEV_PCT / 100,
        });
    });

    it('주문을 내지 않는 묶음의 몫은 개별종목으로 돌아간다', () => {
        expect(
            allocationShares({ etfPct: 50, levPct: 15, live: { '1x': true, '3x': false } }),
        ).toEqual({ stock: 0.5, '1x': 0.5, '3x': 0 });
        expect(
            allocationShares({ etfPct: 50, levPct: 15, live: { '1x': false, '3x': false } }),
        ).toEqual({ stock: 1, '1x': 0, '3x': 0 });
    });

    it('설정값을 그대로 쓴다 — 0과 합 100도 유효', () => {
        expect(allocationShares({ etfPct: 0, levPct: 30, live: both })).toEqual({
            stock: 0.7,
            '1x': 0,
            '3x': 0.3,
        });
        expect(allocationShares({ etfPct: 70, levPct: 30, live: both }).stock).toBe(0);
    });

    it.each([
        ['합이 100 초과', 80, 30],
        ['숫자가 아님', '50', NaN],
        ['범위 밖', -1, 101],
    ])('%s → 기본값', (_name, etfPct, levPct) => {
        expect(allocationShares({ etfPct, levPct, live: both })).toEqual({
            stock: 0.35,
            '1x': 0.5,
            '3x': 0.15,
        });
    });
});

describe('indexSleeve — 묶음의 칸', () => {
    it('네 종목을 모두 살 수 있으면 4칸', () => {
        expect(indexSleeve(25_000, 0.5, [600, 550, 230, 300], 4)).toEqual({
            budget: 12_500,
            slots: 4,
            slotBudget: 3_125,
        });
    });

    it('작은 계좌는 칸을 줄여 비싼 ETF의 75%를 살 수 있게 한다', () => {
        // 몫 1,500: 4칸(375)·3칸(500)으로는 둘뿐, 2칸(750)이면 넷 다.
        expect(indexSleeve(3_000, 0.5, [600, 550, 230, 300], 4)).toEqual({
            budget: 1_500,
            slots: 2,
            slotBudget: 750,
        });
    });

    it('어느 칸으로도 75%를 못 채우면 1칸', () => {
        expect(indexSleeve(1_000, 0.5, [600, 550, 230, 300], 4).slots).toBe(1);
    });

    it('시세가 없는 종목은 표본에서 뺀다', () => {
        expect(indexSleeve(3_000, 0.5, [null, 0, NaN, 230, 300], 4).slots).toBe(4);
    });

    it.each([
        ['몫 0', 25_000, 0, [100]],
        ['시세 없음', 25_000, 0.5, [null]],
        ['총자산 NaN', NaN, 0.5, [100]],
        ['총자산 음수', -5, 0.5, [100]],
    ])('%s → 살 수 없다(0칸)', (_name, equity, share, prices) => {
        expect(indexSleeve(equity, share, prices, 4)).toMatchObject({ slots: 0, slotBudget: 0 });
    });

    it('칸은 절대 상한을 넘지 않는다', () => {
        expect(indexSleeve(1_000_000, 1, [100], 4).slotBudget).toBe(ABS_MAX_POSITION_USD);
    });

    it('절대 상한($110k)은 계좌 전체에 건다 — 몫은 상한 안에서 나눈다', () => {
        expect(indexSleeve(400_000, 0.5, [100], 4).budget).toBe(55_000);
        const reading = { slots: 8, source: 'prices', coverage: 0.8, priceCount: 39 } as const;
        expect(deriveSizing(400_000, reading, 0.35, 0.125).maxTotalExposure).toBeCloseTo(38_500);
        expect(deriveSizing(400_000, reading).maxTotalExposure).toBe(110_000);
    });

    it('칸 수 상한이 1 미만이어도 1칸으로 계산한다', () => {
        expect(indexSleeve(1_000, 0.5, [100], 0).slots).toBe(1);
    });
});

describe('largestIndexSlotShare · indexGroupOf', () => {
    it('두 묶음의 명목 칸(몫 ÷ 4) 중 큰 쪽', () => {
        expect(largestIndexSlotShare({ stock: 0.35, '1x': 0.5, '3x': 0.15 })).toBe(0.125);
        expect(largestIndexSlotShare({ stock: 0.7, '1x': 0, '3x': 0.3 })).toBe(0.075);
        expect(largestIndexSlotShare({ stock: 1, '1x': 0, '3x': 0 })).toBe(0);
    });

    it('심볼의 묶음', () => {
        expect(indexGroupOf('SPY')).toBe('1x');
        expect(indexGroupOf('SOXL')).toBe('3x');
        expect(indexGroupOf('NVDA')).toBeNull();
    });
});

describe('deriveSizing — 개별종목 몫', () => {
    const reading = { slots: 8, source: 'prices', coverage: 0.8, priceCount: 39 } as const;

    it('몫이 1이면 종전과 같다', () => {
        expect(deriveSizing(25_000, reading, 1, 0)).toEqual(deriveSizing(25_000, reading));
    });

    it('칸·노출 한도는 몫 안에서, 총자산 기록은 계좌 전체', () => {
        expect(deriveSizing(25_000, reading, 0.35, 0.125)).toMatchObject({
            equity: 25_000,
            slotBudget: 1_093.75,
            maxPositionSize: 1_093.75,
            maxTotalExposure: 8_750,
            // 가장 큰 칸은 1배 지수(총자산 12.5% = 3,125) → 16% = 500. 몫을 나눠도 한도는 조여지지 않는다.
            dailyLossLimit: 500,
        });
    });

    it('개별종목 칸이 더 크면 그 칸이 손실 한도의 기준이다', () => {
        const one = { ...reading, slots: 1 };
        expect(deriveSizing(4_000, one, 0.35, 0.125).dailyLossLimit).toBeCloseTo(1_400 * 0.16);
    });

    it('깨진 몫은 무시한다', () => {
        expect(deriveSizing(25_000, reading, NaN, NaN)).toEqual(deriveSizing(25_000, reading));
        expect(deriveSizing(25_000, reading, 5, -1)).toEqual(deriveSizing(25_000, reading));
        expect(deriveSizing(25_000, reading, -1).maxTotalExposure).toBe(0);
    });
});
