import { describe, expect, it } from 'vitest';
import type { Quote } from '../api';
import { isClosing, planOrder, planSpecial } from '../order-plan';
import { readPrice, type PriceReading, type Side } from '../trade';

const NOW = new Date(2026, 11, 23, 20, 0).getTime();
const quote = (over: Partial<Quote> = {}): Quote => ({
    symbol: 'NVDA',
    price: 100,
    previousClose: 99,
    change: 1,
    changePct: 1,
    open: 99,
    dayHigh: 101,
    dayLow: 98,
    marketOpen: true,
    session: 'regular',
    opensAt: new Date(2026, 11, 23, 23, 30).toISOString(),
    ...over,
});
const PRE = quote({ marketOpen: false, session: 'pre' });
const DAY = quote({ marketOpen: false, session: 'day' });
/** 성탄절 연휴. 다음에 열리는 것은 28일 10:00의 데이장이고, 정규장은 그날 밤이다. */
const CLOSED = quote({
    marketOpen: false,
    session: 'closed',
    tradesAt: new Date(2026, 11, 28, 10, 0).toISOString(),
    opensAt: new Date(2026, 11, 28, 23, 30).toISOString(),
});
const make = (over: Partial<Parameters<typeof planOrder>[0]> = {}) => {
    const input = {
        broker: 'meritz',
        side: 'sell' as Side,
        kind: 'limit' as const,
        at: 0,
        days: 1,
        quote: quote(),
        price: 100,
        now: NOW,
        ...over,
    };
    // 화면처럼, 따로 정하지 않았으면 적은 때의 시세로 읽는다.
    const reads = over.reads ?? readPrice(input.side, input.at, input.price) ?? 'limit';
    return planOrder({ ...input, reads });
};
const said = ({ name, text }: { name: string; text: string }) => `${name} ${text}`.trim();

describe('planOrder: 적은 가격이 무엇을 하는지 정한다', () => {
    it.each([
        // 매도
        ['sell', 110, 1, '익절 메리츠에 지정가로 걸립니다', null, '매도'],
        ['sell', 110, 30, '익절 메리츠에 지정가로 걸립니다', 'price_gte', '익절 걸기'],
        ['sell', 100, 1, '지금 지정가로 팝니다', null, '매도'],
        ['sell', 100, 30, '지금 지정가로 팝니다', 'price_gte', '매도 걸기'],
        ['sell', 99.5, 1, '지금 지정가로 팝니다', null, '매도'],
        ['sell', 99, 1, '지금 지정가로 팝니다', null, '매도'],
        ['sell', 98.99, 1, '손절 $98.99까지 내리면 시장가로 팝니다', 'price_lte', '손절 걸기'],
        ['sell', 90, 30, '손절 $90.00까지 내리면 시장가로 팝니다', 'price_lte', '손절 걸기'],
        // 매수는 반대다
        ['buy', 90, 1, '저가 매수 메리츠에 지정가로 걸립니다', null, '매수'],
        ['buy', 90, 30, '저가 매수 메리츠에 지정가로 걸립니다', 'price_lte', '매수 걸기'],
        ['buy', 101, 1, '지금 지정가로 삽니다', null, '매수'],
        ['buy', 101, 30, '지금 지정가로 삽니다', 'price_lte', '매수 걸기'],
        [
            'buy',
            110,
            1,
            '돌파 매수 $110.00까지 오르면 시장가로 삽니다',
            'price_gte',
            '돌파 매수 걸기',
        ],
    ] as const)(
        '정규장, 현재가 $100: %s $%d, %d일 → %s',
        (side, at, days, text, condition, action) => {
            const plan = make({ side, at, days });
            expect(said(plan)).toBe(text);
            expect(plan.reservation).toEqual(condition && { condition, triggerPrice: at });
            expect(plan.validDays).toBe(condition ? days : undefined);
            expect([plan.action, plan.problem]).toEqual([action, null]);
            // 30일이어도 지금 나가는 것은 지금 나가는 것이다.
            expect(plan.isNow).toBe(text.startsWith('지금'));
        },
    );

    it('지정가는 프리장, 데이장, 애프터장에서도 지금 낸다. 30일이어도 정규장을 기다리지 않는다', () => {
        for (const now of [PRE, DAY, { ...PRE, session: 'after' as const }]) {
            for (const days of [1, 30]) {
                const waits = make({ at: 110, days, quote: now });
                expect(said(waits)).toBe('익절 메리츠에 지정가로 걸립니다');
                expect(waits.isNow).toBe(false);
                const near = make({ at: 100, days, quote: now });
                expect([said(near), near.isNow]).toEqual(['지금 지정가로 팝니다', true]);
                expect(near.reservation).toEqual(
                    days === 1 ? null : { condition: 'price_gte', triggerPrice: 100 },
                );
            }
        }
    });

    it('장이 모두 닫혀 있으면 증권사가 받지 않는다. 앱이 맡아 두었다가 정규장이 아니라 다음에 열리는 데이장에 낸다', () => {
        const waits = make({ at: 110, quote: CLOSED });
        expect(said(waits)).toBe('익절 12. 28. 10:01에 메리츠에 지정가로 걸립니다');
        expect(waits).toMatchObject({
            reservation: { condition: 'price_gte', triggerPrice: 110 },
            validDays: 1,
            action: '익절 걸기',
        });
        // 지금 가격에 내려던 것도 같은 지정가다. 손절(price_lte)로 걸면 열리자마자 시장가로 나간다.
        const atOnce = make({ at: 99.5, days: 30, quote: CLOSED });
        expect(said(atOnce)).toBe('12. 28. 10:01에 지정가로 팝니다');
        expect(atOnce).toMatchObject({
            reservation: { condition: 'price_gte', triggerPrice: 99.5 },
            validDays: 30,
            action: '매도 예약',
            isNow: false,
        });
        // 언제 열리는지 모르면 시각을 지어내지 않는다.
        const unknown = make({ at: 99.5, quote: { ...CLOSED, tradesAt: undefined } });
        expect(said(unknown)).toBe('장이 열리면 지정가로 팝니다');
    });

    it.each([
        ['정규장', quote(), '지금 시장가로 팝니다', null, '매도'],
        // 시장가는 정규장에서만 받는다. 데이장이 먼저 열려도 정규장을 기다린다.
        ['프리장', PRE, '23:31에 시장가로 팝니다', { condition: 'at_open' }, '매도 예약'],
        ['휴장', CLOSED, '12. 28. 23:31에 시장가로 팝니다', { condition: 'at_open' }, '매도 예약'],
        [
            '언제 여는지 모른다',
            { ...CLOSED, opensAt: undefined },
            '장이 열리면 시장가로 팝니다',
            { condition: 'at_open' },
            '매도 예약',
        ],
    ] as const)('시장가, %s', (_name, now, text, reservation, action) => {
        const plan = make({ kind: 'market', quote: now });
        expect(said(plan)).toBe(text);
        expect([plan.reservation, plan.action, plan.problem]).toEqual([reservation, action, null]);
        expect(plan.isNow).toBe(reservation === null);
    });

    it('worst: 장이 막 열렸는데 시세가 아직 개장 전의 것이면 잠깐 막는다. "장 시작"으로 걸면 하루 뒤에 나간다', () => {
        const opens = Date.parse(PRE.opensAt!);
        const at = (now: number) => make({ kind: 'market', quote: PRE, now });
        expect(at(opens - 1).problem).toBeNull();
        expect(at(opens).problem).toBe('장이 열렸습니다. 시세를 다시 읽고 있습니다');
        // 지정가 예약은 그 장에 그대로 나간다. 막지 않는다.
        expect(make({ at: 110, days: 30, quote: PRE, now: opens }).problem).toBeNull();
    });

    it('현재가를 지나친 가격은 한 번에 다르게 읽을 수 있다. 기다리는 쪽이면 읽을 길이 하나뿐이다', () => {
        expect(make({ at: 99.5 }).flip).toEqual({ to: 'stop', text: '$99.50까지 내리면 팔기' });
        expect(make({ at: 90 }).flip).toEqual({ to: 'limit', text: '지금 지정가로 팔기' });
        expect(make({ side: 'buy', at: 100.5 }).flip).toEqual({
            to: 'stop',
            text: '$100.50까지 오르면 사기',
        });
        expect(make({ side: 'buy', at: 110 }).flip).toMatchObject({ text: '지금 지정가로 사기' });
        expect([make({ at: 110 }).flip, make({ at: 100 }).flip]).toEqual([null, null]);
        // 장이 닫혀 있으면 바꿔도 지금 나가지 않는다.
        expect(make({ at: 90, quote: CLOSED }).flip).toMatchObject({ text: '지정가로 팔기' });
    });

    it.each([
        ['sell', 95, 94],
        ['sell', 95, 95],
        ['buy', 105, 106],
    ] as const)(
        'worst: 걸기 전에 시세가 %s $%d를 지나치면($%d) 막는다. 반대로 읽어 익절로 걸면 팔아야 할 때 팔리지 않는다',
        (side, at, price) => {
            const plan = make({ side, at, price, reads: 'stop' });
            expect(plan.problem).toBe(
                side === 'sell'
                    ? '손절은 현재가보다 낮아야 합니다'
                    : '돌파 매수는 현재가보다 높아야 합니다',
            );
            expect(plan.flip).toMatchObject({
                to: 'limit',
                text: side === 'sell' ? '지정가로 팔기' : '지정가로 사기',
            });
        },
    );

    it.each([
        ['sell', 30, 'price_gte'],
        ['buy', 30, 'price_lte'],
        ['sell', 1, null],
        ['buy', 1, null],
    ] as const)(
        'worst: 시세가 어디로 움직여도 %s 지정가 %d일은 같은 것이 나간다. 확인한 30일이 당일 주문이 되면 안 된다',
        (side, days, condition) => {
            for (const now of [quote(), PRE]) {
                for (const price of [50, 99, 99.95, 100, 100.05, 101, 200]) {
                    const plan = make({ side, days, at: 100, price, reads: 'limit', quote: now });
                    expect([plan.reservation, plan.validDays, plan.problem]).toEqual([
                        condition && { condition, triggerPrice: 100 },
                        condition ? days : undefined,
                        null,
                    ]);
                }
            }
        },
    );

    it('worst: 시세를 몰라도 지정가는 적은 그대로 나가고, 그렇다고 말한다. 기간과 장을 가리지 않는다', () => {
        const none = { quote: undefined, price: null };
        const plan = make({ at: 90, ...none });
        expect(said(plan)).toBe('지금 시세를 모른 채 지정가로 팝니다');
        expect(plan).toMatchObject({ reservation: null, flip: null, problem: null });
        expect(make({ kind: 'market', ...none }).problem).toContain('시세를 읽지 못했습니다');
        // 30일로 고른 것을 당일 주문으로 바꿔 내지 않는다.
        expect(make({ at: 90, ...none, days: 30 })).toMatchObject({
            reservation: { condition: 'price_gte', triggerPrice: 90 },
            validDays: 30,
            problem: null,
        });
        const asleep = make({ at: 90, ...none, quote: CLOSED });
        expect(said(asleep)).toBe('12. 28. 10:01에 시세를 모른 채 지정가로 팝니다');
        expect(asleep).toMatchObject({ validDays: 1, problem: null });
        // 시세를 잃은 손절은 이미 지났는지 알 수 없다.
        const stop = make({ at: 90, ...none, reads: 'stop' });
        expect(stop.problem).toBe('시세를 읽지 못해 걸 수 없습니다');
        expect(stop.reservation).not.toBeNull();
    });

    it('가격을 적지 않았으면 그렇다고 한다', () => {
        expect(make().problem).toBe('가격을 입력하세요');
    });

    it('현재가 바로 옆에서는 시세가 한 칸 오가도 말이 바뀌지 않는다', () => {
        const names = [99.95, 100, 100.05].map(
            (price) => make({ at: 100, price, reads: 'limit' }).name,
        );
        expect(names).toEqual(['지금', '지금', '지금']);
        expect(make({ at: 100, price: 99.8, reads: 'limit' }).name).toBe('익절');
    });
});

describe('planSpecial: 가격 하나로 정할 수 없는 예약이 하는 일', () => {
    const special = (over: Partial<Parameters<typeof planSpecial>[0]> = {}) =>
        planSpecial({
            broker: 'meritz',
            side: 'sell',
            special: 'prev_close',
            condition: 'price_gte',
            days: 1,
            quote: quote(),
            now: NOW,
            ...over,
        });
    const OPEN = quote({ opensAt: new Date(2026, 11, 24, 23, 30).toISOString() });

    it.each([
        // 정규장이 아니면 오늘 밤 23:30에 연다.
        // 하루가 안 남았어도 날짜를 적는다. 23:40에 "23:31에"는 지난 시각으로 읽힌다.
        ['다음 장', { special: 'at_open', quote: PRE }, '12. 23. 23:31에 시장가로 팝니다'],
        [
            '다음 장(시각을 모름)',
            { special: 'at_open', quote: undefined },
            '다음 장이 열리면 시장가로 팝니다',
        ],
        [
            '다음 장',
            { special: 'at_open', quote: OPEN, side: 'buy' },
            '12. 24. 23:31에 시장가로 삽니다',
        ],
        [
            '장 마감',
            {
                special: 'at_close',
                quote: quote({ closesAt: new Date(2026, 11, 24, 6, 0).toISOString() }),
            },
            '05:55에 시장가로 팝니다',
        ],
        [
            // 06:01에 보면 방금 지난 마감과 같은 글자다.
            '다음 장의 장 마감',
            {
                special: 'at_close',
                quote: { ...PRE, closesAt: new Date(2026, 11, 24, 6, 0).toISOString() },
            },
            '12. 24. 05:55에 시장가로 팝니다',
        ],
        [
            '장 마감(시각을 모름)',
            { special: 'at_close', quote: PRE },
            '마감 5분 전에 시장가로 팝니다',
        ],
    ] as const)('%s', (_name, over, text) => {
        const plan = special({ condition: null, ...over });
        expect(said(plan)).toBe(text);
        expect(plan.problem).toBeNull();
        expect(plan.action).toBe('side' in over ? '매수 예약' : '매도 예약');
    });

    it.each([
        ['정규장, 오늘만', quote(), 1, '1분 안에 메리츠에 지정가로 걸립니다'],
        ['정규장, 30일', quote(), 30, '날마다 새 종가로 걸립니다'],
        ['막 열린 정규장', quote({ open: null }), 1, '몇 분 안에 메리츠에 지정가로 걸립니다'],
        // 기준은 정규장이 열리고 5분 뒤에 안다. 프리장이나 데이장에서 걸리지 않는다.
        ['프리장, 오늘만', PRE, 1, '23:35에 메리츠에 지정가로 걸립니다'],
        ['데이장, 30일', DAY, 30, '23:35부터 날마다 새 종가로 걸립니다'],
        ['닫힘, 하루만', CLOSED, 1, '12. 28. 23:35에 메리츠에 지정가로 걸립니다'],
        ['닫힘, 30일', CLOSED, 30, '12. 28. 23:35부터 날마다 새 종가로 걸립니다'],
        ['시세 없음', undefined, 1, '장이 열리면 메리츠에 지정가로 걸립니다'],
    ] as const)('증권사에 걸리는 %%: %s', (_name, at, days, text) => {
        expect(said(special({ quote: at, days }))).toBe(text);
    });

    it('기준과 방향마다 하는 일이 다르다. 이름은 가격칸에 있어 되풀이하지 않는다', () => {
        const of = (side: Side, condition: 'price_gte' | 'price_lte', days: number) => {
            const plan = special({ side, condition, days, special: 'open' });
            return [said(plan), plan.action];
        };
        expect(of('sell', 'price_gte', 30)).toEqual(['날마다 새 시가로 걸립니다', '익절 걸기']);
        expect(of('sell', 'price_lte', 30)).toEqual([
            '날마다 새 시가로 지켜보다 시장가로 팝니다',
            '손절 걸기',
        ]);
        expect(of('sell', 'price_lte', 1)[0]).toBe('정규장에서 지켜보다 시장가로 팝니다');
        expect(of('buy', 'price_lte', 30)).toEqual(['날마다 새 시가로 걸립니다', '매수 걸기']);
        expect(of('buy', 'price_gte', 1)).toEqual([
            '정규장에서 지켜보다 시장가로 삽니다',
            '돌파 매수 걸기',
        ]);
    });

    it('나눠 걸기는 무엇을 거는지 여기서 말한다. 가격칸의 이름은 "첫 가격"이다', () => {
        const split = (over: Parameters<typeof special>[0]) =>
            said(special({ special: 'split', ...over }));
        expect(split({})).toBe('익절 회차마다 메리츠에 지정가로 걸립니다');
        expect(split({ quote: DAY })).toBe('익절 회차마다 메리츠에 지정가로 걸립니다');
        expect(split({ quote: CLOSED })).toBe('익절 12. 28. 10:01에 메리츠에 지정가로 걸립니다');
        expect(split({ quote: undefined })).toBe('익절 회차마다 메리츠에 지정가로 걸립니다');
        expect(split({ condition: 'price_lte' })).toBe(
            '손절 회차마다 그 가격까지 내리면 시장가로 팝니다',
        );
        expect(split({ side: 'buy' })).toBe(
            '돌파 매수 회차마다 그 가격까지 오르면 시장가로 삽니다',
        );
        expect(split({ side: 'buy', condition: 'price_lte' })).toBe(
            '저가 매수 회차마다 메리츠에 지정가로 걸립니다',
        );
        // 방향을 아직 모르면 무엇을 거는지 말하지 않는다.
        expect(split({ condition: null })).toBe('회차마다 따로 걸립니다');
        expect(special({ special: 'split', condition: null }).action).toBe('매도 예약');
    });

    it('마감 5분 전부터는 장 마감 예약을 받지 않는다. 닫혀 있으면 다음 장의 마감이다', () => {
        const closesAt = new Date(2026, 11, 24, 6, 0).toISOString();
        const left = (minutes: number) => Date.parse(closesAt) - minutes * 60_000;
        const now = quote({ closesAt });
        expect(isClosing(now, left(5) - 1)).toBe(false);
        expect(isClosing(now, left(5))).toBe(true);
        expect(isClosing(now, left(0))).toBe(true);
        expect(isClosing(quote(), left(0))).toBe(false);
        expect(isClosing({ ...CLOSED, closesAt }, left(1))).toBe(false);
        expect(isClosing(undefined, left(1))).toBe(false);
        const plan = special({ special: 'at_close', quote: now, now: left(3) });
        expect(plan.problem).toBe('마감이 5분도 남지 않았습니다');
    });
});

describe('readPrice', () => {
    it.each<[Side, number, number | null, PriceReading | null]>([
        ['sell', 99, 100, 'limit'],
        ['sell', 98.9, 100, 'stop'],
        ['buy', 101, 100, 'limit'],
        ['buy', 101.1, 100, 'stop'],
        // 덜 친 가격과 비운 칸
        ['sell', 0, 100, null],
        ['sell', NaN, 100, null],
        ['sell', 90, null, null],
    ])('%s $%d, 현재가 %s → %s', (side, at, price, expected) => {
        expect(readPrice(side, at, price)).toBe(expected);
    });
});
