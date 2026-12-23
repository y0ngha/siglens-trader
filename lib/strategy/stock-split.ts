/**
 * 주식 분할 — 하룻밤 사이 벌어진 가격이 분할 때문인지 가려낸다. 순수 함수.
 *
 * 분할 목록만 믿지 않는다. 날짜가 하루이틀 틀리고, 같은 분할이 이틀에 겹쳐 있고, 목록에만 있고 하지 않은 분할도 있다
 * (2026-12 FMP 실측: ZYN, WFF, DCX). 가격만 믿지도 않는다. 하룻밤에 반토막 난 주식은 손절해야 한다. 둘이 맞을 때만 분할이다.
 */
export interface StockSplit {
    /** 목록에 적힌 날짜(ET `YYYY-MM-DD`). */
    date: string;
    /** 1주가 numerator / denominator주가 된다. 10:1 분할은 10과 1, 1:10 병합은 1과 10. */
    numerator: number;
    denominator: number;
}

/** 이만큼도 벌어지지 않았으면 분할을 찾지 않는다. 그보다 작은 조정(주식 배당, 작은 분사)은 다루지 않는다. */
const MIN_JUMP = Math.log(1.15);

/** 두 값의 거리. 두 배와 절반이 같은 거리다. */
const distance = (a: number, b: number) => Math.abs(Math.log(a / b));

export const isJump = (before: number, after: number): boolean =>
    distance(before, after) >= MIN_JUMP;

/** `value`가 `a`보다 `b`에 가까운가. */
export const nearer = (value: number, a: number, b: number): boolean =>
    distance(value, b) < distance(value, a);

/** 가격에 곱하는 값. 10:1 분할이면 0.1. */
export const priceFactor = (s: StockSplit): number => s.denominator / s.numerator;

/**
 * 주식 수에 곱하는 값. 분사는 가격이 내린 만큼을 6269:5000 같은 비율로 적어 목록에 함께 온다. 그때 주식 수는 그대로다(1).
 * 주식을 합치는 쪽은 언제나 진짜 병합이다.
 */
export function shareFactor({ numerator, denominator }: StockSplit): number {
    const real =
        numerator < denominator || denominator === 1 || (numerator <= 20 && denominator <= 20);
    return real ? numerator / denominator : 1;
}

/** `before`에서 `after`로 벌어진 가격을 설명하는 분할. 없으면 null이고, 진짜로 움직인 것이다. */
export function splitBehind(
    before: number,
    after: number,
    splits: readonly StockSplit[],
): StockSplit | null {
    const off = (s: StockSplit) => distance(before * priceFactor(s), after);
    const [best] = [...splits].sort((a, b) => off(a) - off(b));
    return best && off(best) < distance(before, after) ? best : null;
}

/** 화면과 메일에 적는 이름. */
export function splitName(s: StockSplit): string {
    if (shareFactor(s) === 1) return `분사(가격 ×${priceFactor(s).toFixed(2)})`;
    return `${s.numerator}:${s.denominator} ${s.numerator < s.denominator ? '병합' : '분할'}`;
}
