import { describe, expect, it } from 'vitest';
import parity from './fixtures/index-dip-parity.json';
import type { DailyBar } from '../mean-reversion';
import {
    INDEX_DIP_COST,
    decideIndexDip,
    foldIndexDip,
    indexDipStats,
    type IndexDipOpen,
} from '../index-dip';

type Fixture = Record<
    string,
    {
        start: string;
        bars: [string, number, number, number, number][];
        trades: [string, string, number][];
    }
>;
const fixture = parity as unknown as Fixture;

const DAY = 86_400_000;
/** 상승 추세 260일 뒤 마지막 날이 저가로 마감한다 — 세 조건이 모두 맞는다. */
function dipBars(over: Partial<DailyBar> = {}): DailyBar[] {
    const bars = Array.from({ length: 260 }, (_, i) => {
        const close = 100 + i * 0.2;
        return {
            date: new Date(Date.UTC(2026, 0, 1) + i * DAY).toISOString().slice(0, 10),
            open: close,
            high: close + 1,
            low: close - 1,
            close,
        };
    });
    bars[259] = { ...bars[259]!, high: 151, low: 144, close: 145, ...over };
    return bars;
}
const bars = dipBars();
const today = bars[259]!.date;
const decide = (p: Partial<Parameters<typeof decideIndexDip>[0]> = {}) =>
    decideIndexDip({ bars, today, open: null, lastExitDate: null, ...p });

describe('백테스트와 같은 거래를 낸다', () => {
    // 운영의 조회 길이(400 달력일 ≈ 275봉)로 잘라 넣는다. 종목마다 실제 FMP 일봉 2018~2020년.
    it.each(Object.keys(fixture))('%s', (symbol) => {
        const { start, trades, bars: raw } = fixture[symbol]!;
        const all = raw.map(([date, open, high, low, close]) => ({ date, open, high, low, close }));
        const got: [string, string, number][] = [];
        let open: IndexDipOpen | null = null;
        let lastExitDate: string | null = null;
        for (let i = all.findIndex((b) => b.date === start); i < all.length; i++) {
            const date = all[i]!.date;
            const d = decideIndexDip({
                bars: all.slice(i - 274, i + 1),
                today: date,
                open,
                lastExitDate,
            });
            if (d.action === 'idx_buy') {
                open = { symbol, entryDate: date, entryPrice: d.reading.price };
            } else if (d.action === 'idx_sell') {
                got.push([d.entryDate, date, d.netReturn]);
                open = null;
                lastExitDate = date;
            }
        }
        expect(got.map(([a, b]) => [a, b])).toEqual(trades.map(([a, b]) => [a, b]));
        got.forEach(([, , r], i) => expect(r).toBeCloseTo(trades[i]![2], 6));
        expect(got.length).toBeGreaterThan(20);
    });
});

describe('decideIndexDip', () => {
    it('세 조건이 모두 맞으면 산다', () => {
        const d = decide();
        expect(d.action).toBe('idx_buy');
        expect(d).toMatchObject({ reading: { price: 145 } });
    });

    it.each([
        ['당일 위쪽에서 마감', dipBars({ low: 130 })],
        ['200일선 아래', dipBars({ close: 110, low: 109 })],
        // 직전 종가보다 올랐지만 당일 고점에서 크게 밀린 날 — 위치는 낮고 RSI(2)는 높다.
        ['RSI(2)가 높음', dipBars({ close: 152.5, low: 152, high: 160 })],
    ])('%s — 사지 않는다', (_name, b) => {
        expect(decide({ bars: b }).action).toBe('idx_hold');
    });

    it('오늘 판 종목은 다시 사지 않는다', () => {
        expect(decide({ lastExitDate: today }).action).toBe('idx_hold');
        expect(decide({ lastExitDate: bars[258]!.date }).action).toBe('idx_buy');
    });

    it('당일 폭을 모르면 신호가 아니라 데이터 오류다', () => {
        // fetchDailyBars가 오늘 행을 못 받으면 고가 = 저가 = 현재가인 봉을 붙인다.
        const error = { action: 'idx_data_error', reason: 'no_today_range' };
        expect(decide({ bars: dipBars({ high: 145, low: 145 }) })).toEqual(error);
        expect(decide({ bars: dipBars({ low: 0 }) })).toEqual(error);
        expect(decide({ today: '2027-01-01' })).toEqual(error);
        expect(decide({ bars: bars.slice(-100) })).toEqual({
            action: 'idx_data_error',
            reason: 'insufficient_history',
        });
    });

    it('5거래일째에 팔고 왕복 비용을 뺀다', () => {
        const at = (n: number) => ({
            symbol: 'QQQ',
            entryDate: bars[259 - n]!.date,
            entryPrice: 150,
        });
        expect(decide({ open: at(4) })).toMatchObject({ action: 'idx_hold', holdDays: 4 });
        const sold = decide({ open: at(5) });
        expect(sold).toMatchObject({ action: 'idx_sell', holdDays: 5, entryPrice: 150 });
        expect(sold.action === 'idx_sell' && sold.netReturn).toBeCloseTo(
            145 / 150 - 1 - 2 * INDEX_DIP_COST,
            10,
        );
    });

    it('보유 중 분할되면 진입가를 조정된 봉에 맞춘다', () => {
        // 진입 때 301.6에 기록했는데 2:1 분할 뒤 조정 종가가 150.8이다 — −52%가 아니라 −3.8%다.
        const entry = bars[254]!;
        const sold = decide({
            open: { symbol: 'TQQQ', entryDate: entry.date, entryPrice: entry.close * 2 },
        });
        expect(sold.action === 'idx_sell' && sold.entryPrice).toBeCloseTo(entry.close, 10);
    });

    it('진입일 봉이 없으면 기록한 진입가를 그대로 쓴다', () => {
        const sold = decide({ open: { symbol: 'QQQ', entryDate: '2020-01-01', entryPrice: 150 } });
        expect(sold).toMatchObject({ action: 'idx_sell', entryPrice: 150 });
    });
});

describe('foldIndexDip · indexDipStats', () => {
    const row = (symbol: string | null, action: string, idx: unknown) => ({
        symbol,
        action,
        detail: { idx },
    });

    it('행에서 열린 가상 보유와 성과를 복원한다', () => {
        const book = foldIndexDip([
            row('QQQ', 'idx_buy', { date: '2026-01-02', price: 100 }),
            row('TQQQ', 'idx_buy', { date: '2026-01-02', price: 50 }),
            row('QQQ', 'idx_sell', { date: '2026-01-09', netReturn: 0.02 }),
            row('SPY', 'idx_sell', { date: '2026-01-09', netReturn: -0.01 }),
        ]);
        expect([...book.open.values()]).toEqual([
            { symbol: 'TQQQ', entryDate: '2026-01-02', entryPrice: 50 },
        ]);
        expect(book.lastExitDate.get('QQQ')).toBe('2026-01-09');
        expect(indexDipStats(book, '1x')).toEqual({ closed: 2, winRate: 0.5, avgReturn: 0.005 });
        expect(indexDipStats(book, '3x')).toEqual({ closed: 0, winRate: null, avgReturn: null });
    });

    it('모양이 틀린 행은 건너뛴다', () => {
        const book = foldIndexDip([
            row(null, 'idx_buy', { date: '2026-01-02', price: 100 }),
            row('QQQ', 'idx_buy', { price: 100 }),
            row('QQQ', 'idx_buy', { date: '2026-01-02', price: 0 }),
            row('QQQ', 'idx_sell', { date: '2026-01-02' }),
            { symbol: 'QQQ', action: 'idx_buy', detail: null },
        ]);
        expect(book.open.size).toBe(0);
        expect(book.closed).toEqual([]);
    });
});
