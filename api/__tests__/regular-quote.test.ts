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
// 2026-12-22(화) 12:00 ET. 정규장이 열려 있다.
const NOW = Date.parse('2026-12-22T17:00:00Z');
const MINUTE = 60_000;
/** 5초 전에 체결된 온전한 시세. */
const quote = (price: number, over = {}) => ({
    price,
    previousClose: 100,
    open: 101,
    dayHigh: 103,
    dayLow: 99,
    volume: 5,
    at: NOW - 5000,
    ...over,
});
/** 어제에 멈춘 시세: 어제 종가를 어제 마감 시각으로 준다. */
const yesterdays = quote(100, { at: Date.parse('2026-12-21T21:00:00Z') });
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
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    vi.resetAllMocks();
    process.env.BROKER = 'meritz,toss';
    m.fmp.mockResolvedValue({ source: 'fmp_quote', price: 90, name: 'NVIDIA Corporation' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => void vi.useRealTimers());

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

    describe('답이 왔다고 끝내지 않는다. 한 곳의 시세가 멈췄다고 손절이 나가지 않으면 안 된다', () => {
        const fmp = (price: number, over = {}) =>
            m.fmp.mockResolvedValue({ source: 'fmp_quote', ...quote(price, over) });
        const ago = (minutes: number) => ({ at: NOW - minutes * MINUTE });

        it.each([
            ['어제', yesterdays],
            ['오늘 11:00', quote(99, ago(60))],
        ])('worst: 토스가 %s에 멈췄으면 메리츠의 지금 가격이다', async (_name, stuck) => {
            answers(m.quote, { toss: stuck, meritz: quote(90, ago(2)) });
            expect(await ask()).toEqual({ source: 'meritz', ...quote(90, ago(2)) });
            expect(m.fmp).not.toHaveBeenCalled();
        });

        it('worst: 두 증권사가 모두 멈췄으면 FMP다', async () => {
            answers(m.quote, { toss: yesterdays, meritz: yesterdays });
            fmp(91);
            expect(await ask()).toMatchObject({ source: 'fmp_quote', price: 91 });
            answers(m.quote, { toss: quote(99, ago(60)), meritz: quote(98, ago(20)) });
            expect(await ask()).toMatchObject({ source: 'fmp_quote', price: 91 });
        });

        it('어느 곳에도 더 최근의 체결이 없으면 가장 최근 것이다', async () => {
            answers(m.quote, { toss: quote(99, ago(60)), meritz: quote(98, ago(20)) });
            fmp(97, ago(45));
            expect(await ask()).toMatchObject({ source: 'meritz', price: 98 });
            m.fmp.mockResolvedValue({ source: 'fmp_quote', price: null, reason: '429' });
            expect(await ask()).toMatchObject({ source: 'meritz', price: 98 });
        });

        it('두 증권사가 오늘의 같은 체결을 말하면 한산한 종목이다. FMP에는 묻지 않는다', async () => {
            answers(m.quote, { toss: quote(99, ago(30)), meritz: quote(99, ago(31)) });
            expect(await ask()).toMatchObject({ source: 'toss', price: 99 });
            expect(m.fmp).not.toHaveBeenCalled();
        });

        it('오늘 체결이 아직 어디에도 없으면 어제의 것을 준다. 먼저 물은 곳의 것이다', async () => {
            answers(m.quote, { toss: yesterdays, meritz: { ...yesterdays, price: 99 } });
            m.fmp.mockResolvedValue({ source: 'fmp_quote', ...yesterdays, price: 98 });
            expect(await ask()).toEqual({ source: 'toss', ...yesterdays });
        });

        it.each([['시가', 'open'] as const, ['전일 종가', 'previousClose'] as const])(
            '%s가 빠졌으면 다음 곳에 마저 물어 채운다. 거기에 그것이 기준인 %가 걸려 있을 수 있다. 가격은 더 최근 것이다',
            async (_name, missing) => {
                for (const at of [ago(1), ago(4)]) {
                    answers(m.quote, {
                        toss: quote(90, { [missing]: null }),
                        meritz: quote(89, at),
                    });
                    expect(await ask()).toMatchObject({
                        source: 'toss',
                        price: 90,
                        open: 101,
                        previousClose: 100,
                    });
                }
                expect(m.fmp).not.toHaveBeenCalled();
            },
        );

        it('채운 시가는 그날의 고가와 저가 안에 있다. 지금 가격까지 넓힌다', async () => {
            const bare = { open: null, dayHigh: null, dayLow: null, volume: null };
            answers(m.quote, { toss: quote(90, bare), meritz: quote(89, ago(3)) });
            expect(await ask()).toMatchObject({ price: 90, open: 101, dayHigh: 103, dayLow: 90 });
            answers(m.quote, { toss: quote(120, bare), meritz: quote(89, ago(3)) });
            expect(await ask()).toMatchObject({ dayHigh: 120, dayLow: 99 });
        });

        it('worst: 어제의 답으로는 채우지 않는다. 어제 답의 전일 종가는 그저께의 것이다', async () => {
            const bare = quote(90, { open: null, previousClose: null });
            answers(m.quote, { toss: yesterdays, meritz: bare });
            m.fmp.mockResolvedValue({ source: 'fmp_quote', price: null });
            expect(await ask()).toEqual({ source: 'meritz', ...bare });
            answers(m.quote, { toss: bare, meritz: yesterdays });
            expect(await ask()).toEqual({ source: 'toss', ...bare });
        });

        it('worst: 빠진 것이 있어도 지금 가격이 묵은 온전한 답보다 낫다. 빠진 것은 거기서 채운다', async () => {
            const partial = quote(90, { open: null, previousClose: null });
            const old = quote(99, ago(60));
            answers(m.quote, { toss: old, meritz: partial });
            expect(await ask()).toMatchObject({ source: 'meritz', price: 90, previousClose: 100 });
            answers(m.quote, { toss: partial, meritz: old });
            expect(await ask()).toMatchObject({ source: 'toss', price: 90, previousClose: 100 });
            expect(m.fmp).not.toHaveBeenCalled();
        });

        it('시각을 모르는 답으로 아는 답을 덮지 않는다', async () => {
            answers(m.quote, { toss: quote(99, ago(60)) });
            fmp(50, { at: null });
            expect(await ask()).toMatchObject({ source: 'toss', price: 99 });
        });

        it('장이 닫혀 있으면 마지막 장의 것이 온전한 답이다. 더 묻지 않는다', async () => {
            vi.setSystemTime(NOW + 300 * MINUTE);
            answers(m.quote, { toss: quote(90), meritz: quote(89) });
            expect(await ask()).toMatchObject({ source: 'toss' });
            expect(asked(m.quote)).toEqual(['toss']);
            // 마지막 장의 종가다. 어느 곳의 시각이 더 늦은지는 뜻이 없다.
            for (const at of [ago(30), ago(-30)]) {
                answers(m.quote, { toss: quote(90, { open: null }), meritz: quote(89, at) });
                expect(await ask()).toMatchObject({ source: 'toss', price: 90, open: 101 });
            }
            expect(m.fmp).not.toHaveBeenCalled();
        });
    });

    it('어디서도 못 읽으면 가격이 null이다. 던지지 않는다', async () => {
        answers(m.quote, { toss: fail, meritz: fail });
        m.fmp.mockResolvedValue({ source: 'fmp_quote', price: null, reason: 'request_failed' });
        expect(await ask()).toMatchObject({ price: null });
    });

    it('worst: 멈춘 증권사를 끝까지 기다리지 않는다', async () => {
        vi.useFakeTimers({ now: NOW });
        answers(m.quote, { toss: () => new Promise(() => {}), meritz: quote(103) });
        const pending = ask();
        await vi.advanceTimersByTimeAsync(1500);
        expect(await pending).toMatchObject({ source: 'meritz' });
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

    it.each([
        ['어제에 멈췄다: 어제 종가를 오늘 종가로 읽는다', yesterdays, 90],
        ['오늘 아침에 멈췄다', quote(99, { at: NOW - 60 * MINUTE }), 90],
        [
            '전일 종가가 없다: 오늘의 손실을 산 값에서부터 센다',
            quote(99, { previousClose: null }),
            99,
        ],
        ['오늘 봉이 없다: 고가와 저가를 모른다', quote(99, { open: null }), 99],
    ])('worst: 온전하지 않은 답으로는 메우지 않는다. %s', async (_name, bad, price) => {
        const failed = { source: 'fmp_quote', price: null, reason: 'request_failed' };
        m.fmp.mockResolvedValue(failed);
        answers(m.quote, { toss: bad, meritz: bad });
        expect(await ask()).toEqual(failed);
        // 다른 곳에서 채워 온전해졌으면 쓴다.
        answers(m.quote, { toss: bad, meritz: quote(90) });
        expect(await ask()).toMatchObject({ price, open: 101, previousClose: 100 });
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
