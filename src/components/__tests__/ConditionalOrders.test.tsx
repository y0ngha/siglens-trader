import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ConditionalOrders } from '../ConditionalOrders';
import { describeCondition } from '@/lib/conditions';
import { api, ApiError, type ConditionalOrder } from '@/lib/api';

vi.mock('@/lib/api', async (orig) => {
    const real = await orig<typeof import('@/lib/api')>();
    return { ...real, api: { getConditions: vi.fn(), cancelCondition: vi.fn() } };
});
const mockedApi = vi.mocked(api);

const order = (over: Partial<ConditionalOrder> = {}): ConditionalOrder => ({
    id: 1,
    broker: 'toss',
    symbol: 'AAPL',
    side: 'sell',
    quantity: 2,
    condition: 'price_lte',
    triggerPrice: '150',
    status: 'active',
    expiresAt: '2027-01-21T05:00:00Z',
    firedPrice: null,
    manualOrderId: null,
    note: null,
    groupId: null,
    createdAt: '2026-12-22T15:00:00Z',
    ...over,
});

function renderList() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={client}>
            <ConditionalOrders />
        </QueryClientProvider>,
    );
}

beforeEach(() => {
    vi.resetAllMocks();
    mockedApi.cancelCondition.mockResolvedValue({ order: order({ status: 'canceled' }) });
});

describe('describeCondition', () => {
    it('조건을 한 문장으로', () => {
        expect(describeCondition('price_gte', 200)).toBe('가격이 $200.00 이상이 되면');
        expect(describeCondition('price_lte', 150.5)).toBe('가격이 $150.50 이하가 되면');
        expect(describeCondition('price_lte', null)).toBe('가격이 - 이하가 되면');
        expect(describeCondition('at_close', null)).toBe('장 마감 직전에');
    });
});

describe('ConditionalOrders', () => {
    it('조건이 없거나 못 읽으면 아무것도 그리지 않는다', async () => {
        mockedApi.getConditions.mockResolvedValue([]);
        const { container } = renderList();
        await waitFor(() => expect(mockedApi.getConditions).toHaveBeenCalled());
        expect(container).toBeEmptyDOMElement();
    });

    it('걸린 조건은 조건, 계좌, 기한과 취소 버튼을, 끝난 조건은 결과를 보여준다', async () => {
        mockedApi.getConditions.mockResolvedValue([
            order(),
            order({ id: 2, side: 'buy', condition: 'at_close', triggerPrice: null }),
            order({ id: 3, status: 'triggered', firedPrice: '149.5', manualOrderId: 12 }),
            order({ id: 4, status: 'failed', note: 'AAPL은(는) 1주까지 팔 수 있습니다.' }),
            order({ id: 5, status: 'expired' }),
            order({ id: 6, status: 'weird' }),
            order({ id: 7, status: 'triggered' }),
        ]);
        renderList();
        const rows = await screen.findAllByRole('listitem');
        expect(rows).toHaveLength(7);
        expect(rows[6]).toHaveTextContent('발동: 주문 확인 필요');
        expect(rows[0]).toHaveTextContent('매도 AAPL 2주');
        expect(rows[0]).toHaveTextContent('가격이 $150.00 이하가 되면');
        expect(rows[0]).toHaveTextContent('까지');
        expect(within(rows[0]).getByRole('button', { name: 'AAPL 조건 주문 취소' })).toBeEnabled();
        expect(rows[1]).toHaveTextContent('장 마감 직전에');
        expect(rows[2]).toHaveTextContent('발동');
        expect(rows[2]).toHaveTextContent('$149.50');
        expect(within(rows[2]).queryByRole('button')).not.toBeInTheDocument();
        expect(rows[3]).toHaveTextContent('발동했으나 주문 실패');
        expect(rows[3]).toHaveTextContent('1주까지 팔 수 있습니다');
        expect(rows[4]).toHaveTextContent('만료');
        expect(rows[5]).toHaveTextContent('weird');
    });

    it('짝 조건(손절 + 익절)은 걸려 있는 동안 짝임을 알리고, 짝이 나가 취소된 쪽은 사유를 보여준다', async () => {
        mockedApi.getConditions.mockResolvedValue([
            order({ groupId: 'group-0001' }),
            order({ id: 2 }),
            order({
                id: 3,
                status: 'canceled',
                groupId: 'group-0002',
                note: '짝 조건이 발동해 취소했습니다.',
            }),
        ]);
        renderList();
        const rows = await screen.findAllByRole('listitem');
        expect(rows[0]).toHaveTextContent('짝 조건(하나가 나가면 나머지 취소)');
        expect(rows[1]).not.toHaveTextContent('짝 조건');
        expect(rows[2]).toHaveTextContent('짝 조건이 발동해 취소했습니다.');
        expect(rows[2]).not.toHaveTextContent('하나가 나가면');
    });

    it('취소를 누르면 그 조건을 취소하고 목록을 다시 읽는다', async () => {
        const user = userEvent.setup();
        mockedApi.getConditions.mockResolvedValue([order({ id: 7 })]);
        renderList();
        await user.click(await screen.findByRole('button', { name: 'AAPL 조건 주문 취소' }));
        await waitFor(() => expect(mockedApi.cancelCondition).toHaveBeenCalledWith(7));
        await waitFor(() => expect(mockedApi.getConditions).toHaveBeenCalledTimes(2));
    });

    it('취소가 늦었으면(이미 발동) 서버의 사유를 알린다', async () => {
        const user = userEvent.setup();
        mockedApi.getConditions.mockResolvedValue([order()]);
        mockedApi.cancelCondition.mockRejectedValue(
            new ApiError(409, JSON.stringify({ error: '이미 발동했거나 끝난 조건입니다.' })),
        );
        renderList();
        await user.click(await screen.findByRole('button', { name: 'AAPL 조건 주문 취소' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '이미 발동했거나 끝난 조건입니다.',
        );
    });

    it('ApiError가 아닌 실패도 알린다', async () => {
        const user = userEvent.setup();
        mockedApi.getConditions.mockResolvedValue([order()]);
        mockedApi.cancelCondition.mockRejectedValue(new Error('network'));
        renderList();
        await user.click(await screen.findByRole('button', { name: 'AAPL 조건 주문 취소' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('network');
    });
});
