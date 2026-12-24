// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    sell: vi.fn(),
    buy: vi.fn(),
    resting: vi.fn(),
    note: vi.fn(),
    cancel: vi.fn(),
    getOrder: vi.fn(),
    update: vi.fn(),
    sellable: vi.fn(),
    holdings: vi.fn(),
    net: vi.fn(),
    unbooked: vi.fn(),
}));
vi.mock('../../lib/trading/orders', () => ({
    executeSellOrder: (...a: unknown[]) => m.sell(...a),
    executeBuyOrder: (...a: unknown[]) => m.buy(...a),
    getOrder: (...a: unknown[]) => m.getOrder(...a),
}));
vi.mock('../../lib/trading/account', () => ({
    cancelOrder: (...a: unknown[]) => m.cancel(...a),
    getSellableQuantity: (...a: unknown[]) => m.sellable(...a),
    getHoldings: () => m.holdings(),
}));
vi.mock('../../lib/db/queries', () => ({
    hasUnbookedBotSell: (...a: unknown[]) => m.unbooked(...a),
}));
vi.mock('../../lib/sleep', () => ({ sleep: async () => {} }));
vi.mock('../../lib/db/manual-orders', () => ({
    STILL_BLOCKED: 'resting-order-canceling',
    getLiveManualOrders: (...a: unknown[]) => m.resting(...a),
    getManualNetBySymbol: () => m.net(),
    isLiveManualOrder: (o: { status: string }) => o.status === 'pending',
    // 실제 장부처럼 undefined인 칸은 건드리지 않는다.
    updateManualOrder: (db: unknown, id: number, u: object) =>
        m.update(
            db,
            id,
            Object.fromEntries(Object.entries(u).filter(([, value]) => value !== undefined)),
        ),
    noteCancel: async (...a: unknown[]) =>
        (await m.note(...a)) ?? { rejectReason: null, cancelRequestedAt: null },
}));
import { runWithBroker } from '../../lib/broker-context';
import { botSellable, buyForBot, sellForBot } from '../_lib/bot-sell';
import { inOrderQueue } from '../_lib/manual-orders';

const db = { fake: 'db' } as never;
const sell = (broker = 'toss') => runWithBroker(broker, () => sellForBot(db, 'NVDA', 5, 'key-1'));
const OPPOSITE = 'opposite-pending-order-exists';
const rejected = (rejectReason?: string) => ({ status: 'rejected', orderId: '', rejectReason });
const filled = { status: 'filled', orderId: 'o-2', filledQuantity: 5 };
const buy = {
    id: 7,
    side: 'buy',
    status: 'pending',
    brokerOrderId: 'b-7',
    quantity: 5,
    filledQuantity: 0,
    limitPrice: '100',
    conditionId: null as number | null,
};
/** 브로커가 말하는 걸린 매수의 상태. */
const now = (status: string, filledQuantity = 0) =>
    m.getOrder.mockResolvedValue({ status, filledQuantity });

/** 앱이 취소하는 까닭과, 그것을 낸 시각. */
const because = (rejectReason: string) => ({ rejectReason, cancelRequestedAt: expect.any(Date) });

beforeEach(() => {
    vi.resetAllMocks();
    process.env.BROKER = 'toss,meritz';
    m.resting.mockResolvedValue([buy]);
    m.cancel.mockResolvedValue(undefined);
    now('CANCELED');
    m.update.mockImplementation(async (_db, _id, change) => ({ ...buy, ...change }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('sellForBot', () => {
    it('거절되지 않으면 그대로 한 번만 낸다. 걸린 매수를 건드리지 않는다', async () => {
        m.sell.mockResolvedValue(filled);
        expect(await sell()).toBe(filled);
        expect(m.sell.mock.calls).toEqual([['NVDA', 5, 'key-1']]);
        expect(m.resting).not.toHaveBeenCalled();
    });

    it.each([
        ['토스의 반대 주문 거절', 'toss', OPPOSITE],
        ['메리츠: 뜻을 모르는 글', 'meritz', '3190: 동일 종목 매수 주문 존재'],
        ['메리츠: 사유 없는 거절', 'meritz', undefined],
    ])(
        '%s: 걸린 매수를 취소하고 새 키로 다시 낸다. 청산이 막히면 안 된다',
        async (_name, broker, reason) => {
            m.sell.mockResolvedValueOnce(rejected(reason)).mockResolvedValueOnce(filled);
            expect(await sell(broker)).toBe(filled);
            expect(m.cancel).toHaveBeenCalledWith('b-7');
            expect(m.update).toHaveBeenCalledWith(
                db,
                7,
                expect.objectContaining({ status: 'canceled' }),
            );
            // 까닭은 취소를 내기 전에 적는다. 다른 조회가 취소를 먼저 보고 사람이 거둔 것으로 읽으면 안 된다.
            expect(m.note).toHaveBeenCalledWith(db, 7, because('canceled-for-bot'));
            expect(m.note.mock.invocationCallOrder[0]).toBeLessThan(
                m.cancel.mock.invocationCallOrder[0],
            );
            // 거절된 주문의 멱등 키를 다시 쓰면 같은 거절이 돌아온다.
            expect(m.sell.mock.calls[1]).toEqual([
                'NVDA',
                5,
                expect.not.stringMatching(/^key-1$/),
                undefined,
            ]);
        },
    );

    it('여럿이면 취소부터 모두 내고 확정은 함께 기다린다. 하나씩 기다리면 손절이 늦어진다', async () => {
        m.resting.mockResolvedValue(
            [1, 2, 3].map((id) => ({ ...buy, id, brokerOrderId: `b-${id}` })),
        );
        m.sell.mockResolvedValueOnce(rejected(OPPOSITE)).mockResolvedValueOnce(filled);
        expect(await sell()).toBe(filled);
        expect(m.cancel.mock.calls).toEqual([['b-1'], ['b-2'], ['b-3']]);
        expect(m.cancel.mock.invocationCallOrder[2]).toBeLessThan(
            m.getOrder.mock.invocationCallOrder[0],
        );
    });

    it.each([
        ['toss', 'order-hours-closed'],
        ['toss', undefined], // 접수 뒤의 거절. 토스는 반대 주문이면 접수 전에 코드로 거절한다.
        ['meritz', 'EGW00200: 초당 거래건수를 초과하였습니다'],
        ['meritz', 'Meritz: exchange not found for NVDA'],
        ['meritz', '3011: 매도 가능 수량이 부족합니다'],
        ['meritz', '3012: 주문 가능 수량을 초과하였습니다'],
        ['meritz', '3050: 장 종료 후 주문 불가'],
        ['meritz', '3051: 주문 시간이 아닙니다'],
    ])('worst: 무관한 거절이면 운영자의 주문을 취소하지 않는다: %s %j', async (broker, reason) => {
        m.sell.mockResolvedValue(rejected(reason));
        expect(await sell(broker)).toMatchObject({ status: 'rejected' });
        expect(m.resting).not.toHaveBeenCalled();
        expect(m.sell).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['걸린 주문이 없다', () => m.resting.mockResolvedValue([])],
        ['걸린 것이 매도다', () => m.resting.mockResolvedValue([{ ...buy, side: 'sell' }])],
    ])('worst: %s: 처음의 거절을 그대로 돌려준다', async (_name, arrange) => {
        arrange();
        m.sell.mockResolvedValue(rejected(OPPOSITE));
        expect(await sell()).toEqual(rejected(OPPOSITE));
        expect(m.sell).toHaveBeenCalledTimes(1);
    });

    describe.each([
        [
            '취소가 실패했고 아직 걸려 있다',
            () => {
                m.cancel.mockRejectedValue(new Error('down'));
                now('PENDING');
            },
        ],
        [
            '취소도 조회도 실패했다',
            () => {
                m.cancel.mockRejectedValue(new Error('down'));
                m.getOrder.mockRejectedValue(new Error('down'));
            },
        ],
        ['취소가 아직 확정되지 않았다', () => now('PENDING')],
        ['장부를 못 읽었다', () => m.resting.mockRejectedValue(new Error('db down'))],
        [
            '까닭을 적지 못해 취소를 내지 않았다',
            () => {
                m.note.mockRejectedValue(new Error('db down'));
                now('PENDING');
            },
        ],
    ])('%s', (_name, arrange) => {
        beforeEach(() => void arrange());

        it('worst: 그래도 한 번 더 낸다. 확인이 늦었을 뿐 이제 막는 것이 없을 수 있다', async () => {
            m.sell.mockResolvedValueOnce(rejected(OPPOSITE)).mockResolvedValueOnce(filled);
            expect(await sell()).toBe(filled);
        });

        it('worst: 여전히 막혀 있으면 거절이 아니라 "취소를 기다린다"다. 손절이 여기서 끝나면 안 된다', async () => {
            m.sell.mockResolvedValue(rejected(OPPOSITE));
            expect(await sell()).toEqual(rejected('resting-order-canceling'));
            expect(m.sell).toHaveBeenCalledTimes(2);
        });

        it('다른 까닭으로 거절됐으면 그 까닭이다', async () => {
            m.sell
                .mockResolvedValueOnce(rejected(OPPOSITE))
                .mockResolvedValueOnce(rejected('stock-restricted'));
            expect(await sell()).toEqual(rejected('stock-restricted'));
        });
    });

    it('worst: 거절과 취소 사이에 그 매수가 체결돼 취소가 실패해도, 이제 막는 것이 없으니 다시 낸다', async () => {
        m.sell.mockResolvedValueOnce(rejected(OPPOSITE)).mockResolvedValueOnce(filled);
        m.cancel.mockRejectedValue(new Error('이미 체결된 주문입니다.'));
        now('FILLED', 5);
        expect(await sell()).toBe(filled);
    });

    it('worst: 다시 낸 주문이 던지면 그대로 던진다. 결말을 모르는 주문을 거절로 닫지 않는다', async () => {
        m.sell
            .mockResolvedValueOnce(rejected(OPPOSITE))
            .mockRejectedValueOnce(new Error('timeout'));
        await expect(sell()).rejects.toThrow('timeout');
    });

    it('운영자가 그 주문을 정정하는 중이면 끝난 뒤에 치운다. 그래야 정정으로 생긴 주문까지 취소한다', async () => {
        let finishAmend = () => {};
        const amending = inOrderQueue(
            'toss',
            'NVDA',
            () => new Promise<void>((resolve) => (finishAmend = resolve)),
        );
        m.sell.mockResolvedValueOnce(rejected(OPPOSITE)).mockResolvedValueOnce(filled);
        const selling = sell();
        await new Promise((r) => setTimeout(r, 5));
        expect(m.sell).toHaveBeenCalledTimes(1);
        expect(m.resting).not.toHaveBeenCalled();
        finishAmend();
        await amending;
        expect(await selling).toBe(filled);
    });
});

describe('buyForBot', () => {
    const buyNow = () => runWithBroker('toss', () => buyForBot(db, 'NVDA', 5, 'key-1'));
    const target = { ...buy, id: 8, side: 'sell', brokerOrderId: 's-8', conditionId: 3 };

    it('거절되지 않으면 그대로 한 번만 낸다', async () => {
        m.buy.mockResolvedValue(filled);
        expect(await buyNow()).toBe(filled);
        expect(m.buy.mock.calls).toEqual([['NVDA', 5, 'key-1']]);
        expect(m.resting).not.toHaveBeenCalled();
    });

    it('예약이 걸어 둔 익절 때문에 거절되면 그것을 취소하고 다시 산다. 익절은 앱이 다시 건다', async () => {
        m.resting.mockResolvedValue([target]);
        m.buy.mockResolvedValueOnce(rejected(OPPOSITE)).mockResolvedValueOnce(filled);
        expect(await buyNow()).toBe(filled);
        expect(m.cancel.mock.calls).toEqual([['s-8']]);
        expect(m.note).toHaveBeenCalledWith(db, 8, because('canceled-for-bot'));
        expect(m.buy).toHaveBeenCalledTimes(2);
    });

    it('운영자가 직접 건 매도는 취소하지 않는다. 봇의 진입보다 운영자의 주문이 먼저다', async () => {
        m.resting.mockResolvedValue([{ ...target, conditionId: null }]);
        m.buy.mockResolvedValue(rejected(OPPOSITE));
        expect(await buyNow()).toMatchObject({ status: 'rejected' });
        expect(m.cancel).not.toHaveBeenCalled();
        expect(m.buy).toHaveBeenCalledTimes(1);
    });

    it('무관한 거절이면 익절을 건드리지 않는다', async () => {
        m.buy.mockResolvedValue(rejected('insufficient-buying-power'));
        expect(await buyNow()).toMatchObject({ status: 'rejected' });
        expect(m.resting).not.toHaveBeenCalled();
    });
});

/** 증권사의 보유 목록. */
const holds = (quantity: number, symbol = 'NVDA') =>
    m.holdings.mockResolvedValue([{ symbol, marketCountry: 'US', quantity }]);

describe('botSellable: 봇이 지금 팔 수 있는 수량', () => {
    const read = (needed = 5) => runWithBroker('toss', () => botSellable(db, 'NVDA', needed));
    beforeEach(() => {
        m.sellable.mockResolvedValue(5);
        m.net.mockResolvedValue(new Map([['NVDA', 2]]));
        m.resting.mockResolvedValue([]);
        m.unbooked.mockResolvedValue(true);
        holds(10);
    });

    it('앞선 매도의 결말을 알면 증권사의 수량 그대로다. 내 주식을 따로 세지 않는다', async () => {
        m.unbooked.mockResolvedValue(false);
        expect(await read()).toEqual({ quantity: 5, kept: 0 });
        expect(m.net).not.toHaveBeenCalled();
        m.sellable.mockRejectedValue(new Error('down'));
        // 모르면 가드 없이 낸다(null). 청산을 막지 않는다.
        expect(await read()).toEqual({ quantity: null, kept: 0 });
    });

    it('결말을 모르면 내 주식을 빼고 센다. 앱에서 산 것이 없으면 뺄 것도 없다', async () => {
        expect(await read()).toEqual({ quantity: 3, kept: 2 });
        m.net.mockResolvedValue(new Map());
        expect(await read()).toEqual({ quantity: 5, kept: 0 });
        m.sellable.mockRejectedValue(new Error('down'));
        expect(await read()).toEqual({ quantity: null, kept: 0 });
    });

    it('worst: 결말도 수량도 모르고 내 주식이 있으면 팔지 않는다. 확인 없이 내면 그 주식을 판다', async () => {
        m.sellable.mockRejectedValue(new Error('down'));
        expect(await read()).toEqual({ quantity: 0, kept: 2 });
    });

    describe('걸어 둔 수동 매도가 봇의 주식까지 묶고 있다(증권사 앱에서 내 주식을 팔았다)', () => {
        const resting = (id: number, conditionId: number | null) => ({
            ...buy,
            id,
            side: 'sell',
            brokerOrderId: `b-${id}`,
            conditionId,
        });
        let tied: Record<string, number>;
        beforeEach(() => {
            m.unbooked.mockResolvedValue(false);
            tied = { 'b-1': 5, 'b-2': 5 };
            m.sellable.mockImplementation(
                async () => 10 - Object.values(tied).reduce((sum, n) => sum + n, 0),
            );
            m.cancel.mockImplementation(async (id: string) => {
                delete tied[id];
            });
            m.resting.mockImplementation(async () =>
                [resting(1, null), resting(2, 9)].filter((o) => o.brokerOrderId in tied),
            );
            m.getOrder.mockImplementation(async (id: string) => ({
                status: id in tied ? 'PENDING' : 'CANCELED',
                filledQuantity: 0,
            }));
            m.update.mockImplementation(async (_db, id, change) => ({
                ...resting(id, null),
                ...change,
            }));
        });

        it('예약이 건 것부터 거두고 센다. 그것으로 되면 직접 건 것은 두고 본다', async () => {
            expect(await read()).toEqual({ quantity: 5, kept: 0 });
            expect(m.cancel.mock.calls).toEqual([['b-2']]);
            expect(m.note).toHaveBeenCalledWith(db, 2, because('canceled-for-bot'));
        });

        it('그래도 모자라면 직접 건 것도 거둔다. 봇의 청산이 막히면 안 된다', async () => {
            expect(await read(8)).toEqual({ quantity: 10, kept: 0 });
            expect(m.cancel.mock.calls).toEqual([['b-2'], ['b-1']]);
        });

        it('모자라지 않거나, 수량을 못 읽었거나, 앞선 매도의 결말을 모르면 건드리지 않는다', async () => {
            m.sellable.mockResolvedValue(5);
            await read();
            m.sellable.mockRejectedValue(new Error('down'));
            expect(await read()).toEqual({ quantity: null, kept: 0 });
            m.sellable.mockResolvedValue(0);
            m.unbooked.mockResolvedValue(true);
            await read();
            expect(m.cancel).not.toHaveBeenCalled();
        });

        it('취소가 확정되지 않으면 지금 팔 수 있는 만큼만 답한다', async () => {
            m.cancel.mockResolvedValue(undefined);
            expect(await read()).toEqual({ quantity: 0, kept: 0 });
        });
    });

    describe('worst: 매도 가능 수량이 한 번 모자라게 왔다', () => {
        beforeEach(() => {
            m.unbooked.mockResolvedValue(false);
            m.resting.mockResolvedValue([{ ...buy, side: 'sell', brokerOrderId: 's-1' }]);
        });

        it.each([
            ['다시 물으니 있다', [0, 5], 5],
            ['다시 물으니 조금 늘었다', [2, 5], 5],
            ['다시 묻지 못했다. 가드 없이 낸다', [0, null], null],
        ])(
            '%s: 직접 건 주문을 취소하지 않는다. 되돌려 놓을 수 없다',
            async (_name, answers, quantity) => {
                for (const n of answers) m.sellable.mockResolvedValueOnce(n);
                expect(await read()).toEqual({ quantity, kept: 0 });
                expect(m.cancel).not.toHaveBeenCalled();
            },
        );

        it.each([
            ['잔고도 비어 왔다', () => holds(0)],
            ['다른 종목만 왔다', () => holds(10, 'AAPL')],
            ['걸린 5주보다 적게 왔다', () => holds(4)],
        ])(
            '두 번 다 모자란데 %s: 걸린 매도보다 적을 수는 없다. 가드 없이 내고 직접 건 주문은 둔다',
            async (_name, answer) => {
                m.sellable.mockResolvedValue(0);
                answer();
                expect(await read()).toEqual({ quantity: null, kept: 0 });
                expect(m.cancel).not.toHaveBeenCalled();
            },
        );

        it('두 번 다 모자라고 잔고를 못 읽었으면 거둔다. 확인 하나의 실패가 봇의 청산을 막으면 안 된다', async () => {
            m.sellable.mockResolvedValue(0);
            m.holdings.mockRejectedValue(new Error('down'));
            await read();
            expect(m.cancel).toHaveBeenCalledWith('s-1');
        });

        it('첫 답이 맞고 두 번째가 비어 왔다: 많은 쪽을 믿는다', async () => {
            m.sellable.mockResolvedValueOnce(4).mockResolvedValue(0);
            m.resting.mockResolvedValue([]);
            expect(await read()).toEqual({ quantity: 4, kept: 0 });
        });
    });

    it('worst: 앞선 매도가 있는지 못 읽었으면 막지 않는다. 조회 한 번의 실패가 손절을 멈추면 안 된다', async () => {
        m.unbooked.mockRejectedValue(new Error('db down'));
        expect(await read()).toEqual({ quantity: 5, kept: 0 });
    });
});
