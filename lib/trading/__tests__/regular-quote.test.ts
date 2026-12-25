import { afterEach, describe, expect, it, vi } from 'vitest';
import { readRegularQuote, regularQuoteOf, type DailyBar } from '../regular-quote';

const bar = (date: string, close: number, over: Partial<DailyBar> = {}): DailyBar => ({
    date,
    open: close - 1,
    high: close + 2,
    low: close - 2,
    close,
    volume: 1000,
    ...over,
});
const at = (iso: string) => Date.parse(iso);

describe('regularQuoteOf', () => {
    // 2026-12-22(화) 12:00 ET.
    const midday = new Date('2026-12-22T17:00:00Z');
    const bars = [bar('2026-12-22', 110), bar('2026-12-21', 100), bar('2026-12-18', 90)];

    it('장중이면 마지막 체결의 가격과 시각에, 오늘 봉의 시가 · 고가 · 저가 · 거래량과 어제 종가를 붙인다', () => {
        const trade = { price: 111, at: at('2026-12-22T16:59:58Z') };
        expect(regularQuoteOf(bars, trade, midday)).toEqual({
            price: 111,
            previousClose: 100,
            open: 109,
            dayHigh: 112,
            dayLow: 108,
            volume: 1000,
            at: trade.at,
        });
    });

    it('봉이 체결보다 늦으면 고가와 저가를 체결까지 넓힌다', () => {
        const quote = (price: number) =>
            regularQuoteOf(bars, { price, at: midday.getTime() }, midday);
        expect(quote(115)).toMatchObject({ dayHigh: 115, dayLow: 108 });
        expect(quote(105)).toMatchObject({ dayHigh: 112, dayLow: 105 });
    });

    it('오늘 봉이 아직이면 가격과 어제 종가만 준다. 어제의 시가를 오늘 것이라고 하지 않는다', () => {
        const trade = { price: 111, at: midday.getTime() };
        expect(regularQuoteOf(bars.slice(1), trade, midday)).toMatchObject({
            price: 111,
            previousClose: 100,
            open: null,
            dayHigh: null,
            volume: null,
        });
    });

    it('장중인데 오늘 체결이 없으면 어제 장의 것을 어제 마감 시각으로 준다. 오늘 봉이 먼저 생겨 있어도 그렇다', () => {
        for (const rows of [bars, bars.slice(1)]) {
            expect(regularQuoteOf(rows, null, midday)).toMatchObject({
                price: 100,
                previousClose: 90,
                at: at('2026-12-21T21:00:00Z'),
            });
        }
    });

    it.each([
        ['마감 직후', '2026-12-22T21:00:05Z', 110, 100],
        ['다음 날 데이장', '2026-12-23T02:00:00Z', 110, 100],
        ['다음 날 프리장', '2026-12-23T12:00:00Z', 110, 100],
    ])('%s에는 끝난 장의 종가와 그 앞날의 종가다', (_name, now, price, previousClose) => {
        const next = bar('2026-12-23', 500);
        // 다음 장의 봉이 데이장에 먼저 생겨도 끝난 장의 것을 쓴다.
        expect(regularQuoteOf([next, ...bars], null, new Date(now))).toMatchObject({
            price,
            previousClose,
            at: at('2026-12-22T21:00:00Z'),
        });
    });

    it('조기 마감한 뒤의 주말에도 그 장의 마감 시각이다', () => {
        const rows = [bar('2026-12-24', 38.09), bar('2026-12-23', 38.64)];
        expect(regularQuoteOf(rows, null, new Date('2026-12-27T05:00:00Z'))).toMatchObject({
            price: 38.09,
            previousClose: 38.64,
            at: at('2026-12-24T18:00:00Z'),
        });
    });

    it('worst: 마지막 장의 봉이 없으면 null이다. 하루 묵은 종가를 마지막 종가라고 하지 않는다', () => {
        const evening = new Date('2026-12-22T23:00:00Z');
        expect(regularQuoteOf(bars.slice(1), null, evening)).toBeNull();
        expect(regularQuoteOf([], null, evening)).toBeNull();
        expect(regularQuoteOf([bar('2026-12-22', 110, { close: null })], null, evening)).toBeNull();
    });

    it('worst: 앞 거래일의 봉이 빠졌으면 전일 종가를 모른다. 그저께 종가를 어제 것이라고 하지 않는다', () => {
        const trade = { price: 111, at: midday.getTime() };
        const rows = [bar('2026-12-22', 110), bar('2026-12-18', 90)];
        expect(regularQuoteOf(rows, trade, midday)?.previousClose).toBeNull();
    });

    it('edge: 봉에 빈 칸이 있으면 그 칸만 null이다', () => {
        const rows = [bar('2026-12-22', 110, { high: null, low: null, volume: null })];
        expect(regularQuoteOf(rows, { price: 111, at: midday.getTime() }, midday)).toMatchObject({
            price: 111,
            open: 109,
            dayHigh: null,
            dayLow: null,
            volume: null,
        });
    });
});

describe('readRegularQuote: 봉과 오늘의 체결을 함께 읽는다', () => {
    const midday = new Date('2026-12-22T17:00:00Z');
    const bars = [bar('2026-12-22', 110), bar('2026-12-21', 100), bar('2026-12-18', 90)];
    const trade = { price: 111, volume: null, at: at('2026-12-22T16:59:58Z') };
    const down = async () => {
        throw new Error('429');
    };
    afterEach(() => void vi.useRealTimers());
    const now = (date: Date) => vi.useFakeTimers({ toFake: ['Date'], now: date });

    it('장중이면 체결의 가격에 봉의 시가와 전일 종가를 붙인다', async () => {
        now(midday);
        const readTrade = vi.fn(async () => trade);
        expect(await readRegularQuote(async () => bars, readTrade)).toMatchObject({
            price: 111,
            open: 109,
            previousClose: 100,
        });
        expect(readTrade).toHaveBeenCalledWith(expect.objectContaining({ kind: 'regular' }));
    });

    it('장이 닫혀 있으면 체결을 묻지 않는다', async () => {
        now(new Date('2026-12-25T05:00:00Z'));
        const readTrade = vi.fn(async () => trade);
        const rows = [bar('2026-12-24', 38), bar('2026-12-23', 39)];
        expect(await readRegularQuote(async () => rows, readTrade)).toMatchObject({ price: 38 });
        expect(readTrade).not.toHaveBeenCalled();
    });

    it('worst: 봉을 못 읽어도 오늘 체결은 준다. 손절은 그것만 있으면 된다', async () => {
        now(midday);
        expect(await readRegularQuote(down, async () => trade)).toMatchObject({
            price: 111,
            at: trade.at,
            open: null,
            previousClose: null,
        });
    });

    it('worst: 봉이 오지 않아도 오래 기다리지 않는다. 증권사 하나를 기다리는 1.5초를 봉이 다 쓰면 체결까지 버려진다', async () => {
        vi.useFakeTimers({ now: midday });
        const read = readRegularQuote(
            () => new Promise(() => {}),
            async () => trade,
        );
        await vi.advanceTimersByTimeAsync(1200);
        expect(await read).toMatchObject({ price: 111, previousClose: null });
        // 봉이 바로 왔으면 기다리던 시계를 남기지 않는다.
        await readRegularQuote(
            async () => bars,
            async () => trade,
        );
        expect(vi.getTimerCount()).toBe(0);
    });

    it('worst: 체결이 늦게 왔으면 봉은 남은 만큼만 기다린다. 처음부터 1.2초다', async () => {
        vi.useFakeTimers({ now: midday });
        const slow = () => new Promise<typeof trade>((ok) => setTimeout(() => ok(trade), 1100));
        let answer: unknown;
        void readRegularQuote(() => new Promise(() => {}), slow).then((q) => (answer = q));
        await vi.advanceTimersByTimeAsync(1199);
        expect(answer).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(answer).toMatchObject({ price: 111 });
    });

    it('체결을 못 읽었거나, 오늘 체결이 없는데 봉까지 못 읽었으면 던진다', async () => {
        now(midday);
        await expect(readRegularQuote(async () => bars, down)).rejects.toThrow('429');
        await expect(readRegularQuote(down, down)).rejects.toThrow('429');
        await expect(readRegularQuote(down, async () => null)).rejects.toThrow('429');
        now(new Date('2026-12-25T05:00:00Z'));
        await expect(readRegularQuote(down, down)).rejects.toThrow('429');
    });
});
