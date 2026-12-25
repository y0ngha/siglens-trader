import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const get = vi.hoisted(() => vi.fn());
vi.mock('../fmp-http', () => ({ fmpGet: (...a: unknown[]) => get(...a) }));
import { fetchStockSplits } from '../fmp-splits';

const row = (over: object = {}) => ({
    symbol: 'NVDA',
    date: '2024-06-10',
    numerator: 10,
    denominator: 1,
    splitType: 'stock-split',
    ...over,
});

// 읽은 목록은 10분 동안 다시 묻지 않는다. 시험마다 한 시간씩 지난 것으로 한다.
let clock = Date.parse('2026-12-28T00:00:00Z');
beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'], now: (clock += 3_600_000) });
});
afterEach(() => vi.useRealTimers());

describe('fetchStockSplits', () => {
    it('그 종목의 분할만, 쓰는 값만 준다', async () => {
        get.mockResolvedValue([row(), row({ symbol: 'nvda', date: '2021-07-20', numerator: 4 })]);
        expect(await fetchStockSplits('NVDA')).toEqual([
            { date: '2024-06-10', numerator: 10, denominator: 1 },
            { date: '2021-07-20', numerator: 4, denominator: 1 },
        ]);
        expect(get).toHaveBeenCalledWith('splits', { symbol: 'NVDA', limit: '10' });
    });

    it.each([
        ['다른 종목', { symbol: 'NVDL' }],
        ['종목이 없다', { symbol: undefined }],
        ['날짜가 없다', { date: undefined }],
        ['날짜가 아니다', { date: '06/10/2024' }],
        ['0으로 나눈다', { denominator: 0 }],
        ['음수', { numerator: -1 }],
        ['숫자가 아니다', { numerator: '10' }],
    ])('worst: %s: 그 줄만 버린다', async (_name, over) => {
        get.mockResolvedValue([row(over), row()]);
        expect(await fetchStockSplits('NVDA')).toHaveLength(1);
    });

    it('worst: 읽지 못하면 던진다. "분할이 없다"가 되면 옛 손절이 나간다', async () => {
        get.mockResolvedValue({ 'Error Message': 'Limit Reach' });
        await expect(fetchStockSplits('NVDA')).rejects.toThrow('not an array');
        get.mockRejectedValue(new Error('FMP 429'));
        await expect(fetchStockSplits('NVDA')).rejects.toThrow('FMP 429');
        get.mockResolvedValue([]);
        expect(await fetchStockSplits('NVDA')).toEqual([]);
    });

    it('읽은 목록은 10분 동안 돌려쓴다. 종목마다 따로고, 실패는 기억하지 않는다', async () => {
        get.mockRejectedValueOnce(new Error('FMP 429'));
        await expect(fetchStockSplits('NVDA')).rejects.toThrow('FMP 429');
        get.mockResolvedValue([row()]);
        await fetchStockSplits('NVDA');
        expect(await fetchStockSplits('NVDA')).toHaveLength(1);
        expect(get).toHaveBeenCalledTimes(2);
        await fetchStockSplits('AMD');
        vi.setSystemTime(clock + 10 * 60_000);
        await fetchStockSplits('NVDA');
        expect(get).toHaveBeenCalledTimes(4);
    });
});
