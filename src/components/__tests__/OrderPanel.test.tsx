import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderPanel, type OrderForm } from '../OrderPanel';
import { SheetFrame } from '../Sheet';
import {
    api,
    ApiError,
    type Account,
    type AccountHolding,
    type ManualOrder,
    type Quote,
} from '@/lib/api';
import { memoryStorage } from '@/lib/__tests__/memory-storage';
import { makeQueryClient } from '@/lib/query-client';
import { priceText, readExitBasis, rememberExitBasis } from '@/lib/trade';
import { humanUser } from '@/test-utils/human-user';

vi.mock('lightweight-charts', () => ({}));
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
    manualAvgPrice: 180,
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

type Props = Partial<Parameters<typeof OrderPanel>[0]>;
const onResult = vi.fn();
function renderPanel(
    over: Props = {},
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
    const wrap = (props: Props) => {
        const panel = (
            <OrderPanel
                account={account}
                symbol="NVDA"
                holding={undefined}
                pendingSell={0}
                quote={quote}
                onResult={onResult}
                {...props}
            />
        );
        return (
            <QueryClientProvider client={client}>
                {/* 호가창이 없으면 창 안이다. */}
                {props.book === false ? <SheetFrame onClose={vi.fn()}>{panel}</SheetFrame> : panel}
            </QueryClientProvider>
        );
    };
    const view = render(wrap(over));
    return { ...view, rerender: (next: Props) => view.rerender(wrap({ ...over, ...next })) };
}
/** 서버가 예약을 받았다. 따로 말하지 않으면 증권사에 걸렸다. */
const reserved = (over: object = {}) => ({
    order: { broker: 'toss', status: 'active', state: 'placed', note: null, ...over } as never,
});
const placed = reserved();
const choose = (name: string) => fireEvent.click(screen.getByRole('radio', { name }));
/** 가격 하나로 정할 수 없는 방식을 고른다. 시각은 시장가의 아랫줄, 종가와 시가는 가격의 기준, 나눠 걸기는 수량 옆에 있다. */
const special = (value: 'split' | 'open' | 'prev_close' | 'at_open' | 'at_close') => {
    if (value === 'split') return choose('나눠서');
    if (value === 'open') return choose('시가');
    if (value === 'prev_close') return choose('종가');
    choose('시장가');
    if (value === 'at_close') return choose('장 마감');
    // 정규장이 열려 있으면 "장 시작"은 다음 장이다.
    choose(screen.queryByRole('radio', { name: '다음 장' }) ? '다음 장' : '장 시작');
};
const goBack = () => choose('한 번에');
/** 종가나 시가에서 몇 %. 부호는 배지로 고르고 숫자를 친다. */
const percent = (value: number) => {
    const signs = value < 0 ? /^(종가|시가) -/ : /^(종가|시가) \+/;
    fireEvent.click(screen.getAllByRole('button', { name: signs })[0]!);
    set('퍼센트', String(Math.abs(value)));
};
/** 적은 가격이 무엇을 하는가: 가격칸의 이름(손절, 익절)과 그 아래 줄. */
const how = () => {
    const text = screen.queryByTestId('order-how')?.textContent;
    if (text == null) return null;
    return [screen.queryByTestId('price-role')?.textContent, text].filter(Boolean).join(' ');
};
const flip = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
/** 주문을 내는 큰 버튼. */
const submitButton = () =>
    screen.getByRole('button', {
        name: /^(한 번 더 누르면 .+에서 )?(매[수도]( 예약| 걸기)?|(손절|익절|돌파 매수) 걸기)$/,
    });
const summary = () => screen.getByTestId('order-summary').textContent;
const set = (label: string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = async (times = 2) => {
    const user = humanUser();
    for (let i = 0; i < times; i++) await user.click(submitButton());
};

afterEach(() => vi.useRealTimers());
beforeEach(() => {
    vi.resetAllMocks();
    mocked.getOrderbook.mockResolvedValue({ symbol: 'NVDA', source: null, asks: [], bids: [] });
    mocked.placeOrder.mockResolvedValue({ order: order() });
    mocked.createCondition.mockResolvedValue(placed);
});

describe('OrderPanel: 시장가', () => {
    it('두 번 눌러야 나간다. 결과를 알리고 수량을 되돌린다', async () => {
        renderPanel();
        set('수량', '2');
        expect(summary()).toBe('토스에서 NVDA 2주 시장가 매수');
        expect(screen.getByText('약 $400.00')).toBeInTheDocument();
        await press(1);
        // 어느 계좌에서 나가는지 누르기 직전에 한 번 더 보인다.
        expect(submitButton()).toHaveTextContent('한 번 더 누르면 토스에서 매수');
        expect(mocked.placeOrder).not.toHaveBeenCalled();
        await press(1);
        expect(mocked.placeOrder).toHaveBeenCalledWith({
            broker: 'toss',
            symbol: 'NVDA',
            side: 'buy',
            quantity: 2,
            requestId: expect.stringMatching(/^[a-z0-9-]{8,}$/),
        });
        expect(await screen.findByRole('status')).toHaveTextContent(
            'NVDA 2주를 $200.10에 매수했습니다.',
        );
        expect(screen.getByLabelText('수량')).toHaveValue('1');
        expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ ok: true }), {
            seen: true,
            done: true,
            list: 'history',
        });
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
        await vi.advanceTimersByTimeAsync(700);
        fireEvent.click(submitButton());
        expect(submitButton()).toHaveTextContent('한 번 더');
        await vi.advanceTimersByTimeAsync(5100);
        await waitFor(() => expect(submitButton()).not.toHaveTextContent('한 번 더'));
    });

    it('worst: 손가락이 두 번 닿은 것은 확인이 아니다. 방금 나타난 버튼도 받지 않는다', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        renderPanel();
        fireEvent.click(submitButton());
        expect(submitButton()).not.toHaveTextContent('한 번 더');
        await vi.advanceTimersByTimeAsync(700);
        fireEvent.click(submitButton());
        fireEvent.click(submitButton());
        expect(submitButton()).toHaveTextContent('한 번 더');
        expect(mocked.placeOrder).not.toHaveBeenCalled();
    });

    it('끝난 주문의 안내는 다음 주문을 고르기 시작하면 지운다. 실패는 남는다', async () => {
        renderPanel();
        await press();
        await screen.findByRole('status');
        set('수량', '2');
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        mocked.placeOrder.mockRejectedValue(new Error('실패'));
        await press();
        await screen.findByRole('alert');
        set('수량', '3');
        expect(screen.getByRole('alert')).toHaveTextContent('실패');
    });

    it('worst: 답을 받지 못하면 나갔을 수 있다고 말하고, 다시 눌러도 같은 번호로 보낸다', async () => {
        const onShowOpen = vi.fn();
        mocked.placeOrder.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        renderPanel({ onShowOpen });
        await press();
        const alert = await screen.findByRole('alert');
        expect(alert).toHaveTextContent('주문이 나갔을 수 있으니 대기와 내역을 확인하세요.');
        fireEvent.click(screen.getByRole('button', { name: '대기 목록' }));
        expect(onShowOpen).toHaveBeenCalled();
        await press();
        const sent = () => mocked.placeOrder.mock.calls.map(([o]) => o.requestId);
        expect(sent()[1]).toBe(sent()[0]);
        // 끝난 뒤의 같은 주문은 새 주문이다. 내용을 바꿔도 그렇다.
        await screen.findByRole('status');
        await press();
        await waitFor(() => expect(mocked.placeOrder).toHaveBeenCalledTimes(3));
        expect(sent()[2]).not.toBe(sent()[0]);
    });

    it('worst: 앞에서 이미 나간 주문이면 새로 나간 것처럼 말하지 않는다. 다시 누르면 새 번호다', async () => {
        mocked.placeOrder.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        renderPanel();
        set('수량', '3');
        await press();
        await screen.findByRole('alert');
        const answer = await mocked.placeOrder.getMockImplementation()!({} as never);
        mocked.placeOrder.mockResolvedValueOnce({ ...answer, duplicate: true });
        await press();
        const notice = await screen.findByRole('status');
        expect(notice).toHaveTextContent(/^앞에서 이미 나간 주문입니다\. /);
        // 이번에 나간 것이 아니니 적던 주문은 그대로 두고, 창도 닫지 않는다.
        expect(screen.getByLabelText('수량')).toHaveValue('3');
        for (const [, info] of onResult.mock.calls) expect(info).toMatchObject({ done: false });
        await press();
        await waitFor(() => expect(mocked.placeOrder).toHaveBeenCalledTimes(3));
        const sent = mocked.placeOrder.mock.calls.map(([o]) => o.requestId);
        expect(sent[1]).toBe(sent[0]);
        expect(sent[2]).not.toBe(sent[0]);
    });

    it('현금으로 살 수 없는 수량은 막는다. 비율 버튼은 살 수 있는 수량에서 센다', async () => {
        renderPanel();
        set('수량', '6');
        expect(summary()).toBe('5주까지 살 수 있습니다');
        expect(submitButton()).toBeDisabled();
        for (const [name, quantity] of [
            ['최대 5주', '5'],
            ['50%', '2'],
            // 25%와 10%는 1주가 안 된다. 1주로 올린다.
            ['10%', '1'],
        ] as const) {
            fireEvent.click(screen.getByRole('button', { name }));
            expect(screen.getByLabelText('수량')).toHaveValue(quantity);
        }
    });

    it('한 주도 살 수 없으면 "0주까지"라고 하지 않는다', () => {
        renderPanel({ account: { ...account, cash: 49.06 } });
        expect(summary()).toBe('현금 $49.06로는 1주를 살 수 없습니다');
        expect(submitButton()).toBeDisabled();
    });

    it.each([
        ['buy', '매수', true],
        ['sell', '매도', false],
    ] as const)('%s 체결 뒤에 손절, 익절로 이어 간다', async (side, name, bought) => {
        const onSetExits = vi.fn();
        mocked.placeOrder.mockResolvedValue({ order: order({ side }) });
        renderPanel({ holding, firstSide: side, onSetExits });
        await press();
        expect(await screen.findByRole('status')).toHaveTextContent(`${name}했습니다.`);
        const next = screen.queryByRole('button', { name: '손절, 익절 걸기' });
        expect(next != null).toBe(bought);
        if (next) fireEvent.click(next);
        expect(onSetExits).toHaveBeenCalledTimes(bought ? 1 : 0);
    });

    it('worst: 사고 나서 계좌를 바꾸면 손절, 익절로 잇지 않는다. 다른 계좌의 주식에 걸게 된다', async () => {
        const { rerender } = renderPanel({ onSetExits: vi.fn() });
        await press();
        const next = () => screen.queryByRole('button', { name: '손절, 익절 걸기' });
        await waitFor(() => expect(next()).toBeInTheDocument());
        rerender({ account: { ...account, broker: 'meritz' } });
        expect(next()).not.toBeInTheDocument();
        expect(screen.getByRole('status')).toHaveTextContent('매수했습니다.');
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
        expect(screen.getByRole('button', { name: '최대 2주' })).toBeInTheDocument();
        expect(
            screen.getByText('봇 10주, 대기 중인 매도 1주를 뺀 수량입니다.'),
        ).toBeInTheDocument();
        set('수량', '3');
        expect(summary()).toBe('2주까지 팔 수 있습니다');
    });

    it('worst: 시세를 못 읽으면 잠긴다. 금액을 모르는 주문을 내지 않는다', () => {
        renderPanel({ quote: { ...quote, price: null, change: null, changePct: null } });
        expect(summary()).toBe('시세를 읽지 못했습니다. 지정가로는 주문할 수 있습니다');
        expect(submitButton()).toBeDisabled();
    });

    it('보유를 못 읽은 계좌의 매도는 막지 않는다. 낼 때 서버가 다시 본다', async () => {
        renderPanel({ firstSide: 'sell', account: { ...account, holdings: null } });
        expect(screen.getByText('보유 수량을 확인하지 못했습니다.')).toBeInTheDocument();
        await press();
        expect(mocked.placeOrder).toHaveBeenCalledWith(
            expect.objectContaining({ side: 'sell', quantity: 1 }),
        );
    });

    it('걸어 둔 매도 예약이 있으면 알린다', () => {
        renderPanel({ firstSide: 'sell', holding, reservedSell: 3 });
        expect(screen.getByText(/매도 예약 3주가 걸려 있습니다/)).toBeInTheDocument();
    });

    it.each([
        [
            '거절',
            { status: 'rejected', rejectReason: 'insufficient-buying-power' },
            'NVDA 매수 주문이 거절됐습니다: 주문 가능 금액이 부족합니다.',
        ],
        ['사유 없는 취소', { status: 'canceled' }, 'NVDA 매수 주문이 취소됐습니다.'],
    ])(
        'worst: %s되면 사유를 알린다. 고쳐서 다시 내게 수량은 그대로 둔다',
        async (_name, over, text) => {
            mocked.placeOrder.mockResolvedValue({ order: order({ ...over, filledQuantity: 0 }) });
            renderPanel();
            fireEvent.change(screen.getByLabelText('수량'), { target: { value: '3' } });
            await press();
            expect(await screen.findByRole('alert')).toHaveTextContent(text);
            expect(screen.getByLabelText('수량')).toHaveValue('3');
            // 거절도 내역에 남는다. 부모는 이 결과로 창을 닫을지 정한다.
            const info = { seen: true, done: false, list: 'history' };
            expect(onResult).toHaveBeenCalledWith({ ok: false, text }, info);
        },
    );

    it('아직 체결 전이면 냈다고만 한다', async () => {
        mocked.placeOrder.mockResolvedValue({
            order: order({ status: 'pending', filledQuantity: 0, resolvedAt: null }),
        });
        renderPanel();
        await press();
        const text = 'NVDA 2주 매수 주문을 냈습니다.';
        expect((await screen.findByRole('status')).textContent).toContain(text);
        expect(onResult).toHaveBeenCalledWith(
            expect.objectContaining({ ok: true, text }),
            expect.objectContaining({ list: 'open' }),
        );
    });

    it('worst: 서버의 사유를 그대로 보여주고 다시 누를 수 있다', async () => {
        mocked.placeOrder.mockRejectedValue(
            new ApiError(502, JSON.stringify({ error: '주문 결과를 확인하지 못했습니다' })),
        );
        renderPanel();
        await press();
        expect(await screen.findByRole('alert')).toHaveTextContent('주문 결과를 확인하지 못했');
        expect(submitButton()).toHaveTextContent('매수');
        expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ ok: false }), {
            seen: true,
            done: false,
        });
    });
});

describe('OrderPanel: 보낸 뒤', () => {
    const later = <T,>() => {
        let settle!: { ok: (value: T) => void; fail: (err: unknown) => void };
        const promise = new Promise<T>((ok, fail) => (settle = { ok, fail }));
        return { promise, settle };
    };

    it('worst: 연결이 없으면 바로 말한다. 쥐고 있다가 연결이 돌아왔을 때 내지 않는다', async () => {
        renderPanel({}, makeQueryClient());
        mocked.placeOrder.mockRejectedValue(new TypeError('Failed to fetch'));
        onlineManager.setOnline(false);
        try {
            await press();
            expect(await screen.findByRole('alert')).toHaveTextContent('답을 받지 못했습니다.');
            set('수량', '40');
            await act(async () => onlineManager.setOnline(true));
            expect(mocked.placeOrder).toHaveBeenCalledTimes(1);
        } finally {
            onlineManager.setOnline(true);
        }
    });

    it('worst: 서버도 증권사의 답을 못 받았으면(주문이 실린 502) 다시 눌러도 같은 번호다. 거절이면 새 번호다', async () => {
        const error = '주문 결과를 확인하지 못했습니다. 증권사 앱에서 체결 여부를 확인하세요.';
        const refuse = (body: object) =>
            mocked.placeOrder.mockRejectedValueOnce(new ApiError(502, JSON.stringify(body)));
        refuse({ error, order: { id: 1, status: 'error' } });
        refuse({ error: '매도 가능 수량을 확인하지 못했습니다' });
        renderPanel({ onShowOpen: vi.fn() });
        await press();
        expect(await screen.findByRole('alert')).toHaveTextContent(error);
        expect(screen.getByRole('button', { name: '대기 목록' })).toBeInTheDocument();
        await press();
        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('매도 가능 수량'));
        expect(screen.queryByRole('button', { name: '대기 목록' })).not.toBeInTheDocument();
        await press();
        await screen.findByRole('status');
        const ids = mocked.placeOrder.mock.calls.map(([o]) => o.requestId);
        expect(ids[1]).toBe(ids[0]);
        expect(ids[2]).not.toBe(ids[0]);
    });

    it('worst: 시세를 모르는 채 낸 지정가의 답을 잃고, 시세가 온 뒤 다시 눌러도 같은 번호다. 새 번호면 두 번 나간다', async () => {
        mocked.placeOrder.mockRejectedValue(new TypeError('Failed to fetch'));
        const { rerender } = renderPanel({ quote: undefined });
        choose('지정가');
        set('가격', '199.5');
        await press();
        await screen.findByRole('alert');
        rerender({ quote });
        await press();
        await waitFor(() => expect(mocked.placeOrder).toHaveBeenCalledTimes(2));
        const [first, second] = mocked.placeOrder.mock.calls.map(([o]) => o);
        expect(second).toEqual(first);
    });

    it('worst: 앞에서 낸 주문이 거절됐던 것이면 나갔다고 하지 않는다', async () => {
        mocked.placeOrder.mockResolvedValue({
            order: order({ status: 'rejected', rejectReason: 'not-accepted', filledQuantity: 0 }),
            duplicate: true,
        });
        renderPanel();
        await press();
        expect(await screen.findByRole('alert')).toHaveTextContent(
            '앞에서 낸 NVDA 매수 주문이 거절됐습니다: 증권사에 접수되지 않았습니다.',
        );
    });

    describe('부모가 들고 있는, 적은 것', () => {
        const onForm = vi.fn();
        const kept = () => onForm.mock.lastCall![0] as OrderForm | null;

        it('적을 때마다 알린다. 다시 그린 칸은 그것으로 시작한다', async () => {
            const first = renderPanel({ onForm, holding });
            expect(onForm).not.toHaveBeenCalled();
            choose('매도');
            choose('지정가');
            set('가격', '210');
            choose('30일');
            set('수량', '3');
            expect(kept()).toMatchObject({
                side: 'sell',
                kind: 'limit',
                when: null,
                daily: null,
                split: null,
                atText: '210',
                reads: 'limit',
                quantityText: '3',
                days: { limit: 30 },
            });
            const saved = kept()!;
            first.unmount();
            renderPanel({ saved: () => saved, holding });
            expect(summary()).toContain('NVDA 3주 $210.00 지정가 매도');
            expect(screen.getByRole('radio', { name: '30일' })).toBeChecked();
        });

        it('worst: 직접 고친 회차도 그대로다. 고르게 다시 나누면 확인한 것과 다른 값에 걸린다', () => {
            const first = renderPanel({ onForm });
            special('split');
            choose('2번');
            set('첫 가격', '190');
            set('마지막 가격', '180');
            set('수량', '4');
            set('2회 가격', '171');
            set('2회 수량', '3');
            const saved = kept()!;
            first.unmount();
            renderPanel({ saved: () => saved });
            expect(screen.getByLabelText('2회 가격')).toHaveValue('171');
            expect(screen.getByLabelText('2회 수량')).toHaveValue('3');
            // 나누는 기준을 바꾸면 다시 고르게 나눈다.
            set('마지막 가격', '182');
            expect(screen.getByLabelText('2회 가격')).toHaveValue('182.00');
        });

        it('worst: 보내는 순간 지운다. 다시 연 창에 남아 있으면 두 번 산다. 나가지 않은 것이 확실할 때만 되돌린다', async () => {
            renderPanel({ onForm });
            set('수량', '3');
            const first = later<never>();
            mocked.placeOrder.mockReturnValueOnce(first.promise);
            await press();
            expect(kept()).toBeNull();
            await act(async () => first.settle.fail(new ApiError(409, '{"error":"거부"}')));
            expect(kept()).toMatchObject({ quantityText: '3' });
            // 그사이 새로 적은 것이 있으면 부모가 그쪽을 남긴다.
            expect(onForm.mock.lastCall![1]).toBe(true);
            mocked.placeOrder.mockRejectedValueOnce(new TypeError('Failed to fetch'));
            await press();
            await waitFor(() => expect(mocked.placeOrder).toHaveBeenCalledTimes(2));
            expect(kept()).toBeNull();
        });

        it('나간 뒤 칸이 비워진 것은 적은 것이 아니다. 다음 주문을 적기 시작하면 다시 알린다', async () => {
            renderPanel({ onForm });
            set('수량', '3');
            await press();
            await screen.findByRole('status');
            expect(kept()).toBeNull();
            set('수량', '7');
            expect(kept()).toMatchObject({ quantityText: '7' });
        });
    });

    it('떠 있는 칸에 가격을 고르면 지정가칸에 들어간다. 나눠 거는 중이면 첫 가격이고, 반대쪽이면 나누지 않는다', () => {
        const { rerender } = renderPanel({ firstSide: 'buy' });
        special('open');
        rerender({ firstSide: 'buy', start: { reads: 'limit', price: 190 } });
        expect(screen.getByLabelText('가격')).toHaveValue('190.00');
        special('split');
        rerender({ firstSide: 'buy', start: { reads: 'limit', price: 185 } });
        expect(screen.getByLabelText('첫 가격')).toHaveValue('185.00');
        choose('매도');
        rerender({ firstSide: 'buy', start: { reads: 'limit', price: 180 } });
        expect(screen.getByLabelText('가격')).toHaveValue('180.00');
        expect(summary()).toContain('NVDA 1주 $180.00 지정가 매수');
    });

    it('worst: 떠 있는 칸의 방향과 다른 가격을 골랐으면 새 주문이다. 매도 칸에 매수 가격만 들어가면 반대로 나간다', () => {
        const { rerender } = renderPanel({ firstSide: 'buy' });
        choose('매도');
        choose('지정가');
        set('가격', '210');
        choose('30일');
        rerender({ firstSide: 'buy', start: { reads: 'limit', price: 190 } });
        // 앞의 것에 고른 기간도 따라가지 않는다.
        expect(screen.getByRole('radio', { name: '오늘만' })).toBeChecked();
        expect(summary()).toContain('NVDA 1주 $190.00 지정가 매수');
    });

    it('적던 칸을 다시 그리면서 새로 고른 가격이 있으면 그 가격을 넣는다', () => {
        const saved = {
            side: 'sell',
            kind: 'limit',
            atText: '210',
            reads: 'limit',
            quantityText: '3',
            start: null,
        } as const;
        renderPanel({
            saved: () => saved,
            holding,
            firstSide: 'sell',
            start: { reads: 'limit', price: 220 },
        });
        expect(summary()).toContain('NVDA 3주 $220.00 지정가 매도');
    });

    describe('답을 받지 못한 예약', () => {
        const sent = () => mocked.createCondition.mock.calls.map(([c]) => c);
        const lose = () =>
            mocked.createCondition.mockRejectedValueOnce(new TypeError('Failed to fetch'));

        it('worst: 30일로 건 것은 시세가 그 가격에 닿아도 같은 예약이다. 당일 주문으로 바뀌면 다른 번호로 한 번 더 산다', async () => {
            lose();
            const { rerender } = renderPanel();
            choose('지정가');
            set('가격', '199.5');
            choose('30일');
            await press();
            await screen.findByRole('alert');
            for (const price of [199.6, 199.5, 199]) {
                rerender({ quote: { ...quote, price } });
                expect(screen.getByRole('radio', { name: '30일' })).toBeChecked();
                expect(submitButton()).toHaveTextContent(/^매수 걸기$/);
            }
            await press();
            expect(mocked.placeOrder).not.toHaveBeenCalled();
            // 이제 지금 나가는 지정가라는 것만 다르다.
            expect(sent()[1]).toEqual({ ...sent()[0], direct: true });
        });

        it.each([
            ['시장가', { session: 'pre' }, { marketOpen: true, session: 'regular' }],
            ['지정가', { session: 'closed' }, { session: 'day' }],
        ] as const)(
            'worst: %s 예약의 답을 잃은 사이 장이 열려 바로 내는 주문이 돼도 번호는 같다. 서버가 그것으로 한 번만 낸다',
            async (name, then, now) => {
                lose();
                const { rerender } = renderPanel({
                    quote: { ...quote, marketOpen: false, ...then },
                });
                choose(name);
                await press();
                await screen.findByRole('alert');
                rerender({ quote: { ...quote, marketOpen: false, ...now } });
                expect(submitButton()).toHaveTextContent(/^매수$/);
                await press();
                expect(mocked.placeOrder).toHaveBeenCalledTimes(1);
                const [again] = mocked.placeOrder.mock.calls[0]!;
                expect(again.requestId).toBe(sent()[0]!.requestId);
            },
        );

        it('worst: 장 마감 예약의 답을 잃은 사이 그 장이 닫혀도 번호는 같다. 다르면 오늘과 내일 두 번 산다', async () => {
            lose();
            const [then, next] = ['2026-12-28T21:00:00.000Z', '2026-12-29T21:00:00.000Z'];
            const { rerender } = renderPanel({ quote: { ...quote, closesAt: then } });
            special('at_close');
            await press();
            await screen.findByRole('alert');
            rerender({ quote: { ...quote, closesAt: next } });
            await press();
            await waitFor(() => expect(sent()).toHaveLength(2));
            // 서버가 견줄 때는 지금 화면이 적은 것이다.
            expect(sent().map((c) => c.expects)).toEqual([then, next]);
            expect(sent()[1]!.requestId).toBe(sent()[0]!.requestId);
        });

        it('worst: 다음 장 예약의 답을 잃은 사이 그 장이 열리면 지금 내는 주문이 되고 번호는 같다', async () => {
            lose();
            const { rerender } = renderPanel({
                quote: { ...quote, opensAt: '2026-12-28T14:30:00.000Z' },
            });
            special('at_open');
            await press();
            await screen.findByRole('alert');
            rerender({ quote: { ...quote, opensAt: '2026-12-29T14:30:00.000Z' } });
            expect(submitButton()).toHaveTextContent(/^매수$/);
            await press();
            expect(mocked.placeOrder.mock.calls[0]![0].requestId).toBe(sent()[0]!.requestId);
        });

        it('장 시작의 답을 잃고 장 마감을 고르면 다른 예약이다', async () => {
            lose();
            renderPanel({ quote: { ...quote, opensAt: '2026-12-28T14:30:00.000Z' } });
            special('at_open');
            await press();
            await screen.findByRole('alert');
            special('at_close');
            await press();
            await waitFor(() => expect(sent()).toHaveLength(2));
            expect(sent()[1]!.requestId).not.toBe(sent()[0]!.requestId);
        });

        it('worst: 다시 누르는 사이 시세가 바뀌어도 같은 번호, 같은 가격이다. 새 번호면 두 번 걸린다', async () => {
            mocked.createCondition.mockRejectedValueOnce(new TypeError('Failed to fetch'));
            const { rerender } = renderPanel();
            flip('현재가 -5%');
            choose('30일');
            set('수량', '10');
            await press();
            await screen.findByRole('alert');
            rerender({ quote: { ...quote, price: 201 } });
            const already = { side: 'buy', condition: 'price_lte', triggerPrice: '190' };
            mocked.createCondition.mockResolvedValue({
                ...reserved({ ...already, quantity: 10 }),
                duplicate: true,
            });
            await press();
            const [first, second] = sent();
            expect(second).toEqual(first);
            expect(await screen.findByRole('status')).toHaveTextContent(
                '앞에서 이미 건 예약입니다. NVDA 10주 $190.00 지정가',
            );
        });

        it('내용을 바꾸면 다른 예약이다', async () => {
            mocked.createCondition.mockRejectedValue(new TypeError('Failed to fetch'));
            renderPanel();
            special('open');
            percent(-5);
            await press();
            await screen.findByRole('alert');
            set('퍼센트', '6');
            await press();
            await waitFor(() => expect(sent()).toHaveLength(2));
            expect(sent()[1]!.requestId).not.toBe(sent()[0]!.requestId);
        });
    });

    describe('매수 예약이 묶은 현금', () => {
        it('직접 사는 주문은 그것까지 쓴다. 서버가 예약을 거두고 낸다', async () => {
            renderPanel({ reservedCash: 5000, account: { ...account, cash: 100 } });
            set('수량', '20');
            // 예약이 묶은 것까지다. 계좌의 현금($100)과 같은 이름으로 적지 않는다.
            expect(screen.getByText('주문 가능 $5,100.00')).toBeInTheDocument();
            expect(screen.getByText(/^매수 예약이 묶은 현금까지 쓰고,/)).toBeInTheDocument();
            await press();
            expect(mocked.placeOrder).toHaveBeenCalledTimes(1);
        });

        it('예약은 다른 예약이 묶은 현금을 쓰지 못한다', () => {
            renderPanel({ reservedCash: 5000, account: { ...account, cash: 400 } });
            expect(screen.getByText('주문 가능 $5,400.00')).toBeInTheDocument();
            choose('지정가');
            set('가격', '190');
            expect(screen.getByText('주문 가능 $5,400.00')).toBeInTheDocument();
            choose('30일');
            expect(screen.getByText('현금 $400.00')).toBeInTheDocument();
        });

        it('그래도 모자라면 막는다. 묶이지 않은 현금으로 되면 아무 말도 하지 않는다', () => {
            renderPanel({ reservedCash: 300, account: { ...account, cash: 250 } });
            expect(screen.queryByText(/매수 예약이 묶은/)).not.toBeInTheDocument();
            set('수량', '3');
            expect(summary()).toContain('2주까지 살 수 있습니다');
            expect(screen.queryByText(/매수 예약이 묶은/)).not.toBeInTheDocument();
        });
    });

    it('worst: 답이 오기 전에 창을 닫았으면 부모가 알린다. 다시 연 창은 앞의 주문을 기다리는 중이라고 말한다', async () => {
        const client = new QueryClient();
        const answer = later<never>();
        mocked.placeOrder.mockReturnValueOnce(answer.promise);
        const first = renderPanel({}, client);
        await press();
        expect(screen.queryByText(/^앞에서 낸 주문의 답을/)).not.toBeInTheDocument();
        first.unmount();
        renderPanel({}, client);
        expect(screen.getByRole('status')).toHaveTextContent('앞에서 낸 주문의 답을 기다리고');
        await act(async () => answer.settle.fail(new TypeError('Failed to fetch')));
        expect(onResult).toHaveBeenCalledWith(expect.objectContaining({ ok: false, open: true }), {
            seen: false,
            done: false,
        });
        await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    });

    it('worst: 예약의 답을 기다리는 사이 장이 열려 바로 내는 주문이 돼도, 앞의 것이 끝나기 전에는 누를 수 없다', async () => {
        const answer = later<ReturnType<typeof reserved>>();
        mocked.createCondition.mockReturnValueOnce(answer.promise);
        const { rerender } = renderPanel({
            quote: { ...quote, marketOpen: false, session: 'pre' },
        });
        choose('시장가');
        await press();
        const button = screen.getByRole('button', { name: '예약 중…' });
        rerender({ quote });
        expect(button).toBeDisabled();
        expect(button).toHaveTextContent('예약 중…');
        expect(screen.queryByText(/^앞에서 낸 주문의 답을/)).not.toBeInTheDocument();
        await act(async () => answer.settle.ok(reserved()));
        expect(submitButton()).toBeEnabled();
        expect(mocked.placeOrder).not.toHaveBeenCalled();
    });

    it('worst: 보내는 사이 시세가 그 값을 지나쳐도 결과는 확인한 그대로 적는다', async () => {
        const answer = later<ReturnType<typeof reserved>>();
        mocked.createCondition.mockReturnValueOnce(answer.promise);
        const { rerender } = renderPanel();
        choose('지정가');
        set('가격', '199.5');
        choose('30일');
        await press();
        rerender({ quote: { ...quote, price: 199.2 } });
        await act(async () => answer.settle.ok(reserved({ status: 'triggered', state: null })));
        expect(screen.getByRole('status')).toHaveTextContent(
            '예약했습니다. NVDA 1주 $199.50 지정가 매수. 토스에서 바로 체결됐습니다.',
        );
    });

    it('장이 열리거나 닫히면 다시 확인받는다. 같은 예약이 지금 주문되는지가 달라진다', async () => {
        const { rerender } = renderPanel();
        choose('지정가');
        set('가격', '190');
        choose('30일');
        await press(1);
        expect(submitButton()).toHaveTextContent('한 번 더');
        rerender({ quote: { ...quote, marketOpen: false } });
        expect(submitButton()).not.toHaveTextContent('한 번 더');
    });
});

describe('OrderPanel: 차트와 분석을 보면서 내는 낮은 모양', () => {
    it('머리에 방향과 어느 계좌의 무엇인지가 있다. 확인하는 사이 방향을 바꾸면 확인이 풀린다', async () => {
        renderPanel({ book: false, holding });
        const head = screen.getByRole('button', { name: '닫기' }).parentElement!;
        expect(head).toHaveTextContent('토스 NVDA, 평단 $180.00$200.00 +5.26%');
        await press(1);
        expect(submitButton()).toHaveTextContent('한 번 더');
        fireEvent.click(within(head).getByRole('radio', { name: '매도' }));
        expect(submitButton()).toHaveTextContent(/^매도$/);
        expect(summary()).toBe('토스에서 NVDA 1주 시장가 매도');
        expect(mocked.placeOrder).not.toHaveBeenCalled();
    });

    it('현금을 못 읽었으면 그렇다고 말한다. 비율 버튼이 왜 눌리지 않는지 알아야 한다', () => {
        renderPanel({ book: false, account: { ...account, cash: null } });
        expect(screen.getByText('현금 조회 실패')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '최대' })).toBeDisabled();
    });

    it('worst: 연달아 누르는 동안 생기고 사라지는 말은 버튼 위의 한 자리다. 칸 옆에 생기면 다음 누름이 "최대"에 닿는다', () => {
        renderPanel({ book: false, reservedCash: 5000, account: { ...account, cash: 400 } });
        const place = screen.getByTestId('order-notes');
        expect(place).toBeEmptyDOMElement();
        // 두 줄이 될 수 있으면 두 줄 자리를 처음부터 비워 둔다.
        const room = place.parentElement!.parentElement!;
        expect(room).toHaveClass('min-h-14.75');
        set('수량', '3');
        expect(place).toHaveTextContent(/^매수 예약이 묶은 현금까지 쓰고,/);
        set('수량', '99');
        expect(summary()).toBe('27주까지 살 수 있습니다');
        expect(place).toBeEmptyDOMElement();
        expect(screen.getByTestId('order-notes')).toBe(place);
        choose('지정가');
        set('가격', '190');
        choose('30일');
        set('수량', '3');
        expect(place).toHaveTextContent('30일 동안. 지금 현금($400.00)보다 많습니다.');
        expect(room).toHaveClass('min-h-14.75');
    });

    it('적은 가격이 현재가에서 얼마나 떨어져 있는지 가격 옆에 적는다', () => {
        renderPanel({ book: false });
        fireEvent.click(screen.getByRole('radio', { name: '지정가' }));
        // 뒤의 것은 배지의 %를 무엇에서 재는지다.
        const said = () => screen.getAllByText(/^현재가/).map((e) => e.textContent);
        set('가격', '190');
        expect(said()).toEqual(['현재가에서 -5.0%', '현재가']);
        set('가격', '200');
        expect(said()).toEqual(['현재가', '현재가']);
        set('가격', '');
        expect(said()).toEqual(['현재가']);
    });

    it('호가를 읽지 않는다. 칸과 버튼은 그대로다', async () => {
        renderPanel({ book: false, levels: [{ price: 190, kind: 'support' }] });
        expect(mocked.getOrderbook).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: '최대 5주' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: '팔 가격 참고' })).toHaveTextContent(
            '손절 (지지) $190.00 -5.0%',
        );
        flip('지지 $190.00');
        expect(summary()).toBe('토스에서 NVDA 1주 $190.00 지정가 매수');
        special('open');
        expect(screen.getByRole('radiogroup', { name: '유효 기간' })).toBeInTheDocument();
        percent(-10);
        expect(screen.getByText('지금 기준 $189.00')).toBeInTheDocument();
        await press();
        expect(mocked.createCondition).toHaveBeenCalledWith(
            expect.objectContaining({ triggerBasis: 'open', triggerPct: -10 }),
        );
    });
});

describe('OrderPanel: 몇 %인 가격', () => {
    beforeEach(() => vi.stubGlobal('localStorage', memoryStorage()));
    afterEach(() => void vi.unstubAllGlobals());
    const percents = (name = '가격 고르기') =>
        within(screen.getByRole('group', { name }))
            .getAllByRole('button')
            .map((b) => b.textContent);
    const pick = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

    it('매도는 내 평단에서도 잰다. 지정가면 당일 주문이다', async () => {
        renderPanel({ holding });
        choose('매도');
        choose('지정가');
        choose('평단');
        // 익절 창의 것과 손절 창의 것이다.
        expect(percents()).toEqual(['+5%', '+10%', '+20%', '-3%', '-5%', '-10%']);
        // 평단 $180에서 +20%.
        pick('평단 +20%');
        expect(screen.getByLabelText('가격')).toHaveValue('216.00');
        expect(screen.getByRole('button', { name: '평단 +20%' })).toHaveAttribute(
            'aria-pressed',
            'true',
        );
        expect(screen.getByTestId('order-notes')).toHaveTextContent('당일 유효');
        await press();
        expect(mocked.placeOrder).toHaveBeenCalledWith(
            expect.objectContaining({ side: 'sell', quantity: 1, limitPrice: 216 }),
        );
        expect(mocked.createCondition).not.toHaveBeenCalled();
    });

    it('현재가 아래로 내려가는 %면 손절이다. 방식을 고르지 않아도 30일로 걸린다', async () => {
        renderPanel({ holding });
        choose('매도');
        choose('평단');
        pick('평단 -5%');
        expect(how()).toBe('손절 $171.00까지 내리면 시장가로 팝니다');
        await press();
        expect(mocked.createCondition).toHaveBeenCalledWith(
            expect.objectContaining({ condition: 'price_lte', triggerPrice: 171, validDays: 30 }),
        );
        expect(mocked.placeOrder).not.toHaveBeenCalled();
    });

    it('worst: 평단에서 +%여도 현재가 아래면 손절이다. 지정가로 내면 바로 팔린다', () => {
        // 평단 $180, 현재가 $200. 평단 +5%는 $189다.
        renderPanel({ holding });
        choose('매도');
        choose('평단');
        pick('평단 +5%');
        expect(how()).toBe('손절 $189.00까지 내리면 시장가로 팝니다');
    });

    it('시장가에서 고르면 그 가격의 지정가가 된다', () => {
        renderPanel({ holding });
        choose('매도');
        pick('현재가 +5%');
        expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
        expect(screen.getByLabelText('가격')).toHaveValue('210.00');
    });

    it('고른 기준은 매도와 매수가 따로 기억한다. 매도의 것은 익절과 같이 쓴다', () => {
        const { unmount } = renderPanel({ holding });
        choose('매도');
        choose('평단');
        choose('매수');
        expect(screen.getByRole('radio', { name: '현재가' })).toBeChecked();
        expect(percents()).toEqual(['-3%', '-5%', '-10%', '+3%', '+5%']);
        unmount();
        expect(readExitBasis('target')).toBe('avg');
        renderPanel({ holding });
        choose('매도');
        expect(screen.getByRole('radio', { name: '평단' })).toBeChecked();
    });

    it('worst: 평단이 없거나 봇의 것과 섞여 모르면 현재가에서만 잰다. 앞에서 평단을 골랐어도 그렇다', () => {
        rememberExitBasis('target', 'avg');
        rememberExitBasis('buy', 'avg');
        const { unmount } = renderPanel();
        // 빼지 않고 흐리게 둔다. 없으면 이 창에는 없는 기능인 줄 안다.
        expect(screen.getByRole('radio', { name: '평단' })).toBeDisabled();
        expect(screen.getByRole('radio', { name: '현재가' })).toBeChecked();
        pick('현재가 -10%');
        expect(screen.getByLabelText('가격')).toHaveValue('180.00');
        unmount();
        renderPanel({ holding: { ...holding, manualAvgPrice: null } });
        choose('매도');
        expect(screen.getByRole('radio', { name: '평단' })).toBeDisabled();
    });

    it('worst: 시세를 못 읽으면 현재가의 몇 %도 없다. 평단은 안다', () => {
        renderPanel({ holding, quote: undefined });
        choose('매도');
        expect(screen.queryByRole('button', { name: /^현재가 [+-]/ })).not.toBeInTheDocument();
        choose('평단');
        expect(percents()[0]).toBe('+5%');
    });
});

describe('OrderPanel: 결과를 목록에 바로 넣는다', () => {
    const withLists = () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        client.setQueryData(['manual-orders', 30], []);
        client.setQueryData(['conditions'], []);
        return client;
    };

    it('worst: 낸 주문은 목록을 다시 읽기 전에 들어 있다. 없으면 나가지 않은 줄 알고 또 낸다', async () => {
        const client = withLists();
        const live = order({ id: 7, status: 'pending', resolvedAt: null, filledQuantity: 0 });
        mocked.placeOrder.mockResolvedValue({ order: live });
        renderPanel({}, client);
        await press();
        await waitFor(() => expect(client.getQueryData(['manual-orders', 30])).toEqual([live]));
    });

    it('worst: 나눠 건 예약은 걸리는 대로 하나씩 넣는다. 뒤의 것이 실패해도 앞의 것은 있다', async () => {
        const client = withLists();
        const first = reserved({ id: 1, resolvedAt: null }).order;
        mocked.createCondition
            .mockResolvedValueOnce({ order: first })
            .mockRejectedValueOnce(new ApiError(409, '{"error":"예약은 50개까지"}'));
        renderPanel({}, client);
        special('split');
        choose('2번');
        set('첫 가격', '180');
        set('마지막 가격', '170');
        set('수량', '2');
        await press();
        await waitFor(() => expect(client.getQueryData(['conditions'])).toEqual([first]));
    });
});

describe('OrderPanel: 지정가', () => {
    const limit = () => fireEvent.click(screen.getByRole('radio', { name: '지정가' }));

    it('현재가로 한 번 채우고 그 뒤로는 시세를 따라가지 않는다. +, −는 지금 현재가에서 1%씩 움직인다', () => {
        const { rerender } = renderPanel();
        limit();
        expect(screen.getByLabelText('가격')).toHaveValue('200.00');
        rerender({ quote: { ...quote, price: 205 } });
        expect(screen.getByLabelText('가격')).toHaveValue('200.00');
        // $200은 지금 $205에서 -2.4%다. 정수 %에 맞춘다.
        flip('가격 늘리기');
        expect(screen.getByLabelText('가격')).toHaveValue('200.90');
        flip('가격 줄이기');
        flip('가격 줄이기');
        expect(screen.getByLabelText('가격')).toHaveValue('196.80');
    });

    it('적은 가격이 하는 일은 가격칸의 이름이다. 아래 줄에 또 적지 않는다', () => {
        renderPanel({ holding, firstSide: 'sell' });
        limit();
        const line = () => screen.getByTestId('order-how').textContent;
        expect(screen.queryByTestId('price-role')).not.toBeInTheDocument();
        expect(line()).toBe('지금 지정가로 팝니다');
        for (const [price, role, text] of [
            ['190', '손절', '$190.00까지 내리면 시장가로 팝니다'],
            ['220', '익절', '토스에 지정가로 걸립니다'],
        ] as const) {
            set('가격', price);
            expect(screen.getByTestId('price-role')).toHaveTextContent(role);
            expect(line()).toBe(text);
        }
        // 버튼 위에는 금액만 있다. 손익은 가격 옆에 있다.
        expect(screen.getAllByText('+$40.00 (+22.2%)')).toHaveLength(1);
    });

    it('살 때는 들고 있는 종목이어도 손익을 적지 않는다', () => {
        renderPanel({ holding });
        limit();
        set('가격', '190');
        expect(screen.queryByText(/^[+-]\$/)).not.toBeInTheDocument();
        expect(screen.queryByText(/^[+-][\d.]+%$/, { selector: 'span.block' })).toBeNull();
    });

    it('+로 고르는 수량: 파는 것은 가진 만큼까지, 사는 것은 현금보다 많아도 된다', () => {
        renderPanel({ holding });
        limit();
        // 현금 $1,000로는 5주까지다. 걸어 두는 매수의 현금은 나갈 때의 것이다.
        set('수량', '5');
        flip('수량 늘리기');
        expect(screen.getByLabelText('수량')).toHaveValue('6');
        choose('매도');
        const max = Number(
            /최대 (\d+)주/.exec(screen.getByRole('button', { name: /^최대/ }).textContent!)![1],
        );
        set('수량', String(max));
        flip('수량 늘리기');
        expect(screen.getByLabelText('수량')).toHaveValue(String(max));
    });

    it('+, −는 고른 기준에서 1%씩이다. 손절, 익절 창과 같다', () => {
        vi.stubGlobal('localStorage', memoryStorage());
        renderPanel({ holding, firstSide: 'sell' });
        limit();
        choose('평단');
        // $200은 평단 $180에서 +11.1%다.
        flip('가격 늘리기');
        expect(screen.getByLabelText('가격')).toHaveValue('201.60');
        flip('가격 늘리기');
        expect(screen.getByLabelText('가격')).toHaveValue('203.40');
        choose('현재가');
        flip('가격 늘리기');
        expect(screen.getByLabelText('가격')).toHaveValue('204.00');
        vi.unstubAllGlobals();
    });

    it('시장가로 갔다 오면 저절로 채운 가격은 지금 가격이 된다. 직접 적은 가격은 그대로다', () => {
        const { rerender } = renderPanel();
        limit();
        rerender({ quote: { ...quote, price: 205 } });
        choose('시장가');
        limit();
        expect(screen.getByLabelText('가격')).toHaveValue('205.00');
        set('가격', '190');
        choose('시장가');
        limit();
        expect(screen.getByLabelText('가격')).toHaveValue('190');
    });

    it('호가를 누르면 시장가여도 그 가격의 지정가가 된다', async () => {
        renderPanel();
        await humanUser().click(await screen.findByRole('button', { name: '매수 호가 $199.90' }));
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
        expect(screen.getByRole('button', { name: '최대 10주' })).toHaveAttribute(
            'aria-pressed',
            'true',
        );
        expect(screen.getByText('현금 $1,000.00')).toBeInTheDocument();
        // 주문 금액은 버튼 바로 위에 한 번만 적는다.
        expect(screen.getAllByText('$1,000.00')).toHaveLength(1);
        expect(screen.getByText('당일 유효')).toBeInTheDocument();
        expect(submitButton()).toBeEnabled();
    });

    it('현재가와 많이 다른 가격은 눈에 띄게 적는다. 막지는 않는다', () => {
        renderPanel();
        limit();
        set('가격', '20');
        expect(screen.getByText('현재가에서 -90.0%')).toHaveClass('text-yellow-500');
        expect(submitButton()).toBeEnabled();
        set('가격', '260');
        expect(screen.getByText('현재가에서 +30.0%')).toHaveClass('text-yellow-500');
        // 배지로 고르는 만큼은 잘못 친 가격이 아니다.
        set('가격', '240');
        expect(screen.getByText('현재가에서 +20.0%')).not.toHaveClass('text-yellow-500');
        set('가격', '');
        expect(summary()).toBe('가격을 입력하세요');
    });

    it('걸리면 결과 옆에서 대기 목록으로 갈 수 있다', async () => {
        mocked.placeOrder.mockResolvedValue({
            order: order({
                status: 'pending',
                filledQuantity: 0,
                resolvedAt: null,
                limitPrice: '190',
            }),
        });
        const onShowOpen = vi.fn();
        renderPanel({ onShowOpen });
        limit();
        set('가격', '190');
        await press();
        expect(await screen.findByRole('status')).toHaveTextContent('주문을 냈습니다.');
        expect(onResult).toHaveBeenCalledWith(
            expect.objectContaining({ ok: true, open: true }),
            expect.objectContaining({ done: true, list: 'open' }),
        );
        fireEvent.click(screen.getByRole('button', { name: '대기 목록' }));
        expect(onShowOpen).toHaveBeenCalled();
    });

    it('정규장 밖에서는 지금 거래되는 가격으로 채우고, 많이 다른 가격도 그것과 견준다', () => {
        renderPanel({
            quote: {
                ...quote,
                marketOpen: false,
                session: 'pre',
                extended: { price: 160, change: -40, changePct: -20, volume: null, source: 'fmp' },
            },
        });
        expect(screen.getByLabelText('가격')).toHaveValue('160.00');
        expect(screen.getByRole('button', { name: '현재가 $160.00' })).toBeInTheDocument();
        set('가격', '220');
        expect(screen.getByText('현재가에서 +37.5%')).toHaveClass('text-yellow-500');
    });

    describe('정규장이 아닐 때', () => {
        const closed: Quote = {
            ...quote,
            marketOpen: false,
            session: 'closed',
            tradesAt: new Date(2026, 11, 28, 10, 0).toISOString(),
            opensAt: new Date(2026, 11, 28, 23, 30).toISOString(),
            closesAt: new Date(2026, 11, 29, 6, 0).toISOString(),
        };
        // 개장이 하루 안이면 시각만 적힌다. 날짜까지 적히는 주말에 본다.
        beforeEach(() => vi.setSystemTime(new Date(2026, 11, 26, 12, 0)));

        it('지정가로 시작한다. 시장가를 고르면 다음 개장에 나가는 예약이고, 언제인지 시각으로 적는다', async () => {
            renderPanel({ quote: closed });
            expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
            choose('시장가');
            expect(how()).toBe('12. 28. 23:31에 시장가로 삽니다');
            expect(summary()).toBe('토스에서 정규장이 열리면 NVDA 1주 시장가 매수');
            expect(submitButton()).toHaveTextContent(/^매수 예약$/);
            await press();
            expect(mocked.placeOrder).not.toHaveBeenCalled();
            expect(mocked.createCondition).toHaveBeenCalledWith({
                broker: 'toss',
                symbol: 'NVDA',
                side: 'buy',
                quantity: 1,
                condition: 'at_open',
                expects: closed.opensAt,
                requestId: expect.any(String),
            });
        });

        it('worst: 두 번째로 누르는 사이 장이 열렸으면 서버가 견줄 수 있게, 화면이 적은 개장 시각을 보낸다. 거절되면 시세를 다시 읽는다', async () => {
            const client = new QueryClient();
            const reread = vi.spyOn(client, 'invalidateQueries');
            const error = '그사이 장이 열렸습니다. 다시 주문하세요.';
            mocked.createCondition.mockRejectedValue(new ApiError(409, JSON.stringify({ error })));
            renderPanel({ quote: closed }, client);
            choose('시장가');
            await press();
            expect(await screen.findByRole('alert')).toHaveTextContent(error);
            expect(reread).toHaveBeenCalledWith({ queryKey: ['quote'] });
        });

        it('worst: 닫힌 장의 지정가는 증권사가 받지 않는다. 다음에 열리는 데이장에 거는 예약이 된다', async () => {
            renderPanel({ quote: closed });
            set('가격', '190');
            expect(how()).toBe('저가 매수 12. 28. 10:01에 토스에 지정가로 걸립니다');
            expect(screen.getByRole('radio', { name: '하루만' })).toBeChecked();
            expect(summary()).toBe('토스에서 NVDA 1주 $190.00 지정가 매수');
            await press();
            expect(mocked.placeOrder).not.toHaveBeenCalled();
            expect(mocked.createCondition).toHaveBeenCalledWith(
                expect.objectContaining({
                    condition: 'price_lte',
                    triggerPrice: 190,
                    validDays: 1,
                }),
            );
        });

        it('시세를 못 읽어도 닫힌 장의 지정가는 걸 수 있다. 적은 그대로 나간다고 말한다', async () => {
            renderPanel({ quote: { ...closed, price: null, change: null, changePct: null } });
            set('가격', '38.3');
            expect(how()).toBe('12. 28. 10:01에 시세를 모른 채 지정가로 삽니다');
            await press();
            expect(mocked.createCondition).toHaveBeenCalledWith(
                expect.objectContaining({ condition: 'price_lte', triggerPrice: 38.3 }),
            );
        });

        it('프리장이면 지정가는 지금 낸다. 증권사가 받는 시간이다', async () => {
            renderPanel({ quote: { ...closed, session: 'pre', tradesAt: null } });
            set('가격', '190');
            expect(how()).toBe('저가 매수 토스에 지정가로 걸립니다');
            await press();
            expect(mocked.placeOrder).toHaveBeenCalledWith(
                expect.objectContaining({ limitPrice: 190 }),
            );
            // 30일이어도 정규장을 기다리지 않는다.
            choose('30일');
            expect(how()).toBe('저가 매수 토스에 지정가로 걸립니다');
        });
    });

    describe('현재가를 지나친 가격', () => {
        it('1%까지는 지금 내는 지정가, 그보다 멀면 거기까지 갔을 때 내는 것이다', async () => {
            renderPanel({ holding });
            limit();
            set('가격', '201');
            expect(how()).toBe('지금 지정가로 삽니다');
            set('가격', '205');
            expect(how()).toBe('돌파 매수 $205.00까지 오르면 시장가로 삽니다');
            expect(summary()).toBe('토스에서 NVDA 1주 $205.00 돌파 매수');
            // 같은 가격도 매도면 위에 걸어 두는 것이다.
            choose('매도');
            expect(how()).toBe('익절 토스에 지정가로 걸립니다');
            set('가격', '195');
            expect(how()).toBe('손절 $195.00까지 내리면 시장가로 팝니다');
            expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
            await press();
            expect(mocked.placeOrder).not.toHaveBeenCalled();
            expect(mocked.createCondition).toHaveBeenCalledWith(
                expect.objectContaining({ side: 'sell', condition: 'price_lte', validDays: 30 }),
            );
        });

        it('앱이 다르게 읽었으면 한 번에 바꾼다. +, −로 옮겨도 고른 대로고, 새로 적으면 다시 읽는다', async () => {
            renderPanel({ holding, firstSide: 'sell' });
            limit();
            set('가격', '195');
            flip('지금 지정가로 팔기');
            expect(how()).toBe('지금 지정가로 팝니다');
            expect(submitButton()).toHaveTextContent(/^매도$/);
            flip('가격 줄이기');
            expect(how()).toBe('지금 지정가로 팝니다');
            await press();
            expect(mocked.placeOrder).toHaveBeenCalledWith(
                expect.objectContaining({ side: 'sell', limitPrice: 194 }),
            );
            set('가격', '194');
            expect(how()).toContain('손절');
            // 1% 안쪽이어도 손절로 걸 수 있다.
            set('가격', '199');
            flip('$199.00까지 내리면 팔기');
            expect(how()).toBe('손절 $199.00까지 내리면 시장가로 팝니다');
        });

        it.each([200, 200.4, 200.6, 38.2301, 0.5123])(
            '현재가 $%d에서 −를 누르면 손절, +를 누르면 익절이다. 센트에 따라 달라지지 않는다',
            (price) => {
                renderPanel({ holding, firstSide: 'sell', quote: { ...quote, price } });
                limit();
                expect(how()).toBe('지금 지정가로 팝니다');
                flip('가격 줄이기');
                expect(how()).toMatch(/^손절 .+까지 내리면 시장가로 팝니다$/);
                expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
                choose('시장가');
                limit();
                set('가격', priceText(price));
                flip('가격 늘리기');
                expect(how()).toBe('익절 토스에 지정가로 걸립니다');
                choose('매수');
                set('가격', priceText(price));
                flip('가격 늘리기');
                expect(how()).toMatch(/^돌파 매수 .+까지 오르면 시장가로 삽니다$/);
                set('가격', priceText(price));
                flip('가격 줄이기');
                expect(how()).toBe('저가 매수 토스에 지정가로 걸립니다');
            },
        );

        it('worst: −를 누르는 사이 시세가 오르거나 끊겨도 손절이다. 지정가로 남으면 손절인 줄 알고 누른 것이 바로 팔린다', async () => {
            const { rerender } = renderPanel({ holding, firstSide: 'sell' });
            limit();
            rerender({ quote: { ...quote, price: 203 } });
            flip('가격 줄이기');
            rerender({ quote: { ...quote, price: 203.01 } });
            for (let i = 0; i < 4; i++) flip('가격 줄이기');
            expect(how()).toContain('손절 $');
            // 시세를 못 읽는 동안 내린 것도 시세가 오면 손절이다.
            set('가격', '203');
            rerender({ quote: undefined });
            for (let i = 0; i < 3; i++) flip('가격 줄이기');
            expect(how()).toBe('지금 시세를 모른 채 지정가로 팝니다');
            rerender({ quote: { ...quote, price: 203 } });
            expect(how()).toContain('손절 $');
            await press();
            expect(mocked.placeOrder).not.toHaveBeenCalled();
            expect(mocked.createCondition).toHaveBeenCalledWith(
                expect.objectContaining({ condition: 'price_lte' }),
            );
        });

        it('worst: 창을 연 뒤 시세가 올랐으면 +를 눌러도 아직 현재가 아래다. 올리던 매도가 손절이 되면 안 된다', () => {
            const { rerender } = renderPanel({ holding, firstSide: 'sell' });
            limit();
            rerender({ quote: { ...quote, price: 206 } });
            flip('가격 늘리기');
            // $200은 $206에서 -2.9%다.
            expect(screen.getByLabelText('가격')).toHaveValue('201.88');
            expect(how()).toBe('지금 지정가로 팝니다');
            for (let i = 0; i < 3; i++) flip('가격 늘리기');
            expect(how()).toBe('익절 토스에 지정가로 걸립니다');
        });

        it('worst: 현재가 바로 아래의 AI 손절과 지지도 손절이다. 지정가로 내면 손절인 줄 알고 바로 판다', async () => {
            const levels: NonNullable<Props['levels']> = [
                { price: 199.3, kind: 'stop' },
                { price: 199.6, kind: 'support' },
            ];
            renderPanel({ holding, firstSide: 'sell', levels });
            flip('지지 $199.60');
            expect(how()).toBe('손절 $199.60까지 내리면 시장가로 팝니다');
            flip('AI 손절 $199.30');
            expect(how()).toBe('손절 $199.30까지 내리면 시장가로 팝니다');
            await press();
            expect(mocked.placeOrder).not.toHaveBeenCalled();
            expect(mocked.createCondition).toHaveBeenCalledWith(
                expect.objectContaining({ condition: 'price_lte', triggerPrice: 199.3 }),
            );
        });

        it('worst: 바꾸기로 고른 지정가는 주문 탭으로 옮겨 이어 적어도 지정가다. 손절로 바뀌면 안 팔린다', () => {
            let kept: Partial<OrderForm> = {};
            const onForm = (form: OrderForm | null) => void (kept = form ?? {});
            const { unmount } = renderPanel({ holding, firstSide: 'sell', book: false, onForm });
            limit();
            set('가격', '195');
            flip('지금 지정가로 팔기');
            unmount();
            renderPanel({ holding, firstSide: 'sell', saved: () => kept });
            expect(how()).toBe('지금 지정가로 팝니다');
            flip('가격 줄이기');
            expect(how()).toBe('지금 지정가로 팝니다');
        });

        it('worst: 막힌 손절을 익절로 바꾼 뒤 −로 내려오면 다시 손절이다. 익절로 바꾼 것은 지금 팔겠다는 말이 아니다', async () => {
            renderPanel({ holding, firstSide: 'sell' });
            limit();
            flip('가격 줄이기');
            for (let i = 0; i < 2; i++) flip('가격 늘리기');
            expect(summary()).toBe('손절은 현재가보다 낮아야 합니다');
            flip('지정가로 팔기');
            expect(how()).toBe('익절 토스에 지정가로 걸립니다');
            for (let i = 0; i < 4; i++) flip('가격 줄이기');
            expect(screen.getByLabelText('가격')).toHaveValue('194.00');
            expect(how()).toBe('손절 $194.00까지 내리면 시장가로 팝니다');
            await press();
            expect(mocked.placeOrder).not.toHaveBeenCalled();
        });

        it('worst: 익절로 바꾼 가격이 한 번에 현재가를 지나 내려와도 손절이다(평단 기준은 현재가를 건너뛴다)', () => {
            vi.stubGlobal('localStorage', memoryStorage());
            renderPanel({ holding, firstSide: 'sell' });
            limit();
            choose('평단');
            // 평단 $180에서 +11%, +12%. 현재가는 $200이다.
            flip('가격 줄이기');
            flip('가격 늘리기');
            expect(screen.getByLabelText('가격')).toHaveValue('201.60');
            flip('지정가로 팔기');
            expect(how()).toBe('익절 토스에 지정가로 걸립니다');
            flip('가격 줄이기');
            expect(how()).toBe('손절 $199.80까지 내리면 시장가로 팝니다');
            vi.unstubAllGlobals();
        });

        it('worst: 지금 팔겠다고 고른 것도 현재가 위로 올렸다 내려오면 손절이다', () => {
            renderPanel({ holding, firstSide: 'sell' });
            limit();
            set('가격', '196');
            flip('지금 지정가로 팔기');
            flip('가격 늘리기');
            expect(how()).toBe('지금 지정가로 팝니다');
            for (let i = 0; i < 2; i++) flip('가격 늘리기');
            expect(how()).toBe('익절 토스에 지정가로 걸립니다');
            for (let i = 0; i < 2; i++) flip('가격 줄이기');
            expect(how()).toContain('손절 $');
        });

        it('worst: 호가로 일부를 판 뒤 나머지에 손절을 걸려고 내린 가격은 손절이다. 앞의 주문에서 고른 것이 남으면 또 바로 판다', async () => {
            renderPanel({ holding, firstSide: 'sell' });
            await humanUser().click(
                await screen.findByRole('button', { name: '매수 호가 $199.90' }),
            );
            await press();
            await waitFor(() => expect(screen.getByLabelText('수량')).toHaveValue('1'));
            expect(mocked.placeOrder).toHaveBeenCalledTimes(1);
            await screen.findByRole('status');
            for (let i = 0; i < 3; i++) flip('가격 줄이기');
            expect(how()).toContain('손절 $');
            await press();
            expect(mocked.placeOrder).toHaveBeenCalledTimes(1);
            expect(mocked.createCondition).toHaveBeenCalledWith(
                expect.objectContaining({ condition: 'price_lte' }),
            );
        });

        it('worst: 매수에서 고른 지지를 둔 채 매도로 바꾸면 손절이다. 매도에서 같은 배지를 누른 것과 같다', () => {
            renderPanel({ holding, levels: [{ price: 199.3, kind: 'support' }] });
            flip('지지 $199.30');
            expect(how()).toBe('저가 매수 토스에 지정가로 걸립니다');
            choose('매도');
            expect(how()).toBe('손절 $199.30까지 내리면 시장가로 팝니다');
            // 직접 적은 가격은 1% 안쪽이면 지금 내려는 것이다.
            choose('매수');
            set('가격', '199.3');
            choose('매도');
            expect(how()).toBe('지금 지정가로 팝니다');
        });

        it('worst: 가격칸이 안 보이는 동안(시장가) 방향을 바꿨으면 다시 보일 때 읽는다. 안 보이는 채로 읽어 두면 고른 손절이 지금 파는 주문이 된다', () => {
            const { rerender } = renderPanel({ holding, firstSide: 'sell' });
            flip('현재가 -3%');
            expect(how()).toContain('손절 $194.00');
            choose('시장가');
            rerender({ quote: { ...quote, price: 193 } });
            choose('매수');
            choose('매도');
            rerender({ quote: { ...quote, price: 198 } });
            choose('지정가');
            expect(how()).toBe('손절 $194.00까지 내리면 시장가로 팝니다');
        });

        it('worst: 읽지 않은 채로 되살린 가격은 처음 고른 가격이 아니라 지금 적힌 가격으로 읽는다', () => {
            const saved = () =>
                ({
                    side: 'sell',
                    kind: 'limit',
                    atText: '194.00',
                    reads: null,
                    source: 'picked',
                }) as const;
            renderPanel({ holding, start: { price: 210, reads: 'limit' }, saved });
            expect(how()).toBe('손절 $194.00까지 내리면 시장가로 팝니다');
        });

        it('worst: 나눠 걸던 첫 가격은 정한 그때의 뜻 그대로 돌아온다. 그사이 시세가 지나친 손절이 익절이나 지금 파는 지정가가 되면 안 된다', () => {
            const { rerender } = renderPanel({ holding, firstSide: 'sell' });
            special('split');
            set('첫 가격', '194');
            rerender({ quote: { ...quote, price: 192 } });
            goBack();
            expect(screen.getByLabelText('가격')).toHaveValue('194');
            expect(how()).toBe('손절 $194.00까지 내리면 시장가로 팝니다');
            expect(summary()).toBe('손절은 현재가보다 낮아야 합니다');
            // 현재가에 바짝 붙은 가격도 고른 것이다: 직접 적은 1% 안쪽처럼 "지금 팔기"로 읽지 않는다.
            special('split');
            set('첫 가격', '191.5');
            goBack();
            expect(how()).toBe('손절 $191.50까지 내리면 시장가로 팝니다');
        });

        it.each([200.4, 200.6])(
            'worst: 시세가 없는 동안 고른 가격도 시세가 오면 고른 것으로 읽는다: 현재가 $%d',
            (price) => {
                const now = { ...quote, price };
                const { rerender } = renderPanel({ holding, firstSide: 'sell', quote: now });
                limit();
                rerender({ quote: undefined });
                flip('가격 줄이기');
                expect(how()).toBe('지금 시세를 모른 채 지정가로 팝니다');
                rerender({ quote: now });
                expect(how()).toContain('손절 $');
            },
        );

        it('호가로 고른 지정가는 1% 안쪽이어도, +, −로 옮겨도 지정가다. 배지를 누르면 다시 읽는다', async () => {
            renderPanel({ holding, firstSide: 'sell' });
            await humanUser().click(
                await screen.findByRole('button', { name: '매수 호가 $199.90' }),
            );
            for (let i = 0; i < 3; i++) flip('가격 줄이기');
            expect(how()).toBe('지금 지정가로 팝니다');
            flip('현재가 -3%');
            expect(how()).toContain('손절 $');
        });

        it('worst: 손절선을 올리다 현재가를 넘어도 "지금 팔기"가 되지 않는다. 막고, 옆에서 바꾸게 한다', () => {
            renderPanel({ holding, firstSide: 'sell' });
            limit();
            set('가격', '196');
            for (const [at, isBlocked] of [
                ['198.00', false],
                ['200.00', true],
                ['202.00', true],
            ] as const) {
                flip('가격 늘리기');
                expect(screen.getByLabelText('가격')).toHaveValue(at);
                expect(how()).toContain(`손절 $${at}까지 내리면`);
                expect(submitButton().hasAttribute('disabled')).toBe(isBlocked);
            }
            expect(summary()).toBe('손절은 현재가보다 낮아야 합니다');
            flip('지정가로 팔기');
            expect(how()).toBe('익절 토스에 지정가로 걸립니다');
        });

        it.each([
            ['sell', '190', 188, '가격 줄이기', 'price_lte', '손절'],
            ['buy', '210', 212, '가격 늘리기', 'price_gte', '돌파 매수'],
        ] as const)(
            'worst: 시세가 지나쳐 막힌 %s $%s을 다시 옮겨도 그대로다. 손절선을 내리던 손이 주식을 팔면 안 된다',
            async (firstSide, at, price, step, condition, name) => {
                const { rerender } = renderPanel({ holding, firstSide });
                limit();
                set('가격', at);
                rerender({ quote: { ...quote, price } });
                expect(submitButton()).toBeDisabled();
                for (let i = 0; i < 30; i++) {
                    flip(step);
                    expect(how()).toContain(`${name} $`);
                    expect(submitButton()).toHaveTextContent(`${name} 걸기`);
                }
                await press();
                expect(mocked.placeOrder).not.toHaveBeenCalled();
                expect(mocked.createCondition).toHaveBeenCalledWith(
                    expect.objectContaining({ side: firstSide, condition }),
                );
            },
        );

        it('worst: 싼 종목은 바로 옆 호가도 1%가 넘게 떨어져 있다. 호가를 누르면 늘 지금 내는 지정가다', async () => {
            mocked.getOrderbook.mockResolvedValue({
                symbol: 'NVDA',
                source: 'toss',
                asks: [{ price: 0.51, quantity: 10 }],
                bids: [{ price: 0.48, quantity: 10 }],
            });
            renderPanel({ holding, firstSide: 'sell', quote: { ...quote, price: 0.5 } });
            await humanUser().click(
                await screen.findByRole('button', { name: /^매수 호가 \$0\.48/ }),
            );
            expect(screen.getByLabelText('가격')).toHaveValue('0.4800');
            expect(how()).toBe('지금 지정가로 팝니다');
        });

        it('worst: 확인하는 사이 시세가 손절 가격을 지나치면 막는다. 익절로 바뀌지 않는다', async () => {
            const { rerender } = renderPanel({ holding, firstSide: 'sell' });
            limit();
            set('가격', '190');
            await press(1);
            expect(submitButton()).toHaveTextContent('한 번 더');
            rerender({ quote: { ...quote, price: 188 } });
            expect(summary()).toBe('손절은 현재가보다 낮아야 합니다');
            expect(submitButton()).toBeDisabled();
            expect(submitButton()).not.toHaveTextContent('한 번 더');
            flip('지정가로 팔기');
            expect(how()).toBe('익절 토스에 지정가로 걸립니다');
        });

        it('worst: 시세를 모르는 채로 적었으면 지금 내는 지정가라고 말하고, 시세를 받으면 다시 읽는다', () => {
            const { rerender } = renderPanel({ holding, firstSide: 'sell', quote: undefined });
            limit();
            set('가격', '190');
            expect(how()).toBe('지금 시세를 모른 채 지정가로 팝니다');
            rerender({ quote });
            expect(how()).toBe('손절 $190.00까지 내리면 시장가로 팝니다');
        });
    });

    it('기간은 읽은 것마다 따로 기억한다. 익절에 고른 "오늘만"이 손절에 옮으면 오늘 밤에 손절이 사라진다', () => {
        renderPanel({ holding, firstSide: 'sell' });
        limit();
        set('가격', '210');
        expect(screen.getByRole('radio', { name: '오늘만' })).toBeChecked();
        choose('30일');
        choose('오늘만');
        set('가격', '190');
        expect(screen.getByRole('radio', { name: '30일' })).toBeChecked();
        set('가격', '215');
        expect(screen.getByRole('radio', { name: '오늘만' })).toBeChecked();
    });

    describe('종가에서 재거나 나눠도 하는 일이 같으면 고른 기간도 같다', () => {
        const mine = { ...holding, quantity: 40, botQuantity: 0, manualQuantity: 40 };
        const isMonth = () => screen.getByRole<HTMLElement>('radio', { name: '30일' });

        it('worst: 종가 익절에 고른 "오늘만"이 종가 손절에 옮지 않는다', async () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('종가');
            flip('종가 +10%');
            choose('오늘만');
            flip('종가 -3%');
            expect(isMonth()).toBeChecked();
            await press();
            expect(mocked.createCondition).toHaveBeenCalledWith(
                expect.objectContaining({ triggerPct: -3, validDays: 30 }),
            );
        });

        it('worst: 30일로 고른 저가 매수를 나눠도 30일이다', async () => {
            renderPanel();
            choose('지정가');
            set('가격', '190');
            choose('30일');
            choose('나눠서');
            expect(isMonth()).toBeChecked();
            await press();
            await waitFor(() => expect(mocked.createCondition).toHaveBeenCalledTimes(3));
            expect(mocked.createCondition.mock.calls.map(([c]) => c.validDays)).toEqual([
                30, 30, 30,
            ]);
        });

        it('고르지 않았으면 나눠 파는 것은 30일, 하나는 오늘만이다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '210');
            expect(screen.getByRole('radio', { name: '오늘만' })).toBeChecked();
            choose('나눠서');
            expect(isMonth()).toBeChecked();
            choose('한 번에');
            expect(screen.getByRole('radio', { name: '오늘만' })).toBeChecked();
        });

        it('worst: 회차의 가격을 지우는 동안에도 고른 기간은 그대로다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '180');
            choose('나눠서');
            choose('오늘만');
            set('2회 가격', '');
            expect(screen.getByRole('radio', { name: '오늘만' })).toBeChecked();
        });
    });

    it('애프터장에서 정규장에만 되는 것은 오늘의 일이 아니다. 지정가는 오늘이다', () => {
        const after = { ...quote, marketOpen: false, session: 'after' } as const;
        renderPanel({ holding, firstSide: 'sell', quote: after });
        const day = () => screen.queryByRole('radio', { name: '하루만' }) != null;
        choose('지정가');
        set('가격', '220');
        expect(day()).toBe(false);
        set('가격', '180');
        expect(day()).toBe(true);
        choose('종가');
        expect(day()).toBe(true);
        flip('종가 +5%');
        expect(day()).toBe(true);
        choose('현재가');
        set('가격', '220');
        choose('나눠서');
        expect(day()).toBe(false);
    });

    it('worst: 확인하는 사이 장이 닫혀 "오늘만"이 다음 장이 됐으면 다시 확인받는다', async () => {
        const closesAt = '2026-12-24T21:00:00.000Z';
        const { rerender } = renderPanel({
            holding,
            firstSide: 'sell',
            quote: { ...quote, closesAt },
        });
        choose('종가');
        flip('종가 -3%');
        choose('오늘만');
        await press(1);
        expect(submitButton()).toHaveTextContent('한 번 더');
        const next = { marketOpen: false, session: 'after', closesAt: '2026-12-28T21:00:00.000Z' };
        rerender({ quote: { ...quote, ...next } as Quote });
        expect(submitButton()).not.toHaveTextContent('한 번 더');
    });

    it('worst: 방향을 바꾸거나 주문이 나가면 고른 기간을 잊는다. 앞에서 고른 "오늘만"이 다음 손절에 남으면 오늘 밤에 사라진다', async () => {
        renderPanel({ holding, firstSide: 'sell' });
        limit();
        const stop = (at: string) => {
            set('가격', at);
            expect(how()).toContain('손절');
            expect(screen.getByRole('radio', { name: '30일' })).toBeChecked();
        };
        stop('190');
        choose('오늘만');
        choose('매수');
        choose('매도');
        stop('191');
        choose('오늘만');
        await press();
        await screen.findByRole('status');
        stop('192');
        // 바로 내는 주문이 나간 뒤에도 그렇다.
        choose('오늘만');
        flip('지금 지정가로 팔기');
        set('수량', '2');
        await press();
        await waitFor(() => expect(screen.getByLabelText('수량')).toHaveValue('1'));
        stop('193');
    });

    it('worst: 시세가 움직여도 기간을 고르는 칸이 생기거나 사라지지 않는다. 아래의 +가 손가락 밑에서 밀려난다', () => {
        for (const book of [true, false]) {
            const { rerender, unmount } = renderPanel({ holding, firstSide: 'sell', book });
            limit();
            set('가격', '200.3');
            for (const price of [200, 200.15, 200.3, 201, 199]) {
                rerender({ quote: { ...quote, price } });
                expect(screen.getByRole('radiogroup', { name: '유효 기간' })).toBeVisible();
                // 바꾸는 줄이 생기고 사라지는 자리도 늘 비워 둔다.
                expect(screen.getByTestId('order-how').parentElement).toHaveClass(
                    book ? 'min-h-12' : 'min-h-9',
                );
            }
            // 적는 도중에 비워도 그렇다.
            set('가격', '');
            expect(screen.getByRole('radiogroup', { name: '유효 기간' })).toBeVisible();
            unmount();
        }
    });

    it('손절은 언제까지인지, 증권사 앱에 없다는 것, 정규장에서만 본다는 것을 버튼 위에 적는다', () => {
        const closesAt = new Date(2026, 11, 24, 6, 0).toISOString();
        const monthUntil = new Date(2027, 0, 23, 6, 0).toISOString();
        const now = { ...quote, closesAt, monthUntil };
        renderPanel({ holding, firstSide: 'sell', quote: now });
        const notes = () => screen.getByTestId('order-notes').textContent;
        limit();
        set('가격', '190');
        expect(notes()).toBe('1. 23. 06:00까지, 정규장에서 앱이 감시(토스 앱에는 없음)');
        choose('오늘만');
        expect(notes()).toBe('12. 24. 06:00까지, 정규장에서 앱이 감시(토스 앱에는 없음)');
        // 증권사에 걸리는 것은 끝을 증권사가 정한다.
        set('가격', '210');
        expect(notes()).toBe('당일 유효');
        choose('30일');
        expect(notes()).toBe('1. 23. 06:00까지');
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
    it('30일을 고르면 예약이다. 두 번 눌러 걸고, 끝나면 칸은 지금 가격으로 돌아간다', async () => {
        renderPanel();
        choose('지정가');
        set('가격', '195');
        choose('30일');
        expect(submitButton()).toHaveTextContent(/^매수 걸기$/);
        await press();
        expect(mocked.placeOrder).not.toHaveBeenCalled();
        expect(mocked.createCondition).toHaveBeenCalledWith({
            broker: 'toss',
            symbol: 'NVDA',
            side: 'buy',
            quantity: 1,
            condition: 'price_lte',
            triggerPrice: 195,
            validDays: 30,
            requestId: expect.stringMatching(/^[a-z0-9-]{36}$/),
        });
        expect(await screen.findByRole('status')).toHaveTextContent('예약했습니다.');
        // 건 가격이 남아 있으면 한 번 더 누른 것이 또 걸린다.
        expect(screen.getByLabelText('가격')).toHaveValue('200.00');
        expect(onResult).toHaveBeenCalledWith(
            expect.objectContaining({ ok: true, open: true }),
            expect.objectContaining({ done: true, list: 'open' }),
        );
    });

    it.each([
        [{ state: 'placed' }, '토스에 주문됐습니다.'],
        [
            { state: 'scheduled', note: '팔 수 있는 NVDA 주식이 없습니다.' },
            '아직 토스에 주문되지 않았습니다: 팔 수 있는 NVDA 주식이 없습니다.',
        ],
        [
            {
                side: 'buy',
                condition: 'price_lte',
                state: 'watching',
                note: '증권사가 지정가를 받지 않았습니다: price-out-of-range',
            },
            '증권사가 지정가를 받지 않았습니다: 가격이 허용 범위를 벗어났습니다. 이 앱이 지켜보다 시장가로 주문합니다.',
        ],
        [{ state: null, status: 'triggered' }, '토스에서 바로 체결됐습니다.'],
    ] as const)('결과는 서버가 말한 대로다: %o', async (over, text) => {
        mocked.createCondition.mockResolvedValue({
            order: { broker: 'toss', status: 'active', note: null, ...over } as never,
        });
        renderPanel();
        choose('지정가');
        set('가격', '190');
        choose('30일');
        await press();
        expect(await screen.findByRole('status')).toHaveTextContent(
            `예약했습니다. NVDA 1주 $190.00 지정가 매수. ${text}`,
        );
    });

    it('예약 매수는 현금으로 막지 않는다. 손절은 수동 몫까지만이고 걸어 둔 매도는 빼지 않는다', () => {
        renderPanel({ holding, pendingSell: 3 });
        choose('지정가');
        set('가격', '150');
        set('수량', '100');
        expect(summary()).toBe('6주까지 살 수 있습니다');
        choose('30일');
        expect(submitButton()).toBeEnabled();
        choose('매도');
        expect(how()).toContain('손절');
        expect(summary()).toBe('3주까지 팔 수 있습니다');
        set('수량', '3');
        expect(submitButton()).toBeEnabled();
    });

    describe('지금 나가는 지정가를 30일로', () => {
        const now30 = (at: string, quantity: string) => {
            choose('지정가');
            set('가격', at);
            choose('30일');
            set('수량', quantity);
        };

        it('기간만 다르다. 서버도 직접 내는 주문으로 다루게 그렇다고 알린다', async () => {
            renderPanel({ holding, firstSide: 'sell' });
            now30('200', '3');
            expect(how()).toBe('지금 지정가로 팝니다');
            await press();
            expect(mocked.createCondition).toHaveBeenCalledWith({
                broker: 'toss',
                symbol: 'NVDA',
                side: 'sell',
                quantity: 3,
                condition: 'price_gte',
                triggerPrice: 200,
                validDays: 30,
                direct: true,
                requestId: expect.any(String),
            });
        });

        it('worst: 대기 중인 매도가 묶은 주식은 팔 수 없다. 걸어 두는 익절은 막지 않는다', () => {
            renderPanel({ holding, firstSide: 'sell', pendingSell: 3 });
            now30('200', '1');
            expect(summary()).toBe('대기 중인 매도 주문이 있어 더 팔 수 없습니다');
            expect(submitButton()).toBeDisabled();
            const said = () => screen.getByText(/뺀 수량입니다/);
            expect(said()).toHaveTextContent('봇 10주, 대기 중인 매도 3주를 뺀 수량입니다.');
            set('가격', '220');
            expect(how()).toContain('익절');
            expect(submitButton()).toBeEnabled();
            // 빼지 않은 것을 뺐다고 하지 않는다.
            expect(said()).toHaveTextContent(/^봇 10주를 뺀 수량입니다\.$/);
        });

        it('뺀 것이 없으면 그 줄은 보이지 않고 자리만 남는다. 사라지면 가격을 옮기던 버튼이 움직인다', () => {
            const mineOnly = { ...holding, quantity: 3, botQuantity: 0 };
            renderPanel({ holding: mineOnly, firstSide: 'sell', pendingSell: 3 });
            now30('200', '1');
            expect(screen.getByText(/뺀 수량입니다/)).not.toHaveClass('invisible');
            set('가격', '220');
            expect(screen.getByText(/뺀 수량입니다/)).toHaveClass('invisible');
        });

        it('살 때는 매수 예약이 묶은 현금까지 쓴다. 그보다 많으면 막는다', () => {
            renderPanel({ account: { ...account, cash: 400 }, reservedCash: 400 });
            now30('200', '3');
            expect(screen.getByTestId('order-notes')).toHaveTextContent(
                '매수 예약이 묶은 현금까지 쓰고, 그 예약은 남은 현금으로 다시 겁니다.',
            );
            expect(submitButton()).toBeEnabled();
            set('수량', '5');
            expect(summary()).toBe('4주까지 살 수 있습니다');
        });

        it('프리장과 데이장에서도 지금 나가는 것이다', async () => {
            const day: Quote = { ...quote, marketOpen: false, session: 'day' };
            renderPanel({ holding, firstSide: 'sell', quote: day });
            now30('200', '3');
            await press();
            expect(mocked.createCondition.mock.calls[0]![0]).toMatchObject({ direct: true });
        });

        it('장이 모두 닫혀 있으면 다음에 열릴 때의 일이다. 지금의 대기로 막지 않고, 서버에도 알리지 않는다', async () => {
            const closed: Quote = { ...quote, marketOpen: false, session: 'closed' };
            renderPanel({ holding, firstSide: 'sell', pendingSell: 3, quote: closed });
            now30('200', '3');
            await press();
            expect(mocked.createCondition.mock.calls[0]![0]).not.toHaveProperty('direct');
        });
    });

    describe('언제: 시장가를 지금, 장이 시작할 때, 마감할 때', () => {
        const whens = () =>
            within(screen.getByRole('radiogroup', { name: '언제' }))
                .getAllByRole('radio')
                .map(
                    (r) =>
                        `${r.textContent}${r.getAttribute('aria-checked') === 'true' ? '*' : ''}`,
                );
        const closed: Partial<Quote> = { marketOpen: false, session: 'closed', open: null };

        it('정규장이면 지금이고, 장 마감과 다음 장으로 미룰 수 있다. 언제 나가는지 시각으로 적는다', async () => {
            vi.setSystemTime(new Date(2026, 11, 23, 23, 50));
            const closesAt = new Date(2026, 11, 24, 6, 0).toISOString();
            const opensAt = new Date(2026, 11, 24, 23, 30).toISOString();
            renderPanel({ quote: { ...quote, opensAt, closesAt } });
            expect(whens()).toEqual(['지금*', '장 마감', '다음 장']);
            expect(how()).toBe('지금 시장가로 삽니다');
            // 시장가에는 기간이 없다.
            expect(screen.queryByRole('radiogroup', { name: '유효 기간' })).not.toBeInTheDocument();
            choose('다음 장');
            expect(how()).toBe('12. 24. 23:31에 시장가로 삽니다');
            expect(summary()).toBe('토스에서 정규장이 열리면 NVDA 1주 시장가 매수');
            choose('장 마감');
            expect(how()).toBe('05:55에 시장가로 삽니다');
            expect(submitButton()).toHaveTextContent(/^매수 예약$/);
            // 위에서 말한 시각을 버튼 위에 또 적지 않는다.
            expect(screen.getByTestId('order-notes')).toBeEmptyDOMElement();
            await press();
            expect(mocked.createCondition).toHaveBeenCalledWith({
                broker: 'toss',
                symbol: 'NVDA',
                side: 'buy',
                quantity: 1,
                condition: 'at_close',
                expects: closesAt,
                requestId: expect.any(String),
            });
            // 걸고 나면 처음의 모양이다.
            await screen.findByRole('status');
            expect(whens()).toEqual(['지금*', '장 마감', '다음 장']);
        });

        it('닫혀 있으면 장 시작이다. 고르지 않아도 다음 정규장에 나간다', async () => {
            const opensAt = '2026-12-28T14:30:00.000Z';
            renderPanel({ quote: { ...quote, ...closed, opensAt } });
            choose('시장가');
            expect(whens()).toEqual(['장 시작*', '장 마감']);
            await press();
            expect(mocked.createCondition).toHaveBeenCalledWith(
                expect.objectContaining({ condition: 'at_open', expects: opensAt }),
            );
        });

        it('다음 장을 고른 채 장이 닫히면 장 시작이고, 장 시작을 기다리다 장이 열리면 지금이다', () => {
            const today = { ...quote, opensAt: '2026-12-28T14:30:00.000Z' };
            const tomorrow = { ...quote, opensAt: '2026-12-29T14:30:00.000Z' };
            const { rerender, unmount } = renderPanel({ quote: today });
            choose('다음 장');
            rerender({ quote: { ...today, ...closed } });
            expect(whens()).toEqual(['장 시작*', '장 마감']);
            expect(summary()).toContain('정규장이 열리면 NVDA 1주 시장가 매수');
            // worst: 기다리던 장이 열렸는데 "다음 장"으로 돌아가면 하루 더 밀린다.
            rerender({ quote: tomorrow });
            expect(whens()).toEqual(['지금*', '장 마감', '다음 장']);
            // worst: 시세를 잠깐 못 읽었다고 "지금"으로 바뀌면 안 된다.
            choose('다음 장');
            rerender({ quote: undefined });
            rerender({ quote: tomorrow });
            expect(whens()).toEqual(['지금', '장 마감', '다음 장*']);
            unmount();
            // worst: 다른 탭을 보는 동안 그 장이 열렸어도 그렇다.
            const when = { opensAt: today.opensAt };
            renderPanel({ quote: tomorrow, saved: () => ({ kind: 'market', when }) });
            expect(whens()).toEqual(['지금*', '장 마감', '다음 장']);
        });

        it('worst: 장 마감을 고르고 다른 방식을 보다 돌아와도 장 마감이다. 풀리면 지금 나간다', () => {
            renderPanel();
            choose('장 마감');
            for (const other of ['지정가', '종가', '나눠서']) {
                choose(other);
                choose('시장가');
                expect(whens()).toEqual(['지금', '장 마감*', '다음 장']);
                expect(submitButton()).toHaveTextContent(/^매수 예약$/);
            }
        });

        it('차트에서 반대쪽 가격을 골라 새 주문이 되면 앞에서 고른 때는 잊는다', () => {
            const { rerender } = renderPanel({ holding });
            choose('장 마감');
            rerender({ firstSide: 'sell', start: { price: 210, reads: 'limit' } });
            expect(summary()).toContain('$210.00 지정가 매도');
            choose('시장가');
            expect(whens()).toEqual(['지금*', '장 마감', '다음 장']);
        });

        it('worst: 고른 장 마감이 지나면 다음 장의 마감이고, 날짜가 보인다. 글자가 그대로면 오늘인 줄 안다', async () => {
            vi.setSystemTime(new Date(2026, 11, 24, 5, 50));
            const today = { ...quote, closesAt: new Date(2026, 11, 24, 6, 0).toISOString() };
            const { rerender } = renderPanel({ quote: today, holding, firstSide: 'sell' });
            choose('장 마감');
            expect(how()).toBe('05:55에 시장가로 팝니다');
            vi.setSystemTime(new Date(2026, 11, 24, 6, 1));
            const closesAt = new Date(2026, 11, 25, 3, 0).toISOString();
            rerender({ quote: { ...today, ...closed, session: 'after', closesAt } });
            expect(whens()).toEqual(['장 시작', '장 마감*']);
            expect(how()).toBe('12. 25. 02:55에 시장가로 팝니다');
        });

        it('worst: 시세가 오기 전에 누른 시장가도 고른 것이다. 저절로 지정가로 바뀌면 안 된다', () => {
            const { rerender } = renderPanel({ quote: undefined });
            // 아직 정하지 않았다.
            expect(screen.getByRole('radio', { name: '시장가' })).not.toBeChecked();
            choose('시장가');
            rerender({ quote: { ...quote, marketOpen: false, session: 'after' } });
            expect(screen.getByRole('radio', { name: '시장가' })).toBeChecked();
            expect(submitButton()).toHaveTextContent(/^매수 예약$/);
        });

        it('주문이 나가면 다른 방식에 남겨 둔 것도 잊는다', async () => {
            renderPanel({ holding, firstSide: 'sell' });
            choose('장 마감');
            choose('지정가');
            set('가격', '210');
            await press();
            await screen.findByRole('status');
            choose('시장가');
            expect(whens()).toEqual(['지금*', '장 마감', '다음 장']);
            // 종가에서 몇 %를 남겨 둔 채 시장가로 냈다.
            choose('종가');
            choose('시장가');
            await press();
            await waitFor(() => expect(mocked.placeOrder).toHaveBeenCalledTimes(2));
            choose('지정가');
            expect(screen.queryByLabelText('퍼센트')).not.toBeInTheDocument();
        });

        describe('답을 잃은 시장가', () => {
            const opensAt = '2026-12-28T14:30:00.000Z';
            const open = { ...quote, opensAt };
            const lose = async (name: string, quote: Quote) => {
                const sent = name === '지금' ? mocked.placeOrder : mocked.createCondition;
                sent.mockRejectedValueOnce(new TypeError('Failed to fetch'));
                const { unmount } = renderPanel({ quote });
                choose('시장가');
                choose(name);
                await press();
                await screen.findByRole('alert');
                unmount();
            };
            const again = async (name: string, quote: Quote) => {
                renderPanel({ quote });
                choose('시장가');
                choose(name);
                await press();
                await screen.findByRole('status');
            };
            const ids = () =>
                [...mocked.placeOrder.mock.calls, ...mocked.createCondition.mock.calls].map(
                    ([sent]) => sent.requestId,
                );

            it('worst: 다음 장으로 건 뒤 장이 닫혀 장 시작을 눌러도 같은 번호다. 다르면 같은 개장에 두 번 산다', async () => {
                await lose('다음 장', open);
                await again('장 시작', { ...open, ...closed });
                const [first, second] = mocked.createCondition.mock.calls.map(([sent]) => sent);
                expect(second).toEqual(first);
            });

            it('worst: 지금 낸 것의 답을 잃고 다음 장을 눌러도 같은 번호다. 앞의 것이 나갔는지는 서버가 본다', async () => {
                await lose('지금', open);
                await again('다음 장', open);
                expect(new Set(ids()).size).toBe(1);
            });

            it('장 마감은 다른 주문이다', async () => {
                await lose('지금', open);
                await again('장 마감', open);
                expect(new Set(ids()).size).toBe(2);
            });
        });

        it('worst: 마감 5분 전부터는 장 마감으로 낼 수 없다. 서버가 받지 않는다', () => {
            const closesAt = new Date(2026, 11, 24, 6, 0).toISOString();
            vi.setSystemTime(new Date(2026, 11, 24, 5, 54));
            const { rerender } = renderPanel({ quote: { ...quote, closesAt } });
            expect(screen.getByRole('radio', { name: '장 마감' })).toBeEnabled();
            choose('장 마감');
            expect(submitButton()).toBeEnabled();
            // 고른 채로 시간이 지났다.
            vi.setSystemTime(new Date(2026, 11, 24, 5, 55));
            rerender({ quote: { ...quote, closesAt } });
            expect(screen.getByRole('radio', { name: '장 마감' })).toBeDisabled();
            expect(summary()).toBe('마감이 5분도 남지 않았습니다');
            expect(submitButton()).toBeDisabled();
            choose('지금');
            expect(submitButton()).toBeEnabled();
        });

        it('시세를 모르면 언제인지 묻지 않는다. 시장가로 낼 수 없다', () => {
            renderPanel({ quote: undefined });
            expect(screen.queryByRole('radiogroup', { name: '언제' })).not.toBeInTheDocument();
            expect(submitButton()).toBeDisabled();
        });

        it('worst: 마감을 고른 뒤 가격을 못 읽으면 걸 수 없다', () => {
            const { rerender } = renderPanel();
            choose('장 마감');
            rerender({ quote: { ...quote, price: null } });
            expect(summary()).toBe('시세를 읽지 못해 예약할 수 없습니다');
            expect(submitButton()).toBeDisabled();
        });
    });

    describe('종가와 시가: 날마다 그날 값에서 몇 %', () => {
        const mine = { ...holding, quantity: 40, botQuantity: 0, manualQuantity: 40 };
        const value = () => (screen.getByLabelText('퍼센트') as HTMLInputElement).value;
        const sign = () =>
            screen.getByLabelText('퍼센트').parentElement!.textContent!.replace('%', '');
        const closed: Partial<Quote> = { marketOpen: false, session: 'closed', open: null };

        it('기준 옆에 늘 보인다. 고르면 가격 대신 %를 적고, 그 일의 첫 배지에서 시작한다', async () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('종가');
            expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
            expect(`${sign()}${value()}`).toBe('+5');
            expect(screen.getByTestId('price-role')).toHaveTextContent('익절');
            // 전일 종가 $190에서 +5%, 평단 $180에서 +$19.50이다.
            expect(screen.getByText('지금 기준 $199.50')).toBeInTheDocument();
            expect(screen.getByText('+$19.50 (+10.8%)')).toBeInTheDocument();
            choose('매수');
            expect(`${sign()}${value()}`).toBe('-3');
            expect(screen.getByTestId('price-role')).toHaveTextContent('저가 매수');
        });

        it('손절을 적던 중이면 손절에서 시작한다. 익절로 뒤집히면 떨어져도 팔리지 않는다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '180');
            choose('시가');
            expect(`${sign()}${value()}`).toBe('-3');
            expect(screen.getByTestId('price-role')).toHaveTextContent('손절');
        });

        it('worst: 앞에서 정해 둔 %를 따라가지 않는다. 손절을 적다가 눌렀는데 전에 고른 익절이 나오면 떨어져도 팔리지 않는다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('종가');
            flip('퍼센트 늘리기');
            expect(`${sign()}${value()}`).toBe('+6');
            // 기준만 바꾸는 동안에는 그대로다.
            choose('시가');
            expect(`${sign()}${value()}`).toBe('+6');
            choose('현재가');
            flip('현재가 -3%');
            choose('종가');
            expect(`${sign()}${value()}`).toBe('-3');
            expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
        });

        it('worst: 나누다가 다시 고르면 손대지 않았을 때는 정해 둔 %, 첫 가격을 고쳤으면 그쪽의 첫 배지다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('종가');
            flip('종가 -5%');
            choose('나눠서');
            choose('시가');
            expect(`${sign()}${value()}`).toBe('-5');
            expect(screen.getByRole('radio', { name: '한 번에' })).toBeChecked();
            choose('나눠서');
            set('첫 가격', '220');
            choose('종가');
            expect(`${sign()}${value()}`).toBe('+5');
        });

        it('worst: 누른 기준에 초점이 남는다. 칸을 갈아 끼우면 자판과 화면 읽기가 자리를 잃는다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            for (const name of ['종가', '현재가', '시가', '평단']) {
                const radio = screen.getByRole('radio', { name });
                radio.focus();
                fireEvent.click(radio);
                expect(radio).toHaveFocus();
                expect(radio).toBeChecked();
            }
        });

        it('시가에서 몇 %를 그대로 보낸다. 30일을 고를 수 있다', async () => {
            renderPanel();
            special('open');
            percent(-10);
            expect(screen.getByText('지금 기준 $189.00')).toBeInTheDocument();
            expect(summary()).toContain('NVDA 1주 시가보다 10% 낮은 가격에 지정가 매수');
            choose('30일');
            expect(how()).toBe('저가 매수 날마다 새 시가로 걸립니다');
            expect(submitButton()).toHaveTextContent(/^매수 걸기$/);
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

        it('+와 −는 1%씩이고 0은 건너뛴다. 지나면 하는 일이 바뀌고, 이름과 버튼이 그렇게 말한다', () => {
            renderPanel({ holding: mine, firstSide: 'sell', quote: { ...quote, price: 191 } });
            choose('종가');
            percent(1.5);
            flip('퍼센트 줄이기');
            expect(`${sign()}${value()}`).toBe('+1');
            expect(submitButton()).toHaveTextContent(/^익절 걸기$/);
            flip('퍼센트 줄이기');
            expect(`${sign()}${value()}`).toBe('-1');
            expect(screen.getByTestId('price-role')).toHaveTextContent('손절');
            expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
            expect(how()).toBe('손절 날마다 새 종가로 지켜보다 시장가로 팝니다');
            flip('퍼센트 늘리기');
            expect(`${sign()}${value()}`).toBe('+1');
        });

        it('숫자를 지웠다가 다시 쳐도 방향은 그대로다. 비어 있으면 걸 수 없다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('종가');
            percent(-10);
            set('퍼센트', '');
            expect(summary()).toBe('비율(%)을 입력하세요');
            expect(submitButton()).toBeDisabled();
            set('퍼센트', '7');
            expect(`${sign()}${value()}`).toBe('-7');
            // 비어 있을 때의 +, −는 1%부터다.
            set('퍼센트', '');
            flip('퍼센트 늘리기');
            expect(`${sign()}${value()}`).toBe('+1');
        });

        it('worst: 오늘 이미 지난 비율은 걸 수 없다. 걸자마자 나간다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('종가');
            percent(3);
            expect(summary()).toBe('이미 $195.70를 지났습니다. 바로 주문하려면 시장가를 고르세요');
            expect(submitButton()).toBeDisabled();
        });

        it('파는 것은 30일로 시작한다', () => {
            renderPanel({ holding, firstSide: 'sell' });
            special('open');
            expect(screen.getByRole('radio', { name: '30일' })).toBeChecked();
        });

        it('닫혀 있는 동안의 전일 종가는 방금 끝난 장의 종가다. 시가는 열려야 안다', () => {
            const extended = {
                price: 160,
                change: -40,
                changePct: -20,
                volume: null,
                source: 'fmp',
            };
            const opensAt = '2026-12-28T14:30:00.000Z';
            vi.setSystemTime(new Date('2026-12-26T03:00:00.000Z'));
            renderPanel({ quote: { ...quote, ...closed, extended, opensAt } });
            special('prev_close');
            percent(-3);
            // 그저께 종가($190)나 시간외 가격($160)에서 세지 않는다.
            expect(screen.getByText('지금 기준 $194.00')).toBeInTheDocument();
            // 지금 $160이라고 막지 않는다. 다음 장의 일이다.
            expect(submitButton()).toBeEnabled();
            choose('시가');
            expect(screen.getByText('시가는 개장 때 정해짐')).toBeInTheDocument();
            expect(screen.queryByText(/지금 기준/)).not.toBeInTheDocument();
        });

        it('장이 막 열려 시세에 어제 것이 섞여 있는 동안에는 기준을 지어내지 않는다', () => {
            renderPanel({ quote: { ...quote, open: null } });
            special('prev_close');
            expect(screen.getByText('종가 확인 중')).toBeInTheDocument();
            choose('시가');
            expect(screen.getByText('시가 확인 중')).toBeInTheDocument();
            expect(how()).toBe('저가 매수 몇 분 안에 토스에 지정가로 걸립니다');
        });

        it('증권사에 걸 수 없는 것은 이 앱에만 있고 정규장에서만 본다고 누르기 전에 말한다', () => {
            renderPanel({ quote: { ...quote, marketOpen: false, session: 'pre' } });
            const notes = () => screen.getByTestId('order-notes').textContent;
            special('prev_close');
            percent(-3);
            expect(how()).toBe('저가 매수 장이 열리면 토스에 지정가로 걸립니다');
            expect(notes()).toBe('당일 유효');
            percent(3);
            expect(how()).toBe('돌파 매수 정규장에서 지켜보다 시장가로 삽니다');
            expect(notes()).toBe('당일 유효, 정규장에서 앱이 감시(토스 앱에는 없음)');
        });

        it('현재가나 평단을 고르면 적어 둔 가격으로 돌아간다. 저절로 채운 것이면 지금 가격이다', () => {
            const { rerender } = renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            choose('종가');
            rerender({ quote: { ...quote, price: 205 } });
            choose('평단');
            expect(screen.getByLabelText('가격')).toHaveValue('205.00');
            expect(screen.getByRole('radio', { name: '평단' })).toBeChecked();
            set('가격', '220');
            choose('시가');
            choose('현재가');
            expect(screen.getByLabelText('가격')).toHaveValue('220');
            expect(screen.getByRole('radio', { name: '현재가' })).toBeChecked();
        });

        it('시장가에서 골라도 지정가가 된다. 시장가를 고르면 풀리고, 지정가로 돌아오면 다시 그 %다', () => {
            renderPanel();
            choose('시가');
            expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
            percent(-10);
            choose('시장가');
            expect(screen.queryByLabelText('퍼센트')).not.toBeInTheDocument();
            expect(summary()).toBe('토스에서 NVDA 1주 시장가 매수');
            choose('지정가');
            expect(screen.getByRole('radio', { name: '시가' })).toBeChecked();
            expect(`${sign()}${value()}`).toBe('-10');
            // 시장가에서 기준을 새로 고르면 처음부터다. 안 보이던 %가 주문을 정하면 안 된다.
            choose('시장가');
            choose('종가');
            expect(`${sign()}${value()}`).toBe('-3');
            // 배지를 누르면 그 가격이다.
            choose('시장가');
            flip('현재가 -5%');
            expect(screen.getByLabelText('가격')).toHaveValue('190.00');
        });

        it('worst: 손절이던 종가 기준은 방향을 바꿨다 돌아와도 손절이다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '180');
            choose('종가');
            choose('매수');
            expect(screen.getByTestId('price-role')).toHaveTextContent('저가 매수');
            choose('매도');
            expect(screen.getByTestId('price-role')).toHaveTextContent('손절');
            expect(`${sign()}${value()}`).toBe('-3');
        });

        it('worst: 나누던 첫 가격을 지운 채 골라도 하려던 일이다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '180');
            choose('나눠서');
            set('첫 가격', '');
            choose('종가');
            expect(screen.getByTestId('price-role')).toHaveTextContent('손절');
        });

        it('worst: 고른 지정가를 또 눌러도 풀리지 않는다', () => {
            renderPanel();
            choose('시가');
            percent(-10);
            choose('지정가');
            expect(value()).toBe('10');
            expect(screen.getByRole('radio', { name: '시가' })).toBeChecked();
        });
    });

    describe('나눠 걸기', () => {
        const split = (count: string, first: string, last: string, quantity: string) => {
            special('split');
            set('첫 가격', first);
            choose(`${count}번`);
            set('수량', quantity);
            set('마지막 가격', last);
        };

        const rows = () =>
            within(screen.getByRole('list', { name: '회차' }))
                .getAllByRole('listitem')
                .map((li) => [...li.querySelectorAll('input')].map((i) => i.value).join(' '));

        const mine = { ...holding, quantity: 40, botQuantity: 0, manualQuantity: 40 };

        it('누르면 바로 걸 수 있게 채워진다: 세 번, 첫 배지의 가격부터 현재가의 3%씩', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('수량', '40');
            special('split');
            expect(screen.getByRole('radio', { name: '3번' })).toBeChecked();
            expect(rows()).toEqual(['210.00 14', '216.00 13', '222.00 13']);
            expect(how()).toBe('익절 회차마다 토스에 지정가로 걸립니다');
            expect(submitButton()).toHaveTextContent(/^익절 걸기$/);
            expect(submitButton()).toBeEnabled();
            // 방향을 바꾸면 그 방향의 처음 값이다. 다시 고른 것이 아니라 채워 둔 것이다.
            choose('매수');
            expect(rows()).toEqual(['194.00 14', '188.00 13', '182.00 13']);
        });

        it('시장가에서 눌러도 된다. 지정가로 바뀐다', () => {
            renderPanel();
            special('split');
            expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
            expect(rows()).toEqual(['194.00 1', '188.00 1', '182.00 1']);
        });

        it('worst: 시장가를 보고 있었으면 앞에서 적어 둔 손절을 따라가지 않는다. 보이지 않던 가격이다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '180');
            choose('시장가');
            special('split');
            expect(rows()).toEqual(['210.00 1', '216.00 1', '222.00 1']);
            expect(submitButton()).toHaveTextContent(/^익절 걸기$/);
            set('첫 가격', '180');
            choose('시장가');
            choose('종가');
            expect(screen.getByTestId('price-role')).toHaveTextContent('익절');
        });

        it('worst: 회차마다 한 주는 있게 올려 보여준다. 한 번에 내기로 돌아가면 적었던 1주다', () => {
            renderPanel();
            special('split');
            expect(screen.getByLabelText('수량')).toHaveValue('3');
            choose('5번');
            expect(screen.getByLabelText('수량')).toHaveValue('5');
            choose('2번');
            expect(screen.getByLabelText('수량')).toHaveValue('2');
            goBack();
            expect(screen.getByLabelText('수량')).toHaveValue('1');
            // 나누는 동안 적은 수량은 내가 적은 것이다. 모자라도 고쳐 적지 않고 말한다.
            special('split');
            choose('3번');
            set('수량', '2');
            expect(screen.getByLabelText('수량')).toHaveValue('2');
            expect(summary()).toBe('3번에 나누려면 3주 이상이어야 합니다');
            // 횟수를 다시 고르면 그만큼은 되게 올려 보여준다.
            choose('4번');
            expect(screen.getByLabelText('수량')).toHaveValue('4');
            goBack();
            expect(screen.getByLabelText('수량')).toHaveValue('2');
            special('split');
            set('수량', '20');
            goBack();
            expect(screen.getByLabelText('수량')).toHaveValue('20');
        });

        describe('첫 가격을 고치지 않고 한 번에 내기로 돌아오면 나누기 전 그대로다', () => {
            it('worst: 적어 둔 손절은 시세가 바짝 다가와도 손절이다. 다시 읽으면 지금 파는 지정가가 된다', () => {
                const { rerender } = renderPanel({
                    holding: mine,
                    firstSide: 'sell',
                    quote: { ...quote, price: 201 },
                });
                choose('지정가');
                set('가격', '198.5');
                special('split');
                rerender({ quote });
                goBack();
                expect(screen.getByLabelText('가격')).toHaveValue('198.5');
                expect(how()).toBe('손절 $198.50까지 내리면 시장가로 팝니다');
            });

            it('종가에서 재던 것이면 다시 그 %다', () => {
                renderPanel({ holding: mine, firstSide: 'sell' });
                choose('지정가');
                set('가격', '195');
                flip('지금 지정가로 팔기');
                choose('종가');
                percent(-3);
                special('split');
                expect(rows()).toEqual(['184.30 1', '178.30 1', '172.30 1']);
                goBack();
                expect(screen.getByLabelText('퍼센트')).toHaveValue('3');
                expect(how()).toBe('손절 날마다 새 종가로 지켜보다 시장가로 팝니다');
                // 그 밑에 적어 둔 가격도, 지금 내겠다고 한 것도 그대로다.
                choose('현재가');
                expect(screen.getByLabelText('가격')).toHaveValue('195');
                expect(how()).toBe('지금 지정가로 팝니다');
            });

            it('worst: 장 마감에 내려던 시장가가 지금 내는 지정가가 되지 않는다', () => {
                renderPanel({ holding: mine, firstSide: 'sell' });
                choose('장 마감');
                special('split');
                goBack();
                expect(screen.getByRole('radio', { name: '시장가' })).toBeChecked();
                expect(screen.getByRole('radio', { name: '장 마감' })).toBeChecked();
                expect(summary()).toBe('토스에서 정규장 마감 직전에 NVDA 1주 시장가 매도');
            });

            it('worst: 회차의 가격만 고쳤으면 수량은 처음의 1주다. 수량을 적었으면 적은 것이다', () => {
                renderPanel();
                special('split');
                set('1회 가격', '195');
                expect(screen.getByLabelText('수량')).toHaveValue('3');
                goBack();
                expect(screen.getByLabelText('수량')).toHaveValue('1');
                special('split');
                set('3회 수량', '4');
                goBack();
                expect(screen.getByLabelText('수량')).toHaveValue('6');
            });

            it('첫 가격을 고쳤으면 그 가격 하나로 낸다. 비워 둔 채면 처음 것이다', () => {
                renderPanel();
                special('split');
                set('첫 가격', '190');
                goBack();
                expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
                expect(summary()).toContain('NVDA 1주 $190.00 지정가 매수');
                choose('시장가');
                special('split');
                set('첫 가격', '');
                goBack();
                expect(summary()).toBe('토스에서 NVDA 1주 시장가 매수');
            });

            it('나누는 동안 방향을 바꾸면 그 방향의 처음 값이다. 돌아오면 그 방향의 시장가다', () => {
                renderPanel({ holding: mine });
                choose('장 마감');
                special('split');
                choose('5번');
                set('수량', '10');
                choose('매도');
                expect(rows()).toEqual([
                    '210.00 2',
                    '216.00 2',
                    '222.00 2',
                    '228.00 2',
                    '234.00 2',
                ]);
                goBack();
                expect(summary()).toBe('토스에서 정규장 마감 직전에 NVDA 10주 시장가 매도');
            });

            it('worst: 고친 첫 가격은 방향을 바꿔도 그대로다. 적은 가격이 저절로 바뀌면 안 된다', () => {
                renderPanel({ holding: mine, firstSide: 'sell' });
                special('split');
                set('첫 가격', '230');
                set('2회 가격', '233');
                choose('매수');
                expect(rows()).toEqual(['230.00 1', '233 1', '242.00 1']);
                expect(submitButton()).toHaveTextContent(/^돌파 매수 걸기$/);
            });

            it('worst: 가진 것보다 많은 횟수로 나누던 것은 매도로 바꾸면 가진 만큼으로 줄인다', () => {
                renderPanel({ holding });
                special('split');
                choose('5번');
                choose('매도');
                expect(screen.getByRole('radio', { name: '3번' })).toBeChecked();
                expect(rows()).toEqual(['210.00 1', '216.00 1', '222.00 1']);
            });

            it('종가에서 재던 것을 나누다 방향을 바꾸면 그 방향의 첫 배지다', () => {
                renderPanel({ holding: mine, firstSide: 'sell' });
                choose('지정가');
                set('가격', '180');
                choose('종가');
                special('split');
                expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
                choose('매수');
                // 전일 종가 $190의 -3%.
                expect(rows()[0]).toBe('184.30 1');
                expect(submitButton()).toHaveTextContent(/^매수 걸기$/);
                goBack();
                expect(screen.getByLabelText('퍼센트')).toHaveValue('3');
                expect(screen.getByTestId('price-role')).toHaveTextContent('저가 매수');
            });
        });

        it('worst: 대기 중인 매도가 있어도 가진 만큼 나눌 수 있다. 나눠 거는 예약은 대기 중인 것을 빼지 않는다', () => {
            const five = { ...holding, quantity: 5, botQuantity: 0, manualQuantity: 5 };
            renderPanel({ holding: five, firstSide: 'sell', pendingSell: 5 });
            expect(summary()).toBe('대기 중인 매도 주문이 있어 더 팔 수 없습니다');
            special('split');
            expect(rows()).toEqual(['210.00 1', '216.00 1', '222.00 1']);
            expect(submitButton()).toBeEnabled();
        });

        it('적어 둔 가격이 있으면 거기서 시작한다. 손절이면 아래로 나눈다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '220');
            special('split');
            expect(rows()).toEqual(['220.00 1', '226.00 1', '232.00 1']);
            goBack();
            set('가격', '190');
            special('split');
            expect(rows()).toEqual(['190.00 1', '184.00 1', '178.00 1']);
            expect(how()).toBe('손절 회차마다 그 가격까지 내리면 시장가로 팝니다');
            expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
        });

        it.each([
            ['현재가 바로 옆', () => set('가격', '200.1')],
            ['1% 안쪽의 지금 낼 지정가', () => set('가격', '199')],
            ['지금 내겠다고 고른 가격', () => (set('가격', '190'), flip('지금 지정가로 팔기'))],
        ])('worst: %s에서는 나누지 않는다. 지정가로 팔려던 것이 손절이 된다', (_name, write) => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            write();
            special('split');
            expect(rows()).toEqual(['210.00 1', '216.00 1', '222.00 1']);
        });

        it('worst: 시세가 이미 지나친 손절에서 나눠도 손절이다. 회차가 반대쪽으로 나뉘면 익절이 된다', () => {
            const { rerender } = renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '190');
            rerender({ quote: { ...quote, price: 185 } });
            expect(summary()).toBe('손절은 현재가보다 낮아야 합니다');
            special('split');
            // 지금 $185의 -3%부터.
            expect(rows()).toEqual(['179.45 1', '173.90 1', '168.35 1']);
            expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
            // 종가에서 재던 손절도 그렇다: 전일 종가 $190의 -1%는 $188.10이다.
            choose('종가');
            percent(-1);
            special('split');
            expect(rows()).toEqual(['179.45 1', '173.90 1', '168.35 1']);
        });

        it('worst: 저절로 채운 손절의 회차에서 종가를 골라도 손절이다', () => {
            const { rerender } = renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '199');
            flip('가격 줄이기');
            rerender({ quote: { ...quote, price: 190 } });
            special('split');
            expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
            choose('종가');
            expect(screen.getByTestId('price-role')).toHaveTextContent('손절');
            // 가격으로 돌아오면 적어 둔 손절 그대로다.
            choose('현재가');
            expect(screen.getByLabelText('가격')).toHaveValue('198.00');
            expect(summary()).toBe('손절은 현재가보다 낮아야 합니다');
        });

        it('worst: 나누던 것의 방향은 첫 가격을 정한 그때의 것이다. 시세가 지나친 뒤 종가를 골라도 뒤집히지 않는다', () => {
            const { rerender } = renderPanel();
            special('split');
            set('첫 가격', '195');
            rerender({ quote: { ...quote, price: 193 } });
            choose('종가');
            expect(screen.getByTestId('price-role')).toHaveTextContent('저가 매수');
        });

        it('종가에서 재던 것이면 지금 기준의 가격에서 나눈다. 이미 지난 비율이면 처음부터다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('종가');
            percent(10);
            special('split');
            // 전일 종가 $190의 +10%.
            expect(rows()).toEqual(['209.00 1', '215.00 1', '221.00 1']);
            choose('종가');
            percent(-10);
            special('split');
            expect(rows()).toEqual(['171.00 1', '165.00 1', '159.00 1']);
            choose('종가');
            percent(3);
            special('split');
            expect(rows()).toEqual(['210.00 1', '216.00 1', '222.00 1']);
        });

        it('손절로 나누다가 종가를 고르면 종가에서도 손절에서 시작한다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '180');
            special('split');
            choose('종가');
            expect(screen.getByTestId('price-role')).toHaveTextContent('손절');
        });

        it('worst: 채워 둔 회차는 시세를 따라 움직이지 않는다. 첫 가격을 지나쳐도 반대쪽으로 뒤집히지 않는다', () => {
            const { rerender } = renderPanel({ holding: mine, firstSide: 'sell' });
            special('split');
            const before = rows();
            for (const price of [205, 210.5, 230, 180]) {
                rerender({ quote: { ...quote, price } });
                expect(rows()).toEqual(before);
            }
        });

        it('마지막 가격은 정하기 전까지 첫 가격과 횟수를 따라간다. 정하면 그대로다', () => {
            renderPanel();
            special('split');
            set('첫 가격', '180');
            expect(screen.getByLabelText('마지막 가격')).toHaveValue('168.00');
            choose('5번');
            expect(screen.getByLabelText('마지막 가격')).toHaveValue('156.00');
            flip('마지막 가격 늘리기');
            // $156은 현재가 $200에서 -22%다.
            expect(screen.getByLabelText('마지막 가격')).toHaveValue('158.00');
            choose('2번');
            set('첫 가격', '170');
            expect(rows()).toEqual(['170.00 1', '158.00 1']);
        });

        it('마지막 가격을 지웠으면 +, −는 첫 가격에서 시작한다', () => {
            renderPanel();
            special('split');
            set('첫 가격', '180');
            set('마지막 가격', '');
            flip('마지막 가격 줄이기');
            // $180은 현재가 $200에서 -10%다.
            expect(screen.getByLabelText('마지막 가격')).toHaveValue('178.00');
        });

        it('가진 것보다 많이 나눌 수 없다. 1주뿐이면 나눌 것이 없다', () => {
            const two = { ...holding, quantity: 2, botQuantity: 0, manualQuantity: 2 };
            const { rerender } = renderPanel({ holding: two, firstSide: 'sell' });
            special('split');
            expect(rows()).toEqual(['210.00 1', '216.00 1']);
            expect(screen.getByRole('radio', { name: '2번' })).toBeEnabled();
            expect(screen.getByRole('radio', { name: '3번' })).toBeDisabled();
            goBack();
            rerender({ holding: { ...two, quantity: 1, manualQuantity: 1 } });
            expect(screen.getByRole('radio', { name: '나눠서' })).toBeDisabled();
            // 사는 것은 얼마든지다.
            choose('매수');
            expect(screen.getByRole('radio', { name: '나눠서' })).toBeEnabled();
        });

        it('시세를 모르는 채로 나누기 시작해도 처음 받은 시세로 채우고, 그 뒤로는 그대로다', () => {
            const { rerender } = renderPanel({ quote: undefined });
            special('split');
            expect(summary()).toBe('시세를 읽지 못해 예약할 수 없습니다');
            set('첫 가격', '190');
            rerender({ quote });
            expect(rows()).toEqual(['190.00 1', '184.00 1', '178.00 1']);
            rerender({ quote: { ...quote, price: 185 } });
            expect(rows()).toEqual(['190.00 1', '184.00 1', '178.00 1']);
        });

        it('worst: 계좌를 바꾸면 수량은 처음부터다. 앞 계좌에서 적은 수량이 남지 않는다', () => {
            const { rerender } = renderPanel();
            special('split');
            set('수량', '30');
            rerender({ account: { ...account, broker: 'meritz' } });
            expect(rows()).toEqual(['194.00 1', '188.00 1', '182.00 1']);
        });

        it('지금 나가는지, 다음에 열리는 장에 나가는지 말한다', () => {
            vi.setSystemTime(new Date('2026-12-26T03:00:00.000Z'));
            const tradesAt = new Date(2026, 11, 28, 10, 0).toISOString();
            renderPanel({
                holding: mine,
                firstSide: 'sell',
                quote: { ...quote, marketOpen: false, session: 'closed', tradesAt },
            });
            special('split');
            expect(how()).toBe('익절 12. 28. 10:01에 토스에 지정가로 걸립니다');
        });

        it('회차의 가격이 빠졌거나 현재가 양쪽에 걸쳤으면 무엇을 거는지 말하지 않는다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            special('split');
            set('마지막 가격', '190');
            expect(how()).toBe('회차마다 따로 걸립니다');
            expect(submitButton()).toHaveTextContent(/^매도 예약$/);
            expect(submitButton()).toBeDisabled();
        });

        it('돌아가면 정한 첫 가격이 그대로다', () => {
            renderPanel();
            choose('지정가');
            set('가격', '190');
            special('split');
            // 시장가와 지정가를 고르는 칸은 그대로 있다.
            expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
            expect(screen.getByLabelText('첫 가격')).toHaveValue('190');
            goBack();
            expect(screen.getByLabelText('가격')).toHaveValue('190');
            expect(how()).toBe('저가 매수 토스에 지정가로 걸립니다');
            expect(screen.queryByRole('list', { name: '회차' })).not.toBeInTheDocument();
        });

        it('worst: 저절로 채운 현재가에서 나누지 않는다. 그사이 시세가 내렸으면 정하지 않은 옛 가격에서 익절이 시작된다', () => {
            const { rerender } = renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            rerender({ quote: { ...quote, price: 195 } });
            special('split');
            expect(rows()[0]).toBe('204.75 1');
        });

        it('저절로 채운 첫 가격은 정한 가격이 아니다. 돌아가면 지금 가격이다', () => {
            const { rerender } = renderPanel();
            choose('지정가');
            special('split');
            expect(screen.getByLabelText('첫 가격')).toHaveValue('194.00');
            rerender({ quote: { ...quote, price: 210 } });
            goBack();
            expect(screen.getByLabelText('가격')).toHaveValue('210.00');
            // 직접 치는 것은 막지 않는다.
            special('split');
            set('첫 가격', '210.00');
            expect(screen.getByLabelText('첫 가격')).toHaveValue('210.00');
        });

        it('누르면 새로 생긴 회차까지 넘긴다. 다시 그려진 칸은 넘기지 않는다', () => {
            const into = vi.fn();
            Element.prototype.scrollIntoView = into;
            const onForm = vi.fn();
            const { unmount } = renderPanel({ onForm });
            special('split');
            expect(into).toHaveBeenCalledTimes(1);
            choose('5번');
            expect(into).toHaveBeenCalledTimes(1);
            const saved = onForm.mock.lastCall![0];
            unmount();
            renderPanel({ saved: () => saved });
            expect(rows()).toHaveLength(5);
            expect(into).toHaveBeenCalledTimes(1);
            delete (Element.prototype as Partial<Element>).scrollIntoView;
        });

        it('첫 가격에서 마지막 가격까지 예약 여러 개로 건다. 회차마다 한 줄이다', async () => {
            renderPanel();
            split('3', '190', '170', '10');
            expect(rows()).toEqual(['190.00 4', '180.00 3', '170.00 3']);
            expect(summary()).toBe('토스에서 NVDA 10주 3번에 나눠 지정가 매수, 평균 $181.00');
            expect(screen.getByText('약 $1,810.00')).toBeInTheDocument();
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
            ['마지막 가격 없음', ['2', '190', '', '4'], '마지막 가격이나 회차마다'],
            ['수량 부족', ['3', '190', '170', '2'], '3번에 나누려면 3주 이상이어야 합니다'],
            ['현재가 양쪽', ['2', '190', '210', '4'], '모두 낮아야 합니다'],
        ])('worst: %s이면 걸 수 없다', (_name, args, problem) => {
            renderPanel();
            split(...(args as [string, string, string, string]));
            expect(summary()).toContain(problem);
            expect(submitButton()).toBeDisabled();
        });

        it('회차마다 가격과 수량을 직접 고친다. 수량은 고친 것의 합이 된다', async () => {
            renderPanel();
            split('3', '190', '170', '10');
            set('2회 가격', '185.5');
            set('3회 수량', '6');
            expect(rows()).toEqual(['190.00 4', '185.5 3', '170.00 6']);
            expect(screen.getByLabelText('수량')).toHaveValue('13');
            expect(summary()).toContain('NVDA 13주 3번에 나눠 지정가 매수, 평균 $179.73');
            await press();
            await waitFor(() => expect(mocked.createCondition).toHaveBeenCalledTimes(3));
            expect(
                mocked.createCondition.mock.calls.map(([c]) => [c.triggerPrice, c.quantity]),
            ).toEqual([
                [190, 4],
                [185.5, 3],
                [170, 6],
            ]);
        });

        it('마지막 가격 없이 회차를 하나씩 적어도 된다', () => {
            renderPanel();
            split('2', '190', '', '4');
            expect(rows()).toEqual(['190.00 2', ' 2']);
            set('2회 가격', '150');
            expect(summary()).toContain('평균 $170.00');
            expect(submitButton()).toBeEnabled();
        });

        it.each([
            ['수량', '수량', '9', ['190.00 3', '180.00 3', '170.00 3']],
            ['첫 가격', '첫 가격', '180', ['180.00 4', '175.00 3', '170.00 3']],
            ['마지막 가격', '마지막 가격', '180', ['190.00 4', '185.00 3', '180.00 3']],
        ])('%s을 바꾸면 처음부터 고르게 다시 나눈다', (_name, label, value, expected) => {
            renderPanel();
            split('3', '190', '170', '10');
            set('2회 가격', '185');
            set(label, value);
            expect(rows()).toEqual(expected);
        });

        it('횟수를 바꾸면 처음부터 고르게 다시 나눈다', () => {
            renderPanel();
            split('3', '190', '170', '10');
            set('2회 가격', '185');
            choose('2번');
            expect(rows()).toEqual(['190.00 5', '170.00 5']);
        });

        it('worst: 확인하는 사이 회차를 고치면 다시 확인받는다. 요약의 평균이 그대로여도 다른 주문이다', async () => {
            renderPanel();
            split('2', '190', '170', '2');
            await press(1);
            expect(submitButton()).toHaveTextContent('한 번 더');
            const before = summary();
            set('1회 가격', '190.004');
            expect(summary()).toBe(before);
            expect(submitButton()).not.toHaveTextContent('한 번 더');
        });

        it('worst: 고친 회차가 모두 현재가 아래면 "이하"로 건다. 첫 가격 칸이 위에 남아 있어도 곧바로 나가지 않는다', async () => {
            renderPanel();
            split('2', '210', '220', '2');
            set('1회 가격', '190');
            expect(summary()).toContain('모두 낮아야 합니다');
            set('2회 가격', '180');
            await press();
            await waitFor(() => expect(mocked.createCondition).toHaveBeenCalledTimes(2));
            expect(mocked.createCondition.mock.calls.map(([c]) => c.condition)).toEqual([
                'price_lte',
                'price_lte',
            ]);
        });

        it('worst: 확인하는 사이 가격이 회차를 모두 지나치면 막는다. 손절로 건 것이 익절이 되면 떨어져도 팔리지 않는다', async () => {
            const { rerender } = renderPanel({ holding, firstSide: 'sell' });
            split('2', '199', '198', '2');
            expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
            expect(summary()).toContain('가격이 내리면 NVDA 2주 2번에 나눠 시장가 매도');
            await press(1);
            for (const price of [198.5, 197]) {
                rerender({ quote: { ...quote, price } });
                expect(summary()).toBe('회차는 모두 현재가보다 낮아야 합니다');
                expect(how()).toBe('손절 회차마다 그 가격까지 내리면 시장가로 팝니다');
                expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
                expect(submitButton()).toBeDisabled();
            }
            expect(mocked.createCondition).not.toHaveBeenCalled();
            // 가격을 다시 정하면 지금 시세로 읽는다.
            set('첫 가격', '200');
            set('마지막 가격', '210');
            expect(how()).toBe('익절 회차마다 토스에 지정가로 걸립니다');
        });

        it('worst: 답을 기다리는 사이 시세가 지나쳐도 남은 손절은 손절이다. 익절로 바뀌면 떨어져도 팔리지 않는다', async () => {
            let refuse!: (err: Error) => void;
            mocked.createCondition
                .mockResolvedValueOnce(placed)
                .mockReturnValueOnce(new Promise((_, fail) => (refuse = fail)));
            const { rerender } = renderPanel({ holding: mine, firstSide: 'sell' });
            split('3', '199', '197', '3');
            await press();
            await waitFor(() => expect(mocked.createCondition).toHaveBeenCalledTimes(2));
            rerender({ quote: { ...quote, price: 196 } });
            await act(async () => refuse(new ApiError(409, '{"error":"거부"}')));
            expect(rows()).toEqual(['198.00 1', '197.00 1']);
            expect(how()).toBe('손절 회차마다 그 가격까지 내리면 시장가로 팝니다');
            expect(summary()).toBe('회차는 모두 현재가보다 낮아야 합니다');
            goBack();
            expect(how()).toBe('손절 $198.00까지 내리면 시장가로 팝니다');
        });

        it('worst: 보내는 동안에는 고칠 수 없다. 그사이 매도로 바꾸면 남은 매수 회차가 손절 매도가 된다', async () => {
            let refuse!: (err: Error) => void;
            mocked.createCondition
                .mockResolvedValueOnce(placed)
                .mockReturnValueOnce(new Promise((_, fail) => (refuse = fail)));
            renderPanel({ holding: mine });
            split('3', '190', '170', '3');
            await press();
            await waitFor(() => expect(mocked.createCondition).toHaveBeenCalledTimes(2));
            const controls = () =>
                (['radio', 'textbox', 'button'] as const).flatMap((role) =>
                    screen.getAllByRole(role),
                );
            expect(controls().length).toBeGreaterThan(20);
            for (const control of controls()) expect(control).toBeDisabled();
            await act(async () => refuse(new ApiError(409, '{"error":"거부"}')));
            expect(rows()).toEqual(['180.00 1', '170.00 1']);
            expect(screen.getByRole('radio', { name: '매도' })).toBeEnabled();
            expect(screen.getByLabelText('첫 가격')).toBeEnabled();
        });

        it('worst: 시장가에서 나누다 종가를 골라도, 앞에서 적어 둔 손절을 따라가지 않는다', () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '190');
            choose('시장가');
            special('split');
            // 회차가 현재가에 걸쳐 있어 무엇을 거는지 모른다.
            set('3회 가격', '180');
            choose('종가');
            expect(submitButton()).toHaveTextContent(/^익절 걸기$/);
        });

        describe('시세가 없는 동안', () => {
            const lost = { ...quote, price: null };
            const sell = { holding: mine, firstSide: 'sell' as const };

            it('worst: 무엇인지 모르는 채 나누기 시작한 가격도 시세가 오면 읽는다. 종가로 바꿔도 하던 일이 손절이다', () => {
                const { rerender } = renderPanel({ ...sell, quote: lost });
                choose('지정가');
                set('가격', '190');
                special('split');
                rerender({ quote });
                expect(how()).toBe('손절 회차마다 그 가격까지 내리면 시장가로 팝니다');
                choose('종가');
                expect(screen.getByLabelText('퍼센트')).toHaveValue('3');
                expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
            });

            it('worst: 직접 적은 회차는 첫 시세가 와도 그대로다. 저절로 채운 익절로 바뀌거나, 종가로 바꿀 때 익절이 되면 안 된다', () => {
                const { rerender } = renderPanel({ ...sell, quote: lost });
                choose('지정가');
                // 현재가에서 1% 안쪽이라 거기서 나누기 시작할 수는 없는 가격이다.
                set('가격', '198.5');
                special('split');
                set('2회 가격', '190');
                set('3회 가격', '180');
                rerender({ quote });
                expect(rows()).toEqual(['198.50 1', '190 1', '180 1']);
                expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
                choose('종가');
                expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
            });

            it.each([
                ['나눴다', true],
                ['나누지 않았다', false],
            ])(
                'worst: 고른 배지가 현재가의 1퍼센트 안쪽이어도 손절이다(%s). 익절이 되면 안 된다',
                (_, isSplit) => {
                    const { rerender } = renderPanel({
                        ...sell,
                        holding: { ...mine, avgPrice: 205, manualAvgPrice: 205 },
                        quote: lost,
                    });
                    choose('지정가');
                    choose('평단');
                    fireEvent.click(screen.getByRole('button', { name: '평단 -3%' }));
                    if (isSplit) special('split');
                    rerender({ quote });
                    expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
                    expect(screen.getByLabelText(isSplit ? '첫 가격' : '가격')).toHaveValue(
                        '198.85',
                    );
                },
            );

            describe('끊기기 전의 시세를 안다. 끊긴 적이 없는 것과 같다', () => {
                it.each([
                    ['손대지 않았다', () => {}],
                    ['마지막 가격을 고쳤다', () => set('마지막 가격', '179')],
                    ['회차를 고쳤다', () => set('2회 가격', '186')],
                    ['첫 가격을 고쳤다', () => set('첫 가격', '189')],
                ])(
                    'worst: 손절에서 나누고 %s. 지나쳐 돌아온 시세에 익절이 되지 않고 막힌다',
                    (_, touch) => {
                        const { rerender } = renderPanel(sell);
                        choose('지정가');
                        set('가격', '190');
                        rerender({ quote: lost });
                        special('split');
                        touch();
                        const shown = rows();
                        expect(shown).not.toContain(' 1');
                        expect(how()).toBe('손절 회차마다 그 가격까지 내리면 시장가로 팝니다');
                        expect(submitButton()).toBeDisabled();
                        rerender({ quote: { ...quote, price: 170 } });
                        expect(rows()).toEqual(shown);
                        expect(how()).toBe('손절 회차마다 그 가격까지 내리면 시장가로 팝니다');
                        expect(summary()).toBe('회차는 모두 현재가보다 낮아야 합니다');
                        // 현재가보다 높은 데로 돌아오면 그대로 걸 수 있다.
                        rerender({ quote });
                        expect(submitButton()).toBeEnabled();
                    },
                );

                it.each([
                    ['첫 가격을 고쳤다', () => set('첫 가격', '195')],
                    ['방향을 바꿨다 돌아왔다', () => (choose('매수'), choose('매도'))],
                ])('worst: 끊긴 채 탭을 옮겼다 와서 %s. 그래도 손절이다', (_, touch) => {
                    let kept: OrderForm | null = null;
                    const { rerender, unmount } = renderPanel({
                        ...sell,
                        onForm: (form) => (kept = form),
                    });
                    choose('지정가');
                    set('가격', '190');
                    rerender({ quote: lost });
                    special('split');
                    unmount();
                    const again = renderPanel({ ...sell, quote: lost, saved: () => kept! });
                    touch();
                    again.rerender({ quote: { ...quote, price: 188 } });
                    expect(how()).toBe('손절 회차마다 그 가격까지 내리면 시장가로 팝니다');
                    expect(summary()).toBe('회차는 모두 현재가보다 낮아야 합니다');
                });

                it('worst: 끊긴 동안 적은 손절에서 종가를 골라도 손절에서 시작한다', () => {
                    const { rerender } = renderPanel(sell);
                    choose('지정가');
                    rerender({ quote: lost });
                    set('가격', '190');
                    choose('종가');
                    rerender({ quote });
                    expect(submitButton()).toHaveTextContent(/^손절 걸기$/);
                });

                it('worst: 지금 팔기로 골랐던 가격도 매수로 바꾸면 매수의 것으로 나눈다', () => {
                    const { rerender } = renderPanel(sell);
                    choose('지정가');
                    set('가격', '190');
                    fireEvent.click(screen.getByRole('button', { name: /지금 지정가로 팔기/ }));
                    rerender({ quote: { ...quote, price: 185 } });
                    rerender({ quote: lost });
                    special('split');
                    choose('매수');
                    rerender({ quote: { ...quote, price: 185 } });
                    expect(rows()[0]).toBe('190.00 1');
                    expect(submitButton()).toHaveTextContent(/^돌파 매수 걸기$/);
                });

                it('worst: 방향을 바꿔도 그 방향의 것으로 바로 다시 나눈다', () => {
                    const { rerender } = renderPanel({ ...sell, firstSide: 'buy' });
                    choose('지정가');
                    set('가격', '190');
                    special('split');
                    rerender({ quote: lost });
                    choose('매도');
                    expect(rows()).toEqual(['190.00 1', '184.00 1', '178.00 1']);
                    expect(how()).toBe('손절 회차마다 그 가격까지 내리면 시장가로 팝니다');
                });

                it('worst: 고친 첫 가격 하나로 돌아와도 손절이다. 지정가라고 정하면 지금 파는 주문이 된다', () => {
                    const { rerender } = renderPanel(sell);
                    choose('지정가');
                    special('split');
                    rerender({ quote: lost });
                    set('첫 가격', '190');
                    goBack();
                    rerender({ quote });
                    expect(how()).toBe('손절 $190.00까지 내리면 시장가로 팝니다');
                    expect(screen.getByRole('radio', { name: '30일' })).toBeChecked();
                });
            });
        });

        it('worst: 이미 고른 것을 또 눌러도 아무것도 바뀌지 않는다. 고친 회차가 사라지거나 손절이 익절이 되면 안 된다', () => {
            const { rerender } = renderPanel({ holding: mine, firstSide: 'sell' });
            choose('지정가');
            set('가격', '190');
            choose('오늘만');
            special('split');
            set('마지막 가격', '170');
            set('2회 가격', '181');
            set('2회 수량', '4');
            rerender({ quote: { ...quote, price: 189 } });
            const shown = () => [rows(), how(), summary(), screen.getByLabelText('수량')];
            const before = shown();
            const pressAgain = () => {
                for (const radio of screen.getAllByRole('radio', { checked: true })) {
                    fireEvent.click(radio);
                }
            };
            pressAgain();
            expect(shown()).toEqual(before);
            goBack();
            choose('종가');
            const daily = [how(), summary()];
            pressAgain();
            expect([how(), summary()]).toEqual(daily);
            expect(how()).toMatch(/^손절/);
        });

        it.each([
            ['sell', 210, 230, 240, '익절', '높아야'],
            ['sell', 190, 180, 170, '손절', '낮아야'],
            ['buy', 190, 180, 170, '저가 매수', '낮아야'],
            ['buy', 210, 230, 240, '돌파 매수', '높아야'],
        ] as const)(
            'worst: 시세가 회차를 모두 지나쳐도 무엇을 걸던 것인지는 그대로다(%s %d ~ %d)',
            (firstSide, first, last, price, name, should) => {
                const { rerender } = renderPanel({ holding: mine, firstSide });
                split('2', String(first), String(last), '2');
                expect(how()).toMatch(new RegExp(`^${name} `));
                rerender({ quote: { ...quote, price } });
                expect(how()).toMatch(new RegExp(`^${name} `));
                expect(summary()).toBe(`회차는 모두 현재가보다 ${should} 합니다`);
                rerender({ quote });
                expect(submitButton()).toBeEnabled();
            },
        );

        it('worst: 회차의 가격을 고쳤으면 고친 그때의 시세로 읽는다', () => {
            const { rerender } = renderPanel({ holding: mine, firstSide: 'sell' });
            split('2', '190', '180', '2');
            rerender({ quote: { ...quote, price: 170 } });
            expect(submitButton()).toBeDisabled();
            set('2회 가격', '185');
            expect(how()).toBe('익절 회차마다 토스에 지정가로 걸립니다');
            expect(submitButton()).toBeEnabled();
        });

        it('worst: 다른 주문을 내고 돌아오면 고쳤던 회차가 남아 있지 않다. 수량 칸과 다른 9주가 나가면 안 된다', async () => {
            renderPanel({ holding: mine, firstSide: 'sell' });
            split('3', '210', '230', '9');
            set('2회 가격', '215');
            goBack();
            choose('시장가');
            await press();
            await screen.findByRole('status');
            special('split');
            expect(screen.getByLabelText('수량')).toHaveValue('3');
            expect(rows()).toEqual(['210.00 1', '216.00 1', '222.00 1']);
        });

        it('worst: 팔 수 있는 것보다 많이 나누면 막는다', () => {
            renderPanel({ holding, firstSide: 'sell' });
            split('2', '210', '220', '3');
            expect(submitButton()).toBeEnabled();
            set('2회 수량', '4');
            expect(summary()).toBe('3주까지 팔 수 있습니다');
        });

        it('worst: 일부만 걸리면 몇 건인지 말한다. 하나도 못 걸었으면 사유만', async () => {
            mocked.createCondition
                .mockResolvedValueOnce(placed)
                .mockRejectedValueOnce(new Error('네트워크'));
            renderPanel();
            split('2', '190', '180', '4');
            await press();
            expect(await screen.findByRole('alert')).toHaveTextContent(
                '2건 중 1건만 예약했습니다. 토스에 주문됐습니다. 나머지는 실패했습니다: 네트워크',
            );
            // 걸린 회차는 빠진다. 다시 눌러도 두 번 걸리지 않는다. 첫 가격도 남은 것의 가격이다.
            expect(rows()).toEqual(['180.00 2']);
            expect(screen.getByLabelText('첫 가격')).toHaveValue('180.00');
            expect(screen.getByLabelText('수량')).toHaveValue('2');
            expect(summary()).toContain('NVDA 2주 지정가 매수, 평균 $180.00');
            mocked.createCondition.mockRejectedValueOnce(new Error('한도 초과'));
            await press();
            await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/^한도 초과$/));
            await press();
            await screen.findByRole('status');
            expect(
                mocked.createCondition.mock.calls.map(([c]) => [c.triggerPrice, c.quantity]),
            ).toEqual([
                [190, 2],
                [180, 2],
                [180, 2],
                [180, 2],
            ]);
        });

        it.each([
            [
                '첫 회차만 바로 체결됐다',
                [{ status: 'triggered', state: null }, {}, {}],
                '1건: 토스에서 바로 체결됐습니다. 2건: 토스에 주문됐습니다.',
            ],
            [
                '마지막은 현금이 모자라 걸지 못했다',
                [
                    {},
                    {},
                    {
                        side: 'buy',
                        condition: 'price_lte',
                        state: 'watching',
                        note: '증권사가 지정가를 받지 않았습니다: insufficient-buying-power',
                    },
                ],
                '2건: 토스에 주문됐습니다. 1건: 증권사가 지정가를 받지 않았습니다: 주문 가능 금액이 부족합니다. 이 앱이 지켜보다 시장가로 주문합니다.',
            ],
            ['다 걸렸다', [{}, {}, {}], '평균 $180.00. 토스에 주문됐습니다.'],
        ])('회차마다 어떻게 됐는지 말한다: %s', async (_name, answers, text) => {
            for (const over of answers)
                mocked.createCondition.mockResolvedValueOnce(reserved(over));
            renderPanel();
            split('3', '190', '170', '3');
            await press();
            expect(await screen.findByRole('status')).toHaveTextContent(text);
        });

        it('다 바로 체결됐으면 대기 목록이 아니라 손절, 익절을 권한다', async () => {
            mocked.createCondition.mockResolvedValue(
                reserved({ status: 'triggered', state: null }),
            );
            renderPanel({ onShowOpen: vi.fn(), onSetExits: vi.fn() });
            split('2', '190', '180', '2');
            await press();
            await screen.findByRole('status');
            expect(screen.queryByRole('button', { name: '대기 목록' })).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: '손절, 익절 걸기' })).toBeInTheDocument();
            expect(onResult.mock.lastCall![1]).toMatchObject({ list: 'history' });
        });

        it('worst: 답이 끊긴 회차를 다시 누르면 같은 번호로 보낸다. 부모에게는 남은 수량을 넘기지 않는다', async () => {
            mocked.createCondition
                .mockResolvedValueOnce(placed)
                .mockRejectedValueOnce(new TypeError('Load failed'));
            const onForm = vi.fn();
            renderPanel({ onForm });
            split('2', '190', '180', '4');
            await press();
            await screen.findByRole('alert');
            expect(onForm.mock.lastCall![0]).toBeNull();
            await press();
            await screen.findByRole('status');
            const ids = mocked.createCondition.mock.calls.map(([c]) => c.requestId);
            expect(ids).toHaveLength(3);
            expect(ids[2]).toBe(ids[1]);
            expect(ids[1]).not.toBe(ids[0]);
        });

        it('worst: 답을 잃은 사이 시세가 회차를 모두 지나쳐 돌파 매수가 돼도 번호는 같다. 서버가 견주어 하나 더 걸지 않는다', async () => {
            mocked.createCondition.mockRejectedValue(new TypeError('Load failed'));
            const { rerender } = renderPanel();
            split('2', '199.5', '199', '2');
            await press();
            await screen.findByRole('alert');
            rerender({ quote: { ...quote, price: 198 } });
            expect(submitButton()).toBeDisabled();
            // 같은 가격을 다시 적으면 지금 시세로 읽는다.
            set('첫 가격', '1');
            set('첫 가격', '199.5');
            expect(summary()).toContain('가격이 오르면');
            await press();
            await waitFor(() => expect(mocked.createCondition).toHaveBeenCalledTimes(2));
            const [first, second] = mocked.createCondition.mock.calls.map(([c]) => c);
            expect([first!.condition, second!.condition]).toEqual(['price_lte', 'price_gte']);
            expect(second!.requestId).toBe(first!.requestId);
        });

        it('worst: 다시 누른 회차 가운데 앞에서 걸린 것은 그렇다고 말하고, 나머지는 마저 건다', async () => {
            mocked.createCondition.mockRejectedValueOnce(new TypeError('Load failed'));
            renderPanel();
            split('3', '190', '170', '3');
            await press();
            await screen.findByRole('alert');
            // 그때의 말로 적는다. 그사이 시세가 지나쳤으면 지금 화면의 말과 다르다.
            const already = { side: 'buy', condition: 'price_lte', triggerPrice: '190' };
            mocked.createCondition.mockResolvedValueOnce({ ...reserved(already), duplicate: true });
            await press();
            expect(await screen.findByRole('status')).toHaveTextContent(
                '예약했습니다. NVDA 3주 3번에 나눠 지정가 매수, 평균 $180.00. 1건은 앞에서 이미 건 것입니다($190.00 지정가). 토스에 주문됐습니다.',
            );
            expect(mocked.createCondition).toHaveBeenCalledTimes(4);
        });

        it('worst: 하나만 걸린 뒤 횟수나 수량을 바꿔도 이미 건 회차가 다시 생기지 않는다. 화면의 수량은 늘 회차의 합이다', async () => {
            mocked.createCondition
                .mockResolvedValueOnce(placed)
                .mockRejectedValueOnce(new ApiError(409, '{"error":"거부"}'));
            const onForm = vi.fn();
            renderPanel({ onForm });
            split('3', '190', '170', '4');
            set('2회 수량', '5');
            await press();
            await screen.findByRole('alert');
            expect(rows()).toEqual(['180.00 5', '170.00 1']);
            expect(screen.getByLabelText('수량')).toHaveValue('6');
            // 부모에게도 남은 것을 돌려준다.
            expect(onForm).toHaveBeenCalledWith(
                expect.objectContaining({
                    split: expect.objectContaining({
                        firstText: '180.00',
                        count: 2,
                        quantityText: '6',
                    }),
                }),
                true,
            );
            expect(screen.getByRole('radio', { name: '2번' })).toBeChecked();
            choose('3번');
            choose('2번');
            expect(rows()).toEqual(['180.00 3', '170.00 3']);
            choose('3번');
            expect(rows()).toEqual(['180.00 2', '175.00 2', '170.00 2']);
            set('수량', '9');
            expect(rows()).toEqual(['180.00 3', '175.00 3', '170.00 3']);
            // 한 번에 내기로 돌아와도 처음의 시장가 4주가 아니라 남은 것이다.
            set('수량', '5');
            goBack();
            expect(summary()).toContain('NVDA 5주 $180.00 지정가 매수');
        });

        it('시세를 모르는 동안 직접 적은 회차는 시세가 와도 남는다', () => {
            const { rerender } = renderPanel({ quote: undefined });
            special('split');
            choose('2번');
            set('첫 가격', '190');
            set('2회 가격', '171');
            rerender({ quote });
            expect(rows()).toEqual(['190.00 1', '171 1']);
            expect(submitButton()).toBeEnabled();
        });

        it('worst: 중간에 답이 끊긴 회차는 실패했다고 하지 않는다. 대기 목록으로 보낸다', async () => {
            mocked.createCondition
                .mockResolvedValueOnce(placed)
                .mockRejectedValueOnce(new TypeError('Load failed'));
            renderPanel({ onShowOpen: vi.fn() });
            split('3', '190', '170', '3');
            await press();
            const alert = await screen.findByRole('alert');
            expect(alert).toHaveTextContent(
                '3건 중 1건만 예약했습니다. 토스에 주문됐습니다. 그다음 것은 답을 받지 못해',
            );
            expect(alert).not.toHaveTextContent('실패');
            expect(screen.getByRole('button', { name: '대기 목록' })).toBeInTheDocument();
            expect(rows()).toEqual(['180.00 1', '170.00 1']);
        });
    });
});

describe('OrderPanel: 분석이 낸 가격', () => {
    const levels: NonNullable<Props['levels']> = [
        { price: 190, kind: 'support', note: 'EMA60' },
        { price: 195, kind: 'entry' },
        { price: 180, kind: 'stop' },
        { price: 210, kind: 'resistance', note: '전고점' },
        { price: 220, kind: 'target' },
    ];
    const chips = () =>
        within(screen.getByRole('group', { name: '가격 고르기' }))
            .getAllByRole('button')
            .map((b) => b.textContent)
            .filter((text) => text!.includes('$'));

    it('매수에는 진입가와 지지, 매도에는 익절과 손절에 쓸 가격을 내놓는다. 누르면 그 가격의 지정가가 된다', async () => {
        renderPanel({ levels, holding });
        expect(chips()).toEqual(['AI 진입 $195.00', '지지 $190.00']);
        const user = humanUser();
        await user.click(screen.getByRole('button', { name: '지지 $190.00' }));
        expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
        expect(summary()).toBe('토스에서 NVDA 1주 $190.00 지정가 매수');
        await user.click(screen.getByRole('radio', { name: '매도' }));
        // 익절할 가격 다음에 손절할 가격이다.
        expect(chips()).toEqual([
            '저항 $210.00',
            'AI 목표 $220.00',
            '지지 $190.00',
            'AI 손절 $180.00',
        ]);
    });

    /** "팔 가격 참고" 옆의 것들. */
    const exits = () =>
        [...(screen.queryByRole('group', { name: '팔 가격 참고' })?.children ?? [])]
            .slice(1)
            .map((el) => el.textContent);

    it('사려는 가격에서 익절과 손절이 어디인지 가까운 것부터 둘씩 적는다. 가격을 바꾸면 다시 센다', () => {
        renderPanel({
            levels: [
                ...levels,
                { price: 230, kind: 'resistance' },
                { price: 170, kind: 'support' },
            ],
        });
        const atMarket = [
            '익절 (저항) $210.00 +5.0%',
            '익절 (AI) $220.00 +10.0%',
            '손절 (지지) $190.00 -5.0%',
            '손절 (AI) $180.00 -10.0%',
        ];
        expect(exits()).toEqual(atMarket);
        fireEvent.click(screen.getByRole('radio', { name: '지정가' }));
        set('가격', '175');
        // 위로 올라온 지지는 저항이다.
        expect(exits()).toEqual([
            '익절 (저항) $190.00 +8.6%',
            '익절 (저항) $210.00 +20.0%',
            '손절 (지지) $170.00 -2.9%',
        ]);
        // 가격을 지우면 지금 가격에서 센다.
        set('가격', '');
        expect(exits()).toEqual(atMarket);
    });

    it('적은 가격에서, 나눠 걸면 평균 가격에서 센다', () => {
        renderPanel({ levels });
        choose('지정가');
        set('가격', '195');
        expect(exits()[0]).toBe('익절 (저항) $210.00 +7.7%');
        special('split');
        choose('3번');
        set('마지막 가격', '185');
        // 5주를 셋으로 나누면 앞 회차부터 2, 2, 1주다: (195×2 + 190×2 + 185) ÷ 5.
        set('수량', '5');
        expect(summary()).toContain('평균 $191.00');
        expect(exits()[0]).toBe('익절 (저항) $210.00 +9.9%');
    });

    it('팔 때는 평단에서 얼마를 버는지 적는다. 평단을 모르면 적지 않는다', () => {
        const { rerender } = renderPanel({ levels, holding, firstSide: 'sell' });
        const gain = () => screen.queryByText(/^[+-]\$[\d.]+ \([+-][\d.]+%\)$/);
        expect(exits()).toEqual([]);
        set('수량', '2');
        expect(gain()).toHaveTextContent('+$40.00 (+11.1%)');
        expect(gain()).toHaveClass('text-green-400');
        fireEvent.click(screen.getByRole('radio', { name: '지정가' }));
        set('가격', '171');
        expect(gain()).toHaveTextContent('-$18.00 (-5.0%)');
        expect(gain()).toHaveClass('text-red-400');
        rerender({ holding: { ...holding, avgPrice: 0, manualAvgPrice: null } });
        expect(gain()).not.toBeInTheDocument();
        // 결과를 모르는 봇 매수가 섞인 평단으로는 내 손익을 셀 수 없다.
        rerender({ holding: { ...holding, manualAvgPrice: null } });
        expect(gain()).not.toBeInTheDocument();
    });

    it('시세도 가격도 없으면 익절과 손절을 지어내지 않는다', () => {
        const { rerender } = renderPanel({ levels, quote: undefined });
        expect(exits()).toEqual([]);
        rerender({ levels: [], quote });
        expect(exits()).toEqual([]);
    });

    it('나눠 거는 중이면 첫 가격이 된다. 호가도 그렇다', async () => {
        renderPanel({ levels });
        special('split');
        flip('지지 $190.00');
        expect(screen.getByLabelText('첫 가격')).toHaveValue('190.00');
        await humanUser().click(await screen.findByRole('button', { name: '매수 호가 $199.60' }));
        expect(screen.getByLabelText('첫 가격')).toHaveValue('199.60');
    });

    it('분석 탭에서 가격을 눌러 들어오면 그 가격의 지정가로 시작한다. 정규장이어도 시장가로 바꾸지 않는다', () => {
        renderPanel({ start: { price: 190, reads: 'limit' } });
        expect(screen.getByRole('radio', { name: '지정가' })).toBeChecked();
        expect(screen.getByRole('textbox', { name: '가격' })).toHaveValue('190.00');
        // 눌러서 들어왔을 뿐이다. 주문은 여전히 두 번 눌러야 나간다.
        expect(mocked.placeOrder).not.toHaveBeenCalled();
    });

    it('차트에서 현재가 위의 매수를 고르면 돌파 매수로 시작한다. 1% 안쪽이어도 그렇다', () => {
        renderPanel({ start: { price: 201, reads: 'stop' } });
        expect(screen.getByRole('textbox', { name: '가격' })).toHaveValue('201.00');
        expect(how()).toBe('돌파 매수 $201.00까지 오르면 시장가로 삽니다');
    });

    it('edge: 분석이 없거나 시세를 모르면 그 가격은 없다. 지지인지 저항인지 알 수 없다', () => {
        const { rerender } = renderPanel({ levels: [] });
        expect(chips()).toEqual([]);
        rerender({ levels, quote: { ...quote, price: null } });
        expect(screen.queryByRole('button', { name: /\$190\.00/ })).not.toBeInTheDocument();
    });
});
