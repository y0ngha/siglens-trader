import { describe, expect, it } from 'vitest';
import { isJump, nearer, priceFactor, shareFactor, splitBehind, splitName } from '../stock-split';

const split = (numerator: number, denominator: number, date = '2026-12-18') => ({
    date,
    numerator,
    denominator,
});

describe('isJump', () => {
    it('15%부터 벌어진 것으로 본다. 오른 것과 내린 것을 같은 잣대로 잰다', () => {
        expect(isJump(100, 114.9)).toBe(false);
        expect(isJump(100, 115.1)).toBe(true);
        expect(isJump(100, 87.1)).toBe(false);
        expect(isJump(100, 86.9)).toBe(true);
    });
});

describe('nearer: 앞의 것보다 뒤의 것에 가까운가', () => {
    it('배수로 잰다. 100과 1000 사이의 가운데는 316이다', () => {
        expect(nearer(320, 100, 1000)).toBe(true);
        expect(nearer(310, 100, 1000)).toBe(false);
        expect(nearer(100, 100, 100)).toBe(false);
    });
});

describe('가격과 주식 수에 곱하는 값', () => {
    it.each([
        ['10:1 분할', 10, 1, 0.1, 10],
        ['3:2 분할', 3, 2, 2 / 3, 1.5],
        ['50:1 분할 (CMG)', 50, 1, 0.02, 50],
        ['4:15 병합 (FRGT)', 4, 15, 3.75, 4 / 15],
        ['1:250 병합', 1, 250, 250, 1 / 250],
        // 가격이 내린 만큼을 비율로 적은 분사. 주식 수는 그대로다.
        ['분사 (GE)', 6269, 5000, 5000 / 6269, 1],
        ['분사 (WDC)', 827, 625, 625 / 827, 1],
    ])('%s', (_name, numerator, denominator, price, shares) => {
        expect(priceFactor(split(numerator, denominator))).toBeCloseTo(price, 10);
        expect(shareFactor(split(numerator, denominator))).toBeCloseTo(shares, 10);
    });
});

describe('splitBehind: 벌어진 가격을 설명하는 분할', () => {
    it('그날 주가가 같이 움직였어도 알아본다', () => {
        for (const after of [100, 80, 125]) {
            expect(splitBehind(1000, after, [split(10, 1)])).toEqual(split(10, 1));
        }
        expect(splitBehind(150, 88, [split(3, 2)])).toEqual(split(3, 2));
    });

    it('worst: 목록에 없으면 진짜로 움직인 것이다', () => {
        expect(splitBehind(1000, 100, [])).toBeNull();
    });

    it('worst: 하지 않은 분할이 목록에 있어도(DCX 1:5) 그만큼 움직이지 않았으면 아니다', () => {
        for (const after of [0.7, 1.4, 2]) {
            expect(splitBehind(1, after, [split(1, 5)])).toBeNull();
        }
        // 내린 가격을 병합이 설명할 수는 없다.
        expect(splitBehind(1000, 400, [split(1, 10)])).toBeNull();
    });

    it('여럿이면 가장 가까운 것', () => {
        const [half, fifth] = [split(2, 1), split(5, 1)];
        expect(splitBehind(100, 21, [half, fifth])).toBe(fifth);
        expect(splitBehind(100, 48, [fifth, half])).toBe(half);
    });
});

describe('splitName', () => {
    it('나눈 것과 합친 것, 분사를 다르게 부른다', () => {
        expect(splitName(split(10, 1))).toBe('10:1 분할');
        expect(splitName(split(1, 25))).toBe('1:25 병합');
        expect(splitName(split(6269, 5000))).toBe('분사(가격 ×0.80)');
    });
});
