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

/**
 * 현금 구간의 경계 — 런 시작 시점의 매수 가능 현금이 이 값 미만이면 그 현금을 작은 계좌로 보고 지수 묶음 하나에만 쓴다.
 * 주문이 정수 주라서 $1,500 미만으로는 1배 ETF와 개별종목을 나눠 살 수 없고(3배 ETF만 4칸이 선다), $3,000 미만으로는
 * 개별종목이 한두 종목에 몰린다. 10년 재생(오늘 가격 기준 계좌 $500 ~ $24,448 × 두 종목군 14칸)에서 구간 없이 돌린
 * 것과 견줘 Sharpe가 13칸에서 같거나 높았다(나머지 0.84 → 0.83). $10,000 이상에서는 거의 걸리지 않아 결과가 같다.
 * 경계는 민감하다 — 1,000 / 2,000과 2,000 / 4,000은 $1,000 ~ $3,000 계좌에서 더 나빴다.
 * 근거: `docs/specs/2026-12-18-current-rule-backtest.md` §현금 구간.
 */
export const CASH_BRACKET_LEV_USD = 1_500;
export const CASH_BRACKET_ETF_USD = 3_000;

/**
 * 현금이 구간에 들면 그 현금을 전부 받는 묶음, 아니면 null(설정 배분 그대로). 그 묶음이 주문을 내지 않으면
 * 구간을 적용하지 않는다 — 운영자가 끈 묶음으로 돈을 몰지 않는다. 현금을 모르면 null.
 */
export function cashBracket(
    cash: unknown,
    live: Readonly<Record<IndexDipGroup, boolean>>,
): IndexDipGroup | null {
    if (typeof cash !== 'number' || !Number.isFinite(cash)) return null;
    const group = cash < CASH_BRACKET_LEV_USD ? '3x' : cash < CASH_BRACKET_ETF_USD ? '1x' : null;
    return group && live[group] ? group : null;
}

/** 계좌의 봇 예산: 운영자가 저장한 금액과, 그 뒤로 봇이 실현한 손익. */
export interface BotBudget {
    usd: number;
    realized: number;
}

/**
 * 봇이 보는 현금 — 계좌의 달러와 예산에서 남은 돈 중 작은 쪽. 봇은 그 계좌에 이만큼만 있는 것으로 보고 총자산, 칸 수, 한도, 현금 구간을
 * 모두 여기서 낸다. 예산이 없으면(null) 계좌의 달러 그대로다. 근거: `docs/specs/2026-12-24-bot-budget-design.md`.
 *
 * `committed`는 봇이 묶어 둔 돈(포지션의 **원가** + 아직 포지션이 아닌 매수)이다. 평가액으로 빼면 값이 내릴수록 예산이 되살아나, 내린
 * 종목이 많은 날 더 산다. 모르면(null) 남은 돈도 모른다: 넘겨 사느니 이번 틱에는 사지 않는다.
 */
export function budgetCash(
    cash: number | null,
    budget: BotBudget | null,
    committed: number | null,
): number | null {
    if (cash === null || budget === null) return cash;
    // 0은 이 계좌에서 사지 않겠다는 뜻이다. 그 뒤에 번 돈으로도 사지 않는다. 손상된 값도 여기로 온다.
    if (!(budget.usd > 0)) return 0;
    if (committed === null) return null;
    const left = budget.usd + budget.realized - committed;
    return Number.isFinite(left) ? Math.max(0, Math.min(cash, left)) : 0;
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
