import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    actionableItems,
    applyHoldingsSync,
    diffHoldings,
    hashSyncItems,
    HoldingsSyncConflictError,
    mixedSplitMessages,
    orphanMessages,
    quantityMismatchMessages,
    type BrokerHoldingLike,
    type HoldingsSyncItem,
    manualShortfallMessages,
} from '../holdings-sync';
import type { Db } from '../index';

const us = (symbol: string, quantity: number, avgPrice: number): BrokerHoldingLike => ({
    symbol,
    quantity,
    avgPrice,
    currency: 'USD',
    marketCountry: 'US',
});
const pos = (id: number, symbol: string, quantity: number, avgPrice: string) => ({
    id,
    symbol,
    quantity,
    avgPrice,
});

describe('diffHoldings', () => {
    it('returns nothing when quantity and avg price match within tolerance', () => {
        const items = diffHoldings([pos(1, 'AAPL', 5, '189.50')], [us('AAPL', 5.004, 189.504)]);
        expect(items).toEqual([]);
    });

    it('updates quantity and avg price to the broker values', () => {
        const [it] = diffHoldings([pos(1, 'AAPL', 5, '189.50')], [us('AAPL', 4, 188.1)]);
        expect(it).toEqual({
            action: 'update',
            symbol: 'AAPL',
            positionId: 1,
            db: { quantity: 5, avgPrice: 189.5 },
            broker: { quantity: 4, avgPrice: 188.1 },
            brokerQuantity: 4,
            quantityMismatch: true,
        });
    });

    it('updates avg price only when quantity matches (not a quantity mismatch)', () => {
        const [it] = diffHoldings([pos(1, 'AAPL', 5, '189.50')], [us('AAPL', 5, 190)]);
        expect(it).toMatchObject({
            action: 'update',
            quantityMismatch: false,
            broker: { quantity: 5, avgPrice: 190 },
        });
        expect(quantityMismatchMessages([it!])).toEqual([]);
    });

    it('keeps the DB avg price when the broker avg price is unreadable (0)', () => {
        const [it] = diffHoldings([pos(1, 'AAPL', 5, '189.50')], [us('AAPL', 3, 0)]);
        expect(it).toMatchObject({ broker: { quantity: 3, avgPrice: 189.5 } });
    });

    it('closes a DB position the broker does not hold', () => {
        const [it] = diffHoldings([pos(2, 'NVDA', 3, '875.20')], []);
        expect(it).toMatchObject({ action: 'close', positionId: 2, brokerQuantity: 0 });
    });

    it('closes when the broker holds only a fractional share (integer ledger)', () => {
        const [it] = diffHoldings([pos(2, 'NVDA', 3, '875.20')], [us('NVDA', 0.4, 870)]);
        expect(it).toMatchObject({ action: 'close', brokerQuantity: 0.4 });
    });

    it('flags a fractional-only quantity difference but has nothing to apply', () => {
        const items = diffHoldings([pos(1, 'AAPL', 1, '100')], [us('AAPL', 1.0, 100.001)]);
        expect(items).toEqual([]);
    });

    it('worst: 봇 장부보다 많은 주식은 내 것이다. 봇 포지션을 만들지도, 늘리지도, 평단을 바꾸지도 않는다', () => {
        const bot = [pos(1, 'NVDA', 60, '20')];
        // 봇이 가진 적 없는 종목.
        expect(diffHoldings([], [us('MSFT', 10, 458.97), us('NVDA', 200, 132.79)])).toEqual([]);
        // 봇의 매입금액 옆에서 1주는 2%도 안 된다. 분할로 읽으면 봇이 61주를 갖는다.
        expect(diffHoldings(bot, [us('NVDA', 61, 20.01)])).toEqual([]);
        // 소수 주를 조금 더 사도 봇의 평단은 그대로다.
        expect(diffHoldings(bot, [us('NVDA', 60.05, 20.4)])).toEqual([]);
        // 많이 사도 같다.
        expect(diffHoldings(bot, [us('NVDA', 260, 31)])).toEqual([]);
        // 봇의 것뿐이면 평단을 맞춘다.
        expect(diffHoldings(bot, [us('NVDA', 60, 20.4)])).toMatchObject([
            { action: 'update', quantityMismatch: false, broker: { quantity: 60, avgPrice: 20.4 } },
        ]);
    });

    it.each([
        ['10:1', 100, 18.05],
        ['1:10', 1, 1805],
    ])(
        'worst: 매입금액은 그대로인데 수량만 %s로 바뀌었으면 분할이다. 알린다',
        (_name, now, avg) => {
            const items = diffHoldings([pos(1, 'AAPL', 10, '180')], [us('AAPL', now, avg)]);
            expect(quantityMismatchMessages(items)).toEqual([
                `AAPL: DB 10주 vs 브로커 ${now}주 (불일치)`,
            ]);
        },
    );

    it('accepts US holdings identified by country only, ignores other markets', () => {
        const held = { symbol: 'AMD', quantity: 1, avgPrice: 10, currency: '' };
        const bot = [pos(1, 'AMD', 1, '10')];
        expect(diffHoldings(bot, [{ ...held, marketCountry: 'US' }])).toEqual([]);
        expect(diffHoldings(bot, [{ ...held, marketCountry: 'KR' }])).toMatchObject([
            { action: 'close' },
        ]);
    });

    it('sorts by symbol', () => {
        const items = diffHoldings([pos(1, 'NVDA', 1, '1'), pos(2, 'AMD', 1, '1')], []);
        expect(items.map((i) => i.symbol)).toEqual(['AMD', 'NVDA']);
    });
});

describe('quantityMismatchMessages', () => {
    it('keeps the reconcile wording for every kind', () => {
        const items = diffHoldings(
            [pos(1, 'AAPL', 5, '1'), pos(2, 'NVDA', 3, '1')],
            [us('AAPL', 4, 1), us('AMD', 2, 5)],
        );
        expect(quantityMismatchMessages(items)).toEqual([
            'AAPL: DB 5주 vs 브로커 4주 (불일치)',
            'NVDA: DB 3주 vs 브로커 0주 (불일치)',
        ]);
    });
});

describe('hashSyncItems', () => {
    const a: HoldingsSyncItem = {
        action: 'close',
        symbol: 'AMD',
        positionId: 1,
        db: { quantity: 1, avgPrice: 1 },
        brokerQuantity: 0,
    };
    const b: HoldingsSyncItem = { ...a, symbol: 'ARM', positionId: 2 };
    it('is order independent', () => {
        expect(hashSyncItems([a, b])).toBe(hashSyncItems([b, a]));
    });
    it('changes when an item changes', () => {
        expect(hashSyncItems([a])).not.toBe(
            hashSyncItems([{ ...a, db: { quantity: 2, avgPrice: 1 } }]),
        );
    });
    it('ignores non-actionable items', () => {
        const same: HoldingsSyncItem = {
            action: 'update',
            symbol: 'AAPL',
            positionId: 1,
            db: { quantity: 3, avgPrice: 100 },
            broker: { quantity: 3, avgPrice: 100 },
            brokerQuantity: 3,
            quantityMismatch: false,
        };
        expect(actionableItems([same])).toEqual([]);
        expect(hashSyncItems([same])).toBe(hashSyncItems([]));
    });
});

describe('applyHoldingsSync', () => {
    let returning: ReturnType<typeof vi.fn>;
    let set: ReturnType<typeof vi.fn>;
    let tx: unknown;
    let db: Db;

    beforeEach(() => {
        returning = vi.fn().mockResolvedValue([{ id: 1 }]);
        set = vi.fn(() => ({ where: () => ({ returning }) }));
        tx = { update: vi.fn(() => ({ set })) };
        db = {
            transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
        } as unknown as Db;
    });

    const update: HoldingsSyncItem = {
        action: 'update',
        symbol: 'AAPL',
        positionId: 1,
        db: { quantity: 5, avgPrice: 189.5 },
        broker: { quantity: 6, avgPrice: 188.1 },
        brokerQuantity: 6,
        quantityMismatch: true,
    };
    const close: HoldingsSyncItem = {
        action: 'close',
        symbol: 'NVDA',
        positionId: 2,
        db: { quantity: 3, avgPrice: 875.2 },
        brokerQuantity: 0,
    };
    it('applies update and close', async () => {
        await expect(applyHoldingsSync(db, [update, close])).resolves.toEqual({ applied: 2 });
        expect(set).toHaveBeenCalledWith({ quantity: 6, avgPrice: '188.1' });
        expect(set).toHaveBeenCalledWith(
            expect.objectContaining({ status: 'closed', closePrice: null }),
        );
    });

    it('skips non-actionable items', async () => {
        const frac = { ...update, broker: { ...update.db } };
        await expect(applyHoldingsSync(db, [frac])).resolves.toEqual({ applied: 0 });
        expect(set).not.toHaveBeenCalled();
    });

    it('throws a conflict when an update matches no row', async () => {
        returning.mockResolvedValueOnce([]);
        await expect(applyHoldingsSync(db, [update])).rejects.toBeInstanceOf(
            HoldingsSyncConflictError,
        );
    });

    it('throws a conflict when a close matches no row', async () => {
        returning.mockResolvedValueOnce([]);
        await expect(applyHoldingsSync(db, [close])).rejects.toBeInstanceOf(
            HoldingsSyncConflictError,
        );
    });
});

describe('manualShortfallMessages: 수동 몫이 가리는 불일치', () => {
    const h = (symbol: string, quantity: number) => ({
        symbol,
        quantity,
        avgPrice: 100,
        currency: 'USD',
        marketCountry: 'US',
    });
    const pos = (symbol: string, quantity: number) => ({
        id: 1,
        symbol,
        quantity,
        avgPrice: '100',
    });

    it('브로커 보유 < 봇 포지션 + 수동 몫이면 알린다. 봇 매도가 장부에 안 올랐을 수 있다', () => {
        // 봇 10 · 수동 5인데 브로커 11주: diffHoldings는 10주로 맞춰 불일치 0건을 낸다.
        const out = manualShortfallMessages(
            [h('NVDA', 11)],
            [pos('NVDA', 10)],
            new Map([['NVDA', 5]]),
        );
        expect(out).toHaveLength(1);
        expect(out[0]).toContain('NVDA: 브로커 11주 < 봇 10주 + 앱에서 산 5주');
    });

    it.each([
        ['딱 맞음', 15, 10, 5],
        ['브로커가 더 많음(앱 밖에서 산 주식)', 20, 10, 5],
        ['봇 포지션 없음: 가릴 봇 수량이 없다', 2, 0, 5],
        ['수동 몫 없음: 일반 대조가 잡는다', 6, 10, 0],
    ])('edge: %s → 알리지 않는다', (_name, held, bot, manual) => {
        expect(
            manualShortfallMessages(
                [h('NVDA', held)],
                bot > 0 ? [pos('NVDA', bot)] : [],
                new Map(manual > 0 ? [['NVDA', manual]] : []),
            ),
        ).toEqual([]);
    });
});

describe('orphanMessages: 결과를 모르는 봇 주문의 것일 수 있는 주식', () => {
    const map = (entries: Record<string, number>) => new Map(Object.entries(entries));
    const bot = [pos(1, 'AAPL', 10, '180')];
    const maybe = (held: BrokerHoldingLike, manual: number, unbooked: number) =>
        orphanMessages(
            [held],
            bot,
            map({ [held.symbol]: manual }),
            map({ [held.symbol]: unbooked }),
        ).map((m) => Number(/가운데 (\d+)주/.exec(m)![1]));

    it.each([
        ['봇이 가진 적 없는 종목', us('AMD', 9, 100), 0, 4, [4]],
        ['계좌에 있는 것이 더 적다', us('AMD', 3, 100), 0, 4, [3]],
        ['앱에서 산 몫은 뺀다', us('AMD', 5, 100), 3, 4, [2]],
        ['봇의 포지션도 뺀다', us('AAPL', 15, 176), 0, 3, [3]],
        ['모두 설명된다', us('AAPL', 15, 176), 5, 3, []],
        ['모르는 주문이 없다. 직접 산 것이다', us('AMD', 9, 100), 0, 0, []],
        ['1주가 안 된다', us('AMD', 0.6, 100), 0, 4, []],
        ['앱 밖에서 산 것을 앱에서 팔아 음수여도 부풀리지 않는다', us('AMD', 2, 100), -5, 9, [2]],
    ])('%s', (_name, held, manual, unbooked, expected) => {
        expect(maybe(held, manual, unbooked)).toEqual(expected);
    });

    it('미국 주식이 아니면 보지 않는다', () => {
        const kr = { ...us('005930', 9, 1), currency: 'KRW', marketCountry: 'KR' };
        expect(maybe(kr, 0, 4)).toEqual([]);
    });
});

describe('mixedSplitMessages: 섞인 종목의 알아보지 못한 분할', () => {
    const bot = [pos(1, 'AAPL', 10, '100')];
    const then = (quantity: number, avgPrice: number) => ({
        AAPL: { quantity, avgPrice, ledger: quantity },
    });

    it('앞의 대조와 매입금액은 같은데 수량만 크게 바뀌었으면 알린다', () => {
        expect(mixedSplitMessages(then(15, 83.33), [us('AAPL', 150, 8.333)], bot)).toEqual([
            'AAPL: 매입금액은 그대로인데 15주가 150주로 바뀌었습니다. 주식 분할인지 확인하세요',
        ]);
    });

    it.each([
        ['그대로다', then(15, 83.33), us('AAPL', 15, 83.33)],
        ['직접 더 샀다', then(15, 83.33), us('AAPL', 30, 80)],
        ['봇의 것뿐이었다. 불일치로 이미 나간다', then(10, 100), us('AAPL', 100, 10)],
        ['앞의 기록이 없다', undefined, us('AAPL', 150, 8.333)],
        ['다 팔렸다', then(15, 83.33), us('MSFT', 1, 1)],
    ])('알리지 않는다: %s', (_name, before, now) => {
        expect(mixedSplitMessages(before, [now], bot)).toEqual([]);
    });
});
