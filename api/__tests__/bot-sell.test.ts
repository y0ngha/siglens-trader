// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ sell: vi.fn(), buys: vi.fn(), cancel: vi.fn() }));
vi.mock('../../lib/trading/orders', () => ({
    executeSellOrder: (...a: unknown[]) => m.sell(...a),
}));
vi.mock('../../lib/db/manual-orders', () => ({
    getLiveManualBuys: (...a: unknown[]) => m.buys(...a),
    isLiveManualOrder: (o: { status: string }) => o.status === 'pending',
}));
vi.mock('../_lib/manual-orders', () => ({
    cancelManualOrder: (...a: unknown[]) => m.cancel(...a),
}));
import { sellForBot } from '../_lib/bot-sell';

const db = { fake: 'db' } as never;
const sell = () => sellForBot(db, 'NVDA', 5, 'key-1');
const rejected = (rejectReason?: string) => ({ status: 'rejected', orderId: '', rejectReason });
const filled = { status: 'filled', orderId: 'o-2', filledQuantity: 5 };
const waiting = { id: 7, status: 'pending' };

beforeEach(() => {
    vi.resetAllMocks();
    m.buys.mockResolvedValue([waiting]);
    m.cancel.mockResolvedValue({ ...waiting, status: 'canceled' });
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('sellForBot', () => {
    it('거절되지 않으면 그대로 한 번만 낸다. 걸린 매수를 건드리지 않는다', async () => {
        m.sell.mockResolvedValue(filled);
        expect(await sell()).toBe(filled);
        expect(m.sell.mock.calls).toEqual([['NVDA', 5, 'key-1']]);
        expect(m.buys).not.toHaveBeenCalled();
    });

    it.each([
        ['토스의 반대 주문 거절', 'opposite-pending-order-exists'],
        ['사유를 글로 주는 거절(메리츠)', '[3190] 반대 방향 주문 존재'],
        ['사유 없는 거절', undefined],
    ])(
        '%s: 걸린 매수를 취소하고 새 키로 다시 낸다. 청산이 막히면 안 된다',
        async (_name, reason) => {
            m.sell.mockResolvedValueOnce(rejected(reason)).mockResolvedValueOnce(filled);
            expect(await sell()).toBe(filled);
            expect(m.cancel).toHaveBeenCalledWith(db, waiting, 'canceled-for-bot');
            // 거절된 주문의 멱등 키를 다시 쓰면 같은 거절이 돌아온다.
            expect(m.sell.mock.calls[1]).toEqual(['NVDA', 5, expect.not.stringMatching(/^key-1$/)]);
        },
    );

    it('이유를 아는 다른 거절이면 운영자의 주문을 취소하지 않는다', async () => {
        m.sell.mockResolvedValue(rejected('order-hours-closed'));
        expect(await sell()).toMatchObject({ rejectReason: 'order-hours-closed' });
        expect(m.buys).not.toHaveBeenCalled();
        expect(m.sell).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['걸린 매수가 없다', () => m.buys.mockResolvedValue([])],
        ['취소가 실패했다', () => m.cancel.mockRejectedValue(new Error('down'))],
        ['취소가 아직 확정되지 않았다', () => m.cancel.mockResolvedValue(waiting)],
        ['장부를 못 읽었다', () => m.buys.mockRejectedValue(new Error('db down'))],
    ])('worst: %s: 처음의 거절을 그대로 돌려준다(다음 틱이 다시 낸다)', async (_name, arrange) => {
        arrange();
        m.sell.mockResolvedValue(rejected('opposite-pending-order-exists'));
        expect(await sell()).toMatchObject({ status: 'rejected' });
        expect(m.sell).toHaveBeenCalledTimes(1);
    });

    it('worst: 다시 낸 주문이 던지면 그대로 던진다. 결말을 모르는 주문을 거절로 닫지 않는다', async () => {
        m.sell
            .mockResolvedValueOnce(rejected('opposite-pending-order-exists'))
            .mockRejectedValueOnce(new Error('timeout'));
        await expect(sell()).rejects.toThrow('timeout');
    });
});
