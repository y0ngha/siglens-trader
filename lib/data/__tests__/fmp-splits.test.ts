import { beforeEach, describe, expect, it, vi } from 'vitest';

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

beforeEach(() => vi.clearAllMocks());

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
});
