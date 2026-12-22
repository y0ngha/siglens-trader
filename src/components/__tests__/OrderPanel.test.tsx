import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderPanel } from '../OrderPanel';
import {
    api,
    ApiError,
    type Account,
    type AccountHolding,
    type ManualOrder,
    type Quote,
} from '@/lib/api';
import type { Side } from '@/lib/trade';

vi.mock('@/lib/api', async (orig) => ({
    ...(await orig<typeof import('@/lib/api')>()),
    api: { placeOrder: vi.fn(), createCondition: vi.fn(), getOrderbook: vi.fn() },
}));
const mocked = vi.mocked(api);

const account: Account = { broker: 'toss', cash: 1000, holdings: [], error: null };
const holding: AccountHolding = {
    symbol: 'NVDA',
    quantity: 13,
    avgPrice: 180,
    currentPrice: 200,
    botQuantity: 10,
    manualQuantity: 3,
};
const quote: Quote = {
    symbol: 'NVDA',
    price: 200,
    previousClose: 190,
    change: 10,
    changePct: 5.26,
    open: 210,
    dayHigh: 212,
    dayLow: 195,
    marketOpen: true,
};
const order = (over: Partial<ManualOrder> = {}): ManualOrder => ({
    id: 1,
    broker: 'toss',
    symbol: 'NVDA',
    side: 'buy',
    quantity: 2,
    limitPrice: null,
    status: 'filled',
    filledQuantity: 2,
    filledPrice: '200.1',
    rejectReason: null,
    createdAt: '2026-12-22T15:00:00Z',
    resolvedAt: '2026-12-22T15:00:01Z',
    ...over,
});

type Props = Partial<Parameters<typeof OrderPanel>[0]> & { firstSide?: Side };
const onPlaced = vi.fn();
function Harness({ firstSide = 'buy', ...over }: Props) {
    const [side, setSide] = useState<Side>(firstSide);
    return (
        <OrderPanel
            account={account}
            symbol="NVDA"
            holding={undefined}
            pendingSell={0}
            quote={quote}
            side={side}
            onSide={setSide}
            onPlaced={onPlaced}
            {...over}
        />
    );
}
function renderPanel(over: Props = {}) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrap = (props: Props) => (
        <QueryClientProvider client={client}>
            <Harness {...props} />
        </QueryClientProvider>
    );
    const view = render(wrap(over));
    return { rerender: (next: Props) => view.rerender(wrap({ ...over, ...next })) };
}
/** 주문을 내는 큰 버튼. */
const submitButton = () =>
    screen.getByRole('button', { name: /^(한 번 더 누르면 )?매[수도]( 예약)?$/ });
const summary = () => screen.getByTestId('order-summary').textContent;
const set = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = async (times = 2) => {
    const user = userEvent.setup();
    for (let i = 0; i < times; i++) await user.click(submitButton());
};

beforeEach(() => {
    vi.resetAllMocks();
    mocked.getOrderbook.mockResolvedValue({ symbol: 'NVDA', source: null, asks: [], bids: [] });
    mocked.placeOrder.mockResolvedValue({ order: order() });
    mocked.createCondition.mockResolvedValue({ order: {} as never });
});

describe('OrderPanel: 시장가', () => {
    it('두 번 눌러야 나간다. 결과를 알리고 수량을 되돌린다', async () => {
        renderPanel();
        set('수량', '2');
        expect(summary()).toBe('토스에서 NVDA 2주 시장가 매수');
        expect(screen.getByText('$400.00')).toBeInTheDocument();
        await press(1);
        expect(submitButton()).toHaveTextContent('한 번 더 누르면 매수');
        expect(mocked.placeOrder).not.toHaveBeenCalled();
        await press(1);
        expect(mocked.placeOrder).toHaveBeenCalledWith({
            broker: 'toss',
            symbol: 'NVDA',
            side: 'buy',
            quantity: 2,
        });
        expect(await screen.findByRole('status')).toHaveTextContent(
            'NVDA 2주를 $200.10에 매수했습니다.',
        );
        expect(screen.getByLabelText('수량')).toHaveValue('1');
        expect(onPlaced).toHaveBeenCalledWith(false);
    });

    it.each([
        ['수량', () => set('수량', '3')],
        ['매도로', () => fireEvent.click(screen.getByRole('radio', { name: '매도' }))],
        ['지정가로', () => fireEvent.click(screen.getByRole('radio', { name: '지정가' }))],
    ])('확인 단계에서 %s 바꾸면 확인이 풀린다', async (_name, change) => {
        renderPanel({ holding });
        await press(1);
        expect(submitButton()).toHaveTextContent('한 번 더');
        change();
        expect(submitButton()).not.toHaveTextContent('한 번 더');
    });

    it('5초 안에 다시 누르지 않으면 확인이 풀린다', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        renderPanel();
        fireEvent.click(submitButton());
        expect(submitButton()).toHaveTextContent('한 번 더');
        await vi.advanceTimersByTimeAsync(5100);
        await waitFor(() => expect(submitButton()).not.toHaveTextContent('한 번 더'));
        vi.useRealTimers();
    });

    it('끝난 주문의 안내는 잠시 뒤 사라지고, 실패는 남는다', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        renderPanel();
        const twice = () => {
            fireEvent.click(submitButton());
            fireEvent.click(submitButton());
        };
        twice();
        await screen.findByRole('status');
        await vi.advanceTimersByTimeAsync(8100);
        await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
        mocked.placeOrder.mockRejectedValue(new Error('실패'));
        twice();
        await screen.findByRole('alert');
        await vi.advanceTimersByTimeAsync(20_000);
        expect(screen.getByRole('alert')).toHaveTextContent('실패');
        vi.useRealTimers();
    });

    it('현금으로 살 수 없는 수량은 막는다. 비율 버튼은 살 수 있는 수량에서 센다', async () => {
        renderPanel();
        set('수량', '6');
        expect(summary()).toBe('5주까지 살 수 있습니다');
        expect(submitButton()).toBeDisabled();
        for (const [name, quantity] of [
            ['최대', '5'],
            ['50%', '2'],
            // 25%와 10%는 1주가 안 된다. 1주로 올린다.
            ['10%', '1'],
        ] as const) {
            fireEvent.click(screen.getByRole('button', { name }));
            expect(screen.getByLabelText('수량')).toHaveValue(quantity);
        }
    });

    it('수량 버튼은 1주 밑으로 내려가지 않고, 비우면 입력하라고 말한다', async () => {
        renderPanel();
        fireEvent.click(screen.getByRole('button', { name: '수량 줄이기' }));
        expect(screen.getByLabelText('수량')).toHaveValue('1');
        fireEvent.click(screen.getByRole('button', { name: '수량 늘리기' }));
        expect(screen.getByLabelText('수량')).toHaveValue('2');
        set('수량', '');
        expect(summary()).toBe('수량을 입력하세요');
    });

    it('매도: 봇 몫과 대기 중인 매도를 뺀 만큼만 판다', () => {
        renderPanel({ firstSide: 'sell', holding, pendingSell: 1 });
        expect(screen.getByText('2주')).toBeInTheDocument();
        expect(
            screen.getByText('봇 10주, 대기 중인 매도 1주를 뺀 수량입니다.'),
        ).toBeInTheDocument();
        set('수량', '3');
        expect(summary()).toBe('2주까지 팔 수 있습니다');
    });

    it('worst: 시세를 못 읽으면 잠긴다. 금액을 모르는 주문을 내지 않는다', () => {
        renderPanel({ quote: { ...quote, price: null, change: null, changePct: null } });
        expect(summary()).toBe('시세를 읽지 못해 주문할 수 없습니다');
        expect(submitButton()).toBeDisabled();
    });

    it.each([
        [
            '거절',
            { status: 'rejected', rejectReason: 'insufficient-buying-power' },
            'NVDA 매수 주문이 거절됐습니다: 주문 가능 금액이 부족합니다.',
        ],
        ['사유 없는 취소', { status: 'canceled' }, 'NVDA 매수 주문이 취소됐습니다.'],
    ])('worst: %s되면 사유를 알린다', async (_name, over, text) => {
        mocked.placeOrder.mockResolvedValue({ order: order({ ...over, filledQuantity: 0 }) });
        renderPanel();
        await press();
        expect(await screen.findByRole('alert')).toHaveTextContent(text);
    });

    it('아직 체결 전이면 내역에서 보라고 한다', async () => {
        mocked.placeOrder.mockResolvedValue({
            order: order({ status: 'pending', filledQuantity: 0, resolvedAt: null }),
        });
        renderPanel();
        await press();
        expect(await screen.findByRole('status')).toHaveTextContent('체결되면 내역에 표시됩니다');
        expect(onPlaced).toHaveBeenCalledWith(true);
    });

    it('worst: 서버의 사유를 그대로 보여주고 다시 누를 수 있다', async () => {
        mocked.placeOrder.mockRejectedValue(
            new ApiError(502, JSON.stringify({ error: '주문 결과를 확인하지 못했습니다' })),
        );
        renderPanel();
        await press();
        expect(await screen.findByRole('alert')).toHaveTextContent('주문 결과를 확인하지 못했');
        expect(submitButton()).toHaveTextContent('매수');
        expect(onPlaced).not.toHaveBeenCalled();
    });
});

describe('OrderPanel: 지정가', () => {
    const limit = () => fireEvent.click(screen.getByRole('radio', { name: '지정가' }));

    it('현재가로 한 번 채우고 그 뒤로는 시세를 따라가지 않는다. 가격 버튼은 한 칸씩 움직인다', () => {
        const { rerender } = renderPanel();
        limit();
        expect(screen.getByLabelText('가격')).toHaveValue('200.00');
        rerender({ quote: { ...quote, price: 205 } });
        expect(screen.getByLabelText('가격')).toHaveValue('200.00');
        fireEvent.click(screen.getByRole('button', { name: '가격 줄이기' }));
        expect(screen.getByLabelText('가격')).toHaveValue('199.90');
        fireEvent.click(screen.getByRole('button', { name: '가격 늘리기' }));
        expect(screen.getByLabelText('가격')).toHaveValue('200.00');
    });

    it('호가를 누르면 시장가여도 그 가격의 지정가가 된다', async () => {
        renderPanel();
        await userEvent
            .setup()
            .click(await screen.findByRole('button', { name: '매수 호가 $199.90' }));
        expect(summary()).toBe('토스에서 NVDA 1주 $199.90 지정가 매수');
        await press();
        expect(mocked.placeOrder).toHaveBeenCalledWith(
            expect.objectContaining({ limitPrice: 199.9 }),
        );
    });

    it('살 수 있는 수량과 금액은 지정가로 센다', () => {
        renderPanel();
        limit();
        set('가격', '100');
        set('수량', '10');
        expect(screen.getByText('10주')).toBeInTheDocument();
        expect(screen.getAllByText('$1,000.00')).toHaveLength(2);
        expect(submitButton()).toBeEnabled();
    });

    it('현재가와 많이 다른 가격은 알려 준다. 막지는 않는다', () => {
        renderPanel();
        limit();
        set('가격', '20');
        expect(screen.getByText('현재가보다 90% 낮은 가격입니다.')).toBeInTheDocument();
        set('가격', '240');
        expect(screen.getByText('현재가보다 20% 높은 가격입니다.')).toBeInTheDocument();
        set('가격', '195');
        expect(screen.queryByText(/가격입니다/)).not.toBeInTheDocument();
        set('가격', '');
        expect(summary()).toBe('가격을 입력하세요');
    });

    it('걸리면 대기 목록에서 고칠 수 있다고 알린다', async () => {
        mocked.placeOrder.mockResolvedValue({
            order: order({
                status: 'pending',
                filledQuantity: 0,
                resolvedAt: null,
                limitPrice: '190',
            }),
        });
        renderPanel();
        limit();
        set('가격', '190');
        await press();
        expect(await screen.findByRole('status')).toHaveTextContent('정정하거나 취소할 수');
        expect(onPlaced).toHaveBeenCalledWith(true);
    });

    it('장이 닫혀 있으면 지정가로 시작하고, 시장가는 막는다', () => {
        renderPanel({ quote: { ...quote, marketOpen: false } });
        expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
        expect(screen.getByText(/주문이 거절될 수 있습니다/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('radio', { name: '시장가' }));
        expect(summary()).toBe('시장가는 정규장에서만 주문할 수 있습니다');
    });

    it('worst: 가격을 적는 사이 장이 열려도 지정가가 시장가로 바뀌지 않는다', async () => {
        const { rerender } = renderPanel({ quote: { ...quote, marketOpen: false } });
        set('가격', '195');
        rerender({ quote: { ...quote, marketOpen: true } });
        expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
        expect(summary()).toBe('토스에서 NVDA 1주 $195.00 지정가 매수');
    });

    it('시세가 오기 전에는 정하지 않는다. 첫 시세가 장 마감이면 지정가로 시작한다', () => {
        const { rerender } = renderPanel({ quote: undefined });
        rerender({ quote: { ...quote, marketOpen: false } });
        expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
    });
});

describe('OrderPanel: 예약', () => {
    const reserve = (when?: string) => {
        fireEvent.click(screen.getByRole('radio', { name: '예약' }));
        if (when) set('예약 조건', when);
    };

    it('가격: 조건 가격을 정해 두 번 눌러 건다. 호가를 누르면 조건 가격이 된다', async () => {
        renderPanel();
        reserve();
        expect(summary()).toBe('조건 가격을 입력하세요');
        await userEvent
            .setup()
            .click(await screen.findByRole('button', { name: '매수 호가 $199.60' }));
        expect(summary()).toBe('토스에서 $199.60 이하가 되면 NVDA 1주 시장가 매수');
        await press();
        expect(mocked.placeOrder).not.toHaveBeenCalled();
        expect(mocked.createCondition).toHaveBeenCalledWith({
            broker: 'toss',
            symbol: 'NVDA',
            side: 'buy',
            quantity: 1,
            condition: 'price_lte',
            triggerPrice: 199.6,
            validDays: 1,
        });
        expect(await screen.findByRole('status')).toHaveTextContent('예약했습니다.');
        expect(screen.getByLabelText('조건 가격')).toHaveValue('');
        expect(onPlaced).toHaveBeenCalledWith(true);
    });

    it('시가 대비 %: 방향을 고르고, 오늘의 가격을 보여준다. 30일을 고를 수 있다', async () => {
        renderPanel();
        reserve('open');
        set('퍼센트', '10');
        expect(screen.getByText('오늘 기준 $189.00')).toBeInTheDocument();
        expect(summary()).toContain('시가보다 10% 내리면 NVDA 1주 시장가 매수');
        fireEvent.click(screen.getByRole('radio', { name: '30일' }));
        await press();
        expect(mocked.createCondition).toHaveBeenCalledWith(
            expect.objectContaining({
                condition: 'price_lte',
                triggerBasis: 'open',
                triggerPct: -10,
                validDays: 30,
            }),
        );
    });

    it('장이 열리기 전에는 시가와 전일 종가의 가격을 모른다고 말한다', () => {
        renderPanel({ quote: { ...quote, marketOpen: false, open: null } });
        reserve('prev_close');
        set('퍼센트', '3');
        fireEvent.click(screen.getByRole('radio', { name: '오르면' }));
        expect(screen.getByText('가격은 장이 열리면 정해집니다.')).toBeInTheDocument();
        expect(summary()).toContain('전일 종가보다 3% 오르면');
    });

    it('현재가 대비 %는 가격으로 바꿔 건다', async () => {
        renderPanel();
        reserve('now');
        set('퍼센트', '5');
        expect(screen.getByText('조건 가격 $190.00')).toBeInTheDocument();
        await press();
        expect(mocked.createCondition).toHaveBeenCalledWith(
            expect.objectContaining({ condition: 'price_lte', triggerPrice: 190 }),
        );
    });

    it('내 평단 대비 %는 보유 종목에만 있다. 이 종목이 없는 계좌로 바꾸면 가격으로 돌아간다', () => {
        const { rerender } = renderPanel({ holding, firstSide: 'sell' });
        reserve('avg');
        set('퍼센트', '20');
        fireEvent.click(screen.getByRole('radio', { name: '오르면' }));
        expect(summary()).toContain('$216.00 이상이 되면 NVDA 1주 시장가 매도');
        rerender({ holding: undefined });
        expect(screen.getByLabelText('예약 조건')).toHaveValue('price');
        expect(screen.queryByRole('option', { name: '내 평단 대비 %' })).not.toBeInTheDocument();
    });

    it('장 시작, 장 마감: 가격도 기간도 묻지 않는다', async () => {
        renderPanel({ quote: { ...quote, marketOpen: false } });
        reserve('at_open');
        expect(screen.queryByRole('radiogroup', { name: '유효 기간' })).not.toBeInTheDocument();
        expect(summary()).toBe('토스에서 장이 열리면 NVDA 1주 시장가 매수');
        expect(screen.getByText('장이 열리고 1분 뒤에 주문합니다.')).toBeInTheDocument();
        set('예약 조건', 'at_close');
        expect(screen.getByText('장 마감 5분 전에 주문합니다.')).toBeInTheDocument();
        set('예약 조건', 'at_open');
        await press();
        expect(mocked.createCondition).toHaveBeenCalledWith({
            broker: 'toss',
            symbol: 'NVDA',
            side: 'buy',
            quantity: 1,
            condition: 'at_open',
            triggerPrice: undefined,
        });
    });

    it('예약 매수는 현금으로 막지 않는다. 예약 매도는 수동 몫까지만', () => {
        renderPanel({ holding, pendingSell: 3 });
        reserve();
        set('조건 가격', '150');
        set('수량', '100');
        expect(submitButton()).toBeEnabled();
        fireEvent.click(screen.getByRole('radio', { name: '매도' }));
        expect(summary()).toBe('3주까지 팔 수 있습니다');
    });

    it('확인하는 사이 시세가 조건 가격을 넘으면 다시 확인받는다', async () => {
        const { rerender } = renderPanel();
        reserve();
        set('조건 가격', '205');
        await press(1);
        expect(submitButton()).toHaveTextContent('한 번 더');
        rerender({ quote: { ...quote, price: 206 } });
        expect(summary()).toContain('$205.00 이하가 되면');
        expect(submitButton()).not.toHaveTextContent('한 번 더');
    });

    describe('나눠 걸기', () => {
        const split = (count: string, first: string, last: string, quantity: string) => {
            reserve();
            set('조건 가격', first);
            set('수량', quantity);
            set('나눠 걸기', count);
            set('마지막 가격', last);
        };

        it('첫 가격에서 마지막 가격까지 예약 여러 개로 건다', async () => {
            renderPanel();
            split('3', '190', '170', '10');
            expect(summary()).toBe(
                '토스에서 3번에 나눠 매수: $190.00 4주, $180.00 3주, $170.00 3주',
            );
            expect(screen.getByText('$1,810.00')).toBeInTheDocument();
            await press();
            await waitFor(() => expect(mocked.createCondition).toHaveBeenCalledTimes(3));
            expect(
                mocked.createCondition.mock.calls.map(([c]) => [
                    c.triggerPrice,
                    c.quantity,
                    c.condition,
                ]),
            ).toEqual([
                [190, 4, 'price_lte'],
                [180, 3, 'price_lte'],
                [170, 3, 'price_lte'],
            ]);
        });

        it.each([
            ['마지막 가격 없음', ['2', '190', '', '4'], '마지막 가격을 입력하세요'],
            ['수량 부족', ['3', '190', '170', '2'], '3번에 나누려면 3주 이상이어야 합니다'],
            ['현재가 양쪽', ['2', '190', '210', '4'], '모두 낮아야 합니다'],
        ])('worst: %s이면 걸 수 없다', (_name, args, problem) => {
            renderPanel();
            split(...(args as [string, string, string, string]));
            expect(summary()).toContain(problem);
            expect(submitButton()).toBeDisabled();
        });

        it('worst: 일부만 걸리면 몇 건인지 말한다. 하나도 못 걸었으면 사유만', async () => {
            mocked.createCondition
                .mockResolvedValueOnce({ order: {} as never })
                .mockRejectedValueOnce(new Error('네트워크'));
            renderPanel();
            split('2', '190', '180', '4');
            await press();
            expect(await screen.findByRole('alert')).toHaveTextContent(
                '2건 중 1건만 예약했습니다. 나머지는 실패했습니다: 네트워크',
            );
            mocked.createCondition.mockRejectedValueOnce(new Error('한도 초과'));
            await press();
            await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/^한도 초과$/));
        });
    });
});
