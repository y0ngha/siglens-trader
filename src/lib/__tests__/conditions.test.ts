import { describe, expect, it } from 'vitest';
import { MAX_SPLITS, splitPlan } from '../conditions';

describe('splitPlan', () => {
    it('수량을 고르게 나누고 가격을 같은 간격으로 놓는다. 나머지는 앞 회차부터', () => {
        expect(splitPlan(10, 190, 170, 3)).toEqual([
            { quantity: 4, price: 190 },
            { quantity: 3, price: 180 },
            { quantity: 3, price: 170 },
        ]);
        // 올라가는 쪽(분할 매도)도 같다.
        expect(splitPlan(4, 210, 220, 2)).toEqual([
            { quantity: 2, price: 210 },
            { quantity: 2, price: 220 },
        ]);
    });

    it('가격은 센트로 맞추고 수량의 합은 그대로다', () => {
        const plan = splitPlan(7, 100, 101, 4)!;
        expect(plan.map((t) => t.price)).toEqual([100, 100.33, 100.67, 101]);
        expect(plan.reduce((sum, t) => sum + t.quantity, 0)).toBe(7);
        expect(plan.map((t) => t.quantity)).toEqual([2, 2, 2, 1]);
    });

    it('edge: 회차마다 1주씩(수량 = 횟수), 첫 가격과 끝 가격이 같아도 된다', () => {
        expect(splitPlan(5, 50, 50, MAX_SPLITS)).toEqual(
            Array.from({ length: 5 }, () => ({ quantity: 1, price: 50 })),
        );
    });

    it.each([
        ['한 회차가 1주 미만', 2, 100, 90, 3],
        ['횟수 1', 10, 100, 90, 1],
        ['횟수 과대', 10, 100, 90, MAX_SPLITS + 1],
        ['횟수 소수', 10, 100, 90, 2.5],
        ['수량 소수', 2.5, 100, 90, 2],
        ['첫 가격 0', 10, 0, 90, 2],
        ['끝 가격 음수', 10, 100, -1, 2],
        ['끝 가격 NaN', 10, 100, NaN, 2],
        ['첫 가격 무한', 10, Infinity, 90, 2],
    ])('worst: %s이면 나누지 않는다(null)', (_name, quantity, from, to, count) => {
        expect(splitPlan(quantity, from, to, count)).toBeNull();
    });
});
