import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MyOrders, Waiting, type ListTab } from '../MyOrders';
import {
    api,
    ApiError,
    type Account,
    type BrokerReservation,
    type ConditionalOrder,
    type ManualOrder,
    type OutsideOrder,
} from '@/lib/api';
import { memoryStorage } from '@/lib/__tests__/memory-storage';
import { humanUser } from '@/test-utils/human-user';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: {
        getManualOrders: vi.fn(),
        getConditions: vi.fn(),
        getOutsideOrders: vi.fn(),
        cancelOutsideOrder: vi.fn(),
        amendOutsideOrder: vi.fn(),
        cancelOrder: vi.fn(),
        cancelCondition: vi.fn(),
        amendOrder: vi.fn(),
        amendCondition: vi.fn(),
        getQuote: vi.fn(),
    },
}));
const mocked = vi.mocked(api);

const order = (over: Partial<ManualOrder> = {}): ManualOrder => ({
    id: 1,
    broker: 'toss',
    symbol: 'NVDA',
    side: 'buy',
    quantity: 5,
    limitPrice: '190',
    status: 'pending',
    filledQuantity: 0,
    filledPrice: null,
    rejectReason: null,
    createdAt: '2026-12-22T15:00:00Z',
    resolvedAt: null,
    ...over,
});
const reservation = (over: Partial<ConditionalOrder> = {}): ConditionalOrder => ({
    id: 1,
    broker: 'meritz',
    symbol: 'AAPL',
    side: 'sell',
    quantity: 3,
    condition: 'price_lte',
    triggerPrice: '150',
    triggerBasis: null,
    triggerPct: null,
    status: 'active',
    state: 'watching',
    startsAt: null,
    expiresAt: '2100-01-01T00:00:00Z',
    firedPrice: null,
    manualOrderId: null,
    note: null,
    groupId: null,
    createdAt: '2026-12-22T14:00:00Z',
    resolvedAt: null,
    ...over,
});
/** 메리츠 앱에서 낸 주문. */
const outside = (over: Partial<OutsideOrder> = {}): OutsideOrder => ({
    broker: 'meritz',
    orderId: '20261222-100',
    symbol: 'KO',
    side: 'buy',
    type: 'limit',
    quantity: 6,
    filledQuantity: 0,
    limitPrice: 62.15,
    orderedAt: '2026-12-22T17:00:00Z',
    ...over,
});
const brokerReservation = (over: Partial<BrokerReservation> = {}): BrokerReservation => ({
    broker: 'meritz',
    id: '20261222-7',
    symbol: 'AAPL',
    side: 'sell',
    type: 'limit',
    quantity: 2,
    filledQuantity: 0,
    limitPrice: 181.5,
    from: '2026-12-31',
    to: '2026-12-31',
    at: 'close-10',
    startsAt: null,
    ...over,
});
const fromBroker = (
    orders: OutsideOrder[],
    reserved: BrokerReservation[] = [],
    failed: string[] = [],
) => mocked.getOutsideOrders.mockResolvedValue({ orders, reserved, failed });
const account: Account = {
    broker: 'toss',
    cash: 1000,
    error: null,
    holdings: [
        {
            symbol: 'AAPL',
            quantity: 10,
            avgPrice: 100,
            currentPrice: 110,
            botQuantity: 4,
            manualQuantity: 6,
        },
        {
            symbol: 'TSLA',
            quantity: 1,
            avgPrice: 300,
            currentPrice: 280,
            botQuantity: 0,
            manualQuantity: 1,
        },
    ],
};

const onPick = vi.fn();
function Harness({
    account: a,
    accounts,
    tab,
}: {
    account: Account;
    accounts?: Account[];
    tab: ListTab | null;
}) {
    const [chosen, setChosen] = useState<ListTab | null>(tab);
    return (
        <MyOrders
            account={a}
            accounts={accounts}
            chosenTab={chosen}
            onTab={setChosen}
            onPick={onPick}
        />
    );
}
let client: QueryClient;
function renderList(over: { account?: Account; accounts?: Account[]; tab?: ListTab } = {}) {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <Harness
                account={over.account ?? account}
                accounts={over.accounts}
                tab={over.tab ?? null}
            />
        </QueryClientProvider>,
    );
    return humanUser();
}
const items = () => screen.getAllByRole('listitem').map((li) => li.textContent);

afterEach(() => vi.useRealTimers());
beforeEach(() => {
    vi.resetAllMocks();
    // 지난 24시간의 실패를 센다.
    vi.setSystemTime(new Date('2026-12-22T18:00:00Z'));
    mocked.getManualOrders.mockResolvedValue([]);
    mocked.getConditions.mockResolvedValue([]);
    fromBroker([]);
    mocked.cancelOutsideOrder.mockResolvedValue({ quantity: 6, pending: false });
    mocked.amendOutsideOrder.mockResolvedValue({ ok: true });
    mocked.cancelOrder.mockImplementation(async (id) => ({
        order: order({ id, status: 'canceled', resolvedAt: '2026-12-22T15:01:00Z' }),
    }));
    mocked.cancelCondition.mockResolvedValue({ order: reservation({ status: 'canceled' }) });
    mocked.amendOrder.mockResolvedValue({ order: order() });
    mocked.amendCondition.mockResolvedValue({ order: reservation() });
});

describe('MyOrders', () => {
    it('고르기 전에는 대기 주문이 있으면 대기, 없으면 보유를 보여준다', async () => {
        renderList();
        expect(await screen.findByRole('tab', { name: '보유', selected: true })).toBeVisible();
        expect(screen.getByRole('tab', { name: '대기' })).toBeInTheDocument();
    });

    it('대기: 지정가 주문과 예약을 함께, 계좌와 조건을 붙여 보여준다', async () => {
        mocked.getManualOrders.mockResolvedValue([
            order({ status: 'partial', filledQuantity: 2 }),
            order({ id: 2, limitPrice: null, status: 'submitted' }),
            order({ id: 3, status: 'filled', resolvedAt: '2026-12-22T15:00:00Z' }),
        ]);
        mocked.getConditions.mockResolvedValue([
            reservation({ groupId: 'g1', note: '주문 거절: insufficient-cash' }),
            reservation({
                id: 2,
                condition: 'at_open',
                triggerPrice: null,
                state: 'scheduled',
                startsAt: new Date(2026, 11, 23, 23, 31).toISOString(),
            }),
            reservation({ id: 3, status: 'expired', state: null }),
            reservation({
                id: 4,
                condition: 'price_gte',
                triggerPrice: '170',
                groupId: 'g1',
                state: 'placed',
            }),
        ]);
        renderList();
        expect(await screen.findByRole('tab', { name: '대기 5', selected: true })).toBeVisible();
        const rows = items();
        expect(rows).toHaveLength(5);
        expect(rows[0]).toContain('매수 NVDA 5주$190.00토스, 지정가, 5주 중 2주 체결');
        expect(rows[1]).toContain('시장가토스, 접수 중');
        // 시장가는 정정할 가격이 없다.
        expect(rows[1]).not.toContain('정정');
        // 손절은 증권사 앱에 없다. 거기서 찾다가 안 걸린 줄 알면 안 된다.
        expect(rows[2]).toMatch(/\$150\.00 이하가 되면 시장가감시 중, 메리츠 앱에는 없음, .*까지/);
        expect(rows[2]).toContain('손절, 익절 세트');
        // 사유에 섞인 코드는 말로 바꾼다.
        expect(rows[2]).toContain('주문 거절: 주문 가능 금액이 부족합니다');
        // 다른 날이면 날짜도 적는다(시험을 도는 곳의 시간대에 따라 오늘일 수도, 내일일 수도 있다).
        expect(rows[3]).toMatch(/정규장이 열리면 시장가(12\. 23\. )?23:31에 메리츠로 주문, .*까지/);
        expect(rows[4]).toMatch(/익절 AAPL 3주\$170\.00 지정가메리츠에 주문됨, .*까지/);
    });

    describe('한 종목의 손절, 익절 창 안에서는 짧게', () => {
        const pair = [
            reservation({ id: 1, groupId: 'g1' }),
            reservation({
                id: 4,
                condition: 'price_gte',
                triggerPrice: '170',
                groupId: 'g1',
                state: 'placed',
                filledQuantity: 1,
            }),
        ];
        const renderBrief = (reservations: ConditionalOrder[]) =>
            render(
                <QueryClientProvider client={new QueryClient()}>
                    <Waiting brief orders={[]} reservations={reservations} />
                </QueryClientProvider>,
            );

        it('가격과 수량을 한 줄에, 이미 아는 것은 뺀다. 고치고 취소하는 버튼은 그대로다', () => {
            renderBrief(pair);
            const [stop, target] = items();
            expect(stop).toMatch(
                /^손절 \$150\.00 시장가 3주감시 중, 메리츠 앱에는 없음, [\d. :]+까지, 세트수정취소$/,
            );
            expect(target).toMatch(
                /^익절 \$170\.00 3주메리츠에 주문됨, 1주 체결됨, [\d. :]+까지, 세트수정취소$/,
            );
            // 어느 종목의 무엇을 취소하는지는 버튼의 이름에 남는다.
            expect(screen.getByRole('button', { name: 'AAPL 손절 3주 취소' })).toBeInTheDocument();
            // 바로 아래가 고치는 칸이다. 전체 취소는 대기 목록에 있다.
            expect(screen.queryByRole('button', { name: '전체 취소' })).not.toBeInTheDocument();
        });

        it('worst: 지정가로 걸려 있지 않은 익절은 시장가라고 적는다. 증권사가 받지 않아 앱이 지켜보거나, 이미 시장가로 나갔다', () => {
            const target = { condition: 'price_gte', triggerPrice: '170' } as const;
            renderBrief([
                reservation({ id: 1, ...target, state: 'watching', note: 'order-refused' }),
                reservation({ id: 2, ...target, state: 'placed', atMarket: true }),
            ]);
            const [watched, sold] = items();
            expect(watched).toMatch(/^익절 \$170\.00 시장가 3주감시 중, 메리츠 앱에는 없음, /);
            expect(sold).toMatch(/^익절 \$170\.00 시장가 3주메리츠에 주문됨, /);
        });

        it('worst: 걸지 못한 까닭과, 가격이 아닌 예약의 조건은 줄이지 않는다', () => {
            renderBrief([
                reservation({ id: 1, note: '주문 거절: insufficient-cash' }),
                reservation({ id: 2, condition: 'at_open', triggerPrice: null }),
            ]);
            const [refused, timed] = items();
            expect(refused).toContain('주문 거절: 주문 가능 금액이 부족합니다');
            expect(timed).toContain('정규장이 열리면 시장가');
        });
    });

    it('증권사에 걸린 예약의 주문은 예약 한 줄로만 보인다. 일부 체결은 거기에 적는다', async () => {
        mocked.getManualOrders.mockResolvedValue([
            order({ broker: 'meritz', symbol: 'AAPL', side: 'sell', conditionId: 1 }),
        ]);
        mocked.getConditions.mockResolvedValue([
            reservation({
                condition: 'price_gte',
                triggerPrice: '170',
                state: 'placed',
                quantity: 2,
                filledQuantity: 1,
            }),
        ]);
        renderList();
        expect(await screen.findByRole('tab', { name: '대기 1', selected: true })).toBeVisible();
        expect(items()).toHaveLength(1);
        expect(items()[0]).toContain('익절 AAPL 2주$170.00 지정가메리츠에 주문됨, 1주 체결됨');
    });

    it('worst: 예약은 끝났는데 주문의 취소가 확정되지 않았으면 그 주문이 보인다', async () => {
        mocked.getManualOrders.mockResolvedValue([order({ conditionId: 1 })]);
        mocked.getConditions.mockResolvedValue([reservation({ status: 'canceled', state: null })]);
        renderList();
        expect(await screen.findByRole('tab', { name: '대기 1', selected: true })).toBeVisible();
        expect(items()[0]).toContain('매수 NVDA 5주$190.00토스, 지정가, 미체결');
    });

    it('취소는 한 번 누르면 나간다', async () => {
        mocked.getManualOrders.mockResolvedValue([order()]);
        mocked.getConditions.mockResolvedValue([reservation()]);
        mocked.cancelOrder.mockImplementation(async () => {
            const canceled = order({ status: 'canceled', resolvedAt: '2026-12-22T15:01:00Z' });
            mocked.getManualOrders.mockResolvedValue([canceled]);
            return { order: canceled };
        });
        const user = renderList();
        await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 취소' }));
        expect(mocked.cancelOrder).toHaveBeenCalledWith(1);
        // 비슷한 줄이 여럿이다. 무엇을 취소했는지 가격까지 말한다.
        expect(await screen.findByRole('status')).toHaveTextContent(
            'NVDA 5주 매수 주문($190.00)을 취소했습니다.',
        );
        // 취소하면 아래 줄이 올라온다. 이어서 닿은 손가락이 그 줄까지 취소하지 않는다.
        const next = screen.getByRole('button', { name: 'AAPL 손절 3주 취소' });
        await waitFor(() => expect(next).toBeDisabled());
        await waitFor(() => expect(next).toBeEnabled(), { timeout: 2000 });
        await user.click(next);
        expect(mocked.cancelCondition).toHaveBeenCalledWith(1);
        await waitFor(() =>
            expect(screen.getByRole('status')).toHaveTextContent(
                'AAPL 3주 손절 예약($150.00 이하가 되면 시장가)을 취소했습니다.',
            ),
        );
    });

    it('worst: 목록을 연 버튼을 두 번 두드린 손가락이 방금 나타난 취소를 누르지 않는다', async () => {
        mocked.getManualOrders.mockResolvedValue([order()]);
        mocked.getConditions.mockResolvedValue([reservation()]);
        renderList();
        const buttons = await screen.findAllByRole('button', { name: /취소$/ });
        for (const button of buttons.slice(0, 2)) fireEvent.click(button);
        expect(mocked.cancelOrder).not.toHaveBeenCalled();
        expect(mocked.cancelCondition).not.toHaveBeenCalled();
    });

    it('일부 체결된 뒤 취소했으면 거둔 수량을 말한다. 체결된 것까지 취소했다고 하지 않는다', async () => {
        mocked.getManualOrders.mockResolvedValue([order()]);
        mocked.getConditions.mockResolvedValue([reservation({ quantity: 8 })]);
        mocked.cancelOrder.mockResolvedValue({
            order: order({
                status: 'partial',
                filledQuantity: 2,
                resolvedAt: '2026-12-22T15:01:00Z',
            }),
        });
        mocked.cancelCondition.mockResolvedValue({ order: reservation({ quantity: 6 }) });
        const user = renderList();
        await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 취소' }));
        expect(await screen.findByText(/^NVDA 3주 매수 주문/)).toBeInTheDocument();
        const next = screen.getByRole('button', { name: 'AAPL 손절 8주 취소' });
        await waitFor(() => expect(next).toBeEnabled(), { timeout: 2000 });
        await user.click(next);
        expect(await screen.findByText(/^AAPL 6주 손절 예약/)).toBeInTheDocument();
    });

    it('증권사가 받지 않아 앱이 지켜보는 예약은 시장가로 나간다고 적는다', async () => {
        mocked.getConditions.mockResolvedValue([
            reservation({ condition: 'price_gte', triggerPrice: '170', state: 'watching' }),
        ]);
        renderList();
        await screen.findByRole('tab', { name: '대기 1', selected: true });
        expect(items()[0]).toContain('$170.00 이상이 되면 시장가감시 중');
    });

    it('worst: 고치는 사이 다 체결돼 예약이 끝났으면 수정했다고 하지 않는다', async () => {
        mocked.getConditions.mockResolvedValue([reservation({ state: 'placed' })]);
        mocked.amendCondition.mockResolvedValue({ order: reservation({ status: 'canceled' }) });
        const user = renderList();
        await user.click(await screen.findByRole('button', { name: 'AAPL 손절 3주 수정' }));
        fireEvent.change(screen.getByLabelText('바꿀 수량'), { target: { value: '2' } });
        await user.click(screen.getByRole('button', { name: '수정하기' }));
        expect(await screen.findByRole('status')).toHaveTextContent(
            '그사이 바꾸려던 만큼 체결돼 나머지를 취소했습니다.',
        );
    });

    it('worst: 취소의 답을 받지 못했으면 실패했다고 하지 않는다', async () => {
        mocked.getManualOrders.mockResolvedValue([order()]);
        mocked.cancelOrder.mockRejectedValue(new TypeError('Failed to fetch'));
        const user = renderList();
        await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 취소' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '답을 받지 못했습니다. 취소됐을 수 있으니 목록을 확인하세요.',
        );
    });

    it('팔 주식이 없는 매도 예약은 그렇다고 적는다. 보유를 못 읽은 계좌의 것은 적지 않는다', async () => {
        const none = /지금은 팔 주식이 없습니다/;
        mocked.getConditions.mockResolvedValue([
            reservation({ broker: 'toss' }),
            reservation({ id: 2, broker: 'toss', symbol: 'NVDA' }),
            reservation({ id: 3, broker: 'meritz', symbol: 'NVDA' }),
        ]);
        renderList({
            accounts: [account, { broker: 'meritz', cash: null, error: '점검', holdings: null }],
        });
        await screen.findByRole('tab', { name: '대기 3' });
        expect(items().map((row) => none.test(row ?? ''))).toEqual([false, true, false]);
    });

    describe('누른 그때부터 목록에서 사라질 때까지', () => {
        /** 처음 한 번만 답하고, 그 뒤의 다시 읽기는 끝나지 않는다. 서버는 목록을 주기 전에 증권사에 하나씩 묻는다. */
        const readOnce = (orders: ManualOrder[], reservations: ConditionalOrder[] = []) => {
            mocked.getManualOrders
                .mockResolvedValueOnce(orders)
                .mockReturnValue(new Promise(() => {}));
            mocked.getConditions
                .mockResolvedValueOnce(reservations)
                .mockReturnValue(new Promise(() => {}));
        };
        const two = [order(), order({ id: 2, symbol: 'KO', limitPrice: '60' })];
        const canceled = (o: ManualOrder) => ({
            order: { ...o, status: 'canceled', resolvedAt: '2026-12-22T15:01:00Z' },
        });
        const symbols = () => items().map((text) => /NVDA|KO|AAPL/.exec(text ?? '')?.[0]);

        it('worst: 누른 줄만 바로 "취소 중"이 된다. 답이 오면 다시 읽기를 기다리지 않고 바로 사라진다', async () => {
            readOnce(two);
            let answer!: (value: { order: ManualOrder }) => void;
            mocked.cancelOrder.mockReturnValue(new Promise((resolve) => (answer = resolve)));
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 취소' }));
            const [pressed, other] = screen.getAllByRole('listitem');
            expect(await within(pressed!).findByText('취소 중')).toBeVisible();
            expect(within(pressed!).queryByRole('button', { name: /취소$/ })).toBeNull();
            expect(within(pressed!).getByRole('button', { name: /정정$/ })).toBeDisabled();
            // 다른 줄은 기다리지 않고 누를 수 있다.
            expect(within(other!).getByRole('button', { name: 'KO 매수 5주 취소' })).toBeEnabled();
            await act(async () => answer(canceled(two[0]!)));
            await waitFor(() => expect(symbols()).toEqual(['KO']));
            expect(screen.getByRole('status')).toHaveTextContent(
                'NVDA 5주 매수 주문($190.00)을 취소했습니다.',
            );
            expect(screen.getByRole('tab', { name: '대기 1' })).toBeVisible();
        });

        it('worst: 예약을 취소하면 증권사에 걸어 둔 주문도 같이 사라진다. 따로 한 줄로 나타나지 않는다', async () => {
            const resting = order({ id: 9, symbol: 'AAPL', side: 'sell', conditionId: 1 });
            readOnce(
                [two[1]!, resting],
                [reservation({ condition: 'price_gte', state: 'placed' })],
            );
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'AAPL 익절 3주 취소' }));
            await waitFor(() => expect(symbols()).toEqual(['KO']));
            expect(screen.getByRole('status')).toHaveTextContent(
                '예약($150.00 지정가)을 취소했습니다.',
            );
        });

        it('증권사 앱에서 낸 주문도 바로 사라진다', async () => {
            readOnce([two[1]!]);
            mocked.getOutsideOrders
                .mockResolvedValueOnce({
                    orders: [outside({ symbol: 'NVDA' })],
                    reserved: [],
                    failed: [],
                })
                .mockReturnValue(new Promise(() => {}));
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 6주 취소' }));
            await waitFor(() => expect(symbols()).toEqual(['KO']));
        });

        it('worst: 그사이 체결됐으면 그 줄도 바로 사라진다. 까닭 옆에 살아 있는 것처럼 남지 않는다', async () => {
            readOnce(two);
            const filled = order({
                status: 'filled',
                filledQuantity: 5,
                resolvedAt: '2026-12-22T15:01:00Z',
            });
            mocked.cancelOrder.mockRejectedValue(
                new ApiError(
                    409,
                    JSON.stringify({ error: '이미 체결된 주문입니다.', order: filled }),
                ),
            );
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 취소' }));
            expect(await screen.findByRole('alert')).toHaveTextContent('이미 체결된 주문입니다.');
            await waitFor(() => expect(symbols()).toEqual(['KO']));
        });

        it('실패하면 다시 누를 수 있다', async () => {
            readOnce(two);
            mocked.cancelOrder.mockRejectedValue(
                new ApiError(502, '{"error":"취소하지 못했습니다"}'),
            );
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 취소' }));
            expect(await screen.findByRole('alert')).toHaveTextContent('취소하지 못했습니다');
            expect(screen.queryByText('취소 중')).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'NVDA 매수 5주 취소' })).toBeEnabled();
        });

        it('다른 줄이 움직여 잠깐 잠긴 동안, 고치던 칸이 보내는 중이라고 하지 않는다', async () => {
            mocked.getManualOrders.mockResolvedValue(two);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'KO 매수 5주 정정' }));
            fireEvent.change(screen.getByLabelText('가격'), { target: { value: '59' } });
            act(() => client.setQueryData(['manual-orders', 30], [two[1]!]));
            const send = screen.getByRole('button', { name: '정정하기' });
            await waitFor(() => expect(send).toBeDisabled());
            expect(send).toHaveTextContent('정정하기');
        });

        it('worst: 겹쳐 누른 것 가운데 앞의 것이 실패했으면 뒤의 성공이 그 말을 덮지 않는다', async () => {
            readOnce(two);
            let refuse!: (err: unknown) => void;
            let accept!: (value: ReturnType<typeof canceled>) => void;
            mocked.cancelOrder
                .mockReturnValueOnce(new Promise((_, no) => (refuse = no)))
                .mockReturnValueOnce(new Promise((ok) => (accept = ok)));
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 취소' }));
            await user.click(screen.getByRole('button', { name: 'KO 매수 5주 취소' }));
            await act(async () => refuse(new ApiError(502, '{"error":"취소하지 못했습니다"}')));
            expect(screen.getByRole('alert')).toHaveTextContent('취소하지 못했습니다');
            await act(async () => accept(canceled(two[1]!)));
            await waitFor(() => expect(symbols()).toEqual(['NVDA']));
            expect(screen.getByRole('alert')).toHaveTextContent('취소하지 못했습니다');
            expect(screen.queryByRole('status')).not.toBeInTheDocument();
            // 다시 누르면 앞의 말은 지운다.
            mocked.cancelOrder.mockResolvedValueOnce(canceled(two[0]!));
            const again = screen.getByRole('button', { name: 'NVDA 매수 5주 취소' });
            await waitFor(() => expect(again).toBeEnabled(), { timeout: 2000 });
            await user.click(again);
            expect(await screen.findByRole('status')).toHaveTextContent('을 취소했습니다.');
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        });

        it('마지막 하나를 취소해도 대기에 머문다. 저절로 보유로 넘어가면 결과를 읽을 새가 없다', async () => {
            readOnce([two[0]!]);
            mocked.cancelOrder.mockResolvedValue(canceled(two[0]!));
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 취소' }));
            expect(await screen.findByText('대기 중인 주문이 없습니다.')).toBeVisible();
            expect(screen.getByRole('tab', { name: '대기', selected: true })).toBeVisible();
            expect(screen.getByRole('status')).toHaveTextContent('을 취소했습니다.');
        });

        it('줄이 저절로 사라져도(체결) 1초 동안은 취소를 받지 않는다. 아래 줄이 손가락 밑으로 올라온다', async () => {
            mocked.getManualOrders.mockResolvedValue(two);
            renderList();
            await screen.findByRole('button', { name: 'NVDA 매수 5주 취소' });
            act(() => client.setQueryData(['manual-orders', 30], [two[1]!]));
            const next = await screen.findByRole('button', { name: 'KO 매수 5주 취소' });
            await waitFor(() => expect(next).toBeDisabled());
            await waitFor(() => expect(next).toBeEnabled(), { timeout: 2000 });
        });

        describe('같은 주문을 보여주는 다른 목록(대기 창)', () => {
            const renderBoth = (onLate = vi.fn()) => {
                client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
                const Both = () => {
                    const [isOpen, setOpen] = useState(true);
                    return (
                        <QueryClientProvider client={client}>
                            {isOpen && <Waiting orders={two} reservations={[]} onLate={onLate} />}
                            <Waiting orders={two} reservations={[]} />
                            <button onClick={() => setOpen(false)}>창 닫기</button>
                        </QueryClientProvider>
                    );
                };
                render(<Both />);
                return { user: humanUser(), onLate };
            };

            it('어느 쪽에서 눌렀든 둘 다 "취소 중"이고, 전체 취소는 그것을 빼고 센다', async () => {
                mocked.cancelOrder.mockReturnValue(new Promise(() => {}));
                const { user } = renderBoth();
                await user.click(screen.getAllByRole('button', { name: 'NVDA 매수 5주 취소' })[0]!);
                expect(await screen.findAllByText('취소 중')).toHaveLength(2);
                // 하나만 남아 전체 취소가 없다.
                expect(screen.queryByRole('button', { name: '전체 취소' })).not.toBeInTheDocument();
            });

            it('worst: 결과를 말한 순간 목록이 닫히면 밖에서 이어 말한다', async () => {
                mocked.cancelOrder.mockResolvedValue(canceled(two[0]!));
                const { user, onLate } = renderBoth();
                await user.click(screen.getAllByRole('button', { name: 'NVDA 매수 5주 취소' })[0]!);
                await screen.findByRole('status');
                fireEvent.click(screen.getByRole('button', { name: '창 닫기' }));
                expect(onLate).toHaveBeenCalledWith({
                    ok: true,
                    text: 'NVDA 5주 매수 주문($190.00)을 취소했습니다.',
                });
            });
        });

        describe('증권사가 요청만 받고 아직 확정하지 않았을 때', () => {
            beforeEach(() => {
                vi.useFakeTimers({ shouldAdvanceTime: true });
                vi.setSystemTime(new Date('2026-12-22T18:00:00Z'));
            });
            const press = async (name: string) => {
                const user = renderList();
                await user.click(await screen.findByRole('button', { name }));
                return user;
            };
            const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

            it('사라질 때까지 "취소 중"이다. 확정되면 취소했다고 말한다. 거둔 수량은 마지막에 본 것이다', async () => {
                mocked.getManualOrders.mockResolvedValue(two);
                mocked.cancelOrder.mockResolvedValue({ order: two[0]! });
                await press('NVDA 매수 5주 취소');
                await pass(2500);
                expect(screen.getByText('취소 중')).toBeVisible();
                expect(screen.queryByRole('status')).not.toBeInTheDocument();
                mocked.getManualOrders.mockResolvedValue([
                    two[1]!,
                    order({
                        status: 'partial',
                        filledQuantity: 2,
                        resolvedAt: '2026-12-22T18:00:03Z',
                    }),
                ]);
                await pass(1100);
                expect(screen.getByRole('status')).toHaveTextContent(
                    'NVDA 3주 매수 주문($190.00)을 취소했습니다.',
                );
                expect(symbols()).toEqual(['KO']);
            });

            it('worst: 지켜보는 사이 다 체결됐으면 취소했다고 하지 않는다', async () => {
                mocked.getManualOrders.mockResolvedValue(two);
                mocked.cancelOrder.mockResolvedValue({ order: two[0]! });
                await press('NVDA 매수 5주 취소');
                mocked.getManualOrders.mockResolvedValue([
                    order({
                        status: 'filled',
                        filledQuantity: 5,
                        resolvedAt: '2026-12-22T18:00:03Z',
                    }),
                ]);
                await pass(1100);
                expect(screen.getByRole('alert')).toHaveTextContent('이미 체결된 주문입니다.');
            });

            it('worst: 지켜보는 사이 증권사 앱에서 정정됐으면 취소했다고 하지 않는다. 이은 주문이 살아 있다', async () => {
                mocked.getManualOrders.mockResolvedValue(two);
                mocked.cancelOrder.mockResolvedValue({ order: two[0]! });
                await press('NVDA 매수 5주 취소');
                const next = order({ id: 3, limitPrice: '189' });
                mocked.getManualOrders.mockResolvedValue([
                    next,
                    order({ status: 'replaced', resolvedAt: '2026-12-22T18:00:03Z' }),
                ]);
                await pass(1100);
                expect(screen.getByRole('alert')).toHaveTextContent('이미 정정된 주문입니다.');
            });

            it('증권사가 느려 목록이 3초 넘게 걸려도 어떻게 끝났는지 본다. 서버가 증권사를 3초까지 기다린다', async () => {
                mocked.getManualOrders.mockResolvedValue(two);
                mocked.cancelOrder.mockResolvedValue({ order: two[0]! });
                await press('NVDA 매수 5주 취소');
                const filled = { status: 'filled', filledQuantity: 5 } as const;
                mocked.getManualOrders.mockImplementation(
                    () =>
                        new Promise((ok) =>
                            setTimeout(
                                () =>
                                    ok([order({ ...filled, resolvedAt: '2026-12-22T18:00:03Z' })]),
                                3400,
                            ),
                        ),
                );
                await pass(4600);
                expect(screen.getByRole('alert')).toHaveTextContent(
                    'NVDA 매수: 이미 체결된 주문입니다.',
                );
            });

            it('worst: 끝내 확정되지 않으면 요청했다고 하고, 다시 누를 수 있다', async () => {
                mocked.getManualOrders.mockResolvedValue(two);
                mocked.cancelOrder.mockResolvedValue({ order: two[0]! });
                await press('NVDA 매수 5주 취소');
                await pass(12_000);
                expect(screen.getByRole('status')).toHaveTextContent(
                    'NVDA 5주 매수 주문($190.00)의 취소를 요청했습니다.',
                );
                expect(screen.getByRole('button', { name: 'NVDA 매수 5주 취소' })).toBeEnabled();
            });

            it('worst: 목록을 다시 읽는 것이 끝나지 않아도 그 줄이 "취소 중"에 갇히지 않는다', async () => {
                mocked.getManualOrders.mockResolvedValue(two);
                mocked.cancelOrder.mockImplementation(async () => {
                    mocked.getManualOrders.mockReturnValue(new Promise(() => {}));
                    return { order: two[0]! };
                });
                await press('NVDA 매수 5주 취소');
                await pass(15_000);
                expect(screen.getByRole('status')).toHaveTextContent('의 취소를 요청했습니다.');
                expect(screen.getByRole('button', { name: 'NVDA 매수 5주 취소' })).toBeEnabled();
            });

            describe('예약이면 그것이 증권사에 걸어 둔 주문이 끝날 때까지다', () => {
                const target = reservation({ condition: 'price_gte', state: 'placed' });
                const ended = {
                    ...target,
                    status: 'canceled',
                    state: null,
                    resolvedAt: '2026-12-22T18:00:01Z',
                };
                const resting = (over: Partial<ManualOrder> = {}) =>
                    order({
                        id: 9,
                        symbol: 'AAPL',
                        side: 'sell',
                        quantity: 3,
                        conditionId: 1,
                        ...over,
                    });
                /** 예약을 취소했는데 그 주문은 아직이다. */
                const start = async () => {
                    mocked.getManualOrders.mockResolvedValue([resting()]);
                    mocked.getConditions.mockResolvedValue([target]);
                    mocked.cancelCondition.mockImplementation(async () => {
                        mocked.getConditions.mockResolvedValue([ended]);
                        return { order: ended, pending: true, placedId: 9 };
                    });
                    return press('AAPL 익절 3주 취소');
                };

                it('한 주도 체결되지 않고 끝나면 목록에 없다. 그러면 취소된 것이다', async () => {
                    await start();
                    await pass(1100);
                    expect(items()).toEqual([expect.stringMatching(/AAPL 3주.*취소 중$/)]);
                    mocked.getManualOrders.mockResolvedValue([]);
                    await pass(1100);
                    expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
                    expect(screen.getByRole('status')).toHaveTextContent(
                        'AAPL 3주 익절 예약($150.00 지정가)을 취소했습니다.',
                    );
                });

                it('worst: 그사이 팔렸으면 취소했다고 하지 않는다', async () => {
                    await start();
                    mocked.getManualOrders.mockResolvedValue([
                        resting({
                            status: 'filled',
                            filledQuantity: 3,
                            resolvedAt: '2026-12-22T18:00:02Z',
                        }),
                    ]);
                    await pass(1100);
                    expect(screen.getByRole('alert')).toHaveTextContent('이미 체결된 주문입니다.');
                });

                it('worst: 주문이 걸렸는지 모르는 채면(확인 필요) 요청했다고만 한다. 증권사에 남아 있을 수 있다', async () => {
                    await start();
                    mocked.getManualOrders.mockResolvedValue([resting({ status: 'error' })]);
                    await pass(12_000);
                    expect(screen.getByRole('status')).toHaveTextContent(
                        'AAPL 3주 익절 예약($150.00 지정가)의 취소를 요청했습니다.',
                    );
                });

                it('worst: 목록을 못 읽은 것을 끝난 것으로 읽지 않는다', async () => {
                    await start();
                    mocked.getManualOrders.mockRejectedValue(new Error('boom'));
                    await pass(12_000);
                    expect(screen.getByRole('status')).toHaveTextContent('의 취소를 요청했습니다.');
                });

                it('worst: 증권사 앱에서 정정해 이어진 주문이 살아 있으면 취소했다고 하지 않는다', async () => {
                    await start();
                    mocked.getManualOrders.mockResolvedValue([
                        resting({ id: 10, limitPrice: '151' }),
                    ]);
                    await pass(12_000);
                    expect(screen.getByRole('status')).toHaveTextContent('의 취소를 요청했습니다.');
                });

                it('예약은 이미 끝났고 남은 주문을 직접 취소해도, 목록에서 없어지면 취소된 것이다', async () => {
                    mocked.getManualOrders.mockResolvedValue([resting()]);
                    mocked.getConditions.mockResolvedValue([ended]);
                    mocked.cancelOrder.mockResolvedValue({ order: resting() });
                    await press('AAPL 매도 3주 취소');
                    mocked.getManualOrders.mockResolvedValue([]);
                    await pass(1100);
                    expect(screen.getByRole('status')).toHaveTextContent(
                        'AAPL 3주 매도 주문($190.00)을 취소했습니다.',
                    );
                    expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
                });

                it('worst: 그 주문이 맨 위에 새로 나타나 다른 줄이 손가락 밑으로 오면 잠깐 받지 않는다. 손절이 확인 없이 취소된다', async () => {
                    const stop = reservation({ id: 2, symbol: 'KO', condition: 'price_lte' });
                    mocked.getManualOrders.mockResolvedValue([resting()]);
                    mocked.getConditions.mockResolvedValue([stop, target]);
                    mocked.cancelCondition.mockImplementation(async () => {
                        mocked.getConditions.mockResolvedValue([stop, ended]);
                        return new Promise(() => {});
                    });
                    await press('AAPL 익절 3주 취소');
                    expect(symbols()).toEqual(['KO', 'AAPL']);
                    for (let i = 0; symbols()[0] === 'KO' && i < 300; i++) await pass(20);
                    // 누르던 둘째 자리에 다른 종목의 손절이 와 있다.
                    expect(symbols()).toEqual(['AAPL', 'KO']);
                    const other = screen.getByRole('button', { name: 'KO 손절 3주 취소' });
                    expect(other).toBeDisabled();
                    await pass(1100);
                    expect(other).toBeEnabled();
                });

                it('worst: 전체 취소는 그 주문을 따로 세거나 또 취소하지 않는다', async () => {
                    const user = await start();
                    mocked.getManualOrders.mockResolvedValue([resting(), ...two]);
                    await pass(4500);
                    expect(symbols()).toEqual(['AAPL', 'NVDA', 'KO']);
                    const all = screen.getByRole('button', { name: '전체 취소' });
                    await user.click(all);
                    expect(all).toHaveTextContent('한 번 더 누르면 2건 모두 취소');
                    mocked.cancelOrder.mockImplementation(async (id) =>
                        canceled(two.find((o) => o.id === id)!),
                    );
                    await user.click(all);
                    await pass(100);
                    expect(mocked.cancelOrder.mock.calls.map(([id]) => id)).toEqual([1, 2]);
                });
            });
        });
    });

    it('worst: 그사이 체결됐으면 서버의 사유를 보여준다', async () => {
        mocked.getManualOrders.mockResolvedValue([order()]);
        mocked.cancelOrder.mockRejectedValue(
            new ApiError(409, JSON.stringify({ error: '이미 체결된 주문입니다.' })),
        );
        const user = renderList();
        await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 취소' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('이미 체결된 주문입니다.');
    });

    describe('정정', () => {
        const field = (label: string, value: string) =>
            fireEvent.change(screen.getByLabelText(label), { target: { value } });

        it('그 자리에서 가격만 고치면 가격만 보낸다. 수량은 남은 수량에서 시작한다', async () => {
            mocked.getManualOrders.mockResolvedValue([order({ filledQuantity: 2 })]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
            expect(screen.getByLabelText('바꿀 수량')).toHaveValue('3');
            expect(screen.getByRole('button', { name: '정정하기' })).toBeDisabled();
            field('가격', '190.10');
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            expect(mocked.amendOrder).toHaveBeenCalledWith(1, { limitPrice: 190.1 });
            expect(await screen.findByRole('status')).toHaveTextContent('정정했습니다.');
            expect(screen.queryByLabelText('가격')).not.toBeInTheDocument();
        });

        it('가격을 10% 넘게 바꾸면 한 번 더 묻는다. 고치는 동안 "취소"는 숨긴다', async () => {
            mocked.getManualOrders.mockResolvedValue([order()]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
            expect(
                screen.queryByRole('button', { name: 'NVDA 매수 5주 취소' }),
            ).not.toBeInTheDocument();
            field('가격', '19');
            expect(screen.getByText('지금 걸린 가격보다 90% 낮습니다.')).toBeInTheDocument();
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            const again = screen.getByRole('button', { name: '한 번 더 누르면 정정하기' });
            expect(mocked.amendOrder).not.toHaveBeenCalled();
            // 그사이 가격을 고치면 처음부터 다시 묻는다.
            field('가격', '18');
            expect(again).toHaveTextContent('정정하기');
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            await user.click(screen.getByRole('button', { name: '한 번 더 누르면 정정하기' }));
            expect(mocked.amendOrder).toHaveBeenCalledWith(1, { limitPrice: 18 });
        });

        it.each([
            ['매수를 올리면', order(), '195', true],
            ['매수를 내리면', order(), '185', false],
            ['매도를 내리면', order({ side: 'sell' }), '185', true],
            ['매도를 올리면', order({ side: 'sell' }), '195', false],
        ])('worst: %s 바로 체결될 수 있다', async (_name, row, price, asks) => {
            mocked.getManualOrders.mockResolvedValue([row]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: /정정$/ }));
            field('가격', price);
            expect(!!screen.queryByText('현재가를 지나면 바로 체결됩니다.')).toBe(asks);
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            expect(mocked.amendOrder).toHaveBeenCalledTimes(asks ? 0 : 1);
        });

        describe('주문 창과 같은 가격칸이다', () => {
            beforeEach(() => vi.stubGlobal('localStorage', memoryStorage()));
            afterEach(() => void vi.unstubAllGlobals());
            const price = () => screen.getByLabelText('가격');
            const flip = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
            const at = (now: number, over = {}) =>
                mocked.getQuote.mockResolvedValue({ price: now, extended: null, ...over } as never);

            it('보고 있지 않은 종목이어도 그 종목의 현재가와 내 평단에서 잰다', async () => {
                at(110);
                mocked.getManualOrders.mockResolvedValue([
                    order({ symbol: 'TSLA', side: 'sell', quantity: 1, limitPrice: '330' }),
                ]);
                const user = renderList();
                await user.click(await screen.findByRole('button', { name: 'TSLA 매도 1주 정정' }));
                expect(mocked.getQuote).toHaveBeenCalledWith('TSLA', expect.anything());
                // 평단 $300, 1주.
                expect(await screen.findByText('현재가에서 +200.0%')).toBeInTheDocument();
                expect(screen.getByText('+$30.00 (+10.0%)')).toBeInTheDocument();
                await user.click(screen.getByRole('radio', { name: '평단' }));
                flip('가격 늘리기');
                expect(price()).toHaveValue('333.00');
                flip('평단 +20%');
                expect(price()).toHaveValue('360.00');
            });

            it('worst: 평단은 그 주문의 계좌의 것이다. 같은 종목을 두 계좌가 들고 있어도 그렇다', async () => {
                at(300);
                const other = { ...account.holdings![1]!, avgPrice: 200 };
                mocked.getManualOrders.mockResolvedValue([
                    order({
                        broker: 'meritz',
                        symbol: 'TSLA',
                        side: 'sell',
                        quantity: 1,
                        limitPrice: '330',
                    }),
                ]);
                const meritz = { ...account, broker: 'meritz', holdings: [other] };
                const user = renderList({ accounts: [account, meritz] });
                await user.click(await screen.findByRole('button', { name: 'TSLA 매도 1주 정정' }));
                expect(screen.getByText('+$130.00 (+65.0%)')).toBeInTheDocument();
            });

            it('들고 있는 종목을 더 사는 주문에는 손익이 없다', async () => {
                at(300);
                mocked.getManualOrders.mockResolvedValue([
                    order({ symbol: 'TSLA', limitPrice: '270' }),
                ]);
                const user = renderList();
                await user.click(await screen.findByRole('button', { name: 'TSLA 매수 5주 정정' }));
                expect(await screen.findByText('현재가에서 -10.0%')).toBeInTheDocument();
                expect(screen.queryByText(/^[+-]\$/)).not.toBeInTheDocument();
                await user.click(screen.getByRole('radio', { name: '평단' }));
                flip('평단 -5%');
                expect(price()).toHaveValue('285.00');
            });

            it('익절은 목록에서도 가격칸에서도 초록이다. 손절은 빨강이다', async () => {
                at(160);
                mocked.getConditions.mockResolvedValue([
                    reservation(),
                    reservation({ id: 2, condition: 'price_gte', triggerPrice: '180' }),
                ]);
                const user = renderList();
                expect(await screen.findByText('손절')).toHaveClass('text-red-400');
                expect(screen.getByText('익절')).toHaveClass('text-green-400');
                await user.click(screen.getByRole('button', { name: 'AAPL 익절 3주 수정' }));
                expect(screen.getByTestId('price-role')).toHaveClass('text-green-400');
            });

            it('정규장 밖이면 지금 거래되는 가격에서 잰다. +를 누르면 현재가에 붙는다', async () => {
                at(200, { extended: { price: 191 } });
                mocked.getManualOrders.mockResolvedValue([order()]);
                const user = renderList();
                await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
                expect(await screen.findByText('현재가에서 -0.5%')).toBeInTheDocument();
                flip('가격 늘리기');
                expect(price()).toHaveValue('191.00');
                // 산 적이 없는 종목이다.
                expect(screen.getByRole('radio', { name: '평단' })).toBeDisabled();
            });

            it('worst: 시세를 못 읽어도 고칠 수 있다. +, −는 적힌 가격에서 움직인다', async () => {
                mocked.getQuote.mockRejectedValue(new Error('offline'));
                mocked.getManualOrders.mockResolvedValue([order()]);
                const user = renderList();
                await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
                flip('가격 줄이기');
                expect(price()).toHaveValue('188.10');
                await user.click(screen.getByRole('button', { name: '정정하기' }));
                expect(mocked.amendOrder).toHaveBeenCalledWith(1, { limitPrice: 188.1 });
            });

            const held = { state: 'placed' } as const;
            it.each([
                ['sell', 'price_lte', {}, '손절', '손절 시장가', ['-3%', '-5%', '-10%']],
                ['sell', 'price_gte', held, '익절', '익절 지정가', ['+5%', '+10%', '+20%']],
                // 증권사가 받지 않아 앱이 지켜보는 익절은 시장가로 나간다.
                ['sell', 'price_gte', {}, '익절', '익절 시장가', ['+5%', '+10%', '+20%']],
                ['buy', 'price_lte', held, '매수', '저가 매수 지정가', ['-3%', '-5%', '-10%']],
                ['buy', 'price_gte', {}, '매수', '돌파 매수 시장가', ['+3%', '+5%']],
            ] as const)(
                '예약이면 무엇인지 이름에 적고, 그 일에 맞는 배지를 준다: %s %s %o',
                async (side, condition, over, action, name, percents) => {
                    at(160);
                    mocked.getConditions.mockResolvedValue([
                        reservation({ side, condition, ...over }),
                    ]);
                    const user = renderList();
                    const edit = `AAPL ${action} 3주 수정`;
                    await user.click(await screen.findByRole('button', { name: edit }));
                    expect(screen.getByTestId('price-role').parentElement).toHaveTextContent(name);
                    await screen.findByRole('button', { name: `현재가 ${percents[0]}` });
                    const chips = within(screen.getByRole('group', { name: /가격 고르기$/ }));
                    expect(chips.getAllByRole('button').map((b) => b.textContent)).toEqual(
                        percents,
                    );
                },
            );

            it('worst: 걸자마자 나갈 가격은 고를 수 없다. 평단이 현재가보다 높으면 평단 -3%도 현재가 위다', async () => {
                at(80);
                mocked.getConditions.mockResolvedValue([
                    reservation({ broker: 'toss', symbol: 'TSLA', triggerPrice: '70' }),
                ]);
                const other = { ...account.holdings![1]!, avgPrice: 85 };
                const user = renderList({ account: { ...account, holdings: [other] } });
                await user.click(await screen.findByRole('button', { name: 'TSLA 손절 3주 수정' }));
                await user.click(screen.getByRole('radio', { name: '평단' }));
                expect(screen.getByRole('button', { name: '평단 -3%' })).toBeDisabled();
                expect(screen.getByRole('button', { name: '평단 -10%' })).toBeEnabled();
            });

            it('worst: 현재가에 닿는 정정은 바로 체결된다. 한 번 더 묻는다', async () => {
                at(100);
                mocked.getManualOrders.mockResolvedValue([
                    order({ side: 'sell', quantity: 1, limitPrice: '101' }),
                ]);
                const user = renderList();
                await user.click(await screen.findByRole('button', { name: 'NVDA 매도 1주 정정' }));
                await screen.findByText('현재가에서 +1.0%');
                flip('가격 줄이기');
                expect(price()).toHaveValue('100.00');
                expect(screen.getByText('바로 체결되는 가격입니다.')).toBeInTheDocument();
                await user.click(screen.getByRole('button', { name: '정정하기' }));
                expect(mocked.amendOrder).not.toHaveBeenCalled();
                // 아직 현재가 위면 묻지 않는다.
                field('가격', '100.5');
                expect(screen.queryByText(/바로 체결/)).not.toBeInTheDocument();
                await user.click(screen.getByRole('button', { name: '정정하기' }));
                expect(mocked.amendOrder).toHaveBeenCalledWith(1, { limitPrice: 100.5 });
            });

            it('바로 체결될 값이면 멀어지는 쪽으로 옮겨도 묻는다. 수량만 줄이면 묻지 않는다', async () => {
                at(180);
                mocked.getManualOrders.mockResolvedValue([order()]);
                const user = renderList();
                await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
                await screen.findByText('현재가에서 +5.6%');
                field('가격', '189');
                expect(screen.getByText('바로 체결되는 가격입니다.')).toBeInTheDocument();
                field('가격', '190');
                field('바꿀 수량', '4');
                expect(screen.queryByText(/바로 체결/)).not.toBeInTheDocument();
            });

            it('worst: 닿지 않아도 체결되는 쪽으로 많이 옮겼으면 묻는다. 화면의 시세보다 실제 값이 먼저 움직였을 수 있다', async () => {
                at(100);
                mocked.getManualOrders.mockResolvedValue([
                    order({ side: 'sell', quantity: 1, limitPrice: '110' }),
                ]);
                const user = renderList();
                await user.click(await screen.findByRole('button', { name: 'NVDA 매도 1주 정정' }));
                await screen.findByText('현재가에서 +10.0%');
                field('가격', '103');
                expect(screen.getByText('현재가를 지나면 바로 체결됩니다.')).toBeInTheDocument();
                await user.click(screen.getByRole('button', { name: '정정하기' }));
                expect(mocked.amendOrder).not.toHaveBeenCalled();
            });

            it('worst: 앞에서 받아 둔 묵은 시세로 열리면 처음부터 모르는 것으로 둔다. 새로 받으면 그때부터 잰다', async () => {
                let answer: (q: never) => void = () => {};
                mocked.getQuote.mockReturnValue(new Promise((ok) => (answer = ok)) as never);
                mocked.getManualOrders.mockResolvedValue([
                    order({ side: 'sell', limitPrice: '110' }),
                ]);
                const user = renderList();
                client.setQueryData(
                    ['quote', 'NVDA'],
                    { price: 200, extended: null },
                    {
                        updatedAt: Date.now() - 600_000,
                    },
                );
                await user.click(await screen.findByRole('button', { name: 'NVDA 매도 5주 정정' }));
                expect(screen.queryByText(/현재가에서/)).not.toBeInTheDocument();
                await act(async () => answer({ price: 100, extended: null } as never));
                expect(await screen.findByText('현재가에서 +10.0%')).toBeInTheDocument();
            });

            it('worst: 새 시세가 한동안 오지 않으면 현재가를 모르는 것으로 둔다. 묵은 가격에서 몇 %라고 하지 않는다', async () => {
                vi.useFakeTimers({
                    shouldAdvanceTime: true,
                    now: new Date('2026-12-22T18:00:00Z'),
                });
                at(100);
                mocked.getManualOrders.mockResolvedValue([
                    order({ side: 'sell', limitPrice: '110' }),
                ]);
                renderList();
                fireEvent.click(await screen.findByRole('button', { name: 'NVDA 매도 5주 정정' }));
                await screen.findByText('현재가에서 +10.0%');
                mocked.getQuote.mockRejectedValue(new Error('offline'));
                await act(() => vi.advanceTimersByTimeAsync(21_000));
                expect(screen.queryByText(/현재가에서/)).not.toBeInTheDocument();
                expect(screen.queryByRole('button', { name: /^현재가/ })).not.toBeInTheDocument();
                // 그래도 고칠 수 있다. 얼마나 옮겼는지로 묻는다.
                field('가격', '108');
                expect(screen.getByText('현재가를 지나면 바로 체결됩니다.')).toBeInTheDocument();
            });
        });

        it('예약은 서버가 막아 주므로 묻지 않는다', async () => {
            mocked.getConditions.mockResolvedValue([reservation()]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'AAPL 손절 3주 수정' }));
            field('조건 가격', '145');
            await user.click(screen.getByRole('button', { name: '수정하기' }));
            expect(mocked.amendCondition).toHaveBeenCalledWith(1, { triggerPrice: 145 });
        });

        it('worst: 증권사가 접수만 했으면 정정했다고 하지 않는다. 아직 거절될 수 있다', async () => {
            mocked.getManualOrders.mockResolvedValue([order({ filledQuantity: 2 })]);
            mocked.amendOrder.mockResolvedValue({ order: order(), pending: true });
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
            field('바꿀 수량', '2');
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            // 남은 3주를 2주로. 그때까지 체결된 것이 2주인 것을 알고 정했다.
            expect(mocked.amendOrder).toHaveBeenCalledWith(1, {
                limitPrice: 190,
                quantity: 2,
                filled: 2,
            });
            expect(await screen.findByRole('status')).toHaveTextContent(
                '정정을 요청했습니다. 목록에서 확인하세요.',
            );
        });

        it('worst: 앞서 낸 정정이 확정되기 전에는 고칠 수 없다. 그 가격에 걸려 있다고도 하지 않는다', async () => {
            mocked.getManualOrders.mockResolvedValue([order({ amending: true })]);
            renderList();
            expect(await screen.findByText('정정 확인 중')).toBeInTheDocument();
            expect(
                screen.queryByRole('button', { name: 'NVDA 매수 5주 정정' }),
            ).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'NVDA 매수 5주 취소' })).toBeEnabled();
        });

        it('worst: 가격을 정정한 주문이면 앞 주문에서 체결된 것까지 알던 수량으로 보낸다', async () => {
            mocked.getManualOrders.mockResolvedValue([order({ chainFilled: 4 })]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
            field('바꿀 수량', '2');
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            expect(mocked.amendOrder).toHaveBeenCalledWith(1, {
                limitPrice: 190,
                quantity: 2,
                filled: 4,
            });
        });

        describe('결과는 목록을 다시 읽기 전에 그 줄에 보인다', () => {
            const submit = async (price: string) => {
                mocked.getManualOrders
                    .mockResolvedValueOnce([order(), order({ id: 2, symbol: 'KO' })])
                    .mockReturnValue(new Promise(() => {}));
                const user = renderList();
                await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
                field('가격', price);
                await user.click(screen.getByRole('button', { name: '정정하기' }));
                return user;
            };

            it('worst: 앞 주문의 자리에 새 주문이 놓인다. 이어서 고칠 때는 앞에서 체결된 것까지 안다', async () => {
                const next = order({ id: 9, limitPrice: '185', chainFilled: 2, amending: false });
                mocked.amendOrder.mockResolvedValue({ order: next });
                const user = await submit('185');
                await waitFor(() => expect(items()[0]).toContain('매수 NVDA 5주$185.00'));
                expect(items()).toHaveLength(2);
                expect(screen.getByRole('status')).toHaveTextContent('정정했습니다.');
                await user.click(screen.getByRole('button', { name: 'NVDA 매수 5주 정정' }));
                field('바꿀 수량', '3');
                await user.click(screen.getByRole('button', { name: '정정하기' }));
                expect(mocked.amendOrder).toHaveBeenLastCalledWith(9, {
                    limitPrice: 185,
                    quantity: 3,
                    filled: 2,
                });
            });

            it('worst: 기존 주문은 취소되고 새 주문은 실패했으면 앞 주문이 살아 있는 것처럼 남지 않는다', async () => {
                const failed = order({
                    id: 9,
                    status: 'rejected',
                    resolvedAt: '2026-12-22T18:00:01Z',
                });
                const error = '기존 주문은 취소됐고 새 주문은 실패했습니다: 사유';
                mocked.amendOrder.mockRejectedValue(
                    new ApiError(409, JSON.stringify({ error, order: failed })),
                );
                await submit('185');
                expect(await screen.findByRole('alert')).toHaveTextContent(error);
                await waitFor(() => expect(items()).toEqual([expect.stringContaining('KO')]));
            });

            it('worst: 고치는 사이 다 체결돼 새로 내지 않았으면 정정했다고 하지 않는다', async () => {
                mocked.amendOrder.mockResolvedValue({
                    order: order({
                        status: 'partial',
                        filledQuantity: 4,
                        resolvedAt: '2026-12-22T18:00:01Z',
                    }),
                });
                await submit('185');
                expect(await screen.findByRole('status')).toHaveTextContent(
                    '그사이 바꾸려던 만큼 체결돼 나머지를 취소했습니다.',
                );
                await waitFor(() => expect(items()).toEqual([expect.stringContaining('KO')]));
            });
        });

        it('수량을 늘리면 한 번 더 묻는다. 0을 하나 더 친 것이 그대로 나가지 않는다', async () => {
            mocked.getManualOrders.mockResolvedValue([order()]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
            field('바꿀 수량', '50');
            expect(screen.getByText('수량을 5주에서 50주로 늘립니다.')).toBeInTheDocument();
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            expect(mocked.amendOrder).not.toHaveBeenCalled();
            await user.click(screen.getByRole('button', { name: '한 번 더 누르면 정정하기' }));
            expect(mocked.amendOrder).toHaveBeenCalledWith(1, {
                limitPrice: 190,
                quantity: 50,
                filled: 0,
            });
        });

        it('수량을 바꾸면 같이 보낸다. 닫으면 고치던 것을 버린다', async () => {
            mocked.getManualOrders.mockResolvedValue([order()]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
            field('가격', '188');
            await user.click(screen.getByRole('button', { name: '바꿀 수량 줄이기' }));
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            expect(mocked.amendOrder).toHaveBeenCalledWith(1, {
                limitPrice: 188,
                quantity: 4,
                filled: 0,
            });
            await screen.findByRole('status');
            await user.click(screen.getByRole('button', { name: 'NVDA 매수 5주 정정' }));
            await user.click(screen.getByRole('button', { name: 'NVDA 매수 5주 닫기' }));
            expect(screen.queryByLabelText('가격')).not.toBeInTheDocument();
        });

        it('worst: 고치는 사이 일부 체결돼도, 수량을 건드리지 않았으면 가격만 보낸다', async () => {
            mocked.getManualOrders.mockResolvedValue([order()]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
            // 목록이 다시 읽히며 2주가 체결됐다.
            mocked.getManualOrders.mockResolvedValue([
                order({ status: 'partial', filledQuantity: 2 }),
            ]);
            await waitFor(() => expect(screen.getByText(/5주 중 2주 체결/)).toBeInTheDocument(), {
                timeout: 6000,
            });
            field('가격', '191');
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            // 처음 본 5주를 보내면 모두 7주를 산다.
            expect(mocked.amendOrder).toHaveBeenCalledWith(1, { limitPrice: 191 });
        }, 10_000);

        it('worst: 정정이 실패하면 고치던 칸을 그대로 두고 사유를 보여준다', async () => {
            mocked.getManualOrders.mockResolvedValue([order()]);
            mocked.amendOrder.mockRejectedValue(
                new ApiError(502, JSON.stringify({ error: '정정하지 못했습니다: 거절' })),
            );
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
            field('가격', '0');
            expect(screen.getByRole('button', { name: '정정하기' })).toBeDisabled();
            field('가격', '191');
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            expect(await screen.findByRole('alert')).toHaveTextContent('정정하지 못했습니다');
            expect(screen.getByLabelText('가격')).toHaveValue('191');
        });

        it('가격 예약: 조건 가격과 수량을 고친다', async () => {
            mocked.getConditions.mockResolvedValue([reservation()]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'AAPL 손절 3주 수정' }));
            field('조건 가격', '148');
            await user.click(screen.getByRole('button', { name: '수정하기' }));
            expect(mocked.amendCondition).toHaveBeenCalledWith(1, { triggerPrice: 148 });
        });

        it('worst: 가격 예약에서 수량만 고치면 수량만 보낸다. 시세를 못 읽는 동안에도 줄일 수 있어야 한다', async () => {
            mocked.getConditions.mockResolvedValue([reservation()]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'AAPL 손절 3주 수정' }));
            field('바꿀 수량', '1');
            await user.click(screen.getByRole('button', { name: '수정하기' }));
            // 고치는 사이 체결된 만큼을 서버가 빼려면 무엇을 보고 고쳤는지 알아야 한다.
            expect(mocked.amendCondition).toHaveBeenCalledWith(1, { quantity: 1, filled: 0 });
        });

        it('worst: 고치는 사이 더 체결돼도 고치기 시작할 때 본 체결 수량을 보낸다. 그 뒤로 체결된 만큼은 서버가 뺀다', async () => {
            const target = reservation({ condition: 'price_gte', quantity: 5, filledQuantity: 2 });
            mocked.getConditions.mockResolvedValue([target]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'AAPL 익절 5주 수정' }));
            field('바꿀 수량', '4');
            // 열어 둔 사이 3주가 더 체결됐다.
            mocked.getConditions.mockResolvedValue([{ ...target, quantity: 2, filledQuantity: 5 }]);
            await act(async () => client.invalidateQueries());
            expect(await screen.findByText(/5주 체결됨/)).toBeInTheDocument();
            await user.click(screen.getByRole('button', { name: '수정하기' }));
            expect(mocked.amendCondition).toHaveBeenCalledWith(1, { quantity: 4, filled: 2 });
        });

        it('주문의 수량만 고치면 지금 가격 그대로 보낸다', async () => {
            mocked.getManualOrders.mockResolvedValue([order()]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'NVDA 매수 5주 정정' }));
            field('바꿀 수량', '2');
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            expect(mocked.amendOrder).toHaveBeenCalledWith(1, {
                limitPrice: 190,
                quantity: 2,
                filled: 0,
            });
        });

        describe('종가나 시가에서 몇 %인 예약', () => {
            const open = async (over: Partial<ConditionalOrder> = {}) => {
                mocked.getConditions.mockResolvedValue([
                    reservation({
                        triggerPrice: null,
                        triggerBasis: 'open',
                        triggerPct: '-3',
                        ...over,
                    }),
                ]);
                const user = renderList();
                await user.click(await screen.findByRole('button', { name: /^AAPL .+ 수정$/ }));
                return user;
            };
            const shown = () =>
                screen
                    .getByLabelText('퍼센트')
                    .parentElement!.textContent!.replace(
                        '%',
                        (screen.getByLabelText('퍼센트') as HTMLInputElement).value,
                    );
            const save = () => screen.getByRole('button', { name: '수정하기' });

            it('주문 창과 같은 칸에서 1%씩 고친다. 기준은 바꿀 수 없다', async () => {
                const user = await open();
                expect(screen.getByText('시가보다 3% 내리면 시장가')).toBeInTheDocument();
                expect(screen.getByTestId('price-role')).toHaveTextContent('손절');
                expect(shown()).toBe('-3');
                expect(save()).toBeDisabled();
                expect(screen.queryByRole('radio', { name: '종가' })).not.toBeInTheDocument();
                await user.click(screen.getByRole('button', { name: '퍼센트 줄이기' }));
                expect(shown()).toBe('-4');
                await user.click(save());
                expect(mocked.amendCondition).toHaveBeenCalledWith(1, { triggerPct: -4 });
            });

            it('지금 기준으로 얼마인지 보여준다. 묵은 시세로는 세지 않는다', async () => {
                vi.useFakeTimers({ shouldAdvanceTime: true });
                const quote = {
                    price: 100,
                    open: 90,
                    previousClose: 95,
                    marketOpen: true,
                    extended: null,
                };
                mocked.getQuote.mockResolvedValue(quote as never);
                const user = await open();
                // 시가 $90의 -3%.
                expect(await screen.findByText('지금 기준 $87.30')).toBeInTheDocument();
                await user.click(screen.getByRole('button', { name: '시가 -10%' }));
                expect(screen.getByText('지금 기준 $81.00')).toBeInTheDocument();
                mocked.getQuote.mockReturnValue(new Promise(() => {}));
                await act(() => vi.advanceTimersByTimeAsync(20_000));
                expect(screen.queryByText(/지금 기준/)).not.toBeInTheDocument();
            });

            it('배지로 고르거나 직접 친다. 지운 채로는 고칠 수 없다', async () => {
                const user = await open({ triggerBasis: 'prev_close' });
                await user.click(screen.getByRole('button', { name: '종가 -10%' }));
                expect(shown()).toBe('-10');
                field('퍼센트', '');
                expect(save()).toBeDisabled();
                field('퍼센트', '2.5');
                await user.click(save());
                expect(mocked.amendCondition).toHaveBeenCalledWith(1, { triggerPct: -2.5 });
            });

            it('worst: 손절을 올리다가 익절이 되지 않는다. 방향은 바꿀 수 없다', async () => {
                const user = await open({ triggerPct: '-1' });
                await user.click(screen.getByRole('button', { name: '퍼센트 늘리기' }));
                expect(shown()).toBe('-1');
                expect(screen.getByTestId('price-role')).toHaveTextContent('손절');
                // 손절의 배지만 있다.
                const chips = within(screen.getByRole('group', { name: '퍼센트 고르기' }));
                expect(chips.getAllByRole('button').map((b) => b.textContent)).toEqual([
                    '-3%',
                    '-5%',
                    '-10%',
                ]);
            });

            it('오르면 파는 예약은 익절의 칸이다', async () => {
                const user = await open({ condition: 'price_gte', triggerPct: '5' });
                expect(screen.getByTestId('price-role')).toHaveTextContent('익절');
                await user.click(screen.getByRole('button', { name: '시가 +10%' }));
                await user.click(save());
                expect(mocked.amendCondition).toHaveBeenCalledWith(1, { triggerPct: 10 });
            });
        });

        it('장 마감 예약은 수량만 고친다', async () => {
            mocked.getConditions.mockResolvedValue([
                reservation({ condition: 'at_close', triggerPrice: null }),
            ]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'AAPL 매도 3주 수정' }));
            expect(screen.queryByLabelText('조건 가격')).not.toBeInTheDocument();
            field('바꿀 수량', '1');
            await user.click(screen.getByRole('button', { name: '수정하기' }));
            // 고치는 사이 체결된 만큼을 서버가 빼려면 무엇을 보고 고쳤는지 알아야 한다.
            expect(mocked.amendCondition).toHaveBeenCalledWith(1, { quantity: 1, filled: 0 });
        });
    });

    describe('증권사 앱에서 낸 주문', () => {
        it('이 앱에서 낸 것과 함께, 어디서 냈는지 붙여 보여준다', async () => {
            mocked.getManualOrders.mockResolvedValue([order()]);
            fromBroker([
                outside(),
                outside({
                    orderId: '20261222-101',
                    side: 'sell',
                    type: 'market',
                    limitPrice: null,
                    filledQuantity: 3,
                }),
                outside({ orderId: '20261222-102', type: 'LOC' }),
            ]);
            renderList();
            expect(
                await screen.findByRole('tab', { name: '대기 4', selected: true }),
            ).toBeVisible();
            expect(items()).toEqual([
                '매수 NVDA 5주$190.00토스, 지정가, 미체결정정취소',
                '매수 KO 6주$62.15메리츠 앱에서 주문, 지정가, 미체결정정취소',
                '매도 KO 6주시장가메리츠 앱에서 주문, 6주 중 3주 체결취소',
                '매수 KO 6주$62.15메리츠 앱에서 주문, 장 마감 지정가(LOC), 미체결취소',
            ]);
        });

        it('취소하면 어느 계좌의 몇 번 주문인지 보내고, 거둔 수량을 말한다', async () => {
            fromBroker([outside({ filledQuantity: 2 })]);
            mocked.cancelOutsideOrder.mockResolvedValue({ quantity: 4, pending: false });
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'KO 매수 6주 취소' }));
            expect(await screen.findByRole('status')).toHaveTextContent(
                'KO 4주 매수 주문($62.15)을 취소했습니다.',
            );
            expect(mocked.cancelOutsideOrder.mock.calls[0]![0]).toMatchObject({
                broker: 'meritz',
                orderId: '20261222-100',
            });
            expect(mocked.getOutsideOrders.mock.calls.length).toBeGreaterThan(1);
        });

        it('worst: 확정되기 전이면 사라질 때까지 지켜본다. 사라져도 요청했다고만 한다. 체결된 것일 수 있다', async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            fromBroker([outside()]);
            mocked.cancelOutsideOrder.mockResolvedValueOnce({ quantity: 4, pending: true });
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'KO 매수 6주 취소' }));
            expect(await screen.findByText('취소 중')).toBeVisible();
            // 증권사를 못 읽어 빈 목록이 온 것은 사라진 것이 아니다.
            fromBroker([], [], ['meritz']);
            await act(() => vi.advanceTimersByTimeAsync(1100));
            expect(screen.queryByRole('status')).not.toBeInTheDocument();
            fromBroker([]);
            await act(() => vi.advanceTimersByTimeAsync(1100));
            expect(screen.getByRole('status')).toHaveTextContent(
                'KO 4주 매수 주문($62.15)의 취소를 요청했습니다.',
            );
            expect(
                screen.queryByRole('button', { name: 'KO 매수 6주 취소' }),
            ).not.toBeInTheDocument();
        });

        it('받지 않으면 까닭을 말한다', async () => {
            fromBroker([outside()]);
            mocked.cancelOutsideOrder.mockRejectedValueOnce(
                new ApiError(409, JSON.stringify({ error: '이미 체결된 주문입니다.' })),
            );
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'KO 매수 6주 취소' }));
            expect(await screen.findByRole('alert')).toHaveTextContent('이미 체결된 주문입니다.');
        });

        it('가격만 정정한다. 수량 칸은 없다', async () => {
            fromBroker([outside()]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'KO 매수 6주 정정' }));
            expect(screen.queryByLabelText('바꿀 수량')).not.toBeInTheDocument();
            const price = screen.getByLabelText('가격');
            await user.clear(price);
            await user.type(price, '62.1');
            await user.click(screen.getByRole('button', { name: '정정하기' }));
            expect(await screen.findByRole('status')).toHaveTextContent('정정했습니다.');
            expect(mocked.amendOutsideOrder).toHaveBeenCalledWith(
                expect.objectContaining({ orderId: '20261222-100' }),
                62.1,
            );
        });

        it('맡겨 둔 예약주문은 언제 나가는지 적고 보기만 한다', async () => {
            const atMarket = brokerReservation({ id: '8', type: 'market', limitPrice: null });
            fromBroker([], [brokerReservation(), atMarket]);
            renderList();
            expect(await screen.findByRole('tab', { name: '대기 2' })).toBeVisible();
            expect(items()).toEqual([
                '매도 AAPL 2주$181.50메리츠 예약주문, 지정가, 12. 31. 장 마감 10분 전에 주문, 취소는 메리츠 앱에서',
                '매도 AAPL 2주시장가메리츠 예약주문, 12. 31. 장 마감 10분 전에 주문, 취소는 메리츠 앱에서',
            ]);
            expect(screen.queryByRole('button', { name: /취소$/ })).not.toBeInTheDocument();
        });

        it('누르면 그 계좌에서 그 종목을 연다', async () => {
            fromBroker([outside()], [brokerReservation()]);
            const user = renderList();
            await user.click(await screen.findByRole('button', { name: 'KO 열기' }));
            expect(onPick).toHaveBeenLastCalledWith('KO', 'meritz');
            await user.click(screen.getByRole('button', { name: 'AAPL 열기' }));
            expect(onPick).toHaveBeenLastCalledWith('AAPL', 'meritz');
        });

        it('worst: 한 계좌를 못 읽었으면 어느 증권사인지 말하고 "없습니다"라고 하지 않는다', async () => {
            fromBroker([], [], ['meritz']);
            renderList({ tab: 'open' });
            expect(await screen.findByRole('alert')).toHaveTextContent(
                '메리츠 앱에서 낸 주문을 불러오지 못했습니다.',
            );
            expect(screen.queryByText('대기 중인 주문이 없습니다.')).not.toBeInTheDocument();
        });

        it('worst: 아예 못 읽었어도 이 앱에서 낸 주문은 그대로 보이고 취소할 수 있다', async () => {
            mocked.getManualOrders.mockResolvedValue([order()]);
            mocked.getOutsideOrders.mockRejectedValue(new Error('boom'));
            renderList({ tab: 'open' });
            expect(await screen.findByRole('alert')).toHaveTextContent(
                '증권사 앱에서 낸 주문을 불러오지 못했습니다.',
            );
            expect(screen.getByRole('button', { name: 'NVDA 매수 5주 취소' })).toBeEnabled();
        });

        it('전체 취소는 증권사 앱에서 낸 것까지 취소하고, 누르기 전에 그렇다고 말한다', async () => {
            mocked.getManualOrders.mockResolvedValue([order()]);
            fromBroker([outside()], [brokerReservation()]);
            const user = renderList();
            const all = await screen.findByRole('button', { name: '전체 취소' });
            await user.click(all);
            expect(all).toHaveTextContent(
                '한 번 더 누르면 2건 모두 취소 (토스, 메리츠, 증권사 앱에서 낸 1건 포함)',
            );
            await user.click(all);
            expect(await screen.findByText('모두 취소했습니다.')).toBeVisible();
            expect(mocked.cancelOrder).toHaveBeenCalledTimes(1);
            expect(mocked.cancelOutsideOrder).toHaveBeenCalledTimes(1);
        });
    });

    describe('전체 취소', () => {
        const all = () => screen.getByRole('button', { name: /전체 취소|모두 취소|취소하는 중/ });
        beforeEach(() => {
            mocked.getManualOrders.mockResolvedValue([order(), order({ id: 2 })]);
            mocked.getConditions.mockResolvedValue([reservation()]);
        });

        it('두 번 눌러 대기 주문과 예약을 모두 취소한다', async () => {
            const user = renderList();
            await screen.findByRole('tab', { name: '대기 3' });
            await user.click(all());
            // 여러 계좌의 것과 손절까지 지운다는 것을 누르기 전에 말한다.
            expect(all()).toHaveTextContent(
                '한 번 더 누르면 3건 모두 취소 (토스, 메리츠, 손절 1건 포함)',
            );
            expect(mocked.cancelOrder).not.toHaveBeenCalled();
            await user.click(all());
            expect(await screen.findByRole('status')).toHaveTextContent('모두 취소했습니다.');
            expect(mocked.cancelOrder.mock.calls).toEqual([[1], [2]]);
            expect(mocked.cancelCondition).toHaveBeenCalledWith(1);
        });

        it('worst: 하나씩 취소되는 대로 바로 사라진다. 끝내 확정되지 않은 것이 있으면 다 취소했다고 하지 않는다', async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            mocked.cancelCondition.mockResolvedValue({ order: reservation(), pending: true });
            mocked.getManualOrders.mockResolvedValue([
                order(),
                order({ id: 2 }),
                order({ id: 9, symbol: 'AAPL', side: 'sell', conditionId: 1 }),
            ]);
            const user = renderList();
            await screen.findByRole('tab', { name: '대기 3' });
            // 다시 읽어도 앞의 둘은 끝나 있다.
            const ended = { status: 'canceled', resolvedAt: '2026-12-22T15:01:00Z' };
            mocked.cancelOrder.mockImplementation(async (id) => {
                mocked.getManualOrders.mockResolvedValue([
                    order({ id: 9, symbol: 'AAPL', side: 'sell', conditionId: 1 }),
                    order(ended),
                    order({ id: 2, ...ended }),
                ]);
                return { order: order({ id, ...ended }) };
            });
            await user.click(all());
            await user.click(all());
            await waitFor(() => expect(items()).toHaveLength(1));
            expect(items()[0]).toMatch(/AAPL.*취소 중$/);
            expect(all()).toHaveTextContent('취소하는 중…');
            await act(() => vi.advanceTimersByTimeAsync(12_000));
            expect(screen.getByRole('status')).toHaveTextContent(
                '취소를 요청했습니다. 목록을 확인하세요.',
            );
        });

        it('worst: 확인하는 사이 목록이 바뀌면 다시 확인받는다. 방금 건 손절까지 세지 않고 취소하면 안 된다', async () => {
            mocked.getConditions.mockResolvedValue([]);
            const user = renderList();
            await screen.findByRole('tab', { name: '대기 2' });
            await user.click(all());
            expect(all()).toHaveTextContent('한 번 더 누르면 2건');
            const stop = reservation({ id: 9, condition: 'price_lte' });
            act(() => client.setQueryData(['conditions'], [stop]));
            await waitFor(() => expect(all()).toHaveTextContent('전체 취소'));
            await user.click(all());
            expect(all()).toHaveTextContent(
                '한 번 더 누르면 3건 모두 취소 (토스, 메리츠, 손절 1건 포함)',
            );
            expect(mocked.cancelOrder).not.toHaveBeenCalled();
        });

        it('worst: 지켜보는 사이 체결된 것까지 "모두 취소했습니다"라고 하지 않는다', async () => {
            vi.useFakeTimers({ shouldAdvanceTime: true });
            mocked.cancelOrder.mockImplementation(async (id) => ({ order: order({ id }) }));
            const user = renderList();
            await screen.findByRole('tab', { name: '대기 3' });
            await user.click(all());
            await user.click(all());
            const resolvedAt = '2026-12-22T15:01:00Z';
            mocked.getManualOrders.mockResolvedValue([
                order({ status: 'canceled', resolvedAt }),
                order({ id: 2, status: 'filled', filledQuantity: 5, resolvedAt }),
            ]);
            await act(() => vi.advanceTimersByTimeAsync(1500));
            expect(screen.getByRole('alert')).toHaveTextContent('1건을 취소하지 못했습니다.');
        });

        it('worst: 하나가 실패해도 나머지는 취소하고, 몇 건이 남았는지 말한다', async () => {
            mocked.cancelOrder.mockRejectedValueOnce(new Error('이미 체결'));
            const user = renderList();
            await screen.findByRole('tab', { name: '대기 3' });
            await user.click(all());
            await user.click(all());
            expect(await screen.findByRole('alert')).toHaveTextContent('1건을 취소하지 못했습니다');
            expect(mocked.cancelOrder).toHaveBeenCalledTimes(2);
            expect(mocked.cancelCondition).toHaveBeenCalledTimes(1);
        });

        it('worst: 답을 받지 못한 것은 실패했다고 하지 않는다. 취소됐을 수 있다', async () => {
            mocked.cancelOrder
                .mockRejectedValueOnce(new TypeError('Failed to fetch'))
                .mockRejectedValueOnce(new ApiError(502, '{"error":"처리 불가"}'));
            const user = renderList();
            await screen.findByRole('tab', { name: '대기 3' });
            await user.click(all());
            await user.click(all());
            expect(await screen.findByRole('alert')).toHaveTextContent(
                '1건을 취소하지 못했습니다. 1건은 답을 받지 못했습니다. 취소됐을 수 있습니다. 목록을 확인하세요.',
            );
        });

        it('한 건뿐이면 전체 취소가 없다', async () => {
            mocked.getManualOrders.mockResolvedValue([order()]);
            mocked.getConditions.mockResolvedValue([]);
            renderList();
            await screen.findByRole('tab', { name: '대기 1' });
            expect(screen.queryByRole('button', { name: '전체 취소' })).not.toBeInTheDocument();
        });
    });

    describe('보유', () => {
        it('평가금액과 손익 합계, 종목마다 손익. 누르면 그 계좌의 그 종목을 연다', async () => {
            const user = renderList();
            // 평가 1,100 + 280, 원가 1,000 + 300.
            expect(await screen.findByText('$1,380.00')).toBeInTheDocument();
            expect(screen.getByTestId('total-pnl')).toHaveTextContent('+$80.00 (+6.15%)');
            await waitFor(() =>
                expect(items()[0]).toBe(
                    // 머리의 카드는 내 몫만 센다. 여기는 계좌 전체라 그렇다고 적는다.
                    'AAPL10주, 봇 포함 평단 $100.00, 봇 4주, 손절 없음$110.00+$100.00 (+10.00%)',
                ),
            );
            expect(items()[1]).toContain('-$20.00 (-6.67%)');
            await user.click(screen.getByRole('button', { name: /^AAPL/ }));
            expect(onPick).toHaveBeenCalledWith('AAPL', 'toss');
        });

        it('걸어 둔 손절, 익절을 종목마다 적는다. 다른 계좌의 것과 매수 예약은 빼고', async () => {
            const mine = (over: Partial<ConditionalOrder>) =>
                reservation({ broker: 'toss', symbol: 'TSLA', ...over });
            mocked.getConditions.mockResolvedValue([
                mine({ condition: 'price_gte', triggerPrice: '330', quantity: 1 }),
                mine({ id: 2, triggerPrice: '270', quantity: 1 }),
                mine({ id: 3, side: 'buy', triggerPrice: '250' }),
                mine({ id: 4, status: 'canceled', triggerPrice: '260' }),
                reservation({ id: 5, broker: 'meritz', symbol: 'TSLA', triggerPrice: '200' }),
            ]);
            renderList({ tab: 'holdings' });
            await waitFor(() => expect(items()[1]).toContain('손절 $270.00, 익절 $330.00$280.00'));
            expect(items()[0]).toContain('손절 없음');
            expect(screen.getByText(/증권사 평가 기준/)).toHaveTextContent('손절 없음 1종목');
        });

        it('익절만 있어도 손절이 없는 종목이다. 봇의 것뿐인 종목은 세지 않는다', async () => {
            mocked.getConditions.mockResolvedValue([
                reservation({
                    broker: 'toss',
                    symbol: 'AAPL',
                    quantity: 6,
                    condition: 'price_gte',
                    triggerPrice: '130',
                }),
            ]);
            const [aapl, tsla] = account.holdings!;
            const user = renderList({
                account: {
                    ...account,
                    holdings: [aapl!, { ...tsla!, botQuantity: tsla!.quantity, manualQuantity: 0 }],
                },
            });
            await user.click(await screen.findByRole('tab', { name: '보유' }));
            expect(items()[0]).toContain('익절 $130.00, 손절 없음');
            expect(items()[1]).not.toContain('손절');
            expect(screen.getByText(/증권사 평가 기준/)).toHaveTextContent('손절 없음 1종목');
        });

        it('worst: 예약을 못 읽었으면 손절이 없다고 하지 않는다', async () => {
            mocked.getConditions.mockRejectedValue(new Error('down'));
            renderList({ tab: 'holdings' });
            await screen.findByText('$1,380.00');
            expect(screen.queryByText(/손절 없음/)).not.toBeInTheDocument();
        });

        it('손절이 내 주식보다 적게 걸려 있으면 수량을 적고 눈에 띄게 한다', async () => {
            mocked.getConditions.mockResolvedValue([
                reservation({ broker: 'toss', symbol: 'AAPL', quantity: 2, triggerPrice: '90' }),
            ]);
            renderList({ tab: 'holdings' });
            expect(await screen.findByText('손절 $90.00 (2주)')).toHaveClass('text-yellow-500');
        });

        it('edge: 평단을 모르는 종목은 손익을 내지 않는다', async () => {
            renderList({
                account: {
                    ...account,
                    holdings: [{ ...account.holdings![0]!, avgPrice: 0 }],
                },
            });
            await screen.findByText('$1,100.00');
            expect(screen.queryByTestId('total-pnl')).not.toBeInTheDocument();
            expect(items()[0]).toBe('AAPL10주, 봇 4주$110.00');
        });

        it('worst: 보유가 없는 것과 못 읽은 것을 구분한다', async () => {
            renderList({ account: { ...account, holdings: [] } });
            expect(await screen.findByText('토스에 보유 종목이 없습니다.')).toBeInTheDocument();
        });
        it('worst: 못 읽었으면 못 읽었다고 말한다', async () => {
            renderList({ account: { ...account, holdings: null } });
            expect(
                await screen.findByText('토스 보유 종목을 불러오지 못했습니다.'),
            ).toBeInTheDocument();
        });
    });

    describe('내역', () => {
        it('끝난 주문과, 주문으로 이어지지 않은 예약을 최신순으로 보여준다', async () => {
            mocked.getManualOrders.mockResolvedValue([
                order({
                    status: 'filled',
                    filledQuantity: 5,
                    filledPrice: '189.5',
                    resolvedAt: '2026-12-22T15:00:00Z',
                }),
                order({
                    id: 2,
                    limitPrice: null,
                    status: 'rejected',
                    rejectReason: 'order-hours-closed',
                    createdAt: '2026-12-22T17:00:00Z',
                    resolvedAt: '2026-12-22T17:00:00Z',
                }),
                order({
                    id: 3,
                    status: 'partial',
                    filledQuantity: 2,
                    filledPrice: '190',
                    createdAt: '2026-12-22T13:00:00Z',
                    resolvedAt: '2026-12-22T14:00:00Z',
                }),
                order({ id: 4 }),
                order({
                    id: 5,
                    side: 'sell',
                    limitPrice: '195',
                    status: 'filled',
                    filledQuantity: 5,
                    filledPrice: '195',
                    conditionId: 5,
                    createdAt: '2026-12-22T11:00:00Z',
                    resolvedAt: '2026-12-22T11:30:00Z',
                }),
            ]);
            mocked.getConditions.mockResolvedValue([
                reservation({ status: 'active' }),
                // 주문이 나간 예약은 그 주문이 목록에 있다.
                reservation({ id: 2, status: 'triggered', manualOrderId: 1 }),
                reservation({
                    id: 5,
                    condition: 'price_gte',
                    status: 'triggered',
                    manualOrderId: 5,
                }),
                reservation({
                    id: 3,
                    status: 'failed',
                    note: '3주까지 팔 수 있습니다',
                    resolvedAt: '2026-12-22T16:00:00Z',
                }),
                reservation({
                    id: 4,
                    status: 'triggered',
                    resolvedAt: '2026-12-22T12:00:00Z',
                }),
            ]);
            const user = renderList();
            await screen.findByRole('tab', { name: '대기 2' });
            // 지난 하루의 실패는 탭에서부터 보인다. 나갔는데 결과를 모르는 것도 봐야 한다.
            await user.click(screen.getByRole('tab', { name: '내역 (실패 3)' }));
            const rows = items();
            expect(rows).toHaveLength(6);
            expect(rows[0]).toMatch(/매수 NVDA 5주.*토스, 시장가지금은 주문을 받지 않는.*거절/);
            expect(rows[1]).toMatch(/매도 AAPL 3주.*예약, \$150\.00 이하가.*3주까지.*주문 실패/);
            // 예약이 낸 주문은 그 예약의 이름으로 적는다. 내가 낸 적 없는 매도로 읽히면 안 된다.
            expect(rows[2]).toMatch(/손절 예약으로 나간 지정가 \$190\.00체결\$189\.50/);
            expect(rows[3]).toMatch(/5주 중 2주 체결\$190\.00/);
            expect(rows[4]).toContain('주문 확인 필요');
            expect(rows[5]).toMatch(/익절 예약으로 나간 지정가 \$195\.00체결\$195\.00/);
        });

        it('증권사 앱에서 판 것은 판 수량과 가격을 적는다. 봇의 주식을 판 것도 같다', async () => {
            const outside = { side: 'sell', limitPrice: null, status: 'outside' } as const;
            const at = '2026-12-22T15:00:00Z';
            mocked.getManualOrders.mockResolvedValue([
                order({ ...outside, filledQuantity: 2, filledPrice: '101.5', resolvedAt: at }),
                order({ ...outside, id: 2, filledQuantity: 0, filledPrice: null, resolvedAt: at }),
            ]);
            renderList({ tab: 'history' });
            await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
            const rows = items();
            expect(rows[0]).toMatch(/매도 NVDA 5주.*토스, 증권사 앱에서체결\$101\.50$/);
            expect(rows[1]).toMatch(/매도 NVDA 5주.*토스, 증권사 앱에서체결$/);
        });

        it('서른 건이 차면 더 볼 수 있다', async () => {
            const many = (n: number) =>
                Array.from({ length: n }, (_, i) =>
                    order({ id: i + 1, status: 'canceled', resolvedAt: '2026-12-22T15:00:00Z' }),
                );
            mocked.getManualOrders.mockImplementation(async (limit) => many(Math.min(limit, 45)));
            const user = renderList({ tab: 'history' });
            await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(30));
            await user.click(screen.getByRole('button', { name: '더 보기' }));
            await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(45));
            expect(screen.queryByRole('button', { name: '더 보기' })).not.toBeInTheDocument();
        });

        it('비어 있으면 그렇게 말한다', async () => {
            renderList({ tab: 'history' });
            expect(await screen.findByText('아직 주문 내역이 없습니다.')).toBeInTheDocument();
        });
    });

    it('worst: 목록을 못 읽으면 "없음"으로 보이지 않게 알린다', async () => {
        mocked.getManualOrders.mockRejectedValue(new Error('down'));
        mocked.getConditions.mockRejectedValue(new Error('down'));
        renderList({ tab: 'open' });
        const alert = await screen.findByRole('alert');
        await waitFor(() => expect(alert).toHaveTextContent('주문 내역을 불러오지 못했습니다.'));
        expect(alert).toHaveTextContent('예약을 불러오지 못했습니다.');
        expect(screen.queryByText('대기 중인 주문이 없습니다.')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('tab', { name: '내역' }));
        expect(screen.queryByText('아직 주문 내역이 없습니다.')).not.toBeInTheDocument();
    });

    it('대기 주문을 누르면 그 종목을 연다', async () => {
        mocked.getManualOrders.mockResolvedValue([order()]);
        const user = renderList();
        await user.click(
            within(await screen.findByRole('listitem')).getByRole('button', { name: 'NVDA 열기' }),
        );
        expect(onPick).toHaveBeenCalledWith('NVDA', 'toss');
    });
});
