// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { currentBroker } from '../../lib/broker-context';
import type { SessionWindow } from '../../lib/market-session';

const m = vi.hoisted(() => ({ broker: vi.fn(), fmp: vi.fn() }));
vi.mock('../../lib/trading/orders', () => ({
    getExtendedPrice: (...a: unknown[]) => m.broker(...a),
}));
vi.mock('../../lib/data/live-price', () => ({
    fetchAftermarketTrade: (...a: unknown[]) => m.fmp(...a),
}));

let nextStart = 0;
/** 시험마다 다른 장을 써서 앞 시험의 캐시를 보지 않는다. */
const session = (kind: SessionWindow['kind']): SessionWindow => ({
    kind,
    start: nextStart++,
    end: 1e15,
});
const ask = async (kind: SessionWindow['kind'], broker = 'toss', window = session(kind)) => {
    const { extendedPrice } = await import('../_lib/extended-price');
    return extendedPrice('NVDA', broker, window);
};
/** 증권사마다의 답. 함수면 부른다(던지게 할 때). */
const answers = (by: Record<string, unknown>) =>
    m.broker.mockImplementation(async () => {
        const answer = by[currentBroker()!];
        if (answer === NOT_OFFERED) return undefined;
        return typeof answer === 'function' ? answer() : (answer ?? null);
    });
/** 그 장의 시세를 아예 주지 않는 증권사(메리츠의 프리장, 가상 계좌). */
const NOT_OFFERED = 'not offered';
const fail = (why: string) => () => {
    throw new Error(why);
};
const price = (value: number, at: number | null, volume: number | null = null) => ({
    price: value,
    at,
    volume,
});

beforeEach(() => {
    vi.resetAllMocks();
    process.env.BROKER = 'toss,meritz';
    m.fmp.mockResolvedValue(null);
});

describe('tradedPrice: 지금 거래되는 가격', () => {
    const at = async (utc: string) => {
        const { tradedPrice } = await import('../_lib/extended-price');
        return tradedPrice('NVDA', 'toss', 100, new Date(utc));
    };
    it('정규장이거나 닫혀 있으면 정규장 가격, 정규장 밖이면 그 장의 가격', async () => {
        answers({ toss: price(110, 1) });
        expect(await at('2026-12-22T17:00:00Z')).toBe(100);
        expect(await at('2026-12-26T17:00:00Z')).toBe(100);
        expect(m.broker).not.toHaveBeenCalled();
        expect(await at('2026-12-22T12:00:00Z')).toBe(110);
    });
    it('그 장의 체결이 없거나 못 읽으면 정규장 가격이다', async () => {
        answers({});
        expect(await at('2026-12-22T22:30:00Z')).toBe(100);
        answers({ toss: fail('403'), meritz: fail('점검') });
        m.fmp.mockRejectedValue(new Error('429'));
        expect(await at('2026-12-23T12:00:00Z')).toBe(100);
    });
});

describe('extendedPrice', () => {
    it('토스가 주면 토스의 가격에, 토스에 없는 거래량은 메리츠의 것을 붙인다', async () => {
        answers({ toss: price(135.2, 500), meritz: price(135.1, null, 9_000) });
        expect(await ask('day')).toEqual({ price: 135.2, at: 500, volume: 9_000, source: 'toss' });
    });

    it('토스가 주지 않으면(실패하거나 체결 없음) 메리츠의 것을 쓴다', async () => {
        for (const toss of [null, fail('403')]) {
            answers({ toss, meritz: price(135.1, null, 9_000) });
            expect(await ask('day')).toMatchObject({ price: 135.1, source: 'meritz' });
        }
    });

    it('체결 시각을 아는 것 가운데 가장 최근 것을 쓴다. 프리장과 애프터장은 FMP에도 묻는다', async () => {
        answers({ toss: price(10, 500), meritz: price(12, null, 7) });
        m.fmp.mockResolvedValue(price(11, 800));
        expect(await ask('after')).toEqual({ price: 11, at: 800, volume: 7, source: 'fmp' });
        // 데이장은 FMP에 없다.
        expect(await ask('day')).toMatchObject({ source: 'toss' });
        expect(m.fmp).toHaveBeenCalledTimes(1);
    });

    it('토스가 주지 않으면 FMP가 있어도 메리츠의 것이 먼저다. 증권사가 다 주지 않으면 FMP의 것을 쓴다', async () => {
        m.fmp.mockResolvedValue(price(11, 800));
        answers({ toss: fail('403'), meritz: price(12, null, 7) });
        expect(await ask('after')).toEqual({ price: 12, at: null, volume: 7, source: 'meritz' });
        answers({ toss: fail('403') });
        expect(await ask('after')).toMatchObject({ price: 11, source: 'fmp' });
    });

    it('worst: FMP는 이 장에 체결이 없다는데 메리츠만 가격을 주면 쓰지 않는다. 어제 애프터장의 것일 수 있다', async () => {
        answers({ meritz: price(12, null, 7) });
        expect(await ask('after')).toBeNull();
        // FMP가 답하지 못했으면 메리츠의 것이라도 쓴다.
        m.fmp.mockRejectedValue(new Error('429'));
        expect(await ask('after')).toMatchObject({ price: 12, source: 'meritz' });
    });

    it('시각을 아는 곳이 없으면 고른 계좌의 것이 먼저다', async () => {
        answers({ toss: price(10, null), meritz: price(12, null) });
        expect(await ask('day', 'toss')).toMatchObject({ source: 'toss' });
        expect(await ask('day', 'meritz')).toMatchObject({ source: 'meritz' });
    });

    it('아직 체결이 없으면 null, 아무도 답하지 못했으면 던진다', async () => {
        answers({ toss: null, meritz: fail('점검') });
        expect(await ask('day')).toBeNull();
        answers({ toss: fail('403'), meritz: fail('점검') });
        await expect(ask('day')).rejects.toThrow('403');
    });

    it('worst: 줄 수 있는 곳이 다 실패했으면 실패다. 그 장의 시세를 주지 않는 곳의 빈 답을 "체결 없음"으로 읽지 않는다', async () => {
        answers({ toss: fail('403'), meritz: NOT_OFFERED });
        m.fmp.mockRejectedValue(new Error('429'));
        await expect(ask('pre')).rejects.toThrow('403');
        // FMP가 체결이 없다고 답했으면 없는 것이다.
        m.fmp.mockResolvedValue(null);
        expect(await ask('pre')).toBeNull();
        // 줄 수 있는 곳이 하나도 없고 실패도 없으면 보여줄 것이 없을 뿐이다.
        answers({ toss: NOT_OFFERED, meritz: NOT_OFFERED });
        expect(await ask('day')).toBeNull();
    });

    it('worst: 멈춘 증권사를 끝까지 기다리지 않는다', async () => {
        vi.useFakeTimers();
        try {
            answers({ toss: () => new Promise(() => {}), meritz: price(135.1, null, 1) });
            const asked = ask('day');
            await vi.advanceTimersByTimeAsync(1500);
            expect(await asked).toMatchObject({ source: 'meritz' });
        } finally {
            vi.useRealTimers();
        }
    });

    it('3초 동안 같은 답을 돌려쓴다. 실패는 돌려쓰지 않는다', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            answers({ toss: price(10, 1) });
            const window = session('day');
            await ask('day', 'toss', window);
            await ask('day', 'toss', window);
            expect(m.broker).toHaveBeenCalledTimes(2); // 두 계좌에 한 번씩
            vi.advanceTimersByTime(3000);
            await ask('day', 'toss', window);
            expect(m.broker).toHaveBeenCalledTimes(4);

            const down = session('day');
            answers({ toss: fail('a'), meritz: fail('b') });
            await expect(ask('day', 'toss', down)).rejects.toThrow();
            answers({ toss: price(10, 1) });
            expect(await ask('day', 'toss', down)).toMatchObject({ price: 10 });
        } finally {
            vi.useRealTimers();
        }
    });
});
