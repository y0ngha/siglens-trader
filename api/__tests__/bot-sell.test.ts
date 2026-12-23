// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
    sell: vi.fn(),
    resting: vi.fn(),
    cancel: vi.fn(),
    getOrder: vi.fn(),
    update: vi.fn(),
    sellable: vi.fn(),
    net: vi.fn(),
    unbooked: vi.fn(),
}));
vi.mock('../../lib/trading/orders', () => ({
    executeSellOrder: (...a: unknown[]) => m.sell(...a),
    getOrder: (...a: unknown[]) => m.getOrder(...a),
}));
vi.mock('../../lib/trading/account', () => ({
    cancelOrder: (...a: unknown[]) => m.cancel(...a),
    getSellableQuantity: (...a: unknown[]) => m.sellable(...a),
}));
vi.mock('../../lib/db/queries', () => ({
    hasUnbookedBotSell: (...a: unknown[]) => m.unbooked(...a),
}));
vi.mock('../../lib/sleep', () => ({ sleep: async () => {} }));
vi.mock('../../lib/db/manual-orders', () => ({
    getLiveManualOrders: (...a: unknown[]) => m.resting(...a),
    getManualNetBySymbol: () => m.net(),
    isLiveManualOrder: (o: { status: string }) => o.status === 'pending',
    updateManualOrder: (...a: unknown[]) => m.update(...a),
}));
import { runWithBroker } from '../../lib/broker-context';
import { botSellable, sellForBot } from '../_lib/bot-sell';
import { inOrderQueue } from '../_lib/manual-orders';

const db = { fake: 'db' } as never;
const sell = (broker = 'toss') => runWithBroker(broker, () => sellForBot(db, 'NVDA', 5, 'key-1'));
const OPPOSITE = 'opposite-pending-order-exists';
const rejected = (rejectReason?: string) => ({ status: 'rejected', orderId: '', rejectReason });
const filled = { status: 'filled', orderId: 'o-2', filledQuantity: 5 };
const buy = { id: 7, side: 'buy', status: 'pending', brokerOrderId: 'b-7' };
/** 브로커가 말하는 걸린 매수의 상태. */
const now = (status: string, filledQuantity = 0) =>
    m.getOrder.mockResolvedValue({ status, filledQuantity });

beforeEach(() => {
    vi.resetAllMocks();
    process.env.BROKER = 'toss,meritz';
    m.resting.mockResolvedValue([buy]);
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
                expect.objectContaining({ status: 'canceled', rejectReason: 'canceled-for-bot' }),
            );
            // 거절된 주문의 멱등 키를 다시 쓰면 같은 거절이 돌아온다.
            expect(m.sell.mock.calls[1]).toEqual(['NVDA', 5, expect.not.stringMatching(/^key-1$/)]);
        },
    );

    it.each([
        ['toss', 'order-hours-closed'],
        ['toss', undefined], // 접수 뒤의 거절. 토스는 반대 주문이면 접수 전에 코드로 거절한다.
        ['meritz', 'EGW00200: 초당 거래건수를 초과하였습니다'],
        ['meritz', 'Meritz: exchange not found for NVDA'],
        ['meritz', '3011: 매도 가능 수량이 부족합니다'],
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
    ])('worst: %s: 처음의 거절을 그대로 돌려준다', async (_name, arrange) => {
        arrange();
        m.sell.mockResolvedValue(rejected(OPPOSITE));
        expect(await sell()).toMatchObject({ status: 'rejected' });
        expect(m.sell).toHaveBeenCalledTimes(1);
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

describe('botSellable: 봇이 지금 팔 수 있는 수량', () => {
    const read = () => runWithBroker('toss', () => botSellable(db, 'NVDA'));
    beforeEach(() => {
        m.sellable.mockResolvedValue(5);
        m.net.mockResolvedValue(new Map([['NVDA', 2]]));
        m.resting.mockResolvedValue([]);
        m.unbooked.mockResolvedValue(true);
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

    it('worst: 앞선 매도가 있는지 못 읽었으면 막지 않는다. 조회 한 번의 실패가 손절을 멈추면 안 된다', async () => {
        m.unbooked.mockRejectedValue(new Error('db down'));
        expect(await read()).toEqual({ quantity: 5, kept: 0 });
    });
});
