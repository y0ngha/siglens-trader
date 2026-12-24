import { MemoryRouter } from 'react-router';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MyAccounts } from '../MyAccounts';
import { api, type Account, type ConditionalOrder, type ManualOrder } from '@/lib/api';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: {
        getAccounts: vi.fn(),
        getManualOrders: vi.fn(),
        getConditions: vi.fn(),
        getOutsideOrders: vi.fn(),
    },
}));
const mocked = vi.mocked(api);

const held = (over: object) => ({
    symbol: 'NVDA',
    quantity: 10,
    avgPrice: 100,
    currentPrice: 110,
    botQuantity: 4,
    manualQuantity: 6,
    ...over,
});
const account = (over: Partial<Account> = {}): Account => ({
    broker: 'toss',
    cash: 1000,
    error: null,
    holdings: [held({})],
    ...over,
});
const order = (over: Partial<ManualOrder>) =>
    ({
        id: 1,
        symbol: 'AAPL',
        side: 'sell',
        quantity: 20,
        status: 'filled',
        filledQuantity: 20,
        filledPrice: '177.6',
        createdAt: new Date().toISOString(),
        resolvedAt: new Date().toISOString(),
        ...over,
    }) as ManualOrder;

function renderCard() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <MemoryRouter>
                <MyAccounts />
            </MemoryRouter>
        </QueryClientProvider>,
    );
}

beforeEach(() => {
    vi.resetAllMocks();
    mocked.getAccounts.mockResolvedValue([account()]);
    mocked.getManualOrders.mockResolvedValue([]);
    mocked.getConditions.mockResolvedValue([]);
    mocked.getOutsideOrders.mockResolvedValue({ orders: [], reserved: [], failed: [] });
});

describe('MyAccounts', () => {
    it('대기 주문은 증권사 앱에서 낸 것과 맡겨 둔 예약주문까지 센다', async () => {
        mocked.getManualOrders.mockResolvedValue([
            order({ status: 'pending', filledQuantity: 0, resolvedAt: null }),
        ]);
        mocked.getOutsideOrders.mockResolvedValue({
            orders: [{ orderId: 'a' }] as never,
            reserved: [{ id: 'b' }] as never,
            failed: [],
        });
        renderCard();
        const link = await screen.findByRole('link', { name: /주문 내역/ });
        await waitFor(() => expect(link).toHaveTextContent('대기 주문 3건, 예약 0건'));
    });

    it('worst: 증권사의 목록을 다 읽지 못했으면 몇 건인지 말하지 않는다', async () => {
        mocked.getOutsideOrders.mockResolvedValue({ orders: [], reserved: [], failed: ['meritz'] });
        renderCard();
        const link = await screen.findByRole('link', { name: /주문 내역/ });
        await waitFor(() => expect(link).toHaveTextContent('예약 0건'));
        expect(link).toHaveTextContent('대기 주문 확인 못 함');
    });

    it('계좌마다 현금과 주식을 더한다. 봇이 산 것과 직접 산 것 모두, 손익까지', async () => {
        mocked.getAccounts.mockResolvedValue([
            account(),
            account({ broker: 'meritz', cash: 50, holdings: [] }),
        ]);
        renderCard();
        const toss = await screen.findByTestId('account-toss');
        expect(toss).toHaveTextContent('토스$2,100.00');
        expect(toss).toHaveTextContent('현금 $1,000.00, 주식 $1,100.00 (1종목)');
        expect(toss).toHaveTextContent('+$100.00 (+10.00%)');
        const meritz = screen.getByTestId('account-meritz');
        expect(meritz).toHaveTextContent('메리츠$50.00');
        expect(meritz).not.toHaveTextContent('%');
    });

    it('대기와 예약의 건수, 지난 하루에 무엇이 어떻게 됐는지를 적고 내역으로 잇는다', async () => {
        mocked.getManualOrders.mockResolvedValue([
            order({}),
            order({ id: 2, status: 'pending', filledQuantity: 0, resolvedAt: null }),
            order({ id: 3, status: 'rejected', filledQuantity: 0 }),
        ]);
        mocked.getConditions.mockResolvedValue([
            { id: 1, status: 'active' } as ConditionalOrder,
            // 앞의 체결은 이 손절이 낸 것이다.
            {
                id: 2,
                status: 'triggered',
                manualOrderId: 1,
                side: 'sell',
                condition: 'price_lte',
                createdAt: '2026-12-01T00:00:00Z',
            } as ConditionalOrder,
        ]);
        renderCard();
        const link = await screen.findByRole('link', { name: /주문 내역/ });
        await waitFor(() => expect(link).toHaveTextContent('대기 주문 1건, 예약 1건'));
        expect(link).toHaveTextContent('지난 24시간 2건');
        expect(screen.getByText(/AAPL 20주 손절 \$177\.60$/)).toHaveTextContent(/^\d\d:\d\d AAPL/);
        expect(screen.getByText(/AAPL 20주 매도 거절$/)).toHaveClass('text-red-400');
        expect(link).toHaveAttribute('href', '/trade?list=history');
    });

    it('많으면 최근 넷만 적는다. 없으면 없다고 적는다', async () => {
        mocked.getManualOrders.mockResolvedValue(
            Array.from({ length: 6 }, (_, i) => order({ id: i, symbol: `S${i}` })),
        );
        renderCard();
        const link = await screen.findByRole('link', { name: /주문 내역/ });
        await waitFor(() => expect(link).toHaveTextContent('지난 24시간 6건'));
        expect(screen.getAllByText(/매도 \$177\.60$/)).toHaveLength(4);
        cleanup();
        mocked.getManualOrders.mockResolvedValue([]);
        renderCard();
        expect(await screen.findByText('지난 24시간에 끝난 것이 없습니다.')).toBeInTheDocument();
    });

    it('worst: 하나라도 못 읽은 계좌는 합계를 지어내지 않는다', async () => {
        mocked.getAccounts.mockResolvedValue([
            account({ cash: null }),
            account({ broker: 'meritz', holdings: null }),
        ]);
        renderCard();
        const toss = await screen.findByTestId('account-toss');
        expect(toss).toHaveTextContent('토스조회 실패현금 조회 실패, 주식 $1,100.00');
        expect(screen.getByTestId('account-meritz')).toHaveTextContent('주식 조회 실패');
    });

    it('worst: 주문을 못 읽으면 0건이라고 하지 않는다', async () => {
        mocked.getAccounts.mockRejectedValue(new Error('down'));
        mocked.getManualOrders.mockRejectedValue(new Error('down'));
        renderCard();
        expect(await screen.findByRole('alert')).toHaveTextContent('계좌를 불러오지 못했습니다.');
        const link = screen.getByRole('link', { name: /주문 내역/ });
        expect(link).toHaveTextContent('대기 주문 확인 못 함');
        expect(link).toHaveTextContent('지난 24시간 확인 못 함');
    });
});
