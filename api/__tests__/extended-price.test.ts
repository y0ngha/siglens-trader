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
const ask = async (kind: SessionWindow['kind'], window = session(kind)) => {
    const { extendedPrice } = await import('../_lib/extended-price');
    return extendedPrice('NVDA', window);
};
/** 증권사마다의 답. 함수면 부른다(던지게 할 때). */
const answers = (by: Record<string, unknown>) =>
    m.broker.mockImplementation(async () => {
        const answer = by[currentBroker()!];
        if (answer === NOT_OFFERED) return undefined;
        return typeof answer === 'function' ? answer() : (answer ?? null);
    });
/** 시세를 아예 주지 않는 증권사(가상 계좌). */
const NOT_OFFERED = 'not offered';
const fail = (why: string) => () => {
    throw new Error(why);
};
const price = (value: number, at: number, volume: number | null = null) => ({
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
        return tradedPrice('NVDA', 100, new Date(utc));
    };
    it('정규장이면 정규장 가격, 정규장 밖이면 그 장의 가격', async () => {
        answers({ toss: price(110, 1) });
        expect(await at('2026-12-22T17:00:00Z')).toBe(100);
        expect(m.broker).not.toHaveBeenCalled();
        expect(await at('2026-12-22T12:00:00Z')).toBe(110);
    });
    it.each([
        ['주말', '2026-12-20T17:00:00Z', '2026-12-18T21:00', '2026-12-19T01:00'],
        [
            '성탄절: 조기 마감한 날의 애프터장',
            '2026-12-25T17:00:00Z',
            '2026-12-24T18:00',
            '2026-12-24T22:00',
        ],
    ])('모두 닫혀 있으면 마지막 애프터장의 가격이다: %s', async (_name, now, start, end) => {
        answers({ toss: price(110, 1) });
        expect(await at(now)).toBe(110);
        expect(m.broker.mock.calls[0]![1]).toEqual({
            kind: 'after',
            start: Date.parse(`${start}:00Z`),
            end: Date.parse(`${end}:00Z`),
        });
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
    it('가장 최근에 체결된 가격을 쓴다. 거래량은 주는 곳의 것을 붙인다', async () => {
        answers({ toss: price(135.2, 500), meritz: price(135.1, 460, 9_000) });
        expect(await ask('day')).toEqual({ price: 135.2, at: 500, volume: 9_000, source: 'toss' });
        answers({ toss: price(135.2, 500), meritz: price(135.4, 560) });
        expect(await ask('day')).toEqual({ price: 135.4, at: 560, volume: null, source: 'meritz' });
    });

    it('한 증권사가 주지 않으면(실패하거나 체결 없음) 다른 증권사의 것을 쓴다', async () => {
        for (const none of [null, fail('403')]) {
            answers({ toss: none, meritz: price(135.1, 460, 9_000) });
            expect(await ask('pre')).toMatchObject({ price: 135.1, source: 'meritz' });
            answers({ toss: price(135.2, 500), meritz: none });
            expect(await ask('pre')).toMatchObject({ price: 135.2, source: 'toss' });
        }
        expect(m.fmp).not.toHaveBeenCalled();
    });

    it('증권사가 체결이 없다고 답했으면 없는 것이다. FMP에 묻지 않는다', async () => {
        for (const toss of [null, fail('403')]) {
            answers({ toss, meritz: null });
            expect(await ask('after')).toBeNull();
        }
        expect(m.fmp).not.toHaveBeenCalled();
    });

    it('답한 증권사가 없을 때만 FMP에 묻는다. 데이장은 FMP에 없다', async () => {
        for (const meritz of [fail('점검'), NOT_OFFERED]) {
            answers({ toss: fail('403'), meritz });
            m.fmp.mockResolvedValue(price(11, 800));
            for (const kind of ['pre', 'after'] as const) {
                expect(await ask(kind)).toEqual({
                    price: 11,
                    at: 800,
                    volume: null,
                    source: 'fmp',
                });
            }
            m.fmp.mockResolvedValue(null);
            expect(await ask('pre')).toBeNull();
            m.fmp.mockClear();
            await expect(ask('day')).rejects.toThrow('403');
            expect(m.fmp).not.toHaveBeenCalled();
        }
    });

    it('worst: 아무도 답하지 못했으면 던진다. 시세를 주지 않는 곳의 빈 답을 "체결 없음"으로 읽지 않는다', async () => {
        answers({ toss: fail('403'), meritz: NOT_OFFERED });
        m.fmp.mockRejectedValue(new Error('429'));
        await expect(ask('pre')).rejects.toThrow('429');
        // 줄 수 있는 곳이 하나도 없고 실패도 없으면 보여줄 것이 없을 뿐이다.
        answers({ toss: NOT_OFFERED, meritz: NOT_OFFERED });
        expect(await ask('day')).toBeNull();
    });

    it('worst: 멈춘 증권사를 끝까지 기다리지 않는다', async () => {
        vi.useFakeTimers();
        try {
            answers({ toss: () => new Promise(() => {}), meritz: price(135.1, 460, 1) });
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
            await ask('day', window);
            await ask('day', window);
            expect(m.broker).toHaveBeenCalledTimes(2); // 두 계좌에 한 번씩
            vi.advanceTimersByTime(3000);
            await ask('day', window);
            expect(m.broker).toHaveBeenCalledTimes(4);

            const down = session('day');
            answers({ toss: fail('a'), meritz: fail('b') });
            await expect(ask('day', down)).rejects.toThrow();
            answers({ toss: price(10, 1) });
            expect(await ask('day', down)).toMatchObject({ price: 10 });
        } finally {
            vi.useRealTimers();
        }
    });
});
