import { describe, expect, it } from 'vitest';
import type { Quote } from '../api';
import { planOrder } from '../order-plan';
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
const CLOSED = quote({ marketOpen: false, session: 'closed' });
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
        ['sell', 99.5, 1, '지금 지정가로 팝니다', null, '매도'],
        ['sell', 99, 1, '지금 지정가로 팝니다', null, '매도'],
        ['sell', 98.99, 1, '손절 $98.99까지 내리면 시장가로 팝니다', 'price_lte', '손절 걸기'],
        ['sell', 90, 30, '손절 $90.00까지 내리면 시장가로 팝니다', 'price_lte', '손절 걸기'],
        // 매수는 반대다
        ['buy', 90, 1, '저가 매수 메리츠에 지정가로 걸립니다', null, '매수'],
        ['buy', 90, 30, '저가 매수 메리츠에 지정가로 걸립니다', 'price_lte', '매수 걸기'],
        ['buy', 101, 1, '지금 지정가로 삽니다', null, '매수'],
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
        },
    );

    it('프리장, 데이장에서도 오늘만이면 지금 낸다. 30일은 정규장이 열릴 때 증권사에 걸린다', () => {
        for (const session of ['pre', 'day', 'after'] as const) {
            const today = make({ at: 110, quote: { ...PRE, session } });
            expect([said(today), today.reservation]).toEqual([
                '익절 메리츠에 지정가로 걸립니다',
                null,
            ]);
        }
        const month = make({ at: 110, days: 30, quote: PRE });
        expect(said(month)).toBe('익절 23:31에 메리츠에 지정가로 걸립니다');
        expect(month).toMatchObject({ validDays: 30, action: '익절 걸기' });
    });

    it('장이 닫혀 있으면 증권사가 받지 않는다. 앱이 맡아 두었다가 다음 개장에 낸다', () => {
        const waits = make({ at: 110, quote: CLOSED });
        expect(said(waits)).toBe('익절 23:31에 메리츠에 지정가로 걸립니다');
        expect(waits).toMatchObject({
            reservation: { condition: 'price_gte', triggerPrice: 110 },
            validDays: 1,
            action: '익절 걸기',
        });
        // 지금 가격에 내려던 것도 같은 지정가다. 손절(price_lte)로 걸면 열리자마자 시장가로 나간다.
        const atOnce = make({ at: 99.5, days: 30, quote: CLOSED });
        expect(said(atOnce)).toBe('23:31에 지정가로 팝니다');
        expect(atOnce).toMatchObject({
            reservation: { condition: 'price_gte', triggerPrice: 99.5 },
            validDays: 1,
            hasDays: false,
            action: '매도 예약',
        });
    });

    it.each([
        ['정규장', quote(), '', null, '매도'],
        ['프리장', PRE, '23:31에 시장가로 팝니다', { condition: 'at_open' }, '매도 예약'],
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
        // 손절을 지정가로 바꾸면 지금 나가는 주문이다. 기간이 없다.
        const sold = make({ at: 90, days: 30, reads: 'limit' });
        expect(sold).toMatchObject({ name: '지금', reservation: null, hasDays: false });
    });

    it.each([
        ['sell', 95, 94],
        ['sell', 95, 95],
        ['buy', 105, 106],
    ] as const)(
        'worst: 걸기 전에 시세가 %s $%d를 지나치면($%d) 막는다. 반대로 읽어 익절로 걸면 팔아야 할 때 팔리지 않는다',
        (side, at, price) => {
            const plan = make({ side, at, price, reads: 'stop' });
            expect(plan.problem).toBe(`이미 $${at}.00를 지났습니다`);
            expect(plan.flip).toMatchObject({
                to: 'limit',
                text: side === 'sell' ? '지정가로 팔기' : '지정가로 사기',
            });
        },
    );

    it('worst: 시세가 지정가를 지나쳐도 지정가다. 손절로 바뀌지 않는다', () => {
        const plan = make({ at: 110, price: 130, days: 30, reads: 'limit' });
        expect(plan).toMatchObject({ name: '지금', reservation: null, action: '매도' });
    });

    it('worst: 시세를 모르면 지금 내는 지정가뿐이고, 그렇다고 말한다', () => {
        const none = { quote: undefined, price: null };
        const plan = make({ at: 90, days: 30, ...none });
        expect(said(plan)).toBe('지금 시세를 모른 채 지정가로 팝니다');
        expect(plan).toMatchObject({
            reservation: null,
            flip: null,
            hasDays: false,
            problem: null,
        });
        expect(make({ kind: 'market', ...none }).problem).toContain('시세를 읽지 못했습니다');
        // 시세를 잃은 손절은 이미 지났는지 알 수 없다.
        expect(make({ at: 90, reads: 'stop', ...none }).problem).toContain('걸 수 없습니다');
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
