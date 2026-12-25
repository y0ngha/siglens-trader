// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentBroker } from '../../lib/broker-context';

const m = vi.hoisted(() => ({ quote: vi.fn(), name: vi.fn(), fmp: vi.fn() }));
vi.mock('../../lib/trading/orders', () => ({
    getRegularQuote: (...a: unknown[]) => m.quote(currentBroker(), ...a),
    getStockName: (...a: unknown[]) => m.name(currentBroker(), ...a),
}));
vi.mock('../../lib/data/live-price', () => ({
    fetchLivePriceDetail: (...a: unknown[]) => m.fmp(...a),
}));

const load = () => import('../_lib/regular-quote');
const quote = (price: number) => ({
    price,
    previousClose: 100,
    open: 101,
    dayHigh: 103,
    dayLow: 99,
    volume: 5,
    at: 1,
});
/** 증권사마다의 답. 함수면 부른다. */
const answers = (mock: typeof m.quote, by: Record<string, unknown>) =>
    mock.mockImplementation(async (broker: string) => {
        const answer = by[broker];
        return typeof answer === 'function' ? answer() : (answer ?? null);
    });
const fail = () => {
    throw new Error('점검');
};
const asked = (mock: typeof m.quote) => mock.mock.calls.map(([broker]) => broker);

beforeEach(() => {
    vi.resetAllMocks();
    process.env.BROKER = 'meritz,toss';
    m.fmp.mockResolvedValue({ source: 'fmp_quote', price: 90, name: 'NVIDIA Corporation' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('regularQuote: 화면과 예약이 보는 시세', () => {
    const ask = async () => (await load()).regularQuote('NVDA');

    it('토스에 먼저 묻는다. 답하면 다른 데는 묻지 않는다', async () => {
        answers(m.quote, { toss: quote(102), meritz: quote(103) });
        expect(await ask()).toEqual({ source: 'toss', ...quote(102) });
        expect(asked(m.quote)).toEqual(['toss']);
        expect(m.fmp).not.toHaveBeenCalled();
    });

    it.each([
        ['없는 종목', null],
        ['실패', fail],
    ])('토스가 주지 못하면(%s) 메리츠, 그것도 안 되면 FMP다', async (_name, none) => {
        answers(m.quote, { toss: none, meritz: quote(103) });
        expect(await ask()).toMatchObject({ source: 'meritz', price: 103 });
        expect(m.fmp).not.toHaveBeenCalled();
        answers(m.quote, { toss: none, meritz: none });
        expect(await ask()).toMatchObject({ source: 'fmp_quote', price: 90 });
        expect(m.fmp).toHaveBeenCalledWith('NVDA', { log: false });
    });

    describe('답이 왔다고 끝내지 않는다', () => {
        // 2026-12-22(화) 12:00 ET. 정규장이 열려 있다.
        const now = new Date('2026-12-22T17:00:00Z');
        const today = (price: number, over = {}) => ({
            ...quote(price),
            at: now.getTime() - 5000,
            ...over,
        });
        /** 어제에 멈춘 시세: 어제 종가를 어제 마감 시각으로 준다. */
        const yesterdays = { ...quote(100), at: Date.parse('2026-12-21T21:00:00Z') };
        beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now }));
        afterEach(() => void vi.useRealTimers());

        it('worst: 토스가 어제에 멈췄으면 오늘 가격을 아는 메리츠의 것을 쓴다. 손절이 하루 종일 판단되지 않으면 안 된다', async () => {
            answers(m.quote, { toss: yesterdays, meritz: today(90) });
            expect(await ask()).toEqual({ source: 'meritz', ...today(90) });
            expect(m.fmp).not.toHaveBeenCalled();
        });

        it('worst: 두 증권사가 모두 어제의 것이면 FMP에 묻는다', async () => {
            answers(m.quote, { toss: yesterdays, meritz: yesterdays });
            m.fmp.mockResolvedValue({ source: 'fmp_quote', ...today(91) });
            expect(await ask()).toMatchObject({ source: 'fmp_quote', price: 91 });
        });

        it('어디에도 오늘 체결이 없으면 어제의 것을 준다. 먼저 물은 곳의 것이다', async () => {
            answers(m.quote, { toss: yesterdays, meritz: { ...yesterdays, price: 99 } });
            m.fmp.mockResolvedValue({ source: 'fmp_quote', ...yesterdays, price: 98 });
            expect(await ask()).toEqual({ source: 'toss', ...yesterdays });
            m.fmp.mockResolvedValue({ source: 'fmp_quote', price: null, reason: '429' });
            expect(await ask()).toEqual({ source: 'toss', ...yesterdays });
        });

        it.each([['시가', 'open'] as const, ['전일 종가', 'previousClose'] as const])(
            '%s가 빠졌으면 다음 곳에 마저 묻는다. 거기에 %s의 기준 %가 걸려 있을 수 있다',
            async (_name, missing) => {
                answers(m.quote, { toss: today(90, { [missing]: null }), meritz: today(89) });
                expect(await ask()).toEqual({ source: 'meritz', ...today(89) });
            },
        );

        it('빠진 것이 있어도 오늘 가격이 어제의 온전한 답보다 낫다', async () => {
            const partial = today(90, { open: null });
            answers(m.quote, { toss: yesterdays, meritz: partial });
            m.fmp.mockResolvedValue({ source: 'fmp_quote', ...yesterdays });
            expect(await ask()).toEqual({ source: 'meritz', ...partial });
            answers(m.quote, { toss: partial, meritz: yesterdays });
            expect(await ask()).toEqual({ source: 'toss', ...partial });
        });

        it('장이 닫혀 있으면 마지막 장의 것이 온전한 답이다. 더 묻지 않는다', async () => {
            vi.setSystemTime(new Date('2026-12-22T22:00:00Z'));
            answers(m.quote, { toss: today(90), meritz: today(89) });
            expect(await ask()).toMatchObject({ source: 'toss' });
            expect(asked(m.quote)).toEqual(['toss']);
        });
    });

    it('어디서도 못 읽으면 가격이 null이다. 던지지 않는다', async () => {
        answers(m.quote, { toss: fail, meritz: fail });
        m.fmp.mockResolvedValue({ source: 'fmp_quote', price: null, reason: 'request_failed' });
        expect(await ask()).toMatchObject({ price: null });
    });

    it('worst: 멈춘 증권사를 끝까지 기다리지 않는다', async () => {
        vi.useFakeTimers();
        try {
            answers(m.quote, { toss: () => new Promise(() => {}), meritz: quote(103) });
            const pending = ask();
            await vi.advanceTimersByTimeAsync(1500);
            expect(await pending).toMatchObject({ source: 'meritz' });
        } finally {
            vi.useRealTimers();
        }
    });

    it('시세를 주지 않는 계좌(가상 계좌)뿐이면 FMP다', async () => {
        process.env.BROKER = 'paper';
        answers(m.quote, {});
        expect(await ask()).toMatchObject({ source: 'fmp_quote' });
    });
});

describe('botQuote: 봇이 보는 시세', () => {
    const ask = async () => (await load()).botQuote('NVDA');

    it('FMP가 먼저다. 읽었으면 증권사에 묻지 않는다', async () => {
        answers(m.quote, { toss: quote(102) });
        expect(await ask()).toMatchObject({ source: 'fmp_quote', price: 90 });
        expect(m.quote).not.toHaveBeenCalled();
    });

    it('FMP가 못 주면 증권사의 것으로 메운다. 전일 종가와 시각도 같이 온다', async () => {
        m.fmp.mockResolvedValue({ source: 'fmp_quote', price: null, reason: 'request_failed' });
        answers(m.quote, { toss: fail, meritz: quote(103) });
        expect(await ask()).toEqual({ source: 'meritz', ...quote(103) });
    });

    it('worst: 증권사의 시세가 어제에 멈춰 있으면 메우지 않는다. 봇이 어제 종가를 오늘 종가로 읽으면 안 된다', async () => {
        vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T17:00:00Z') });
        try {
            const failed = { source: 'fmp_quote', price: null, reason: 'request_failed' };
            m.fmp.mockResolvedValue(failed);
            const yesterdays = { ...quote(100), at: Date.parse('2026-12-21T21:00:00Z') };
            answers(m.quote, { toss: yesterdays, meritz: yesterdays });
            expect(await ask()).toEqual(failed);
            answers(m.quote, { toss: yesterdays, meritz: { ...quote(90), at: Date.now() } });
            expect(await ask()).toMatchObject({ source: 'meritz', price: 90 });
        } finally {
            vi.useRealTimers();
        }
    });

    it('worst: 증권사도 못 주면 FMP가 왜 실패했는지를 남긴다', async () => {
        const failed = { source: 'fmp_quote', price: null, reason: 'request_failed', error: '429' };
        m.fmp.mockResolvedValue(failed);
        answers(m.quote, { toss: fail });
        expect(await ask()).toEqual(failed);
    });
});

describe('stockName: 종목 이름', () => {
    // 한 번 알면 기억하므로 시험마다 다른 종목을 묻는다.
    const ask = async (symbol: string) => (await load()).stockName(symbol);

    it('토스, 메리츠, FMP의 차례다. 한 번 알면 다시 묻지 않는다', async () => {
        answers(m.name, { toss: '엔비디아', meritz: '엔비디아 보통주' });
        expect(await ask('NVDA')).toBe('엔비디아');
        expect(await ask('NVDA')).toBe('엔비디아');
        expect(asked(m.name)).toEqual(['toss']);
        answers(m.name, { toss: fail, meritz: '애플' });
        expect(await ask('AAPL')).toBe('애플');
        answers(m.name, {});
        expect(await ask('LAES')).toBe('NVIDIA Corporation');
    });

    it('모르면 null이고, 다음에 다시 묻는다', async () => {
        answers(m.name, { toss: fail });
        m.fmp.mockResolvedValue({ source: 'fmp_quote', price: null });
        expect(await ask('AMD')).toBeNull();
        answers(m.name, { toss: '에이엠디' });
        expect(await ask('AMD')).toBe('에이엠디');
    });
});
