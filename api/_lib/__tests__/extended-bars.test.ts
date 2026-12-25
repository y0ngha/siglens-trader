// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Timeframe } from '@y0ngha/siglens-core';

const m = vi.hoisted(() => ({ getBars: vi.fn(), getQuote: vi.fn(), price: vi.fn() }));
vi.mock('../../../lib/data/fmp-market-data-provider', () => ({
    FmpMarketProvider: class {
        constructor(public extendedHours = false) {
            if (!extendedHours) throw new Error('시간외 봉을 받는 공급자여야 한다');
        }
        getBars = (...a: unknown[]) => m.getBars(...a);
        getQuote = (...a: unknown[]) => m.getQuote(...a);
    },
}));
vi.mock('../extended-price', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    extendedPrice: (...a: unknown[]) => m.price(...a),
}));

import { extendedBarsProvider, withLatestPrice } from '../extended-bars';

const sec = (iso: string) => Date.parse(iso) / 1000;
const bar = (time: number, close = 100) => ({
    time,
    open: 99,
    high: 101,
    low: 98,
    close,
    volume: 1000,
});

describe('withLatestPrice', () => {
    it('그 시각의 봉이 있으면 종가를 바꾸고 고가와 저가를 넓힌다. 거래량은 그대로', () => {
        const bars = [bar(1), bar(2)];
        expect(withLatestPrice(bars, 2, 105)).toEqual([
            bar(1),
            { ...bar(2), close: 105, high: 105 },
        ]);
        expect(withLatestPrice(bars, 2, 90).at(-1)).toMatchObject({
            close: 90,
            low: 90,
            high: 101,
        });
        // 받은 봉을 고치지 않는다.
        expect(bars[1]).toEqual(bar(2));
    });
    it('없으면 거래량 없는 봉을 잇는다', () => {
        expect(withLatestPrice([bar(1)], 5, 105)).toEqual([
            bar(1),
            { time: 5, open: 105, high: 105, low: 105, close: 105, volume: 0 },
        ]);
    });
    it('edge: 봉이 없거나 마지막 봉이 더 나중 것이면 손대지 않는다', () => {
        expect(withLatestPrice([], 5, 105)).toEqual([]);
        expect(withLatestPrice([bar(9)], 5, 105)).toEqual([bar(9)]);
    });
});

describe('extendedBarsProvider', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        delete process.env.BROKER;
        m.getBars.mockResolvedValue([bar(sec('2026-12-21T00:00:00Z'))]);
        m.price.mockResolvedValue({ price: 105, volume: 1, at: 1, source: 'toss' });
    });
    const lastTime = async (now: string, timeframe: Timeframe) => {
        vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
        try {
            const bars = await extendedBarsProvider.getBars({
                symbol: 'AAPL',
                timeframe: timeframe as '1Day',
            });
            return new Date(bars.at(-1)!.time * 1000).toISOString();
        } finally {
            vi.useRealTimers();
        }
    };

    // 2026-12-22(화), ET는 UTC-5.
    it.each([
        ['프리장', '2026-12-22T12:00:00Z', '2026-12-22'],
        ['애프터장', '2026-12-22T22:00:00Z', '2026-12-22'],
        ['데이장의 저녁은 다음 거래일의 봉', '2026-12-23T02:00:00Z', '2026-12-23'],
        ['데이장의 새벽', '2026-12-23T08:00:00Z', '2026-12-23'],
        ['일요일 밤은 월요일의 봉', '2026-12-28T02:00:00Z', '2026-12-28'],
    ])('일봉, %s', async (_name, now, day) => {
        expect(await lastTime(now, '1Day')).toBe(`${day}T00:00:00.000Z`);
    });

    it.each([
        ['5Min', '2026-12-22T12:13:20Z', '2026-12-22T12:10:00.000Z'],
        ['1Hour', '2026-12-22T22:59:59Z', '2026-12-22T22:00:00.000Z'],
        // 4시간봉은 ET 시계의 04, 08, 12, 16시에 맞춰져 있다(FMP의 시간외 응답과 같다).
        ['4Hour', '2026-12-22T13:30:00Z', '2026-12-22T13:00:00.000Z'],
    ] as const)('분봉(%s)은 지금이 속한 봉에 넣는다', async (timeframe, now, at) => {
        expect(await lastTime(now, timeframe)).toBe(at);
    });

    it('정규장이 열려 있으면 받은 봉 그대로다. 시간외 시세를 묻지 않는다', async () => {
        expect(await lastTime('2026-12-22T17:00:00Z', '1Day')).toBe('2026-12-21T00:00:00.000Z');
        expect(m.price).not.toHaveBeenCalled();
    });

    it('모두 닫혀 있으면 마지막 애프터장의 가격을 그 체결이 난 봉에 넣는다. 토요일의 봉을 만들지 않는다', async () => {
        // 24일은 조기 마감이라 애프터장이 17:00 ET에 끝났다.
        const at = Date.parse('2026-12-24T21:58:30Z');
        m.price.mockResolvedValue({ price: 105, volume: null, at, source: 'toss' });
        const saturday = '2026-12-26T17:00:00Z';
        expect(await lastTime(saturday, '1Day')).toBe('2026-12-24T00:00:00.000Z');
        expect(await lastTime(saturday, '5Min')).toBe('2026-12-24T21:55:00.000Z');
        expect(m.price).toHaveBeenCalledWith('AAPL', {
            kind: 'after',
            start: Date.parse('2026-12-24T18:00:00Z'),
            end: Date.parse('2026-12-24T22:00:00Z'),
        });
    });

    it('그 장의 체결이 아직 없으면 받은 봉 그대로다', async () => {
        m.price.mockResolvedValue(null);
        expect(await lastTime('2026-12-22T12:00:00Z', '1Day')).toBe('2026-12-21T00:00:00.000Z');
    });

    it('worst: 시간외 시세를 못 읽으면 던진다. 정규장만 본 결과를 시간외까지 봤다고 내지 않는다', async () => {
        m.price.mockRejectedValue(new Error('403'));
        await expect(lastTime('2026-12-22T12:00:00Z', '1Day')).rejects.toThrow(
            '시간외 시세를 읽지 못했습니다.',
        );
    });

    it('지난 구간을 묻는 조회에는 지금 가격을 넣지 않는다', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T12:00:00Z') });
        await extendedBarsProvider.getBars({
            symbol: 'AAPL',
            timeframe: '1Day',
            before: '2026-01-01',
        });
        vi.useRealTimers();
        expect(m.price).not.toHaveBeenCalled();
        await extendedBarsProvider.getQuote('AAPL');
        expect(m.getQuote).toHaveBeenCalledWith('AAPL');
    });
});
