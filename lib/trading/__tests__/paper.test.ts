// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { price, redis } = vi.hoisted(() => ({
    price: { fetch: vi.fn<(symbol: string) => Promise<number | null>>() },
    redis: { client: null as null | { get: unknown; set: unknown } },
}));
vi.mock('../../data/live-price', () => ({ fetchLivePrice: (s: string) => price.fetch(s) }));
vi.mock('../_util', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../_util')>()),
    getTradingRedis: () => redis.client,
}));

import { paperBroker as paper, resetPaperAccount } from '../paper';

beforeEach(() => {
    resetPaperAccount();
    redis.client = null;
    price.fetch.mockReset().mockResolvedValue(100);
    delete process.env.PAPER_CASH_USD;
});
afterEach(() => {
    vi.useRealTimers();
});

describe('가상 계좌: 시작 현금', () => {
    it('기본 $10,000', async () => {
        expect(await paper.getBuyingPower('USD')).toBe(10_000);
        expect(await paper.getBuyingPower('KRW')).toBe(0);
        expect(await paper.getHoldings()).toEqual([]);
    });

    it('PAPER_CASH_USD로 정한다(0도 유효)', async () => {
        process.env.PAPER_CASH_USD = '2500.5';
        expect(await paper.getBuyingPower('USD')).toBe(2500.5);
        process.env.PAPER_CASH_USD = '0';
        expect(await paper.getBuyingPower('USD')).toBe(0);
    });

    it.each(['abc', '-1', ''])('edge: 읽을 수 없는 PAPER_CASH_USD=%j는 기본값', async (value) => {
        process.env.PAPER_CASH_USD = value;
        expect(await paper.getBuyingPower('USD')).toBe(10_000);
    });
});

describe('가상 계좌: 주문', () => {
    it('매수는 실시간 가격에 즉시 전량 체결되고 현금, 보유가 움직인다', async () => {
        const out = await paper.executeBuyOrder('AAPL', 10, 'c1');
        expect(out).toMatchObject({
            clientOrderId: 'c1',
            status: 'filled',
            filledQuantity: 10,
            avgFilledPrice: 100,
        });
        expect(out.orderId).toMatch(/^paper-/);
        expect(await paper.getBuyingPower('USD')).toBe(9000);
        expect(await paper.getHoldings()).toEqual([
            {
                symbol: 'AAPL',
                quantity: 10,
                avgPrice: 100,
                currentPrice: 100,
                pnl: 0,
                marketCountry: 'US',
                currency: 'USD',
            },
        ]);
        expect(await paper.getSellableQuantity('AAPL')).toBe(10);
    });

    it('추가 매수는 평단을 가중평균한다', async () => {
        await paper.executeBuyOrder('AAPL', 10);
        price.fetch.mockResolvedValue(130);
        await paper.executeBuyOrder('AAPL', 5);
        const [h] = await paper.getHoldings();
        expect(h.quantity).toBe(15);
        expect(h.avgPrice).toBe(110);
        expect(await paper.getBuyingPower('USD')).toBe(10_000 - 1000 - 650);
    });

    it('매도는 현금을 돌려주고, 전량이면 보유에서 사라진다', async () => {
        await paper.executeBuyOrder('AAPL', 10);
        price.fetch.mockResolvedValue(120);
        expect(await paper.executeSellOrder('AAPL', 4)).toMatchObject({
            status: 'filled',
            filledQuantity: 4,
            avgFilledPrice: 120,
        });
        expect(await paper.getSellableQuantity('AAPL')).toBe(6);
        // 부분 매도는 평단을 바꾸지 않는다.
        expect((await paper.getHoldings())[0].avgPrice).toBe(100);
        await paper.executeSellOrder('AAPL', 6);
        expect(await paper.getHoldings()).toEqual([]);
        expect(await paper.getSellableQuantity('AAPL')).toBe(0);
        expect(await paper.getBuyingPower('USD')).toBe(10_000 - 1000 + 480 + 720);
    });

    it('같은 clientOrderId는 같은 주문이다. 두 번 체결하지 않는다', async () => {
        const first = await paper.executeBuyOrder('AAPL', 10, 'approve-7');
        price.fetch.mockResolvedValue(999);
        const again = await paper.executeBuyOrder('AAPL', 10, 'approve-7');
        expect(again).toEqual(first);
        expect(await paper.getBuyingPower('USD')).toBe(9000);
    });

    it('worst: 가격을 못 읽으면 체결가를 지어내지 않고 거절한다. 장부는 그대로', async () => {
        for (const bad of [null, 0, -5, Number.NaN]) {
            price.fetch.mockResolvedValue(bad as number | null);
            expect(await paper.executeBuyOrder('AAPL', 1)).toMatchObject({
                status: 'rejected',
                rejectReason: 'no-price',
                orderId: '',
            });
        }
        price.fetch.mockRejectedValue(new Error('FMP quote 429'));
        expect(await paper.executeBuyOrder('AAPL', 1)).toMatchObject({ rejectReason: 'no-price' });
        expect(await paper.getBuyingPower('USD')).toBe(10_000);
    });

    it('worst: 현금보다 큰 매수는 거절: 딱 맞는 금액은 체결', async () => {
        expect(await paper.executeBuyOrder('AAPL', 101)).toMatchObject({
            status: 'rejected',
            rejectReason: 'insufficient-cash',
        });
        expect(await paper.executeBuyOrder('AAPL', 100)).toMatchObject({ status: 'filled' });
        expect(await paper.getBuyingPower('USD')).toBe(0);
    });

    it('worst: 보유보다 많이, 또는 없는 종목을 팔면 거절', async () => {
        expect(await paper.executeSellOrder('AAPL', 1)).toMatchObject({
            status: 'rejected',
            rejectReason: 'insufficient-holdings',
        });
        await paper.executeBuyOrder('AAPL', 3);
        expect(await paper.executeSellOrder('AAPL', 4)).toMatchObject({ status: 'rejected' });
        expect(await paper.getSellableQuantity('AAPL')).toBe(3);
    });

    it('edge: 잘못된 입력은 throw (다른 브로커와 같은 검증)', async () => {
        await expect(paper.executeBuyOrder('', 1)).rejects.toThrow('Invalid symbol');
        await expect(paper.executeBuyOrder('AAPL', 1.5)).rejects.toThrow('positive integer');
        await expect(paper.executeSellOrder('AAPL', 0)).rejects.toThrow('positive integer');
    });
});

describe('가상 계좌: 주문 조회', () => {
    it('getOrder는 체결된 주문을 돌려주고, 모르는 id는 throw', async () => {
        const { orderId } = await paper.executeBuyOrder('AAPL', 2);
        expect(await paper.getOrder(orderId)).toEqual({
            orderId,
            status: 'FILLED',
            filledQuantity: 2,
            avgFilledPrice: 100,
            canceledAt: null,
        });
        await expect(paper.getOrder('paper-nope')).rejects.toThrow('order not found');
    });

    it('listBrokerOrders는 종목과 KST 날짜 범위로 거른다', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        // 12-22 14:50 UTC = 12-22 23:50 KST
        vi.setSystemTime(new Date('2026-12-22T14:50:00Z'));
        await paper.executeBuyOrder('AAPL', 1);
        await paper.executeBuyOrder('MSFT', 1);
        // 12-22 15:10 UTC = 12-23 00:10 KST
        vi.setSystemTime(new Date('2026-12-22T15:10:00Z'));
        await paper.executeSellOrder('AAPL', 1);

        const on = async (from: string, to: string) =>
            (await paper.listBrokerOrders('AAPL', from, to)).map((o) => `${o.side}:${o.status}`);
        expect(await on('2026-12-22', '2026-12-22')).toEqual(['BUY:FILLED']);
        expect(await on('2026-12-23', '2026-12-23')).toEqual(['SELL:FILLED']);
        expect(await on('2026-12-22', '2026-12-23')).toEqual(['BUY:FILLED', 'SELL:FILLED']);
        expect(await on('2026-12-24', '2026-12-25')).toEqual([]);
        const [first] = await paper.listBrokerOrders('AAPL', '2026-12-22', '2026-12-22');
        expect(first).toMatchObject({ symbol: 'AAPL', quantity: 1, filledQuantity: 1 });
        expect(first.avgFilledPrice).toBeGreaterThan(0);
        expect(first.orderedAt).toEqual(new Date('2026-12-22T14:50:00Z'));
    });

    it('worst: 없는 주문이나 이미 체결된 주문의 취소, 정정은 throw (조용히 성공하면 취소된 것으로 읽는다)', async () => {
        await expect(paper.cancelOrder('paper-1')).rejects.toThrow('order not found');
        const { orderId } = await paper.executeBuyOrder('AAPL', 1);
        await expect(paper.cancelOrder(orderId)).rejects.toThrow('not open (FILLED)');
        await expect(paper.modifyOrder(orderId, 90, 'BUY')).rejects.toThrow('not open (FILLED)');
    });

    it('호가창은 없다: 잔량을 지어내지 않는다', async () => {
        expect(await paper.getOrderbook('AAPL')).toBeNull();
    });

    it('isUsMarketOpen은 항상 true (달력은 execute의 세션 게이트가 본다)', async () => {
        expect(await paper.isUsMarketOpen('2026-12-25')).toBe(true);
    });

    it('edge: 주문 기록은 최근 500건만 남긴다', async () => {
        process.env.PAPER_CASH_USD = '1000000';
        const first = await paper.executeBuyOrder('AAPL', 1);
        for (let i = 0; i < 500; i++) await paper.executeBuyOrder('AAPL', 1);
        await expect(paper.getOrder(first.orderId)).rejects.toThrow('order not found');
        expect(await paper.listBrokerOrders('AAPL', '0000-00-00', '9999-99-99')).toHaveLength(500);
    });
});

describe('가상 계좌: 지정가', () => {
    /** 12-22(화) 정규장 중(10:00 ET)과 마감 뒤(17:00 ET). */
    const OPEN = new Date('2026-12-22T15:00:00Z');
    const CLOSED = new Date('2026-12-22T22:00:00Z');
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(OPEN);
    });

    it('매수: 지금보다 싼 가격이면 대기하고 그만큼 현금을 묶는다. 가격이 닿으면 건 가격에 체결된다', async () => {
        const out = await paper.executeBuyOrder('AAPL', 10, 'l1', 95);
        expect(out).toMatchObject({ status: 'pending', filledQuantity: 0, clientOrderId: 'l1' });
        expect(out.avgFilledPrice).toBeUndefined();
        expect(await paper.getBuyingPower('USD')).toBe(10_000 - 950);
        expect(await paper.getHoldings()).toEqual([]);
        expect((await paper.getOrder(out.orderId)).status).toBe('PENDING');

        expect(await paper.listOpenOrders()).toEqual([
            {
                orderId: out.orderId,
                symbol: 'AAPL',
                side: 'BUY',
                type: 'limit',
                quantity: 10,
                filledQuantity: 0,
                limitPrice: 95,
                orderedAt: OPEN,
            },
        ]);
        expect(await paper.listReservedOrders()).toEqual([]);

        price.fetch.mockResolvedValue(94.2);
        expect(await paper.listOpenOrders()).toEqual([]);
        expect(await paper.getOrder(out.orderId)).toMatchObject({
            status: 'FILLED',
            filledQuantity: 10,
            avgFilledPrice: 95,
        });
        expect(await paper.getBuyingPower('USD')).toBe(10_000 - 950);
        expect(await paper.getSellableQuantity('AAPL')).toBe(10);
    });

    it('매도: 대기 중인 주식은 더 팔 수 없다. 취소하면 풀린다', async () => {
        await paper.executeBuyOrder('AAPL', 10);
        const { orderId } = await paper.executeSellOrder('AAPL', 6, 's1', 110);
        expect(await paper.getSellableQuantity('AAPL')).toBe(4);
        expect(await paper.executeSellOrder('AAPL', 5)).toMatchObject({
            status: 'rejected',
            rejectReason: 'insufficient-holdings',
        });
        await paper.cancelOrder(orderId);
        expect((await paper.getOrder(orderId)).status).toBe('CANCELED');
        expect(await paper.getSellableQuantity('AAPL')).toBe(10);
        // 취소된 주문은 가격이 닿아도 체결되지 않는다.
        price.fetch.mockResolvedValue(120);
        expect((await paper.getOrder(orderId)).filledQuantity).toBe(0);
    });

    it('바로 체결될 가격이면 시장 가격에 체결된다: 매수는 더 싸게, 매도는 더 비싸게', async () => {
        expect(await paper.executeBuyOrder('AAPL', 2, 'm1', 105)).toMatchObject({
            status: 'filled',
            avgFilledPrice: 100,
        });
        expect(await paper.executeSellOrder('AAPL', 2, 'm2', 98)).toMatchObject({
            status: 'filled',
            avgFilledPrice: 100,
        });
    });

    it('정정: 원주문은 REPLACED, 새 주문은 새 가격으로 대기한다. 묶인 현금도 새 가격으로', async () => {
        const { orderId } = await paper.executeBuyOrder('AAPL', 10, 'l1', 90);
        const next = await paper.modifyOrder(orderId, 92.5, 'BUY');
        expect(next.orderId).not.toBe(orderId);
        expect((await paper.getOrder(orderId)).status).toBe('REPLACED');
        expect((await paper.getOrder(next.orderId)).status).toBe('PENDING');
        expect(await paper.getBuyingPower('USD')).toBe(10_000 - 925);
        // 이미 정정된 주문은 다시 정정하거나 취소할 수 없다.
        await expect(paper.modifyOrder(orderId, 93, 'BUY')).rejects.toThrow('not open (REPLACED)');
        // 현금이 모자라는 가격으로는 바꿀 수 없다. 주문은 그대로 남는다.
        await expect(paper.modifyOrder(next.orderId, 1000.01, 'BUY')).rejects.toThrow(
            'insufficient-cash',
        );
        expect((await paper.getOrder(next.orderId)).status).toBe('PENDING');
        price.fetch.mockResolvedValue(92.5);
        expect(await paper.getOrder(next.orderId)).toMatchObject({ avgFilledPrice: 92.5 });
    });

    it('worst: 주문 하나를 볼 때는 그 종목의 시세만 묻는다. 예약이 많으면 호출이 제곱으로 늘어 손절이 볼 시세까지 막힌다', async () => {
        const { orderId } = await paper.executeBuyOrder('AAPL', 1, 'l1', 90);
        await paper.executeBuyOrder('MSFT', 1, 'l2', 90);
        await paper.executeBuyOrder('NVDA', 1, 'l3', 90);
        const asked = async (work: () => Promise<unknown>) => {
            price.fetch.mockClear();
            await work();
            return price.fetch.mock.calls.map(([symbol]) => symbol);
        };
        expect(await asked(() => paper.getOrder(orderId))).toEqual(['AAPL']);
        expect(await asked(() => paper.getSellableQuantity('MSFT'))).toEqual(['MSFT']);
        expect(
            await asked(() => paper.listBrokerOrders('NVDA', '2026-12-01', '2026-12-31')),
        ).toEqual(['NVDA']);
        expect(await asked(() => paper.cancelOrder(orderId))).toEqual(['AAPL']);
        // 현금과 보유, 걸린 주문 전체는 모든 종목을 맞춰야 안다.
        expect(await asked(() => paper.getBuyingPower('USD'))).toEqual(['MSFT', 'NVDA']);
    });

    it('worst: 묶인 현금은 다시 쓸 수 없다', async () => {
        await paper.executeBuyOrder('AAPL', 90, 'l1', 99);
        expect(await paper.executeBuyOrder('MSFT', 12)).toMatchObject({
            rejectReason: 'insufficient-cash',
        });
        expect(await paper.executeBuyOrder('MSFT', 11, 'l2', 99)).toMatchObject({
            status: 'pending',
        });
    });

    it('edge: 장이 닫혀 있으면 가격이 맞아도 대기한다. 그날 장이 열리면 체결된다', async () => {
        vi.setSystemTime(new Date('2026-12-23T13:00:00Z')); // 프리장
        const { orderId, status } = await paper.executeBuyOrder('AAPL', 1, 'l1', 105);
        expect(status).toBe('pending');
        expect((await paper.getOrder(orderId)).status).toBe('PENDING');
        vi.setSystemTime(new Date('2026-12-23T15:00:00Z'));
        expect((await paper.getOrder(orderId)).status).toBe('FILLED');
    });

    it('edge: 그 거래일이 끝나면(20:00 ET) 취소된다. 24시간이 되지 않았어도 다음 개장까지 남지 않고, 묶인 현금이 풀린다', async () => {
        const { orderId } = await paper.executeBuyOrder('AAPL', 1, 'l1', 50);
        vi.setSystemTime(CLOSED);
        expect((await paper.getOrder(orderId)).status).toBe('PENDING');
        vi.setSystemTime(new Date('2026-12-23T14:31:00Z')); // 다음 날 개장, 23시간 31분 뒤
        expect(await paper.getOrder(orderId)).toMatchObject({
            status: 'CANCELED',
            canceledAt: '2026-12-23T01:00:00.000Z',
        });
        expect(await paper.getBuyingPower('USD')).toBe(10_000);
    });

    it('취소한 주문은 취소한 시각을 말한다', async () => {
        const { orderId } = await paper.executeBuyOrder('AAPL', 1, 'l1', 50);
        vi.setSystemTime(new Date(OPEN.getTime() + 60_000));
        await paper.cancelOrder(orderId);
        expect((await paper.getOrder(orderId)).canceledAt).toBe('2026-12-22T15:01:00.000Z');
    });

    it('worst: 대기 중에 시세를 못 읽으면 그대로 대기한다. 접수도 시세 없이 된다', async () => {
        price.fetch.mockResolvedValue(null);
        const { orderId, status } = await paper.executeBuyOrder('AAPL', 1, 'l1', 150);
        expect(status).toBe('pending');
        price.fetch.mockRejectedValue(new Error('429'));
        expect((await paper.getOrder(orderId)).status).toBe('PENDING');
        const [row] = await paper.listBrokerOrders('AAPL', '2026-12-22', '2026-12-23');
        expect(row).toMatchObject({ orderId, status: 'PENDING' });
    });

    it('가격은 호가 단위로 맞춘다: $1 이상은 센트, 그 아래는 넷째 자리', async () => {
        await paper.executeBuyOrder('AAPL', 1, 'l1', 95.129);
        expect(await paper.getBuyingPower('USD')).toBeCloseTo(10_000 - 95.13, 9);
        await paper.executeBuyOrder('PENNY', 100, 'l2', 0.12345);
        expect(await paper.getBuyingPower('USD')).toBeCloseTo(10_000 - 95.13 - 12.35, 6);
        await expect(paper.executeBuyOrder('AAPL', 1, 'l3', 0)).rejects.toThrow('positive');
        await expect(paper.executeBuyOrder('AAPL', 1, 'l4', Number.NaN)).rejects.toThrow(
            'positive',
        );
    });
});

describe('가상 계좌: Redis 장부', () => {
    it('Redis가 있으면 `paper:account` 한 키에 읽고 쓴다(재시작해도 남는다)', async () => {
        const data = new Map<string, unknown>();
        redis.client = {
            get: vi.fn(async (key: string) => data.get(key) ?? null),
            set: vi.fn(async (key: string, value: unknown) => {
                data.set(key, structuredClone(value));
            }),
        };
        await paper.executeBuyOrder('AAPL', 10);
        expect([...data.keys()]).toEqual(['paper:account']);
        expect(data.get('paper:account')).toMatchObject({
            cash: 9000,
            holdings: { AAPL: { quantity: 10, avgPrice: 100 } },
        });
        // 프로세스 메모리를 비워도(재시작) 장부는 Redis에서 온다.
        resetPaperAccount();
        expect(await paper.getBuyingPower('USD')).toBe(9000);
        // 지정가가 생기기 전에 저장된 주문에는 상태가 없다. 체결된 주문으로 읽는다.
        const saved = data.get('paper:account') as { orders: Array<Record<string, unknown>> };
        const old = saved.orders[0]!;
        delete old.status;
        expect(await paper.getOrder(String(old.orderId))).toMatchObject({
            status: 'FILLED',
            filledQuantity: 10,
        });
        // 거절된 주문은 쓰지 않는다.
        const writes = (redis.client.set as ReturnType<typeof vi.fn>).mock.calls.length;
        await paper.executeSellOrder('MSFT', 1);
        expect((redis.client.set as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(writes);
    });
});

describe('가상 계좌: 동시 주문', () => {
    it('worst: 크론과 수동 주문이 겹쳐도 체결이 사라지지 않는다 (주문을 한 줄로 세운다)', async () => {
        // 시세 조회가 느려 두 주문의 읽고-고쳐-쓰기가 겹치는 상황.
        price.fetch.mockImplementation(
            () => new Promise((resolve) => setTimeout(() => resolve(100), 5)),
        );
        const outcomes = await Promise.all([
            paper.executeBuyOrder('AAPL', 3, 'cron-1'),
            paper.executeBuyOrder('AAPL', 2, 'manual-1'),
            paper.executeBuyOrder('NVDA', 1, 'manual-2'),
        ]);
        expect(outcomes.map((o) => o.status)).toEqual(['filled', 'filled', 'filled']);
        expect(await paper.getBuyingPower('USD')).toBe(10_000 - 600);
        expect(await paper.getSellableQuantity('AAPL')).toBe(5);
        expect(await paper.getSellableQuantity('NVDA')).toBe(1);
    });

    it('edge: 앞 주문이 던져도 뒤 주문은 나간다', async () => {
        price.fetch.mockResolvedValueOnce(100);
        const bad = paper.executeBuyOrder('', 1).catch((e: unknown) => e);
        const good = paper.executeBuyOrder('AAPL', 1);
        expect(await bad).toBeInstanceOf(Error);
        expect((await good).status).toBe('filled');
    });
});
