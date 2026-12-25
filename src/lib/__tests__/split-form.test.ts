import { describe, expect, it } from 'vitest';
import {
    firstReading,
    readSplitForm,
    startSplit,
    typedQuantity,
    withEnd,
    withFirst,
    withLeft,
    withQuantity,
    withQuote,
    withRow,
    type SplitForm,
} from '../split-form';
import type { Side } from '../trade';

const start = (over: Partial<Parameters<typeof startSplit>[0]> = {}) =>
    startSplit({
        side: 'sell',
        from: null,
        by: 'typed',
        aim: null,
        price: 200,
        owned: null,
        ...over,
    });
const read = (
    form: SplitForm,
    { side = 'sell' as Side, typed = '1', price = 200 as number | null } = {},
) => readSplitForm(side, form, typed, price);
const rowsOf = (form: SplitForm, over?: Parameters<typeof read>[1]) =>
    read(form, over).rows.map((r) => `${r.price} ${r.quantity}`);

describe('나누기 시작한다', () => {
    it('정한 가격이 없으면 하려던 일의 첫 배지에서 세 번이다', () => {
        expect(rowsOf(start())).toEqual(['210.00 1', '216.00 1', '222.00 1']);
        expect(rowsOf(start({ aim: 'stop' }))).toEqual(['194.00 1', '188.00 1', '182.00 1']);
        const buy = { side: 'buy' } as const;
        expect(rowsOf(start(buy), buy)).toEqual(['194.00 1', '188.00 1', '182.00 1']);
        expect(rowsOf(start({ ...buy, aim: 'stop' }), buy)).toEqual([
            '206.00 1',
            '212.00 1',
            '218.00 1',
        ]);
    });

    it('보이던 가격에서 시작한다. 하려던 일의 반대쪽이거나 현재가 바로 옆이면 첫 배지다', () => {
        expect(read(start({ from: '190', aim: 'stop' })).firstText).toBe('190');
        expect(read(start({ from: '190', aim: 'limit' })).firstText).toBe('210.00');
        expect(read(start({ from: '200.1', aim: 'limit' })).firstText).toBe('210.00');
        expect(read(start({ from: '', aim: 'limit' })).firstText).toBe('210.00');
    });

    it('가진 것보다 많이 나누지 않는다. 그래도 두 번은 나눈다', () => {
        expect([40, 3, 2, 1, 0].map((owned) => start({ owned }).count)).toEqual([3, 3, 2, 2, 2]);
        expect(start({ owned: 4, count: 5 }).count).toBe(4);
        expect(start({ count: 5 }).count).toBe(5);
    });

    it('시세를 모르면 비워 두고, 시세가 오면 그때부터 센다', () => {
        const form = start({ price: null });
        expect(read(form, { price: null }).firstText).toBe('');
        expect(rowsOf(form, { price: null })).toEqual([' 1', ' 1', ' 1']);
        expect(rowsOf(withQuote('sell', form, 200))).toEqual(['210.00 1', '216.00 1', '222.00 1']);
    });
});

describe('나누는 동안 고친다', () => {
    it('첫 가격을 고치면 마지막 가격은 그때의 시세에서 다시 센다. 정해 둔 마지막 가격은 둔다', () => {
        const form = withFirst(start(), '230', 220);
        expect(read(form).endText).toBe('243.20');
        expect(read(withFirst(withEnd(form, '250', 220), '240', 220)).endText).toBe('250');
    });

    it('마지막 가격을 고치면 그때의 시세로 읽는다', () => {
        // $200일 때 $210은 익절이었다. $215에서 $204까지로 고쳤으면 모두 그 아래의 손절이다.
        const form = withEnd(withFirst(start(), '210', 200), '204', 215);
        expect(read(form, { price: 215 })).toMatchObject({ condition: 'price_lte', problem: null });
    });

    it('worst: 시세가 움직여도 채워 둔 가격은 그대로고, 무엇을 거는지도 그대로다', () => {
        const form = start({ aim: 'stop' });
        for (const price of [205, 193, 150]) {
            expect(rowsOf(form, { price })).toEqual(['194.00 1', '188.00 1', '182.00 1']);
            expect(read(form, { price }).condition).toBe('price_lte');
        }
        expect(read(form, { price: 150 }).problem).toBe('회차는 모두 현재가보다 낮아야 합니다');
    });

    it('회차가 모자란 수량은 올려서 보여준다. 나누는 중에 적은 것은 올리지 않는다', () => {
        expect(read(start(), { typed: '1' }).quantityText).toBe('3');
        expect(read(start(), { typed: '' }).quantityText).toBe('3');
        expect(read(start(), { typed: '10' }).quantityText).toBe('10');
        const own = withQuantity(start(), '2');
        expect(read(own, { typed: '10' }).quantityText).toBe('2');
        expect(read(own).problem).toBe('3번에 나누려면 3주 이상이어야 합니다');
    });

    it('회차 하나를 고친다. 가격만 고친 것은 수량을 적은 것이 아니다', () => {
        const form = start();
        const priced = withRow(form, read(form).rows, 1, { price: '250' }, 205);
        expect(rowsOf(priced)).toEqual(['210.00 1', '250 1', '222.00 1']);
        expect(priced).toMatchObject({ quantityText: null, base: 200, setAt: 200 });
        expect(priced.edited!.setAt).toBe(205);
        expect(read(priced).quantityText).toBe('3');
        const counted = withRow(priced, read(priced).rows, 0, { quantity: '5' }, 190);
        expect(rowsOf(counted)).toEqual(['210.00 5', '250 1', '222.00 1']);
        // 수량을 고친 것은 가격을 정한 것이 아니다.
        expect(counted.quantityText).toBe('7');
        expect(counted.edited!.setAt).toBe(205);
        // 나누는 기준을 바꾸면 고친 회차는 지운다.
        for (const next of [
            withFirst(counted, '215', 200),
            withEnd(counted, '230', 200),
            withQuantity(counted, '9'),
        ]) {
            expect(next.edited).toBeNull();
        }
    });

    it('worst: 고친 회차를 지우면 무엇을 거는지도 처음 정한 때로 돌아간다. 고친 때의 시세로 읽으면 무엇인지 모르게 된다', () => {
        const form = start({ side: 'buy' });
        const buy = { side: 'buy', price: 193 } as const;
        // $200일 때 $194부터 사려던 것이다. $193까지 내린 뒤 첫 회차를 고쳤다가 횟수를 바꿨다.
        const edited = withRow(form, read(form, buy).rows, 0, { price: '190' }, 193);
        expect(read(edited, buy)).toMatchObject({ condition: 'price_lte', problem: null });
        expect(read({ ...edited, edited: null }, buy)).toMatchObject({
            condition: 'price_lte',
            problem: '회차는 모두 현재가보다 낮아야 합니다',
        });
    });

    it('시세를 모르는 채로 정한 것은 처음 받은 시세로 읽는다. 아는 것은 건드리지 않는다', () => {
        const form = start({ price: null });
        const edited = withRow(form, [{ price: '210', quantity: '1' }], 0, { price: '190' }, null);
        const known = withQuote('sell', edited, 200);
        expect(read(known).condition).toBe('price_lte');
        expect(read(known, { price: 180 }).condition).toBe('price_lte');
        expect(withQuote('sell', known, 180)).toBe(known);
    });

    it('worst: 시세를 못 읽는 동안 고친 것은 앞에서 알던 시세로 읽는다. 돌아온 시세로 읽으면 지나친 손절이 익절이 된다', () => {
        const stops = start({ from: '190', aim: 'stop' });
        const ended = withEnd(stops, '180', null);
        const edited = withRow(stops, read(stops).rows, 1, { price: '181' }, null);
        const again = withRow(edited, edited.edited!.rows, 2, { price: '180' }, null);
        for (const form of [ended, edited, again]) {
            expect(withQuote('sell', form, 178)).toBe(form);
            expect(read(form, { price: 178 })).toMatchObject({
                firstText: '190',
                condition: 'price_lte',
                problem: expect.stringMatching(/현재가/),
            });
        }
    });

    it('worst: 시세를 한 번도 못 받은 채 나눴으면, 첫 시세가 온 때 나누기 시작한 것과 같다. 지나친 손절에서 나누면 익절이 된다', () => {
        const lost = start({ from: '190', aim: 'stop', price: null, count: 4, quantityText: '8' });
        expect(read(lost, { price: null }).firstText).toBe('190');
        for (const price of [200, 188, 190.1]) {
            const now = start({ from: '190', aim: 'stop', price, count: 4, quantityText: '8' });
            expect(withQuote('sell', lost, price)).toEqual(now);
        }
        expect(rowsOf(withQuote('sell', lost, 188), { price: 188 })[0]).toBe('182.36 2');
    });

    it('worst: 첫 시세가 오기 전에 직접 적은 회차와 마지막 가격은 그대로다. 저절로 채운 익절로 바뀌면 안 된다', () => {
        // 현재가에서 1% 안쪽이라 거기서 나누기 시작할 수는 없는 가격이다.
        const lost = start({ from: '198.5', aim: null, price: null });
        const ended = withQuote('sell', withEnd(lost, '180', null), 200);
        expect(rowsOf(ended)).toEqual(['198.50 1', '189.25 1', '180.00 1']);
        const typed = ['198.5', '190', '180'].map((price) => ({ price, quantity: '1' }));
        const edited = withQuote('sell', withRow(lost, typed, 2, { price: '170' }, null), 200);
        expect(rowsOf(edited)).toEqual(['198.5 1', '190 1', '170 1']);
        for (const form of [ended, edited]) {
            expect(read(form)).toMatchObject({ condition: 'price_lte', problem: null });
            expect(firstReading('sell', form)).toBe('limit');
            expect(read(form, { price: 150 }).problem).toMatch(/현재가보다 낮아야/);
        }
    });

    it('시세가 없는 동안 첫 가격을 고쳤으면 그 가격 그대로 읽는다', () => {
        const lost = withFirst(start({ from: '190', aim: 'stop', price: null }), '185', null);
        for (const [price, condition] of [
            [188, 'price_lte'],
            [180, 'price_gte'],
        ] as const) {
            const form = withQuote('sell', lost, price);
            expect(read(form, { price })).toMatchObject({ firstText: '185', condition });
        }
    });

    it('시세를 모르는 채 정한 가격은 시세가 오면 한 번에 낼 때와 같이 읽는다', () => {
        for (const [by, price, aim, first] of [
            ['typed', 200, 'stop', '190'],
            ['typed', 180, 'limit', '190'],
            // 직접 적은 가격은 1% 안쪽이면 지금 내는 지정가다. 거기서 나누면 걸자마자 나가니 여느 첫 배지에서 시작한다.
            ['typed', 191, 'limit', '200.55'],
            // 고른 가격은 지나치기만 해도 손절이다.
            ['picked', 191, 'stop', '190'],
            ['now', 200, 'limit', '210.00'],
        ] as const) {
            const form = withQuote(
                'sell',
                start({ from: '190', by, aim: null, price: null }),
                price,
            );
            expect(read(form, { price }).firstText).toBe(first);
            expect(firstReading('sell', form)).toBe(aim);
        }
    });

    it('worst: 일부만 걸렸으면 남은 회차가 새 출발점이다', () => {
        const left = [
            { price: '216.00', quantity: '2' },
            { price: '222.00', quantity: '1' },
        ];
        const form = withLeft(start(), left, 200);
        expect(rowsOf(form)).toEqual(['216.00 2', '222.00 1']);
        // 그 뒤에 시세가 지나쳐도 걸던 것은 익절이다.
        expect(read(form, { price: 230 }).condition).toBe('price_gte');
        expect(rowsOf({ ...form, count: 3, edited: null })).toEqual([
            '216.00 1',
            '219.00 1',
            '222.00 1',
        ]);
        expect(typedQuantity({ split: form, quantityText: '9' })).toBe('3');
        // 하나만 남았으면 마지막 가격은 다시 센다.
        const last = withLeft(start(), left.slice(1), 200);
        expect(rowsOf(last)).toEqual(['222.00 1']);
        expect(rowsOf({ ...last, quantityText: '4', edited: null })).toEqual([
            '222.00 2',
            '228.00 2',
        ]);
    });
});

it('worst: 일부만 걸리는 사이 시세가 지나쳐도 남은 것은 보낸 때 그대로다. 남은 손절이 익절로 바뀌면 안 된다', () => {
    const stops = start({ aim: 'stop' });
    const { rows } = read(stops);
    expect(read(withLeft(stops, rows.slice(1), 200), { price: 150 })).toMatchObject({
        condition: 'price_lte',
        problem: '회차는 모두 현재가보다 낮아야 합니다',
    });
    // 가격을 정할 때는 현재가에 걸쳐 있었어도, 시세가 모두 지나친 뒤에 보냈으면 보낸 것은 손절이다.
    const mixed = withRow(start(), read(start()).rows, 0, { price: '180' }, 200);
    expect(read(mixed, { price: 230 })).toMatchObject({ condition: 'price_lte', problem: null });
    const left = withLeft(mixed, mixed.edited!.rows.slice(1), 230);
    expect(rowsOf(left)).toEqual(['216.00 1', '222.00 1']);
    // 횟수를 바꿔 다시 나눠도 그렇다.
    for (const form of [left, { ...left, count: 3, quantityText: null, edited: null }]) {
        expect(read(form, { price: 230 })).toMatchObject({
            condition: 'price_lte',
            problem: null,
        });
    }
});

it('첫 가격이 무엇을 하려던 것인지는 정한 그때의 시세로 읽는다. 지웠으면 시작할 때 하려던 일이다', () => {
    const stops = start({ aim: 'stop' });
    expect(firstReading('sell', withFirst(stops, '190', 200))).toBe('stop');
    expect(firstReading('sell', withFirst(stops, '190', 180))).toBe('limit');
    expect(firstReading('sell', withFirst(stops, '', 200))).toBe('stop');
    // 손대지 않았으면 시세가 어떻게 됐든 하려던 일이고, 시세를 모르는 채 고쳤으면 아직 모른다.
    expect(firstReading('sell', stops)).toBe('stop');
    expect(firstReading('sell', withFirst(stops, '190', null))).toBeNull();
    expect(firstReading('sell', withFirst(start(), '', 200))).toBeNull();
});

it('적은 수량은 나누는 중에 적은 것이 먼저다', () => {
    expect(typedQuantity({ split: null, quantityText: '4' })).toBe('4');
    expect(typedQuantity({ split: start(), quantityText: '4' })).toBe('4');
    expect(typedQuantity({ split: withQuantity(start(), '6'), quantityText: '4' })).toBe('6');
});
