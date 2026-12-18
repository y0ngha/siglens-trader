/**
 * 지수 ETF 저가 마감 매수 — 두 번째 트랙. 순수 함수, I/O 없음.
 *
 * 두 곳이 이 판단을 쓴다: `api/cron/execute.ts`가 묶음별 스위치가 켜져 있으면 주문을 내고,
 * `api/cron/_index-dip.ts`가 주문과 무관한 가상 장부를 남긴다(장부는 `foldIndexDip`으로 복원).
 * 최근 10년(2016-12 ~ 2026-12)에는 좋았지만 2004~2016년에는 연 −0.1%였고 1만 개에 가까운 규칙 중에서
 * 골랐다 — 실주문은 운영자가 정했고(2026-12-18), 쌓이는 기록을 백테스트와 대조해야 한다.
 * 근거: `docs/specs/2026-12-18-swing-backtest.md`, 자금 배분은 `docs/specs/2026-12-18-current-rule-backtest.md`.
 */
import { holdDays, readSymbol, type DailyBar } from './mean-reversion.js';

/** 신호는 기초지수가 아니라 각 ETF **자신의** 봉으로 낸다(백테스트와 같음). */
export const INDEX_DIP_GROUPS = {
    '1x': ['SPY', 'QQQ', 'IWM', 'SMH'],
    '3x': ['UPRO', 'TQQQ', 'TNA', 'SOXL'],
} as const;
export type IndexDipGroup = keyof typeof INDEX_DIP_GROUPS;
export const INDEX_DIP_SYMBOLS: readonly string[] = [
    ...INDEX_DIP_GROUPS['1x'],
    ...INDEX_DIP_GROUPS['3x'],
];

/** 규칙의 정체성이라 설정으로 빼지 않는다. */
/** 심볼이 속한 지수 묶음. 지수 트랙의 종목이 아니면 null. */
export function indexGroupOf(symbol: string): IndexDipGroup | null {
    if ((INDEX_DIP_GROUPS['1x'] as readonly string[]).includes(symbol)) return '1x';
    if ((INDEX_DIP_GROUPS['3x'] as readonly string[]).includes(symbol)) return '3x';
    return null;
}

export const WEAK_CLOSE_MAX = 0.2;
export const INDEX_DIP_RSI_MAX = 30;
export const INDEX_DIP_HOLD_DAYS = 5;
/** 편도 비용(수수료 10bp + 슬리피지 2bp). 백테스트와 나란히 보려고 같은 값을 쓴다. */
export const INDEX_DIP_COST = 0.0012;

/**
 * 일일 손실 차단기가 진입을 막지 않는 묶음. 차단기가 선 날의 1배 신호는 10년에 18 ~ 21건, 승률 78 ~ 81%,
 * 5거래일 +2.2 ~ +3.0%였다(나머지 날 +0.5 ~ +0.6%, 최악 −3.1% vs −10.8%, 앞·뒤 5년 같은 부호) — 막으면
 * 이 규칙의 가장 좋은 진입을 버린다(원칙 13, docs/specs/2026-12-18-current-rule-backtest.md).
 * 3배도 같은 방향(+5.9 ~ +7.0%, 최악 −8.9%)이지만 계좌가 한도만큼 빠진 날 손절 없는 3배 ETF를 더 사지는
 * 않기로 했다(2026-12-18 운영자 결정). 표본이 20건 안팎이라 근거는 중간이다.
 */
export const INDEX_DIP_LOSS_BREAKER_EXEMPT: readonly IndexDipGroup[] = ['1x'];
/** 진입일 종가가 기록한 진입가와 이만큼 다르면 보유 중 분할로 본다 — 3배 ETF는 분할이 잦다. */
const SPLIT_DIVERGENCE = 0.3;

export interface IndexDipReading {
    price: number;
    sma200: number;
    rsi2: number;
    /** (현재가 − 당일 저가) ÷ (당일 고가 − 당일 저가). 0이면 저가, 1이면 고가. */
    ibs: number;
}

export interface IndexDipOpen {
    symbol: string;
    entryDate: string;
    entryPrice: number;
}

export type IndexDipDecision =
    | { action: 'idx_data_error'; reason: 'insufficient_history' | 'no_today_range' }
    | { action: 'idx_hold'; reading: IndexDipReading; holdDays: number | null }
    | { action: 'idx_buy'; reading: IndexDipReading }
    | {
          action: 'idx_sell';
          reading: IndexDipReading;
          holdDays: number;
          entryDate: string;
          entryPrice: number;
          netReturn: number;
      };

/**
 * 하루 1회 판단. `bars`의 마지막 봉은 오늘이고 종가가 실시간 가격이다(`fetchDailyBars`).
 *
 * 당일 고가·저가를 못 받으면 `fetchDailyBars`가 고가 = 저가 = 현재가인 봉을 붙인다. 그대로 계산하면
 * "저가 마감"으로 읽히므로 폭이 없는 봉은 신호가 아니라 데이터 오류다.
 */
export function decideIndexDip(p: {
    bars: readonly DailyBar[];
    today: string;
    open: IndexDipOpen | null;
    lastExitDate: string | null;
}): IndexDipDecision {
    const base = readSymbol(p.bars);
    if (!base) return { action: 'idx_data_error', reason: 'insufficient_history' };
    const bar = p.bars[p.bars.length - 1]!;
    if (bar.date !== p.today || !(bar.low > 0) || !(bar.high > bar.low)) {
        return { action: 'idx_data_error', reason: 'no_today_range' };
    }
    const reading: IndexDipReading = {
        price: base.price,
        sma200: base.sma200,
        rsi2: base.rsi2,
        ibs: (bar.close - bar.low) / (bar.high - bar.low),
    };

    if (p.open) {
        const { entryDate } = p.open;
        const held = holdDays(p.bars, entryDate);
        if (held < INDEX_DIP_HOLD_DAYS) return { action: 'idx_hold', reading, holdDays: held };
        const entryClose = p.bars.find((b) => b.date === entryDate)?.close;
        const ratio = entryClose ? entryClose / p.open.entryPrice : 1;
        const entryPrice =
            Math.abs(ratio - 1) > SPLIT_DIVERGENCE ? p.open.entryPrice * ratio : p.open.entryPrice;
        return {
            action: 'idx_sell',
            reading,
            holdDays: held,
            entryDate,
            entryPrice,
            netReturn: reading.price / entryPrice - 1 - 2 * INDEX_DIP_COST,
        };
    }

    const signal =
        p.lastExitDate !== p.today &&
        reading.price > reading.sma200 &&
        reading.ibs < WEAK_CLOSE_MAX &&
        reading.rsi2 < INDEX_DIP_RSI_MAX;
    return signal
        ? { action: 'idx_buy', reading }
        : { action: 'idx_hold', reading, holdDays: null };
}

export interface IndexDipBook {
    open: Map<string, IndexDipOpen>;
    lastExitDate: Map<string, string>;
    closed: Array<{ symbol: string; netReturn: number }>;
}

/** 결정 행(오래된 순)에서 가상 장부를 복원한다. 모양이 틀린 행은 건너뛴다. */
export function foldIndexDip(
    rows: ReadonlyArray<{ symbol: string | null; action: string; detail: unknown }>,
): IndexDipBook {
    const book: IndexDipBook = { open: new Map(), lastExitDate: new Map(), closed: [] };
    for (const { symbol, action, detail } of rows) {
        const idx = (detail as { idx?: Record<string, unknown> } | null)?.idx;
        if (!symbol || typeof idx?.date !== 'string') continue;
        if (action === 'idx_buy' && typeof idx.price === 'number' && idx.price > 0) {
            book.open.set(symbol, { symbol, entryDate: idx.date, entryPrice: idx.price });
        } else if (action === 'idx_sell' && typeof idx.netReturn === 'number') {
            book.open.delete(symbol);
            book.lastExitDate.set(symbol, idx.date);
            book.closed.push({ symbol, netReturn: idx.netReturn });
        }
    }
    return book;
}

export interface IndexDipStats {
    closed: number;
    /** 0~1. 청산이 없으면 null. */
    winRate: number | null;
    avgReturn: number | null;
}

export function indexDipStats(book: IndexDipBook, group: IndexDipGroup): IndexDipStats {
    const symbols: readonly string[] = INDEX_DIP_GROUPS[group];
    const returns = book.closed.filter((t) => symbols.includes(t.symbol)).map((t) => t.netReturn);
    if (returns.length === 0) return { closed: 0, winRate: null, avgReturn: null };
    return {
        closed: returns.length,
        winRate: returns.filter((r) => r > 0).length / returns.length,
        avgReturn: returns.reduce((a, b) => a + b, 0) / returns.length,
    };
}
