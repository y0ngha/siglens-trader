import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// broker.ts는 import 시점에 구현체 모듈을 펼쳐 담는다 — 목은 그 전에(hoisted) 채워져 있어야 한다.
const { toss, meritz } = vi.hoisted(() => {
    const impl = (name: string) => ({
        executeBuyOrder: vi.fn(async () => `${name}:buy`),
        executeSellOrder: vi.fn(async () => `${name}:sell`),
        getOrder: vi.fn(async () => `${name}:order`),
        listBrokerOrders: vi.fn(async () => `${name}:list`),
        cancelOrder: vi.fn(async () => `${name}:cancel`),
        getHoldings: vi.fn(async () => `${name}:holdings`),
        getBuyingPower: vi.fn(async () => `${name}:cash`),
        getSellableQuantity: vi.fn(async () => `${name}:sellable`),
        isUsMarketOpen: vi.fn(async () => `${name}:open`),
    });
    return { toss: impl('toss'), meritz: impl('meritz') };
});
vi.mock('../toss/orders', () => toss);
vi.mock('../toss/account', () => ({}));
vi.mock('../meritz/orders', () => meritz);
vi.mock('../meritz/account', () => ({}));

import * as orders from '../orders';
import * as account from '../account';
import { getBroker } from '../broker';

/** 호출부가 보는 9개 함수 전부를 한 번씩 부른다. */
const callAll = () =>
    Promise.all([
        orders.executeBuyOrder('AAPL', 1, 'c1'),
        orders.executeSellOrder('AAPL', 2, 'c2'),
        orders.getOrder('o1'),
        orders.listBrokerOrders('AAPL', '2026-12-22', '2026-12-23'),
        account.cancelOrder('o1'),
        account.getHoldings(),
        account.getBuyingPower('USD'),
        account.getSellableQuantity('AAPL'),
        account.isUsMarketOpen('2026-12-22'),
    ]);

describe('broker dispatch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });
    afterEach(() => {
        delete process.env.BROKER;
    });

    it.each([undefined, '', '  ', 'toss', ' TOSS '])('BROKER=%j → 토스', async (value) => {
        if (value === undefined) delete process.env.BROKER;
        else process.env.BROKER = value;
        expect(await callAll()).toEqual([
            'toss:buy',
            'toss:sell',
            'toss:order',
            'toss:list',
            'toss:cancel',
            'toss:holdings',
            'toss:cash',
            'toss:sellable',
            'toss:open',
        ]);
        expect(meritz.executeBuyOrder).not.toHaveBeenCalled();
    });

    it('BROKER=meritz → 메리츠, 인자를 그대로 넘긴다', async () => {
        process.env.BROKER = 'Meritz';
        expect(await callAll()).toEqual([
            'meritz:buy',
            'meritz:sell',
            'meritz:order',
            'meritz:list',
            'meritz:cancel',
            'meritz:holdings',
            'meritz:cash',
            'meritz:sellable',
            'meritz:open',
        ]);
        expect(meritz.executeBuyOrder).toHaveBeenCalledWith('AAPL', 1, 'c1');
        expect(meritz.listBrokerOrders).toHaveBeenCalledWith('AAPL', '2026-12-22', '2026-12-23');
        expect(meritz.getBuyingPower).toHaveBeenCalledWith('USD');
        expect(toss.executeSellOrder).not.toHaveBeenCalled();
    });

    it('worst: 모르는 BROKER는 throw — 오타가 조용히 토스 실주문으로 떨어지지 않는다', () => {
        process.env.BROKER = 'meritzz';
        expect(() => getBroker()).toThrow('Unknown BROKER "meritzz" (expected: toss | meritz)');
        expect(() => orders.executeSellOrder('AAPL', 1)).toThrow('Unknown BROKER');
    });
});
