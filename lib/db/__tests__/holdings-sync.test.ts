import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    actionableItems,
    applyHoldingsSync,
    botHoldings,
    diffHoldings,
    hashSyncItems,
    HoldingsSyncConflictError,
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
        const [it] = diffHoldings([pos(1, 'AAPL', 5, '189.50')], [us('AAPL', 6, 188.1)]);
        expect(it).toEqual({
            action: 'update',
            symbol: 'AAPL',
            positionId: 1,
            db: { quantity: 5, avgPrice: 189.5 },
            broker: { quantity: 6, avgPrice: 188.1 },
            brokerQuantity: 6,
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
        const [it] = diffHoldings([pos(1, 'AAPL', 5, '189.50')], [us('AAPL', 7, 0)]);
        expect(it).toMatchObject({ broker: { quantity: 7, avgPrice: 189.5 } });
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
        const items = diffHoldings([pos(1, 'AAPL', 3, '100')], [us('AAPL', 3.4, 100)]);
        expect(items).toHaveLength(1);
        expect(quantityMismatchMessages(items)).toEqual(['AAPL: DB 3주 vs 브로커 3.4주 (불일치)']);
        expect(actionableItems(items)).toEqual([]);
    });

    it('봇 장부에 없는 보유는 알리기만 한다. 동기화가 고칠 것이 아니다', () => {
        const items = diffHoldings([], [us('AMD', 4.7, 150.25)]);
        expect(items).toEqual([{ action: 'orphan', symbol: 'AMD', brokerQuantity: 4 }]);
        expect(actionableItems(items)).toEqual([]);
    });

    it('ignores non-US and sub-share broker holdings', () => {
        const items = diffHoldings(
            [],
            [
                { symbol: 'ARM', quantity: 3, avgPrice: 100, currency: 'KRW', marketCountry: 'KR' },
                us('NVDA', 0.5, 800),
            ],
        );
        expect(items).toEqual([]);
    });

    it('accepts US holdings identified by country only', () => {
        const items = diffHoldings(
            [],
            [{ symbol: 'AMD', quantity: 1, avgPrice: 10, currency: '', marketCountry: 'US' }],
        );
        expect(items).toHaveLength(1);
    });

    it('sorts by symbol', () => {
        const items = diffHoldings([pos(1, 'NVDA', 1, '1')], [us('AMD', 1, 1)]);
        expect(items.map((i) => i.symbol)).toEqual(['AMD', 'NVDA']);
    });
});

describe('quantityMismatchMessages', () => {
    it('keeps the reconcile wording for every kind', () => {
        const items = diffHoldings(
            [pos(1, 'AAPL', 5, '1'), pos(2, 'NVDA', 3, '1')],
            [us('AAPL', 6, 1), us('AMD', 2, 5)],
        );
        expect(quantityMismatchMessages(items)).toEqual(
            [
                'AMD: 봇 주문의 결과를 모르는데 증권사에 봇 장부에 없는 2주가 있습니다',
                'AAPL: DB 5주 vs 브로커 6주 (불일치)',
                'NVDA: DB 3주 vs 브로커 0주 (불일치)',
            ].sort((a, b) => a.localeCompare(b)),
        );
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
        const frac = diffHoldings([pos(1, 'AAPL', 3, '100')], [us('AAPL', 3.4, 100)]);
        expect(hashSyncItems(frac as HoldingsSyncItem[])).toBe(hashSyncItems([]));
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
        // 봇 10 · 수동 5인데 브로커 11주: botHoldings는 10주로 맞춰 불일치 0건을 낸다.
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

describe('botHoldings: 봇의 것일 수 있는 만큼만 남긴다', () => {
    const map = (entries: Record<string, number> = {}) => new Map(Object.entries(entries));
    const bot = [pos(1, 'AAPL', 10, '180')];
    const messages = (held: BrokerHoldingLike[], open: typeof bot, manual = {}, unbooked = {}) =>
        quantityMismatchMessages(
            diffHoldings(open, botHoldings(held, open, map(manual), map(unbooked))),
        );

    it('봇 포지션과 딱 맞으면 그대로다(같은 객체)', () => {
        const h = us('AAPL', 10, 185);
        expect(botHoldings([h], bot, map(), map())[0]).toBe(h);
    });

    it('worst: 봇이 주문한 적 없는 주식은 내 것이다. 봇의 것으로 넣지도, 불일치로 알리지도 않는다', () => {
        const mine = [us('MSFT', 10, 458.97), us('NVDA', 200, 132.79)];
        expect(diffHoldings([], botHoldings(mine, [], map(), map()))).toEqual([]);
    });

    it('worst: 봇이 가진 종목을 직접 더 사도 봇의 수량과 평단은 그대로다', () => {
        const out = botHoldings([us('AAPL', 15, 176)], bot, map(), map());
        expect(out).toEqual([{ ...us('AAPL', 15, 176), quantity: 10, avgPrice: 0 }]);
        expect(diffHoldings(bot, out)).toEqual([]);
        // 앱에서 산 것이든, 앱 밖에서 산 것이든, 둘이 섞였든 같다.
        expect(messages([us('AAPL', 15, 176)], bot, { AAPL: 5 })).toEqual([]);
        expect(messages([us('AAPL', 15, 176)], bot, { AAPL: 3 })).toEqual([]);
    });

    it('봇이 낸 주문의 결말을 모르면 그만큼은 봇의 것일 수 있다. 넘는 것은 내 것이다', () => {
        expect(messages([us('AMD', 9, 100)], [], {}, { AMD: 4 })).toEqual([
            'AMD: 봇 주문의 결과를 모르는데 증권사에 봇 장부에 없는 4주가 있습니다',
        ]);
        expect(messages([us('AAPL', 15, 176)], bot, {}, { AAPL: 3 })).toEqual([
            'AAPL: DB 10주 vs 브로커 13주 (불일치)',
        ]);
        // 앱에서 산 몫을 먼저 뺀다.
        expect(messages([us('AMD', 5, 100)], [], { AMD: 3 }, { AMD: 4 })).toEqual([
            'AMD: 봇 주문의 결과를 모르는데 증권사에 봇 장부에 없는 2주가 있습니다',
        ]);
    });

    it('worst: 매입금액은 그대로인데 수량만 열 배면 산 것이 아니라 알아보지 못한 분할이다. 알린다', () => {
        expect(messages([us('AAPL', 100, 18.05)], bot)).toEqual([
            'AAPL: DB 10주 vs 브로커 100주 (불일치)',
        ]);
    });

    it('worst: 수동으로 산 주식을 앱 밖에서 팔았으면 장부의 수동 몫을 그대로 빼지 않는다. 봇 포지션이 줄어든 것처럼 보이면 안 된다', () => {
        // 장부상 수동 3주, 계좌에는 봇의 10주뿐.
        expect(messages([us('AAPL', 10, 180)], bot, { AAPL: 3 })).toEqual([]);
        // 계좌가 봇 포지션보다 적으면(봇 몫이 실제로 모자람) 불일치는 그대로 드러난다.
        expect(messages([us('AAPL', 8, 180)], bot, { AAPL: 3 })).toEqual([
            'AAPL: DB 10주 vs 브로커 8주 (불일치)',
        ]);
    });
});
