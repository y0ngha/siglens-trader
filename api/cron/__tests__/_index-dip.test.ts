import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../../../lib/db/index';
import type { CronDecisionInput } from '../../../lib/db/queries';
import type { DailyBar } from '../../../lib/strategy/mean-reversion';

const mockRows = vi.fn();
vi.mock('../../../lib/db/queries', () => ({
    getIndexDipRows: (...a: unknown[]) => mockRows(...a),
}));
const mockQuote = vi.fn();
vi.mock('../../../lib/data/live-price', () => ({
    fetchLivePriceDetail: (...a: unknown[]) => mockQuote(...a),
}));
const mockBars = vi.fn();
vi.mock('../../../lib/analysis/daily-bars', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../lib/analysis/daily-bars')>()),
    fetchDailyBars: (...a: unknown[]) => mockBars(...a),
}));

import { runIndexDipTrack } from '../_index-dip';

const NOW = new Date('2026-01-05T20:47:00Z');
const db = {} as Db;
const bars = (last: Partial<DailyBar>): DailyBar[] => {
    const end = Date.parse('2026-01-05');
    const out = Array.from({ length: 260 }, (_, i) => {
        const close = 100 + i * 0.2;
        return {
            date: new Date(end - (259 - i) * 86_400_000).toISOString().slice(0, 10),
            open: close,
            high: close + 1,
            low: close - 1,
            close,
        };
    });
    out[259] = { ...out[259]!, ...last };
    return out;
};
const dip = bars({ high: 151, low: 144, close: 145 });
const flat = bars({ high: 152, low: 148, close: 151.8 });

beforeEach(() => {
    vi.clearAllMocks();
    mockRows.mockResolvedValue([]);
    mockQuote.mockResolvedValue({ price: 145 });
    mockBars.mockImplementation(async (s: string) => (s === 'QQQ' ? dip : flat));
});
const run = async () => {
    const rows = await runIndexDipTrack(db, NOW);
    return Object.fromEntries(rows.map((r) => [r.symbol, r])) as Record<string, CronDecisionInput>;
};

describe('runIndexDipTrack', () => {
    it('8종을 판단하고 신호 종목만 가상 매수로 남긴다', async () => {
        const rows = await run();
        expect(Object.keys(rows)).toEqual([
            ...['SPY', 'QQQ', 'IWM', 'SMH'],
            ...['UPRO', 'TQQQ', 'TNA', 'SOXL'],
        ]);
        expect(rows.QQQ).toMatchObject({
            action: 'idx_buy',
            detail: { idx: { date: '2026-01-05', price: 145 } },
        });
        expect(rows.SPY!.action).toBe('idx_hold');
        expect(Object.values(rows).some((r) => r.executed)).toBe(false);
    });

    it('같은 날 다시 돌아도 이미 산 종목을 또 사지 않는다', async () => {
        mockRows.mockResolvedValue([
            { symbol: 'QQQ', action: 'idx_buy', detail: (await run()).QQQ!.detail },
        ]);
        expect((await run()).QQQ).toMatchObject({
            action: 'idx_hold',
            detail: { idx: { holdDays: 0 } },
        });
    });

    it('5거래일 지난 가상 보유를 팔고 수익률을 남긴다', async () => {
        const entry = { date: '2025-12-31', price: 150 };
        mockRows.mockResolvedValue([{ symbol: 'QQQ', action: 'idx_buy', detail: { idx: entry } }]);
        const { QQQ } = await run();
        expect(QQQ!.action).toBe('idx_sell');
        const { idx } = QQQ!.detail as { idx: Record<string, unknown> };
        expect(idx).toMatchObject({ entryDate: '2025-12-31', entryPrice: 150, holdDays: 5 });
        expect(idx.netReturn).toBeCloseTo(145 / 150 - 1 - 0.0024, 10);
    });

    it('시세, 일봉, 당일 폭이 없으면 그 종목만 오류로 남긴다', async () => {
        mockQuote.mockImplementation(async (s: string) => ({ price: s === 'SPY' ? null : 145 }));
        mockBars.mockImplementation(async (s: string) =>
            s === 'IWM' ? null : s === 'SMH' ? bars({ high: 145, low: 145, close: 145 }) : dip,
        );
        const rows = await run();
        expect(rows.SPY).toMatchObject({
            action: 'idx_data_error',
            detail: { reason: 'no_live_price' },
        });
        expect(rows.IWM).toMatchObject({ detail: { reason: 'bars_unavailable' } });
        expect(rows.SMH).toMatchObject({ detail: { reason: 'no_today_range' } });
        expect(rows.QQQ!.action).toBe('idx_buy');
    });

    it('주문 모듈을 import하지 않는다', () => {
        const src = readFileSync(resolve(process.cwd(), 'api/cron/_index-dip.ts'), 'utf8');
        expect(src).not.toMatch(/from '.*(_orders|lib\/trading)/);
    });
});
