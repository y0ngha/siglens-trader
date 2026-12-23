import { MemoryRouter } from 'react-router';
import { render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MyAccounts } from '../MyAccounts';
import { api, type Account, type ConditionalOrder, type ManualOrder } from '@/lib/api';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: { getAccounts: vi.fn(), getManualOrders: vi.fn(), getConditions: vi.fn() },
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
        status: 'filled',
        filledQuantity: 1,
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
});

describe('MyAccounts', () => {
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

    it('대기와 예약의 건수, 지난 하루의 체결과 실패를 적고 내역으로 잇는다', async () => {
        mocked.getManualOrders.mockResolvedValue([
            order({}),
            order({ id: 2, status: 'pending', filledQuantity: 0, resolvedAt: null }),
            order({ id: 3, status: 'rejected', filledQuantity: 0 }),
        ]);
        mocked.getConditions.mockResolvedValue([{ status: 'active' } as ConditionalOrder]);
        renderCard();
        const link = await screen.findByRole('link', { name: /주문 내역/ });
        await waitFor(() => expect(link).toHaveTextContent('대기 주문 1건, 예약 1건'));
        expect(link).toHaveTextContent('지난 24시간 체결 1건, 실패 1건');
        expect(link).toHaveAttribute('href', '/trade?list=history');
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
