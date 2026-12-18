/**
 * 자금 배분 — 한 계좌의 총자산을 세 묶음(개별종목 RSI(2) · 1배 지수 ETF · 3배 지수 ETF)이 나눠 쓴다.
 * 순수 함수, I/O 없음. 근거: `docs/specs/2026-12-18-current-rule-backtest.md` §자금 배분.
 *
 * 몫은 서로 겹치지 않는다(합 = 100%). 그래서 한 묶음의 매수가 다른 묶음의 현금을 쓰지 않는다.
 * 주문을 내지 않는 지수 묶음의 몫은 개별종목으로 돌아간다 — 두 묶음이 모두 꺼져 있으면 종전과 같다.
 */
import { INDEX_DIP_GROUPS, type IndexDipGroup } from './index-dip.js';
import { ABS_MAX_POSITION_USD, ABS_MAX_TOTAL_EXPOSURE_USD, TARGET_COVERAGE } from './sizing.js';

/** 1배 지수 ETF 몫(%). 10년 재생에서 50 / 15 / 35 근방은 평평했다 — 최적값이 아니라 둥근 값이다. */
export const DEFAULT_ETF_PCT = 50;
/** 3배 지수 ETF 몫(%). 3배는 단독 MDD가 −27%라 작게 둔다. */
export const DEFAULT_LEV_PCT = 15;

/** 총자산 대비 몫(0~1). 합은 1. */
export interface Allocation {
    stock: number;
    '1x': number;
    '3x': number;
}

const pct = (v: unknown, fallback: number): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : fallback;

/** 설정값(%)과 묶음별 주문 여부에서 몫을 낸다. 값이 깨졌거나 합이 100을 넘으면 기본값으로 돌아간다. */
export function allocationShares(p: {
    etfPct: unknown;
    levPct: unknown;
    live: Readonly<Record<IndexDipGroup, boolean>>;
}): Allocation {
    let etf = pct(p.etfPct, DEFAULT_ETF_PCT);
    let lev = pct(p.levPct, DEFAULT_LEV_PCT);
    if (etf + lev > 100) {
        etf = DEFAULT_ETF_PCT;
        lev = DEFAULT_LEV_PCT;
    }
    const x1 = p.live['1x'] ? etf : 0;
    const x3 = p.live['3x'] ? lev : 0;
    // 퍼센트에서 빼고 나눈다 — 1 − 0.7 − 0.3은 부동소수로 0이 아니다.
    return { stock: (100 - x1 - x3) / 100, '1x': x1 / 100, '3x': x3 / 100 };
}

/** 지수 묶음 하나의 예산. `slots`가 0이면 살 수 없다. */
export interface IndexSleeve {
    budget: number;
    slots: number;
    slotBudget: number;
}

/**
 * 지수 묶음의 칸 — 묶음 종목의 75% 이상을 1주 넘게 살 수 있는 가장 큰 칸 수(개별종목 칸과 같은 원리).
 * 주문이 정수 주라서 작은 계좌는 칸을 줄여야 SPY·QQQ 같은 비싼 ETF를 살 수 있다.
 */
export function indexSleeve(
    equity: number,
    share: number,
    prices: ReadonlyArray<unknown>,
    maxSlots: number,
): IndexSleeve {
    // 절대 상한($110k)은 계좌 전체에 건다 — 몫은 상한을 씌운 총자산에서 나눈다.
    const budget =
        Number.isFinite(equity) && Number.isFinite(share)
            ? Math.max(0, Math.min(equity, ABS_MAX_TOTAL_EXPOSURE_USD) * share)
            : 0;
    const sample = prices.filter(
        (x): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0,
    );
    if (budget <= 0 || sample.length === 0) return { budget, slots: 0, slotBudget: 0 };
    const sized = (slots: number): IndexSleeve => ({
        budget,
        slots,
        slotBudget: Math.min(budget / slots, ABS_MAX_POSITION_USD),
    });
    for (let k = Math.max(1, Math.floor(maxSlots)); k > 1; k--) {
        if (sample.filter((x) => x <= budget / k).length / sample.length >= TARGET_COVERAGE) {
            return sized(k);
        }
    }
    return sized(1);
}

/** 지수 묶음의 명목 칸(총자산 대비) 중 가장 큰 값 — 일일 손실 한도의 기준 칸을 고를 때 쓴다. */
export function largestIndexSlotShare(a: Allocation): number {
    return Math.max(
        a['1x'] / INDEX_DIP_GROUPS['1x'].length,
        a['3x'] / INDEX_DIP_GROUPS['3x'].length,
    );
}
