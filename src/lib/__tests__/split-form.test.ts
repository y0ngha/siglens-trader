import { describe, expect, it } from 'vitest';
import {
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
    startSplit({ side: 'sell', from: null, aim: null, price: 200, owned: null, ...over });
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
        expect(rowsOf(withQuote(form, 200))).toEqual(['210.00 1', '216.00 1', '222.00 1']);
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

    it('시세를 모르는 채로 고친 회차도 처음 받은 시세로 읽는다. 아는 것은 건드리지 않는다', () => {
        const form = start({ price: null });
        const edited = withRow(form, [{ price: '210', quantity: '1' }], 0, { price: '190' }, null);
        const known = withQuote(edited, 200);
        expect(read(known).condition).toBe('price_lte');
        expect(read(known, { price: 180 }).condition).toBe('price_lte');
        expect(withQuote(known, 180)).toBe(known);
        expect(withQuote(start(), 180)).toEqual(start());
    });

    it('worst: 일부만 걸렸으면 남은 회차가 새 출발점이다', () => {
        const left = [
            { price: '216.00', quantity: '2' },
            { price: '222.00', quantity: '1' },
        ];
        const form = withLeft(left, 200);
        expect(rowsOf(form)).toEqual(['216.00 2', '222.00 1']);
        expect(rowsOf({ ...form, count: 3, edited: null })).toEqual([
            '216.00 1',
            '219.00 1',
            '222.00 1',
        ]);
        expect(typedQuantity({ split: form, quantityText: '9' })).toBe('3');
        // 하나만 남았으면 마지막 가격은 다시 센다.
        const last = withLeft(left.slice(1), 200);
        expect(rowsOf(last)).toEqual(['222.00 1']);
        expect(rowsOf({ ...last, quantityText: '4', edited: null })).toEqual([
            '222.00 2',
            '228.00 2',
        ]);
    });
});

it('적은 수량은 나누는 중에 적은 것이 먼저다', () => {
    expect(typedQuantity({ split: null, quantityText: '4' })).toBe('4');
    expect(typedQuantity({ split: start(), quantityText: '4' })).toBe('4');
    expect(typedQuantity({ split: withQuantity(start(), '6'), quantityText: '4' })).toBe('6');
});
